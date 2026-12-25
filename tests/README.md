# Node-vs-Go contract tests

Each `contract_<area>.py` sends the same requests to the Node server (`server/`, port 8099) and the
Go server (`backend/`, port 8097) and checks that the answers match: status codes, JSON fields and
types, error messages, and often the exact values and the rows written. `contractlib.py` and
`tablekit.py` hold the shared helpers.

## What you need

- Node 22 with `server/node_modules` (`cd server && npm install`)
- Go (the version in `backend/go.mod`; module downloads from proxy.golang.org)
- Python 3, `curl`, and the Postgres client tools (`psql`, `createdb`, `dropdb`, `pg_isready`)
- A Postgres 16 server on the socket directory `/tmp`, port `54329`, with a superuser role `buzzhub`
  and no password (local trust). For example, as root:

  ```sh
  PG=/usr/lib/postgresql/16/bin
  mkdir -p /var/tmp/bhpg && chown postgres /var/tmp/bhpg
  su postgres -c "$PG/initdb -D /var/tmp/bhpg/pg -A trust -U postgres"
  su postgres -c "$PG/pg_ctl -D /var/tmp/bhpg/pg -o '-p 54329 -k /tmp -c listen_addresses=' -l /var/tmp/bhpg/log -w start"
  psql -h /tmp -p 54329 -U postgres -c "CREATE ROLE buzzhub LOGIN SUPERUSER"
  # when you are done:
  su postgres -c "$PG/pg_ctl -D /var/tmp/bhpg/pg -w stop"
  ```

Nothing here touches Railway or any live service.

## Running

```sh
tests/run_all.sh              # every area; about 45 minutes
tests/run_all.sh core team    # only these areas
```

It prints one line per file, e.g. `team: 54 passed, 0 failed`. A line with a Python error instead of
the counts means the test stopped early; run that file by hand to see why.

To run one file by hand:

```sh
tests/fresh.sh                # fresh data, both servers started
python3 tests/contract_team.py
tests/stop.sh                 # stop both servers
```

## The scripts

- `fresh.sh` stops both servers and builds new, identical data for them:
  1. Node first-run setup on an empty data dir (`/tmp/bhm`): restaurant with the demo tables and
     menu, owner PIN **8642**, then staff **Ana** with PIN **5791**.
  2. `fresh_data.py` adds a little history through Node's own API: settings (KDS stations
     Kitchen/Grill/Bar, curbside, auto-join tables, online ordering with delivery, a Venmo handle),
     two suppliers and a supplier bill, two ingredients with stock, two customer accounts, paid and
     open register orders (one with an allergy note), an online delivery and pickup order, a seated
     waitlist guest (so a feedback request exists), a second location `uptown`, a free event with a
     ticket, a table QR code and a bar tab.
  3. Node is stopped and `server/scripts/export-to-postgres.js --replace` copies the data into the
     Postgres database `merged` (the same copy used on switch-over day), including the JWT and
     phone-alert secrets, so a session from one server works on the other.
  4. Node starts on :8099 with `DATA_DIR=/tmp/bhm`; Go is built and starts on :8097 with
     `DATABASE_URL` pointing at `merged`.
- `freshkit.py`: tests that read the fresh history call `freshkit.ensure()` first. With `fresh.sh` data it
  does nothing. On two servers that only had first-run setup, each with its own data, it adds staff Ana
  (PIN 5791) and everything in `fresh_data.py` to each server through its own API, so both get the same
  rows and ids. Random tokens (table QR codes, ticket codes, the sign-in secret) then differ between the
  servers, so those tests read the token from each server.
- `empty.sh` starts both servers on empty data (`/tmp/bhe` and database `empty`) with
  `SETUP_CODE=246810`, for `contract_seed.py`, which runs first-run setup on both and compares every
  table. `run_all.sh` runs it for restaurant, cafe and service.
- `stop.sh` stops the servers the scripts started. `run_all.sh` calls it when it ends.
- `servers.sh` holds the shared shell helpers. Ports, Postgres location, setup code and the run
  directory (`/tmp/bh-run`: pid files, `node.log`, `go.log`, `export.log`, `fresh_data.log`) can be
  changed with the variables listed at its top.

Other PINs in the tests (5761–5799) belong to users the tests create themselves with
`POST /api/staff/users`.

