'use strict';

/**
 * Front-end smoke test.
 *
 * Written after shipping a blank UI: `public/app.js` had three unclosed parens,
 * so the whole script failed to parse and <main> never filled. Every
 * server-side test passed, because none of them ever looked at the browser
 * bundle. A syntax check alone would have caught that, but it would not catch a
 * typo'd function name in a view — so this actually executes app.js against a
 * minimal DOM stub and asserts the rendered output.
 *
 * No jsdom: the stub is ~80 lines and keeps the project dependency-free.
 *
 *   node tools/ui-smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

// ---------------------------------------------------------------- DOM stub
function mkEl(tag) {
  return {
    nodeType: 1, tagName: String(tag).toUpperCase(), children: [], attrs: {},
    className: '', style: {}, dataset: {}, value: '', files: [],
    scrollTop: 0, scrollHeight: 0, disabled: false, _text: null,
    append(...kids) { for (const k of kids) if (k !== null && k !== undefined) this.children.push(k); },
    replaceChildren(...kids) { this.children = []; this._text = null; this.append(...kids); },
    remove() {},
    addEventListener() {},
    setAttribute(k, v) { this.attrs[k] = v; if (k === 'value') this.value = v; },
    getAttribute(k) { return this.attrs[k]; },
    querySelectorAll() { return []; },
    showModal() {}, close() {},
    classList: { toggle() {}, add() {}, remove() {} },
    set textContent(v) { this._text = String(v); this.children = []; },
    get textContent() {
      if (this._text !== null) return this._text;
      return this.children.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
    },
    set innerHTML(v) { this._text = String(v); },
    get innerHTML() { return this._text || ''; },
  };
}

function makeDom() {
  const byId = {};
  for (const id of ['view', 'toasts', 'modal', 'modalbody', 'hostbadge']) byId[id] = mkEl('div');
  return {
    byId,
    document: {
      hidden: false,
      createElement: mkEl,
      createTextNode: (s) => ({ nodeType: 3, textContent: String(s) }),
      getElementById: (id) => byId[id] || null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
}

// ---------------------------------------------------------------- fixtures
const SERVERS = [{
  id: 'valheim-test', name: 'Floaterr Test World', gameId: 'valheim', gameName: 'Valheim',
  runtime: 'linux',
  ports: [{ name: 'game', host: 2456, container: 2456, proto: 'udp', public: true }],
  container: { status: 'running', health: 'healthy', startedAt: new Date().toISOString(), exitCode: 0 },
  phase: 'running', detail: '', players: [{ name: 'Joe' }],
  info: { name: 'Floaterr Test World', players: 1, maxPlayers: 10 },
  paused: false, update: null, lastBackupAt: null,
}];

const HOST = {
  docker: true, info: { cpus: 4, memGb: 16, version: '29.6.1', os: 'Debian' },
  network: 'floaterr_net', stacksDir: '/opt/floaterr/stacks', stacksDirPresent: true,
  images: { linux: { tag: 'a', present: true }, wine: { tag: 'b', present: true } },
  steam: null, usedPorts: [], authenticated: true,
};

const CATALOG = {
  games: [
    { id: 'valheim', name: 'Valheim', icon: '🪓', blurb: 'Viking survival.', tags: ['survival'], confidence: 'verified', runtime: 'linux', control: 'a2s', modPlatforms: ['thunderstore'], resources: { ramGb: 4 }, appId: 896660, needsAppId: false, ok: true, warnings: [] },
    { id: 'windrose', name: 'Windrose', icon: '🧭', blurb: '', tags: [], confidence: 'unverified', runtime: 'wine', control: 'a2s', modPlatforms: [], resources: {}, appId: null, needsAppId: true, ok: true, warnings: [] },
  ],
  images: {},
};

const DISCOVER = {
  candidates: [{
    container: {
      name: 'palworld-wine-test', image: 'palworld-wine-test:latest', state: 'running',
      startedAt: new Date().toISOString(),
      ports: [{ container: 8211, host: 8211, proto: 'udp' }, { container: 8212, host: 8312, proto: 'tcp' }],
      composeProject: 'palworld-wine-test', composeFile: '/stacks/wine-test/docker-compose.yml',
      composeService: 'palworld-wine-test', envKeys: ['ADMIN_PASSWORD', 'PUBLIC_PORT'], mounts: ['/palworld'],
    },
    matches: [{ gameId: 'palworld', gameName: 'Palworld', icon: '🌴', confidence: 'high', score: 97, reasons: ['image contains "palworld"', '3 characteristic env var(s)'] }],
  }],
  ignored: [{ name: 'portainer', image: 'portainer/portainer-ce', reason: 'no game signals' }],
};

const ROUTES = {
  '/servers': SERVERS, '/host': HOST, '/catalog': CATALOG,
  '/steam': { steam: null, sidecar: 'running' },
  '/discover': DISCOVER,
};

// ---------------------------------------------------------------- runner
/** Load app.js in a sandbox and let its initial render settle. */
async function boot() {
  const dom = makeDom();
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const calls = [];
  const sandbox = {
    document: dom.document,
    console,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: async (url) => {
      const p = String(url).replace(/^\/api/, '').split('?')[0];
      calls.push(p);
      const body = ROUTES[p];
      return {
        ok: body !== undefined,
        status: body !== undefined ? 200 : 404,
        text: async () => JSON.stringify(body === undefined ? { error: 'not stubbed: ' + p } : body),
      };
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // Throwing here is the point: a parse error fails the test loudly.
  vm.runInContext(src, sandbox, { filename: 'public/app.js' });
  // Let the initial render()'s promise chain drain.
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  return { dom, sandbox, calls };
}

(async function main() {
  console.log('\nfront-end');

  test('app.js is syntactically valid', () => {
    new vm.Script(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'));
  });

  test('index.html references the scripts it needs', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const id of ['view', 'toasts', 'modal', 'modalbody', 'hostbadge']) {
      assert.ok(html.includes(`id="${id}"`), `index.html is missing #${id}, which app.js looks up`);
    }
    assert.ok(html.includes('src="app.js"'), 'app.js is not loaded');
    assert.ok(html.includes('href="style.css"'), 'style.css is not loaded');
  });

  // ---- stylesheet sanity -------------------------------------------------
  // CSS fails silently: a malformed colour or an undefined custom property is
  // dropped by the browser with no error, so the page just looks subtly wrong.
  // These checks are cheap and catch exactly the typos that are invisible.
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

  test('style.css has balanced braces', () => {
    const open = (css.match(/{/g) || []).length;
    const close = (css.match(/}/g) || []).length;
    assert.strictEqual(open, close, `${open} '{' vs ${close} '}'`);
  });

  test('every hex colour in style.css is valid', () => {
    const bad = [];
    for (const m of css.matchAll(/#([0-9a-zA-Z]+)/g)) {
      const v = m[1];
      if (!/^([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v)) bad.push('#' + v);
    }
    assert.strictEqual(bad.length, 0, `malformed colour(s): ${bad.join(', ')}`);
  });

  test('every var() reference is defined', () => {
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    const missing = [...used].filter((v) => !defined.has(v));
    assert.strictEqual(missing.length, 0, `undefined custom propert(ies): ${missing.join(', ')}`);
  });

  test('no light-mode branch reintroduces a white background', () => {
    // Deliberate product decision: Floaterr is dark-only. A stray
    // prefers-color-scheme block is how the white would come back.
    assert.ok(!/prefers-color-scheme:\s*light/.test(css),
      'a prefers-color-scheme: light block is back in style.css');
  });

  test('classes app.js relies on are defined in style.css', () => {
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    // Only structural, statically-written class names — dynamic ones are skipped.
    const used = new Set();
    for (const m of appSrc.matchAll(/class:\s*'([a-z0-9 _-]+)'/g)) {
      for (const c of m[1].split(/\s+/)) if (c) used.add(c);
    }
    const missing = [...used].filter((c) => !new RegExp(`\\.${c}\\b`).test(css));
    assert.strictEqual(missing.length, 0, `used in app.js but absent from style.css: ${missing.join(', ')}`);
  });

  const { dom, sandbox, calls } = await boot();

  test('the servers view actually renders content', () => {
    const view = dom.byId.view;
    assert.ok(view.children.length > 0, '<main> is empty — the UI would look blank');
    const text = view.textContent;
    assert.ok(!/^Loading/.test(text.trim()), 'view is still showing the loading placeholder');
    assert.ok(text.includes('Floaterr Test World'), `server name missing from rendered output (got: ${text.slice(0, 120)})`);
    assert.ok(text.includes('Valheim'), 'game name missing from rendered output');
  });

  test('it fetched the endpoints it needs', () => {
    assert.ok(calls.includes('/servers'), 'never called /api/servers');
    assert.ok(calls.includes('/host'), 'never called /api/host');
  });

  test('the host badge renders', () => {
    assert.ok(dom.byId.hostbadge.children.length > 0, 'host badge is empty');
  });

  test('no unstubbed endpoint was called', () => {
    const unknown = calls.filter((c) => !(c in ROUTES));
    assert.strictEqual(unknown.length, 0, `unexpected calls: ${unknown.join(', ')}`);
  });

  // The other top-level views are reachable through nav(), which is a top-level
  // declaration in the sandbox — so they can be rendered and inspected too.
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
  const settle0 = settle;

  test('the servers view surfaces adoptable containers', () => {
    const text = dom.byId.view.textContent;
    assert.ok(/look(s)? like a game server/.test(text),
      'the discovery nudge did not render — existing containers would stay invisible');
  });

  // Regression: the poller used to rebuild the whole view every few seconds
  // whether or not anything had changed, which read as constant flicker and
  // threw away scroll position mid-read.
  const beforeTick = dom.byId.view.children[0];
  await sandbox.tick();
  await settle0();
  test('a poll with unchanged data does not re-render the page', () => {
    assert.strictEqual(dom.byId.view.children[0], beforeTick,
      'the view was rebuilt even though nothing changed');
  });

  // `test` is synchronous, so the async work happens out here and only the
  // assertions go inside it.
  SERVERS[0].players = [{ name: 'Joe' }, { name: 'Someone New' }];
  await sandbox.tick();
  await settle0();
  test('a poll with changed data DOES re-render', () => {
    assert.notStrictEqual(dom.byId.view.children[0], beforeTick,
      'a real change should refresh the view');
    assert.ok(dom.byId.view.textContent.includes('Someone New'),
      'the new player should appear after a change-driven re-render');
  });

  sandbox.nav('library');
  await settle();
  test('the library view lists games with their confidence badges', () => {
    const text = dom.byId.view.textContent;
    assert.ok(text.includes('Valheim'), 'catalog game missing');
    assert.ok(text.includes('Windrose'), 'second catalog game missing');
    assert.ok(text.includes('verified'), 'confidence badge missing');
    assert.ok(text.includes('needs app-id'), 'the needs-app-id warning is not surfaced');
  });

  sandbox.nav('steam');
  await settle();
  test('the steam view renders a sign-in prompt when signed out', () => {
    const text = dom.byId.view.textContent;
    assert.ok(text.includes('Steam'), 'steam view did not render');
    assert.ok(/sign in/i.test(text), 'no sign-in affordance shown');
  });

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
