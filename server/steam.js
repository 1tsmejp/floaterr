'use strict';

const crypto = require('crypto');
const { dockerctl } = require('./dockerctl');
const secrets = require('./secrets');

/**
 * One Steam identity for the whole manager.
 *
 * It lives in a small sidecar container (`floaterr-steam`) that owns the
 * `floaterr_steam` volume. Every game container mounts that same volume at
 * /steam-session, so signing in once enables, for every server:
 *
 *   - Steam Workshop mod downloads (DepotDownloader needs an account that
 *     owns the game)
 *   - installs of dedicated servers Steam will not serve anonymously
 *
 * Sign-in is QR-based: DepotDownloader prints a QR code, the user scans it in
 * the Steam mobile app, and a refresh token is cached in the volume. No Steam
 * password is ever typed into Floaterr or stored by it.
 */

const SIDECAR = process.env.FLOATERR_STEAM_CONTAINER || 'floaterr-steam';
const SESSION = '/steam-session';

// Any public Workshop item works as a login probe: -manifest-only fetches
// metadata rather than content, so the check is quick and downloads nothing.
const PROBE_PUBFILE = '3763387660';

let session = null; // only one sign-in can be in flight at a time

async function sidecarReady() {
  const st = await dockerctl.containerState(SIDECAR);
  if (st.status !== 'running') {
    const e = new Error(`The Steam helper container "${SIDECAR}" is not running. Bring the Floaterr stack up with \`docker compose up -d\` and try again.`);
    e.status = 503;
    throw e;
  }
}

/**
 * Start a QR sign-in. Returns a session id; poll status() for the QR image and
 * the eventual result.
 */
