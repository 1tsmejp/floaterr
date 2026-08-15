'use strict';

/* Floaterr UI. Vanilla — no build step, no framework, no dependency to keep
   patched. State is a plain object; every view is a function that returns a
   DOM node. Polling is coarse (3s) and pauses when the tab is hidden. */

const state = { view: 'servers', serverId: null, tab: 'overview', host: null, poll: null };

// ---------------------------------------------------------------- helpers
async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text.slice(0, 300) }; }
  if (!res.ok) {
    const e = new Error(json.error || `HTTP ${res.status}`);
    e.details = json.details;
    e.unsupported = json.unsupported;
    throw e;
  }
  return json;
}

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
}

function toast(msg, kind = '') {
  const t = el('div', { class: `toast ${kind}` }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 9000 : 4500);
}

const err = (e) => toast(e.message + (e.details ? ` (${e.details.join('; ')})` : ''), 'bad');

function modal(build) {
  const dlg = document.getElementById('modal');
  const body = document.getElementById('modalbody');
  body.replaceChildren();
  body.append(build(() => dlg.close()));
  dlg.showModal();
  return dlg;
}

function confirmDialog(title, message, confirmLabel = 'Confirm') {
  return new Promise((resolve) => {
    const dlg = modal(() => el('div', {},
      el('h2', {}, title),
      el('p', { class: 'hint' }, message),
      el('div', { class: 'row', style: 'justify-content:flex-end' },
        el('button', { type: 'button', class: 'ghost', onclick: () => { dlg.close(); resolve(false); } }, 'Cancel'),
        el('button', { type: 'button', class: 'danger', onclick: () => { dlg.close(); resolve(true); } }, confirmLabel))));
  });
}

const fmtBytes = (b) => !b ? '—' : b > 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : (b / 1048576).toFixed(1) + ' MB';
const ago = (iso) => {
  if (!iso) return '—';
  const s = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

const CONFIDENCE = {
  verified: { cls: 'ok', label: 'verified', tip: 'Someone has actually booted this definition.' },
  probable: { cls: 'warn', label: 'probable', tip: 'App-id and paths come from documentation but have not been booted here.' },
  unverified: { cls: 'bad', label: 'unverified', tip: 'Confirm the app-id and paths before trusting this.' },
};

// ---------------------------------------------------------------- routing
function nav(view, opts = {}) {
  state.view = view;
  Object.assign(state, opts);
  // Moving between views invalidates the "has anything changed?" comparison
  // the poller uses, and any data it had staged for the previous view.
  state.sig = null;
  state.cache = null;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.nav === view);
  render();
}

document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => nav(b.dataset.nav)));

async function render() {
  const root = document.getElementById('view');
  // Only show a placeholder when there is nothing on screen yet. A poll-driven
  // re-render of an already-populated page must not blank it first.
  const firstPaint = root.children.length === 0;
  if (firstPaint) root.replaceChildren(el('div', { class: 'empty' }, 'Loading…'));
  const scrollY = typeof window !== 'undefined' ? window.scrollY : 0;
  try {
    const views = { servers: viewServers, library: viewLibrary, steam: viewSteam, server: viewServer };
    root.replaceChildren(await views[state.view]());
    // Rebuilding the subtree resets the scroll box; put the reader back.
    if (!firstPaint && typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, scrollY);
  } catch (e) {
    root.replaceChildren(el('div', { class: 'card' }, el('h2', {}, 'Something went wrong'), el('p', { class: 'muted' }, e.message)));
  }
}

// ---------------------------------------------------------------- host badge
async function refreshHost() {
  try {
    state.host = await api('/host');
    const h = state.host;
    const bits = [];
    if (!h.docker) bits.push(el('span', { class: 'bad' }, '⚠ Docker socket not reachable'));
    else bits.push(el('span', {}, `${h.info?.os || 'docker'} · ${h.info?.cpus || '?'} CPU · ${h.info?.memGb || '?'} GB`));
    if (!h.stacksDirPresent) bits.push(el('span', { class: 'bad' }, `⚠ stacks dir missing: ${h.stacksDir}`));
    for (const [kind, img] of Object.entries(h.images || {})) {
      if (!img.present) bits.push(el('span', { class: 'bad' }, `⚠ ${kind} runtime image not built (${img.tag})`));
    }
    if (!h.authenticated) bits.push(el('span', { class: 'bad' }, '⚠ no MANAGER_PASSWORD set'));
    bits.push(el('span', {}, h.steam ? `Steam: ${h.steam.username}` : 'Steam: not signed in'));
    document.getElementById('hostbadge').replaceChildren(...bits);
  } catch { /* the badge is decoration; never block the app on it */ }
}

/**
 * Polling hands the data it already fetched to the next render, so a refresh
 * costs one request rather than two, and a re-render never shows a "Loading…"
 * flash for data we are holding.
 */
function consumeCache(key) {
  const v = state.cache && state.cache[key];
  if (state.cache) delete state.cache[key];
  return v;
}

// ---------------------------------------------------------------- servers view
async function viewServers() {
  const servers = consumeCache('servers') || await api('/servers');
  // Record what is now on screen so the very first poll has something to
  // compare against and does not re-render identical data.
  state.sig = signature(servers);
  const wrap = el('div', {});
  wrap.append(el('div', { class: 'spread' },
    el('h1', {}, 'Servers'),
    el('div', { class: 'row' },
      el('button', { onclick: () => discoverDialog() }, '🔍 Find existing'),
      el('button', { class: 'primary', onclick: () => nav('library') }, '+ Deploy a server'))));

  if (!servers.length) {
    wrap.append(el('div', { class: 'empty' },
      el('p', {}, 'No servers yet.'),
      el('p', { class: 'small' }, 'Deploy one from the Library — or, if this host already runs game containers, use “Find existing” to adopt them.')));
  } else {
    const grid = el('div', { class: 'grid' });
    for (const s of servers) grid.append(serverCard(s));
    wrap.append(grid);
  }

  // Nudge when there is something adoptable sitting right there. Cached for a
  // few minutes: scanning every container on the host is far too expensive to
  // repeat on every poll tick.
  discoverCached().then((d) => {
    const n = (d.candidates || []).length;
    if (!n) return;
    wrap.append(el('div', { class: 'card', style: 'border-color:var(--accent)' },
      el('div', { class: 'spread' },
        el('div', {},
          el('h3', {}, `${n} container${n === 1 ? '' : 's'} on this host look${n === 1 ? 's' : ''} like a game server`),
          el('p', { class: 'hint', style: 'margin:0' }, 'Adopt them to see status, players and logs in Floaterr without redeploying.')),
        el('button', { class: 'primary', onclick: () => discoverDialog() }, 'Review'))));
  }).catch(() => { /* discovery is a bonus; never block the list on it */ });

  return wrap;
}

// ---------------------------------------------------------------- discovery
let discoverCache = { at: 0, value: null };
async function discoverCached(force = false) {
  if (!force && discoverCache.value && Date.now() - discoverCache.at < 180000) return discoverCache.value;
  const value = await api('/discover');
  discoverCache = { at: Date.now(), value };
  return value;
}

