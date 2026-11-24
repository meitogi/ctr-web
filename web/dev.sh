#!/bin/bash
# web/dev.sh — the one dev entry point (build / dev / prod) of the bare edition : the game as it is,
# Share and the local pads, the page on one port. (Second Lap, built on this repository, has its own.)
#
#   web/dev.sh build [debug|release]    (re)build the game into build-web-<config> ; a page reload
#                                       in a running `dev` picks the new wasm up
#   web/dev.sh dev                      Vite's dev server on the page port : the page's sources with hot
#                                       reload (web/ui, index.html, share/, net/), the
#                                       game from build-web-debug (built first if missing)
#   web/dev.sh prod [debug|release]     the site exactly as web/pages/assemble.sh publishes it,
#                                       served on the page port (release : guard.sh checks it first)
#   Both start a ctr-relay on the relay port with a fresh key and print two ready links : that local relay,
#   and the VPS one with the key from web/.relay-key (gitignored, the VPS's CTR_RELAY_KEY).
#   web/dev.sh phone                    the debug site for a phone on the page port, behind your HTTPS tunnel
#                                       (CTR_PHONE_HOST, default ctr-dev.suuuper.app) : no game
#                                       data served, the measuring panel's reports kept (?measure)
#   web/dev.sh ports [--check|--table]  the ctr rows of the devcontainer's port registry
#                                       (.devcontainer/ports.tsv) ; --check : README's port table
#                                       agrees with them ; --table : that table
#
# The ports : the registry's ctr/page and ctr/relay (25300, 25310 — the defaults when there is no
# registry). A taken port is reported with its holder, never replaced by another.
# From a container, forward both to your machine : VS Code's Ports panel, same local number
# (the devcontainer forwards the registry's pages). Ctrl-C stops what dev / prod started.
# Needs what web/build-web.sh needs (emsdk, cmake), python3, openssl.
set -euo pipefail

tree=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=build-progress.sh
source "$tree/web/build-progress.sh"
DEVCONTAINER=${DEVCONTAINER_DIR:-/workspace/.devcontainer}
REGISTRY="$DEVCONTAINER/ports.tsv"
# a ctr row's port in the registry ; nothing when there is no registry (outside the devcontainer)
registry_port() { [ ! -f "$REGISTRY" ] || awk -F'\t' -v n="$1" '$2 == "ctr" && $3 == n { print $1; exit }' "$REGISTRY"; }
PAGE=$(registry_port page); PAGE=${PAGE:-25300}
RELAY=$(registry_port relay); RELAY=${RELAY:-25310}
# the page's default relay : CTR_RELAY_URL as the build gets it, else web/net/relay-default.js's
DEFAULT_RELAY=${CTR_RELAY_URL:-$(sed -n "s/^export const BUILT_IN_RELAY = '\(.*\)'$/\1/p" "$tree/web/net/relay-default.js")}
[ -n "$DEFAULT_RELAY" ] || { echo "dev.sh: no BUILT_IN_RELAY in web/net/relay-default.js" >&2; exit 1; }
RELAY_KEY_FILE="$tree/web/.relay-key"

usage() { sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; }

config_of() {
  case "${1:-debug}" in debug|release) echo "${1:-debug}" ;; *) usage >&2; exit 2 ;; esac
}

port_free() {
  if ss -ltn | grep -q ":$1 "; then
    echo "dev.sh: port $1 is already taken :" >&2
    if [ -f "$DEVCONTAINER/scripts/port.sh" ]; then bash "$DEVCONTAINER/scripts/port.sh" who "$1" >&2 || true
    else ss -ltnp | grep ":$1 " >&2 || true; fi
    echo "  stop it first (wtf port stop $1 in the devcontainer) : dev.sh takes no other port" >&2
    exit 1
  fi
}

# emsdk's node / npm (Vite), as web/build-web.sh finds them
emsdk_env() {
  local emsdk=${EMSDK:-/workspace/.tmp/emsdk}
  [ -f "$emsdk/emsdk_env.sh" ] || { echo "dev.sh: no emsdk at $emsdk (set EMSDK)" >&2; exit 1; }
  # shellcheck disable=SC1091
  source "$emsdk/emsdk_env.sh" >/dev/null 2>&1
}

