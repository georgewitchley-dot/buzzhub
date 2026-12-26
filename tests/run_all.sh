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
  if [ "$t" = lane_b13 ] || [ "$t" = lane_b14 ]; then  # both servers send Stripe/Square/PayPal calls to the test's fake payment server (test-only override)
    if [ "$t" = lane_b13 ]; then FPP=${FAKE_PAY_PORT:-18122}; else FPP=${FAKE_PAY_PORT_B14:-18142}; fi
    FP=http://127.0.0.1:$FPP
    BUZZHUB_TEST_PROVIDERS=1 STRIPE_SECRET_KEY=sk_test_fake SQUARE_ACCESS_TOKEN=sq_fake SQUARE_LOCATION_ID=LFAKE SQUARE_ENVIRONMENT=sandbox \
      PAYPAL_CLIENT_ID=pp_fake PAYPAL_CLIENT_SECRET=pp_fake PAYPAL_ENVIRONMENT=sandbox STRIPE_API_BASE=$FP SQUARE_API_BASE=$FP PAYPAL_API_BASE=$FP \
      ./fresh.sh || { echo "$t: setup failed"; continue; }
    echo "$t: $(FAKE_PAY_PORT=$FPP python3 $f 2>&1 | tail -1)"
    continue
  fi
  if [ "$t" = lane_c16 ] || [ "$t" = lane_a17 ] || [ "$t" = lane_b18 ] || [ "$t" = lane_b19 ] || [ "$t" = lane_a18 ] || [ "$t" = lane_c18 ] || [ "$t" = lane_c19 ] || [ "$t" = lane_a19 ] || [ "$t" = lane_c20 ] || [ "$t" = lane_a20 ] || [ "$t" = lane_a21 ] || [ "$t" = lane_c21 ] || [ "$t" = lane_d22 ] || [ "$t" = lane_a22 ]; then  # both servers send every email to the test's fake mail server (test-only override)
    case $t in lane_c16) FMP=${FAKE_MAIL_PORT:-18182};; lane_a17) FMP=${FAKE_MAIL_PORT_A17:-18212};; lane_b18) FMP=${FAKE_MAIL_PORT_B18:-18292};; lane_b19) FMP=${FAKE_MAIL_PORT_B19:-18382};; lane_c18) FMP=${FAKE_MAIL_PORT_C18:-18322};; lane_c19) FMP=${FAKE_MAIL_PORT_C19:-18422};; lane_a19) FMP=${FAKE_MAIL_PORT_A19:-18352};; lane_c20) FMP=${FAKE_MAIL_PORT_C20:-18522};; lane_a20) FMP=${FAKE_MAIL_PORT_A20:-18452};; lane_a21) FMP=${FAKE_MAIL_PORT_A21:-18602};; lane_c21) FMP=${FAKE_MAIL_PORT_C21:-18702};; lane_d22) FMP=${FAKE_MAIL_PORT_D22:-18902};; lane_a22) FMP=${FAKE_MAIL_PORT_A22:-18802};; *) FMP=${FAKE_MAIL_PORT_A18:-18272};; esac
    FPX=""; if [ "$t" = lane_a20 ]; then FPX="STRIPE_SECRET_KEY=sk_test_fake STRIPE_API_BASE=http://127.0.0.1:$FMP"; fi  # lane_a20's fake also answers Stripe Checkout
    env $FPX BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:$FMP ./fresh.sh || { echo "$t: setup failed"; continue; }
    echo "$t: $(FAKE_MAIL_PORT=$FMP python3 $f 2>&1 | tail -1)"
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
