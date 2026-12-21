# Shared helpers for tests/fresh.sh and tests/empty.sh. Source it; don't run it.
#
# Settings (environment, with defaults):
#   NODE_PORT=8099  GO_PORT=8097            ports the contract tests expect (contractlib.py)
#   PGHOST=/tmp  PGPORT=54329  PGUSER=buzzhub   Postgres the Go server and the tests use
#   SETUP_CODE=246810                       first-run setup code (contract_seed.py's default)
#   BH_RUN=/tmp/bh-run                      pid files, server logs and the Go binary
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
NODE_PORT=${NODE_PORT:-8099}
GO_PORT=${GO_PORT:-8097}
export PGHOST=${PGHOST:-/tmp} PGPORT=${PGPORT:-54329} PGUSER=${PGUSER:-buzzhub}
SETUP_CODE=${SETUP_CODE:-246810}
BH_RUN=${BH_RUN:-/tmp/bh-run}
mkdir -p "$BH_RUN"

die() { echo "$(basename "$0"): $*" >&2; exit 1; }

pg_url() { echo "postgres://$PGUSER@localhost:$PGPORT/$1?host=$PGHOST&sslmode=disable"; }

# stop_pid NAME: stop a server this script started earlier (pid file in BH_RUN).
stop_pid() {
  f="$BH_RUN/$1.pid"
  [ -f "$f" ] || return 0
  pid=$(cat "$f"); rm -f "$f"
  kill "$pid" 2>/dev/null || return 0
  i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
  kill -9 "$pid" 2>/dev/null || true
}

stop_servers() { stop_pid node; stop_pid go; }

port_free() { ! curl -s -o /dev/null --max-time 1 "http://localhost:$1/healthz"; }

wait_up() { # wait_up PORT NAME LOG
  i=0
  until curl -sf -o /dev/null "http://localhost:$1/healthz"; do
    i=$((i + 1)); [ $i -lt 200 ] || { tail -20 "$3" >&2; die "$2 did not start on :$1 (log: $3)"; }
    sleep 0.1
  done
}

# start_node DATA_DIR: the Node server on NODE_PORT.
start_node() {
  port_free "$NODE_PORT" || die "something else answers on :$NODE_PORT; stop it first"
  (cd "$ROOT/server" && DATA_DIR="$1" PORT="$NODE_PORT" SETUP_CODE="$SETUP_CODE" NODE_ENV=development \
    exec node src/index.js >"$BH_RUN/node.log" 2>&1) &
  echo $! >"$BH_RUN/node.pid"
  wait_up "$NODE_PORT" node "$BH_RUN/node.log"
}

# build_go: (re)build the Go server; go build's cache makes this quick when nothing changed.
build_go() { (cd "$ROOT/backend" && go build -o "$BH_RUN/buzzhub-go" ./cmd/buzzhub) || die "go build failed"; }

# start_go DATABASE: the Go server on GO_PORT.
start_go() {
  port_free "$GO_PORT" || die "something else answers on :$GO_PORT; stop it first"
  DATABASE_URL=$(pg_url "$1") PORT="$GO_PORT" SETUP_CODE="$SETUP_CODE" \
    STATIC_DIR="$ROOT/client/dist" MIGRATIONS_DIR="$ROOT/backend/migrations" \
    "$BH_RUN/buzzhub-go" >"$BH_RUN/go.log" 2>&1 &
  echo $! >"$BH_RUN/go.pid"
  wait_up "$GO_PORT" go "$BH_RUN/go.log"
}

# new_db NAME: drop and recreate an empty Postgres database.
new_db() {
  pg_isready -q || die "Postgres is not running on $PGHOST:$PGPORT (see tests/README.md)"
  PGOPTIONS="-c client_min_messages=warning" dropdb --if-exists --force "$1"
  createdb "$1"
}

# new_dir DIR: an empty Node data directory.
new_dir() {
  case "$1" in /tmp/*|/var/tmp/*) ;; *) die "refusing to wipe $1 (only /tmp or /var/tmp)";; esac
  rm -rf "$1"; mkdir -p "$1"
}

# api METHOD PATH JSON JAR: one call to the Node server; fails unless it answers 200.
api() {
  code=$(curl -s -o "$BH_RUN/api.out" -w '%{http_code}' -X "$1" "http://localhost:$NODE_PORT$2" \
    -H 'X-BuzzHub: 1' -H 'Content-Type: application/json' -d "$3" -b "$4" -c "$4")
  [ "$code" = 200 ] || die "$1 $2 answered $code: $(cat "$BH_RUN/api.out")"
}
