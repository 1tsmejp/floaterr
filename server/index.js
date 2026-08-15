'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const gd = require('../shared/gamedef');
const { listServers, getServer, updateServer, appendHistory, readHistory, STACKS_DIR, DATA_DIR } = require('./config');
const { dockerctl, NETWORK } = require('./dockerctl');
const { readEnv } = require('./compose');
const provision = require('./provision');
const discover = require('./discover');
const repo = require('./repo');
const { controlFor } = require('./control');
const { agent } = require('./agentclient'); // only for proxying backup downloads
const { startDeploy, getJob, listJobs } = require('./deploy');
const workshop = require('./workshop');
const steam = require('./steam');
const secrets = require('./secrets');

const app = express();
// Large enough for a base64-encoded mod upload (the UI caps the file at 48 MB,
// which is ~64 MB encoded); everything else is tiny.
app.use(express.json({ limit: '96mb' }));

// ---------------------------------------------------------------- auth
const PASSWORD = process.env.MANAGER_PASSWORD;
if (PASSWORD) {
  app.use((req, res, next) => {
    const [, b64] = (req.headers.authorization || '').split(' ');
    const [, pass] = Buffer.from(b64 || '', 'base64').toString().split(':');
    if (pass === PASSWORD) return next();
    res.set('WWW-Authenticate', 'Basic realm="floaterr"').status(401).send('Auth required');
  });
} else {
  console.warn('[floaterr] MANAGER_PASSWORD is not set — the UI is UNAUTHENTICATED. Do not expose this port.');
}

app.use(express.static(path.join(__dirname, '..', 'public')));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  res.status(e.status || 500).json({ error: e.message, details: e.details, unsupported: e.unsupported });
});
const bad = (msg) => { const e = new Error(msg); e.status = 400; return e; };

// ---------------------------------------------------------------- catalog
app.get('/api/catalog', wrap(async (req, res) => {
  const games = gd.loadCatalog().map((g) => {
    if (g.broken) return { id: g.id, name: g.id, broken: g.broken };
    const lint = gd.lintGame(g);
    return {
      id: g.id, name: g.name, icon: g.icon, blurb: g.blurb, tags: g.tags,
      confidence: g.confidence, runtime: g.runtime.kind,
      control: g.control.type,
      modPlatforms: g.mods.platforms || [],
      resources: g.resources,
      appId: g.steam.serverAppId,
      needsAppId: !g.steam.serverAppId,
      settingsCount: g.settings.length,
      ok: lint.ok, warnings: lint.warnings,
    };
  });
  res.json({ games, images: provision.IMAGES });
}));

app.get('/api/catalog/:gameId', wrap(async (req, res) => {
  const def = gd.loadGame(req.params.gameId);
  res.json({
    ...def,
    groups: gd.settingGroups(def),
    lint: gd.lintGame(def),
    defaults: gd.defaults(def),
    image: provision.IMAGES[def.runtime.kind],
    imageAvailable: await dockerctl.imageExists(provision.IMAGES[def.runtime.kind]),
  });
}));

// ---------------------------------------------------------------- host
app.get('/api/host', wrap(async (req, res) => {
  const dockerOk = await dockerctl.available();
  const stacksOk = fs.existsSync(STACKS_DIR);
  res.json({
    docker: dockerOk,
    info: dockerOk ? await dockerctl.hostInfo() : null,
    network: NETWORK,
    stacksDir: STACKS_DIR,
    stacksDirPresent: stacksOk,
    dataDir: DATA_DIR,
    images: {
      linux: { tag: provision.IMAGES.linux, present: dockerOk ? await dockerctl.imageExists(provision.IMAGES.linux) : false },
      wine: { tag: provision.IMAGES.wine, present: dockerOk ? await dockerctl.imageExists(provision.IMAGES.wine) : false },
    },
    steam: secrets.status().steam,
    usedPorts: dockerOk ? await dockerctl.listHostPorts() : [],
    authenticated: Boolean(PASSWORD),
  });
}));