async function startQrLogin({ appId } = {}) {
  await sidecarReady();
  if (session && session.child && session.status === 'waiting') {
    try { session.child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  const app = Number(appId) || 1623730; // any app the account may own; only the login matters
  // -remember-password is what makes DepotDownloader persist the refresh
  // token. Without it the QR login succeeds and stores nothing.
  const cmd = `HOME=${SESSION} DepotDownloader -app ${app} -pubfile ${PROBE_PUBFILE} -manifest-only -qr -remember-password -dir /tmp/qr 2>&1; rc=$?; rm -rf /tmp/qr; exit $rc`;
  const child = dockerctl.execStream(SIDECAR, ['sh', '-c', cmd]);

  const sess = {
    id: crypto.randomUUID(),
    status: 'starting',
    qr: null,
    username: null,
    error: null,
    output: '',
    child,
    startedAt: Date.now(),
  };
  session = sess;

  const timer = setTimeout(() => {
    if (sess.status === 'starting' || sess.status === 'waiting') {
      sess.status = 'expired';
      sess.error = 'The QR code expired before it was scanned. Start again.';
      try { child.kill('SIGKILL'); } catch { /* gone */ }
    }
  }, 4 * 60 * 1000);

  const onOut = (d) => {
    sess.output += d.toString();
    if (!sess.qr) {
      const qr = extractQr(sess.output);
      if (qr) { sess.qr = qr; sess.status = 'waiting'; }
    }
    const m = sess.output.match(/Logging '([^']+)' into Steam/) || sess.output.match(/Logged in as '([^']+)'/);
    if (m) sess.username = m[1];
  };
  child.stdout.on('data', onOut);
  child.stderr.on('data', onOut);

  child.on('close', async (code) => {
    clearTimeout(timer);
    if (sess.status === 'expired') return;
    if (code === 0 || /Done!/.test(sess.output)) {
      if (!sess.username) sess.username = await readStoredUsername().catch(() => null);
      if (!sess.username) {
        sess.status = 'failed';
        sess.error = 'Signed in, but the Steam account name could not be determined. Please try again.';
        return;
      }
      await writeAccountFile(sess.username).catch(() => {});
      secrets.set('global', {
        steamUsername: sess.username,
        steamVerified: true,
        steamSignedInAt: new Date().toISOString(),
      });
      sess.status = 'success';
    } else {
      sess.status = 'failed';
      sess.error = 'Sign-in did not complete: ' + lastLines(sess.output, 2);
    }
  });
  child.on('error', (e) => { sess.status = 'failed'; sess.error = e.message; });

  return { id: sess.id };
}

function qrStatus(id) {
  if (!session || session.id !== id) return { status: 'unknown' };
  return {
    status: session.status,
    qr: session.qr,
    username: session.username,
    error: session.error,
  };
}

/**
 * The QR block in DepotDownloader's output is a run of lines made only of
 * block-drawing characters. Find the longest such run.
 */
function extractQr(output) {
  const lines = output.split('\n').map((l) => l.replace(/\r/g, ''));
  let best = [];
  let cur = [];
  for (const line of lines) {
    if (line.length > 15 && /^[\s█▄▀▌▐░▒▓]+$/.test(line)) cur.push(line);
    else { if (cur.length > best.length) best = cur; cur = []; }
  }
  if (cur.length > best.length) best = cur;
  return best.length > 5 ? best.join('\n') : null;
}

/**
 * DepotDownloader keeps its tokens in a DEFLATE-compressed protobuf under
 * .NET IsolatedStorage. Recovering the account name from it is the fallback
 * when the login output did not name it: the map is keyed by account name and
 * the values are long JWTs, which are easy to tell apart.
 */
async function readStoredUsername() {
  const b64 = await dockerctl.exec(SIDECAR, ['sh', '-c',
    `base64 "$(find ${SESSION} -name account.config 2>/dev/null | head -1)" 2>/dev/null`], 20000);
  if (!b64.trim()) return null;
  const zlib = require('zlib');
  const buf = Buffer.from(b64.replace(/\s/g, ''), 'base64');
  let data = buf;
  for (const fn of [zlib.inflateRawSync, zlib.inflateSync, zlib.gunzipSync]) {
    try { data = fn(buf); break; } catch { /* try the next framing */ }
  }
  const strings = data.toString('latin1').match(/[\x20-\x7e]{3,}/g) || [];
  return strings.find((s) =>
    /^[A-Za-z0-9_.-]{3,32}$/.test(s) &&
    !/^ey[A-Za-z0-9_-]+$/.test(s) &&   // not a JWT fragment
    !/^\d+$/.test(s)) || null;         // not a bare number
}

/** The agent in each game container reads this to know who to log in as. */
async function writeAccountFile(username) {
  const json = JSON.stringify({ username, updatedAt: new Date().toISOString() });
  await dockerctl.exec(SIDECAR, ['sh', '-c',
    `printf '%s' ${shq(json)} > ${SESSION}/floaterr-account.json`], 15000);
}

async function signOut() {
  await dockerctl.exec(SIDECAR, ['sh', '-c',
    `rm -rf ${SESSION}/.local/share/IsolatedStorage ${SESSION}/floaterr-account.json`], 20000).catch(() => {});
  secrets.set('global', { steamUsername: null, steamVerified: null, steamSignedInAt: null });
  return { ok: true };
}

/**
 * Does the signed-in account own `appId`? Answering this before a ten-minute
 * download beats answering it after.
 */
async function checkOwnership(appId) {
  await sidecarReady();
  const user = secrets.get('global').steamUsername;
  if (!user) return { signedIn: false, owns: null };
  const out = await dockerctl.exec(SIDECAR, ['sh', '-c',
    `HOME=${SESSION} DepotDownloader -app ${appId} -manifest-only -username ${shq(user)} -remember-password -dir /tmp/own 2>&1; rm -rf /tmp/own`],
    180000).catch((e) => e.message || '');
  if (/not available from this account/i.test(out)) return { signedIn: true, owns: false, username: user };
  if (/Got AppInfo|Done!|Manifest/i.test(out)) return { signedIn: true, owns: true, username: user };
  return { signedIn: true, owns: null, username: user, detail: lastLines(out, 2) };
}

function lastLines(s, n) {
  return String(s).split('\n').map((l) => l.trim()).filter(Boolean).slice(-n).join(' | ');
}

function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

module.exports = { startQrLogin, qrStatus, signOut, checkOwnership, readStoredUsername, SIDECAR };
