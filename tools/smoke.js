'use strict';

/**
 * Dependency-free smoke tests for the parts of Floaterr that have no business
 * being wrong: argument rendering, config-file merging, settings validation and
 * every game definition in the catalog.
 *
 *   node tools/smoke.js
 */

const assert = require('assert');
const path = require('path');
const gd = require('../shared/gamedef');
const { renderArgs, evalWhen } = require('../shared/template');
const { writeConfig, parseUeTuple } = require('../shared/configwriter');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

console.log('\ntemplate');
test('substitutes and keeps literals', () => {
  assert.deepStrictEqual(
    renderArgs(['-port', '{{GAME_PORT}}', '-name', '{{SERVER_NAME}}'], { GAME_PORT: 2456, SERVER_NAME: 'Hi' }),
    ['-port', '2456', '-name', 'Hi']);
});
test('drops an empty value AND its flag', () => {
  assert.deepStrictEqual(
    renderArgs(['-name', '{{SERVER_NAME}}', '-password', '{{SERVER_PASSWORD}}'], { SERVER_NAME: 'Hi', SERVER_PASSWORD: '' }),
    ['-name', 'Hi']);
});
test('drops a + flag too (Rust would eat the next arg)', () => {
  assert.deepStrictEqual(
    renderArgs(['+server.url', '{{URL}}', '+server.port', '{{P}}'], { URL: '', P: 28015 }),
    ['+server.port', '28015']);
});
test('honours {{KEY:fallback}}', () => {
  assert.deepStrictEqual(renderArgs(['-public', '{{PUBLIC:1}}'], {}), ['-public', '1']);
});
test('evalWhen handles bare / == / != / >', () => {
  assert.strictEqual(evalWhen('COMMUNITY==true', { COMMUNITY: 'True' }), true);
  assert.strictEqual(evalWhen('MODS!=', { MODS: '123,456' }), true);
  assert.strictEqual(evalWhen('MODS!=', { MODS: '' }), false);
  assert.strictEqual(evalWhen('MAX_PLAYERS>0', { MAX_PLAYERS: 8 }), true);
  assert.strictEqual(evalWhen('FLAG', { FLAG: 'false' }), false);
});

console.log('\nconfigwriter');
test('ue-ini merges into an existing OptionSettings tuple', () => {
  const before = '[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(Difficulty=None,ExpRate=1.000000)\n';
  const out = writeConfig('ue-ini', before,
    { section: '/Script/Pal.PalGameWorldSettings', key: 'OptionSettings' },
    { ExpRate: 2.5, ServerName: 'Joe, and friends' },
    { ExpRate: { type: 'float' }, ServerName: { type: 'string' } });
  const t = parseUeTuple(out.match(/OptionSettings=\((.*)\)/)[1]);
  assert.strictEqual(t.Difficulty, 'None', 'unmanaged key survived');
  assert.strictEqual(t.ExpRate, '2.5');
  assert.strictEqual(t.ServerName, '"Joe, and friends"', 'commas in a name must be quoted');
});
test('ini keeps comments and unmanaged keys', () => {
  const before = '[ServerSettings]\n; hand written\nXPMultiplier=1.0\nMyOwnKey=keepme\n';
  const out = writeConfig('ini', before, { section: 'ServerSettings' }, { XPMultiplier: 3 }, { XPMultiplier: { type: 'float' } });
  assert.ok(out.includes('; hand written'));
  assert.ok(out.includes('MyOwnKey=keepme'));
  assert.ok(out.includes('XPMultiplier=3'));
});
test('json supports dotted nesting and merges', () => {
  const out = writeConfig('json', '{"keep":1}', {}, { 'Rcon.Port': 25575, name: 'x' },
    { 'Rcon.Port': { type: 'int' }, name: { type: 'string' } });
  const doc = JSON.parse(out);
  assert.strictEqual(doc.keep, 1);
  assert.strictEqual(doc.Rcon.Port, 25575);
  assert.strictEqual(doc.name, 'x');
});
test('yaml rewrites in place and keeps comments', () => {
  const before = 'ServerConfig:\n  # the name shown in the browser\n  Srv_Name: old\n  Srv_MaxPlayers: 8\n';
  const out = writeConfig('yaml', before, {}, { Srv_Name: 'new' }, { Srv_Name: { type: 'string' } });
  assert.ok(out.includes('# the name shown in the browser'));
  assert.ok(/Srv_Name:\s*new/.test(out));
  assert.ok(out.includes('Srv_MaxPlayers: 8'));
});
test('xml updates a property attribute', () => {
  const before = '<?xml version="1.0"?>\n<ServerSettings>\n  <property name="ServerName" value="old"/>\n</ServerSettings>\n';
  const out = writeConfig('xml', before, {}, { ServerName: 'new', ServerPort: 26900 },
    { ServerName: { type: 'string' }, ServerPort: { type: 'int' } });
  assert.ok(out.includes('name="ServerName" value="new"'));
  assert.ok(out.includes('name="ServerPort" value="26900"'));
});