// ---------------------------------------------------------------- servers
app.get('/api/servers', wrap(async (req, res) => {
  const out = await Promise.all(listServers().map(async (s) => {
    const container = await dockerctl.containerState(s.containerName);
    let status = null;
    if (container.status === 'running') {
      status = await (await controlFor(s)).status().catch((e) => ({ phase: 'unreachable', detail: e.message }));
    }
    return {
      id: s.id, name: s.name, gameId: s.gameId, gameName: s.gameName, runtime: s.runtime,
      adopted: Boolean(s.adopted),
      source: s.source || (s.adopted ? 'adopted' : 'catalog'),
      ports: s.ports, container,
      phase: status ? status.phase : (container.status === 'missing' ? 'not-deployed' : container.status),
      detail: status ? status.detail : null,
      players: status ? status.players : [],
      info: status ? status.info : null,
      paused: status ? status.process?.paused : false,
      update: status ? status.update : null,
      lastBackupAt: status ? status.lastBackupAt : null,
    };
  }));
  res.json(out);
}));

// ---- discovery & adoption -----------------------------------------------
// Floaterr is usually installed onto a host that already runs game containers.
app.get('/api/discover', wrap(async (req, res) => res.json(await discover.scan())));

app.post('/api/servers/adopt', wrap(async (req, res) => {
  const entry = await discover.adopt(req.body || {});
  appendHistory('servers', { action: 'adopt', serverId: entry.id, container: entry.containerName, gameId: entry.gameId });
  res.status(201).json(entry);
}));

app.post('/api/servers', wrap(async (req, res) => {
  const entry = await provision.createServer(req.body || {});
  appendHistory('servers', { action: 'create', serverId: entry.id, gameId: entry.gameId });
  res.status(201).json(entry);
}));

// ---- deploy from a git repository ---------------------------------------
// For games someone has already packaged well (often the operator themselves).
app.post('/api/repo/preview', wrap(async (req, res) => res.json(await repo.preview(req.body || {}))));

app.post('/api/servers/from-repo', wrap(async (req, res) => {
  const entry = await repo.createFromRepo(req.body || {});
  appendHistory('servers', { action: 'create-from-repo', serverId: entry.id, repoUrl: entry.repoUrl, commit: entry.commit });
  res.status(201).json(entry);
}));

// Build is separate from create so the UI can show progress on a long step
// rather than holding one request open for ten minutes.
app.post('/api/servers/:id/build', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  if (s.source !== 'repo') throw bad('this server was not deployed from a repository');
  const { stdout, stderr } = await repo.build(s);
  res.json({ ok: true, output: (stdout + stderr).split('\n').slice(-40).join('\n') });
}));

app.post('/api/servers/:id/update-repo', wrap(async (req, res) => {
  const result = await repo.update(req.params.id);
  appendHistory('servers', { action: 'update-repo', serverId: req.params.id, ...result });
  res.json(result);
}));

// Linking a catalog game to a repo server is what turns on player lists and
// announcements, so it must be changeable after the fact.
app.post('/api/servers/:id/link-game', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const gameId = (req.body || {}).gameId || null;
  if (gameId) gd.loadGame(gameId); // validates it exists
  res.json(updateServer(s.id, { gameId, gameName: gameId ? gd.loadGame(gameId).name : 'Custom (from repository)', capabilities: null }));
}));

app.get('/api/servers/:id', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  // A repo server may have no catalog game linked at all.
  const def = s.gameId
    ? gd.loadGame(s.gameId)
    : { id: null, name: s.gameName || 'Unlinked', icon: '📦', control: { type: 'none', capabilities: [] }, mods: { platforms: [] }, confidence: 'unverified', notes: null };
  const container = await dockerctl.containerState(s.containerName);
  const status = container.status === 'running'
    ? await (await controlFor(s)).status().catch((e) => ({ phase: 'unreachable', detail: e.message }))
    : null;
  const ctl = await controlFor(s);
  res.json({
    ...s,
    // Capabilities are computed, not stored, for anything without an agent —
    // whether a port is reachable can change between one page load and the next.
    capabilities: s.capabilities || ctl.capabilities || null,
    def: { id: def.id, name: def.name, icon: def.icon, control: def.control, mods: def.mods, confidence: def.confidence, notes: def.notes },
    container, status, stats: await dockerctl.stats(s.containerName),
  });
}));

