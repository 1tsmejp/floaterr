'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * Save backups: a gzipped tar of the paths the game def declares, written to
 * the data volume under .floaterr/backups so they survive container recreation
 * and are visible to the manager over the agent API.
 *
 * A backup is always preceded by a control-plane save when the game supports
 * one — a tar of a half-written world is worse than no backup, because it
 * looks like a good one.
 */

function backupDir(def) {
  return path.join(def.data.root, '.floaterr', 'backups');
}

function list(def) {
  const dir = backupDir(def);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.tar.gz'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, size: st.size, created: st.mtime.toISOString() };
    })
    .sort((a, b) => b.created.localeCompare(a.created));
}

/**
 * @param {object} def
 * @param {{label?: string, keep?: number, log?: Function}} opts
 */
function create(def, { label = 'manual', keep = 20, log = () => {} } = {}) {
  const dir = backupDir(def);
  fs.mkdirSync(dir, { recursive: true });

  const paths = (def.data.backupPaths || []).filter((p) => {
    const full = path.join(def.data.root, p);
    if (fs.existsSync(full)) return true;
    log(`backup: skipping ${p || '(root)'} — not present yet`);
    return false;
  });
  if (!paths.length) return Promise.reject(new Error('nothing to back up yet — the server has not created its save files'));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '');
  const name = `${def.id}-${label}-${stamp}.tar.gz`;
  const out = path.join(dir, name);

  return new Promise((resolve, reject) => {
    // --exclude keeps a backup from swallowing previous backups.
    const args = ['-czf', out, '-C', def.data.root, '--exclude', './.floaterr/backups', ...paths.map((p) => p || '.')];
    const child = spawn('tar', args);
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      // tar exits 1 for "file changed as we read it", which is routine on a
      // live server and does not invalidate the archive.
      if (code === 0 || (code === 1 && fs.existsSync(out))) {
        const size = fs.statSync(out).size;
        log(`backup: wrote ${name} (${(size / 1048576).toFixed(1)} MB)`);
        prune(def, keep, log);
        resolve({ name, size, created: new Date().toISOString(), warnings: code === 1 ? err.trim().split('\n').slice(0, 3) : [] });
      } else {
        try { fs.unlinkSync(out); } catch { /* nothing written */ }
        reject(new Error(`tar failed (exit ${code}): ${err.trim().split('\n').slice(-2).join(' | ')}`));
      }
    });
    child.on('error', reject);
  });
}

function prune(def, keep, log = () => {}) {
  const all = list(def);
  // Scheduled backups are pruned; anything a human asked for is kept.
  const auto = all.filter((b) => b.name.includes('-scheduled-'));
  for (const b of auto.slice(keep)) {
    try { fs.unlinkSync(path.join(backupDir(def), b.name)); log(`backup: pruned ${b.name}`); } catch { /* raced */ }
  }
}

function remove(def, name) {
  if (!/^[\w.\-]+\.tar\.gz$/.test(name)) throw new Error('bad backup name');
  fs.unlinkSync(path.join(backupDir(def), name));
}

function pathOf(def, name) {
  if (!/^[\w.\-]+\.tar\.gz$/.test(name)) throw new Error('bad backup name');
  return path.join(backupDir(def), name);
}

module.exports = { list, create, remove, pathOf, backupDir };
