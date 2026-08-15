'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const gd = require('../shared/gamedef');
const { loadRegistry, saveRegistry, STACKS_DIR, getServer } = require('./config');
const { dockerctl, run, NETWORK } = require('./dockerctl');

/**
 * Deploy a game server from a git repository.
 *
 * The catalog covers games Floaterr knows how to run itself. This covers the
 * other very common case: someone has already built a good image for a game —
 * often the person running the server — and it lives in a repo with its own
 * Dockerfile and compose file. Making them abandon that to fit the catalog
 * would be worse than supporting it directly.
 *
 * Floaterr clones the repo, builds it and manages the resulting stack, but
 * never rewrites the repo's own files. Its opinions go in a separate
 * `floaterr-override.yml` beside the clone, so `git pull` stays clean forever.
 *
 * Stack layout:
 *   <stacks>/<id>/repo/                 the clone (never modified)
 *   <stacks>/<id>/floaterr-override.yml container name, network, env, ports
 *   <stacks>/<id>/repo/.env             values for a compose that uses ${VARS}
 *
 * These servers do NOT run the Floaterr agent — the repo's image has its own
 * entrypoint — so they behave like adopted containers: lifecycle, logs and
 * (when a catalog game is linked) live players/announce/save over the game's
 * own protocol. Unlike adopted containers, their compose file IS ours, so
 * settings editing and updates work.
 */

const COMPOSE_NAMES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

function bad(msg) { const e = new Error(msg); e.status = 400; return e; }

/**
 * Only https. Refusing git:// and ssh:// keeps deploy-time credential prompts
 * and unauthenticated transports out of a flow that already builds and runs
 * whatever it fetches.
 */
function normaliseUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) throw bad('repository URL is required');
  let u;
  try { u = new URL(url); } catch { throw bad(`not a valid URL: ${url}`); }
  if (u.protocol !== 'https:') throw bad('only https:// repository URLs are supported');
  if (u.username || u.password) throw bad('remove credentials from the URL — use a public repo or a deploy token configured on the host');
  return u.toString().replace(/\.git$/, '') + '.git';
}

function dirFor(id) { return path.join(STACKS_DIR, id); }

/** Shallow clone (or fetch, if already present). */
async function cloneOrUpdate(id, repoUrl, ref) {
  const dir = dirFor(id);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(path.join(repoDir, '.git'))) {
    await run('git', ['-C', repoDir, 'remote', 'set-url', 'origin', repoUrl], 60000);
    await run('git', ['-C', repoDir, 'fetch', '--depth', '1', 'origin', ref || 'HEAD'], 300000);
    await run('git', ['-C', repoDir, 'reset', '--hard', 'FETCH_HEAD'], 60000);
  } else {
    const args = ['clone', '--depth', '1'];
    if (ref) args.push('--branch', ref);
    args.push(repoUrl, repoDir);
    await run('git', args, 600000);
  }
  const { stdout } = await run('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], 30000);
  return { repoDir, commit: stdout.trim() };
}

