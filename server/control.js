'use strict';

const gd = require('../shared/gamedef');
const { createAdapter } = require('../shared/adapters');
const { dockerctl } = require('./dockerctl');
const { agent } = require('./agentclient');
const { adoptedCapabilities, mapPorts } = require('./discover');

/**
 * One control surface for two very different kinds of server.
 *
 * - **Managed**: deployed by Floaterr, runs the agent. Everything is an HTTP
 *   call to the agent, which is inside the container and knows where the files
 *   are.
 * - **Adopted**: a container that already existed on the host. There is no
 *   agent, so the manager talks to the game *directly* over its published
 *   ports using the same control adapters, and does lifecycle with plain
 *   `docker start/stop/restart`.
 *
 * The important consequence: adopting a server still gets you a live player
 * list, announcements and clean saves, because the adapters only ever needed a
 * host, a port and a password — the agent was never required for those. What
 * adoption cannot give you is anything that touches the container's filesystem
 * (backups, mods, config files), and those throw a 501 that says so.
 */

const HOST = process.env.FLOATERR_HOST_ADDRESS || 'host.docker.internal';

/**
 * Stand-in for a repo deployment with no catalog game linked: it can be
 * started, stopped and tailed, but there is no protocol to ask it anything.
 */
const GENERIC_DEF = gd.applyDefaults({
  id: 'unlinked',
  name: 'Unlinked server',
  steam: { serverAppId: null },
  runtime: { kind: 'linux', executable: '-', stopGraceSeconds: 60 },
  ports: [],
  control: { type: 'none', capabilities: [] },
  data: { root: '/' },
});

function unsupported(msg) {
  const e = new Error(msg);
  e.status = 501;
  return e;
}

const ADOPTED_FS = (what) =>
  unsupported(`${what} needs the Floaterr agent, which adopted containers do not run. Deploy a fresh server from the Library (and migrate the world) to get this.`);

/**
 * Build the environment an adapter should see for an adopted container:
 * the container's own env, but with each port role rewritten to the HOST port,
 * because that is the only side the manager can reach.
 */
async function adapterEnvFor(server, def) {
  const env = await dockerctl.containerEnv(server.containerName);
  for (const p of await effectivePorts(server, def)) {
    if (p.env && p.host) env[p.env] = String(p.host);
  }
  return env;
}

/**
 * The port roles for a no-agent server.
 *
 * Adopted servers get these at adoption time. Repo servers cannot: the
 * container does not exist until after the image is built, so their registry
 * entry starts with an empty list. Deriving them from the live container here
 * means a repo server's control adapter finds the right *published* port
 * instead of the container-side one, which is never reachable from here.
 */