app.patch('/api/servers/:id', wrap(async (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 60) throw bad('name is required (max 60 characters)');
  // Display name only. The in-game name is a setting, which needs a deploy.
  res.json(updateServer(req.params.id, { name }));
}));

app.delete('/api/servers/:id', wrap(async (req, res) => {
  const result = await provision.removeServer(req.params.id, {
    destroyFiles: req.query.destroy === '1',
    destroyData: req.query.destroyData === '1',
  });
  appendHistory('servers', { action: 'remove', serverId: req.params.id, ...result });
  res.json(result);
}));

app.post('/api/servers/:id/refresh-definition', wrap(async (req, res) => {
  res.json(provision.refreshDefinition(req.params.id));
}));

// ---------------------------------------------------------------- lifecycle
app.post('/api/servers/:id/start', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  if (!s.adopted) await dockerctl.ensureNetwork();
  await (await controlFor(s)).start();
  appendHistory('servers', { action: 'start', serverId: s.id });
  res.json({ ok: true, note: 'starting — the first boot downloads the game, which can take a while' });
}));

app.post('/api/servers/:id/stop', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  // The agent saves and sends the game's correct stop signal on SIGTERM; the
  // control layer applies the grace period the definition asks for before
  // docker escalates to SIGKILL.
  await (await controlFor(s)).stop();
  appendHistory('servers', { action: 'stop', serverId: s.id });
  res.json({ ok: true });
}));

app.post('/api/servers/:id/restart', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const job = await startDeploy(s, {
    restart: true,
    countdownSeconds: parseInt(req.body?.countdownSeconds ?? 0, 10),
    message: req.body?.message || 'Server restart in {time}.',
  });
  res.status(202).json(job);
}));

app.post('/api/servers/:id/pause', wrap(async (req, res) => res.json(await (await controlFor(getServer(req.params.id))).pause())));
app.post('/api/servers/:id/resume', wrap(async (req, res) => res.json(await (await controlFor(getServer(req.params.id))).resume())));

// ---------------------------------------------------------------- settings
app.get('/api/servers/:id/settings', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const def = gd.loadGame(s.gameId);

  // Managed servers read from the compose file Floaterr generated. Adopted ones
  // may have no readable compose file at all — fall back to the container's
  // live environment so the values are at least *visible*, and say clearly that
  // they cannot be edited from here.
  let env, editable = true, readOnlyReason = null;
  try {
    if (!s.composeFile) throw new Error('no compose file recorded for this server');
    env = readEnv(s.composeFile, s.serviceName);
  } catch (e) {
    if (!s.adopted) throw e;
    env = await dockerctl.containerEnv(s.containerName);
    editable = false;
    readOnlyReason = `${e.message}. Bind-mount this container's compose file into the manager at the same path to enable editing, or deploy a fresh server from the Library.`;
  }
  const known = new Set(def.settings.map((x) => x.key));
  res.json({
    groups: gd.settingGroups(def),
    values: env,
    adopted: Boolean(s.adopted),
    editable,
    readOnlyReason,
    capabilities: s.capabilities || null,
    // Anything in the compose env that the definition does not model — the
    // "customise environment variables" escape hatch, surfaced explicitly so
    // it is editable rather than invisible.
    custom: Object.fromEntries(Object.entries(env).filter(([k]) =>
      !known.has(k) && !k.startsWith('FLOATERR_') && !def.ports.some((p) => p.env === k))),
    launchPlan: await (await controlFor(s)).launchPlan().catch(() => null),
  });
}));

app.post('/api/servers/:id/settings/validate', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const def = gd.loadGame(s.gameId);
  res.json({ ok: true, normalized: gd.validateUpdates(def, (req.body || {}).updates || {}) });
}));

app.post('/api/servers/:id/deploy', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const running = listJobs(s.id).find((j) => j.status === 'running');
  if (running) { const e = new Error(`deploy ${running.id} is already running`); e.status = 409; throw e; }
  res.status(202).json(await startDeploy(s, req.body || {}));
}));

