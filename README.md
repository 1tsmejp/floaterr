# 🛟 Floaterr

**A Docker game-server manager.** Deploy it once on a Docker host; from its web
UI, deploy, configure, mod and operate dedicated servers for many different
games on that same host.

Games whose dedicated server only ships as a Windows binary — V Rising, The
Forest, Empyrion, Conan Exiles, ASA — run under Wine, so a Linux Docker host can
host them too.

```
Library  →  pick a game  →  set ports/name/password  →  Deploy
                                                          ↓
Servers  →  live player counts, settings, mods, backups, console, logs
```

## The idea

Adding a game to Floaterr is **one JSON file** in `catalog/`. No code, no image
rebuild, no redeploy of the manager. That is the whole design:

| Piece | What it is |
|---|---|
| **Game catalog** | One JSON file per game: Steam app-id, launch args, ports, typed settings, config-file format, mod platform, control protocol |
| **Two runtime images** | `floaterr/runtime:linux` and `floaterr/runtime:wine`. Neither contains a game — they read the game JSON at boot |
| **Agent** | A small Node process, PID 1 in every game container: installs from Steam, renders config files, launches and supervises the game, polls players, answers the manager |
| **Manager** | The only component with the Docker socket. Owns the catalog, generates compose stacks, runs the deploy pipeline, serves the UI |
| **Steam sidecar** | Holds one Steam session for the whole manager — Workshop downloads and non-anonymous server installs |

See [DESIGN.md](DESIGN.md) for the reasoning.

## Quick start

```bash
git clone <this repo> floaterr && cd floaterr
cp .env.example .env
$EDITOR .env                     # set MANAGER_PASSWORD and FLOATERR_AGENT_TOKEN

sudo mkdir -p /opt/floaterr/stacks

# build the two runtime images (once; the wine one takes a while)
docker build -f runtime/Dockerfile.linux -t floaterr/runtime:linux .
docker build -f runtime/Dockerfile.wine  -t floaterr/runtime:wine  .

docker compose up -d --build
```

Open `http://<host>:8250` — any username, the password from `.env`.

The dashboard shows a red banner for anything missing (Docker socket, stacks
directory, unbuilt runtime image), so you are not left guessing.

### Two setup details that matter

1. **`FLOATERR_STACKS_DIR` must be bind-mounted at the same path on the host and
   in the manager container.** `docker compose` resolves a stack's relative bind
   mounts against the compose file's directory, and the Docker daemon then
   interprets that path *on the host*. The supplied `docker-compose.yml` already
   does this; keep it that way if you change the path.
2. **`floaterr_net` is shared with every game stack.** It is how the manager
   reaches an agent by container name instead of publishing a management port
   per server. The manager creates it on first start.

## Three ways to get a server into Floaterr

| Source | How | What you get |
|---|---|---|
| **Catalog** | Pick a game from the Library | Everything: agent-backed backups, mod installs, config-file editing, auto-update, auto-pause |
| **Adopt** | “Find existing” scans the host for game containers | Live status, players, announcements, start/stop, logs. No backups/mods — those need the agent |
| **Repo** | “Deploy from a repo” clones a GitHub repo with a Dockerfile | Lifecycle, logs, settings, ports, `git pull` updates, plus live control when a catalog game is linked |

### Adopting existing containers

Floaterr is usually installed onto a host that is *already* running game servers.
Making those invisible until you tear them down would be the fastest way to make
the tool useless, so it scans the Docker host, scores each container against the
catalog's `detect` signals, and offers the matches.

An adopted container does not run the Floaterr agent, so its feature set is
reduced — and that reduction is computed per server and shown on its page, not
discovered when a button does nothing. Live players and announcements still
work, because the control adapters only ever needed a host, a port and a
password. Removing an adopted server only unregisters it: Floaterr did not
create that container, so it will not delete it.

### Deploying from a repository

For a game someone has already packaged well — often the person running the
server. Floaterr clones the repo, builds it and manages the stack, but **never
modifies the clone**: its own settings live in a separate `floaterr-override.yml`
merged on top, so `git pull` stays clean forever.

```
<stacks>/<id>/repo/                  the clone, untouched
<stacks>/<id>/floaterr-override.yml  container name, network, env, ports
```

Two details that matter in practice:

* Repos often ship more than the game — their own web UI, a backup sidecar.
  Every compose command is scoped to the one service you chose, so deploying a
  game server cannot also start a second manager on a port that is already
  taken.
* Port overrides use compose's `!override` tag, which *replaces* the repo's port
  list instead of appending to it. Appending would double-publish every port.

Linking a catalog game to a repo server is optional but is what enables the live
player list, announcements and clean-save-before-restart.

> Building a repository runs its Dockerfile on your host. Only deploy
> repositories you trust — this is the same trust you extend to any
> `docker build`. Only `https://` URLs are accepted, and URLs carrying
> credentials are rejected.

## What it does

**Deploy servers.** Pick a game, fill in a generated form, press Deploy.
Floaterr writes a readable `docker-compose.yml`, pins a copy of the game
definition beside it, and the agent installs the game from Steam and boots it.
Port conflicts are caught before anything is created, against both other
Floaterr servers and everything else running on the host.