async function discoverDialog() {
  const dlg = modal(() => el('div', { id: 'discbox' }, el('h2', {}, 'Scanning this host…')));
  let data;
  try { data = await discoverCached(true); } // explicit open = fresh scan
  catch (e) { document.getElementById('discbox').replaceChildren(el('p', { style: 'color:var(--bad)' }, e.message)); return; }

  const box = document.getElementById('discbox');
  if (!box) return;
  box.replaceChildren();
  box.append(el('h2', {}, 'Existing containers on this host'));

  if (!data.candidates.length) {
    box.append(el('div', { class: 'empty' }, 'Nothing adoptable found — every game container here is already managed by Floaterr.'));
  }

  box.append(el('p', { class: 'hint' },
    'Adopting a container lets Floaterr show its status, players and logs, and start/stop it — without touching or redeploying it. It will NOT gain backups, mod installs or config editing, because those need the Floaterr agent that only deployed servers run.'));

  for (const c of data.candidates) {
    const best = c.matches[0];
    const sel = el('select', {}, ...(c.matches.length
      ? c.matches.map((m) => el('option', { value: m.gameId }, `${m.icon || ''} ${m.gameName} — ${m.confidence} confidence`))
      : []));
    // Always allow overriding the guess, and always offer the custom entries.
    for (const extra of ['custom-linux', 'custom-wine']) {
      if (!c.matches.some((m) => m.gameId === extra)) sel.append(el('option', { value: extra }, `🧩 ${extra}`));
    }
    const idInput = el('input', { value: c.container.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 31) });

    const card = el('div', { class: 'card' },
      el('div', { class: 'spread' },
        el('div', {},
          el('div', { style: 'font-weight:640' }, c.container.name),
          el('div', { class: 'small muted mono' }, c.container.image)),
        el('span', { class: `pill ${c.container.state === 'running' ? 'ok' : ''}` }, c.container.state)),
      el('div', { class: 'row', style: 'margin-top:8px' },
        ...c.container.ports.filter((p) => p.host).map((p) => el('span', { class: 'pill mono' }, `${p.host}→${p.container}/${p.proto}`))),
      best
        ? el('p', { class: 'small muted', style: 'margin:8px 0 4px' }, `Matched because: ${best.reasons.join(', ')}.`)
        : el('p', { class: 'small', style: 'color:var(--warn);margin:8px 0 4px' }, c.note || 'No catalog entry matched.'),
      el('div', { class: 'field' }, el('label', {}, 'Game'), sel),
      el('div', { class: 'field' }, el('label', {}, 'Floaterr id'), idInput),
      el('div', { class: 'row', style: 'justify-content:flex-end' },
        el('button', {
          type: 'button', class: 'primary', onclick: async (ev) => {
            ev.target.disabled = true;
            try {
              const entry = await api('/servers/adopt', {
                method: 'POST',
                body: { containerName: c.container.name, gameId: sel.value, id: idInput.value },
              });
              toast(`Adopted ${entry.name}`, 'ok');
              dlg.close();
              nav('server', { serverId: entry.id, tab: 'overview' });
            } catch (e) { err(e); ev.target.disabled = false; }
          },
        }, 'Adopt')));
    box.append(card);
  }

  if (data.ignored.length) {
    box.append(el('details', {},
      el('summary', { class: 'small muted' }, `${data.ignored.length} other container(s) ignored`),
      el('div', { class: 'small muted mono', style: 'margin-top:6px' },
        data.ignored.map((i) => `${i.name} (${i.image})`).join('\n'))));
  }

  box.append(el('div', { class: 'row', style: 'justify-content:flex-end;margin-top:10px' },
    el('button', { type: 'button', class: 'ghost', onclick: () => dlg.close() }, 'Close')));
}

function phaseInfo(s) {
  const p = s.phase;
  if (p === 'running') return { cls: 'running', label: s.paused ? 'paused (idle)' : 'running' };
  if (['installing', 'configuring', 'starting', 'booting'].includes(p)) return { cls: 'starting', label: p };
  if (p === 'failed' || p === 'unreachable') return { cls: 'failed', label: p };
  if (p === 'not-deployed') return { cls: '', label: 'not launched' };
  return { cls: '', label: p || 'stopped' };
}

function serverCard(s) {
  const ph = phaseInfo(s);
  const players = s.players || [];
  const max = s.info?.maxPlayers;
  return el('div', { class: 'card servercard' },
    el('div', { class: 'spread' },
      el('div', {},
        el('div', { class: 'title' }, s.name),
        el('div', { class: 'meta' }, `${s.gameName} · ${s.runtime}${s.adopted ? ' · adopted' : ''}`)),
      el('span', { class: 'pill' }, el('span', { class: `dot ${ph.cls}` }), ph.label)),
    s.adopted ? el('div', { class: 'row', style: 'margin-top:6px' },
      el('span', { class: 'pill warn', title: 'Existing container Floaterr did not deploy: no backups, mods or config editing' }, '🔗 adopted')) : null,
    s.detail ? el('div', { class: 'small muted', style: 'margin-top:6px' }, s.detail) : null,
    el('div', { class: 'row', style: 'margin-top:10px' },
      el('span', { class: 'pill' }, `👥 ${players.length}${max ? ` / ${max}` : ''}`),
      ...(s.ports || []).filter((p) => p.public).map((p) => el('span', { class: 'pill mono' }, `${p.host}/${p.proto}`)),
      s.update?.available ? el('span', { class: 'pill warn' }, '⬆ update available') : null),
    players.length ? el('div', { class: 'playerchips' },
      ...players.slice(0, 8).map((p) => el('span', { class: 'pill accent' }, p.name)),
      players.length > 8 ? el('span', { class: 'pill' }, `+${players.length - 8}`) : null) : null,
    el('div', { class: 'row', style: 'margin-top:12px' },
      el('button', { class: 'primary', onclick: () => nav('server', { serverId: s.id, tab: 'overview' }) }, 'Manage')));
}

// ---------------------------------------------------------------- library view
async function viewLibrary() {
  const { games } = await api('/catalog');
  const wrap = el('div', {});
  wrap.append(el('div', { class: 'spread' },
    el('h1', {}, 'Game library'),
    el('button', { onclick: () => repoDialog() }, '⬇ Deploy from a repo')));
  wrap.append(el('p', { class: 'hint' }, `${games.length} games. Every entry is a JSON file in catalog/ — adding a game needs no code and no image rebuild. Use the Custom entries for anything not listed, or deploy straight from a GitHub repo that already has a Dockerfile.`));

  const search = el('input', { placeholder: 'Filter games…', oninput: () => draw(search.value.toLowerCase()) });
  wrap.append(el('div', { class: 'field' }, search));
  const grid = el('div', { class: 'grid' });
  wrap.append(grid);

  function draw(q = '') {
    grid.replaceChildren();
    for (const g of games) {
      if (q && !(`${g.name} ${g.id} ${(g.tags || []).join(' ')}`.toLowerCase().includes(q))) continue;
      const c = CONFIDENCE[g.confidence] || CONFIDENCE.unverified;
      grid.append(el('div', { class: 'card gamecard', onclick: () => deployWizard(g.id) },
        el('div', { class: 'row' }, el('span', { class: 'icon' }, g.icon || '🎮'),
          el('div', {}, el('div', { class: 'name' }, g.name),
            el('div', { class: 'small muted' }, `${g.runtime === 'wine' ? 'Windows build under Wine' : 'native Linux'} · ${g.control}`))),
        el('div', { class: 'blurb' }, g.blurb || ''),
        el('div', { class: 'row' },
          el('span', { class: `pill ${c.cls}`, title: c.tip }, c.label),
          g.resources?.ramGb ? el('span', { class: 'pill' }, `${g.resources.ramGb} GB RAM`) : null,
          (g.modPlatforms || []).length ? el('span', { class: 'pill' }, `mods: ${g.modPlatforms.join(', ')}`) : null,
          g.needsAppId ? el('span', { class: 'pill warn' }, 'needs app-id') : null)));
    }
    if (!grid.children.length) grid.append(el('div', { class: 'empty' }, 'No games match that filter.'));
  }
  draw();
  return wrap;
}