app.get('/api/jobs/:id', wrap(async (req, res) => {
  const job = getJob(req.params.id);
  if (!job) { const e = new Error('job not found'); e.status = 404; throw e; }
  res.json(job);
}));
app.get('/api/servers/:id/jobs', wrap(async (req, res) => res.json(listJobs(req.params.id))));
app.get('/api/servers/:id/deploy-history', wrap(async (req, res) =>
  res.json(readHistory('deploys').filter((h) => h.serverId === req.params.id))));

// ---------------------------------------------------------------- live ops
app.get('/api/servers/:id/players', wrap(async (req, res) => res.json(await (await controlFor(getServer(req.params.id))).players())));

app.post('/api/servers/:id/announce', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const message = String((req.body || {}).message || '').trim();
  if (!message) throw bad('message is required');
  await (await controlFor(s)).announce(message);
  appendHistory('announcements', { serverId: s.id, message });
  res.json({ ok: true });
}));

app.post('/api/servers/:id/players/:action', wrap(async (req, res) => {
  const { action } = req.params;
  if (!['kick', 'ban', 'unban'].includes(action)) throw bad('action must be kick, ban or unban');
  const s = getServer(req.params.id);
  const { id, message } = req.body || {};
  if (!id) throw bad('id is required');
  await (await controlFor(s))[action](id, message);
  appendHistory('moderation', { serverId: s.id, action, playerId: id });
  res.json({ ok: true });
}));

app.post('/api/servers/:id/command', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const command = String((req.body || {}).command || '').trim();
  if (!command) throw bad('command is required');
  const result = await (await controlFor(s)).command(command);
  appendHistory('console', { serverId: s.id, command });
  res.json(result);
}));

app.get('/api/servers/:id/logs', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const tail = Math.min(parseInt(req.query.tail || '300', 10), 2000);
  // Container logs always work; agent logs need a live agent. Show both when
  // possible — a boot failure is usually only visible in one of them.
  const [container, agentLogs] = await Promise.all([
    dockerctl.logs(s.containerName, tail),
    (await controlFor(s)).logs(tail).catch((e) => ({ agent: `(agent unreachable: ${e.message})`, game: '' })),
  ]);
  res.json({ container, agent: agentLogs.agent, game: agentLogs.game });
}));

// ---------------------------------------------------------------- config files
app.get('/api/servers/:id/config', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  if (!req.query.path) throw bad('path is required');
  res.json(await (await controlFor(s)).readConfig(String(req.query.path)));
}));

app.put('/api/servers/:id/config', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const { path: p, content } = req.body || {};
  if (!p || typeof content !== 'string') throw bad('path and content are required');
  if (content.length > 1024 * 1024) throw bad('file too large (1 MB max)');
  appendHistory('config-edits', { serverId: s.id, path: p, bytes: content.length });
  res.json(await (await controlFor(s)).writeConfig(p, content));
}));

// ---------------------------------------------------------------- backups
app.get('/api/servers/:id/backups', wrap(async (req, res) => res.json(await (await controlFor(getServer(req.params.id))).backups())));

app.post('/api/servers/:id/backups', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const result = await (await controlFor(s)).createBackup((req.body || {}).label || 'manual');
  appendHistory('backups', { serverId: s.id, name: result.name, size: result.size });
  res.json(result);
}));

app.delete('/api/servers/:id/backups/:name', wrap(async (req, res) =>
  res.json(await (await controlFor(getServer(req.params.id))).deleteBackup(req.params.name))));

app.get('/api/servers/:id/backups/:name/download', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  // Streamed straight from the agent rather than buffered here, so a 20 GB
  // world does not have to fit in the manager's memory. Adopted containers
  // have no agent and therefore no backups to download.
  if (s.adopted) throw bad('Adopted containers have no Floaterr backups — this server does not run the agent.');
  const upstream = await fetch(agent.backupUrl(s, req.params.name), { headers: agent.headers() });
  if (!upstream.ok) { const e = new Error(`backup download failed: HTTP ${upstream.status}`); e.status = upstream.status; throw e; }
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.name}"`);
  const { Readable } = require('stream');
  Readable.fromWeb(upstream.body).pipe(res);
}));

