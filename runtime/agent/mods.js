'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { run } = require('./install');

/**
 * Mod installation, inside the game container.
 *
 * The manager decides *what* to install (it owns the browsing UI and the Steam
 * identity); the agent does the fetching and unpacking, because only it knows
 * where the game's files actually are. Every install is recorded in
 * .floaterr/mods.json so the manager can list, remove and re-apply them after
 * the container is recreated.
 *
 * Supported sources:
 *   workshop     — DepotDownloader against the shared Steam session
 *   thunderstore — public zip download, no auth
 *   upload       — base64 payload from the manager (a .zip/.pak/.dll)
 *   url          — direct download of an archive
 */

const SESSION_DIR = process.env.FLOATERR_STEAM_SESSION || '/steam-session';

function registryPath(def) { return path.join(def.data.root, '.floaterr', 'mods.json'); }

function readRegistry(def) {
  try { return JSON.parse(fs.readFileSync(registryPath(def), 'utf8')); } catch { return { mods: [] }; }
}

function writeRegistry(def, reg) {
  fs.mkdirSync(path.dirname(registryPath(def)), { recursive: true });
  fs.writeFileSync(registryPath(def), JSON.stringify(reg, null, 2));
}

function listInstalled(def) {
  const reg = readRegistry(def);
  return reg.mods.map((m) => ({
    ...m,
    present: fs.existsSync(path.join(def.data.root, m.installedTo || '')),
  }));
}

function installRoot(def) {
  const rel = (def.mods && def.mods.installPath) || 'mods';
  return path.join(def.data.root, rel);
}

/**
 * @param {object} body { source, id, name, version, url, filename, contentBase64 }
 */
