'use strict';

const fs = require('fs');
const path = require('path');
const gd = require('../shared/gamedef');
const { loadRegistry, saveRegistry, STACKS_DIR, getServer } = require('./config');
const { dockerctl, NETWORK } = require('./dockerctl');
const { readPorts } = require('./compose');

/**
 * Turns "deploy Valheim on port 2456" into a docker-compose stack.
 *
 * The generated stack is deliberately readable: a human should be able to open
 * it, understand it, edit it by hand, and have Floaterr keep working. That is
 * why the environment block is a plain map with the game's real setting names
 * rather than an opaque blob.
 *
 * Each stack directory holds:
 *   docker-compose.yml   the stack
 *   game.json            a PINNED copy of the game definition
 *
 * Pinning matters: updating the catalog must not silently change how a running
 * server launches. "Refresh definition" is an explicit action.
 */

const IMAGES = {
  linux: process.env.FLOATERR_RUNTIME_LINUX || 'floaterr/runtime:linux',
  wine: process.env.FLOATERR_RUNTIME_WINE || 'floaterr/runtime:wine',
};

function assertStacksDir() {
  if (!fs.existsSync(STACKS_DIR)) {
    const e = new Error(`Stack directory ${STACKS_DIR} does not exist. Bind-mount it at the SAME path on host and container (see README).`);
    e.status = 500;
    throw e;
  }
}

// ---------------------------------------------------------------- validation
async function validate(input, def) {
  const errors = [];
  const registry = loadRegistry();

  const id = String(input.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(id)) errors.push('Server id must be 2-31 characters: lowercase letters, digits and dashes');
  if (registry.servers.some((s) => s.id === id)) errors.push(`A server with id "${id}" already exists`);

  const lint = gd.lintGame(def);
  if (!lint.ok) errors.push(`Game definition "${def.id}" is invalid: ${lint.errors.join('; ')}`);

  const settings = { ...gd.defaults(def), ...(input.settings || {}) };
  if (!gd.effectiveAppId(def, settings)) {
    errors.push(`${def.name} has no Steam app-id. Set STEAM_APP_ID in the deploy form (find the DEDICATED SERVER app-id on SteamDB).`);
  }

  // Required settings must be present now, not discovered on first boot.
  for (const s of def.settings.filter((x) => x.required)) {
    const v = settings[s.key];
    if (v === undefined || v === null || String(v).trim() === '') errors.push(`${s.label} is required`);
  }

  // Port conflicts — against other Floaterr servers and against the host.
  const wanted = resolvePorts(def, settings);
  const usedByUs = new Map();
  for (const s of registry.servers) {
    try {
      for (const p of readPorts(s.composeFile, s.serviceName)) usedByUs.set(`${p.host}/${p.proto}`, s.id);
    } catch { /* stack file gone; ignore */ }
  }
  const hostPorts = new Set(await dockerctl.listHostPorts());
  for (const p of wanted) {
    const key = `${p.host}/${p.proto}`;
    if (usedByUs.has(key)) errors.push(`Port ${p.host}/${p.proto} (${p.name}) is already used by server "${usedByUs.get(key)}"`);
    else if (hostPorts.has(p.host)) errors.push(`Port ${p.host} (${p.name}) is already published by another container on this host`);
  }
  const seen = new Set();
  for (const p of wanted) {
    const key = `${p.host}/${p.proto}`;
    if (seen.has(key)) errors.push(`Port ${p.host}/${p.proto} is assigned to two different roles on this server`);
    seen.add(key);
  }

  if (errors.length) {
    const e = new Error('Validation failed: ' + errors.join('; '));
    e.status = 400;
    e.details = errors;
    throw e;
  }
  return { id, settings, ports: wanted, warnings: lint.warnings };
}

/** Effective host/container port mapping for every port the game declares. */
function resolvePorts(def, settings) {
  return def.ports.map((p) => {
    const setting = def.settings.find((s) => s.portRef === p.name);
    const host = Number((setting && settings[setting.key]) ?? settings[p.env] ?? p.container);
    return {
      name: p.name,
      label: p.label || p.name,
      host,
      container: p.sameHostPort ? host : p.container,
      proto: p.proto,
      public: p.public !== false,
      sameHostPort: Boolean(p.sameHostPort),
      env: p.env,
    };
  });
}