async function effectivePorts(server, def) {
  if (server.ports && server.ports.length) return server.ports;
  try {
    const info = await dockerctl.inspect(server.containerName);
    const env = {};
    for (const kv of info.Config.Env || []) {
      const i = kv.indexOf('=');
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const ports = [];
    for (const [spec, binds] of Object.entries(info.NetworkSettings.Ports || {})) {
      const [cPort, proto] = spec.split('/');
      for (const b of binds || []) {
        if (!ports.some((p) => p.container === Number(cPort) && p.host === Number(b.HostPort) && p.proto === proto)) {
          ports.push({ container: Number(cPort), host: Number(b.HostPort), proto });
        }
      }
    }
    return mapPorts(def, { env, ports });
  } catch {
    return [];
  }
}

async function directAdapter(server, def) {
  const env = await adapterEnvFor(server, def);
  return { adapter: createAdapter(def, { host: HOST, env }), env };
}

/**
 * @param {object} server registry entry
 * @returns a control object with the same shape for managed and adopted servers
 */
async function controlFor(server) {
  // A server without a linked catalog game (a bare repo deployment) still gets
  // lifecycle and logs; it just has no protocol to speak to the game with.
  const def = server.gameId ? gd.loadGame(server.gameId) : GENERIC_DEF;

  // The agent — not the deployment method — is what decides how we talk to a
  // server. Catalog deployments run it; adopted containers and repo-built
  // images do not, because those bring their own entrypoint.
  if (server.agentUrl) {
    return {
      kind: 'agent',
      def,
      status: () => agent.status(server),
      players: () => agent.players(server),
      announce: (m) => agent.announce(server, m),
      save: () => agent.save(server),
      command: (c) => agent.command(server, c),
      kick: (id, m) => agent.kick(server, id, m),
      ban: (id, m) => agent.ban(server, id, m),
      unban: (id) => agent.unban(server, id),
      pause: () => agent.pause(server),
      resume: () => agent.resume(server),
      launchPlan: () => agent.launchPlan(server),
      backups: () => agent.backups(server),
      createBackup: (l) => agent.createBackup(server, l),
      deleteBackup: (n) => agent.deleteBackup(server, n),
      readConfig: (p) => agent.readConfig(server, p),
      writeConfig: (p, c) => agent.writeConfig(server, p, c),
      mods: () => agent.mods(server),
      installMod: (s) => agent.installMod(server, s),
      removeMod: (id) => agent.removeMod(server, id),
      logs: (t) => agent.logs(server, t),
      start: () => dockerctl.composeUp(server),
      stop: () => dockerctl.composeStop(server, (def.runtime.stopGraceSeconds || 60) + 30),
      restart: () => dockerctl.composeRestart(server, (def.runtime.stopGraceSeconds || 60) + 30),
    };
  }

  // ---- no agent: adopted container, or an image built from a repository ----
  // Repo servers differ from adopted ones in one important way: Floaterr owns
  // their compose file, so settings ARE editable and lifecycle goes through
  // compose rather than raw container commands.
  const isRepo = server.source === 'repo';
  const livePorts = await effectivePorts(server, def);
  const caps = server.capabilities || {
    ...adoptedCapabilities(def, { ...server, ports: livePorts }),
    ...(isRepo ? { settings: true, composeReadable: true, notes: repoNotes(def, server) } : {}),
  };
  const withAdapter = async (fn, capability) => {
    if (!caps.controlReachable) {
      throw unsupported(`Floaterr cannot reach this server's ${def.control.type} port, so "${capability}" is unavailable. ${caps.notes.find((n) => n.includes('not published')) || ''}`.trim());
    }
    const { adapter } = await directAdapter(server, def);
    if (!adapter.supports(capability)) {
      throw unsupported(`${def.name} does not support "${capability}" over ${def.control.type}.`);
    }
    return fn(adapter);
  };

  return {
    kind: 'adopted',
    def,
    capabilities: caps,

    async status() {
      const state = await dockerctl.containerState(server.containerName);
      const out = {
        game: { id: def.id, name: def.name, confidence: def.confidence, control: def.control.type },
        phase: state.status === 'running' ? 'running' : state.status,
        detail: isRepo
          ? `built from ${server.repoUrl ? server.repoUrl.replace(/^https:\/\/(www\.)?/, '') : 'a repository'}${server.commit ? ` @ ${server.commit}` : ''}`
          : 'adopted container (no Floaterr agent)',
        adopted: !isRepo,
        source: server.source || (isRepo ? 'repo' : 'adopted'),
        capabilities: caps.controlReachable ? (def.control.capabilities || []) : [],
        process: { running: state.status === 'running', startedAt: state.startedAt, paused: false, ready: state.status === 'running' },
        players: [],
        info: null,
        install: null,
        update: null,
        lastBackupAt: null,
      };
      if (state.status === 'running' && caps.controlReachable) {
        try {
          const { adapter } = await directAdapter(server, def);
          if (adapter.supports('players')) out.players = await adapter.players();
          if (adapter.supports('info')) out.info = await adapter.info();
        } catch (e) {
          // A server that is up but not yet answering is normal during boot.
          out.detail = `adopted container — control port not answering yet (${e.message})`;
        }
      }
      return out;
    },

    players: () => withAdapter((a) => a.players(), 'players'),
    announce: (m) => withAdapter((a) => a.announce(m), 'announce'),
    save: () => withAdapter((a) => a.save(), 'save'),
    command: (c) => withAdapter((a) => a.command(c), 'command'),
    kick: (id, m) => withAdapter((a) => a.kick(id, m), 'kick'),
    ban: (id, m) => withAdapter((a) => a.ban(id, m), 'ban'),
    unban: (id) => withAdapter((a) => a.unban(id), 'unban'),

    pause: () => { throw ADOPTED_FS('Auto-pause'); },
    resume: () => { throw ADOPTED_FS('Auto-pause'); },
    backups: () => { throw ADOPTED_FS('Backups'); },
    createBackup: () => { throw ADOPTED_FS('Backups'); },
    deleteBackup: () => { throw ADOPTED_FS('Backups'); },
    readConfig: () => { throw ADOPTED_FS('Config-file editing'); },
    writeConfig: () => { throw ADOPTED_FS('Config-file editing'); },
    mods: () => { throw ADOPTED_FS('Mod management'); },
    installMod: () => { throw ADOPTED_FS('Mod management'); },
    removeMod: () => { throw ADOPTED_FS('Mod management'); },

    async launchPlan() { return null; },

    async logs(tail) {
      return { agent: '(adopted container — no Floaterr agent)', game: await dockerctl.logs(server.containerName, tail) };
    },

    // Repo servers have a compose file we own, so use it (that is what applies
    // settings changes). Adopted containers may have no readable compose file
    // at all, so they go through raw container commands, which always work.
    start: () => (isRepo ? dockerctl.composeUp(server) : dockerctl.startContainer(server.containerName)),
    stop: () => (isRepo
      ? dockerctl.composeStop(server, (def.runtime.stopGraceSeconds || 60) + 30)
      : dockerctl.stopContainer(server.containerName, (def.runtime.stopGraceSeconds || 60) + 30)),
    restart: () => (isRepo
      ? dockerctl.composeRestart(server, (def.runtime.stopGraceSeconds || 60) + 30)
      : dockerctl.restartContainer(server.containerName, (def.runtime.stopGraceSeconds || 60) + 30)),
  };
}

function repoNotes(def, server) {
  const notes = [
    `Built from ${server.repoUrl}${server.commit ? ` @ ${server.commit}` : ''}. The image brings its own entrypoint, so the Floaterr agent is not running: no managed backups, mod installs or config-file editing.`,
    'Settings and ports ARE editable — Floaterr owns the override file merged on top of the repository\'s compose, and the clone itself is never modified.',
  ];
  if (!server.gameId) {
    notes.push('No catalog game is linked, so there is no player list or announcements. Link one on this page to enable them.');
  } else if (def.control.type !== 'none') {
    notes.push(`Linked to ${def.name}, so live players and announcements go over ${def.control.type} — provided that port is published.`);
  }
  notes.push('“Update from repo” pulls the latest commit, rebuilds and recreates the container.');
  return notes;
}

module.exports = { controlFor, HOST };