// ---------------------------------------------------------------- deploy wizard
async function deployWizard(gameId) {
  const def = await api('/catalog/' + gameId).catch((e) => { err(e); return null; });
  if (!def) return;

  const values = { ...def.defaults };
  const fields = {};
  let showAdvanced = false;

  modal((close) => {
    const form = el('div', {});
    form.append(el('h2', {}, `${def.icon || '🎮'} Deploy ${def.name}`));

    const c = CONFIDENCE[def.confidence] || CONFIDENCE.unverified;
    form.append(el('div', { class: 'row', style: 'margin-bottom:10px' },
      el('span', { class: `pill ${c.cls}` }, `definition: ${c.label}`),
      el('span', { class: 'pill' }, def.runtime.kind === 'wine' ? 'Windows build under Wine' : 'native Linux'),
      def.resources?.ramGb ? el('span', { class: 'pill' }, `~${def.resources.ramGb} GB RAM`) : null));

    if (def.notes) form.append(el('div', { class: 'card small', style: 'background:var(--panel2)' }, def.notes));
    if (!def.imageAvailable) {
      form.append(el('div', { class: 'card small', style: 'border-color:var(--warn)' },
        `The ${def.runtime.kind} runtime image (${def.image}) is not built on this host yet. Build it first:`,
        el('pre', { class: 'log', style: 'margin-top:8px' }, `docker build -f runtime/Dockerfile.${def.runtime.kind} -t ${def.image} .`)));
    }
    for (const w of def.lint.warnings || []) {
      form.append(el('div', { class: 'small', style: 'color:var(--warn);margin:6px 0' }, '⚠ ' + w));
    }

    // Server id — the one field that is not a game setting.
    const idField = el('input', { value: suggestId(def.id), placeholder: 'my-server' });
    fields.__id = idField;
    form.append(el('div', { class: 'field' },
      el('label', {}, 'Server id'), idField,
      el('div', { class: 'help' }, 'Lowercase, used for the container name, stack folder and data volume. Cannot be changed later.')));

    const groupWrap = el('div', {});
    form.append(groupWrap);

    const advToggle = el('button', { type: 'button', class: 'ghost tiny', onclick: () => { showAdvanced = !showAdvanced; drawGroups(); } });
    form.append(el('div', { class: 'row', style: 'margin:8px 0' }, advToggle));

    function drawGroups() {
      advToggle.textContent = showAdvanced ? 'Hide advanced settings' : 'Show advanced settings';
      groupWrap.replaceChildren();
      for (const group of def.groups) {
        const visible = group.settings.filter((s) => showAdvanced || !s.advanced);
        if (!visible.length) continue;
        groupWrap.append(el('h3', { style: 'margin-top:16px' }, group.name));
        for (const s of visible) groupWrap.append(settingField(s, values, fields));
      }
    }
    drawGroups();

    const status = el('div', { class: 'small', style: 'margin:10px 0' });
    const go = el('button', {
      type: 'button', class: 'primary', onclick: async () => {
        go.disabled = true;
        status.textContent = 'Creating stack…';
        try {
          const settings = collect(def, fields, values);
          const server = await api('/servers', { method: 'POST', body: { id: idField.value.trim(), gameId: def.id, name: settings.SERVER_NAME || def.name, settings } });
          status.textContent = 'Starting…';
          await api(`/servers/${server.id}/start`, { method: 'POST' });
          close();
          toast(`${server.name} deployed — first boot downloads the game, which can take a while.`, 'ok');
          nav('server', { serverId: server.id, tab: 'overview' });
        } catch (e) {
          status.textContent = '';
          err(e);
          go.disabled = false;
        }
      },
    }, 'Deploy & start');

    form.append(status, el('div', { class: 'row', style: 'justify-content:flex-end;margin-top:10px' },
      el('button', { type: 'button', class: 'ghost', onclick: close }, 'Cancel'), go));
    return form;
  });
}

function suggestId(gameId) {
  return gameId.replace(/[^a-z0-9-]/g, '').slice(0, 20) + '-1';
}

function settingField(s, values, fields) {
  const id = 'f_' + s.key;
  let input;
  if (s.type === 'bool') {
    input = el('select', {}, el('option', { value: 'true' }, 'Yes'), el('option', { value: 'false' }, 'No'));
    input.value = String(values[s.key] ?? s.default ?? false);
  } else if (s.type === 'enum') {
    input = el('select', {}, ...s.enum.map((v) => el('option', { value: v }, v === '' ? '(default)' : v)));
    input.value = String(values[s.key] ?? s.default ?? s.enum[0]);
  } else if (s.type === 'text') {
    input = el('textarea', {});
    input.value = String(values[s.key] ?? s.default ?? '');
  } else {
    input = el('input', {
      type: s.secret ? 'password' : (s.type === 'int' || s.type === 'float' || s.type === 'port') ? 'number' : 'text',
      step: s.type === 'float' ? '0.1' : '1',
      min: s.min, max: s.max, id,
    });
    input.value = String(values[s.key] ?? s.default ?? '');
  }
  fields[s.key] = input;
  return el('div', { class: 'field' },
    el('label', { for: id }, s.label + (s.required ? ' *' : '')),
    input,
    s.help ? el('div', { class: 'help' }, s.help) : null);
}

function collect(def, fields, defaults) {
  const out = {};
  for (const s of def.settings || def.groups.flatMap((g) => g.settings)) {
    const f = fields[s.key];
    if (!f) { if (defaults[s.key] !== undefined) out[s.key] = defaults[s.key]; continue; }
    const v = f.value;
    if (v === '' && !s.required) { if (s.default !== undefined) out[s.key] = s.default; continue; }
    out[s.key] = v;
  }
  return out;
}

// ---------------------------------------------------------------- repo deploy
async function repoDialog() {
  const catalog = await api('/catalog').catch(() => ({ games: [] }));

  modal((close) => {
    const box = el('div', {});
    box.append(el('h2', {}, '⬇ Deploy from a repository'));
    box.append(el('p', { class: 'hint' },
      'For a game someone has already packaged — including your own. Floaterr clones the repo, builds its image and manages the stack, but never modifies the clone: its own settings go in a separate override file, so `git pull` stays clean.'));
    box.append(el('div', { class: 'card small', style: 'border-color:var(--warn)' },
      '⚠ Building a repository runs its Dockerfile on this host. Only deploy repositories you trust — this is the same trust you give any `docker build`.'));

    const url = el('input', { placeholder: 'https://github.com/user/repo' });
    const ref = el('input', { placeholder: 'branch or tag (optional)' });
    const out = el('div', {});

    const inspect = el('button', {
      type: 'button', class: 'primary', onclick: async () => {
        inspect.disabled = true;
        out.replaceChildren(el('p', { class: 'muted' }, 'Cloning and inspecting…'));
        try {
          const info = await api('/repo/preview', { method: 'POST', body: { repoUrl: url.value, ref: ref.value || undefined } });
          out.replaceChildren(repoForm(info, catalog.games, close));
        } catch (e) {
          out.replaceChildren(el('p', { style: 'color:var(--bad)' }, e.message));
        }
        inspect.disabled = false;
      },
    }, 'Inspect');

    box.append(
      el('div', { class: 'field' }, el('label', {}, 'Repository URL'), url),
      el('div', { class: 'field' }, el('label', {}, 'Branch / tag'), ref),
      el('div', { class: 'row' }, inspect, el('button', { type: 'button', class: 'ghost', onclick: close }, 'Cancel')),
      out);
    return box;
  });
}

