#!/bin/sh
# Stop the Node and Go servers started by tests/fresh.sh or tests/empty.sh.
. "$(dirname "$0")/servers.sh"
stop_servers