console.log('\ncatalog');
const games = gd.loadCatalog();
assert.ok(games.length >= 10, 'expected a populated catalog');
for (const g of games) {
  test(`${g.id} lints clean`, () => {
    assert.ok(!g.broken, g.broken);
    const { ok, errors } = gd.lintGame(g);
    assert.ok(ok, errors.join('; '));
  });
}

console.log('\nresolution');
test('palworld resolves to a plausible launch', () => {
  const def = gd.loadGame('palworld');
  const r = gd.resolveLaunch(def, { SERVER_NAME: 'TLM', ADMIN_PASSWORD: 'secret', QUERY_PORT: 27016, COMMUNITY: 'true' });
  assert.ok(r.exe.endsWith('PalServer-Win64-Shipping-Cmd.exe'));
  assert.ok(r.argv.includes('-queryport=27016'));
  assert.ok(r.argv.includes('-publiclobby'), 'COMMUNITY=true should add -publiclobby');
  const ini = r.files.find((f) => f.id === 'main');
  assert.strictEqual(ini.values.ServerName, 'TLM');
  assert.strictEqual(ini.values.AdminPassword, 'secret');
});
test('valheim drops -password when unset and uses SIGINT', () => {
  const def = gd.loadGame('valheim');
  const r = gd.resolveLaunch(def, { SERVER_NAME: 'Vik', SERVER_PASSWORD: '' });
  assert.ok(!r.argv.includes('-password'));
  assert.strictEqual(def.runtime.stopSignal, 'SIGINT');
  assert.strictEqual(r.processEnv.SteamAppId, '892970');
});
test('custom-linux takes its binary and app-id from settings', () => {
  const def = gd.loadGame('custom-linux');
  const r = gd.resolveLaunch(def, { SERVER_EXECUTABLE: 'foo/bar_server', STEAM_APP_ID: '12345', LAUNCH_ARGS: '-batchmode -port {{GAME_PORT}}' });
  assert.strictEqual(r.exe, '/gamedata/foo/bar_server');
  assert.deepStrictEqual(r.argv, ['-batchmode', '-port', '27015']);
  assert.strictEqual(gd.effectiveAppId(def, { STEAM_APP_ID: '12345' }), 12345);
});
test('missing required settings are reported, not silently launched', () => {
  const def = gd.loadGame('rust');
  const r = gd.resolveLaunch(def, {});
  assert.ok(r.missing.includes('RCON_PASSWORD'));
});

console.log('\nvalidation');
test('rejects out-of-range and bad types with readable messages', () => {
  const def = gd.loadGame('palworld');
  assert.throws(() => gd.validateUpdates(def, { PLAYERS: 999 }), /between 1 and 32/);
  assert.throws(() => gd.validateUpdates(def, { EXP_RATE: 'fast' }), /must be a number/);
  assert.throws(() => gd.validateUpdates(def, { DIFFICULTY: 'Nightmare' }), /must be one of/);
});
test('coerces bools and enums case-insensitively', () => {
  const def = gd.loadGame('palworld');
  const v = gd.validateUpdates(def, { IS_PVP: 'True', DIFFICULTY: 'hard' });
  assert.strictEqual(v.IS_PVP, true);
  assert.strictEqual(v.DIFFICULTY, 'Hard');
});
test('unmodelled UPPER_CASE keys pass through as raw env vars', () => {
  const def = gd.loadGame('valheim');
  const v = gd.validateUpdates(def, { MY_CUSTOM_FLAG: 'yes' });
  assert.strictEqual(v.MY_CUSTOM_FLAG, 'yes');
  assert.throws(() => gd.validateUpdates(def, { 'bad key': 'x' }), /not a valid env var name/);
});

