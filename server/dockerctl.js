'use strict';

const { execFile, spawn } = require('child_process');

/**
 * Thin wrapper over the docker CLI. The manager is the only component with the
 * Docker socket; everything else talks to it through the agent HTTP API.
 *
 * The CLI is used rather than the Engine API on purpose: `docker compose` is
 * the unit of deployment here, and reimplementing compose semantics over the
 * raw API is a large amount of work with no upside for a single-host manager.
 */

function run(cmd, args, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(`${cmd} ${args.join(' ')} failed: ${(stderr || err.message).trim()}`);
        e.stderr = stderr;
        return reject(e);
      }
      resolve({ stdout, stderr });
    });
  });
}

const NETWORK = process.env.FLOATERR_NETWORK || 'floaterr_net';

const dockerctl = {
  run,

  async available() {
    try { await run('docker', ['version', '--format', '{{.Server.Version}}'], 10000); return true; }
    catch { return false; }
  },

  /**
   * All Floaterr containers share one user-defined bridge network so the
   * manager can reach an agent by container name — no host port per server.
   */
  async ensureNetwork() {
    try {
      await run('docker', ['network', 'inspect', NETWORK], 15000);
      return { created: false, name: NETWORK };
    } catch {
      await run('docker', ['network', 'create', NETWORK], 30000);
      return { created: true, name: NETWORK };
    }
  },

  async containerState(name) {
    try {
      const { stdout } = await run('docker', ['inspect', '--format',
        '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.StartedAt}}|{{.State.ExitCode}}',
        name], 15000);
      const [status, health, startedAt, exitCode] = stdout.trim().split('|');
      return { status, health, startedAt, exitCode: Number(exitCode) };
    } catch {
      return { status: 'missing', health: 'none', startedAt: null, exitCode: null };
    }
  },

  /** Full inspect payload for one container. */
  async inspect(name) {
    const { stdout } = await run('docker', ['inspect', name], 20000);
    const arr = JSON.parse(stdout);
    if (!arr.length) throw new Error(`no such container: ${name}`);
    return arr[0];
  },

  /** { KEY: value } of a container's environment. */
  async containerEnv(name) {
    const info = await this.inspect(name);
    const out = {};
    for (const kv of info.Config.Env || []) {
      const i = kv.indexOf('=');
      if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return out;
  },

  /** Every container on the host, with the bits discovery needs. */
  async listContainers() {
    const { stdout } = await run('docker', ['ps', '-a', '--format', '{{.Names}}'], 20000);
    const names = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    const out = [];
    for (const name of names) {
      try {
        const i = await this.inspect(name);
        const env = {};
        for (const kv of i.Config.Env || []) {
          const j = kv.indexOf('=');
          if (j > 0) env[kv.slice(0, j)] = kv.slice(j + 1);
        }
        const ports = [];
        for (const [spec, binds] of Object.entries(i.NetworkSettings.Ports || {})) {
          const [cPort, proto] = spec.split('/');
          for (const b of binds || []) {
            // IPv4 and IPv6 bindings of the same port arrive as two entries.
            if (!ports.some((p) => p.container === Number(cPort) && p.host === Number(b.HostPort) && p.proto === proto)) {
              ports.push({ container: Number(cPort), host: Number(b.HostPort), proto, bindIp: b.HostIp });
            }
          }
        }
        out.push({
          name: i.Name.replace(/^\//, ''),
          image: i.Config.Image,
          state: i.State.Status,
          startedAt: i.State.StartedAt,
          labels: i.Config.Labels || {},
          env,
          ports,
          mounts: (i.Mounts || []).map((m) => ({ type: m.Type, source: m.Source, dest: m.Destination })),
        });
      } catch { /* container vanished mid-scan */ }
    }
    return out;
  },

  // Lifecycle by container name — works for ANY container, including adopted
  // ones whose compose file this manager cannot read.
  startContainer(name) { return run('docker', ['start', name], 120000); },
  stopContainer(name, timeoutSec = 120) { return run('docker', ['stop', '-t', String(timeoutSec), name], 300000); },
  restartContainer(name, timeoutSec = 120) { return run('docker', ['restart', '-t', String(timeoutSec), name], 600000); },

  async stats(name) {
    try {
      const { stdout } = await run('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}', name], 20000);
      const [cpu, mem, memPct] = stdout.trim().split('|');
      return { cpu, mem, memPct };
    } catch { return null; }
  },

  /**
   * Repo-deployed servers use two compose files — the repository's own, plus
   * Floaterr's override — merged left to right, so the clone never has to be
   * modified. Everything else has a single file.
   */
  composeArgs(server, ...rest) {
    const files = server.composeFiles && server.composeFiles.length ? server.composeFiles : [server.composeFile];
    return ['compose', ...files.flatMap((f) => ['-f', f]), '-p', server.composeProject, ...rest];
  },

  /**
   * A repo's compose file often ships more than the game — its own web UI, a
   * backup sidecar, a database. `onlyService` scopes every lifecycle command to
   * the one service Floaterr was asked to manage, so bringing up a game server
   * cannot also start a second manager on a port that is already taken.
   */
  scope(server, args) {
    return server.onlyService ? [...args, server.onlyService] : args;
  },

  composeUp(server, { forceRecreate = false, pull = false } = {}) {
    const args = this.composeArgs(server, 'up', '-d');
    if (forceRecreate) args.push('--force-recreate');
    if (pull) args.push('--pull', 'always');
    return run('docker', this.scope(server, args), 900000);
  },

  // `stop`, not `down`: the container stays created so it reads as "exited"
  // in the UI and Start brings it back without re-pulling anything.
  composeStop(server, timeoutSec = 120) {
    return run('docker', this.scope(server, this.composeArgs(server, 'stop', '-t', String(timeoutSec))), 300000);
  },

  composeRestart(server, timeoutSec = 120) {
    return run('docker', this.scope(server, this.composeArgs(server, 'restart', '-t', String(timeoutSec))), 600000);
  },

  composeDown(server, { volumes = false } = {}) {
    const args = this.composeArgs(server, 'down');
    if (volumes) args.push('-v');
    return run('docker', args, 300000);
  },

  async logs(name, tail = 200) {
    try {
      const { stdout, stderr } = await run('docker', ['logs', '--tail', String(tail), name], 30000);
      return (stdout + stderr).split('\n').slice(-tail).join('\n');
    } catch (e) { return `(could not read logs: ${e.message})`; }
  },

  exec(name, cmd, timeoutMs = 120000) {
    return run('docker', ['exec', name, ...cmd], timeoutMs).then((r) => r.stdout);
  },

  /** Spawn `docker exec -i` and stream — used by the interactive Steam QR login. */
  execStream(name, cmd) {
    return spawn('docker', ['exec', '-i', name, ...cmd]);
  },

  async imageExists(tag) {
    try { await run('docker', ['image', 'inspect', tag], 15000); return true; }
    catch { return false; }
  },

  async listHostPorts() {
    // Every published host port currently in use, so provisioning can refuse a
    // clash before compose fails with a wall of text.
    try {
      const { stdout } = await run('docker', ['ps', '--format', '{{.Ports}}'], 20000);
      const ports = new Set();
      for (const m of stdout.matchAll(/(?:^|,\s*)(?:[\d.]+:)?(\d+)->/g)) ports.add(Number(m[1]));
      return [...ports];
    } catch { return []; }
  },

  async hostInfo() {
    try {
      const { stdout } = await run('docker', ['info', '--format', '{{.NCPU}}|{{.MemTotal}}|{{.ServerVersion}}|{{.OperatingSystem}}'], 20000);
      const [cpus, mem, version, os] = stdout.trim().split('|');
      return { cpus: Number(cpus), memGb: Math.round(Number(mem) / 1073741824), version, os };
    } catch { return null; }
  },
};

module.exports = { dockerctl, run, NETWORK };
