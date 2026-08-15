'use strict';

/**
 * Renders managed settings into a game's own config-file format.
 *
 * Every writer is *merge-first*: it parses whatever is already on disk and only
 * touches the keys Floaterr manages. Hand edits, mod-added keys and comments
 * survive a settings deploy — which is the difference between a manager people
 * trust and one they stop using after it eats their tweaks.
 *
 * Formats: ue-ini (Palworld's OptionSettings=(a=1,b=2)), ini, kv, json, yaml, xml.
 */

// ---------------------------------------------------------------- value coercion
function fmtValue(value, spec = {}) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  const s = String(value);
  if (spec.type === 'bool') return /^(true|yes|on|1)$/i.test(s) ? 'True' : 'False';
  return s;
}

// ---------------------------------------------------------------- ue-ini
/**
 * Unreal "single line of tuples" config, as used by Palworld:
 *
 *   [/Script/Pal.PalGameWorldSettings]
 *   OptionSettings=(Difficulty=None,DayTimeSpeedRate=1.000000,ServerName="Hi")
 *
 * Parse the tuple respecting quotes and nested parens, merge, re-emit.
 */
function parseUeTuple(body) {
  const out = {};
  let i = 0, depth = 0, inQ = false, cur = '';
  const parts = [];
  while (i < body.length) {
    const c = body[i];
    if (c === '"' && body[i - 1] !== '\\') inQ = !inQ;
    if (!inQ && c === '(') depth++;
    if (!inQ && c === ')') depth--;
    if (!inQ && depth === 0 && c === ',') { parts.push(cur); cur = ''; i++; continue; }
    cur += c;
    i++;
  }
  if (cur.trim()) parts.push(cur);
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    out[p.slice(0, eq).trim()] = p.slice(eq + 1);
  }
  return out;
}

function writeUeIni(existing, { section, key }, values, specs) {
  const text = existing || '';
  const sectionHeader = `[${section}]`;
  const re = new RegExp(`^${escapeRe(key)}=\\((.*)\\)\\s*$`, 'm');

  let current = {};
  const m = text.match(re);
  if (m) current = parseUeTuple(m[1]);

  for (const [k, v] of Object.entries(values)) {
    if (v === null) { delete current[k]; continue; }
    const spec = specs[k] || {};
    const raw = fmtValue(v, spec);
    // Strings must be quoted here or a comma in a server name shreds the tuple.
    const isText = spec.type === 'string' || spec.type === 'password' || spec.type === 'text';
    current[k] = isText || spec.quote === true ? `"${raw.replace(/"/g, '')}"` : raw;
  }

  const line = `${key}=(${Object.entries(current).map(([k, v]) => `${k}=${v}`).join(',')})`;
  if (m) return text.replace(re, line);
  if (text.includes(sectionHeader)) {
    return text.replace(sectionHeader, `${sectionHeader}\n${line}`);
  }
  return `${text ? text.replace(/\s*$/, '\n\n') : ''}${sectionHeader}\n${line}\n`;
}

