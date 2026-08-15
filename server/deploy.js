'use strict';

const crypto = require('crypto');
const gd = require('../shared/gamedef');
const { readEnv, updateEnv, syncPorts } = require('./compose');
const { dockerctl } = require('./dockerctl');
const { controlFor } = require('./control');
const { appendHistory, updateServer } = require('./config');
const { resolvePorts } = require('./provision');

/**
 * The deploy pipeline: apply settings changes to a running server safely.
 *
 * Every step is conditional on what the game can actually do. Palworld can be
 * announced to and saved over REST; Valheim can do neither. Rather than having
 * two pipelines, each step asks the agent whether the capability exists and
 * records a skipped step when it does not. The job log then tells the operator
 * exactly what protection they did and did not get — which matters, because
 * "restarted without warning anyone" should be visible, not silent.
 *
 *  1. validate settings against the game definition
 *  2. announce a countdown            (needs `announce`)
 *  3. save the world                  (needs `save`)
 *  4. rewrite docker-compose.yml      (timestamped backup)
 *  5. sync ports: mappings if a port setting moved
 *  6. docker compose up -d            (graceful recreate)
 *  7. wait for the agent to report running, and the game to answer
 *  8. verify the settings that were asked for
 *  9. optional completion announcement
 */

const jobs = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newJob(serverId, kind) {
  const job = {
    id: crypto.randomUUID(),
    serverId, kind,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    steps: [],
    error: null,
    validation: null,
  };
  jobs.set(job.id, job);
  if (jobs.size > 200) jobs.delete(jobs.keys().next().value);
  return job;
}

function step(job, name) {
  const s = { name, status: 'running', detail: '', startedAt: new Date().toISOString(), finishedAt: null };
  job.steps.push(s);
  const done = (status) => (detail = '') => {
    s.status = status;
    s.detail = detail;
    s.finishedAt = new Date().toISOString();
  };
  return { ok: done('ok'), warn: done('warn'), skip: done('skipped'), fail: done('failed'), note: (d) => { s.detail = d; } };
}

function fmtTime(sec) {
  if (sec >= 60) { const m = Math.round(sec / 60); return `${m} minute${m === 1 ? '' : 's'}`; }
  return `${sec} seconds`;
}

/**
 * @param {object} server registry entry
 * @param {object} opts { updates, countdownSeconds, message, completeMessage, restart }
 */