console.log('\nmanager modules');
// Loading every server module catches syntax errors and bad requires without
// needing Docker. index.js is skipped: requiring it would bind a port.
for (const m of ['config', 'compose', 'dockerctl', 'provision', 'deploy', 'agentclient', 'secrets', 'steam', 'workshop']) {
  test(`server/${m}.js loads`, () => { require(`../server/${m}`); });
}
// The agent runs in the runtime images, not in the manager, so the manager
// image does not ship runtime/. Skip rather than fail when it is absent —
// this suite is meant to be runnable inside the deployed manager container too.
const agentDir = path.join(__dirname, '..', 'runtime', 'agent');
if (require('fs').existsSync(agentDir)) {
  for (const m of ['install', 'proc', 'backup', 'mods']) {
    test(`runtime/agent/${m}.js loads`, () => { require(`../runtime/agent/${m}`); });
  }
} else {
  console.log('  --  runtime/agent not present (manager image) — agent module checks skipped');
}
for (const m of ['index', 'a2s', 'source-rcon', 'rcon-ws', 'telnet']) {
  test(`shared/adapters/${m}.js loads`, () => { require(`../shared/adapters/${m}`); });
}

console.log('\ncompose generation');
const YAML = require('yaml');
const provision = require('../server/provision');

for (const id of ['palworld', 'valheim', 'rust', 'ark-se']) {
  test(`${id} generates parseable compose`, () => {
    const def = gd.loadGame(id);
    const settings = { ...gd.defaults(def), SERVER_NAME: 'Test', ADMIN_PASSWORD: 'hunter22', RCON_PASSWORD: 'hunter22' };
    const ports = provision.resolvePorts(def, settings);
    const yml = provision.composeYaml({ id: `${id}-1`, name: 'Test', def, settings, ports, image: 'floaterr/runtime:' + def.runtime.kind });
    const doc = YAML.parse(yml);
    const svc = doc.services.game;
    assert.strictEqual(svc.container_name, `floaterr-${id}-1`);
    assert.ok(Array.isArray(svc.ports) && svc.ports.length === def.ports.length);
    assert.ok(svc.environment.SERVER_NAME !== undefined, 'settings must reach the environment block');
    assert.ok(doc.networks[Object.keys(doc.networks)[0]].external === true, 'the shared network must be external');
    // Non-public ports must never be published on all interfaces.
    for (const p of ports.filter((x) => !x.public)) {
      assert.ok(svc.ports.some((m) => String(m).startsWith(`127.0.0.1:${p.host}:`)),
        `${p.name} must be bound to localhost only`);
    }
  });
}

test('a password that looks like a number stays a string', () => {
  const def = gd.loadGame('palworld');
  const settings = { ...gd.defaults(def), SERVER_NAME: 'Test', ADMIN_PASSWORD: '1234567890' };
  const yml = provision.composeYaml({ id: 'p1', name: 'x', def, settings, ports: provision.resolvePorts(def, settings), image: 'i' });
  assert.strictEqual(typeof YAML.parse(yml).services.game.environment.ADMIN_PASSWORD, 'string');
});

test('a server name with a colon does not break the YAML', () => {
  const def = gd.loadGame('valheim');
  const settings = { ...gd.defaults(def), SERVER_NAME: 'Joe: the server' };
  const yml = provision.composeYaml({ id: 'v1', name: 'x', def, settings, ports: provision.resolvePorts(def, settings), image: 'i' });
  assert.strictEqual(YAML.parse(yml).services.game.environment.SERVER_NAME, 'Joe: the server');
});