// ---------------------------------------------------------------- ini
function writeIni(existing, { section }, values, specs) {
  const lines = (existing || '').split('\n');
  const wanted = section ? `[${section}]` : null;
  let start = 0, end = lines.length;

  if (wanted) {
    const idx = lines.findIndex((l) => l.trim() === wanted);
    if (idx === -1) {
      const body = Object.entries(values)
        .filter(([, v]) => v !== null)
        .map(([k, v]) => `${k}=${fmtValue(v, specs[k])}`).join('\n');
      const prefix = existing ? existing.replace(/\s*$/, '\n\n') : '';
      return `${prefix}${wanted}\n${body}\n`;
    }
    start = idx + 1;
    end = lines.findIndex((l, i) => i > idx && /^\s*\[/.test(l));
    if (end === -1) end = lines.length;
  }

  const remaining = { ...values };
  for (let i = start; i < end; i++) {
    const m = lines[i].match(/^(\s*)([A-Za-z0-9_.\-]+)(\s*=\s*)(.*)$/);
    if (!m) continue;
    const k = m[2];
    if (!(k in remaining)) continue;
    if (remaining[k] === null) { lines[i] = null; delete remaining[k]; continue; }
    lines[i] = `${m[1]}${k}${m[3]}${fmtValue(remaining[k], specs[k])}`;
    delete remaining[k];
  }
  const additions = Object.entries(remaining)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}=${fmtValue(v, specs[k])}`);
  const head = lines.slice(0, end).filter((l) => l !== null);
  const tail = lines.slice(end).filter((l) => l !== null);
  return [...head, ...additions, ...tail].join('\n').replace(/\n{3,}/g, '\n\n');
}

// ---------------------------------------------------------------- kv
/** Flat `key=value` file with no sections (Valheim adminlist-style, Rust cfg). */
function writeKv(existing, _opts, values, specs) {
  return writeIni(existing, {}, values, specs);
}

// ---------------------------------------------------------------- json
function writeJson(existing, _opts, values, specs) {
  let doc = {};
  try { doc = JSON.parse(existing || '{}'); } catch { doc = {}; }
  for (const [k, v] of Object.entries(values)) {
    if (v === null) { deepDelete(doc, k); continue; }
    deepSet(doc, k, coerceNative(v, specs[k]));
  }
  return JSON.stringify(doc, null, 2) + '\n';
}

/** Dotted keys address nested objects: "Server.MaxPlayers" -> {Server:{MaxPlayers}}. */
function deepSet(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function deepDelete(obj, dotted) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) return;
    cur = cur[parts[i]];
  }
  delete cur[parts[parts.length - 1]];
}

function coerceNative(v, spec = {}) {
  if (spec.type === 'bool') return /^(true|yes|on|1)$/i.test(String(v));
  if (spec.type === 'int' || spec.type === 'port') return parseInt(v, 10);
  if (spec.type === 'float') return parseFloat(v);
  return v === null || v === undefined ? '' : String(v);
}

// ---------------------------------------------------------------- yaml
/**
 * Deliberately line-based rather than a full YAML round-trip: Empyrion and
 * friends ship heavily commented config files, and a real YAML emitter throws
 * every one of those comments away. Only managed top-level (or single-nested)
 * scalar keys are rewritten in place.
 */
function writeYaml(existing, opts, values, specs) {
  const lines = (existing || '').split('\n');
  const remaining = { ...values };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)([A-Za-z0-9_.\-]+)(\s*:\s*)(.*)$/);
    if (!m) continue;
    const k = m[2];
    if (!(k in remaining)) continue;
    if (remaining[k] === null) { lines[i] = null; delete remaining[k]; continue; }
    const val = fmtValue(remaining[k], specs[k]);
    const needsQuote = /[:#]|^\s|\s$/.test(val) || val === '';
    lines[i] = `${m[1]}${k}${m[3]}${needsQuote ? JSON.stringify(val) : val}`;
    delete remaining[k];
  }
  const additions = Object.entries(remaining)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}: ${fmtValue(v, specs[k])}`);
  return [...lines.filter((l) => l !== null), ...additions].join('\n');
}

// ---------------------------------------------------------------- xml
/** Attribute-style config (7 Days to Die serverconfig.xml). */
function writeXml(existing, _opts, values, specs) {
  let text = existing || '<?xml version="1.0"?>\n<ServerSettings>\n</ServerSettings>\n';
  for (const [k, v] of Object.entries(values)) {
    const re = new RegExp(`(<property\\s+name=")${escapeRe(k)}("\\s+value=")([^"]*)(")`, 'i');
    if (v === null) {
      text = text.replace(new RegExp(`\\s*<property\\s+name="${escapeRe(k)}"[^>]*/?>\\s*\n?`, 'i'), '\n');
      continue;
    }
    const val = escapeXml(fmtValue(v, specs[k]));
    if (re.test(text)) text = text.replace(re, `$1${k}$2${val}$4`);
    else text = text.replace(/(<\/ServerSettings>)/i, `  <property name="${k}" value="${val}"/>\n$1`);
  }
  return text;
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// ---------------------------------------------------------------- entry point
const WRITERS = {
  'ue-ini': writeUeIni,
  ini: writeIni,
  kv: writeKv,
  json: writeJson,
  yaml: writeYaml,
  xml: writeXml,
};

/**
 * @param {string}  format    one of WRITERS
 * @param {string}  existing  current file contents ('' if absent)
 * @param {object}  fileSpec  the configFiles[] entry (section, key, template)
 * @param {object}  values    { fileKey: value }; a null value removes the key
 * @param {object}  specs     { fileKey: settingSpec } for type-aware formatting
 */
function writeConfig(format, existing, fileSpec, values, specs = {}) {
  const writer = WRITERS[format];
  if (!writer) throw new Error(`Unknown config format: ${format}`);
  const base = existing && existing.trim() ? existing : (fileSpec.template || '');
  return writer(base, fileSpec, values, specs);
}

module.exports = { writeConfig, parseUeTuple, fmtValue, WRITERS };
