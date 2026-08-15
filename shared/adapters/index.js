'use strict';

const { rconExec } = require('./source-rcon');
const { wsExec } = require('./rcon-ws');
const { telnetExec } = require('./telnet');
const a2s = require('./a2s');
const { render } = require('../template');

/**
 * One control interface, six implementations.
 *
 * Every method may be unsupported — callers ask `supports(cap)` first. That is
 * the whole trick that lets a single deploy pipeline drive Palworld (REST),
 * Rust (WebSocket RCON), ARK (Valve RCON), Empyrion (telnet) and Valheim
 * (query-port only, no remote control at all): unsupported steps are skipped
 * with a note instead of failing the deploy.
 */

class Adapter {
  constructor(def, ctx) {
    this.def = def;
    this.ctx = ctx;
    this.control = def.control || { type: 'none', capabilities: [] };
    this.caps = new Set(this.control.capabilities || []);
  }

  supports(cap) { return this.caps.has(cap); }

  get host() { return this.ctx.host; }

  get port() {
    const name = this.control.port;
    const p = (this.def.ports || []).find((x) => x.name === name);
    if (!p) throw new Error(`control.port "${name}" is not defined in ports[]`);
    // The env value wins: the user may have moved the port in Settings.
    return Number(this.ctx.env[p.env] || p.container);
  }

  get password() {
    const k = this.control.passwordEnv;
    return k ? String(this.ctx.env[k] || '') : '';
  }

  /** Fill a command template from control.commands. */
  tpl(name, vars = {}) {
    const t = (this.control.commands || {})[name];
    if (!t) throw unsupported(name, this.def);
    return render(t, vars);
  }

  async info() { throw unsupported('info', this.def); }
  async players() { throw unsupported('players', this.def); }
  async announce() { throw unsupported('announce', this.def); }
  async save() { throw unsupported('save', this.def); }
  async kick() { throw unsupported('kick', this.def); }
  async ban() { throw unsupported('ban', this.def); }
  async unban() { throw unsupported('unban', this.def); }
  async shutdown() { throw unsupported('shutdown', this.def); }
  async settings() { throw unsupported('settings', this.def); }
  async command() { throw unsupported('command', this.def); }
}

function unsupported(cap, def) {
  const e = new Error(`${def.name} does not support "${cap}" over ${def.control.type}`);
  e.status = 501;
  e.unsupported = cap;
  return e;
}

// ---------------------------------------------------------------- none / a2s
class NoneAdapter extends Adapter {}

/**
 * Read-only. Player names come from the Steam query port, which every
 * Steam-listed dedicated server answers whether or not it has a console.
 */
class A2sAdapter extends Adapter {
  async info() {
    const i = await a2s.info(this.host, this.port);
    return { name: i.name, map: i.map, players: i.players, maxPlayers: i.maxPlayers, version: i.version };
  }
  async players() {
    const list = await a2s.players(this.host, this.port);
    return list.map((p) => ({ name: p.name, playerId: null, online: true, playTimeSeconds: p.durationSeconds }));
  }
}

// ---------------------------------------------------------------- console-based
/**
 * Shared behaviour for the three text-console protocols. The game def supplies
 * the command strings, so adding a new RCON game is still data-only:
 *
 *   "commands": { "announce": "ServerChat {{message}}", "save": "saveworld" }
 */
class ConsoleAdapter extends Adapter {
  /** @returns {Promise<string[]>} */
  async raw(_commands) { throw new Error('not implemented'); }

  async one(cmd) { return (await this.raw([cmd]))[0] || ''; }

  async command(cmd) { return this.one(cmd); }

  async announce(message) { return this.one(this.tpl('announce', { message })); }
  async save() { return this.one(this.tpl('save')); }
  async kick(id, message = '') { return this.one(this.tpl('kick', { id, message })); }
  async ban(id, message = '') { return this.one(this.tpl('ban', { id, message })); }
  async unban(id) { return this.one(this.tpl('unban', { id })); }
  async shutdown(waitSeconds = 0, message = '') { return this.one(this.tpl('shutdown', { waitSeconds, message })); }

  async info() {
    if (this.control.commands && this.control.commands.info) {
      const out = await this.one(this.tpl('info'));
      return { raw: out.trim(), ...tryJson(out) };
    }
    // Fall back to the query port — most console games are Steam-listed too.
    const qp = (this.def.ports || []).find((p) => p.name === 'query');
    if (!qp) throw unsupported('info', this.def);
    const port = Number(this.ctx.env[qp.env] || qp.container);
    const i = await a2s.info(this.host, port);
    return { name: i.name, map: i.map, players: i.players, maxPlayers: i.maxPlayers, version: i.version };
  }