console.log('\ndiscovery');
const discover = require('../server/discover');

// Modelled on the real container running on the live host.
const PALWORLD_CONTAINER = {
  name: 'palworld-wine-test',
  image: 'palworld-wine-test:latest',
  env: { SERVER_NAME: 'TLM', PUBLIC_PORT: '8211', ADMIN_PASSWORD: 'x', REST_API_PORT: '8212', QUERY_PORT: '27016' },
  ports: [
    { container: 8211, host: 8211, proto: 'udp' },
    { container: 8212, host: 8312, proto: 'tcp' },
    { container: 27016, host: 27016, proto: 'udp' },
  ],
  mounts: [{ type: 'volume', source: '/var/lib/docker/volumes/x/_data', dest: '/palworld' }],
};

test('scores a real palworld container as a confident match', () => {
  const def = gd.loadGame('palworld');
  const s = discover.score(PALWORLD_CONTAINER, def);
  assert.ok(s.total >= 70, `expected a high score, got ${s.total} (${s.reasons.join('; ')})`);
  assert.ok(s.reasons.some((r) => /image/.test(r)), 'image name should be one of the reasons');
});

test('does not confuse that container for a different game', () => {
  for (const other of ['valheim', 'rust', 'ark-se']) {
    const s = discover.score(PALWORLD_CONTAINER, gd.loadGame(other));
    assert.ok(s.total < 30, `${other} scored ${s.total} on a palworld container`);
  }
});

test('port mapping follows the container, not the definition defaults', () => {
  // The live server moved its query port to 27016 and publishes the REST API
  // on host 8312 — adoption must read reality, not the catalog defaults.
  const def = gd.loadGame('palworld');
  const ports = discover.mapPorts(def, PALWORLD_CONTAINER);
  const api = ports.find((p) => p.name === 'api');
  const query = ports.find((p) => p.name === 'query');
  assert.strictEqual(api.host, 8312, 'REST API host port should come from the real binding');
  assert.strictEqual(query.host, 27016, 'query port should follow QUERY_PORT, not the 27015 default');
  assert.ok(ports.every((p) => !p.unpublished), 'every role should have resolved to a published port');
});

test('a game name in the image alone is not enough to match', () => {
  // Regression: the live host runs `palworld-manager`, a web UI, which matched
  // "palworld" on its image name and was offered for adoption as a game server.
  const managerContainer = {
    name: 'palworld-manager', image: 'palworld-manager:latest',
    env: { MANAGER_PASSWORD: 'x' },
    ports: [{ container: 8220, host: 8220, proto: 'tcp' }],
    mounts: [{ type: 'bind', source: '/var/run/docker.sock', dest: '/var/run/docker.sock' }],
  };
  const s = discover.score(managerContainer, gd.loadGame('palworld'));
  assert.ok(s.reasons.length < 2 && s.total < 70,
    `a lone image-name hit must not qualify (score ${s.total}, reasons ${s.reasons.length})`);
});

test('adopted capabilities are honest about what is missing', () => {
  const def = gd.loadGame('palworld');
  const entry = { ports: discover.mapPorts(def, PALWORLD_CONTAINER), composeFile: '/nope/docker-compose.yml' };
  const caps = discover.adoptedCapabilities(def, entry);
  assert.strictEqual(caps.backups, false);
  assert.strictEqual(caps.mods, false);
  assert.strictEqual(caps.settings, false, 'compose file is unreadable, so settings must be read-only');
  assert.strictEqual(caps.controlReachable, true, 'the REST API port is published, so control should work');
  assert.ok(caps.notes.some((n) => /agent/.test(n)), 'notes should explain why features are missing');
});

console.log('\nrepo deployment');
const repo = require('../server/repo');

test('accepts a normal github url and normalises it', () => {
  assert.strictEqual(repo.normaliseUrl('https://github.com/1tsmejp/palworld-docker-wine'),
    'https://github.com/1tsmejp/palworld-docker-wine.git');
  assert.strictEqual(repo.normaliseUrl('https://github.com/1tsmejp/palworld-docker-wine.git'),
    'https://github.com/1tsmejp/palworld-docker-wine.git');
});

