'use strict';

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./config');

/**
 * Manager-level secret store (mode 0600, in the manager's own data volume).
 *
 * Unlike the per-server design this grew out of, the Steam identity here is
 * global: one sign-in covers every server. That fixes a real bug — a Steam
 * session stored inside a game container is lost the moment that container is
 * recreated, which is exactly what a settings deploy does.
 */

const FILE = path.join(DATA_DIR, 'secrets.json');

function readAll() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}

function writeAll(data) {
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { fs.chmodSync(FILE, 0o600); } catch { /* best effort on odd filesystems */ }
}

function get(scope = 'global') { return readAll()[scope] || {}; }

function set(scope, patch) {
  const all = readAll();
  const cur = all[scope] || {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === '') delete cur[k];
    else cur[k] = v;
  }
  all[scope] = cur;
  writeAll(all);
  return cur;
}

/** What the UI is allowed to see: which credentials exist, never their values. */
function status() {
  const g = get('global');
  return {
    steam: g.steamUsername
      ? { username: g.steamUsername, verified: Boolean(g.steamVerified), signedInAt: g.steamSignedInAt || null }
      : null,
    nexus: g.nexusApiKey
      ? { name: g.nexusName || null, premium: Boolean(g.nexusPremium) }
      : null,
  };
}

module.exports = { get, set, status };
