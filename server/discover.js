'use strict';

const fs = require('fs');
const gd = require('../shared/gamedef');
const { dockerctl } = require('./dockerctl');
const { listServers, loadRegistry, saveRegistry } = require('./config');

/**
 * Discovery and adoption of game servers that already exist on this host.
 *
 * Floaterr is very often installed onto a host that is *already* running game
 * containers — that is the normal case, not the exception. Making those
 * invisible until you tear them down and redeploy would be the fastest way to
 * make the tool useless, so instead we scan the Docker host, guess which
 * catalog entry each container is, and let you adopt it.
 *
 * An adopted container does NOT run the Floaterr agent, so it gets a reduced
 * feature set. That reduction is computed honestly per server (see
 * `adoptedCapabilities`) and surfaced in the UI rather than discovered when a
 * button does nothing.
 */

// Containers that are Floaterr's own plumbing, never adoption candidates.
const OWN = new Set(['floaterr-manager', 'floaterr-steam']);

/**
 * Score a container against one game definition.
 * Image name is weighted highest: it is the signal least likely to collide.
 */
function score(container, def) {
  const d = def.detect || {};
  const reasons = [];
  let total = 0;

  const image = String(container.image || '').toLowerCase();
  for (const pat of d.imagePatterns || []) {
    if (image.includes(String(pat).toLowerCase())) {
      total += 50;
      reasons.push(`image contains "${pat}"`);
      break;
    }
  }

  let envHits = 0;
  for (const k of d.envKeys || []) if (k in container.env) envHits++;
  if (envHits) {
    total += Math.min(envHits * 8, 24);
    reasons.push(`${envHits} characteristic env var(s)`);
  }

  for (const [k, re] of Object.entries(d.envMatch || {})) {
    if (container.env[k] && new RegExp(re, 'i').test(container.env[k])) {
      total += 30;
      reasons.push(`${k} matches ${re}`);
    }
  }

  const cPorts = new Set(container.ports.map((p) => p.container));
  const portHits = (d.ports || []).filter((p) => cPorts.has(p)).length;
  if (portHits) {
    total += Math.min(portHits * 10, 30);
    reasons.push(`${portHits} characteristic port(s)`);
  }

  const dests = container.mounts.map((m) => m.dest);
  for (const p of d.paths || []) {
    if (dests.includes(p)) { total += 15; reasons.push(`mounts ${p}`); }
  }

  return { total, reasons };
}

/**
 * Scan the host.
 * @returns {Promise<{candidates: Array, ignored: Array}>}
 */
async function scan() {
  const containers = await dockerctl.listContainers();
  const registered = new Set(listServers().map((s) => s.containerName));
  const games = gd.loadCatalog().filter((g) => !g.broken);

  const candidates = [];
  const ignored = [];

  for (const c of containers) {
    if (OWN.has(c.name)) continue;
    if (registered.has(c.name)) continue;

    // A single weak signal is not evidence. The image name alone scores 50,
    // which is enough to make a game's *manager* or *backup sidecar* look like
    // the game itself (palworld-manager matched "palworld" and nothing else on
    // the first live run). Demand either two independent signals or a very
    // strong total before offering a match.
    const scored = games
      .map((g) => ({ game: g, ...score(c, g) }))
      .filter((s) => s.total >= 70 || (s.total >= 30 && s.reasons.length >= 2))
      .sort((a, b) => b.total - a.total);

    // Anything publishing a UDP port is plausibly a game server even if no
    // definition matched — surface it so it can be adopted as custom-*.
    const looksLikeGame = c.ports.some((p) => p.proto === 'udp');

    if (!scored.length) {
      if (looksLikeGame) {
        candidates.push({
          container: summarise(c),
          matches: [],
          note: 'Publishes UDP ports but matches no catalog entry. Adopt it as Custom (Linux/Wine) and pick the right game manually.',
        });
      } else {
        ignored.push({ name: c.name, image: c.image, reason: 'no game signals' });
      }
      continue;
    }

    candidates.push({
      container: summarise(c),
      matches: scored.slice(0, 3).map((s) => ({
        gameId: s.game.id,
        gameName: s.game.name,
        icon: s.game.icon,
        confidence: s.total >= 70 ? 'high' : s.total >= 45 ? 'medium' : 'low',
        score: s.total,
        reasons: s.reasons,
      })),
    });
  }

  return { candidates, ignored };
}

function summarise(c) {
  return {
    name: c.name,
    image: c.image,
    state: c.state,
    startedAt: c.startedAt,
    ports: c.ports,
    composeProject: c.labels['com.docker.compose.project'] || null,
    composeFile: c.labels['com.docker.compose.project.config_files'] || null,
    composeService: c.labels['com.docker.compose.service'] || null,
    // Values are deliberately omitted: a container's env routinely holds
    // admin and RCON passwords, and this list is rendered in a browser.
    envKeys: Object.keys(c.env).sort(),
    mounts: c.mounts.map((m) => m.dest),
  };
}

