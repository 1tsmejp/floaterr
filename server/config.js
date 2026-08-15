'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Manager-side persistence: the registry of deployed servers, plus append-only
 * history logs. Everything lives in the manager's own data volume — never in a
 * game stack — so destroying a server never destroys the audit trail.
 */

const DATA_DIR = process.env.FLOATERR_DATA_DIR || path.join(__dirname, '..', 'data');
/**
 * Generated stacks live here. This path must be IDENTICAL on the host and
 * inside the manager container: compose resolves relative bind mounts against
 * the compose file's directory, and the Docker daemon then interprets that
 * path on the host. Mount it as `/opt/floaterr/stacks:/opt/floaterr/stacks`.
 * server/index.js checks this at startup and says so loudly if it is wrong.
 */
const STACKS_DIR = process.env.FLOATERR_STACKS_DIR || '/opt/floaterr/stacks';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'compose-backups'), { recursive: true });

const REGISTRY = path.join(DATA_DIR, 'servers.json');

function loadRegistry() {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
  } catch {
    return { servers: [], hostAddress: process.env.FLOATERR_HOST_ADDRESS || null };
  }
}

function saveRegistry(data) {
  const tmp = REGISTRY + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, REGISTRY); // atomic: a crash mid-write must not lose the registry
}

function listServers() { return loadRegistry().servers; }

function getServer(id) {
  const s = listServers().find((x) => x.id === id);
  if (!s) { const e = new Error(`Unknown server: ${id}`); e.status = 404; throw e; }
  return s;
}

function updateServer(id, patch) {
  const data = loadRegistry();
  const s = data.servers.find((x) => x.id === id);
  if (!s) { const e = new Error(`Unknown server: ${id}`); e.status = 404; throw e; }
  Object.assign(s, patch);
  saveRegistry(data);
  return s;
}

function appendHistory(kind, entry) {
  fs.appendFileSync(path.join(DATA_DIR, `${kind}.jsonl`),
    JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

function readHistory(kind, limit = 100) {
  const file = path.join(DATA_DIR, `${kind}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .slice(-limit)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .reverse();
}

module.exports = {
  DATA_DIR, STACKS_DIR, loadRegistry, saveRegistry,
  listServers, getServer, updateServer, appendHistory, readHistory,
};