// ---------------------------------------------------------------- generation
function composeYaml({ id, name, def, settings, ports, image }) {
  /**
   * Emit a value for the compose environment block.
   *
   * Type-aware on purpose. A password of "1234567890" written unquoted is
   * parsed back as an integer, and the container then receives a value that
   * may be re-rendered in exponent form — an authentication failure that looks
   * like nothing at all. Only settings the definition declares numeric or
   * boolean are emitted bare; everything else is quoted.
   */
  const NUMERIC = new Set(['int', 'float', 'port']);
  const q = (v, spec) => {
    if (spec && NUMERIC.has(spec.type)) return String(Number(v));
    if (spec && spec.type === 'bool') return /^(1|true|yes|on)$/i.test(String(v)) ? 'true' : 'false';
    return JSON.stringify(String(v));
  };

  const envLines = [];
  const grouped = new Map();
  for (const s of def.settings) {
    if (settings[s.key] === undefined || settings[s.key] === null) continue;
    if (!grouped.has(s.group)) grouped.set(s.group, []);
    grouped.get(s.group).push(s);
  }
  for (const [group, list] of grouped) {
    envLines.push(`      # --- ${group} ---`);
    for (const s of list) envLines.push(`      ${s.key}: ${q(settings[s.key], s)}`);
  }
  // Port env vars the def declares but no setting owns.
  const portEnvExtras = ports.filter((p) => p.env && !def.settings.some((s) => s.key === p.env));
  if (portEnvExtras.length) {
    envLines.push(`      # --- Ports ---`);
    for (const p of portEnvExtras) envLines.push(`      ${p.env}: ${p.host}`);
  }
  // Anything the operator added that the game def does not model.
  const extras = Object.keys(settings).filter((k) => !def.settings.some((s) => s.key === k) && !ports.some((p) => p.env === k));
  if (extras.length) {
    envLines.push(`      # --- Custom (not part of the ${def.name} definition) ---`);
    for (const k of extras) envLines.push(`      ${k}: ${q(settings[k])}`);
  }

  const portLines = ports.map((p) => {
    const bind = p.public ? '' : '127.0.0.1:';
    const note = p.public ? '' : `  # ${p.label} — bound to localhost, never forward this`;
    return `      - "${bind}${p.host}:${p.container}/${p.proto}"${note || `  # ${p.label}`}`;
  });

  return `# Generated by Floaterr. Safe to edit by hand — settings deploys
# round-trip this file and keep your comments and additions.
#
# Game:    ${def.name} (${def.id}, confidence: ${def.confidence})
# Runtime: ${def.runtime.kind} (${image})
name: floaterr-${id}

services:
  game:
    image: ${image}
    container_name: floaterr-${id}
    hostname: floaterr-${id}
    restart: unless-stopped
    stop_grace_period: ${(def.runtime.stopGraceSeconds || 60) + 30}s
    ports:
${portLines.join('\n')}
    environment:
      FLOATERR_SERVER_ID: ${id}
      FLOATERR_AGENT_TOKEN: \${FLOATERR_AGENT_TOKEN:-}
${envLines.join('\n')}
    volumes:
      - gamedata:/gamedata
      # Pinned copy of the game definition. "Refresh definition" in the UI
      # updates it from the catalog; nothing else touches it.
      - ${path.join(STACKS_DIR, id, 'game.json')}:/floaterr/game.json:ro
      # Shared Steam session: Workshop downloads and non-anonymous installs.
      - floaterr_steam:/steam-session
    networks:
      - ${NETWORK}

volumes:
  gamedata:
    name: floaterr-${id}-data
  floaterr_steam:
    name: floaterr_steam
    external: true

networks:
  ${NETWORK}:
    external: true
`;
}

// ---------------------------------------------------------------- API
/**
 * Create a stack and register the server. Does NOT start it — the server
 * appears in the UI as "not launched" so every setting can still be reviewed.
 */