async function startDeploy(server, opts = {}) {
  const {
    updates = {},
    countdownSeconds = 60,
    message = 'Server restart in {time} — settings update incoming.',
    completeMessage = null,
    restart = true,
  } = opts;

  const def = gd.loadGame(server.gameId);
  const ctl = await controlFor(server);

  // An adopted container whose compose file this manager cannot read has no
  // safe way to have its settings rewritten — refuse up front rather than
  // restarting it and reporting success for a change that never happened.
  if (server.adopted && Object.keys(opts.updates || {}).length && !(server.capabilities || {}).settings) {
    const e = new Error('This adopted container\u2019s compose file is not readable from the manager, so its settings cannot be changed here. Edit it on the host, or deploy a fresh server from the Library.');
    e.status = 400;
    throw e;
  }

  const hasUpdates = Object.keys(updates).length > 0;
  const normalized = hasUpdates ? gd.validateUpdates(def, updates) : {};
  const job = newJob(server.id, hasUpdates ? (restart ? 'settings+restart' : 'settings-only') : 'restart');

  (async () => {
    try {
      const state = await dockerctl.containerState(server.containerName);
      const wasRunning = state.status === 'running';
      if (!wasRunning) job.kind = hasUpdates ? 'settings+start' : 'start';

      // Ask the agent what this game supports rather than guessing from the def:
      // the running container is the authority on its own capabilities.
      let caps = new Set();
      if (wasRunning) {
        try { caps = new Set((await ctl.status()).capabilities || []); }
        catch { /* agent down; every capability step will skip */ }
      }

      // --- 1. announce ------------------------------------------------
      if (restart && countdownSeconds > 0) {
        const st = step(job, `Warn players (${fmtTime(countdownSeconds)})`);
        if (!wasRunning) st.skip('server is not running — nobody to warn');
        else if (!caps.has('announce')) st.skip(`${def.name} has no in-game announcement channel over ${def.control.type} — restarting without warning`);
        else {
          try {
            const marks = [countdownSeconds, 60, 30, 10]
              .filter((m, i, a) => m <= countdownSeconds && a.indexOf(m) === i)
              .sort((a, b) => b - a);
            for (let i = 0; i < marks.length; i++) {
              await ctl.announce(message.replace(/\{time\}/g, fmtTime(marks[i])));
              st.note(`announced at T-${fmtTime(marks[i])}`);
              await sleep((marks[i] - (marks[i + 1] ?? 0)) * 1000);
            }
            st.ok(`${marks.length} announcement(s) sent`);
          } catch (e) { st.warn(`announcements failed (${e.message}) — continuing`); }
        }
      }

      // --- 2. save ----------------------------------------------------
      if (restart) {
        const st = step(job, 'Save world');
        if (!wasRunning) st.skip('server is not running');
        else if (!caps.has('save')) st.skip(`${def.name} cannot be told to save remotely — relying on its own autosave and a graceful stop signal (${def.runtime.stopSignal})`);
        else {
          try { await ctl.save(); st.ok(); }
          catch (e) { st.warn(`save failed (${e.message}) — the graceful stop should still flush`); }
        }
      }

      // --- 3. write compose -------------------------------------------
      if (hasUpdates) {
        const st = step(job, 'Update docker-compose.yml');
        const oldEnv = readEnv(server.composeFile, server.serviceName);
        const backup = updateEnv(server.composeFile, server.serviceName, normalized);
        st.ok(`${Object.keys(normalized).length} setting(s) written · backup ${backup.split('/').pop()}`);

        // --- 4. port cutover ------------------------------------------
        const portSettings = def.settings.filter((s) => s.portRef && s.key in normalized);
        if (portSettings.length) {
          const st2 = step(job, 'Sync published port mappings');
          try {
            const merged = { ...oldEnv, ...normalized };
            const before = resolvePorts(def, oldEnv);
            const after = resolvePorts(def, merged);
            const changes = after.map((a) => {
              const b = before.find((x) => x.name === a.name);
              return { ...a, oldHost: b ? b.host : a.host, newHost: a.host };
            }).filter((c) => c.oldHost !== c.newHost);
            const rewrites = syncPorts(server.composeFile, server.serviceName, changes);
            updateServer(server.id, { ports: after });
            st2.ok(rewrites.length ? rewrites.join(', ') : 'mappings already correct');
          } catch (e) {
            st2.warn(`could not rewrite port mappings (${e.message}) — edit the ports: section by hand`);
          }
        }
      }

      // --- 5. recreate ------------------------------------------------
      if (restart) {
        const st = step(job, wasRunning ? 'Recreate container' : 'Start container');
        // An env change makes compose recreate on its own; force it only when
        // there is nothing for compose to notice.
        if (server.adopted) await ctl.restart();
        else await dockerctl.composeUp(server, { forceRecreate: !hasUpdates && wasRunning });
        st.ok();

        // --- 6. wait for ready ----------------------------------------
        const st2 = step(job, 'Wait for the server to come up');
        const deadline = Date.now() + 20 * 60 * 1000;
        let ready = false;
        let lastDetail = '';
        while (Date.now() < deadline) {
          await sleep(5000);
          const cs = await dockerctl.containerState(server.containerName);
          if (cs.status === 'exited' || cs.status === 'dead') {
            throw new Error(`container ${cs.status} during startup (exit ${cs.exitCode}) — check the logs tab`);
          }
          try {
            const s = await ctl.status();
            lastDetail = `${s.phase}${s.detail ? ` — ${s.detail}` : ''}`;
            st2.note(lastDetail);
            if (s.phase === 'failed') throw new Error(s.error || s.detail || 'agent reported failure');
            // "running" means the process is up; when the game answers its own
            // control port we know it is genuinely serving, not just launched.
            if (s.phase === 'running') {
              if (!s.capabilities.length || s.process.ready) { ready = true; break; }
              try { await ctl.players(); ready = true; break; } catch { /* still loading */ }
            }
          } catch (e) {
            if (/agent reported failure|agent returned/.test(e.message)) throw e;
            st2.note(`waiting for the agent… (${e.message})`);
          }
        }
        if (!ready) throw new Error(`server did not come up within 20 minutes (last state: ${lastDetail || 'unknown'})`);
        st2.ok(lastDetail || 'running');
      }

      // --- 7. verify --------------------------------------------------
      if (hasUpdates && restart) {
        const st = step(job, 'Verify applied settings');
        try {
          const plan = (await ctl.launchPlan()) || { exe: null, argv: [] };
          const env = readEnv(server.composeFile, server.serviceName);
          const results = Object.keys(normalized).map((key) => {
            const spec = gd.settingByKey(def, key);
            const want = String(normalized[key]);
            const got = String(env[key] ?? '');
            return { key, label: spec ? spec.label : key, want, got, ok: normalizeCompare(want) === normalizeCompare(got) };
          });
          job.validation = { settings: results, launch: { exe: plan.exe, argv: plan.argv } };
          const bad = results.filter((r) => !r.ok);
          if (bad.length) st.warn(`${bad.length} setting(s) did not land: ${bad.map((b) => b.label).join(', ')}`);
          else st.ok(`${results.length} setting(s) confirmed in the running container`);
        } catch (e) { st.warn(`could not verify (${e.message})`); }
      }

      // --- 8. completion ----------------------------------------------
      if (restart && completeMessage) {
        const st = step(job, 'Completion announcement');
        if (!caps.has('announce')) st.skip('not supported by this game');
        else {
          try { await ctl.announce(completeMessage); st.ok(); }
          catch (e) { st.warn(e.message); }
        }
      }

      job.status = 'succeeded';
    } catch (e) {
      job.error = e.message;
      job.status = 'failed';
      const last = job.steps[job.steps.length - 1];
      if (last && last.status === 'running') {
        last.status = 'failed';
        last.detail = e.message;
        last.finishedAt = new Date().toISOString();
      }
    } finally {
      job.finishedAt = new Date().toISOString();
      appendHistory('deploys', {
        serverId: server.id, jobId: job.id, kind: job.kind, status: job.status,
        // Values may be passwords; record which keys changed, never what to.
        settings: Object.keys(normalized), error: job.error,
      });
    }
  })();

  return job;
}

function normalizeCompare(v) {
  const s = String(v).trim();
  if (/^(true|yes|on)$/i.test(s)) return 'true';
  if (/^(false|no|off)$/i.test(s)) return 'false';
  if (/^-?\d+\.?\d*$/.test(s)) return String(Number(s));
  return s;
}

const getJob = (id) => jobs.get(id) || null;
const listJobs = (serverId) => [...jobs.values()]
  .filter((j) => !serverId || j.serverId === serverId)
  .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

module.exports = { startDeploy, getJob, listJobs };
