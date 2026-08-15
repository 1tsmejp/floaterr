'use strict';

/**
 * Client for the in-container Floaterr agent.
 *
 * The manager never reaches into a game container with `docker exec` for
 * routine work — it asks the agent, which knows where that game's files are
 * and which control protocol it speaks. Docker is used for lifecycle only
 * (create, start, stop, destroy).
 */

const TOKEN = process.env.FLOATERR_AGENT_TOKEN || '';

class AgentError extends Error {
  constructor(message, status, unsupported) {
    super(message);
    this.status = status;
    this.unsupported = unsupported;
  }
}

async function call(server, method, path, body, timeoutMs = 20000) {
  const url = server.agentUrl.replace(/\/$/, '') + path;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(TOKEN ? { 'X-Floaterr-Token': TOKEN } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // A container that is stopped, still installing, or crash-looping all look
    // the same from here; say so plainly rather than leaking a fetch error.
    throw new AgentError(`agent for "${server.id}" is not reachable (${e.name === 'TimeoutError' ? 'timed out' : e.message}) — is the container running?`, 503);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) throw new AgentError(json.error || `agent returned HTTP ${res.status}`, res.status, json.unsupported);
  return json;
}

const agent = {
  health: (s) => call(s, 'GET', '/health', undefined, 5000),
  status: (s) => call(s, 'GET', '/status', undefined, 15000),
  players: (s) => call(s, 'GET', '/players'),
  launchPlan: (s) => call(s, 'GET', '/launch-plan'),
  logs: (s, tail = 200) => call(s, 'GET', `/logs?tail=${tail}`, undefined, 30000),

  announce: (s, message) => call(s, 'POST', '/announce', { message }, 30000),
  save: (s) => call(s, 'POST', '/save', {}, 120000),
  command: (s, command) => call(s, 'POST', '/command', { command }, 30000),
  kick: (s, id, message) => call(s, 'POST', '/kick', { id, message }),
  ban: (s, id, message) => call(s, 'POST', '/ban', { id, message }),
  unban: (s, id) => call(s, 'POST', '/unban', { id }),
  restart: (s) => call(s, 'POST', '/restart', {}, 15000),
  pause: (s) => call(s, 'POST', '/pause', {}),
  resume: (s) => call(s, 'POST', '/resume', {}),

  backups: (s) => call(s, 'GET', '/backups'),
  createBackup: (s, label) => call(s, 'POST', '/backups', { label }, 30 * 60 * 1000),
  deleteBackup: (s, name) => call(s, 'DELETE', `/backups/${encodeURIComponent(name)}`),
  backupUrl: (s, name) => `${s.agentUrl.replace(/\/$/, '')}/backups/${encodeURIComponent(name)}/download`,

  readConfig: (s, p) => call(s, 'GET', `/config?path=${encodeURIComponent(p)}`, undefined, 30000),
  writeConfig: (s, p, content) => call(s, 'PUT', '/config', { path: p, content }, 30000),

  mods: (s) => call(s, 'GET', '/mods'),
  installMod: (s, spec) => call(s, 'POST', '/mods/install', spec, 30 * 60 * 1000),
  removeMod: (s, id) => call(s, 'DELETE', `/mods/${encodeURIComponent(id)}`),

  /** Token header for streaming endpoints the manager proxies. */
  headers: () => (TOKEN ? { 'X-Floaterr-Token': TOKEN } : {}),
};

module.exports = { agent, AgentError };
