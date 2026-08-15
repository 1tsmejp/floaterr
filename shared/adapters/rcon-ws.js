'use strict';

/**
 * Rust's WebSocket RCON. Rust dropped Valve RCON years ago in favour of a JSON
 * protocol over a WebSocket whose *path* is the password:
 *
 *   ws://host:28016/<password>
 *   -> {"Identifier":1,"Message":"serverinfo","Name":"WebRcon"}
 *   <- {"Message":"{...json...}","Identifier":1,"Type":"Generic"}
 *
 * Uses the global WebSocket built into Node 22 — no dependency, and the runtime
 * image already ships that Node.
 */

function wsExec(host, port, password, commands, timeoutMs = 10000) {
  if (typeof WebSocket === 'undefined') {
    return Promise.reject(new Error('WebSocket RCON needs Node 21+ (global WebSocket)'));
  }
  return new Promise((resolve, reject) => {
    const url = `ws://${host}:${port}/${encodeURIComponent(password)}`;
    const ws = new WebSocket(url);
    const results = [];
    let idx = 0;
    let settled = false;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closing */ }
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`Rust RCON ${host}:${port} timed out after ${timeoutMs}ms`)), timeoutMs);

    const sendNext = () => {
      if (idx >= commands.length) return done(null, results);
      ws.send(JSON.stringify({ Identifier: 100 + idx, Message: commands[idx], Name: 'Floaterr' }));
    };

    ws.onopen = () => sendNext();
    ws.onerror = () => done(new Error(`Rust RCON ${host}:${port}: connection failed (wrong password or RCON disabled?)`));
    ws.onclose = (ev) => {
      // 1006 with nothing received is what a bad password looks like here —
      // Rust closes the socket rather than answering.
      if (!settled) done(results.length ? null : new Error(`Rust RCON closed (code ${ev.code}) — check rcon.password`), results);
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      // Rust also pushes unsolicited console lines (Identifier 0); ignore those.
      if (msg.Identifier !== 100 + idx) return;
      results[idx] = msg.Message;
      idx++;
      sendNext();
    };
  });
}

module.exports = { wsExec };