cmd_build() {
  local config build
  config=$(config_of "${1:-}")
  build="$tree/build-web-$config"
  echo "== building the $config game in $build (a few minutes the first time)"
  # the CMake cache keeps the options of the last configure : always pass them
  build_with_progress "$build.log" "$tree/web/build-web.sh" "$config" -DCTR_WEB_PRELOAD_DISC=OFF || exit 1
  # the disc the agent-browser bots store in their browser (web/*/bot.sh), linked, never copied
  [ -f "$tree/assets/ctr-u.bin" ] && ln -sf "$tree/assets/ctr-u.bin" "$build/ctr-u.bin"
  # the PAL disc too when kept there (gitignored) : region.suite.mjs drops it from the server
  [ -f "$tree/assets/ctr-pal.bin" ] && ln -sf "$tree/assets/ctr-pal.bin" "$build/ctr-pal.bin"
  return 0
}

servers=()
stop_servers() {
  for pid in "${servers[@]}"; do kill "$pid" 2>/dev/null || true; done
  echo
  echo "dev.sh: stopped"
}

# 60 s : Vite's first start after a container restart re-optimizes its deps (~25 s on a busy machine)
wait_port() {
  for _ in $(seq 1 300); do ss -ltn | grep -q ":$1 " && return 0; sleep 0.2; done
  echo "dev.sh: nothing listens on $1 — $2" >&2
  exit 1
}

# a ctr-relay on the relay port with a fresh key, its log beside the build ; sets relay_key
start_relay() {
  [ -d "$tree/relay/node_modules" ] || (cd "$tree/relay" && npm ci --no-audit --no-fund --loglevel=error)
  relay_key=$(openssl rand -hex 12)
  (cd "$tree/relay" && RELAY_KEY="$relay_key" RELAY_LIVE=1 PORT="$RELAY" exec node relay.js) > "$1.relay.log" 2>&1 &
  servers+=($!)
  wait_port "$RELAY" "the relay did not start (log $1.relay.log)"
}

# the page with each relay and its key in the query (page.js reads relay / rk from it)
print_links() {
  local vps_key=''
  [ -f "$RELAY_KEY_FILE" ] && vps_key=$(tr -d '[:space:]' < "$RELAY_KEY_FILE")
  echo "Ready, local relay : http://localhost:$PAGE/?relay=ws://localhost:$RELAY&rk=$relay_key"
  echo "Ready, public relay : http://localhost:$PAGE/   (the page's default, $DEFAULT_RELAY : no key)"
  # the VPS's private relay, for whoever keeps its key in web/.relay-key
  [ -z "$vps_key" ] || echo "Ready, private relay : http://localhost:$PAGE/?relay=${CTR_PRIVATE_RELAY:-wss://ctr-relay.suuuper.app}&rk=$vps_key"
}