/**
 * Map a game definition's port roles onto what the container actually
 * publishes. The definition's defaults are a hint, not the truth — an existing
 * server has usually been moved off them (the live Palworld server here runs
 * its query port on 27016 and its REST API on host 8312).
 */
function mapPorts(def, container) {
  const used = new Set();
  return def.ports.map((p) => {
    const wantContainerPort = Number(container.env[p.env] || p.container);
    const match =
      container.ports.find((b) => b.container === wantContainerPort && b.proto === p.proto && !used.has(key(b))) ||
      container.ports.find((b) => b.container === p.container && b.proto === p.proto && !used.has(key(b)));
    if (match) used.add(key(match));
    return {
      name: p.name,
      label: p.label || p.name,
      host: match ? match.host : null,
      container: match ? match.container : wantContainerPort,
      proto: p.proto,
      public: p.public !== false,
      sameHostPort: Boolean(p.sameHostPort),
      env: p.env,
      // A role with no published mapping cannot be reached from the manager.
      unpublished: !match,
    };
  });
  function key(b) { return `${b.host}/${b.proto}`; }
}

/**
 * What an adopted server can actually do. Computed, not assumed.
 */
function adoptedCapabilities(def, entry) {
  const control = def.control || { type: 'none', capabilities: [] };
  const controlPort = (entry.ports || []).find((p) => p.name === control.port);
  const reachable = Boolean(controlPort && controlPort.host);
  const composeReadable = Boolean(entry.composeFile && fs.existsSync(entry.composeFile));

  return {
    lifecycle: true,                       // docker start/stop/restart always works
    logs: true,
    control: reachable ? control.capabilities || [] : [],
    controlReachable: reachable,
    settings: composeReadable,
    composeReadable,
    // Everything below needs the in-container agent.
    backups: false,
    mods: false,
    configFiles: false,
    notes: buildNotes({ reachable, composeReadable, control, controlPort, entry }),
  };
}

function buildNotes({ reachable, composeReadable, control, controlPort, entry }) {
  const notes = [];
  notes.push('Adopted container: it does not run the Floaterr agent, so backups, mod installs and config-file editing are not available. Start/stop/restart, logs and live status work.');
  if (!reachable && control.type !== 'none') {
    notes.push(controlPort
      ? `The ${control.type} port (${control.port}) is not published to the host, so Floaterr cannot reach it for player lists or announcements.`
      : `This game's control port role "${control.port}" was not found on the container.`);
  }
  if (!composeReadable) {
    notes.push(entry.composeFile
      ? `Its compose file (${entry.composeFile}) is not readable from the manager container, so settings cannot be edited here. Bind-mount that path into the manager to enable it.`
      : 'No docker-compose file was detected, so settings cannot be edited here.');
  }
  notes.push('To get the full feature set, deploy a fresh server from the Library and migrate the world across.');
  return notes;
}

/**
 * Adopt a container into the registry.
 * @param {{containerName: string, gameId: string, id?: string, name?: string}} input
 */
async function adopt(input) {
  const containerName = String(input.containerName || '').trim();
  if (!containerName) throw bad('containerName is required');

  const registry = loadRegistry();
  if (registry.servers.some((s) => s.containerName === containerName)) {
    throw bad(`${containerName} is already managed by Floaterr`);
  }

  const def = gd.loadGame(input.gameId);
  const containers = await dockerctl.listContainers();
  const container = containers.find((c) => c.name === containerName);
  if (!container) throw bad(`no such container: ${containerName}`);

  const id = String(input.id || containerName).trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 31);
  if (registry.servers.some((s) => s.id === id)) throw bad(`a server with id "${id}" already exists`);

  const ports = mapPorts(def, container);
  const composeFile = container.labels['com.docker.compose.project.config_files'] || null;

  const entry = {
    id,
    name: input.name || container.env.SERVER_NAME || containerName,
    gameId: def.id,
    gameName: def.name,
    runtime: def.runtime.kind,
    image: container.image,
    adopted: true,
    containerName,
    composeFile,
    composeProject: container.labels['com.docker.compose.project'] || null,
    serviceName: container.labels['com.docker.compose.service'] || null,
    agentUrl: null,
    ports,
    adoptedAt: new Date().toISOString(),
  };
  entry.capabilities = adoptedCapabilities(def, entry);

  registry.servers.push(entry);
  saveRegistry(registry);
  return entry;
}

function bad(msg) { const e = new Error(msg); e.status = 400; return e; }

module.exports = { scan, adopt, score, mapPorts, adoptedCapabilities };
