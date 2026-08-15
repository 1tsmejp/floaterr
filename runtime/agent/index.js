'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const url = require('url');

const gd = require('../../shared/gamedef');
const { writeConfig } = require('../../shared/configwriter');
const { createAdapter } = require('../../shared/adapters');
const { installOrUpdate, installedBuildId, latestBuildId } = require('./install');
const { GameProcess, sleep } = require('./proc');
const backup = require('./backup');
const mods = require('./mods');

/**
 * Floaterr agent — PID 1 of every game container.
 *
 * It knows nothing about any particular game: it reads /floaterr/game.json,
 * installs whatever that says, renders its config files, launches it, watches
 * it, and answers the manager over HTTP. Adding a game to Floaterr therefore
 * never means touching this file or rebuilding the image.
 */

const GAME_FILE = process.env.FLOATERR_GAME_FILE || '/floaterr/game.json';
const PORT = Number(process.env.FLOATERR_AGENT_PORT || 8300);
const TOKEN = process.env.FLOATERR_AGENT_TOKEN || '';

const logLines = [];
function log(msg) {
  const line = `[floaterr ${new Date().toISOString()}] ${msg}`;
  logLines.push(line);
  if (logLines.length > 2000) logLines.splice(0, 1000);
  console.log(line);
}

// ---------------------------------------------------------------- state
const def = gd.applyDefaults(JSON.parse(fs.readFileSync(GAME_FILE, 'utf8')));
const env = process.env;

const state = {
  phase: 'booting',      // booting | installing | configuring | starting | running | stopping | stopped | failed
  detail: '',
  error: null,
  install: null,
  startedAt: null,
  lastPlayers: [],
  lastPlayersAt: null,
  lastInfo: null,
  lastBackupAt: null,
  update: null,
};

const game = new GameProcess(def, { log });
const adapter = () => createAdapter(def, { host: '127.0.0.1', env });