function repoForm(info, games, close) {
  const box = el('div', {});
  box.append(el('h3', { style: 'margin-top:16px' }, `Found at ${info.commit}`));

  if (!info.deployable) {
    box.append(el('p', { style: 'color:var(--bad)' }, 'No compose file and no Dockerfile — nothing to deploy here.'));
    return box;
  }

  box.append(el('div', { class: 'row' },
    info.composeName ? el('span', { class: 'pill ok' }, info.composeName) : el('span', { class: 'pill warn' }, 'no compose file'),
    ...info.dockerfiles.map((d) => el('span', { class: 'pill' }, d))));

  const svc = el('select', {}, ...info.services.map((s) =>
    el('option', { value: s.name }, `${s.name}${s.ports.length ? ` (${s.ports.join(', ')})` : ''}`)));
  const idInput = el('input', { value: (info.repoUrl.split('/').pop() || 'server').replace(/\.git$/, '').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 24) });
  const nameInput = el('input', { value: (info.repoUrl.split('/').pop() || '').replace(/\.git$/, '') });

  const gameSel = el('select', {}, el('option', { value: '' }, '— none (lifecycle and logs only) —'),
    ...games.filter((g) => !g.broken).map((g) => el('option', { value: g.id }, `${g.icon || ''} ${g.name}`)));
  if (info.guessedGame) gameSel.value = info.guessedGame;

  // Ports: prefilled from the chosen service so the common case is one click.
  const portsInput = el('input', { placeholder: '8211:8211/udp, 8212:8212/tcp' });
  const syncPorts = () => {
    const s = info.services.find((x) => x.name === svc.value);
    portsInput.value = s ? s.ports.join(', ') : '';
  };
  svc.addEventListener('change', syncPorts);
  syncPorts();

  // Any ${VAR} the compose references is worth offering up front.
  const vars = [...new Set(info.services.flatMap((s) => s.variables || []))];
  const envRows = [];
  const envList = el('div', {});
  const addEnv = (k = '', v = '') => {
    const kk = el('input', { value: k, placeholder: 'ENV_NAME', style: 'flex:1' });
    const vv = el('input', { value: v, placeholder: 'value', style: 'flex:2' });
    const row = el('div', { class: 'row', style: 'margin-bottom:6px' }, kk, vv,
      el('button', { type: 'button', class: 'tiny danger', onclick: () => { row.remove(); envRows.splice(envRows.indexOf(pair), 1); } }, '✕'));
    const pair = { kk, vv };
    envRows.push(pair);
    envList.append(row);
  };
  vars.forEach((v) => addEnv(v, ''));

  const status = el('div', { class: 'small', style: 'margin:10px 0' });

  const go = el('button', {
    type: 'button', class: 'primary', onclick: async () => {
      go.disabled = true;
      const env = {};
      for (const { kk, vv } of envRows) if (kk.value.trim()) env[kk.value.trim()] = vv.value;
      const ports = portsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
      try {
        status.textContent = 'Cloning and registering…';
        const entry = await api('/servers/from-repo', {
          method: 'POST',
          body: { repoUrl: info.repoUrl, ref: info.ref === 'default branch' ? undefined : info.ref, id: idInput.value, name: nameInput.value, service: svc.value, gameId: gameSel.value || null, env, ports },
        });
        status.textContent = 'Building the image — this can take several minutes…';
        await api(`/servers/${entry.id}/build`, { method: 'POST' });
        status.textContent = 'Starting…';
        await api(`/servers/${entry.id}/start`, { method: 'POST' });
        close();
        toast(`${entry.name} deployed from ${entry.repoUrl}`, 'ok');
        nav('server', { serverId: entry.id, tab: 'overview' });
      } catch (e) {
        status.textContent = '';
        err(e);
        go.disabled = false;
      }
    },
  }, 'Clone, build & start');

  box.append(
    el('div', { class: 'field' }, el('label', {}, 'Service to manage'), svc),
    el('div', { class: 'field' }, el('label', {}, 'Server id'), idInput),
    el('div', { class: 'field' }, el('label', {}, 'Display name'), nameInput),
    el('div', { class: 'field' }, el('label', {}, 'Link a catalog game'), gameSel,
      el('div', { class: 'help' }, 'Optional, but it is what gives this server a live player list, announcements and clean saves — Floaterr will speak the game\'s own protocol to it.')),
    el('div', { class: 'field' }, el('label', {}, 'Published ports'), portsInput,
      el('div', { class: 'help' }, 'Comma separated. Replaces the repository\'s port list rather than adding to it.')),
    el('div', { class: 'field' }, el('label', {}, 'Environment'),
      envList, el('button', { type: 'button', class: 'tiny', onclick: () => addEnv() }, '+ Add variable')),
    status,
    el('div', { class: 'row', style: 'justify-content:flex-end' }, go));
  return box;
}

// ---------------------------------------------------------------- server view
async function viewServer() {
  const s = consumeCache('serverDetail') || await api('/servers/' + state.serverId);
  state.sig = signature(s);
  const wrap = el('div', {});

  const ph = phaseInfo({ phase: s.status?.phase || (s.container.status === 'missing' ? 'not-deployed' : s.container.status), paused: s.status?.process?.paused });
  wrap.append(el('div', { class: 'spread' },
    el('div', {},
      el('h1', { style: 'margin-bottom:2px' }, `${s.def.icon || '🎮'} ${s.name}`),
      el('div', { class: 'meta small muted' }, `${s.gameName} · ${s.id} · ${s.runtime}`)),
    el('span', { class: 'pill' }, el('span', { class: `dot ${ph.cls}` }), ph.label)));

  const tabs = el('div', { class: 'subtabs' });
  const TABS = ['overview', 'settings', 'mods', 'console', 'backups', 'logs', 'danger'];
  for (const t of TABS) {
    if (t === 'mods' && !(s.def.mods?.platforms || []).length) continue;
    // Adopted containers have no agent, so these tabs would only ever show an
    // error. Hiding them is kinder than letting someone find out by clicking.
    if (s.adopted && (t === 'mods' || t === 'backups')) continue;
    tabs.append(el('button', {
      class: state.tab === t ? 'active' : '',
      onclick: () => { state.tab = t; state.sig = null; state.cache = null; render(); },
    }, t[0].toUpperCase() + t.slice(1)));
  }
  wrap.append(tabs);

  const panes = {
    overview: paneOverview, settings: paneSettings, mods: paneMods,
    console: paneConsole, backups: paneBackups, logs: paneLogs, danger: paneDanger,
  };
  wrap.append(await panes[state.tab](s));
  return wrap;
}

