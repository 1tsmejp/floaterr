# Floaterr — design

A Docker game-server manager. You deploy Floaterr once onto a Docker host; from
its web UI you deploy, configure, mod and operate dedicated servers for many
different games on that same host.

Floaterr is a generalisation of `palworld-manager` along three axes:

| palworld-manager | Floaterr |
|---|---|
| One game, hard-coded | **Game catalog**: every game is a JSON file, no code |
| One game image (`palworld-docker-wine`) | **Two universal runtime images** (linux / wine) driven by the game JSON |
| One control protocol (Palworld REST) | **Control adapters**: source-rcon, rcon-ws, telnet, A2S, Palworld REST, none |
| Steam login per server, stored in the game container | **One manager-level Steam identity** in a steam-agent sidecar |

The design goal that makes a *vast* library realistic: **adding a game must
never require writing code or rebuilding an image.** A new title is one JSON
file dropped into `catalog/`. Everything else — install, config rendering,
launch, player polling, mods, backups, auto-update — is generic machinery that
reads that file.

---

## 1. The three things the app does

Everything in the UI reduces to one of these:

1. **Deploy a server** — pick a game from the library, pick ports/name/password,
   press Deploy. Floaterr writes a compose stack, pulls the runtime image, and
   the in-container agent installs the game from Steam and boots it.
2. **Customise environment / settings** — every game def declares a typed
   settings list. The UI renders it as a form; saving writes the values into the
   stack's `environment:` block and runs the deploy pipeline (announce →
   save → rewrite compose → recreate → verify).
3. **Add mods** — per-game mod platform (Steam Workshop, Thunderstore, Nexus,
   raw upload). Downloads run through the manager's Steam identity and land in
   the game's mod path declared by the game def.

### …and three ways a server gets here

A server does not have to have been deployed by Floaterr to be managed by it.
The distinction that matters throughout the code is **whether the agent is
running**, not how the container came to exist — `control.js` branches on
`server.agentUrl` and nothing else:

| Source | Origin | Agent? | Consequence |
|---|---|---|---|
| `catalog` | Floaterr deployed it from a game def | yes | everything |
| `adopted` | already on the host when Floaterr arrived | no | no backups/mods/config editing |
| `repo` | cloned from git and built locally | no | as adopted, plus settings + git-pull updates |

Sections 7 and 8 cover the two non-catalog paths.

---

## 2. Component layout

```
                        ┌──────────────────────────────────────────┐
   browser ──────────▶  │  floaterr-manager  (node, port 8250)     │
                        │  catalog · provisioning · deploy · mods  │
                        └───┬───────────────┬──────────────────┬───┘
                            │ docker.sock   │ HTTP (floaterr_net)
                            │               │                  │
              ┌─────────────▼──┐   ┌────────▼────────┐  ┌──────▼──────────┐
              │ docker engine  │   │ floaterr-rust-1 │  │ floaterr-vr-1   │
              │                │   │  runtime:linux  │  │  runtime:wine   │
              └────────────────┘   │  ├ agent :8300  │  │  ├ agent :8300  │
                                   │  └ RustDedicated│  │  └ VRisingServer│
                                   └─────────────────┘  └─────────────────┘
                            │
                   ┌────────▼─────────┐
                   │ floaterr-steam   │  DepotDownloader + steamcmd
                   │ (sidecar)        │  holds ONE Steam session for
                   └──────────────────┘  Workshop + non-anon installs
```

* **Manager** — the only thing with the Docker socket. Owns `catalog/`,
  `data/servers.json`, the deploy pipeline, and the UI.
* **Runtime images** — two, and only two. `floaterr/runtime:linux` and
  `floaterr/runtime:wine`. Neither knows what game it is running; both mount the
  game's JSON at `/floaterr/game.json`.
* **Agent** — a small Node process that is PID 1 in every game container. It
  installs the game, renders config files, launches and supervises the game
  process, polls players, and answers the manager over HTTP.
* **Steam agent** — a sidecar owning `/steam-session`. Signing in once (QR scan
  with the Steam mobile app) enables Workshop downloads for *every* server and
  installs of server builds that Steam does not hand out anonymously.

All containers join the external Docker network `floaterr_net`, so the manager
reaches an agent as `http://floaterr-<serverid>:8300` — no host port per server.

---

## 3. The game definition

One file per game in `catalog/`. `catalog/_schema.json` is the JSON Schema.
Abridged example:

```jsonc
{
  "id": "valheim",
  "name": "Valheim",
  "confidence": "verified",
  "steam": { "serverAppId": 896660, "platform": "linux", "auth": "anonymous" },
  "runtime": {
    "kind": "linux",
    "executable": "valheim_server.x86_64",
    "args": ["-nographics", "-batchmode", "-name", "{{SERVER_NAME}}",
             "-port", "{{GAME_PORT}}", "-world", "{{WORLD_NAME}}"],
    "stopSignal": "SIGINT",          // Valheim only flushes the world on SIGINT
    "stopGraceSeconds": 120
  },
  "ports": [{ "name": "game", "container": 2456, "proto": "udp", "env": "GAME_PORT" }],
  "control": { "type": "a2s", "port": "query", "capabilities": ["info", "players"] },
  "settings": [ /* typed, grouped, each targeting an arg / env / config file */ ],
  "mods": { "platform": "thunderstore", "installPath": "BepInEx/plugins" },
  "data": { "root": "/gamedata", "backupPaths": ["save"] }
}
```

### Why a `confidence` field

Steam app-IDs, executable paths and stop-signal quirks are exactly the kind of
detail that is easy to get subtly wrong and painful to debug at 2am. Every game
def carries `confidence`:

* `verified` — someone has actually booted this def.
* `probable` — app-ID and paths from documentation, not yet booted here.
* `unverified` — needs confirmation before you trust it.

`tools/verify-catalog.js` hits Steam's public API for every def and reports
whether the app-ID resolves and what Steam calls it, so the flag can be raised
on evidence rather than optimism. The UI shows the badge on the game card.

### Setting targets

A setting declares where its value ends up. This is what lets one engine
configure games as different as Rust (CLI flags) and Palworld (a single
`OptionSettings=(...)` INI line):

| `target` | Result |
|---|---|
| `env` | plain container environment variable |
| `arg` | substituted into `runtime.args` via `{{KEY}}` |
| `flag` | appended as `+key value` / `-key value` per `flagStyle` |
| `file:<id>` | written into the config file with that id, using its `format` |

Formats supported by `shared/configwriter.js`: `ue-ini` (Palworld's
`OptionSettings=(a=1,b=2)`), `ini`, `kv` (`key=value`), `json`, `yaml`, `xml`.

---

## 4. Control adapters

Player lists, chat announcements and clean saves are the operations the deploy
pipeline needs, and every game does them differently. `shared/adapters/`
provides one interface with five implementations:

| adapter | protocol | games |
|---|---|---|
| `rest-palworld` | HTTP + basic auth | Palworld |
| `source-rcon` | Valve RCON over TCP | ARK, Conan, 7DTD, Sons of the Forest, Icarus, Soulmask |
| `rcon-ws` | Rust's WebSocket RCON (JSON) | Rust |
| `telnet` | line protocol | Empyrion, 7DTD (alt) |
| `a2s` | Steam A2S_INFO / A2S_PLAYER over UDP | Valheim, V Rising, anything else — read-only fallback |
| `none` | — | games with no remote control |

Each adapter advertises `capabilities`. The deploy pipeline is capability-driven:
it announces a countdown *only* if the adapter can `announce`, saves *only* if it
can `save`, and otherwise records a step saying so instead of failing. That is
what lets one pipeline serve every game.

### Adapters never needed the agent

This turned out to be the most valuable property in the whole design, and it was
not planned. An adapter takes a host, a port and a password — nothing else. It
does not care whether a Floaterr agent is running, or even whether Floaterr
created the container.

So when adoption arrived (§7), live player lists, announcements and clean saves
came with it for free: the manager simply points the same adapter at the
container's *published* port instead of asking an agent. The only things
genuinely lost without an agent are the ones that touch the container's
filesystem — backups, mod installs, config-file editing — and those throw a 501
that says exactly that.

The one wrinkle: an adopted or repo container is on its own Docker network, so
the manager reaches it via the host's published port (`FLOATERR_HOST_ADDRESS`,
default `host.docker.internal` with a `host-gateway` entry). Port *roles* are
therefore resolved from the live container, never from the game def's defaults —
a long-running server has usually been moved off them.

---

## 5. Deploy pipeline (generalised)

Unchanged in spirit from palworld-manager, but every step is now conditional on
adapter capability:

1. validate the submitted settings against the game def's typed schema
2. `announce` a countdown — *skipped, with a note, if unsupported*
3. `save` the world — *skipped, with a note, if unsupported*
4. rewrite the stack's `docker-compose.yml` (timestamped backup kept)
5. sync `ports:` mappings if any port setting changed
6. `docker compose up -d` (graceful recreate)
7. wait for the agent to report `running` + the game to answer its control port
8. verify applied settings against what the game reports back
9. optional completion announcement

---

## 6. Steam authentication

One identity, manager-level, stored in the `floaterr-steam` sidecar's volume.
It buys three things:

1. **Workshop mod downloads** for any game, via DepotDownloader.
2. **Non-anonymous server installs.** Some dedicated servers are not available
   to `login anonymous`; those defs set `steam.auth: "account"` and the install
   runs through the sidecar instead.
3. **Ownership checks** — the UI can warn "this account doesn't own X" before
   you wait ten minutes for a download to fail.

Sign-in is QR-based (`DepotDownloader -qr`): the user scans with the Steam
mobile app and no password is ever typed into Floaterr. The refresh token lives
in a manager-owned volume, so recreating a game container never loses the
session — a real bug in the per-server Palworld design.

> Steam credentials give access to the account's whole library. Floaterr stores
> the session in a 0600 file in its own volume and never writes it into a game
> stack's compose file. Use a Steam account you are comfortable dedicating to
> this, and note that some games' EULAs restrict server hosting — that is on the
> operator, not the tool.

---

## 7. Adopting existing containers

Floaterr is normally installed onto a host that is **already** running game
servers. A manager that ignored them until you tore them down and redeployed
would be worse than useless — it would be actively insulting to the person who
built the thing that is currently working.

So the manager scans the Docker host and scores each container against a
`detect` block in each game def (image-name substrings, characteristic env vars,
ports, mount destinations). Matches are offered for adoption; the operator
confirms the game and the id.

Two rules learned by running it against a real host:

* **One weak signal is not evidence.** The image name alone scores 50, which was
  enough for `palworld-manager` — a *web UI*, not a game server — to be offered
  as a Palworld server. A match now needs two independent signals or a very high
  total.
* **Never destroy what you did not create.** Removing an adopted server only
  unregisters it. No `compose down`, no volume deletion. The container keeps
  running.

The capability reduction is *computed per server*, not assumed: whether the
control port is actually published, whether the compose file is readable from
inside the manager. Those land on the server's page as plain sentences, because
the failure mode to avoid is someone clicking a button that silently does
nothing.

---

## 8. Deploying from a repository

The catalog covers games Floaterr knows how to run. This covers the other common
case: someone has already built a good image — often the operator themselves —
and it lives in a repo with its own Dockerfile and compose file.

Floaterr clones, builds and manages the stack, but **never modifies the clone**.
Its opinions live in a separate file merged on top:

```
<stacks>/<id>/repo/                  the clone — pristine, git-pullable forever
<stacks>/<id>/floaterr-override.yml  container name, network, env, ports
```

Three things this forced, all discovered against a real repo:

* **Scope every compose command to one service.** Repos routinely ship more than
  the game — `palworld-docker-wine` also ships its own manager on port 8220,
  which was already taken on the target host. `onlyService` means bringing up a
  game server cannot start a second manager on top of a running one.
* **`!override` for ports, not merge.** Compose appends list entries by default,
  which would double-publish every port the repo declares.
* **Resolve ports after the container exists.** A repo server has no ports at
  registration time — the container is not created until the image is built — so
  the control adapter derives them from the live container instead.

Linking a catalog game is optional and is purely what enables live control: it
tells Floaterr which protocol to speak.

> Building a repository runs its Dockerfile on the host. Only `https://` URLs
> are accepted and URLs carrying credentials are rejected, but this is still the
> same trust boundary as any `docker build` — it is not a sandbox.

---

## 9. UI principles

Three, each from a bug that shipped:

1. **Dark only.** There is no light theme. A `prefers-color-scheme: light`
   branch meant anyone on a light-mode OS got a wall of white on what is
   fundamentally a server console. One palette that ships beats two half-tuned
   ones, and a test fails if a light-mode block reappears.
2. **Never re-render unchanged data.** The dashboard polls, but a poll that
   rebuilds the DOM on a timer reads as constant flicker and throws away scroll
   position and text selection mid-read. The tick compares a signature of the
   payload and only re-renders on a real change; it also skips while a dialog is
   open and never polls a tab holding a form.
3. **The browser bundle is testable, so test it.** A blank UI once shipped with
   every server-side test green — `public/app.js` had unclosed parens and
   nothing ever loaded it. `tools/ui-smoke.js` executes it against an ~80-line
   stub DOM and asserts *rendered output*, so a typo'd view function fails too,
   not just a syntax error.

---

## 10. What is deliberately not here

* **No multi-host orchestration.** Floaterr manages the Docker host it is
  deployed on. Multi-host is a different (much larger) product.
* **No account system.** A single `MANAGER_PASSWORD` basic-auth gate, as in
  palworld-manager. Put it behind a reverse proxy if it faces the internet.
* **No game piracy path.** Every install goes through steamcmd/DepotDownloader
  with a legitimate session.
