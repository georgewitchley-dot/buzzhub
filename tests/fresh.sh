#!/bin/sh
# Fresh, identical test data for both servers, then start them. tests/run_all.sh calls this before
# every contract file.
#
#   1. Stop the Node and Go servers this script started before.
#   2. Node first-run setup on an empty data dir: restaurant "Contract Cafe" with the demo data,
#      owner PIN 8642, then staff "Ana" with PIN 5791, then a little history from tests/fresh_data.py
#      (orders, customers, a supplier, an event ticket, settings) made through Node's own API.
#   3. Copy that data into Postgres with server/scripts/export-to-postgres.js --replace (the same
#      copy used on switch-over day), so Go starts with the same rows, ids and JWT secret.
#   4. Start Node on :8099 (data dir DATA) and Go on :8097 (database PGDB).
#
# DATA (default /tmp/bhm) and PGDB (default merged) are the defaults in tests/tablekit.py.
# Other settings: see tests/servers.sh.
. "$(dirname "$0")/servers.sh"
DATA=${DATA:-/tmp/bhm}
PGDB=${PGDB:-merged}

stop_servers
build_go
new_dir "$DATA"
new_db "$PGDB"

start_node "$DATA"
JAR="$BH_RUN/fresh.jar"; rm -f "$JAR"
api POST /api/setup "{\"setupCode\":\"$SETUP_CODE\",\"businessName\":\"Contract Cafe\",\"businessType\":\"restaurant\",\"ownerName\":\"Owner\",\"pin\":\"8642\"}" "$JAR"
api POST /api/staff/users '{"name":"Ana","role":"staff","pin":"5791"}' "$JAR"
rm -f "$JAR"
(cd "$ROOT/tests" && NODE="http://localhost:$NODE_PORT" python3 fresh_data.py >"$BH_RUN/fresh_data.log" 2>&1) \
  || { cat "$BH_RUN/fresh_data.log" >&2; die "fresh_data.py failed"; }
stop_pid node   # nothing writes while the data is copied

(cd "$ROOT/server" && DATABASE_URL=$(pg_url "$PGDB") node scripts/export-to-postgres.js --data "$DATA" --replace >"$BH_RUN/export.log" 2>&1) \
  || { cat "$BH_RUN/export.log" >&2; die "export to Postgres failed"; }

start_node "$DATA"
start_go "$PGDB"