async function createServer(input) {
  assertStacksDir();
  await dockerctl.ensureNetwork();
  await ensureSteamVolume();

  const def = gd.loadGame(input.gameId);
  const { id, settings, ports, warnings } = await validate(input, def);

  const dir = path.join(STACKS_DIR, id);
  const composeFile = path.join(dir, 'docker-compose.yml');
  if (fs.existsSync(composeFile)) {
    const e = new Error(`A stack already exists at ${composeFile} — pick a different id or remove it first`);
    e.status = 409;
    throw e;
  }

  const image = IMAGES[def.runtime.kind];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'game.json'), JSON.stringify(def, null, 2));
  fs.writeFileSync(composeFile, composeYaml({ id, name: input.name, def, settings, ports, image }));

  const entry = {
    id,
    name: input.name || settings.SERVER_NAME || def.name,
    gameId: def.id,
    gameName: def.name,
    runtime: def.runtime.kind,
    image,
    composeFile,
    composeProject: `floaterr-${id}`,
    serviceName: 'game',
    containerName: `floaterr-${id}`,
    agentUrl: `http://floaterr-${id}:${process.env.FLOATERR_AGENT_PORT || 8300}`,
    ports,
    createdAt: new Date().toISOString(),
  };

  const registry = loadRegistry();
  registry.servers.push(entry);
  saveRegistry(registry);

  return { ...entry, warnings, imageAvailable: await dockerctl.imageExists(image) };
}

/**
 * The shared Steam session volume is declared external so every stack refers
 * to the same one; create it up front rather than making the user do it.
 */
async function ensureSteamVolume() {
  try { await dockerctl.run('docker', ['volume', 'inspect', 'floaterr_steam'], 15000); }
  catch { await dockerctl.run('docker', ['volume', 'create', 'floaterr_steam'], 30000); }
}

/** Re-pin the stack's game.json from the current catalog. */
function refreshDefinition(id) {
  const server = getServer(id);
  const def = gd.loadGame(server.gameId);
  const lint = gd.lintGame(def);
  if (!lint.ok) { const e = new Error(`catalog entry is invalid: ${lint.errors.join('; ')}`); e.status = 400; throw e; }
  const target = path.join(path.dirname(server.composeFile), 'game.json');
  const before = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : null;
  fs.writeFileSync(target, JSON.stringify(def, null, 2));
  return {
    ok: true,
    changed: JSON.stringify(before) !== JSON.stringify(def),
    warnings: lint.warnings,
    note: 'Restart the server to pick up the new definition.',
  };
}

/** Unregister. Files and volumes survive unless explicitly destroyed. */
async function removeServer(id, { destroyFiles = false, destroyData = false } = {}) {
  const registry = loadRegistry();
  const idx = registry.servers.findIndex((s) => s.id === id);
  if (idx === -1) { const e = new Error(`unknown server: ${id}`); e.status = 404; throw e; }
  const entry = registry.servers[idx];

  // An adopted container was not created by Floaterr, so removing it here only
  // ever means "stop managing it". Tearing down someone else's stack — or
  // deleting a world Floaterr never owned — is not ours to do.
  if (entry.adopted) {
    registry.servers.splice(idx, 1);
    saveRegistry(registry);
    return {
      removed: id, filesDestroyed: false, dataDestroyed: false, adopted: true,
      note: `Stopped managing ${entry.containerName}. The container and its data are untouched and still running.`,
    };
  }

  await dockerctl.composeDown(entry, { volumes: destroyData }).catch(() => {});

  registry.servers.splice(idx, 1);
  saveRegistry(registry);

  let filesDestroyed = false;
  if (destroyFiles && entry.composeFile && entry.composeFile.startsWith(STACKS_DIR + path.sep)) {
    fs.rmSync(path.dirname(entry.composeFile), { recursive: true, force: true });
    filesDestroyed = true;
  }
  return { removed: id, filesDestroyed, dataDestroyed: Boolean(destroyData) };
}

module.exports = { createServer, removeServer, refreshDefinition, resolvePorts, composeYaml, validate, IMAGES };