  /**
   * Console player lists are free text. `control.playersPattern` is a regex
   * with named groups applied per line; without one we fall back to A2S.
   */
  async players() {
    if (!(this.control.commands || {}).players) {
      const qp = (this.def.ports || []).find((p) => p.name === 'query');
      if (!qp) throw unsupported('players', this.def);
      const port = Number(this.ctx.env[qp.env] || qp.container);
      const list = await a2s.players(this.host, port);
      return list.map((p) => ({ name: p.name, playerId: null, online: true, playTimeSeconds: p.durationSeconds }));
    }
    const out = await this.one(this.tpl('players'));
    const parsed = tryJson(out);
    if (parsed && Array.isArray(parsed.players)) return parsed.players;
    if (!this.control.playersPattern) {
      return out.split('\n').map((l) => l.trim()).filter(Boolean).map((name) => ({ name, raw: true }));
    }
    const re = new RegExp(this.control.playersPattern);
    const players = [];
    for (const line of out.split('\n')) {
      const m = line.match(re);
      if (m && m.groups && m.groups.name) {
        players.push({ name: m.groups.name.trim(), playerId: m.groups.id || null, online: true });
      }
    }
    return players;
  }
}

class SourceRconAdapter extends ConsoleAdapter {
  async raw(commands) { return rconExec(this.host, this.port, this.password, commands); }
}

class RustRconAdapter extends ConsoleAdapter {
  async raw(commands) { return wsExec(this.host, this.port, this.password, commands); }

  /** Rust's `serverinfo` answers with JSON, which is nicer than the generic path. */
  async info() {
    const out = await this.one('serverinfo');
    const j = tryJson(out);
    if (!j) return { raw: out };
    return { name: j.Hostname, map: j.Map, players: j.Players, maxPlayers: j.MaxPlayers, version: j.Version, joining: j.Joining, queued: j.Queued };
  }

  async players() {
    const out = await this.one('playerlist');
    const j = tryJson(out);
    if (Array.isArray(j)) {
      return j.map((p) => ({ name: p.DisplayName, playerId: String(p.SteamID), online: true, ping: p.Ping, health: p.Health }));
    }
    return super.players();
  }
}

class TelnetAdapter extends ConsoleAdapter {
  async raw(commands) { return telnetExec(this.host, this.port, this.password, commands); }
}

// ---------------------------------------------------------------- palworld rest
class PalworldRestAdapter extends Adapter {
  get base() { return `http://${this.host}:${this.port}`; }

  get authHeader() {
    const user = this.control.userEnv ? this.ctx.env[this.control.userEnv] : 'admin';
    return 'Basic ' + Buffer.from(`${user || 'admin'}:${this.password}`).toString('base64');
  }

  async req(method, p, body, timeoutMs = 10000) {
    const res = await fetch(this.base + p, {
      method,
      headers: { Authorization: this.authHeader, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Palworld API ${method} ${p} -> HTTP ${res.status}`);
    const text = await res.text();
    try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
  }

  async info() {
    const [i, m] = await Promise.all([
      this.req('GET', '/v1/api/info'),
      this.req('GET', '/v1/api/metrics').catch(() => ({})),
    ]);
    return { name: i.servername, version: i.version, players: m.currentplayernum, maxPlayers: m.maxplayernum, uptime: m.uptime, fps: m.serverfps };
  }
  async players() {
    const r = await this.req('GET', '/v1/api/players');
    return (r.players || []).map((p) => ({ name: p.name, playerId: p.userId || p.playerId, online: true, ping: p.ping, level: p.level }));
  }
  async settings() { return this.req('GET', '/v1/api/settings'); }
  async announce(message) { return this.req('POST', '/v1/api/announce', { message }); }
  async save() { return this.req('POST', '/v1/api/save', undefined, 60000); }
  async kick(userid, message = 'You were kicked by an admin.') { return this.req('POST', '/v1/api/kick', { userid, message }); }
  async ban(userid, message = 'You were banned by an admin.') { return this.req('POST', '/v1/api/ban', { userid, message }); }
  async unban(userid) { return this.req('POST', '/v1/api/unban', { userid }); }
  async shutdown(waittime = 10, message = '') { return this.req('POST', '/v1/api/shutdown', { waittime, message }); }
}

const IMPLS = {
  none: NoneAdapter,
  a2s: A2sAdapter,
  'source-rcon': SourceRconAdapter,
  'rcon-ws': RustRconAdapter,
  telnet: TelnetAdapter,
  'rest-palworld': PalworldRestAdapter,
};

function tryJson(s) {
  try {
    const v = JSON.parse(String(s).trim());
    return typeof v === 'object' ? v : null;
  } catch { return null; }
}

/**
 * @param {object} def game definition
 * @param {{host: string, env: object}} ctx  where to reach the server and the
 *        effective environment (for port and password lookups)
 */
function createAdapter(def, ctx) {
  const Impl = IMPLS[(def.control || {}).type] || NoneAdapter;
  return new Impl(def, { host: ctx.host, env: ctx.env || {} });
}

module.exports = { createAdapter, Adapter, IMPLS };
