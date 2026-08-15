'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { effectiveAppId } = require('../../shared/gamedef');

/**
 * Installing and updating the game from Steam.
 *
 * Two paths:
 *  - anonymous (nearly every dedicated server): plain steamcmd +login anonymous
 *  - account: steamcmd runs with HOME pointed at the shared /steam-session
 *    volume, reusing the refresh token the manager's Steam sidecar obtained.
 *    No password is ever passed here.
 */

const STEAMCMD = process.env.STEAMCMD_BIN || '/usr/games/steamcmd';
const SESSION_DIR = process.env.FLOATERR_STEAM_SESSION || '/steam-session';

function run(cmd, args, { env = {}, cwd, onLine, timeoutMs = 60 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, cwd });
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    const feed = (buf) => {
      const s = buf.toString();
      out += s;
      if (onLine) for (const line of s.split('\n')) if (line.trim()) onLine(line.trimEnd());
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output: out }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, output: out + '\n' + e.message }); });
  });
}

/**
 * @param {object} def   game definition
 * @param {object} env   effective environment
 * @param {(line:string)=>void} log
 * @param {string} [resolvedExe] absolute path to the server binary after
 *        template substitution — the custom-* definitions only know it once
 *        SERVER_EXECUTABLE is set, so the caller resolves it and passes it in.
 * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>}
 */
async function installOrUpdate(def, env, log, resolvedExe) {
  if (def.install.method === 'none') return { ok: true, skipped: true, reason: 'install.method is none' };

  const appId = effectiveAppId(def, env);
  if (!appId) {
    return { ok: false, reason: 'No Steam app-id. Set STEAM_APP_ID in the server settings (the DEDICATED SERVER app-id from SteamDB, not the store id).' };
  }

  const root = def.data.root;
  fs.mkdirSync(root, { recursive: true });

  const exePath = resolvedExe || path.join(root, def.runtime.executable);
  const installed = fs.existsSync(exePath);
  const wantUpdate = /^(1|true|yes|on)$/i.test(String(env.UPDATE_ON_BOOT ?? 'true'));

  if (installed && !wantUpdate) {
    log('install: already present and UPDATE_ON_BOOT is off — skipping steamcmd');
    return { ok: true, skipped: true };
  }

  // Anonymous logins only receive manifest request codes for the CURRENT build.
  // Patching an older install therefore dies with "Access Denied" (state 0x6).
  // Deleting the appmanifest makes steamcmd do a fresh-install pass instead,
  // which reuses the files already on disk and rewrites the manifest after.
  // (Learned the hard way on Palworld; it costs nothing on a clean install.)
  const manifest = path.join(root, 'steamapps', `appmanifest_${appId}.acf`);
  if (installed && fs.existsSync(manifest)) {
    try { fs.unlinkSync(manifest); } catch { /* best effort */ }
  }

  const args = [];
  // Platform override must precede the login, or steamcmd ignores it.
  if (def.steam.platform === 'windows') args.push('+@sSteamCmdForcePlatformType', 'windows');
  args.push('+force_install_dir', root);

  const useAccount = def.steam.auth === 'account';
  if (useAccount) {
    const user = env.STEAM_USERNAME || readSessionUser();
    if (!user) {
      return { ok: false, reason: `${def.name} does not allow anonymous downloads. Sign in to Steam in Floaterr (Settings -> Steam account) and redeploy.` };
    }
    log(`install: authenticating as ${user} using the shared Steam session`);
    args.push('+login', user);
  } else {
    args.push('+login', 'anonymous');
  }

  const branch = env.STEAM_BRANCH || def.steam.branch;
  args.push('+app_update', String(appId));
  if (branch) {
    args.push('-beta', String(branch));
    const pw = env.STEAM_BRANCH_PASSWORD || def.steam.branchPassword;
    if (pw) args.push('-betapassword', String(pw));
  }
  if (def.steam.validate !== false) args.push('validate');
  args.push('+quit');

  log(`install: steamcmd app ${appId}${branch ? ` (branch ${branch})` : ''} -> ${root}`);

  // steamcmd bootstraps itself on its very first run in a fresh container and
  // frequently fails that same invocation with a misleading "Missing
  // configuration" — the identical command then succeeds. Retrying is the
  // documented workaround and costs nothing when the first attempt works.
  let code, output;
  const ATTEMPTS = 3;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    ({ code, output } = await run(STEAMCMD, args, {
      env: useAccount ? { HOME: SESSION_DIR } : {},
      onLine: (l) => { if (/Update state|Success|ERROR|FAILED|Logging in|Steam Guard/i.test(l)) log(`  steamcmd: ${l}`); },
    }));
    if (code === 0 && /Success! App .* fully installed/i.test(output)) break;
    // Steam Guard and ownership problems will not fix themselves on a retry.
    if (/Steam Guard|InvalidPassword|not available from this account/i.test(output)) break;
    if (attempt < ATTEMPTS) {
      log(`install: steamcmd attempt ${attempt}/${ATTEMPTS} failed (${lastMeaningfulLine(output)}) — retrying in 10s`);
      await new Promise((r) => setTimeout(r, 10000));
    }
  }

  if (code === 0 && /Success! App .* fully installed/i.test(output)) {
    log('install: complete');
    return { ok: true };
  }

  // Never crash-loop a working server over a failed update check.
  if (fs.existsSync(exePath)) {
    log(`install: steamcmd exited ${code} — starting with the existing install anyway`);
    return { ok: true, degraded: true, reason: lastMeaningfulLine(output) };
  }
  return { ok: false, reason: `steamcmd failed (exit ${code}) and nothing is installed: ${lastMeaningfulLine(output)}` };
}

function readSessionUser() {
  try {
    const f = path.join(SESSION_DIR, 'floaterr-account.json');
    return JSON.parse(fs.readFileSync(f, 'utf8')).username || null;
  } catch { return null; }
}

function lastMeaningfulLine(output) {
  const lines = String(output).split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.reverse().find((l) => /error|fail|denied|invalid/i.test(l));
  return err || lines[0] || 'no output';
}

/** Installed build-id, read from the Steam app manifest. */
function installedBuildId(def, env) {
  const appId = effectiveAppId(def, env);
  if (!appId) return null;
  try {
    const acf = fs.readFileSync(path.join(def.data.root, 'steamapps', `appmanifest_${appId}.acf`), 'utf8');
    const m = acf.match(/"buildid"\s*"(\d+)"/);
    return m ? m[1] : null;
  } catch { return null; }
}

/** Latest public build-id from Steam's read-only info API. */
async function latestBuildId(def, env) {
  const appId = effectiveAppId(def, env);
  if (!appId) return null;
  try {
    const res = await fetch(`https://api.steamcmd.net/v1/info/${appId}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const j = await res.json();
    return j?.data?.[appId]?.depots?.branches?.[env.STEAM_BRANCH || def.steam.branch || 'public']?.buildid || null;
  } catch { return null; }
}

module.exports = { installOrUpdate, installedBuildId, latestBuildId, run };