`contract_webhooks.py` needs both servers started with the same webhook keys as the test;
`run_all.sh` starts them with `STRIPE_WEBHOOK_SECRET=whsec_ct SQUARE_WEBHOOK_SIGNATURE_KEY=sqk_ct
PUBLIC_URL=http://hook.test` for that file (`fresh.sh` passes the environment on to both servers).

`contract_lane_b13.py` runs a fake Stripe / Square / PayPal on `127.0.0.1:18122` (`FAKE_PAY_PORT`) and
needs both servers started with the TEST-ONLY provider override (`BUZZHUB_TEST_PROVIDERS=1`, test keys,
`SQUARE_ENVIRONMENT=sandbox`, `PAYPAL_ENVIRONMENT=sandbox` and `STRIPE_API_BASE` / `SQUARE_API_BASE` /
`PAYPAL_API_BASE` pointing at it); `run_all.sh` does that for that file. `contract_lane_b14.py` (refunds
that can't go out twice) works the same way with its own fake on `127.0.0.1:18142` (`FAKE_PAY_PORT_B14` in
`run_all.sh`, `FAKE_PAY_PORT` for the file itself). The override is refused (and
logged) on a production or Railway server, with live keys, or for any address other than localhost /
127.0.0.1: see `server/src/fakeproviders.js`.

`contract_lane_c16.py` runs a fake mail server on `127.0.0.1:18182` (`FAKE_MAIL_PORT`) and checks that
emails really go out (the catering quote follow-up, the "How did we do?" email, the review ask, and asking
a supplier about a price rise). Both servers must be started with the TEST-ONLY mail override
`BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18182`; `run_all.sh`
does that for that file. Every email (`emailGuest`) is then posted as JSON (`from`, `to`, `subject`,
`text`, `html`) to `<MAIL_API_BASE>/send` instead of going through SMTP. Same guards as the payment
override: ignored (and logged) without `BUZZHUB_TEST_PROVIDERS=1`, on a production or Railway server,
without a `mk_test_` key, or for any address other than localhost / 127.0.0.1.

`contract_lane_a17.py` uses the same override with its own fake mail server on `127.0.0.1:18212`
(`FAKE_MAIL_PORT`; `run_all.sh` passes `FAKE_MAIL_PORT_A17`): the monthly accountant summary email, and the
sent emails log with the fake answering 500 to check failed emails and "try again".

`contract_lane_b18.py` does the same on `127.0.0.1:18292` (`FAKE_MAIL_PORT`; `run_all.sh` passes
`FAKE_MAIL_PORT_B18`): the guest count in the catering quote email, and the answer to a client's change request.

`contract_lane_a18.py` does the same on `127.0.0.1:18272` (`FAKE_MAIL_PORT`; `run_all.sh` passes `FAKE_MAIL_PORT_A18`):
the supplier order email's "Please deliver by" and the warranty claim reminders to the vendor (a failed send is not
counted).

`contract_lane_c19.py` does the same on `127.0.0.1:18422` (`FAKE_MAIL_PORT`; `run_all.sh` passes `FAKE_MAIL_PORT_C19`):
the supplier order spreadsheet attached to the order email, and the weekly report by email (failed sends tried again,
at most 3 times).

## When a check fails

The Node server is live, so it is the reference: normally the Go side is changed to match. If Node
itself is wrong, fix both servers (CLAUDE.md). The deliberate differences are listed in HANDOFF.md
section 0; don't "fix" those. Never weaken or skip a check to get green.

## Writing a suite: two rules that keep it from failing now and then

- **Cookie jars.** Name jars as you like (`'/tmp/j36b_n'`); `call`, `login` and `tablekit.raw` give each
  run its own copy (`jarpath()`), so two runs of the same suite at the same time don't sign each other
  out. If a suite runs `curl` itself, or copies, reads or removes a jar, pass the path through
  `jarpath(jar)` too.
- **Save times.** A time each server sets when it saves a row (`created_at`, `updated_at`, `at`,
  `sent_at`, ...) is only the same on both servers when the two saves fall in the same second. Compare
  its form, not its value (see "deposits after" in `contract_house.py`). To find such checks, run with
  `CONTRACT_SPLIT_SECONDS=1`: Go then always answers in a later second than Node did just before.
