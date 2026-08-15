#!/bin/bash
# Floaterr runtime entrypoint.
#
# Deliberately thin: everything game-specific lives in /floaterr/game.json and
# is handled by the Node agent. This script only does the things that must
# happen before Node can be useful — a virtual display and, for the Wine
# variant, a prepared prefix.
set -e

log() { echo "[floaterr-entrypoint] $*"; }

if [ ! -f "${FLOATERR_GAME_FILE:-/floaterr/game.json}" ]; then
  log "FATAL: no game definition at ${FLOATERR_GAME_FILE:-/floaterr/game.json}"
  log "The manager mounts it there. Running this image by hand? Bind-mount a catalog entry:"
  log "  -v \$PWD/catalog/valheim.json:/floaterr/game.json:ro"
  exit 1
fi

# ---------------------------------------------------------------- virtual display
# Headless servers that link against a graphics stack (Unity in particular)
# still want an X display to exist. Xvfb is cheap; start it either way.
if command -v Xvfb >/dev/null 2>&1; then
  if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
    log "starting Xvfb on $DISPLAY"
    Xvfb "$DISPLAY" -ac -nolisten tcp -screen 0 640x480x24 >/dev/null 2>&1 &
    sleep 1
  fi
fi

# ---------------------------------------------------------------- wine prefix
if [ "${FLOATERR_RUNTIME}" = "wine" ]; then
  if [ ! -d "$WINEPREFIX" ]; then
    log "initialising Wine prefix at $WINEPREFIX (first boot only)"
    wineboot --init >/dev/null 2>&1 && wineserver -w
  fi

  # winetricks verbs come from the game def (runtime.winetricks), overridable
  # per server with WINETRICKS_VERBS. Each verb is installed once and stamped,
  # because a winetricks pass costs minutes and must not repeat on every deploy.
  VERBS="${WINETRICKS_VERBS:-$(jq -r '.runtime.winetricks // [] | join(" ")' "${FLOATERR_GAME_FILE:-/floaterr/game.json}")}"
  for verb in $VERBS; do
    stamp="$WINEPREFIX/.floaterr-$verb.done"
    if [ ! -f "$stamp" ]; then
      log "winetricks: installing $verb (one-off, this takes a few minutes)"
      if winetricks --optout -f -q "$verb" >/dev/null 2>&1; then
        touch "$stamp"
        log "winetricks: $verb installed"
      else
        log "winetricks: $verb FAILED — the game may still work; continuing"
      fi
    fi
  done
fi

log "starting agent"
exec node /opt/floaterr/runtime/agent/index.js
