'use strict';

const net = require('net');

/**
 * Valve Source RCON (TCP). Used by ARK, Conan Exiles, 7 Days to Die,
 * Sons of the Forest, Icarus, Soulmask and most Unreal/Source dedicated servers.
 *
 * Wire format, little-endian:
 *   int32 size (everything after this field)
 *   int32 id
 *   int32 type   3=AUTH  2=EXEC / AUTH_RESPONSE  0=RESPONSE_VALUE
 *   body, NUL-terminated
 *   NUL          (empty second string)
 *
 * Auth quirk: on success the server sends an empty RESPONSE_VALUE *followed by*
 * an AUTH_RESPONSE echoing our id; on failure the AUTH_RESPONSE id is -1.
 * Connections are one-shot — a fresh socket per call keeps state trivial and
 * costs nothing at the rate a manager polls.
 */

const AUTH = 3;
const EXEC = 2;
const RESPONSE = 0;

function encode(id, type, body) {
  const payload = Buffer.from(body, 'utf8');
  const buf = Buffer.alloc(14 + payload.length);
  buf.writeInt32LE(10 + payload.length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  payload.copy(buf, 12);
  buf.writeInt16LE(0, 12 + payload.length);
  return buf;
}

function decodeAll(buf) {
  const packets = [];
  let off = 0;
  while (buf.length - off >= 4) {
    const size = buf.readInt32LE(off);
    if (size < 10 || buf.length - off - 4 < size) break;
    packets.push({
      id: buf.readInt32LE(off + 4),
      type: buf.readInt32LE(off + 8),
      body: buf.toString('utf8', off + 12, off + 4 + size - 2),
    });
    off += 4 + size;
  }
  return { packets, rest: buf.slice(off) };
}

/**
 * Connect, authenticate, run every command in order, disconnect.
 * @returns {Promise<string[]>} one response body per command
 */
function rconExec(host, port, password, commands, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const sock = new net.Socket();
    let buf = Buffer.alloc(0);
    let authed = false;
    let idx = 0;
    const results = [];
    let settled = false;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`RCON ${host}:${port} timed out after ${timeoutMs}ms`)), timeoutMs);

    // Commands are sent one at a time and matched by request id, so a chatty
    // server splitting a long reply across packets cannot desynchronise us.
    const sendNext = () => {
      if (idx >= commands.length) return done(null, results);
      sock.write(encode(100 + idx, EXEC, commands[idx]));
    };

    sock.on('error', (e) => done(new Error(`RCON ${host}:${port}: ${e.message}`)));
    sock.on('close', () => {
      if (!settled) done(authed ? null : new Error('RCON connection closed before auth completed'), results);
    });

    sock.connect(port, host, () => sock.write(encode(1, AUTH, password)));

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { packets, rest } = decodeAll(buf);
      buf = rest;
      for (const p of packets) {
        if (!authed) {
          if (p.type === EXEC || p.type === RESPONSE) {
            if (p.id === -1) return done(new Error('RCON authentication failed — wrong password'));
            if (p.type === EXEC) { authed = true; sendNext(); }
          }
          continue;
        }
        if (p.type === RESPONSE) {
          results[idx] = (results[idx] || '') + p.body;
          // A reply longer than 4096 bytes arrives split; the tail packet is
          // short, so treat any under-full packet as end-of-response.
          if (p.body.length < 4000) { idx++; sendNext(); }
        }
      }
    });
  });
}

module.exports = { rconExec, encode, decodeAll };