function setPhase(phase, detail = '') {
  state.phase = phase;
  state.detail = detail;
  log(`phase: ${phase}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------- config render
function renderConfigs() {
  const plan = gd.resolveLaunch(def, env);
  for (const f of plan.files) {
    const full = path.join(def.data.root, f.path);
    let existing = '';
    try { existing = fs.readFileSync(full, 'utf8'); } catch { /* first boot */ }
    const next = writeConfig(f.format, existing, f.spec, f.values, f.specs);
    if (next === existing) { log(`config: ${f.path} unchanged`); continue; }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    // Keep one .bak so a bad settings push is recoverable from inside the
    // container even if the manager is down.
    if (existing) { try { fs.writeFileSync(full + '.floaterr.bak', existing); } catch { /* best effort */ } }
    fs.writeFileSync(full, next);
    log(`config: wrote ${f.path} (${Object.keys(f.values).length} managed keys)`);
  }
  return plan;
}

// ---------------------------------------------------------------- boot
async function boot() {
  try {
    fs.mkdirSync(path.join(def.data.root, '.floaterr'), { recursive: true });

    // Resolve the launch plan first: it touches no disk, and the install step
    // needs the substituted executable path to tell "already installed" from
    // "not yet" for the custom-* definitions, whose binary is a user setting.
    const preview = gd.resolveLaunch(def, env);

    setPhase('installing');
    const res = await installOrUpdate(def, env, log, preview.exe);
    state.install = res;
    if (!res.ok) { setPhase('failed', res.reason); state.error = res.reason; return; }

    setPhase('configuring');
    await mods.applyPending(def, env, log).catch((e) => log(`mods: ${e.message}`));
    const plan = renderConfigs();

    if (plan.missing.length) {
      const msg = `required settings are not set: ${plan.missing.join(', ')}`;
      setPhase('failed', msg);
      state.error = msg;
      return;
    }

    setPhase('starting');
    game.start(plan);
    state.startedAt = game.startedAt;
    setPhase('running');

    monitorLoop();
    if (truthy(env.BACKUP_ENABLED)) backupLoop();
    if (truthy(env.AUTO_UPDATE_ENABLED)) updateLoop();

    // Supervise: if the game dies on its own, report it and let Docker's
    // restart policy decide. We do NOT restart in-process — a crash loop is
    // much easier to diagnose from `docker ps` than from a silent retry here.
    while (game.running) await sleep(1000);
    if (!game.stopping) {
      setPhase('failed', `game exited unexpectedly (code ${game.exitCode})`);
      state.error = `game exited with code ${game.exitCode}`;
      process.exitCode = game.exitCode === 0 ? 1 : game.exitCode;
      await sleep(2000);
      process.exit(process.exitCode);
    }
  } catch (e) {
    setPhase('failed', e.message);
    state.error = e.message;
    log(`boot failed: ${e.stack || e.message}`);
  }
}

// ---------------------------------------------------------------- monitors
/**
 * Player polling drives three features at once: the manager's dashboard, the
 * auto-pause idle timer, and join/leave webhooks. One poll, three consumers.
 */
async function monitorLoop() {
  const a = adapter();
  if (!a.supports('players')) { log('monitor: this game exposes no player list — skipping poll loop'); return; }

  const intervalMs = 10000;
  const idleTimeout = Number(env.AUTO_PAUSE_TIMEOUT_SECONDS || 180);
  let idle = 0;
  let prev = new Set();
  let fails = 0;

  while (true) {
    await sleep(intervalMs);
    if (!game.running || game.paused) {
      if (game.paused) await checkWakeup();
      continue;
    }
    let players;
    try {
      players = await a.players();
      fails = 0;
    } catch (e) {
      if (++fails === 30) log(`monitor: player list unreachable for ${fails} polls (${e.message})`);
      continue;
    }
    state.lastPlayers = players;
    state.lastPlayersAt = new Date().toISOString();
    try { state.lastInfo = await a.info(); } catch { /* optional */ }

    const now = new Set(players.map((p) => p.name));
    for (const n of now) if (!prev.has(n)) { log(`player joined: ${n}`); notify('join', n); }
    for (const n of prev) if (!now.has(n)) { log(`player left: ${n}`); notify('leave', n); }
    prev = now;

    if (truthy(env.AUTO_PAUSE_ENABLED) && def.runtime.processMatch) {
      idle = players.length === 0 ? idle + intervalMs / 1000 : 0;
      if (idle >= 30 && idle < 30 + intervalMs / 1000) {
        try { if (a.supports('save')) await a.save(); log('auto-pause: server empty — saved'); } catch { /* ignore */ }
      }
      if (idle >= idleTimeout) {
        try { if (a.supports('save')) await a.save(); } catch { /* ignore */ }
        await game.pause().catch((e) => log(`auto-pause: ${e.message}`));
        idle = 0;
      }
    }
  }
}

/**
 * While the game is SIGSTOPped it cannot drain its UDP socket, so an inbound
 * connection attempt shows up as a non-empty receive queue in /proc/net/udp.
 * Reading that needs no capabilities, unlike packet capture — which is blocked
 * on plenty of hosts.
 */
async function checkWakeup() {
  const gamePort = gamePortNumber();
  if (!gamePort) return;
  const hex = gamePort.toString(16).toUpperCase().padStart(4, '0');
  for (const f of ['/proc/net/udp', '/proc/net/udp6']) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (!cols[1] || !cols[1].endsWith(':' + hex)) continue;
      const rx = (cols[4] || '').split(':')[1];
      if (rx && rx !== '00000000') {
        log('auto-pause: traffic on the game port — resuming');
        await game.resume();
        return;
      }
    }
  }
}

function gamePortNumber() {
  const p = (def.ports || []).find((x) => x.name === 'game');
  if (!p) return null;
  return Number(env[p.env] || p.container);
}

async function backupLoop() {
  const minutes = Number(env.BACKUP_INTERVAL_MINUTES || 60);
  const keep = Number(env.BACKUP_KEEP || 20);
  while (true) {
    await sleep(minutes * 60 * 1000);
    if (!game.running) continue;
    try {
      const a = adapter();
      if (a.supports('save')) await a.save().catch(() => {});
      const b = await backup.create(def, { label: 'scheduled', keep, log });
      state.lastBackupAt = b.created;
    } catch (e) {
      log(`backup: scheduled run failed — ${e.message}`);
    }
  }
}

/**
 * Auto-update: compare the installed build-id against Steam's public branch,
 * warn players, save, and exit so the container's restart policy brings us back
 * into the install path. Restarting via exit (rather than updating in place) is
 * deliberate — steamcmd cannot patch files the running server holds open.
 */
async function updateLoop() {
  const everyMin = Number(env.AUTO_UPDATE_CHECK_INTERVAL_MINUTES || 60);
  const warnMin = Number(env.AUTO_UPDATE_WARN_MINUTES || 15);
  while (true) {
    await sleep(everyMin * 60 * 1000);
    if (!game.running) continue;
    const current = installedBuildId(def, env);
    const latest = await latestBuildId(def, env);
    state.update = { current, latest, checkedAt: new Date().toISOString(), available: Boolean(current && latest && current !== latest) };
    if (!state.update.available) continue;

    log(`auto-update: new build available (${current} -> ${latest})`);
    const a = adapter();
    if (game.paused) await game.resume();

    if (a.supports('announce') && warnMin > 0) {
      const players = await a.players().catch(() => []);
      if (players.length) {
        for (let left = warnMin; left > 0; left--) {
          await a.announce(`Server update in ${left} minute${left === 1 ? '' : 's'} — brief restart incoming.`).catch(() => {});
          await sleep(60000);
        }
        if (game.paused) await game.resume();
      }
    }
    if (a.supports('save')) await a.save().catch(() => {});
    log('auto-update: restarting to apply');
    game.stopping = true;
    await game.stop();
    process.exit(0);
  }
}

async function notify(kind, player) {
  const hook = env.DISCORD_WEBHOOK_URL;
  if (!hook) return;
  const tpl = kind === 'join' ? (env.DISCORD_JOIN_MESSAGE || '**{player}** joined {server}')
    : (env.DISCORD_LEAVE_MESSAGE || '**{player}** left {server}');
  const content = tpl.replace(/\{player\}/g, player).replace(/\{server\}/g, env.SERVER_NAME || def.name);
  try {
    await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(10000),
    });
  } catch { /* a webhook must never break the poll loop */ }
}

// ---------------------------------------------------------------- HTTP API
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/health$/, async () => ({ ok: true, phase: state.phase, game: def.id }));

route('GET', /^\/status$/, async () => {
  const a = adapter();
  return {
    game: { id: def.id, name: def.name, confidence: def.confidence, control: def.control.type },
    phase: state.phase,
    detail: state.detail,
    error: state.error,
    install: state.install,
    process: {
      running: game.running, pid: game.pid, startedAt: game.startedAt,
      paused: game.paused, ready: game.ready, exitCode: game.exitCode,
    },
    players: state.lastPlayers,
    playersAt: state.lastPlayersAt,
    info: state.lastInfo,
    lastBackupAt: state.lastBackupAt,
    update: state.update,
    capabilities: [...a.caps],
    buildId: installedBuildId(def, env),
  };
});

route('GET', /^\/players$/, async () => ({ players: await adapter().players() }));

route('POST', /^\/announce$/, async (_m, body) => {
  if (!body.message) throw badRequest('message required');
  await adapter().announce(body.message);
  return { ok: true };
});

route('POST', /^\/save$/, async () => { await adapter().save(); return { ok: true }; });

route('POST', /^\/command$/, async (_m, body) => {
  if (!body.command) throw badRequest('command required');
  return { output: await adapter().command(body.command) };
});

route('POST', /^\/(kick|ban|unban)$/, async (m, body) => {
  if (!body.id) throw badRequest('id required');
  await adapter()[m[1]](body.id, body.message || '');
  return { ok: true };
});

route('GET', /^\/logs$/, async (_m, _b, query) => {
  const tail = Math.min(parseInt(query.tail || '200', 10), 2000);
  return { agent: logLines.slice(-tail).join('\n'), game: game.tail(tail) };
});

route('GET', /^\/launch-plan$/, async () => {
  // What the manager shows in the UI as "this is the command line that runs".
  const plan = gd.resolveLaunch(def, env);
  return {
    exe: plan.exe, argv: plan.argv, workdir: plan.workdir,
    wine: def.runtime.kind === 'wine',
    files: plan.files.map((f) => ({ path: f.path, format: f.format, keys: Object.keys(f.values) })),
    missing: plan.missing,
  };
});

route('POST', /^\/restart$/, async () => {
  // Exiting is the restart: Docker's restart policy brings the container back
  // through the full install/config path, which is what a settings change needs.
  setPhase('stopping', 'restart requested');
  game.stopping = true;
  setTimeout(async () => { await game.stop(); process.exit(0); }, 50);
  return { ok: true };
});

route('POST', /^\/pause$/, async () => { await game.pause(); return { paused: true }; });
route('POST', /^\/resume$/, async () => { await game.resume(); return { paused: false }; });

route('GET', /^\/backups$/, async () => ({ backups: backup.list(def) }));
route('POST', /^\/backups$/, async (_m, body) => {
  const a = adapter();
  if (a.supports('save')) await a.save().catch(() => {});
  const b = await backup.create(def, { label: body.label || 'manual', log });
  state.lastBackupAt = b.created;
  return b;
});
route('DELETE', /^\/backups\/([^/]+)$/, async (m) => { backup.remove(def, decodeURIComponent(m[1])); return { ok: true }; });

route('GET', /^\/config$/, async (_m, _b, query) => {
  const rel = String(query.path || '');
  const full = safeJoin(def.data.root, rel);
  return { path: rel, content: fs.readFileSync(full, 'utf8') };
});

route('PUT', /^\/config$/, async (_m, body) => {
  if (typeof body.content !== 'string') throw badRequest('content (string) required');
  const full = safeJoin(def.data.root, String(body.path || ''));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  try { fs.copyFileSync(full, full + '.floaterr.bak'); } catch { /* new file */ }
  fs.writeFileSync(full, body.content);
  return { ok: true, bytes: body.content.length };
});

route('GET', /^\/mods$/, async () => ({ installed: mods.listInstalled(def), platforms: def.mods.platforms || [] }));
route('POST', /^\/mods\/install$/, async (_m, body) => mods.install(def, env, body, log));
route('DELETE', /^\/mods\/([^/]+)$/, async (m) => mods.remove(def, decodeURIComponent(m[1]), log));

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  if (TOKEN && pathname !== '/health') {
    if (req.headers['x-floaterr-token'] !== TOKEN) return send(res, 401, { error: 'bad or missing agent token' });
  }

  // Backup download is a stream, not JSON.
  const dl = pathname.match(/^\/backups\/([^/]+)\/download$/);
  if (dl && req.method === 'GET') {
    try {
      const file = backup.pathOf(def, decodeURIComponent(dl[1]));
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': fs.statSync(file).size });
      return fs.createReadStream(file).pipe(res);
    } catch (e) { return send(res, 404, { error: e.message }); }
  }

  const match = routes.find((r) => r.method === req.method && r.pattern.test(pathname));
  if (!match) return send(res, 404, { error: `no route for ${req.method} ${pathname}` });

  let body = {};
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    try { body = JSON.parse(await readBody(req) || '{}'); }
    catch { return send(res, 400, { error: 'invalid JSON body' }); }
  }

  try {
    const result = await match.handler(pathname.match(match.pattern), body, parsed.query);
    send(res, 200, result);
  } catch (e) {
    send(res, e.status || (e.unsupported ? 501 : 500), { error: e.message, unsupported: e.unsupported });
  }
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    // Generous, because a mod upload arrives here base64-encoded (≈+33%).
    // The manager caps the upload well below this; see public/app.js.
    req.on('data', (c) => {
      data += c;
      if (data.length > 128 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function send(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj ?? {}, null, 2));
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
  res.end(buf);
}

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }

/** Refuse to read or write outside the game's data volume. */
function safeJoin(root, rel) {
  const full = path.resolve(root, rel.replace(/^\/+/, ''));
  if (full !== root && !full.startsWith(root + path.sep)) {
    const e = new Error('path escapes the game data directory');
    e.status = 400;
    throw e;
  }
  return full;
}

function truthy(v) { return /^(1|true|yes|on)$/i.test(String(v ?? '')); }

// ---------------------------------------------------------------- lifecycle
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal} — shutting down`);
  setPhase('stopping');
  try {
    const a = adapter();
    if (a.supports('save') && game.running) {
      log('shutdown: saving world before stop');
      await a.save().catch((e) => log(`shutdown: save failed (${e.message}) — stopping anyway`));
    }
  } catch { /* no adapter */ }
  await game.stop();
  setPhase('stopped');
  server.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, () => log(`agent listening on :${PORT} for ${def.name} (${def.id})`));
boot();