// ---- overview ----------------------------------------------------------
async function paneOverview(s) {
  const box = el('div', {});
  const st = s.status;

  if (st?.phase === 'failed') {
    box.append(el('div', { class: 'card', style: 'border-color:var(--bad)' },
      el('h3', {}, 'This server failed to start'),
      el('p', { class: 'small' }, st.error || st.detail || 'no detail reported'),
      el('p', { class: 'small muted' }, 'The Logs tab usually has the reason — a wrong app-id, a bad executable path or a missing required setting.')));
  }

  const actions = el('div', { class: 'row' });
  const running = s.container.status === 'running';
  actions.append(
    running
      ? el('button', { onclick: () => act(`/servers/${s.id}/stop`, 'Stopping…') }, '⏹ Stop')
      : el('button', { class: 'primary', onclick: () => act(`/servers/${s.id}/start`, 'Starting…') }, '▶ Start'),
    el('button', { onclick: () => restartDialog(s) }, '↻ Restart'),
    st?.process?.paused
      ? el('button', { onclick: () => act(`/servers/${s.id}/resume`, 'Resuming…') }, '⏵ Resume')
      : null,
    (st?.capabilities || []).includes('announce')
      ? el('button', { onclick: () => announceDialog(s) }, '📣 Announce')
      : null);
  box.append(el('div', { class: 'card' }, actions));

  const info = st?.info || {};
  box.append(el('div', { class: 'card' },
    el('h3', {}, 'Status'),
    el('table', {}, el('tbody', {},
      trow('Phase', `${st?.phase || s.container.status}${st?.detail ? ` — ${st.detail}` : ''}`),
      trow('Uptime', s.container.startedAt ? ago(s.container.startedAt).replace(' ago', '') : '—'),
      trow('Players', st ? `${(st.players || []).length}${info.maxPlayers ? ` / ${info.maxPlayers}` : ''}` : '—'),
      trow('Build', st?.buildId || '—'),
      trow('Resources', s.stats ? `${s.stats.cpu} CPU · ${s.stats.mem}` : '—'),
      trow('Last backup', ago(st?.lastBackupAt)),
      trow('Control', `${s.def.control.type}${(st?.capabilities || []).length ? ` (${st.capabilities.join(', ')})` : ''}`)))));

  const ports = el('div', { class: 'card' }, el('h3', {}, 'Ports'),
    el('div', { class: 'scroller' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Role'), el('th', {}, 'Host'), el('th', {}, 'Container'), el('th', {}, 'Exposure'))),
      el('tbody', {}, ...(s.ports || []).map((p) => el('tr', {},
        el('td', {}, p.label || p.name),
        el('td', { class: 'mono' }, `${p.host}/${p.proto}`),
        el('td', { class: 'mono' }, String(p.container)),
        el('td', {}, p.public ? el('span', { class: 'pill' }, 'forward this') : el('span', { class: 'pill warn' }, 'localhost only'))))))));
  box.append(ports);

  const players = st?.players || [];
  if (players.length) {
    box.append(el('div', { class: 'card' }, el('h3', {}, 'Online now'),
      el('div', { class: 'scroller' }, el('table', {}, el('tbody', {},
        ...players.map((p) => el('tr', {},
          el('td', {}, p.name),
          el('td', { class: 'mono muted' }, p.playerId || ''),
          el('td', { style: 'text-align:right' },
            (st.capabilities || []).includes('kick')
              ? el('button', { class: 'tiny', onclick: () => moderate(s, 'kick', p) }, 'Kick') : null,
            (st.capabilities || []).includes('ban')
              ? el('button', { class: 'tiny danger', onclick: () => moderate(s, 'ban', p) }, 'Ban') : null))))))));
  }

  if ((s.adopted || s.source === 'repo') && s.capabilities) {
    box.append(el('div', { class: 'card', style: 'border-color:var(--warn)' },
      el('h3', {}, s.source === 'repo' ? '📦 Built from a repository' : '🔗 Adopted container'),
      el('ul', { class: 'small muted', style: 'margin:6px 0 0;padding-left:18px' },
        ...(s.capabilities.notes || []).map((n) => el('li', { style: 'margin-bottom:4px' }, n))),
      el('div', { class: 'row', style: 'margin-top:10px' },
        el('span', { class: `pill ${s.capabilities.controlReachable ? 'ok' : 'bad'}` },
          s.capabilities.controlReachable ? 'live status & players' : 'control port unreachable'),
        el('span', { class: `pill ${s.capabilities.settings ? 'ok' : 'bad'}` },
          s.capabilities.settings ? 'settings editable' : 'settings read-only'),
        el('span', { class: 'pill bad' }, 'no backups / mods'))));
  }

  if (s.def.notes) box.append(el('div', { class: 'card small muted' }, el('h3', {}, 'Notes for this game'), s.def.notes));
  return box;
}

const trow = (k, v) => el('tr', {}, el('th', { style: 'width:38%' }, k), el('td', {}, v));

async function act(path, msg) {
  toast(msg);
  try { await api(path, { method: 'POST' }); render(); }
  catch (e) { err(e); }
}

async function moderate(s, action, player) {
  if (!player.playerId && action !== 'kick') return toast('This game did not report a player id, so ban needs the console tab.', 'bad');
  try {
    await api(`/servers/${s.id}/players/${action}`, { method: 'POST', body: { id: player.playerId || player.name, message: '' } });
    toast(`${action} sent for ${player.name}`, 'ok');
  } catch (e) { err(e); }
}

function announceDialog(s) {
  modal((close) => {
    const input = el('textarea', { placeholder: 'Message to show in game…' });
    return el('div', {}, el('h2', {}, 'Announce'), input,
      el('div', { class: 'row', style: 'justify-content:flex-end;margin-top:10px' },
        el('button', { type: 'button', class: 'ghost', onclick: close }, 'Cancel'),
        el('button', {
          type: 'button', class: 'primary', onclick: async () => {
            try { await api(`/servers/${s.id}/announce`, { method: 'POST', body: { message: input.value } }); close(); toast('Announced', 'ok'); }
            catch (e) { err(e); }
          },
        }, 'Send')));
  });
}

function restartDialog(s) {
  modal((close) => {
    const secs = el('input', { type: 'number', value: '60', min: '0', max: '900' });
    const msg = el('input', { value: 'Server restart in {time}.' });
    return el('div', {},
      el('h2', {}, 'Restart'),
      el('p', { class: 'hint' }, 'The countdown is announced in game if this server supports it; if not, the restart still happens and the job log says the warning was skipped.'),
      el('div', { class: 'field' }, el('label', {}, 'Countdown (seconds)'), secs),
      el('div', { class: 'field' }, el('label', {}, 'Message'), msg),
      el('div', { class: 'row', style: 'justify-content:flex-end' },
        el('button', { type: 'button', class: 'ghost', onclick: close }, 'Cancel'),
        el('button', {
          type: 'button', class: 'primary', onclick: async () => {
            try {
              const job = await api(`/servers/${s.id}/restart`, { method: 'POST', body: { countdownSeconds: Number(secs.value), message: msg.value } });
              close();
              watchJob(s.id, job.id);
            } catch (e) { err(e); }
          },
        }, 'Restart')));
  });
}

