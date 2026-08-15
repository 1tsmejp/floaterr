'use strict';

const dgram = require('dgram');

/**
 * Steam A2S server queries over UDP — the universal read-only fallback.
 *
 * Every Steam-listed dedicated server answers A2S_INFO and A2S_PLAYER on its
 * query port, which means Floaterr can show "who is online" for a game whose
 * def has no RCON, no REST and no telnet. That is why the `a2s` adapter is the
 * default for anything unmodelled: worst case you still get a player list.
 *
 * Both queries are challenge-gated on modern servers: the first reply comes
 * back with header 'A' plus a 4-byte challenge that must be echoed.
 */

const HEADER = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const A2S_INFO = Buffer.concat([HEADER, Buffer.from('TSource Engine Query\0', 'binary')]);

function query(host, port, packet, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch { /* already closed */ }
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`A2S ${host}:${port} timed out`)), timeoutMs);
    sock.on('error', (e) => done(e));
    sock.on('message', (msg) => done(null, msg));
    sock.send(packet, port, host, (e) => { if (e) done(e); });
  });
}

/** Send `packet`, and if the server answers with a challenge, resend with it. */
async function queryWithChallenge(host, port, build, timeoutMs) {
  let res = await query(host, port, build(Buffer.from([0xff, 0xff, 0xff, 0xff])), timeoutMs);
  if (res.length >= 9 && res[4] === 0x41) {
    res = await query(host, port, build(res.slice(5, 9)), timeoutMs);
  }
  return res;
}

class Reader {
  constructor(buf, off = 0) { this.b = buf; this.o = off; }
  byte() { return this.b[this.o++]; }
  short() { const v = this.b.readInt16LE(this.o); this.o += 2; return v; }
  long() { const v = this.b.readInt32LE(this.o); this.o += 4; return v; }
  float() { const v = this.b.readFloatLE(this.o); this.o += 4; return v; }
  str() {
    const end = this.b.indexOf(0, this.o);
    const s = this.b.toString('utf8', this.o, end === -1 ? this.b.length : end);
    this.o = (end === -1 ? this.b.length : end) + 1;
    return s;
  }
  get remaining() { return this.b.length - this.o; }
}

async function info(host, port, timeoutMs = 4000) {
  const res = await queryWithChallenge(host, port,
    (ch) => Buffer.concat([A2S_INFO, ch]), timeoutMs);
  if (res[4] !== 0x49) throw new Error(`A2S_INFO: unexpected header 0x${res[4].toString(16)}`);
  const r = new Reader(res, 5);
  const out = {
    protocol: r.byte(),
    name: r.str(),
    map: r.str(),
    folder: r.str(),
    game: r.str(),
    appId: r.short(),
    players: r.byte(),
    maxPlayers: r.byte(),
    bots: r.byte(),
    serverType: String.fromCharCode(r.byte()),
    environment: String.fromCharCode(r.byte()),
    visibility: r.byte(),
    vac: r.byte(),
  };
  if (r.remaining > 0) out.version = r.str();
  return out;
}

async function players(host, port, timeoutMs = 4000) {
  const res = await queryWithChallenge(host, port,
    (ch) => Buffer.concat([HEADER, Buffer.from([0x55]), ch]), timeoutMs);
  if (res[4] !== 0x44) throw new Error(`A2S_PLAYER: unexpected header 0x${res[4].toString(16)}`);
  const r = new Reader(res, 5);
  const count = r.byte();
  const out = [];
  for (let i = 0; i < count && r.remaining >= 6; i++) {
    r.byte(); // index — servers always send 0 here, so it is not useful
    out.push({ name: r.str(), score: r.long(), durationSeconds: Math.round(r.float()) });
  }
  // Some servers pad the count; drop the empty-name slots Valheim in particular emits.
  return out.filter((p) => p.name);
}

module.exports = { info, players };
