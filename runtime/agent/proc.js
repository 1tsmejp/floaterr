'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

/**
 * Launches and supervises the game process.
 *
 * Two things here are load-bearing and easy to get wrong:
 *
 *  1. **Stop signal.** Docker sends SIGTERM. Some games only flush their world
 *     on SIGINT (Valheim, Satisfactory) — sending the wrong one silently loses
 *     progress. The game def declares which, and this module translates.
 *  2. **Wine.** Under Wine the game is a grandchild of `wine`, so signalling
 *     our direct child does nothing useful. `wineserver -k` is what actually
 *     brings the prefix down, and a SIGSTOPped process must be resumed before
 *     it can act on a shutdown at all.
 */

const RING = 4000; // console lines kept in memory for the logs endpoint

class GameProcess {
  constructor(def, { log }) {
    this.def = def;
    this.log = log;
    this.child = null;
    this.pid = null;
    this.startedAt = null;
    this.exitCode = null;
    this.paused = false;
    this.ready = false;
    this.lines = [];
    this.stopping = false;
    this.readyRe = def.runtime.readyLog ? new RegExp(def.runtime.readyLog, 'i') : null;
  }

  get running() { return Boolean(this.child) && this.exitCode === null; }

  push(line) {
    this.lines.push(line);
    if (this.lines.length > RING) this.lines.splice(0, this.lines.length - RING);
    if (!this.ready && this.readyRe && this.readyRe.test(line)) {
      this.ready = true;
      this.log('game: ready (matched readyLog)');
    }
  }

  tail(n = 200) { return this.lines.slice(-n).join('\n'); }

  /**
   * @param {{exe: string, argv: string[], workdir: string, processEnv: object}} plan
   */
  start(plan) {
    if (this.running) throw new Error('already running');
    const wine = this.def.runtime.kind === 'wine';

    fs.mkdirSync(plan.workdir, { recursive: true });
    // Not every game ships its binary executable out of the depot.
    try { fs.chmodSync(plan.exe, 0o755); } catch { /* wine .exe / already ok */ }

    const cmd = wine ? (process.env.WINE_BIN || 'wine') : plan.exe;
    const args = wine ? [plan.exe, ...plan.argv] : plan.argv;

    this.log(`game: exec ${cmd} ${args.map(q).join(' ')}`);
    this.log(`game: cwd ${plan.workdir}`);

    this.exitCode = null;
    this.ready = false;
    this.stopping = false;
    this.child = spawn(cmd, args, {
      cwd: plan.workdir,
      env: { ...process.env, ...plan.processEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.pid = this.child.pid;
    this.startedAt = new Date().toISOString();

    const onData = (buf) => {
      for (const line of buf.toString().split('\n')) {
        if (line.trim()) { this.push(line.trimEnd()); process.stdout.write(line.trimEnd() + '\n'); }
      }
    };
    this.child.stdout.on('data', onData);
    this.child.stderr.on('data', onData);

    this.child.on('exit', (code, signal) => {
      this.exitCode = code === null ? -1 : code;
      this.log(`game: exited code=${code} signal=${signal || 'none'}`);
    });
    this.child.on('error', (e) => {
      this.exitCode = -1;
      this.log(`game: failed to start — ${e.message}`);
    });

    return this.pid;
  }

  /** Graceful stop honouring the def's stop signal, escalating if ignored. */
  async stop() {
    if (!this.running) return;
    this.stopping = true;
    const grace = (this.def.runtime.stopGraceSeconds || 60) * 1000;

    // A frozen (auto-paused) game cannot process a shutdown request.
    if (this.paused) await this.resume();

    if (this.def.runtime.kind === 'wine') {
      this.log('game: stopping wine prefix (wineserver -k)');
      await exec('wineserver', ['-k']).catch(() => {});
    } else {
      const sig = this.def.runtime.stopSignal || 'SIGTERM';
      this.log(`game: sending ${sig} (grace ${grace / 1000}s)`);
      try { this.child.kill(sig); } catch { /* already gone */ }
    }

    const deadline = Date.now() + grace;
    while (this.running && Date.now() < deadline) await sleep(500);
    if (this.running) {
      this.log('game: did not exit within the grace period — SIGKILL');
      try { this.child.kill('SIGKILL'); } catch { /* gone */ }
      await sleep(1000);
    }
  }

  /**
   * Auto-pause: SIGSTOP the game so world time and CPU use stop while nobody
   * is online. Matched by process name because under Wine our direct child is
   * the loader, not the game.
   */
  async pause() {
    const match = this.def.runtime.processMatch;
    if (!match) throw new Error('this game def has no runtime.processMatch, so it cannot be paused safely');
    if (this.paused) return;
    await exec('pkill', ['-STOP', '-f', match]);
    this.paused = true;
    this.log('game: paused (SIGSTOP)');
  }

  async resume() {
    const match = this.def.runtime.processMatch;
    if (!match || !this.paused) { this.paused = false; return; }
    await exec('pkill', ['-CONT', '-f', match]).catch(() => {});
    this.paused = false;
    this.log('game: resumed (SIGCONT)');
  }
}

function exec(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => (/\s/.test(s) ? `"${s}"` : s);

module.exports = { GameProcess, sleep };
