'use strict';

/**
 * Checks every game definition against reality.
 *
 * Steam app-ids are the single easiest thing to get wrong in a game def, and a
 * wrong one fails ten minutes into a deploy with an unhelpful steamcmd error.
 * This asks Steam what each app-id actually is, so a definition's `confidence`
 * flag can be raised on evidence instead of optimism.
 *
 *   node tools/verify-catalog.js            # online checks
 *   node tools/verify-catalog.js --offline  # structure only
 *   node tools/verify-catalog.js valheim    # one game
 */

const gd = require('../shared/gamedef');

const args = process.argv.slice(2);
const offline = args.includes('--offline');
const only = args.filter((a) => !a.startsWith('-'));

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m',
  yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m',
};

async function steamAppInfo(appId) {
  try {
    const res = await fetch(`https://api.steamcmd.net/v1/info/${appId}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const j = await res.json();
    const data = j?.data?.[appId];
    if (!data) return { error: 'app-id not found on Steam' };
    const common = data.common || {};
    return {
      name: common.name || null,
      type: common.type || null,
      oslist: (data.config && data.config.oslist) || (common.oslist) || null,
      buildId: data?.depots?.branches?.public?.buildid || null,
    };
  } catch (e) {
    return { error: e.name === 'TimeoutError' ? 'timed out' : e.message };
  }
}

(async function main() {
  const games = gd.loadCatalog().filter((g) => !only.length || only.includes(g.id));
  if (!games.length) { console.error('No matching games.'); process.exit(1); }

  let problems = 0;
  let checked = 0;

  console.log(`\n${C.bold}Floaterr catalog check${C.reset} — ${games.length} definition(s)${offline ? ' (offline)' : ''}\n`);

  for (const g of games) {
    const head = `${g.icon || '  '} ${C.bold}${g.name}${C.reset} ${C.dim}(${g.id})${C.reset}`;

    if (g.broken) {
      console.log(`${head}\n   ${C.red}✕ will not parse: ${g.broken}${C.reset}\n`);
      problems++;
      continue;
    }

    const lint = gd.lintGame(g);
    const lines = [];

    for (const e of lint.errors) lines.push(`${C.red}✕ ${e}${C.reset}`);
    for (const w of lint.warnings) lines.push(`${C.yellow}⚠ ${w}${C.reset}`);

    // A launch that resolves to nothing is a def that will fail at boot —
    // unless the executable is deliberately templated, as the custom-* entries
    // are, in which case the operator supplies it in the deploy form.
    const templatedExe = /\{\{/.test(g.runtime.executable || '');
    try {
      const plan = gd.resolveLaunch(g, gd.defaults(g));
      if (templatedExe) {
        lines.push(`${C.dim}  launch: (executable supplied at deploy time via ${g.runtime.executable})${C.reset}`);
      } else {
        if (!plan.exe || plan.exe === g.data.root) lines.push(`${C.red}✕ executable resolves to nothing${C.reset}`);
        lines.push(`${C.dim}  launch: ${plan.exe} ${plan.argv.slice(0, 6).join(' ')}${plan.argv.length > 6 ? ' …' : ''}${C.reset}`);
      }
    } catch (e) {
      lines.push(`${C.red}✕ launch resolution threw: ${e.message}${C.reset}`);
    }

    if (!offline && g.steam.serverAppId) {
      checked++;
      const info = await steamAppInfo(g.steam.serverAppId);
      if (info.error) {
        lines.push(`${C.yellow}⚠ app ${g.steam.serverAppId}: ${info.error}${C.reset}`);
      } else {
        lines.push(`${C.dim}  steam: ${info.name || '(unnamed)'} · type ${info.type || '?'} · os ${info.oslist || '?'} · build ${info.buildId || '?'}${C.reset}`);
        // A def claiming a Windows depot for an app Steam lists as linux-only
        // (or vice versa) is the classic copy-paste failure.
        if (info.oslist && !String(info.oslist).includes(g.steam.platform)) {
          lines.push(`${C.yellow}⚠ def asks for the "${g.steam.platform}" depot but Steam lists oslist "${info.oslist}"${C.reset}`);
        }
        if (info.type && !/tool|application|game|config/i.test(info.type)) {
          lines.push(`${C.yellow}⚠ unexpected Steam app type "${info.type}"${C.reset}`);
        }
      }
    }

    const bad = lines.some((l) => l.includes('✕'));
    const warn = lines.some((l) => l.includes('⚠'));
    if (bad) problems++;
    const mark = bad ? `${C.red}FAIL${C.reset}` : warn ? `${C.yellow}WARN${C.reset}` : `${C.green} OK ${C.reset}`;
    console.log(`[${mark}] ${head}`);
    for (const l of lines) console.log('   ' + l);
    console.log('');
  }

  const summary = `${games.length} definitions · ${problems} with errors${offline ? '' : ` · ${checked} app-ids checked against Steam`}`;
  console.log(problems ? `${C.red}${summary}${C.reset}\n` : `${C.green}${summary}${C.reset}\n`);
  process.exit(problems ? 1 : 0);
})();
