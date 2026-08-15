'use strict';

/**
 * {{KEY}} substitution used for launch arguments and config templates, plus
 * the tiny expression language behind `runtime.conditionalArgs[].when`.
 *
 * Shared verbatim between the manager (which previews a launch command line in
 * the UI) and the in-container agent (which actually execs it), so what the UI
 * shows is what runs.
 */

const VAR = /\{\{\s*([A-Za-z0-9_]+)\s*(?::([^}]*))?\}\}/g;

/** Replace {{KEY}} / {{KEY:fallback}} in `str` from `vars`. */
function render(str, vars) {
  return String(str).replace(VAR, (_m, key, fallback) => {
    const v = vars[key];
    if (v === undefined || v === null || v === '') return fallback === undefined ? '' : fallback;
    return String(v);
  });
}

/** True if `str` contains at least one {{KEY}} that resolves to empty. */
function hasEmptyVar(str, vars) {
  let m;
  VAR.lastIndex = 0;
  while ((m = VAR.exec(str))) {
    const v = vars[m[1]];
    if ((v === undefined || v === null || v === '') && m[2] === undefined) return true;
  }
  return false;
}

// A bare launch flag: "-password", "--world", "+server.url".
const FLAG = /^[-+]{1,2}[A-Za-z]/;

/**
 * Render an argv array, dropping unset optional arguments.
 *
 * An argument whose {{KEY}} resolves to empty is dropped, and so is the
 * immediately preceding argument when it looks like a flag. This matters:
 * `-password ""` is not the same as omitting `-password` (Valheim refuses to
 * start), and leaving a bare `+server.url` behind makes Rust swallow the *next*
 * argument as its value. Provide `{{KEY:fallback}}` when a default is wanted
 * instead of a drop.
 */
function renderArgs(args, vars) {
  const out = [];
  for (const raw of args || []) {
    const arg = String(raw);
    VAR.lastIndex = 0;
    if (!VAR.test(arg)) { VAR.lastIndex = 0; out.push(arg); continue; }
    VAR.lastIndex = 0;
    if (hasEmptyVar(arg, vars)) {
      const prev = out[out.length - 1];
      if (prev !== undefined && FLAG.test(prev)) out.pop();
      continue;
    }
    out.push(render(arg, vars));
  }
  return out;
}

/**
 * Evaluate a `when` expression: KEY, KEY==value, KEY!=value, KEY>n, KEY<n.
 * Bare KEY is truthy for anything other than "", "0", "false" (case-insensitive)
 * — the shapes booleans actually arrive in from a compose env block.
 */
function evalWhen(expr, vars) {
  const m = String(expr).trim().match(/^([A-Za-z0-9_]+)\s*(==|!=|>=|<=|>|<)?\s*(.*)$/);
  if (!m) return false;
  const [, key, op, rawRhs] = m;
  const lhs = vars[key];
  if (!op) return truthy(lhs);
  const rhs = rawRhs.trim().replace(/^["']|["']$/g, '');
  switch (op) {
    case '==': return norm(lhs) === norm(rhs);
    case '!=': return norm(lhs) !== norm(rhs);
    case '>': return Number(lhs) > Number(rhs);
    case '<': return Number(lhs) < Number(rhs);
    case '>=': return Number(lhs) >= Number(rhs);
    case '<=': return Number(lhs) <= Number(rhs);
    default: return false;
  }
}

function truthy(v) {
  if (v === undefined || v === null) return false;
  return !/^(|0|false|no|off)$/i.test(String(v).trim());
}

function norm(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (/^(true|yes|on)$/i.test(s)) return 'true';
  if (/^(false|no|off)$/i.test(s)) return 'false';
  return s.toLowerCase();
}

module.exports = { render, renderArgs, evalWhen, truthy, norm };
