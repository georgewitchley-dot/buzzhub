#!/bin/sh
# Start both servers on EMPTY data, waiting for first-run setup (used by tests/contract_seed.py).
# Stops the servers, wipes the Node data dir NODE_DATA (default /tmp/bhe) and the Postgres database
# PGDB (default empty), then starts Node on :8099 and Go on :8097 with the same SETUP_CODE.
. "$(dirname "$0")/servers.sh"
NODE_DATA=${NODE_DATA:-/tmp/bhe}
PGDB=${PGDB:-empty}

stop_servers
build_go
new_dir "$NODE_DATA"
new_db "$PGDB"
start_node "$NODE_DATA"
start_go "$PGDB"