/** What did we just clone? */
function inspectRepo(repoDir) {
  const composeName = COMPOSE_NAMES.find((n) => fs.existsSync(path.join(repoDir, n)));
  const dockerfiles = fs.readdirSync(repoDir).filter((f) => /^Dockerfile(\..+)?$/i.test(f));

  let services = [];
  let composeDoc = null;
  if (composeName) {
    try {
      composeDoc = YAML.parse(fs.readFileSync(path.join(repoDir, composeName), 'utf8'));
      services = Object.entries(composeDoc.services || {}).map(([name, svc]) => ({
        name,
        image: svc.image || null,
        build: Boolean(svc.build),
        ports: (svc.ports || []).map(String),
        containerName: svc.container_name || null,
        // Anything the compose parameterises can be supplied via .env.
        variables: [...new Set(JSON.stringify(svc).match(/\$\{([A-Z0-9_]+)/g) || [])].map((v) => v.slice(2)),
      }));
    } catch (e) {
      throw bad(`the repository's ${composeName} could not be parsed: ${e.message}`);
    }
  }

  const readme = ['README.md', 'readme.md'].map((f) => path.join(repoDir, f)).find((f) => fs.existsSync(f));

  return {
    composeName,
    dockerfiles,
    services,
    hasReadme: Boolean(readme),
    // A repo with neither is not deployable and we should say so up front.
    deployable: Boolean(composeName || dockerfiles.length),
  };
}

/** Preview a repository without committing to anything. */
async function preview(input) {
  const repoUrl = normaliseUrl(input.repoUrl);
  const tmpId = '.preview-' + Buffer.from(repoUrl).toString('hex').slice(0, 12);
  const { repoDir, commit } = await cloneOrUpdate(tmpId, repoUrl, input.ref);
  const info = inspectRepo(repoDir);
  return { repoUrl, ref: input.ref || 'default branch', commit, ...info, guessedGame: guessGame(repoDir, info) };
}

/** Best-effort link to a catalog entry, which is what unlocks live control. */
function guessGame(repoDir, info) {
  const hay = (repoDir + ' ' + JSON.stringify(info.services)).toLowerCase();
  for (const g of gd.loadCatalog()) {
    if (g.broken) continue;
    for (const pat of (g.detect || {}).imagePatterns || []) {
      if (hay.includes(String(pat).toLowerCase())) return g.id;
    }
  }
  return null;
}

/**
 * Floaterr's overrides, kept in a separate file so `git pull` never conflicts.
 * `!override` (compose spec 2.24+) replaces the repo's port list outright
 * instead of appending to it, which would double-publish every port.
 */
function writeOverride(dir, { service, containerName, env, ports }) {
  const lines = [
    '# Generated by Floaterr. Merged on top of the repository\'s own compose',
    '# file so the clone stays pristine and `git pull` never conflicts.',
    '#',
    '# Safe to edit by hand — settings deploys round-trip this file.',
    'services:',
    `  ${service}:`,
    `    container_name: ${containerName}`,
    '    restart: unless-stopped',
  ];

  if (ports && ports.length) {
    lines.push('    # !override replaces the repo\'s ports instead of appending to them.');
    lines.push('    ports: !override');
    for (const p of ports) lines.push(`      - "${p}"`);
  }

  lines.push('    environment:');
  const entries = Object.entries(env || {});
  if (!entries.length) lines.push('      FLOATERR_MANAGED: "true"');
  for (const [k, v] of entries) lines.push(`      ${k}: ${JSON.stringify(String(v))}`);

  lines.push('    networks:', `      - ${NETWORK}`, '', 'networks:', `  ${NETWORK}:`, '    external: true', '');

  const file = path.join(dir, 'floaterr-override.yml');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

/**
 * Clone, build and register a server from a repository.
 */
async function createFromRepo(input) {
  const repoUrl = normaliseUrl(input.repoUrl);
  const id = String(input.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(id)) throw bad('id must be 2-31 characters: lowercase letters, digits and dashes');

  const registry = loadRegistry();
  if (registry.servers.some((s) => s.id === id)) throw bad(`a server with id "${id}" already exists`);

  await dockerctl.ensureNetwork();

  const { repoDir, commit } = await cloneOrUpdate(id, repoUrl, input.ref);
  const info = inspectRepo(repoDir);
  if (!info.deployable) {
    throw bad('that repository has no docker-compose file and no Dockerfile, so there is nothing to deploy');
  }
  if (!info.composeName) {
    throw bad('that repository has a Dockerfile but no compose file. Support for bare Dockerfiles is not implemented yet — add a compose file to the repo, or deploy it from the Library instead.');
  }

  const service = input.service || (info.services.find((s) => s.ports.length) || info.services[0] || {}).name;
  if (!service) throw bad('no services found in the repository compose file');

  const dir = dirFor(id);
  const containerName = `floaterr-${id}`;
  const overrideFile = writeOverride(dir, {
    service,
    containerName,
    env: input.env || {},
    ports: input.ports || [],
  });

  // A compose that uses ${VARS} reads them from a .env beside it. Written into
  // the clone (git-ignored territory) rather than committed anywhere.
  if (input.env && Object.keys(input.env).length) {
    fs.writeFileSync(path.join(repoDir, '.env'),
      Object.entries(input.env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  }

  const gameId = input.gameId || info.guessedGame || null;
  const entry = {
    id,
    name: input.name || id,
    source: 'repo',
    repoUrl,
    ref: input.ref || null,
    commit,
    gameId,
    gameName: gameId ? gd.loadGame(gameId).name : 'Custom (from repository)',
    runtime: 'repo',
    image: null,
    adopted: false,
    containerName,
    composeFile: overrideFile,                                   // the file Floaterr edits
    composeFiles: [path.join(repoDir, info.composeName), overrideFile],
    composeProject: `floaterr-${id}`,
    serviceName: service,
    // Scopes every compose command to this one service — see dockerctl.scope.
    onlyService: service,
    otherServices: info.services.map((s) => s.name).filter((n) => n !== service),
    agentUrl: null,                                              // repo images run their own entrypoint
    ports: [],
    createdAt: new Date().toISOString(),
  };

  registry.servers.push(entry);
  saveRegistry(registry);
  return { ...entry, repo: info };
}

/**
 * Build (or rebuild) the image for the managed service only. Long-running.
 * Scoped deliberately: repos frequently ship extra services (their own web UI,
 * a backup sidecar) that Floaterr has no business building or starting.
 */
async function build(server) {
  return run('docker', dockerctl.scope(server, dockerctl.composeArgs(server, 'build', '--pull')), 45 * 60 * 1000);
}

/** git pull + rebuild + recreate. */
async function update(id) {
  const server = getServer(id);
  if (server.source !== 'repo') throw bad('this server was not deployed from a repository');
  const { commit } = await cloneOrUpdate(server.id, server.repoUrl, server.ref);
  const before = server.commit;
  await build(server);
  await dockerctl.composeUp(server, { forceRecreate: true });

  const registry = loadRegistry();
  const entry = registry.servers.find((s) => s.id === id);
  if (entry) { entry.commit = commit; saveRegistry(registry); }

  return { ok: true, from: before, to: commit, changed: before !== commit };
}

module.exports = { preview, createFromRepo, build, update, inspectRepo, normaliseUrl, cloneOrUpdate };