// ---- settings ----------------------------------------------------------
async function paneSettings(s) {
  const [conf, def] = await Promise.all([api(`/servers/${s.id}/settings`), api('/catalog/' + s.gameId)]);
  const box = el('div', {});
  const fields = {};
  let showAdvanced = false;
  const dirty = new Set();

  box.append(el('p', { class: 'hint' }, 'Changing a setting rewrites the stack’s docker-compose.yml and recreates the container. Players are warned first when the game supports it.'));

  if (conf.editable === false) {
    box.append(el('div', { class: 'card', style: 'border-color:var(--warn)' },
      el('h3', {}, 'Read-only'),
      el('p', { class: 'small muted', style: 'margin:0' },
        conf.readOnlyReason || 'This server’s settings cannot be edited from Floaterr.'),
      el('p', { class: 'small muted', style: 'margin:6px 0 0' },
        'The values below are read live from the running container, so they are accurate — they just cannot be changed here.')));
  }

  const groupWrap = el('div', {});
  const advToggle = el('button', { class: 'ghost tiny', onclick: () => { showAdvanced = !showAdvanced; draw(); } });
  box.append(advToggle, groupWrap);

  function draw() {
    advToggle.textContent = showAdvanced ? 'Hide advanced settings' : 'Show advanced settings';
    groupWrap.replaceChildren();
    for (const group of conf.groups) {
      const visible = group.settings.filter((x) => showAdvanced || !x.advanced);
      if (!visible.length) continue;
      const card = el('div', { class: 'card' }, el('h3', {}, group.name));
      for (const spec of visible) {
        const current = conf.values[spec.key];
        const f = settingField(spec, { [spec.key]: current === undefined ? spec.default : current }, fields);
        f.addEventListener('input', () => dirty.add(spec.key));
        f.addEventListener('change', () => dirty.add(spec.key));
        card.append(f);
      }
      groupWrap.append(card);
    }

    // Raw environment escape hatch.
    const custom = Object.entries(conf.custom || {});
    const rawCard = el('div', { class: 'card' },
      el('h3', {}, 'Custom environment variables'),
      el('p', { class: 'hint' }, `Anything the ${s.gameName} definition does not model. Added here, these are passed straight into the container — useful for a setting a game added faster than this catalog did.`));
    const rawList = el('div', {});
    const rawRows = [];
    const addRow = (k = '', v = '') => {
      const key = el('input', { placeholder: 'ENV_NAME', value: k, style: 'flex:1' });
      const val = el('input', { placeholder: 'value', value: v, style: 'flex:2' });
      const row = el('div', { class: 'row', style: 'margin-bottom:8px' }, key, val,
        el('button', { class: 'tiny danger', onclick: () => { row.remove(); rawRows.splice(rawRows.indexOf(pair), 1); } }, '✕'));
      const pair = { key, val };
      rawRows.push(pair);
      rawList.append(row);
    };
    custom.forEach(([k, v]) => addRow(k, v));
    rawCard.append(rawList, el('button', { class: 'tiny', onclick: () => addRow() }, '+ Add variable'));
    groupWrap.append(rawCard);
    rawCard.__rows = rawRows;
    groupWrap.__raw = rawRows;
  }
  draw();

  if (conf.launchPlan) {
    box.append(el('div', { class: 'card' },
      el('h3', {}, 'Resulting launch command'),
      el('p', { class: 'hint' }, 'What the agent actually execs — this is generated from the settings above, so it is the real thing, not an approximation.'),
      el('pre', { class: 'log' }, `${conf.launchPlan.wine ? 'wine ' : ''}${conf.launchPlan.exe} ${(conf.launchPlan.argv || []).join(' ')}`),
      (conf.launchPlan.files || []).length
        ? el('div', { class: 'small muted', style: 'margin-top:8px' },
          'Config files written: ' + conf.launchPlan.files.map((f) => `${f.path} (${f.keys.length} keys)`).join(', '))
        : null));
  }

  const countdown = el('input', { type: 'number', value: '60', min: '0', max: '900', style: 'max-width:110px' });
  box.append(el('div', { class: 'card' },
    el('div', { class: 'row' },
      el('label', { style: 'margin:0' }, 'Warn players for (s)'), countdown,
      el('button', {
        class: 'primary',
        disabled: conf.editable === false ? 'disabled' : false,
        onclick: async () => {
          const updates = {};
          for (const [key, input] of Object.entries(fields)) {
            if (key.startsWith('__')) continue;
            const before = conf.values[key];
            const after = input.value;
            if (String(before ?? '') !== String(after)) updates[key] = after;
          }
          for (const { key, val } of (groupWrap.__raw || [])) {
            if (!key.value.trim()) continue;
            if (String(conf.custom?.[key.value.trim()] ?? '') !== val.value) updates[key.value.trim()] = val.value;
          }
          // Removals: a custom var that was present and is now gone.
          for (const k of Object.keys(conf.custom || {})) {
            if (!(groupWrap.__raw || []).some((r) => r.key.value.trim() === k)) updates[k] = null;
          }
          if (!Object.keys(updates).length) return toast('Nothing changed.');
          try {
            const job = await api(`/servers/${s.id}/deploy`, {
              method: 'POST',
              body: { updates, countdownSeconds: Number(countdown.value), restart: true },
            });
            watchJob(s.id, job.id);
          } catch (e) { err(e); }
        },
      }, 'Apply & restart'))));
  return box;
}

// ---- deploy job watcher -------------------------------------------------
function watchJob(serverId, jobId) {
  const dlg = modal(() => el('div', { id: 'jobbox' }, el('h2', {}, 'Deploying…')));
  let stop = false;
  dlg.addEventListener('close', () => { stop = true; render(); });

  (async function poll() {
    while (!stop) {
      let job;
      try { job = await api('/jobs/' + jobId); } catch { break; }
      const box = document.getElementById('jobbox');
      if (!box) break;
      const icon = { ok: '✓', warn: '!', skipped: '–', failed: '✕', running: '⋯' };
      box.replaceChildren(
        el('h2', {}, job.status === 'running' ? 'Deploying…' : job.status === 'succeeded' ? 'Deploy complete' : 'Deploy failed'),
        el('ul', { class: 'steps' }, ...job.steps.map((st) => el('li', {},
          el('span', { class: 's' }, icon[st.status] || '·'),
          el('div', {}, el('div', {}, st.name), st.detail ? el('div', { class: 'd' }, st.detail) : null)))),
        job.error ? el('p', { style: 'color:var(--bad)' }, job.error) : null,
        job.status !== 'running'
          ? el('div', { class: 'row', style: 'justify-content:flex-end' },
            el('button', { type: 'button', class: 'primary', onclick: () => dlg.close() }, 'Close'))
          : null);
      if (job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 1500));
    }
  })();
}

// ---- mods --------------------------------------------------------------
async function paneMods(s) {
  const box = el('div', {});
  let data;
  try { data = await api(`/servers/${s.id}/mods`); }
  catch (e) { return el('div', { class: 'card' }, el('p', {}, `Mods need a running server: ${e.message}`)); }

  if (data.loader) box.append(el('div', { class: 'card small' }, el('h3', {}, 'Mod loader'), data.loader, data.notes ? el('p', { class: 'muted', style: 'margin-top:6px' }, data.notes) : null));

  const installed = el('div', { class: 'card' }, el('h3', {}, `Installed (${data.installed.length})`));
  if (!data.installed.length) installed.append(el('p', { class: 'hint' }, 'None yet.'));
  for (const m of data.installed) {
    installed.append(el('div', { class: 'spread', style: 'padding:8px 0;border-top:1px solid var(--line)' },
      el('div', {}, el('div', {}, m.name), el('div', { class: 'small muted' }, `${m.source} · ${m.id}${m.present ? '' : ' · FILES MISSING'}`)),
      el('button', {
        class: 'tiny danger', onclick: async () => {
          if (!await confirmDialog('Remove mod', `Delete ${m.name}? The server must restart for this to take effect.`, 'Remove')) return;
          try { await api(`/servers/${s.id}/mods/${encodeURIComponent(m.id)}`, { method: 'DELETE' }); toast('Removed — restart to apply', 'ok'); render(); }
          catch (e) { err(e); }
        },
      }, 'Remove')));
  }
  box.append(installed);

  const platforms = data.platforms || [];
  if (platforms.includes('workshop') && !data.steam) {
    box.append(el('div', { class: 'card', style: 'border-color:var(--warn)' },
      'Steam Workshop downloads need a signed-in Steam account that owns the game. ',
      el('button', { class: 'tiny', onclick: () => nav('steam') }, 'Sign in')));
  }

  if (platforms.some((p) => p === 'workshop' || p === 'thunderstore')) {
    const results = el('div', { class: 'grid', style: 'margin-top:10px' });
    const q = el('input', { placeholder: 'Search mods…' });
    const searchBtn = el('button', {
      class: 'primary', onclick: async () => {
        results.replaceChildren(el('div', { class: 'empty' }, 'Searching…'));
        try {
          const r = await api(`/servers/${s.id}/mods/search?q=${encodeURIComponent(q.value)}`);
          results.replaceChildren();
          if (!r.items.length) results.append(el('div', { class: 'empty' }, r.note || 'No results.'));
          for (const item of r.items) results.append(modCard(s, item));
        } catch (e) { results.replaceChildren(el('div', { class: 'empty' }, e.message)); }
      },
    }, 'Search');
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchBtn.click(); });
    box.append(el('div', { class: 'card' }, el('h3', {}, 'Browse'), el('div', { class: 'row' }, q, searchBtn), results));
  }

  if (platforms.includes('upload') || platforms.includes('oxide')) {
    const file = el('input', { type: 'file' });
    box.append(el('div', { class: 'card' },
      el('h3', {}, 'Upload a mod'),
      el('p', { class: 'hint' }, 'A .zip, .pak, .dll or plugin file. It is unpacked into this game’s mod folder.'),
      el('div', { class: 'row' }, file,
        el('button', {
          onclick: async () => {
            const f = file.files[0];
            if (!f) return toast('Pick a file first.', 'bad');
            if (f.size > 48 * 1024 * 1024) return toast('That file is over 48 MB — copy it into the server’s data volume from the host instead.', 'bad');
            toast('Uploading…');
            const b64 = btoa(String.fromCharCode(...new Uint8Array(await f.arrayBuffer())));
            try {
              await api(`/servers/${s.id}/mods/install`, { method: 'POST', body: { source: 'upload', id: f.name.replace(/\.[^.]+$/, ''), name: f.name, filename: f.name, contentBase64: b64 } });
              toast('Installed — restart to apply', 'ok');
              render();
            } catch (e) { err(e); }
          },
        }, 'Install'))));
  }
  return box;
}