**Customise environment variables.** Every game definition declares typed,
grouped, validated settings — `EXP_RATE` is a float between 0.1 and 20, not a
string you can typo. Saving runs the deploy pipeline. Anything the definition
does not model can still be set as a raw environment variable from the same
screen, so a setting a game shipped last week is never blocked on a catalog
update. The Settings tab also shows the exact launch command your settings
produce.

**Add mods.** Per-game mod platform: Steam Workshop (via DepotDownloader and the
shared Steam session), Thunderstore (BepInEx games), or direct upload. Installs
land in the mod path the game definition declares and are recorded so they
survive a container recreate.

Plus: scheduled and on-demand backups, world-save-before-restart, an RCON/telnet
console where the game has one, auto-update with in-game warnings, auto-pause
when a server sits empty, player list, kick/ban, and log tailing.

## The deploy pipeline

Changing a setting does not just restart the container:

1. validate against the game definition
2. announce a countdown in game — *skipped, with a note, if the game has no
   announcement channel*
3. save the world — *skipped, with a note, if the game cannot be told to save*
4. rewrite `docker-compose.yml` (timestamped backup kept)
5. rewrite `ports:` mappings if a port setting moved
6. `docker compose up -d`
7. wait for the agent to report running *and* the game to answer its control port
8. verify the settings actually landed

Steps 2 and 3 depend on what the game supports. Palworld has a REST API; Valheim
has nothing but a Steam query port. Rather than pretending otherwise, the job log
records "restarting without warning — Valheim has no announcement channel", so
you know what protection you did and did not get.

## Control adapters

| Adapter | Protocol | Games |
|---|---|---|
| `rest-palworld` | HTTP + basic auth | Palworld |
| `source-rcon` | Valve RCON | ARK SE/ASA, Conan Exiles, Project Zomboid |
| `rcon-ws` | Rust's WebSocket RCON | Rust |
| `telnet` | line console | Empyrion, 7 Days to Die |
| `a2s` | Steam A2S over UDP | Valheim, V Rising, The Forest, Enshrouded, Soulmask — and the fallback for anything else |
| `none` | — | Satisfactory, Core Keeper |

`a2s` is why an unmodelled game still gets a player list: every Steam-listed
dedicated server answers it.

## Catalog

19 definitions ship in `catalog/`, including all 16 verifiable Steam app-ids
confirmed against Steam's public API:

Palworld · Valheim · Rust · V Rising · The Forest · Sons of the Forest ·
Empyrion · ARK: Survival Evolved · ARK: Survival Ascended · 7 Days to Die ·
Conan Exiles · Enshrouded · Project Zomboid · Satisfactory · Core Keeper ·
Soulmask · Windrose\* · **Custom (Linux)** · **Custom (Wine)**

\* Windrose is a placeholder: I could not confirm its dedicated-server app-id,
and guessing would produce a server that fails confusingly rather than
obviously. Fill in `steam.serverAppId` and the executable path and it becomes a
first-class entry.

The two **Custom** entries deploy *any* steamcmd dedicated server by app-id —
that is the answer to "the library should be as vast as possible". Get one
working there, copy it into a `catalog/<game>.json` with typed settings, and it
becomes a proper entry.

### Confidence flags

Every definition carries one, because a wrong app-id or executable path fails
ten minutes into a deploy with an unhelpful error:

- `verified` — booted successfully by a human
- `probable` — app-id and paths from documentation, not yet booted here
- `unverified` — confirm before trusting

```bash
npm run verify-catalog        # checks every app-id against Steam's public API
npm run lint-catalog          # structure only, no network
npm test                      # 86 tests (70 server + 16 front-end), no Docker needed
```

`verify-catalog` reports what Steam actually calls each app-id and which
platforms it publishes. It is how the Soulmask entry got fixed: Steam confirmed
app 3017310 is the *Windows* server, not the Linux one the definition assumed.

## Adding a game

1. Copy the closest existing definition in `catalog/`.
2. Set the **dedicated server** app-id (from SteamDB — usually not the store id),
   the executable path inside the install, the ports, and the launch arguments.
3. Declare settings with a `target`: `env`, `arg`, `flag`, or `file:<id>` to
   write into a config file (`ue-ini`, `ini`, `kv`, `json`, `yaml`, `xml` are
   supported, and all of them merge rather than overwrite, so hand edits and
   comments survive).
4. `npm run verify-catalog <id>` and deploy it.

`catalog/_schema.json` documents every field.

## Security notes

- Set `MANAGER_PASSWORD`. Floaterr can create and destroy containers on the
  host; do not expose port 8250 without it, and prefer a reverse proxy with TLS.
- RCON, telnet and admin API ports are published on `127.0.0.1` only. Never
  forward them.
- The Steam session lives in a manager-owned volume, mode 0600, and is never
  written into a game stack's compose file. Sign-in is QR-based — no Steam
  password is typed into or stored by Floaterr.
- A Steam account gives access to its whole library. Use one you are comfortable
  dedicating to this.

## Not in scope

Multi-host orchestration (Floaterr manages the host it runs on), user accounts
(one shared password), and anything that installs a game outside steamcmd with a
legitimate session.
