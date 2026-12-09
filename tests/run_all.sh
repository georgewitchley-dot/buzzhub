#!/bin/sh
# Run every Node-vs-Go contract test, each on a fresh copy of the test data (/home/claude/work/fresh.sh).
# The first-run setup test (seed) runs on empty data for each business type (/home/claude/work/empty.sh).
cd "$(dirname "$0")"
for f in contract_*.py; do
  t=${f#contract_}; t=${t%.py}
  if [ "$t" = auth ] || [ "$t" = webhooks ]; then continue; fi
  if [ "$t" = seed ]; then
    for b in restaurant cafe service; do
      /home/claude/work/empty.sh
      echo "seed $b: $(NODE_DATA=/tmp/bhe PGDB=empty BUSINESS_TYPE=$b python3 $f 2>&1 | tail -1)"
    done
    continue
  fi
  /home/claude/work/fresh.sh
  echo "$t: $(python3 $f 2>&1 | tail -1)"
done