// ---------------------------------------------------------------- mods
app.get('/api/servers/:id/mods', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const def = gd.loadGame(s.gameId);
  res.json({
    ...(await (await controlFor(s)).mods()),
    loader: def.mods.loader || null,
    notes: def.mods.notes || null,
    steam: secrets.status().steam,
  });
}));

app.get('/api/servers/:id/mods/search', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const def = gd.loadGame(s.gameId);
  res.json(await workshop.search(def, {
    platform: req.query.platform, q: req.query.q || '',
    sort: req.query.sort || 'trend', page: parseInt(req.query.page || '1', 10),
  }));
}));

app.post('/api/servers/:id/mods/install', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const spec = req.body || {};
  if (spec.source === 'workshop' && !secrets.status().steam) {
    throw bad('Sign in to Steam first (Steam tab) — Workshop downloads need an account that owns the game.');
  }
  const result = await (await controlFor(s)).installMod(spec);
  appendHistory('mods', { serverId: s.id, action: 'install', source: spec.source, modId: spec.id });
  res.json(result);
}));

app.delete('/api/servers/:id/mods/:modId', wrap(async (req, res) => {
  const s = getServer(req.params.id);
  const result = await (await controlFor(s)).removeMod(req.params.modId);
  appendHistory('mods', { serverId: s.id, action: 'remove', modId: req.params.modId });
  res.json(result);
}));

// ---------------------------------------------------------------- steam
app.get('/api/steam', wrap(async (req, res) => {
  const st = await dockerctl.containerState(steam.SIDECAR);
  res.json({ ...secrets.status(), sidecar: st.status });
}));

app.post('/api/steam/qr', wrap(async (req, res) => res.json(await steam.startQrLogin(req.body || {}))));
app.get('/api/steam/qr/:sid', wrap(async (req, res) => res.json(steam.qrStatus(req.params.sid))));
app.delete('/api/steam', wrap(async (req, res) => res.json(await steam.signOut())));
app.get('/api/steam/ownership/:appId', wrap(async (req, res) =>
  res.json(await steam.checkOwnership(parseInt(req.params.appId, 10)))));

// ---------------------------------------------------------------- startup
const PORT = Number(process.env.FLOATERR_PORT || 8250);

async function preflight() {
  const lines = [];
  if (!(await dockerctl.available())) {
    lines.push('!! Docker is not reachable. Mount /var/run/docker.sock into this container.');
  } else {
    const net = await dockerctl.ensureNetwork().catch((e) => ({ error: e.message }));
    lines.push(net.error ? `!! could not create network ${NETWORK}: ${net.error}`
      : `   network ${NETWORK} ${net.created ? 'created' : 'ready'}`);
    for (const [kind, tag] of Object.entries(provision.IMAGES)) {
      const present = await dockerctl.imageExists(tag);
      lines.push(present ? `   runtime image ${tag} present`
        : `!! runtime image ${tag} is MISSING — build it: docker build -f runtime/Dockerfile.${kind} -t ${tag} .`);
    }
  }
  if (!fs.existsSync(STACKS_DIR)) {
    lines.push(`!! stacks directory ${STACKS_DIR} is missing — bind-mount it at the SAME path on host and container.`);
  } else {
    // The identical-path requirement is invisible until a deploy mysteriously
    // fails, so check it explicitly and say what is wrong.
    lines.push(`   stacks directory ${STACKS_DIR} ready`);
  }
  const cat = gd.loadCatalog();
  const broken = cat.filter((g) => g.broken || !gd.lintGame(g).ok);
  lines.push(`   catalog: ${cat.length} games${broken.length ? `, ${broken.length} with errors (${broken.map((b) => b.id).join(', ')})` : ''}`);
  console.log('[floaterr] preflight:\n' + lines.join('\n'));
}

app.listen(PORT, async () => {
  console.log(`[floaterr] manager listening on :${PORT}`);
  await preflight().catch((e) => console.error('[floaterr] preflight failed:', e.message));
});