function modCard(s, item) {
  return el('div', { class: 'card' },
    el('div', { class: 'row' },
      item.preview ? el('img', { src: item.preview, style: 'width:52px;height:52px;object-fit:cover;border-radius:8px' }) : null,
      el('div', {}, el('div', { style: 'font-weight:600' }, item.name),
        el('div', { class: 'small muted' }, `${fmtBytes(item.sizeBytes)}${item.version ? ` · v${item.version}` : ''}`))),
    el('p', { class: 'small muted' }, (item.description || '').slice(0, 160)),
    el('div', { class: 'row' },
      el('button', {
        class: 'tiny primary', onclick: async () => {
          toast(`Installing ${item.name}…`);
          try {
            await api(`/servers/${s.id}/mods/install`, { method: 'POST', body: item });
            toast('Installed — restart to apply', 'ok');
            render();
          } catch (e) { err(e); }
        },
      }, 'Install'),
      item.url ? el('a', { class: 'pill', href: item.url, target: '_blank', rel: 'noopener' }, 'View') : null));
}

// ---- console -----------------------------------------------------------
async function paneConsole(s) {
  const caps = s.status?.capabilities || [];
  if (!caps.includes('command')) {
    return el('div', { class: 'card' },
      el('h3', {}, 'No console'),
      el('p', { class: 'small muted' }, `${s.gameName} is controlled over ${s.def.control.type}, which does not expose a free-form command channel. Use the Settings tab to change how the server runs, or the Logs tab to see what it is doing.`));
  }
  const out = el('pre', { class: 'log' }, 'Ready.');
  const input = el('input', { placeholder: 'Command…', class: 'mono' });
  const send = async () => {
    const cmd = input.value.trim();
    if (!cmd) return;
    out.textContent += `\n> ${cmd}`;
    input.value = '';
    try {
      const r = await api(`/servers/${s.id}/command`, { method: 'POST', body: { command: cmd } });
      out.textContent += '\n' + (r.output || '(no output)');
    } catch (e) { out.textContent += '\n! ' + e.message; }
    out.scrollTop = out.scrollHeight;
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  return el('div', { class: 'card' },
    el('h3', {}, `${s.def.control.type} console`),
    out,
    el('div', { class: 'row', style: 'margin-top:10px' }, input, el('button', { class: 'primary', onclick: send }, 'Send')));
}

// ---- backups -----------------------------------------------------------
async function paneBackups(s) {
  const box = el('div', {});
  let data;
  try { data = await api(`/servers/${s.id}/backups`); }
  catch (e) { return el('div', { class: 'card' }, `Backups need a running server: ${e.message}`); }

  box.append(el('div', { class: 'card' },
    el('div', { class: 'spread' },
      el('div', {}, el('h3', {}, 'Backups'),
        el('p', { class: 'hint', style: 'margin:0' }, 'The world is saved first when the game supports it, so an archive is never taken mid-write.')),
      el('button', {
        class: 'primary', onclick: async () => {
          toast('Backing up…');
          try { await api(`/servers/${s.id}/backups`, { method: 'POST', body: { label: 'manual' } }); toast('Backup created', 'ok'); render(); }
          catch (e) { err(e); }
        },
      }, 'Back up now'))));

  const table = el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Name'), el('th', {}, 'Size'), el('th', {}, 'Age'), el('th', {}, ''))));
  const tbody = el('tbody', {});
  for (const b of data.backups) {
    tbody.append(el('tr', {},
      el('td', { class: 'mono small' }, b.name),
      el('td', {}, fmtBytes(b.size)),
      el('td', {}, ago(b.created)),
      el('td', { style: 'text-align:right;white-space:nowrap' },
        el('a', { class: 'pill', href: `/api/servers/${s.id}/backups/${encodeURIComponent(b.name)}/download` }, '↓'),
        el('button', {
          class: 'tiny danger', onclick: async () => {
            if (!await confirmDialog('Delete backup', b.name, 'Delete')) return;
            try { await api(`/servers/${s.id}/backups/${encodeURIComponent(b.name)}`, { method: 'DELETE' }); render(); }
            catch (e) { err(e); }
          },
        }, '✕'))));
  }
  table.append(tbody);
  box.append(el('div', { class: 'card scroller' }, data.backups.length ? table : el('div', { class: 'empty' }, 'No backups yet.')));
  return box;
}

// ---- logs --------------------------------------------------------------
async function paneLogs(s) {
  const box = el('div', {});
  const pre = el('pre', { class: 'log' }, 'Loading…');
  const which = el('select', {},
    el('option', { value: 'game' }, 'Game output'),
    el('option', { value: 'agent' }, 'Floaterr agent'),
    el('option', { value: 'container' }, 'Raw container log'));
  let logs = {};
  const load = async () => {
    try {
      logs = await api(`/servers/${s.id}/logs?tail=500`);
      pre.textContent = logs[which.value] || '(empty)';
      pre.scrollTop = pre.scrollHeight;
    } catch (e) { pre.textContent = e.message; }
  };
  which.addEventListener('change', () => { pre.textContent = logs[which.value] || '(empty)'; });
  box.append(el('div', { class: 'card' },
    el('div', { class: 'row' }, which, el('button', { onclick: load }, '↻ Refresh')),
    el('div', { style: 'margin-top:10px' }, pre)));
  load();
  return box;
}

// ---- danger ------------------------------------------------------------
async function paneDanger(s) {
  const box = el('div', {});
  box.append(el('div', { class: 'card' },
    el('h3', {}, 'Rename'),
    el('p', { class: 'hint' }, 'Changes the display name in Floaterr only. The in-game name is a setting on the Settings tab.'),
    (() => {
      const input = el('input', { value: s.name });
      return el('div', { class: 'row' }, input,
        el('button', {
          onclick: async () => {
            try { await api('/servers/' + s.id, { method: 'PATCH', body: { name: input.value } }); toast('Renamed', 'ok'); render(); }
            catch (e) { err(e); }
          },
        }, 'Save'));
    })()));

  if (s.source === 'repo') {
    box.append(el('div', { class: 'card' },
      el('h3', {}, 'Update from repository'),
      el('p', { class: 'hint' }, `Pulls the latest commit from ${s.repoUrl}, rebuilds the image and recreates the container. Currently at ${s.commit || 'unknown'}.`),
      el('button', {
        onclick: async (ev) => {
          ev.target.disabled = true;
          toast('Pulling and rebuilding — this can take several minutes…');
          try {
            const r = await api(`/servers/${s.id}/update-repo`, { method: 'POST' });
            toast(r.changed ? `Updated ${r.from} → ${r.to}` : 'Already at the latest commit.', 'ok');
            render();
          } catch (e) { err(e); ev.target.disabled = false; }
        },
      }, '⬇ Pull & rebuild')));

    // Linking a catalog game is what turns on players/announce for a repo
    // server, so it has to be changeable after deployment, not only during it.
    const games = await api('/catalog').catch(() => ({ games: [] }));
    const sel = el('select', {}, el('option', { value: '' }, '— none —'),
      ...games.games.filter((g) => !g.broken).map((g) => el('option', { value: g.id }, `${g.icon || ''} ${g.name}`)));
    sel.value = s.gameId || '';
    box.append(el('div', { class: 'card' },
      el('h3', {}, 'Linked game'),
      el('p', { class: 'hint' }, 'Tells Floaterr which protocol to speak to this server, enabling the live player list, announcements and clean saves before a restart.'),
      el('div', { class: 'row' }, sel,
        el('button', {
          onclick: async () => {
            try {
              await api(`/servers/${s.id}/link-game`, { method: 'POST', body: { gameId: sel.value || null } });
              toast('Linked', 'ok');
              render();
            } catch (e) { err(e); }
          },
        }, 'Save'))));
  }

  if (!s.adopted && s.source !== 'repo') box.append(el('div', { class: 'card' },
    el('h3', {}, 'Refresh game definition'),
    el('p', { class: 'hint' }, 'This server runs against a pinned copy of its game definition, so catalog updates never change a running server behind your back. Pull the latest one in.'),
    el('button', {
      onclick: async () => {
        try {
          const r = await api(`/servers/${s.id}/refresh-definition`, { method: 'POST' });
          toast(r.changed ? 'Definition updated — restart to apply.' : 'Already up to date.', 'ok');
        } catch (e) { err(e); }
      },
    }, 'Refresh definition')));

  if (s.adopted) {
    // Never offer to destroy a container Floaterr did not create.
    box.append(el('div', { class: 'card' },
      el('h3', {}, 'Stop managing this server'),
      el('p', { class: 'hint' }, 'Removes it from Floaterr’s list. The container keeps running and nothing on disk is touched — Floaterr did not create it, so it will not delete it.'),
      el('button', { class: 'danger', onclick: () => destroy(s, false, false) }, 'Stop managing')));
  } else {
    box.append(el('div', { class: 'card', style: 'border-color:var(--bad)' },
      el('h3', {}, 'Delete this server'),
      el('p', { class: 'hint' }, 'Stops and removes the container. Choose what else goes with it.'),
      el('div', { class: 'row' },
        el('button', {
          class: 'danger', onclick: () => destroy(s, false, false),
        }, 'Remove (keep files & world)'),
        el('button', {
          class: 'danger', onclick: () => destroy(s, true, true),
        }, 'Delete everything, including the world'))));
  }
  return box;
}

async function destroy(s, files, data) {
  const what = data ? 'This deletes the world data volume permanently. There is no undo.' : 'The stack files and data volume are left on disk.';
  if (!await confirmDialog(`Delete ${s.name}?`, what, 'Delete')) return;
  try {
    await api(`/servers/${s.id}?destroy=${files ? 1 : 0}&destroyData=${data ? 1 : 0}`, { method: 'DELETE' });
    toast('Deleted', 'ok');
    nav('servers');
  } catch (e) { err(e); }
}

// ---------------------------------------------------------------- steam view
async function viewSteam() {
  const st = await api('/steam');
  const box = el('div', {});
  box.append(el('h1', {}, 'Steam account'),
    el('p', { class: 'hint' }, 'One sign-in for the whole manager. It enables Workshop mod downloads for every server, and installs of dedicated servers Steam will not hand out anonymously. Sign-in is by QR code — no password is typed into or stored by Floaterr.'));

  if (st.sidecar !== 'running') {
    box.append(el('div', { class: 'card', style: 'border-color:var(--bad)' },
      `The Steam helper container is ${st.sidecar}. Bring the Floaterr stack up with \`docker compose up -d\`.`));
    return box;
  }

  if (st.steam) {
    box.append(el('div', { class: 'card' },
      el('div', { class: 'spread' },
        el('div', {}, el('h3', {}, `Signed in as ${st.steam.username}`),
          el('div', { class: 'small muted' }, `since ${ago(st.steam.signedInAt)}`)),
        el('button', {
          class: 'danger', onclick: async () => {
            if (!await confirmDialog('Sign out of Steam', 'Workshop downloads will stop working until you sign in again.', 'Sign out')) return;
            try { await api('/steam', { method: 'DELETE' }); toast('Signed out', 'ok'); render(); } catch (e) { err(e); }
          },
        }, 'Sign out'))));
    return box;
  }

  const area = el('div', { class: 'card' });
  area.append(el('button', {
    class: 'primary', onclick: async () => {
      area.replaceChildren(el('p', {}, 'Starting sign-in…'));
      try {
        const { id } = await api('/steam/qr', { method: 'POST' });
        pollQr(id, area);
      } catch (e) { area.replaceChildren(el('p', { style: 'color:var(--bad)' }, e.message)); }
    },
  }, 'Sign in with the Steam mobile app'));
  box.append(area);
  return box;
}

async function pollQr(id, area) {
  for (let i = 0; i < 130; i++) {
    let s;
    try { s = await api('/steam/qr/' + id); } catch (e) { area.replaceChildren(el('p', {}, e.message)); return; }
    if (s.status === 'waiting' && s.qr) {
      area.replaceChildren(
        el('p', {}, 'Open the Steam mobile app → Steam Guard → scan this code:'),
        el('pre', { class: 'qr' }, s.qr));
    } else if (s.status === 'success') {
      toast(`Signed in as ${s.username}`, 'ok');
      render();
      return;
    } else if (s.status === 'failed' || s.status === 'expired') {
      area.replaceChildren(el('p', { style: 'color:var(--bad)' }, s.error || 'Sign-in failed.'),
        el('button', { onclick: () => render() }, 'Try again'));
      return;
    } else {
      area.replaceChildren(el('p', {}, 'Waiting for Steam…'));
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---------------------------------------------------------------- polling
/**
 * Refresh without the page visibly refreshing.
 *
 * The first version re-rendered the whole view on a timer, which meant the DOM
 * was thrown away and rebuilt every few seconds whether or not anything had
 * changed — visible flicker, lost scroll position, and a dropped text selection
 * mid-read. Now the tick fetches, compares against what is already on screen,
 * and only re-renders when the data actually differs.
 *
 * Three further rules, each learned from the same problem:
 *  - never re-render while a dialog is open (it yanks the page behind it)
 *  - never poll a tab holding a form; re-rendering under someone's fingers
 *    would discard what they were typing
 *  - back off while the tab is hidden
 */
const POLL_MS = 8000;

/** Fields worth re-rendering for. Uptime alone changing is not one of them. */
function signature(payload) {
  return JSON.stringify(payload, (k, v) => (k === 'uptime' || k === 'startedAt' || k === 'fps' ? undefined : v));
}

const POLLED_TABS = new Set(['overview']);

async function tick() {
  if (document.hidden) return;
  const dlg = document.getElementById('modal');
  if (dlg && dlg.open) return;

  refreshHost();

  try {
    if (state.view === 'servers') {
      const servers = await api('/servers');
      const sig = signature(servers);
      if (sig === state.sig) return;
      state.sig = sig;
      state.cache = { servers };
      await render();
    } else if (state.view === 'server' && POLLED_TABS.has(state.tab)) {
      const detail = await api('/servers/' + state.serverId);
      const sig = signature(detail);
      if (sig === state.sig) return;
      state.sig = sig;
      state.cache = { serverDetail: detail };
      await render();
    }
  } catch { /* a failed poll must never break the page; the next tick retries */ }
}

function startPolling() {
  clearInterval(state.poll);
  state.poll = setInterval(tick, POLL_MS);
}

refreshHost();
render();
startPolling();