async function install(def, env, body, log) {
  const platforms = (def.mods && def.mods.platforms) || [];
  const source = String(body.source || '');
  if (!platforms.includes(source) && source !== 'url') {
    const e = new Error(`${def.name} does not support "${source}" mods (supported: ${platforms.join(', ') || 'none'})`);
    e.status = 400;
    throw e;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'floaterr-mod-'));
  try {
    let staged;
    switch (source) {
      case 'workshop': staged = await fetchWorkshop(def, env, body, tmp, log); break;
      case 'thunderstore': staged = await fetchArchive(body.url || thunderstoreUrl(body), tmp, 'mod.zip', log); break;
      case 'url': staged = await fetchArchive(body.url, tmp, 'mod.zip', log); break;
      case 'upload': staged = writeUpload(body, tmp, log); break;
      case 'oxide': staged = writeUpload(body, tmp, log); break;
      default: throw new Error(`unknown mod source: ${source}`);
    }

    const destName = sanitize(body.id || body.name || path.basename(staged));
    const dest = path.join(installRoot(def), destName);
    fs.mkdirSync(dest, { recursive: true });
    await unpackInto(staged, dest, log);

    const entry = {
      id: String(body.id || destName),
      name: body.name || destName,
      source,
      version: body.version || null,
      installedTo: path.relative(def.data.root, dest),
      installedAt: new Date().toISOString(),
    };
    const reg = readRegistry(def);
    reg.mods = reg.mods.filter((m) => m.id !== entry.id);
    reg.mods.push(entry);
    writeRegistry(def, reg);
    log(`mods: installed ${entry.name} (${source}) -> ${entry.installedTo}`);

    return { ok: true, mod: entry, restartRequired: true };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function remove(def, id, log) {
  const reg = readRegistry(def);
  const entry = reg.mods.find((m) => m.id === id);
  if (!entry) { const e = new Error(`mod not installed: ${id}`); e.status = 404; throw e; }
  const full = path.join(def.data.root, entry.installedTo);
  // Guard against a corrupted registry pointing somewhere destructive.
  if (full.startsWith(installRoot(def) + path.sep)) fs.rmSync(full, { recursive: true, force: true });
  reg.mods = reg.mods.filter((m) => m.id !== id);
  writeRegistry(def, reg);
  log(`mods: removed ${entry.name}`);
  return { ok: true, restartRequired: true };
}

/**
 * On boot, re-assert anything the game reads from an env list (ARK's
 * ActiveMods, Palworld's WORKSHOP_MODS) so the installed set and the game's own
 * mod list cannot drift apart after a container recreate.
 */
async function applyPending(def, env, log) {
  const key = def.mods && def.mods.enableEnv;
  if (!key) return;
  const ids = readRegistry(def).mods.map((m) => m.id).filter(Boolean);
  if (!ids.length) return;
  const declared = String(env[key] || '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  const missing = ids.filter((id) => !declared.includes(id));
  if (missing.length) {
    log(`mods: ${missing.length} installed mod(s) not in ${key} — the manager should redeploy to add them: ${missing.join(', ')}`);
  }
}

// ---------------------------------------------------------------- fetchers
async function fetchWorkshop(def, env, body, tmp, log) {
  const appId = (def.mods && def.mods.workshopAppId) || def.steam.clientAppId;
  if (!appId) throw new Error('this game def has no mods.workshopAppId');
  if (!body.id) throw new Error('Workshop item id required');

  const user = env.STEAM_USERNAME || readSessionUser();
  if (!user) throw new Error('No Steam account signed in. Sign in from the Floaterr Steam settings page first — Workshop downloads need an account that owns the game.');

  const out = path.join(tmp, 'ws');
  log(`mods: DepotDownloader app ${appId} pubfile ${body.id} as ${user}`);
  const { code, output } = await run('DepotDownloader',
    ['-app', String(appId), '-pubfile', String(body.id), '-dir', out, '-username', user, '-remember-password'],
    { env: { HOME: SESSION_DIR }, timeoutMs: 30 * 60 * 1000, onLine: (l) => { if (/error|denied|Done|%/i.test(l)) log(`  dd: ${l}`); } });

  if (code !== 0 && !/Done!/.test(output)) {
    if (/not available from this account/i.test(output)) {
      throw new Error(`The signed-in Steam account does not own ${def.name}, so it cannot download Workshop items for it.`);
    }
    throw new Error(`DepotDownloader failed (exit ${code}): ${output.split('\n').filter(Boolean).slice(-2).join(' | ')}`);
  }
  return out;
}

function thunderstoreUrl(body) {
  if (!body.namespace || !body.name || !body.version) {
    throw new Error('Thunderstore installs need namespace, name and version');
  }
  return `https://thunderstore.io/package/download/${body.namespace}/${body.name}/${body.version}/`;
}

async function fetchArchive(u, tmp, filename, log) {
  if (!u) throw new Error('url required');
  if (!/^https:\/\//i.test(u)) throw new Error('only https downloads are allowed');
  log(`mods: downloading ${u}`);
  const res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const file = path.join(tmp, filename);
  fs.writeFileSync(file, buf);
  log(`mods: downloaded ${(buf.length / 1048576).toFixed(1)} MB`);
  return file;
}

function writeUpload(body, tmp, log) {
  if (!body.contentBase64) throw new Error('contentBase64 required for an upload');
  const name = sanitize(body.filename || 'mod.zip');
  const file = path.join(tmp, name);
  const buf = Buffer.from(body.contentBase64, 'base64');
  fs.writeFileSync(file, buf);
  log(`mods: received upload ${name} (${(buf.length / 1048576).toFixed(1)} MB)`);
  return file;
}

// ---------------------------------------------------------------- unpacking
async function unpackInto(staged, dest, log) {
  const st = fs.statSync(staged);
  if (st.isDirectory()) {
    // DepotDownloader hands back a tree; move it wholesale.
    for (const entry of fs.readdirSync(staged)) {
      fs.cpSync(path.join(staged, entry), path.join(dest, entry), { recursive: true });
    }
    return;
  }
  if (/\.zip$/i.test(staged)) {
    const { code, output } = await run('unzip', ['-o', staged, '-d', dest]);
    if (code !== 0) throw new Error(`unzip failed: ${output.split('\n').slice(-2).join(' | ')}`);
    log('mods: unpacked archive');
    return;
  }
  if (/\.tar\.gz$|\.tgz$/i.test(staged)) {
    const { code, output } = await run('tar', ['-xzf', staged, '-C', dest]);
    if (code !== 0) throw new Error(`tar failed: ${output.split('\n').slice(-2).join(' | ')}`);
    return;
  }
  // A bare .pak / .dll / .cs plugin — just place it.
  fs.copyFileSync(staged, path.join(dest, path.basename(staged)));
}

function readSessionUser() {
  try { return JSON.parse(fs.readFileSync(path.join(SESSION_DIR, 'floaterr-account.json'), 'utf8')).username || null; }
  catch { return null; }
}

function sanitize(name) {
  const clean = String(name).replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim();
  if (!clean) throw new Error('invalid mod name');
  return clean;
}

module.exports = { listInstalled, install, remove, applyPending };