test('refuses transports and URLs that would leak credentials', () => {
  // Building a repo runs its Dockerfile, so the front door stays narrow.
  assert.throws(() => repo.normaliseUrl('git://github.com/x/y'), /only https/i);
  assert.throws(() => repo.normaliseUrl('ssh://git@github.com/x/y'), /only https/i);
  assert.throws(() => repo.normaliseUrl('file:///etc'), /only https/i);
  assert.throws(() => repo.normaliseUrl('https://user:token@github.com/x/y'), /remove credentials/i);
  assert.throws(() => repo.normaliseUrl(''), /required/i);
  assert.throws(() => repo.normaliseUrl('not a url'), /not a valid URL/i);
});

test('compose args merge the repo file and the floaterr override, in order', () => {
  const { dockerctl } = require('../server/dockerctl');
  const args = dockerctl.composeArgs(
    { composeFiles: ['/s/x/repo/docker-compose.yml', '/s/x/floaterr-override.yml'], composeProject: 'floaterr-x' },
    'up', '-d');
  assert.deepStrictEqual(args, [
    'compose', '-f', '/s/x/repo/docker-compose.yml', '-f', '/s/x/floaterr-override.yml',
    '-p', 'floaterr-x', 'up', '-d',
  ]);
  // Catalog servers must keep working with a single file.
  assert.deepStrictEqual(
    dockerctl.composeArgs({ composeFile: '/a.yml', composeProject: 'p' }, 'stop'),
    ['compose', '-f', '/a.yml', '-p', 'p', 'stop']);
});

test('lifecycle is scoped to the managed service only', () => {
  // The palworld-docker-wine repo ships a second `manager` service on port
  // 8220 — already taken on the live host. Bringing up the whole stack would
  // collide with it, so every compose command names one service.
  const { dockerctl } = require('../server/dockerctl');
  const server = { composeFile: '/a.yml', composeProject: 'p', onlyService: 'palworld-wine' };
  assert.deepStrictEqual(dockerctl.scope(server, ['compose', 'up', '-d']),
    ['compose', 'up', '-d', 'palworld-wine']);
  // Catalog servers have no onlyService and must be left alone.
  assert.deepStrictEqual(dockerctl.scope({ composeProject: 'p' }, ['compose', 'up', '-d']),
    ['compose', 'up', '-d']);
});

console.log('\ncompose editing');
const fsx = require('fs');
const osx = require('os');
const { readEnv, updateEnv, syncPorts } = require('../server/compose');

test('updateEnv preserves comments and hand edits', () => {
  const dir = fsx.mkdtempSync(path.join(osx.tmpdir(), 'floaterr-test-'));
  const file = path.join(dir, 'docker-compose.yml');
  const def = gd.loadGame('valheim');
  const settings = { ...gd.defaults(def), SERVER_NAME: 'Before' };
  let yml = provision.composeYaml({ id: 'v1', name: 'x', def, settings, ports: provision.resolvePorts(def, settings), image: 'i' });
  yml = yml.replace('    volumes:', '    mem_limit: 6g   # added by hand\n    volumes:');
  fsx.writeFileSync(file, yml);

  updateEnv(file, 'game', { SERVER_NAME: 'After', MY_EXTRA: 'yes' });
  const after = fsx.readFileSync(file, 'utf8');
  assert.ok(/mem_limit:\s*6g\s*# added by hand/.test(after), 'hand edit and its comment survived');
  assert.ok(after.includes('# --- General ---'), 'generated comments survived');
  const env = readEnv(file, 'game');
  assert.strictEqual(env.SERVER_NAME, 'After');
  assert.strictEqual(env.MY_EXTRA, 'yes');

  const rewrites = syncPorts(file, 'game', [{ name: 'game', oldHost: 2456, newHost: 2466, proto: 'udp', sameHostPort: true }]);
  assert.ok(rewrites.length === 1, 'port mapping rewritten');
  assert.ok(fsx.readFileSync(file, 'utf8').includes('2466:2466/udp'));
  fsx.rmSync(dir, { recursive: true, force: true });
});

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
