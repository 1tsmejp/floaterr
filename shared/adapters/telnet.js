'use strict';

const net = require('net');

/**
 * Plain line-oriented telnet console — Empyrion and 7 Days to Die both expose
 * one. There is no framing: you connect, optionally answer a password prompt,
 * write commands terminated with CRLF and read whatever comes back until the
 * server goes quiet.
 *
 * "Goes quiet" is the only reliable end-of-response signal these consoles give,
 * so each command is followed by a short idle window (`quietMs`) before the
 * accumulated text is handed back.
 */
function telnetExec(host, port, password, commands, { timeoutMs = 12000, quietMs = 600 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = new net.Socket();
    const results = [];
    let acc = '';
    let idx = -1; // -1 while still logging in
    let settled = false;
    let quiet = null;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(quiet);
      sock.destroy();
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`telnet ${host}:${port} timed out`)), timeoutMs);

    const advance = () => {
      if (idx >= 0) results[idx] = acc.trim();
      acc = '';
      idx++;
      if (idx >= commands.length) return done(null, results);
      sock.write(commands[idx] + '\r\n');
    };

    sock.on('error', (e) => done(new Error(`telnet ${host}:${port}: ${e.message}`)));
    sock.on('close', () => { if (!settled) { if (idx >= 0) results[idx] = acc.trim(); done(null, results); } });

    sock.connect(port, host, () => {
      if (!password) setTimeout(advance, quietMs);
    });

    sock.on('data', (chunk) => {
      acc += chunk.toString('utf8');
      if (idx === -1 && password && /password/i.test(acc)) {
        acc = '';
        sock.write(password + '\r\n');
        // Give the console a beat to print its banner before the first command.
        clearTimeout(quiet);
        quiet = setTimeout(advance, quietMs * 2);
        return;
      }
      if (idx === -1 && password && /logon successful|welcome/i.test(acc)) {
        clearTimeout(quiet);
        quiet = setTimeout(advance, quietMs);
        return;
      }
      clearTimeout(quiet);
      quiet = setTimeout(advance, quietMs);
    });
  });
}

module.exports = { telnetExec };
