#!/bin/sh
# Run every Node-vs-Go contract test, each on fresh, identical data (tests/fresh.sh).
# The first-run setup test (seed) runs on empty data for each business type (tests/empty.sh).
# Prints one line per file: "<area>: N passed, M failed". Needs Postgres; see tests/README.md.
# Optional arguments: area names to run only those (e.g. ./run_all.sh core seed).
cd "$(dirname "$0")"
trap './stop.sh' EXIT
for f in contract_*.py; do
  t=${f#contract_}; t=${t%.py}
  if [ $# -gt 0 ]; then case " $* " in *" $t "*) ;; *) continue;; esac; fi
  if [ "$t" = webhooks ]; then  # both servers need the same webhook keys and public URL as the test
    STRIPE_WEBHOOK_SECRET=whsec_ct SQUARE_WEBHOOK_SIGNATURE_KEY=sqk_ct PUBLIC_URL=http://hook.test ./fresh.sh || { echo "$t: setup failed"; continue; }
    echo "$t: $(python3 $f 2>&1 | tail -1)"
    continue
  fi
  if [ "$t" = seed ]; then
    for b in restaurant cafe service; do
      ./empty.sh || { echo "seed $b: setup failed"; continue; }
      echo "seed $b: $(NODE_DATA=/tmp/bhe PGDB=empty BUSINESS_TYPE=$b python3 $f 2>&1 | tail -1)"
    done
    continue
  fi
  ./fresh.sh || { echo "$t: setup failed"; continue; }
  echo "$t: $(python3 $f 2>&1 | tail -1)"
done
