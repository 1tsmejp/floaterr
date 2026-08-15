'use strict';

const fs = require('fs');
const path = require('path');
const { render, renderArgs, evalWhen, norm } = require('./template');
const { writeConfig } = require('./configwriter');

/**
 * Loads game definitions and turns a game def + an environment into the three
 * concrete things a server needs: launch argv, config-file contents, and the
 * process environment.
 *
 * Both the manager and the in-container agent use this module, so the launch
 * command previewed in the UI is byte-for-byte the one that gets exec'd.
 */

// ---------------------------------------------------------------- loading
function catalogDir() {
  return process.env.FLOATERR_CATALOG_DIR || path.join(__dirname, '..', 'catalog');
}

function loadGame(id) {
  const file = path.join(catalogDir(), `${id}.json`);
  if (!fs.existsSync(file)) {
    const e = new Error(`Unknown game: ${id}`);
    e.status = 404;
    throw e;
  }
  const def = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (def.id !== id) throw new Error(`${file}: id "${def.id}" does not match filename`);
  return applyDefaults(def);
}

function loadCatalog() {
  return fs.readdirSync(catalogDir())
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((f) => {
      try { return loadGame(f.replace(/\.json$/, '')); } catch (e) {
        return { id: f.replace(/\.json$/, ''), name: f, broken: e.message };
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function applyDefaults(def) {
  const d = JSON.parse(JSON.stringify(def));
  d.confidence = d.confidence || 'unverified';
  d.tags = d.tags || [];
  d.settings = d.settings || [];
  d.configFiles = d.configFiles || [];
  d.install = { method: 'steamcmd', extraSteps: [], ...(d.install || {}) };
  d.steam = { platform: 'linux', auth: 'anonymous', validate: true, clientAppId: null, branch: null, ...(d.steam || {}) };
  d.control = { type: 'none', capabilities: [], commands: {}, ...(d.control || {}) };
  d.mods = { platforms: [], ...(d.mods || {}) };
  d.detect = d.detect || {};
  d.resources = d.resources || {};
  d.runtime = { stopSignal: 'SIGTERM', stopGraceSeconds: 60, args: [], conditionalArgs: [], env: {}, ...(d.runtime || {}) };
  d.data = { backupPaths: null, ...(d.data || {}) };
  if (!d.data.backupPaths) d.data.backupPaths = d.data.saves ? [d.data.saves] : [];
  for (const p of d.ports || []) {
    if (p.public === undefined) p.public = true;
    if (p.sameHostPort === undefined) p.sameHostPort = false;
  }
  for (const s of d.settings) {
    s.group = s.group || 'General';
    s.label = s.label || s.key;
    if (s.restartRequired === undefined) s.restartRequired = true;
    if (s.type === 'password') s.secret = true;
  }
  return d;
}

// ---------------------------------------------------------------- structural checks
/**
 * Cheap structural validation. Deliberately not a JSON Schema validator (that
 * would be another dependency in the runtime image for little gain) — it
 * catches the mistakes that actually happen when hand-writing a game def.
 */
function lintGame(def) {
  const errs = [];
  const warn = [];
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(def.id || '')) errs.push('id must be 2-31 chars of [a-z0-9-]');
  if (!def.name) errs.push('name is required');
  if (!def.runtime || !def.runtime.executable) errs.push('runtime.executable is required');
  if (!def.runtime || !['linux', 'wine'].includes(def.runtime.kind)) errs.push('runtime.kind must be linux or wine');
  if (!def.data || !def.data.root) errs.push('data.root is required');
  if (!Array.isArray(def.ports) || !def.ports.length) errs.push('at least one port is required');

  const portNames = new Set((def.ports || []).map((p) => p.name));
  if (def.control && def.control.port && !portNames.has(def.control.port)) {
    errs.push(`control.port "${def.control.port}" is not a name in ports[]`);
  }
  // A missing app-id is a warning, not an error: the custom-* entries and any
  // placeholder def deliberately leave it blank and take it from STEAM_APP_ID
  // at deploy time. provision.js is what refuses to deploy without one.
  if (def.install.method === 'steamcmd' && !def.steam.serverAppId) {
    warn.push('no steam.serverAppId — the deploy wizard must supply STEAM_APP_ID');
  }

  const fileIds = new Set((def.configFiles || []).map((f) => f.id));
  const keys = new Set();
  for (const s of def.settings || []) {
    if (keys.has(s.key)) errs.push(`duplicate setting key: ${s.key}`);
    keys.add(s.key);
    if (!/^(env|arg|flag|file:[a-z0-9_-]+)$/.test(s.target || '')) errs.push(`${s.key}: bad target "${s.target}"`);
    if (s.target && s.target.startsWith('file:') && !fileIds.has(s.target.slice(5))) {
      errs.push(`${s.key}: target references unknown config file "${s.target.slice(5)}"`);
    }
    if (s.type === 'enum' && !(s.enum || []).length) errs.push(`${s.key}: enum type needs an enum list`);
    if (s.portRef && !portNames.has(s.portRef)) errs.push(`${s.key}: portRef "${s.portRef}" is not a name in ports[]`);
  }

  // Every {{VAR}} used in args must be resolvable from a setting, a port env or
  // a built-in — otherwise the server silently launches with a blank argument.
  const known = new Set([...keys, ...(def.ports || []).map((p) => p.env).filter(Boolean),
    'SERVER_NAME', 'GAME_ID', 'DATA_ROOT', 'MODS']);
  const argText = JSON.stringify([def.runtime.args, def.runtime.conditionalArgs]);
  for (const m of argText.matchAll(/\{\{\s*([A-Za-z0-9_]+)/g)) {
    if (!known.has(m[1])) warn.push(`runtime args reference {{${m[1]}}} which no setting or port provides`);
  }
  if (def.control.type !== 'none' && !def.control.port) warn.push('control adapter has no port reference');
  if (def.confidence === 'unverified') warn.push('confidence is "unverified" — app-id and paths have not been confirmed');
  return { ok: errs.length === 0, errors: errs, warnings: [...new Set(warn)] };
}

// ---------------------------------------------------------------- settings
/** { KEY: default } for every setting that declares one. */
function defaults(def) {
  const out = {};
  for (const s of def.settings) {
    if (s.default !== undefined) out[s.key] = s.default;
  }
  for (const p of def.ports) {
    if (p.env && out[p.env] === undefined) out[p.env] = p.container;
  }
  return out;
}

function settingByKey(def, key) {
  return def.settings.find((s) => s.key === key) || null;
}

/**
 * Coerce + range-check user-submitted values against the game def.
 * Returns the normalised object; throws a 400-ish error listing every problem.
 */
function validateUpdates(def, updates) {
  const out = {};
  const errors = [];
  for (const [key, raw] of Object.entries(updates || {})) {
    const spec = settingByKey(def, key);
    if (!spec) {
      // Unknown keys are allowed through as plain env vars — that is the
      // "customize environment variables" escape hatch for anything the def
      // does not model yet — but they must look like env vars.
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) { errors.push(`${key}: unknown setting and not a valid env var name`); continue; }
      out[key] = raw === null ? null : String(raw);
      continue;
    }
    if (raw === null) { out[key] = null; continue; }
    const v = String(raw).trim();
    switch (spec.type) {
      case 'int':
      case 'port': {
        if (!/^-?\d+$/.test(v)) { errors.push(`${spec.label}: must be a whole number`); break; }
        const n = parseInt(v, 10);
        const min = spec.min !== undefined ? spec.min : (spec.type === 'port' ? 1 : -Infinity);
        const max = spec.max !== undefined ? spec.max : (spec.type === 'port' ? 65535 : Infinity);
        if (n < min || n > max) { errors.push(`${spec.label}: must be between ${min} and ${max}`); break; }
        out[key] = n;
        break;
      }
      case 'float': {
        if (!/^-?\d*\.?\d+$/.test(v)) { errors.push(`${spec.label}: must be a number`); break; }
        const n = parseFloat(v);
        if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) {
          errors.push(`${spec.label}: must be between ${spec.min} and ${spec.max}`); break;
        }
        out[key] = n;
        break;
      }
      case 'bool':
        if (!/^(true|false|yes|no|on|off|1|0)$/i.test(v)) { errors.push(`${spec.label}: must be true or false`); break; }
        out[key] = norm(v) === 'true';
        break;
      case 'enum':
        if (!spec.enum.some((e) => e.toLowerCase() === v.toLowerCase())) {
          errors.push(`${spec.label}: must be one of ${spec.enum.join(', ')}`); break;
        }
        out[key] = spec.enum.find((e) => e.toLowerCase() === v.toLowerCase());
        break;
      default: {
        if (spec.maxLength && v.length > spec.maxLength) { errors.push(`${spec.label}: max ${spec.maxLength} characters`); break; }
        // minLength only bites on a non-empty value: "unset" is a valid state
        // for an optional password, "3 characters" is not.
        if (spec.minLength && v.length > 0 && v.length < spec.minLength) { errors.push(`${spec.label}: at least ${spec.minLength} characters`); break; }
        if (spec.pattern && !new RegExp(spec.pattern).test(v)) { errors.push(`${spec.label}: does not match the required format`); break; }
        if (spec.required && !v) { errors.push(`${spec.label}: required`); break; }
        out[key] = v;
      }
    }
  }
  if (errors.length) {
    const e = new Error('Validation failed: ' + errors.join('; '));
    e.status = 400;
    e.details = errors;
    throw e;
  }
  return out;
}

// ---------------------------------------------------------------- resolution
/**
 * Turn a game def + env into what the agent needs to boot the server.
 *
 * @param {object} def  game definition
 * @param {object} env  process.env-shaped values (compose environment)
 * @returns {{ argv: string[], workdir: string, exe: string, processEnv: object,
 *             files: Array<{path, format, contents}>, missing: string[] }}
 */
function resolveLaunch(def, env) {
  const vars = { ...defaults(def), ...stripUndefined(env) };
  vars.DATA_ROOT = def.data.root;
  vars.GAME_ID = def.id;

  // --- launch arguments -------------------------------------------------
  const argv = renderArgs(def.runtime.args, vars);
  for (const rule of def.runtime.conditionalArgs || []) {
    if (evalWhen(rule.when, vars)) argv.push(...renderArgs(rule.args, vars));
  }
  for (const s of def.settings.filter((x) => x.target === 'flag')) {
    const v = vars[s.key];
    if (v === undefined || v === null || v === '') continue;
    argv.push(...flagArgs(s, v));
  }

  // --- config files -----------------------------------------------------
  const files = [];
  for (const f of def.configFiles) {
    const values = {};
    const specs = {};
    for (const s of def.settings.filter((x) => x.target === `file:${f.id}`)) {
      if (vars[s.key] === undefined) continue;
      const fk = s.fileKey || s.key;
      values[fk] = vars[s.key];
      specs[fk] = s;
    }
    if (!Object.keys(values).length && !f.template) continue;
    files.push({ id: f.id, path: f.path, format: f.format, spec: f, values, specs });
  }

  // --- process environment ---------------------------------------------
  const processEnv = { ...def.runtime.env };
  for (const s of def.settings.filter((x) => x.target === 'env')) {
    if (vars[s.key] !== undefined && vars[s.key] !== null) processEnv[s.key] = String(vars[s.key]);
  }
  for (const p of def.ports) {
    if (p.env && vars[p.env] !== undefined) processEnv[p.env] = String(vars[p.env]);
  }

  const missing = def.settings
    .filter((s) => s.required && (vars[s.key] === undefined || vars[s.key] === ''))
    .map((s) => s.key);

  // The executable itself may be templated — that is what lets custom-linux /
  // custom-wine host an arbitrary game whose binary path is a user setting.
  const exe = render(def.runtime.executable, vars);
  if (!exe) missing.push('SERVER_EXECUTABLE');
  const workdir = def.runtime.workdir !== undefined && def.runtime.workdir !== null
    ? path.posix.join(def.data.root, render(def.runtime.workdir, vars))
    : path.posix.dirname(path.posix.join(def.data.root, exe || '.'));

  // Free-form LAUNCH_ARGS (custom entries) are appended last so they can
  // override anything the def supplied.
  if (vars.LAUNCH_ARGS) argv.push(...renderArgs(splitArgs(String(vars.LAUNCH_ARGS)), vars));

  return { argv, exe: path.posix.join(def.data.root, exe || ''), workdir, processEnv, files, missing, vars };
}

/** Split a shell-ish command line, honouring single and double quotes. */
function splitArgs(line) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** The app-id actually used to install: the def's, or STEAM_APP_ID from env. */
function effectiveAppId(def, env = {}) {
  const id = def.steam.serverAppId || parseInt(env.STEAM_APP_ID, 10) || null;
  return Number.isInteger(id) && id > 0 ? id : null;
}

function flagArgs(spec, value) {
  const style = spec.flagStyle || '-key value';
  const key = spec.fileKey || spec.key;
  const v = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
  switch (style) {
    case '+key value': return [`+${key}`, v];
    case '-key=value': return [`-${key}=${v}`];
    case '--key value': return [`--${key}`, v];
    case '--key=value': return [`--${key}=${v}`];
    default: return [`-${key}`, v];
  }
}

/** Render every config file for a def against `env`, given current contents. */
function renderConfigFiles(def, env, readFile) {
  const { files } = resolveLaunch(def, env);
  return files.map((f) => ({
    path: path.posix.join(def.data.root, f.path),
    contents: writeConfig(f.format, readFile(f.path) || '', f.spec, f.values, f.specs),
  }));
}

function stripUndefined(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) if (v !== undefined) out[k] = v;
  return out;
}

/** Group settings for the UI form, preserving catalog order within a group. */
function settingGroups(def) {
  const groups = new Map();
  for (const s of def.settings) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  return [...groups.entries()].map(([name, settings]) => ({ name, settings }));
}

module.exports = {
  loadGame, loadCatalog, catalogDir, applyDefaults, lintGame,
  defaults, settingByKey, validateUpdates, resolveLaunch, renderConfigFiles,
  settingGroups, effectiveAppId, splitArgs, render,
};