cmd_dev() {
  local build="$tree/build-web-debug" relay_key
  [ $# -eq 0 ] || { usage >&2; exit 2; }
  port_free "$PAGE"
  port_free "$RELAY"
  [ -f "$build/ctr_native.wasm" ] || cmd_build debug
  emsdk_env
  [ -d "$tree/web/ui/node_modules" ] || (cd "$tree/web/ui" && npm ci --no-audit --no-fund --loglevel=error)
  trap stop_servers EXIT INT TERM
  start_relay "$build"
  (cd "$tree/web/ui" && CTR_GAME_DIR="$build" exec node node_modules/vite/bin/vite.js --port "$PAGE" --strictPort --host 127.0.0.1 --clearScreen false) > "$build.vite.log" 2>&1 &
  servers+=($!)
  wait_port "$PAGE" "Vite did not start (log $build.vite.log)"
  cat <<EOF

$(print_links)
  Forward $PAGE and $RELAY (the local relay) in VS Code's Ports panel, same local numbers.
  The page's sources reload as you edit them ; the game : web/dev.sh build in another terminal,
  then reload the page.
  Debug build, from the main menu : Settings › Dev › « Second window » (Share) opens a guest
  beside this window, playing as Bot ; the log and the game state too.
Vite log : $build.vite.log   (Ctrl-C here stops everything)
EOF
  wait
}

cmd_prod() {
  local config build site relay_key
  config=$(config_of "${1:-}")
  build="$tree/build-web-$config"
  site="$build-site"
  port_free "$PAGE"
  port_free "$RELAY"
  # the cmake build also runs vite build into $build/ui : the Svelte production bundle
  cmd_build "$config"
  bash "$tree/web/pages/assemble.sh" "$build" "$site"
  if [ "$config" = release ]; then bash "$tree/web/pages/guard.sh" "$site"; fi
  trap stop_servers EXIT INT TERM
  start_relay "$build"
  python3 "$tree/web/test/player/serve.py" "$site" "$PAGE" > /dev/null 2>&1 &
  servers+=($!)
  wait_port "$PAGE" "the page server did not start"
  cat <<EOF

$(print_links)
  ($config build, the tree assemble.sh publishes : $site)
  Forward $PAGE and $RELAY (the local relay) in VS Code's Ports panel. Ctrl-C here stops both.
EOF
  wait
}

# A phone needs HTTPS (OPFS, the AudioWorklet, install) : the page goes out through the
# developer's frp + Traefik tunnel, opened on the Mac by web/phone-tunnel.sh. The site is the debug build assembled as the published one is,
# guarded with --debug (the debug tools let through, no game data) ; serve.py --phone answers 404
# on the tests' snapshots, saves and replays, and keeps the reports POSTed to /__report.
cmd_phone() {
  local build="$tree/build-web-debug" site="$tree/build-web-debug-site"
  local host=${CTR_PHONE_HOST:-ctr-dev.suuuper.app}
  [ $# -eq 0 ] || { usage >&2; exit 2; }
  port_free "$PAGE"
  cmd_build debug
  bash "$tree/web/pages/assemble.sh" "$build" "$site" > /dev/null
  bash "$tree/web/pages/guard.sh" --debug "$site" > /dev/null
  trap stop_servers EXIT INT TERM
  python3 "$tree/web/test/player/serve.py" --phone "$site" "$PAGE" 2>/dev/null &
  servers+=($!)
  wait_port "$PAGE" "the page server did not start"
  cat <<EOF

On the phone : https://$host/?measure   ($(sed -n 's/.*__CTR_VERSION = "\(.*\)".*/\1/p' "$site/preload-flag.js"), debug)
Each report the phone sends is kept in web/test/player/.reports/ (a line below).

The tunnel (frp + Traefik), in the Mac's Terminal, from the workspace folder :
  bash apps/ctr-web/web/phone-tunnel.sh
It checks the frp files it needs, the page on localhost:$PAGE (VS Code forwards it), the DNS
record and the VPS route, says what is missing, then opens the tunnel until Ctrl-C.
Ctrl-C here stops the server.
EOF
  wait
}

# ---- ports : the ctr rows of the devcontainer's registry, README's table checked against them ----
rows() {
  [ -f "$REGISTRY" ] || { echo "dev.sh: no port registry at $REGISTRY (set DEVCONTAINER_DIR)" >&2; exit 1; }
  awk -F'\t' '$2 == "ctr"' "$REGISTRY"
}
readme_table() {
  echo '| Port | Name | Use |'
  echo '|---|---|---|'
  rows | awk -F'\t' '{ print "| " $1 " | " $3 " | " $4 " |" }'
}

cmd_ports() {
  case "${1:-}" in
    '') rows | awk -F'\t' '{ printf "%-6s %-12s %s\n", $1, $3, $4 }' ;;
    --check)
      local want table
      want=$(readme_table)
      table=$(sed -n '/<!-- ports -->/,/<!-- \/ports -->/p' "$tree/README.md" | grep '^|' || true)
      if [ "$table" = "$want" ]; then echo "PASS README.md port table"
      else echo "FAIL README.md port table (between <!-- ports --> markers) — expected :"; echo "$want"; return 1; fi ;;
    --table) readme_table ;;
    *) usage >&2; exit 2 ;;
  esac
}

case "${1:-}" in
  build) shift; cmd_build "$@" ;;
  dev) shift; cmd_dev "$@" ;;
  prod) shift; cmd_prod "$@" ;;
  phone) shift; cmd_phone "$@" ;;
  ports) shift; cmd_ports "$@" ;;
  -h|--help|help) usage ;;
  *) usage >&2; exit 2 ;;
esac
