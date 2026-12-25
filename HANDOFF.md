# BuzzHub — Handoff brief for the next AI / developer

Read this first, then `README.md`. Everything you need to continue is in this repo.

## 0. Rebuild in progress: Go + Postgres + React/TypeScript + Docker Compose (decided 2026-11-23)
The owner asked to rebuild BuzzHub on a Go backend, a React + TypeScript front end and Postgres, all in Docker with a compose file. It should run locally with `docker compose up`, and on Railway as the same container with Railway Postgres. The current Node/SQLite app stays live on Railway until the Go version matches it, then traffic switches over.

Approach: **keep the API contract identical** (same routes, JSON shapes, cookies, headers and Socket.IO events), so the React client works against either backend. Each area is moved by running the existing tests and crawls against both backends.

Status:
- [x] Stage 1: front end is TypeScript (`client/tsconfig.json`; `npm run build` runs `tsc` first). The API client, toasts, modal and app context are typed. Page props are loosely typed for now (`?: any`) and get tightened as each area moves to Go.
- [x] Postgres schema: `backend/migrations/0001_schema.sql`, generated from the SQLite schema with every migration applied (121 tables, 24 indexes). It loads into Postgres 16 and all test data copies in.
  - Timestamps stay as UTC text so JSON is unchanged.
  - Foreign keys aren't added yet.
  - After copying data, reset each identity sequence (`setval`).
- [x] Go server skeleton (built-in library only): `backend/` with health check, front-end serving, security headers and graceful shutdown; `go test` passes. `Dockerfile.go` (Node build, then Go build, then a small Alpine runtime as a non-root user) and `docker-compose.yml` (app + postgres:16 + volume) are in place.
  - The Dockerfile is named `Dockerfile.go` on purpose: Railway would use a root `Dockerfile` automatically and replace the live Node app. Rename it on switch-over day.
  - Docker itself couldn't be run in Claude's workspace (no daemon).
- [x] Go backend: database and sign-in (2026-11-23).
  - `internal/store`: pgx pool, one schema per location (`public` for main, `loc_<slug>` for the others). Migrations in `backend/migrations/*.sql` are applied per schema under an advisory lock and tracked in `schema_migrations`. Each request is one transaction with `search_path` and `buzzhub.tz` set. Settings defaults are shared with Node via `internal/store/defaults.json` (220 keys, exported from db.js). `localdate()`/`localtoday()` SQL functions are in 0002.
  - `internal/auth`: bcrypt PINs (accepts Node's hashes), the same weak-PIN rules, per-IP escalating lockout, and HS256 JWT sessions with the same claims and cookie. **Node and Go sessions work in both directions.**
  - Routes so far: `/healthz`, `GET /api/setup/status`, `POST /api/setup` (no demo data yet), `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/public/business`, `GET /api/public/logo`, `GET /api/staff/settings`. Every other `/api` path returns 501.
  - CSRF header check, auth (15/min) and public (240/min) rate limits, first proxy hop trusted.
  - Two-step codes and device approval are **not ported yet**. Go login fails closed (503) when they could apply.
  - Tests: `go test ./...`, plus `tests/contract_auth.py`, which runs the same requests against Node (:8099) and Go (:8097) and compares them (18 checks pass).
  - After copying SQLite data into Postgres, reset identity sequences (see the DO block in the contract notes) before inserting.
- [x] Foundation for every module (2026-11-23):
  - `internal/store/sql.go` + `migrations/0003_sqlite_compat.sql`: Node's SQLite-dialect SQL runs on Postgres nearly unchanged (`?`, `datetime()`, `date()`, `julianday`, `strftime`, `group_concat`, `INSERT OR IGNORE/REPLACE`, LIKE → ILIKE). Rows come back loosely typed like SQLite.
  - `internal/valid`: a zod-compatible validator with zod v4's exact error messages (tested against zod).
  - Live updates: Socket.IO v4 (`realtime.go`) with the same location-prefixed rooms and events. Events go out after the transaction commits; responses are buffered until commit.
  - Phone alerts (web push, reusing the existing VAPID keys) and SMTP email (`notify.go`); QR codes as SVG (`qr.go`).
  - guard.js fully ported (`guard.go`): two-step codes (same sealed secrets), recovery codes, device approval, manager approvals, refunds, security alerts. The temporary 503 login block is gone.
  - Settings PUT with all 209 fields and rules (`settings.go`).
  - All of index.js (`core_routes.go`, `guests.go`, `orders.go`): guest pages, waitlist/buzzer, heads-ups, pre-orders, tables, menu, register orders/pay/void, users, audit, customer accounts, bookings, reminders.
  - Modules register themselves (`module.go`); cross-module hooks use `a.G["<same name as Node's G.x>"]`; timers use `a.every`. How-to: `backend/PORTING.md`.
  - `tests/contractlib.py` + `tests/contract_core.py` (44 checks pass, Node vs Go).
- [x] Data migration: `server/scripts/export-to-postgres.js` copies every location's SQLite file into Postgres (schemas, rows, sequences, JWT + VAPID secrets). Runs from the Node service, which has the data volume.
- [x] All 41 Node modules ported (2026-12-09), by 10 parallel agents in git worktrees, then merged. Every one of Node's 617 API routes is answered by Go. `tests/run_all.sh` runs 40 Node-vs-Go contract test files, each on fresh data (2,953 checks, all passing), including first-run setup with demo data for restaurant, cafe and service.
  - Cross-module hooks keep Node's names in `a.G`; payment hooks are `payHooks.<kind>`. Intended double registrations: `memberDiscount` (owner.go wraps club.go) and `onBookingCheckin` (station.go wraps pro.go); file-name order sets who registers first.
  - Known differences are deliberate: Go rolls back a whole request on error (Node sometimes kept partial writes); a few `ORDER BY`s got tie-breakers; renewals run hourly without Node's extra run 20 s after start-up.
  - Small JS-style helpers (dayBounds, Number(), ordered JSON, Stripe client) are duplicated with module prefixes; a later clean-up can move them into a shared file.
  - The data scripts for `run_all.sh` are committed (2026-12-21): `tests/fresh.sh` (Node first-run setup, `tests/fresh_data.py`, export into Postgres, start both servers), `tests/empty.sh`, `tests/stop.sh`. How to run: `tests/README.md`. All 68 files pass (seed runs three times), auth and webhooks included.
- [ ] Switch-over: Railway Postgres, run the export, rename `Dockerfile.go` → `Dockerfile`, deploy, verify, keep the Node service for rollback.

Go module downloads: the owner allowed proxy.golang.org and sum.golang.org on 2026-11-23. Downloads work with checksum verification on. If they fail in a new session, check those two hosts are still allowed (claude.ai → Settings → Capabilities).

## 1. What the owner asked for
"A badass POS command center and a table-buzzing app for any business I plug it into, with security on both the app and the command center, PIN login for the command center, and neat features." Use GSAP, Lenis and React Bits, keep it in a GitHub repo, and host it on Railway.

## 2. Current status (2026-11-21, round 11 deployed)
| Item | Status |
|---|---|
| App code (server + client) | ✅ Done, builds cleanly, end-to-end browser test passed |
| Git history | ✅ Local commits on `main` (this zip includes the `.git` folder) |
| GitHub repo | ❌ **Not pushed.** Target: `georgewitchley-dot/buzzhub` (private, should be empty). The previous AI session couldn't reach it because of GitHub app permissions. |
| Railway project | ✅ Created and configured, ⏳ **waiting for a source repo** |
| Live URL | https://buzzhub-web-production.up.railway.app (returns nothing until deployed) |

### Railway details
- Project **buzzhub**: `2ad22ef6-44c0-4c61-b856-8142f89898f4`, environment `production` (`7de7b4f2-4cd3-499a-8b62-2bbe5ccc8955`)
- Service **buzzhub-web**: `109e58b7-8b9e-4426-b879-ea93a7112c6a`. Domain is set, target port 8080.
- Volume **buzzhub-data** (`de4b2686-4c1e-4288-bf26-de10585016c8`) mounted at `/data`
- Variables already set: `NODE_ENV=production`, `PORT=8080`, `DATA_DIR=/data`, `JWT_SECRET` (random, 96 hex chars), `SETUP_CODE` (6 digits; the owner has it, or read it in Railway → Variables), `PUBLIC_URL=https://buzzhub-web-production.up.railway.app`
- `railway.json` sets the build (`npm run build`), start (`npm start`) and the `/healthz` health check.
- Not set yet: `WATCHKEEL_LINK_KEY` (optional). Set it to a long random value and paste the same key into the BuzzHub card in Watchkeel to link the Command Center (`/command/`). Without it the link addresses return 404.

## 3. Your next steps
1. Push this repo to GitHub:
   ```bash
   git remote add origin https://github.com/georgewitchley-dot/buzzhub.git   # or any repo the owner picks
   git push -u origin main
   ```
2. Connect the Railway service `buzzhub-web` to that repo (branch `main`). In the dashboard: Service → Settings → Source → Connect Repo. Railway's own GitHub app must be allowed to see the repo.
3. Watch the deploy logs. `better-sqlite3` compiles or downloads a native binary, which works on Railway's default Node builder. Root `npm install` runs a `postinstall` that installs `server/` and `client/`.
4. Open the live URL. The owner enters the setup code, business name, type and an owner PIN.
5. Smoke test: add a guest, scan the QR code on a phone, Buzz, tap "I'm on my way", ring up a sale, take payment, lock, then unlock with the PIN.

## 3b. Features added on 2026-11-20 (round 2)
- No SMS or Twilio (removed). Free Web Push via `web-push` and `client/public/sw.js`. Keys are auto-generated in `DATA_DIR/.vapid.json`.
- Logo upload (`PUT /api/staff/logo`, stored in the `assets` table) and a printable door sign (`PrintSign.jsx`) with the logo centred in a QR code with high error correction.
- Order ahead: `menu_items.guest_orderable`, orders `status='held'` + `source='guest'`. Held orders fire on buzz-with-table or on seat. Settings `preorder_open_minutes` and `heads_up_minutes`, plus automatic "almost ready" alerts.
- Customer accounts (`customers`, cookie `bh_customer`), bookings (`bookings`, times stored as local 'YYYY-MM-DD HH:MM' in the setting `timezone`), reminders, check-in into the queue, staff Bookings page and Customers tab.
- Optional SMTP email alerts (`notify.js`).
- Migrations in `db.js` are idempotent and rebuild `orders` to allow 'held'. Tested against an older database.

## 3c. Round 3 (2026-11-21): all 10 upgrades
New server modules: `ops.js` (kitchen, reports, cash, shifts), `guard.js` (TOTP, devices, approvals, refunds, staff push), `growth.js` (smart waits, loyalty, feedback), `floorpay.js` (floor layout, Stripe Checkout + webhook), `locations.js` (multi-location).
- **Multi-location design:** `db.js` exports `db` as a Proxy to the current location's SQLite file (`DATA_DIR/buzzhub.db` = 'main', `DATA_DIR/locations/<slug>.db` for others), chosen per request by AsyncLocalStorage in `locationMiddleware`. The order is guest/feedback/pay token lookup, then the `X-Location` header, `?l=`, the session `loc` claim, the `bh_loc` cookie, then 'main'. Migrations must use `registerSchema((db) => …)` so they run for every location. Background jobs use `forEachLocation`. Socket.IO rooms are prefixed `<slug>:` via the patched `io.to` / `io.emit`. All JWTs carry `loc`. The same person across locations is linked by `users.hub_key`.
- 'Today' is the business's local day everywhere (SQL `localdate()` / `localtoday()`).

## 3d. Round 4 (2026-11-21): commerce + team
New server modules:
- `commerce.js`: one order builder for every channel (`priceLines`, `insertOrder` with `clientKey` idempotency). It also covers menu options (mod_groups / mod_options / item_mod_groups), inventory (menu_items.stock, stock_moves, auto sold-out), gift cards (gift_cards / gift_txns) and bills with split checks (bills / bill_orders / payments, settled by `settleBill`, Stripe webhook).
  - Channels: online ordering (`/api/o/*`, settings `online_*` and `delivery_*`) and table QR ordering (`tables.qr_token`, `/api/t/:token/*`).
  - Order rule: `prepaid=1` means paid while still cooking. Revenue is `paid_at IS NOT NULL AND status <> 'void'`.
- `team.js`:
  - Promo codes (`promos`, `G.promoDiscount` throws 400 with a readable reason; uses are counted from orders.promo_code).
  - Campaigns (`campaigns`, customers.marketing_opt_in, HMAC unsubscribe link `/api/unsub/:slug/:id/:sig?l=slug`, 12-hour guard overridable with header `X-Confirm-Repeat: 1`).
  - Tip pool (users.tip_points, `tip_payouts`; payouts never overlap).
  - Staffing forecast (`/staff/forecast`: 8 weeks of the same weekday by local hour; Open-Meteo geocoding, forecast and archive with no key; the rain effect is learned when there are at least 3 rainy days, otherwise `forecast_rain_pct`).
- Client: `order-ui.jsx` (ModPicker, useCart, GuestMenu), `offline.js` (register sale queue, synced with idempotent clientKey), service worker app-shell cache `buzzhub-shell-v4`. Pages: `Commerce.jsx` (options, inventory, gift cards, online settings, table QR), `Team.jsx` (marketing, tips, forecast, settings panel), `OrderOnline.jsx` (/order, /t/:token, /gift).
- Fixed: `dayBounds` in ops.js mis-parsed days 1–9 of a month. It now uses formatToParts.

## 3e. Round 5 (2026-11-21): pro features + every way to get paid
New server modules:
- `payments.js`: one pay page (`/pay/:token`, `payments.pay_token`). Every online flow (bill shares, online orders, online gift cards, deposits) inserts a `payments` row and calls `G.startPay(pid, {base, lines, successUrl ({TOKEN} placeholder), cancelUrl})`.
  - Card goes to the Square payment link or Stripe Checkout; it comes back to `/pay/:token?back=1` and is verified with `/verify`.
  - PayPal and Venmo use JS SDK buttons with server-side create and capture.
  - Handles (Zelle, Venmo, Cash App, PayPal.me): `/claim` sets `claimed_at`; staff confirm or reject at `/staff/payments/:id/confirm|reject`. Everything ends in `completePayment`.
  - Refunds go through `G.refundRef('stripe:pi|square:pay|paypal:cap|manual:x')`.
  - Webhooks: `/api/square/webhook` (HMAC of URL+body).
  - Env: `SQUARE_ACCESS_TOKEN`, `SQUARE_LOCATION_ID`, `SQUARE_ENVIRONMENT` (sandbox|production), `SQUARE_WEBHOOK_SIGNATURE_KEY`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_ENVIRONMENT`. Stripe is optional.
- `pro.js`: Stripe Terminal (server-driven) and Square Terminal readers (`sq_` ids), with `terminal_charges` and `G.startReaderCharge`. Also receipts (`orders.receipt_token`, `/api/r/:token`) and booking deposits (bookings.deposit_*; the deposit is credited at check-in as a one-time gift card).
- `crm.js`: customer profiles (customers.tags/notes/birthday), automatic offers (`auto_sends`, one-time promo codes, a daily run after 10am local), and insights (daily owner summary, `insight_alerts`, `/staff/insights/fees` payment cost estimates from setting `fee_rates`).
- `back.js`: ingredients, recipes, ingredient moves through `orderHooks` in commerce.js; suppliers and purchase orders; payroll (`/staff/payroll`, CSV, weekly overtime); overtime and break alerts.
- `delivery.js`: drivers (users.is_driver, orders.driver_id/out_at/delivered_at, driver_pos), Nominatim geocoding, and `deliveryView` shown on the buzzer. Kiosk uses a JWT in the `X-Kiosk` header (secret is jwt+':kiosk', revoked with `kiosk_version`); orders go through `/api/k/*`, and exit needs a manager PIN.
- Cash discount: setting `cash_discount_pct`, applied in `/staff/orders/:id/pay` for cash.
- Client: `pro-ui.jsx`, `i18n.jsx` (en/es), `track.jsx` (Leaflet + OSM tiles), and pages `PayPage`, `Receipt`, `Kiosk`, `Back.jsx` (Insights, Purchasing, Payroll) and `Field.jsx` (Deliveries, customer profile, auto offers, settings panels, payment claims bar, payment costs).

## 3f. Round 6 (2026-11-21)
- `club.js`
  - Memberships: `membership_plans`, `memberships`. Payments use kind 'membership' through `G.payHooks.membership`; there is an hourly renewal job. Member discount at the register goes through `G.memberDiscount` from `customerId` on `POST /staff/orders`.
  - Invoices: `invoices`, `invoice_payments`, public `/api/i/:token`, kind 'invoice'.
  - Wallet: `customers.card_token` and `gift_cards.wallet_token`, public `/api/w/:token`, scan value `BH-C-<token>`, register search at `/staff/customer-search`.
  - Google Wallet needs `GOOGLE_WALLET_ISSUER_ID` plus `GOOGLE_WALLET_SERVICE_ACCOUNT` (JSON). Apple Wallet needs `APPLE_PASS_TYPE_ID`, `APPLE_TEAM_ID`, `APPLE_PASS_CERT`, `APPLE_PASS_KEY`, `APPLE_PASS_KEY_PASSPHRASE` and `APPLE_WWDR_CERT` (PEM, \n escaped), and uses passkit-generator.
  - `completePayment` dispatches `G.payHooks[kind]`.
- `reach.js`
  - menu_items.description/allergens/diet/i18n (es); `menuWithMods` returns them.
  - Accounting: `/staff/accounting?format=quickbooks|xero|csv` (balanced daily journal, `acct_map` setting).
  - Link hub: `/go` is server-rendered with schema.org JSON-LD; `link_hits` tracking; `/staff/links`.
- `people.js`
  - Availability, time_off, shift_swaps and `/staff/me/*` routes; manager approvals; `shiftConflicts` warnings on `POST /staff/schedule`.
  - `/staff/performance`.
  - Chat: `messages`, guest `/api/g/:token/messages`, staff `/staff/chats` and `/staff/guests/:id/messages`, socket `chat` / `chat:new`.
- orders.customer_id and orders.allergy_note; the kitchen shows allergies, including the customer's allergy tags.
- Client: `Club.jsx`, `Reach.jsx`, `People.jsx`; `GuestMenu` takes `lang` and `viewOnly`.
- `/healthz` is now registered before the static fallback.

## 3g. Round 7 (2026-11-21)
Server: `server/src/extras.js` (lobby screen, add-on pairs, referrals, recovery, menu sync) and `server/src/house.js` (checklists + temperature logs, event tickets, bank deposits, menu engineering, prep list). Client: `client/src/pages/House.jsx`; `PairsHint` in `order-ui.jsx`.
- **Lobby screen** `/screen`: manager starts it from Settings; JWT in `localStorage.bh_screen`, sent as `X-Screen` (secret `jwt+':screen'`, revoked by bumping `screen_version`). Polls `/api/screen` every 5 s.
- **Add-ons**: `/api/public/pairs` = item → top co-ordered items over 60 days (`upsell_enabled`). Shown in the register cart, online order and kiosk.
- **Referrals (OPTIONAL, off by default: `referral_enabled='0'`)**: `customers.ref_code/referred_by/referral_rewarded`. `/account?ref=CODE` sends `ref` on sign-up; a 30-min job issues two single-use THANKS- codes once the friend has a visit.
- **Recovery**: feedback at or below `recovery_max_rating` creates a single-use SORRY- code, shown on the thank-you page, pushed and emailed; `recoveries` table tracks came-back.
- **Menu sync**: `POST /staff/menu/sync` (owner) matches items by name across locations via `runIn`.
- **Checklists/temps**: `checklist_templates`, `checklist_runs` (done JSON per item), `temp_units`, `temp_logs`; out-of-range requires a corrective action and alerts managers; 10-min job alerts overdue lists once a day (`house_alerts`). `/staff/inspection-log` feeds a printable report.
- **Events**: `events`, `tickets` (code, qty, status). Public `/events`, ticket `/ticket/:code` (API `/api/e/:code`, added to `resolveSlug`). Paid tickets use pay kind `ticket` → `h.payHooks.ticket`. Pending holds expire after 45 min. Staff page path is `/ticketing` (public `/events` owns that path).
- **Bank deposits**: `bank_deposits`; expected = `dailyBooks` by method group (cash/card/app) minus cash tip payouts; fees estimated from `fee_rates`. Import pulls Stripe payouts and Square payouts (`h.squareGet`).
- **Menu engineering**: `menuEngineering(days)`; popularity line 70% of equal share, margin vs weighted average; recipe cost or `food_cost_target` estimate. Tab in Purchasing.
- **Prep list**: same weekday over 8 weeks × (1 + `prep_buffer_pct`), ingredient needs via recipes vs stock.

## 3h. Round 8 (2026-11-21)
Server: `server/src/plus.js`. Client: `client/src/pages/Plus.jsx`; `ComboPicker`, `PriceTag`, `useCombos` in `order-ui.jsx`. House accounts were skipped by the owner.
- **Pricing hook**: `commerce.js` exports `menuHooks = { adjust: [], combo }`. `menuWithMods` runs every `adjust` function, so happy hour (`price_rules`, local time window, may cross midnight) and daily specials (`specials` by date or weekday, optional price, `menu_items.special_only`) change prices everywhere orders are priced. Items carry `regularCents`, `deal`, `special`. Admin `/staff/menu` stays raw.
- **Combos**: `combos` (slots JSON of itemIds/categories). `lineSchema` now accepts `{comboId, picks:[{itemId, mods}]}` and `course`. `menuHooks.combo` expands a combo into one order_item per pick, splitting the combo price by regular price; paid options add on top. Kiosk now uses the shared `lineSchema`.
- **Course firing**: `order_items.course` (1 now, 2+ held) and `fired_at`. Register "hold" checkbox; kitchen shows held items and a Fire button → `POST /staff/orders/:id/fire-course` (the old `/fire` is the pre-order start).
- **Customer display**: `/display`, JWT in `localStorage.bh_display_token` sent as `X-Display` (secret `jwt+':display'`, `display_version`). The register pairs by 4-digit code (`localStorage.bh_display`) and pushes state to `/staff/display/push`; the display long-polls `/api/display?v=`. Tip taps go to `/api/display/tip` → socket `display:tip` → PayModal.
- **Recipe cards**: `menu_items.build_steps`, photo in `assets` key `item:<id>`; `/staff/menu/:id/card`. **Training**: `training_modules`, `training_progress` (read, signed_by); managers can't sign themselves off (owners can).
- **Price watch**: `ingredient_costs` history, scanned every minute and on page load; alerts at `price_watch_pct`.
- **Table timers**: `table_long_minutes`, `kitchen_slow_minutes`; once-only alerts in `plus_alerts`; floor outlines long tables.
- **Goals and contests**: `sales_goals` (JSON of 7 cents values, Sun..Sat), `contests` ranked by `orders.created_by`.

## 3i. Round 9 (2026-11-21)
Server: `server/src/more.js`. Client: `client/src/pages/More.jsx`. House accounts are still not built (owner skipped them twice).
- **Menu schedules**: `menu_schedules`; a `menuHooks.adjust` filter hides items on a schedule outside its window (items on no schedule always show). Deals → Menu times.
- **Kitchen stations**: settings `kitchen_stations` (JSON list) and `station_map` (category → station). The kitchen query now returns `category` and `done_at`. A station screen bumps its items with `POST /staff/kitchen/:id/station`; when nothing is left the client calls `/orders/:id/ready`.
- **Gift bonuses**: `gift_promos`; `h.giftBonus` runs after staff and online gift sales (not comps or deposits) and issues a `source='bonus'` card with `gift_cards.valid_from/valid_until`; `h.giftUsable` blocks redemption outside that window.
- **Punch cards**: `punch_plans`, `punch_cards`, `punch_uses`. Sold at the register as a paid order with a null item line, or online (pay kind `punch`). Each use adds the eligible item's price to `orders.discount_cents` and recomputes tax.
- **Scheduled orders**: checkout accepts `scheduledFor` (local 'YYYY-MM-DD HH:MM'), checked by `h.checkSchedule`; the order is `held` with `orders.scheduled_for` and `sched_pay`. A one-minute job sends it to the kitchen `online_prep_minutes` before the time; unpaid pay-now holds are voided after 2 hours.
- **Live labor**: `/staff/labor-now` (open shifts × hourly rate vs paid sales), `labor_target_pct`, hourly alert when well over target.
- **Reservation timeline**: `bookings.table_id`, `duration_minutes` (default `booking_duration_minutes`); `PUT /staff/bookings/:id/place` with clash and seat checks (`force` to override).
- **Waste**: `waste_log`; logging deducts item stock and recipe ingredients (or the ingredient) and costs it.
- **Labels**: `menu_items.shelf_days` (default `label_shelf_days`); printed client-side with print CSS for 2×1, 4×2 and a 30-up letter sheet.

## 3j. Round 10 (2026-11-21)
Server: `server/src/owner.js`. Client: `client/src/pages/Owner.jsx`; dictionaries in `client/src/i18n.jsx` (ES, FR, ZH, VI). Pay by bank (ACH) is discussed but NOT built: offered to the owner as an option for large amounts.
- **Order again**: online checkout links `orders.customer_id` (`h.linkOrderCustomer`); order_items `mods` JSON now include option `id`; `/api/c/orders`; the account stores `bh_reorder` and `/order` re-adds still-valid lines (`useReorder`).
- **Tip-outs**: `users.tip_role`, setting `tipout_rules` [{from,to,pct,base:'sales'|'tips'}]; `/staff/tipouts` report (shares by hours). Separate from the hours×points tip pool.
- **Calories**: `ingredients.kcal` (per unit), `menu_items.calories` (override); a `menuHooks.adjust` adds `calories` when `show_calories='1'`.
- **Log book**: `log_entries`, `log_reads`; must-read notes show a banner (`/staff/logbook/unread`) until opened.
- **Equipment**: `equipment`, `equipment_events` (issue → open until a repair/service); daily due/overdue alert.
- **Auto reorder**: `autoReorder()` drafts POs (auto=1) for low ingredients with a supplier and no open PO; job every 2h when `auto_reorder='1'`, or the "Make orders for low stock" button.
- **Loyalty tiers**: setting `loyalty_tiers` [{name,minCents,pct,perk}], 365-day spend by `orders.customer_id`; wraps `h.memberDiscount` (better of membership or tier).
- **Call server**: `POST /api/t/:token/call` (server|check|water|help) → `table_calls`, push to the table's `server_id` (or everyone); banner with "on it" ack; auto-clears after 30 min. Setting `table_calls`.
- **Weekly report**: `weeklyReport(monday)`; Monday job at `weekly_report_hour` emails `report_email` (comma list) and pushes owners. `/report` page.
- **Languages**: setting `languages` (JSON, must include en); `/api/public/langs`; LangSwitch becomes a select with 3+; menu item `i18n` supports es/fr/zh/vi.
- **Supplier bills**: `supplier_bills`, `bill_payments` (partial payments, cash ones leave the drawer), `suppliers.terms_days`, photo/PDF in `assets` key `bill:<id>`; aging buckets, unbilled received POs, CSV, due-in-3-days owner alert. Route prefix is `/staff/supplier-bills` (`/staff/bills` is split checks).

## 3k. Round 11 (2026-11-21)
Server: `server/src/smart.js`. Client: `client/src/pages/Smart.jsx`.
- **Pay by bank**: Stripe Checkout with `payment_method_types[0]=us_bank_account` via `POST /api/pay/:token/bank`, offered by `h.bankOption` only for kinds invoice/ticket/deposit at or above `pay_bank_min_cents` when `pay_bank_enabled='1'` and Stripe is connected. Returning sessions that are complete but unpaid set `payments.bank_status='processing'`; the Stripe webhook now handles `checkout.session.async_payment_succeeded` (completes) and `..._failed` (`h.bankFailed`, alerts). Square ACH is not wired (Square only offers it on its own invoices/links).
- **Dish photos**: reuses the recipe-card photo (`assets` `item:<id>`), public `/api/public/item-photo/:id` when `menu_photos='1'` and `menu_items.show_photo=1`; a menu hook adds `photo`.
- **Online catering**: `catering_packages`; public `/catering-order` → `POST /api/public/catering` creates an invoice (`source='online'`, status sent, deposit `catering_deposit_pct`) and returns the `/i/:token` link. Lead time `catering_lead_hours`.
- **Auto schedule**: `proposeSchedule(weekStart)` layers shifts from 8-week same-weekday sales ÷ `staff_sales_per_hour_cents`, assigns staff by availability, time off and weekly hours (≤ `ot_weekly_hours`); `POST /staff/schedule/auto` inserts the kept shifts.
- **Barcode counts**: `ingredients.barcode`; `/count` uses `BarcodeDetector` (camera) or keyboard-wedge scanners; unknown codes can be linked to an ingredient.
- **Cook timers**: `menu_items.cook_minutes` (set on the recipe card); kitchen tickets show "start in N min" so items finish together.
- **Supplier prices**: `ingredient_prices` (learned from received POs and typed quotes); `/staff/price-compare` with monthly savings and one-tap switch.
- **Bills in accounting**: `apJournal()` adds bill (Dr expense / Cr AP) and payment (Dr AP / Cr bank or cash) journals to the QuickBooks and Xero exports when `bills=1`. Account names come from `acct_map` (keys ap, bank, cash, food, drinks, supplies, equipment, rent, utilities, services, other).
- **Review themes**: keyword groups over feedback comments (praise 4–5★, complaints 1–2★) on the Feedback page.
- **Safe log (optional, `safe_log_enabled='0'` by default)**: `safe_log` counts/drops/bank runs/adjustments; `safe_two_person` requires a different user's PIN (rate-limited with the login lockout); drops also leave the open cash drawer; owner alert when a count is off by $1+.

## 3l. Round 12 (2026-11-21)
Server: `server/src/timeclock.js`, `server/src/desk.js`. Client: `client/src/pages/Clock.jsx`, `client/src/pages/Desk.jsx`.
- **Flicker fix**: `Modal` (ui.jsx) keeps `onClose` in a ref so its GSAP/focus effect runs once; parents with ticking clocks no longer re-animate open windows.
- **Trusted-device rate limits**: `isTrustedDevice(req)` skips `apiLimiter`/`publicLimiter` for a valid staff cookie or X-Kiosk / X-Screen / X-Display / X-Clock token (devices in one business share one IP).
- **Time clock screen** `/timeclock`: token from `POST /staff/timeclock/start` (manager) in `localStorage.bh_clock`, sent as `X-Clock`, revoked by `clock_version`. `POST /api/clock/punch {pin, action}` (check → choices → in/out/break_start/break_end) uses the login lockout. Shows who's on with break timers; `clock_message` banner. `shifts.break_started`, `shifts.source`.
- **Who's on** (`GET /staff/whos-on`): Dashboard, Shifts, top-bar chip; managers can start/end breaks and clock people out. **My time card** (`/staff/me/timecard`) on My shifts; phone punching only when `app_punch='1'`.
- **Allergen chart**: `/allergens-chart` (staff, printable) and public `/allergens`.
- **Seating rotation**: `/staff/rotation` → "Seat next" on Waitlist and Floor.
- **Supplier credits**: `supplier_credits`; auto-applied to the open bill for the same PO, else applied manually (bill_payments method `credit`, journal Dr AP / Cr expense).
- **Sales tax report** `/sales-tax` (owner) by month/quarter/year, CSV.
- **Stock transfers**: Purchasing → Transfers; matches ingredients by name at the other location (creates if missing).
- **Certificates** `/certificates`: photo upload, verify, `required_certs`, missing list, alerts 30/7/0 days.
- **Cash flow** `/cash-flow` (owner): `cash_balance_cents`, `fixed_costs`, `payroll_dow`, `payroll_every`.
- **Delivery zones** `/delivery-zones`: Leaflet polygons with fee/minimum; `h.deliveryZone` used at checkout and `/api/o/delivery-quote`; outside all zones = error; no zones = flat fee.
- **Catering follow-up**: day-after email (`catering_followup='1'`) to `/rate/:token`; ratings list on Catering.

## 3m. Round 13 (2026-11-21)
Server: `server/src/kds.js`, `server/src/crew.js`. Client: `client/src/pages/Areas.jsx`, `client/src/pages/Crew.jsx`.
- **Kitchen area screens** `/kds`: device token `X-Kds` (secret `jwt+':kds'`, `kds_version`, area in the token) from `POST /staff/kds/start {area}`, or a signed-in staff member with `?area=`. Areas = `kitchen_stations` + Expo + Packing + All areas. Routing: `menu_items.station` (per-item) → `station_map[category]` → first area (`stationFor`). `POST /api/kds/bump` sets `order_items.done_at` + `done_station`; when every live item is done the order goes ready via `h.markReady` (extracted from `/staff/orders/:id/ready`), unless `kds_expo='1'`, then Expo's `POST /api/kds/complete` finishes and buzzes. Packing (`kds_pack`) lists to-go/delivery orders until `POST /api/kds/packed` (`orders.packed_at`). `/api/kds/recall` undoes. All-day counts per area; `/staff/kds/setup` adds per-area average minutes today. Polls every 4 s.
- **Menu board TV** `/menuboard`: `X-Board` token (`board_version`), `GET /api/menuboard` uses `menuWithMods()` so specials, happy hour, sold-out and photos are live. Settings `board_title`, `board_categories`, `board_cols`, `board_rotate_seconds`, `board_photos`.
- **Overtime guard** (`ot_guard`): `h.punchGuard` blocks a clock-in projected past `ot_weekly_hours` (week so far + today's schedule) unless a different manager's PIN (`managerPin`) approves; lock screen refuses with a message; manager punches self-approve. Errors carry `needsManager` / `overtime`.
- **Phone clock-in by location** (`punch_geofence`, `punch_radius_m`, `biz_lat`, `biz_lng`): `/staff/me/punch` takes `lat/lng/acc` and checks distance (`h.phonePunchCheck`).
- **Punch photos** (`punch_photo`): the time clock sends a 240px JPEG; `punch_photos`, `/staff/punch-photos`, purged after 60 days.
- **Handoff notes** (`handoff_notes`): `handoff_notes` table; written at clock-out on the time clock (`action: note`) or the Overview/Shifts panel; returned on the next clock-in (time clock, lock screen, phone).
- **Payroll files**: `/staff/payroll?format=gusto|adp` via `h.payrollFile`; `users.payroll_id`, `adp_company_code`. Column layouts are generic; check them against the owner's import template.
- **Use first**: `ingredient_lots` (use_by from `ingredients.shelf_days`), created on PO receive (`h.onReceive`) or by hand; used up / thrown out (logs waste, takes stock off); alerts for today/tomorrow.
- **Table turns** `/staff/table-turns`: guests seated→closed with spend, by size, section, day, hour, server; tables over 125% of typical.
- **Private rooms**: `rooms`, `room_bookings`; public `/event-rooms` (`rooms_online`, `rooms_lead_days`), status page `/event-room/:token` (API `/api/v/:token`, added to `resolveSlug`), deposit via pay kind `room`; staff confirm/decline/check in (deposit becomes a one-time gift card)/done; spend toward the minimum counts orders on the room's tables in the time window; Floor banner.

## 3n. Round 14 (2026-11-21)
Server: `server/src/pace.js` plus additions to `kds.js`, `timeclock.js`, `house.js`, `back.js`, `crew.js`. Client: `client/src/pages/Pace.jsx`, `Areas.jsx`.
- **Bump bars** (client only): on `/kds`, keys 1–9 select a ticket, arrows move, Enter/Space runs the ticket's main button, R/Backspace recalls the last finished, A toggles all-day. Most bump bars send these keys.
- **Talking tickets** (client only, per screen `localStorage.bh_kds_speak`): `speechSynthesis` reads new tickets for that area, with allergies.
- **Allergy check** (`kds_allergy_check`): `/api/kds/complete` needs `allergyConfirmed` when the order has an allergy (note or customer allergy tags); `/api/kds/bump` returns `needsAllergyCheck` instead of finishing; `orders.allergy_checked_by` + audit `allergy.check`. With `kds_expo='0'`, any area may call `/complete`.
- **Ticket pacing** (`kds_pacing`): per item `startIn` = fire time + (longest cook on the ticket − this cook), from `menu_items.cook_minutes`.
- **Area lists**: `checklist_templates.area`; `/api/kds` returns that area's lists; `POST /api/kds/list-check` ticks them (by the screen or the signed-in user).
- **Curbside** (`curbside`, `curbside_prompt`): `orders.arrived_at`, `arrival_note`, `handed_at`; guest view `curbside`; `POST /api/g/:token/here`; staff `POST /staff/orders/:id/handed` and `/api/kds/handed` (closes the pickup buzzer); arrivals banner on packing/expo/all screens; socket `security` type `curbside` toasts staff.
- **Kitchen speed** `/staff/kitchen-speed?days=`: sent→ready by hour, day, channel; area and dish times from `order_items.done_at − COALESCE(fired_at, sent_at)`; slowest tickets.
- **Event menus**: `room_bookings.menu` (JSON lines), `fire_time`, `fired_order_id`; `PUT /staff/rooms/bookings/:id/menu`, `POST .../fire` (creates an order, source `event`, on the room's first table); a minute job fires at `fire_time`; `h.eventsToday` feeds a banner on area screens.
- **Break planner** `/staff/break-plan`: on-clock staff without a break, earliest 2 h in, due by `break_after_hours`; picks the quietest 15-minute slots from the same-weekday 8-week sales curve, at most a quarter of the team at once; `break_minutes_planned`.
- **Declared tips** (`declare_tips`): `shifts.declared_tips_cents`, asked at time-clock and phone clock-out (`tipsCents`); `PUT /staff/shifts/:id/declared-tips`; payroll CSV "Cash tips declared", Gusto `cash_tips`, ADP Earnings 4 `CT`.

## 3o. Round 15 (2026-11-21)
Server: `server/src/line.js` plus hooks in `commerce.js` (online quote/pause), `timeclock.js` (pulse, tip-out), `kds.js` (rush, recent items). Client: `client/src/pages/Line.jsx`, `Areas.jsx`.
- **Print at each area** (client): area screen "Print" toggle (`localStorage.bh_kds_print`) prints that area's new tickets with `TicketPrint` + `printPart('printing-ticket')`. Use Chrome `--kiosk-printing` to skip the dialog.
- **Recipe cards on area screens**: `GET /api/kds/card/:id` (+ `/photo?t=<token>` since an <img> can't send headers); the "i" button on each item.
- **86 from the line**: `GET /api/kds/menu`, `POST /api/kds/86 {itemId, out}` sets `menu_items.stock` 0 / NULL, logs a stock move, pushes everyone.
- **Remakes**: `POST /api/kds/remake {orderItemId, qty, reason}` adds a $0 `order_items` row noted `REMAKE: reason` (fired now), reopens a ready order, logs `remakes` (cost from recipe or `food_cost_target`); `/staff/remakes` on the Kitchen speed page. Reasons in `REMAKE_REASONS`.
- **Temps on area screens**: `temp_units.area`; `GET/POST /api/kds/temps` (corrective action required out of range, `by` name stored in the note, managers pushed).
- **Smart pickup times** (`smart_quotes`, `kitchen_parallel`): `quoteMinutes()` from the last 3 hours' ticket average and tickets cooking; replaces `onlineInfo().readyInMinutes`.
- **Rush mode** (`rush_mode` off|auto, `rush_busy_*`, `rush_pause_*`, `rush_extra_minutes`, manual `online_paused_until`): `rushState()` = normal / busy (+minutes) / paused (online checkout refused with a friendly message); `/staff/rush`, `/staff/rush/pause`, `/api/kds/pause`; managers pushed when the level changes; rush bar on Kitchen page and expo/all screens.
- **Shift pulse** (`shift_pulse`, `pulse_anonymous`): `shift_pulse` table; time-clock action `pulse {rating 1–4}` after clock-out; `/staff/pulse`; rating 1 pushes managers.
- **Labor by area**: `users.area`; `/staff/labor-by-area` (owner) = hours and wages per area vs. sales of dishes that area makes (`stationFor`), Front of house vs. all sales.
- **Tip-out at clock-out** (`tipout_at_clockout`): `shiftTipout()` applies `tipout_rules` for the person's `tip_role` to their sales and tips (card tips + declared) for that shift; returned as `tipout` on the clock-out punch.

## 3p. Round 16 (2026-11-21)
Server: `server/src/pass.js` plus hooks in `commerce.js` (seat on lines, slots), `kds.js` (seat, cook, pass, shelf, extra data), `growth.js` (dish ratings), `smart.js` (schedules by area). Client: `client/src/pages/Pass.jsx`, `Areas.jsx`.
- **Seat numbers**: `order_items.seat`; `lineSchema.seat` (1–40); register seat chips for the next items when a table is chosen; shown on tickets, area screens and printed slips.
- **Pass timer** (`pass_alert_minutes`, needs `kds_expo`): order `passSince` = last item done when all are done; expo shows "At the pass Nm", red past the limit; a 30-second job pushes staff once (`orders.pass_alerted`).
- **Screen-to-screen messages**: `kds_messages`; `POST /api/kds/msg {to, body}`, `/api/kds/msg/:id/ack`; quick messages from `kds_quick_messages`; banner with "Got it".
- **Batch timers**: `kds_timers` per area (≤ 8), `POST /api/kds/timers`, `/api/kds/timers/:id/restart|done|stop|delete`; the screen beeps until tapped.
- **Order slots** (`slot_capacity` per 15 min): `h.slotFor(scheduledFor)` picks the first slot with room after the quote (or rejects a full chosen time); `orders.promised_at`; `/api/o/slots`; `onlineInfo().readyInMinutes` uses it.
- **Pickup shelves** (`pickup_shelves` "A1-A6, B1-B6" or a count): packing asks for a free shelf on Bagged (`orders.shelf`), guest page shows it; `/api/kds/shelf`, `/staff/orders/:id/shelf`.
- **On my way**: `POST /api/g/:token/eta {lat,lng}` (needs `biz_lat/biz_lng`) stores `eta_minutes/eta_km`; within 150 m marks arrived; packing/expo banner.
- **Who made it**: area screen cook picker (on-clock staff) → `order_items.done_by`; `/staff/cook-stats` (dishes, average minutes, remakes) on Kitchen speed.
- **Rate each dish** (`dish_ratings`): `/api/f/:token` returns `dishes`; POST accepts `dishes [{name, liked}]` → `dish_ratings`; `/staff/dish-ratings` on Feedback.
- **Schedules by area** (`schedule_by_area`, `area_sales_per_hour_cents`): `proposeSchedule` runs once per area team (`users.area`) on that area's item sales (`h.areaSalesByDow`), plus Front of house; shifts carry `area` into `schedule.role_note`.

## 3q. Round 17 (2026-11-21)
Server: `server/src/run.js` plus hooks in `kds.js` (Runner area, fireIn, makegood flag), `commerce.js` (tabs on table orders, table bills skip tab orders, `business.unitLabel`), `extras.js` (lobby shelf), `delivery.js` (`h.geocode`). Client: `client/src/pages/Run.jsx`.
- **Server order pad** `/pad` (client only): table → seat chips → `GuestMenu` from `/api/o/menu` → `POST /staff/orders` with `seat`/`course`.
- **Auto-fire courses** (`course_gap_minutes`): a 30-second job fires the next held course once every earlier-course item is done and the gap has passed; `h.fireIn` shows "Fires in Nm" on held items.
- **Ingredient 86** (`ingredient_86`): ingredients at stock ≤ 0 86 every active dish in their recipes (`ingredient_86` table), released when restocked; area screens' 86 window has "Out of it / Back in" (`/api/kds/ingredients`, `/api/kds/ingredient-86`, `ingredients.manual_out`, `prev_stock` restores the count).
- **Prep per area**: `/api/kds/prep` filters `prepList()` to the area's dishes and their ingredients; ticks are kept on the device for the day.
- **Runner screen**: area "Runner" lists table orders that are finished (all items done, or ready in the last hour) and not served; items grouped by seat; `POST /api/kds/served` sets `orders.served_at`.
- **Late-ticket make-good** (`makegood_minutes`, `makegood_item_id`, `makegood_pct`): late open orders flagged on expo/all screens and Orders; managers pushed once (`makegood_alerted`); `POST /api/kds/makegood` or `/staff/orders/:id/makegood {kind: item|discount}` adds a $0 dish or a % discount (totals recomputed), notes the order, `makegood_at`.
- **Shelves on lobby screen**: `/api/screen` ready orders include `shelf`.
- **Delivery batching** (`batch_radius_km`, `batch_window_minutes`): `/staff/delivery-batches` geocodes and groups unassigned deliveries (≤ 4, all within the radius, ready within the window); `/staff/delivery-batches/assign` sets one driver.
- **Bar tabs** (`bar_tabs`): `tabs` table; `POST /api/t/:token/tab {name}`, `GET .../tab/:tab`, table orders with `tab` set `orders.tab_id`; closing makes a bill of the tab's unpaid orders (`/api/t/:token/tab/:tab/close`, `/staff/tabs/:id/close`); a sweep closes paid tabs. The client keeps the tab token per table in `localStorage`.
- **Area staffing alerts** (`area_alerts`, `area_alert_high`, `area_alert_quiet_minutes`): `areaLoad()` = waiting items vs. on-clock cooks per area (`users.area`); `/staff/area-load` chips on Kitchen; 5-minute job pushes "needs help" / "is quiet" (once per 45 / 120 minutes, `area_alerts`).

## 3r. Round 18 (2026-11-21)
Server: `server/src/table.js` plus hooks in `run.js` (tab code/members, close with `member`), `commerce.js` (`orders.tab_member`), `kds.js` (timeline, photo check), `index.js` (`/api/c/bookings/:id/late`). Client: `client/src/pages/Table.jsx`, changes in `Run.jsx`, `Areas.jsx`, `PayPhone.jsx`, `Account.jsx`.
- **Split a tab**: each tab gets a 4-letter `tabs.code`; `POST /api/t/:token/tab/join {code, name}`; table orders carry `member` → `orders.tab_member`; tab view lists members; closing with `member` returns that member's `items`, and `/p/:token?items=1,2` opens the pay page on "My items".
- **My tables on the pad**: `/staff/pad/tables` (server section `tables.server_id`, seated minutes, open checks and totals, food ready); pad shows mine first with "Show all".
- **Pay at the table from the pad** (client): `POST /staff/bills {tableId}` → summary; "Took cash" / "Paid on card reader" → `/staff/bills/:id/payments`; or the bill QR for the guest's phone.
- **Area screens offline** (client): last `/api/kds` response cached per area in `localStorage`; network failures queue bump/complete/packed/served/recall/msg/timers/list/handed calls in `bh_kds_queue`, flushed in order on the next successful load (server rejections are dropped).
- **Table timeline**: `h.tableTimeline()` = seated tables with course states (held/cooking/ready/served); on expo, all and runner screens and the Floor page (`/staff/table-timeline`).
- **Prep log**: `prep_log` per day/area shared across screens (`/api/kds/prep-log`); ticking an ingredient with `shelf_days` adds an `ingredient_lots` batch (removed if unticked).
- **Delivery route order**: `/staff/deliveries/route?driver=` nearest-neighbour from the business location; Google Maps multi-stop link.
- **Running late**: `bookings.late_minutes/late_at`; customers tap "Running late" on their account; staff pushed; Bookings shows the chip.
- **Server coaching** `/staff/coaching`: check average, items per check, add-on rate (categories matching drink/dessert/side/starter…), tip %, against the team, with coaching hints after 5 checks.
- **Expo photo check** (`photo_check` off|allergy|special|all): `/api/kds/complete` returns `needsPhoto` until `POST /api/kds/plate-photo`; `plate_photos` kept 60 days; `/staff/plate-photos` on Kitchen speed.

## 3s. Round 19 (2026-11-22)

New module `server/src/station.js` (`registerStation`, after `registerTable`) and client `pages/Station.jsx`.
- Station layout lives in `OrderPad` (Run.jsx): CSS grid `.station-grid`, three columns at 1000px and up. The nav label is now "Server station".
- Schema: `orders.priority` (0 normal, 1 rush, 2 VIP), `bookings.preorder` (JSON lines), `delivery_photos (order_id, data)`.
- KDS sort is `o.priority DESC` first (kds.js). Area screen toggle `bh_kds_big` adds `.kds-big`.
- Booking pre-order chains `h.onBookingCheckin` (keeps the pro.js hook) and inserts a held `source='guest'` order for the booking's guest, so the existing `fireHeldPreorder` fires it on seat. Setting `booking_preorder`.
- Gift on checks uses the new `h.applyGift(order, code, user)` in commerce.js (shared with the order route's logic).
- Checkout: cash to hand in = cash collected − cash tips − card tips. Tip-outs come from `shiftTipout`.
- Staff customer lookup is `/staff/customer-find` (not `/customers/find`, which `/customers/:id` would catch).

## 3t. Round 20 (2026-11-22)
New module `server/src/flow.js` (`registerFlow`, after `registerStation`). Client additions in `pages/Station.jsx` (SeatMap, MoveTable, SignaturePad, PrepPars), `Run.jsx` (station shortcuts, prep counts), `Areas.jsx` (rush toggle, `bh_kds_theme` standard|contrast|safe → `.kds-theme-*`), `Field.jsx` (signature).
- Transfer moves unpaid orders, open bills and open tabs to the new table, moves the guest and marks the old table dirty; handing to a server sets `tables.server_id` and the unpaid orders' `created_by` (so server checkout follows the checks).
- Pars: `h.applyPars(items, keep)` runs inside `/api/kds/prep` before recipe totals; `prep = max(forecast, par) − onHand` (today's `prep_counts`).
- Signature gate lives in delivery.js `/orders/:id/delivered` via `h.needsSignature`; error flag `needsSignature` added to the error handler.
- Pre-order reminder job every 10 minutes; manager trigger `POST /staff/preorder-reminders/run`. Settings `preorder_reminder`, `preorder_reminder_hour`, `delivery_signature_cents`.
- Fixed `pj()` in station.js: `JSON.parse(null)` returns null, which broke `/staff/bookings`.

## 3u. Round 21 (2026-11-22)
New module `server/src/seat.js` (`registerSeat`, after `registerFlow`). `more.js` waste logging is now `h.logWaste(body, user)`. Client: more components in `pages/Station.jsx` (JoinTable, useSeatAllergies, SplitBySeat, TopDishes, RecallList), wiring in `Run.jsx`, `Table.jsx`, `Areas.jsx`, `Account.jsx`, `Receipt.jsx` / `pro-ui.jsx` ReceiptBody.
- Join moves unpaid orders (seat numbers + main table's seat count) and voids the other table's unpaid open bill; the other table keeps `joined_to` and shows "joined to" on the station. Unjoin releases joined tables as dirty.
- Seat allergies are applied in `POST /staff/orders` via `G.applySeatAllergies(orderId, tableId)`.
- Pre-order prepay: `payments.kind='preorder'`, `h.payHooks.preorder` adds to `bookings.preorder_paid_cents`; `h.preorderCredit` (called from the station.js check-in hook) adds it to the held order's `gift_cents`. The payment itself is not counted as sales; the order is, when it's paid.
- Receipts: `receiptData` adds `proof` via `proofHook.fn` (pro.js); delivery.js calls `h.afterDelivered(order, req)`.
- Auto-VIP uses `orders.vip_checked` so each order is checked once.
- Pacing: `h.coursePace(tableId, course)`; median gaps cached 10 minutes.

## 3v. Round 22 (2026-11-22)
New module `server/src/serve.js` (`registerServe`, after `registerSeat`). Client changes in `Station.jsx` (seat names in `useSeatAllergies` → `[allergies, setAllergy, names, setName]`, recall reasons, signature tip, `GuestScreenCheck`), `Run.jsx`, `Areas.jsx` (allergy slip), `Table.jsx`, `Field.jsx`, `Plus.jsx` (display lines with qty 0 show no count).
- Seat names share the `seat_allergies` row (allergy may be ''); allergies only apply where allergy <> ''.
- Auto-join runs in `/staff/guests/:id/seat` (response `joined`), only over tables that are open with no unpaid orders.
- `h.prepSplit` adds `split {hour, first, second}` to prep items (cached 30 minutes).
- Leftover rollover writes tomorrow's `prep_counts` for items with `menu_items.shelf_days > 0`.
- `/api/kds/recall` takes an optional `reason` (missing|wrong|remake|cold|other) → a `remakes` row with qty 0.
- VIP arrival sweep every 20 s (`guests.vip_alerted`); fire reminders every 60 s (`fire_reminders` keys). Both emit socket `security` with type `vip`/`fire`.

## 3w. Round 23 (2026-11-22)
New modules `server/src/care.js` (`registerCare`) and `server/src/print.js` (`registerPrint`), both registered after `registerServe`; `tools/print-agent.mjs`; client `src/printing.js`, `pages/Devices.jsx` (DevicesPage at `/devices`, PrintAgentPage at `/print-agent`), more in `Station.jsx`.
- Printing: helper JWT `X-Print` (secret `jwt+':print'`, `print_version`, `agent` id), trusted for rate limits. Tables `print_agents`, `printers` (jobs JSON, area for tickets, connection network|usb|bluetooth|browser|device), `print_jobs` (queued → sent → done/failed, 3 tries, re-queued if not answered in 2 min, failed after 30 min unclaimed, purged after 3 days). Long-poll wakes via an EventEmitter keyed `slug:agentId`.
- Jobs are plain `lines` ({text, bold, big, center, right, invert}) or `html`; helpers turn lines into ESC/POS (`escpos()` in both printing.js and print-agent.mjs; keep them in step). Browser printers print the HTML/lines with the `printing-agent` print mode.
- Auto kitchen tickets: `orderHooks.inserted` (status sent) and `h.printTickets(orderId, reprint, course)` from station/plus/run fire paths. Area screens skip their own browser printing when a printer covers their area.
- Client `devicePrint(kind, job, fallback, headers)` posts to `/api/print` and falls back when nothing is routed. `printPage(title)` sends the page HTML as a `report`.
- care.js: seat history `/staff/tables/:id/seat/:seat/history`; allergy hand-off (`orders.allergy_handed_by/at`, `/api/kds/allergy-handoff`); `table_combos` + `bookings.combo_id` (joined in the seat route before auto-join); `h.wasteAdjust` (over-prepped waste on the same weekday over 4 weeks, cut ≤ 30%); driver checkout; remake alerts (2-minute sweep); `/staff/customers/:id/vip-card` (not `/card`, which crm.js owns); `h.partyGap` (median gap by course and party bucket, used before the general gap).
- Bug caught in testing: VIP banner state must live in `Shell`, not the boot component.

## 3x. Round 24 (2026-11-22)
New module `server/src/hardware.js` (`registerHardware`, after `registerPrint`). print.js gains `sticker` kind, `backup_id`, QR lines (`{qr}`), receipt QR URL. Client: `PrinterLight`, `NoSaleButton`, `ScannerTest`, `BumpBarKeys`, `AutoPrints` in `Devices.jsx`; global scan listener in `Shell` (CommandCenter.jsx); `IdleSlides` in Plus.jsx.
- Scanner detection: keys < 60 ms apart ending in Enter, 6+ characters, not inside a text box. Resolves member card (`BH-C-…` via `findByScan`), gift card (12–20 digits), ingredient barcode, event ticket code.
- `money(cents, '')` throws (bad currency); call `money(cents)` or pass the business currency.
- Bump keys: `{next, prev, bump, recall, allday, select: '1-9'|'off'}`; area screens fall back to the old keys when unset.
- EOD print runs every 5 minutes after `eod_print_hour`, once per day (`eod_printed`).

## 3y. Round 25 (2026-12-09): back office + settings reorganized
New module `server/src/office.js` (`registerOffice`, after `registerHardware`), ported to `backend/internal/server/office.go` with tables in `backend/migrations/0005_office.sql`. Client: `pages/Office.tsx` (Back office page at `/office`, `HoursPanel`, `OfficePanel`, `BackupPanel`, `WatchAlert`), plus changes in `Admin.tsx` (Settings), `Waitlist.tsx` (watch warning in the add-guest form) and `Join.tsx` (hours and closed days). Contract test `tests/contract_office.py` (229 checks, Node vs Go, all passing).
- The 10 features: settings backup and restore (browser-side, uses `PUT /staff/settings`), licenses and permits with renewal alerts (hourly job; `permits.alerted` = `expires_on:stage` so each stage alerts once), service contacts, lost and found, keys and gear sign-out, menu price history (`price_seen` snapshot compared every 10 min and on each read), customer privacy export and erase (owner only, logged in `privacy_requests`; erase anonymises the `customers` row and keeps orders), opening hours (setting `hours_week`) and closed days (`closures`, public `GET /api/public/hours`), staff quizzes, and a guest watch list (`/staff/office/watch/check`).
- New settings: `permit_alert_days` (30), `lost_keep_days` (30), `hours_week` ('[]', or 7 entries of `null` | `{open, close}`).
- **Settings page rule (keep this as settings are added):** every panel is one entry in `SECTIONS` in `Admin.tsx`, with a `group` (business, guests, ordering, payments, kitchen, team). The page shows one group at a time with tabs, a search box, and a CSS-columns layout (`.settings-grid`) so panels pack with no empty space. Save sends only the keys that changed, so there is no list of keys to maintain. For a new setting: add it to the server schemas (`index.js` and `settings.go`), the defaults (`db.js` and `defaults.json`), and put its control in a panel registered in `SECTIONS`.
- `tests/tablekit.py` finds the Node server folder relative to the repo now (override with `NODE_DIR`).

## 3z. Round 26 (2026-12-09): grouped nav, lock-screen time card, counter tools
New module `server/src/counter.js` (`registerCounter`, after `registerOffice`; `recordSettings` is called from `PUT /staff/settings`), ported to `backend/internal/server/counter.go` with tables in `backend/migrations/0006_counter.sql`. Lock-screen time card is `POST /api/auth/timecard` in `timeclock.js` / `timeclock.go`. Client: `pages/Counter.tsx` (Counter tools page at `/counter`, `PayExtras`, `RoundUpPick`, three settings panels), `pages/Lock.tsx` (`TimeCardPanel`, PIN auto-submit), `pages/CommandCenter.tsx` (`SideNav`), `pages/Register.tsx` (pay window), `pro-ui.tsx` (receipt). Contract test: `tests/contract_counter.py`.
- **Left nav rule (keep this as pages are added):** every `NAV` entry in `CommandCenter.tsx` has a `g` group key (today, front, sell, kitchen, stock, team, guests, money, upkeep, admin) and the list is kept sorted by group. `SideNav` shows one labelled, foldable section per group (folded state in localStorage `bh_nav_closed`; the section holding the current page always opens) and a "Find a page" filter. The phone tab bar still uses the flat list.
- **PIN auto-submit:** PINs are 4 to 8 digits, so the pad remembers lengths that worked on this device (localStorage `bh_pin_lens`). At the longest remembered length it submits at once; at a shorter or new length it waits 0.9 s (1.6 s below the longest known). 2FA codes submit at 6 digits. A wrong early submit counts as one failed attempt, like any wrong PIN. The Unlock key still works.
- **Lock-screen time card:** "Clock in or out" + PIN opens `TimeCardPanel`: status, punch buttons (`choices`), hours today/week, overtime, estimated pay (if an hourly rate is set), recent shifts, the next 14 days of schedule, pending/approved time off, gear held and quizzes not yet passed. It is stateless: each call resends the PIN (same lockout and audit as the time clock screen), and the panel closes after 45 s idle. Punches use source `lock`; the overtime guard asks for a manager PIN in the panel.
- The 10 features: auto-gratuity for parties at or over `auto_grat_party` (preset in the pay window via `GET /staff/counter/orders/:id`), card surcharge (`card_surcharge_pct`, max 3, applied in the pay route for method `card`, stored in `orders.surcharge_cents` and included in `fee_cents`; shown on receipts), age checks (`age_items`, `age_checks`, prompt in the pay window), chargeback tracker (hourly owner alert 3 days before the reply deadline, once per deadline), settings change history with undo (refuses if the value changed again since), tax-exempt orders (`orders.tax_exempt`, certificate on the order or customer; the pay route forces tax to 0), round-up donations (recorded after the payment, monthly report), health inspection practice (17 standard lines seeded once, soft-deleted), receipt footer (`receipt_footer`, digital and printed), staff meals (daily allowance plus a discount on the rest).
- New settings: `auto_grat_party` (0 = off), `auto_grat_pct` (18), `card_surcharge_pct` (0), `age_min` (21), `roundup_enabled` ('0'), `roundup_cause` (''), `receipt_footer` (''), `staff_meal_allowance_cents` (0), `staff_meal_discount_pct` (50).
- Limits: the surcharge and tax-exempt rules apply in the register pay route (`/orders/:id/pay`) only, not to split checks, reader charges or online orders; tax-exempt is re-applied at payment, so other tax recalculations before then can show tax again until the order is paid. Round-up amounts are collected by staff alongside the payment and recorded separately; they are not added to the card charge.

## 3za. Round 27 (2026-12-09): lock-screen requests, lineup, sections, prices, mileage, recipe cards
New module `server/src/huddle.js` (`registerHuddle`, after `registerCounter`), ported to `backend/internal/server/huddle.go` with tables in `backend/migrations/0007_huddle.sql`. `people.js` route bodies now live in an `act` object (`h.peopleAct`) so the lock screen and the signed-in routes share them. Client: `pages/Huddle.tsx` (Lineup `/lineup`, Sections `/sections`, Prices `/supplier-prices`, Mileage `/mileage`, Recipes `/recipes`, `/menu-engineering`, `MileagePanel`), `pages/Lock.tsx` (`TimeCardPanel` additions). Contract test: `tests/contract_huddle.py`.
- **Lock-screen requests:** `POST /api/auth/timecard/request {pin, kind, ...}` with kind `time_off`, `cancel_time_off`, `availability` (7 days), `swap_offer`, `swap_claim`, `swap_cancel`, `lineup_read`. Same PIN lockout and audit as the time card. The time card `extra` now carries `upcoming[].swap` / `swapId`, `openSwaps` (others' open swaps you can take), `availability` and today's `lineup` (null when nothing is written and nothing is 86'd). Clocking in marks today's lineup read.
- **Lineup:** one row per day (`lineups`), reads in `lineup_reads`; saving clears the reads. 86'd items, low stock, bookings and parties of 6+ are filled in live. Managers see who has read it.
- **Floor sections:** named, colored sets of tables (`floor_sections`, `floor_section_tables`, one section per table). Assign sets `tables.server_id` for every table in the section. This sits beside the older seating rotation in `desk.js`, which is unchanged.
- **Supplier prices:** compares received PO lines and typed quotes (`supplier_quotes`) per ingredient, latest per supplier; `savingsPct` is against the ingredient's current cost.
- **Mileage:** `driver_trips`; the estimate uses haversine from `biz_lat`/`biz_lng` to each delivered order's drop pin (×2 unless `mileage_round_trip` = '0'). Pay = miles × `mileage_rate_cents`. Staff see and log only their own; they can remove only today's.
- **Recipe cards:** `recipe_cards` (yield, minutes, notes, steps JSON) and `recipe_photos` (one png/jpeg per step, max ~500 KB). Ingredients and cost come from `item_recipes`; scaling is client-side.
- **Menu engineering** already existed as a Purchasing tab; it now also has its own nav entry with a client-side price what-if.
- New settings: `mileage_rate_cents` (70), `mileage_round_trip` ('1').

## 3zb. Round 28 (2026-12-09): celebrations, equipment downtime, wait quotes, delivery problems
New module `server/src/upkeep.js` (`registerUpkeep`, after `registerHuddle`), ported to `backend/internal/server/upkeep.go` with tables in `backend/migrations/0008_upkeep.sql`. Client: `pages/Upkeep.tsx` (Birthdays `/celebrations`, Wait accuracy `/wait-accuracy`, Delivery problems `/delivery-problems`, `CelebrationsCard`, `DowntimeBox`, `QuoteButton`, `DeliveryCheck`, `LostPhoto`, `TempOverdue`, `TableGuestCard`, `UpkeepPanel`), wired into Waitlist, Dashboard, Office, House, Owner (equipment), Back (POs), Floor, Plus, Huddle and Lock. Contract test: `tests/contract_upkeep.py` (146 checks).
- **Celebrations:** `user_dates` (birthday `MM-DD`, `hired_on`). Feb 29 birthdays fall on Feb 28 in other years; anniversaries start at 1 year. Today's show on the lineup and time-card lineup unless `celebrate_lineup` = '0'.
- **Equipment downtime:** `equipment_items` links dishes to a unit. Marking it out of service adds an `issue` event, sets linked dishes' stock to 0 (`equipment_holds` remembers the previous stock) and alerts managers. Back in service adds a `repair` event (cost only from managers) and restores stock if it is still 0; a hold still needed by another unit that is down moves to that unit. Out-of-service units show on the lineup.
- **Wait quotes:** `wait_quotes` stores what the host told the party (the existing waitlist "quoted" was the system estimate). `GET /wait-accuracy` compares quote with actual seat time (±5 min counts as within) overall, by host, party size and hour.
- **Delivery problems:** `po_issues` with optional photo, raised from a sent/received PO. Credited issues insert a `supplier_credits` row (the existing credits in `desk.js`), so they flow into bills as before.
- **Gaps filled in existing features:** missed temperature checks (`temp_check_hours`, 0 = off; 15-minute sweep 07:00 to 23:00, one alert per gap via `temp_overdue_alerts`), lost and found photos (`lost_photos`), the guest card on the floor (`GET /tables/:id/guest`), and the old recipe popup in `Plus.tsx` links to the full recipe card.
- New settings: `celebrate_lineup` ('1'), `temp_check_hours` (0).

## 3zc. Round 29 (2026-12-09): breakage, linens, chemical safety, fryer oil, breaks, tastings, bar, incidents, sidework, valet
New module `server/src/sidework.js` (`registerSidework`, after `registerUpkeep`), ported to `backend/internal/server/sidework.go` with tables in `backend/migrations/0009_sidework.sql`. Client: `pages/Sidework.tsx` (Breakage `/breakage`, Linen service `/linens`, Chemical safety `/chemicals`, Fryer oil `/fryer-oil`, Break compliance `/break-compliance`, Tastings `/tastings`, Bar inventory `/bar-inventory`, Incident reports `/incidents`, Sidework `/sidework`, Valet and coats `/valet`, public `/sds` and `/c/:token`, `OilPanel`, `LockSidework`). Contract test: `tests/contract_sidework.py`.
- **Breakage:** `ware_items` (on hand, par, unit cost) and `breakage`. Any staff member logs "broke some", which lowers on hand; managers get one alert when an item first drops below par.
- **Linens:** `linen_types`, `linen_drops`, `linen_lines` (invoiced, counted clean, soiled out). Short = invoiced minus received, priced at the cost when counted.
- **Chemical safety:** `chemicals` and `chemical_sheets` (PDF, PNG or JPEG up to about 1.4 MB). The binder is public and read-only at `/api/public/sds` so a QR code on the wall works without a login.
- **Fryer oil:** `oil_logs` (change, filter, test, topup). Fryers are active equipment with "fry" in the name or any oil log. A test at or over `oil_tpm_max` (default 24) flags "change the oil" and alerts managers; tests from before the last change don't count. Only managers can enter a cost.
- **Break compliance:** report only, on top of the existing break alert (`break_after_hours`, `back.js` laborAlerts) and break planner. A closed shift longer than `break_after_hours` with `break_minutes` under `break_minutes_planned` is listed as no break or short.
- **Tastings:** `tastings` and `tasting_votes` (taste, looks, value 1 to 5, would order). Managers see comments and close with launch, rework or drop.
- **Bar inventory:** `bottles` (size, full and empty weight, cost, pour, linked menu item), `bottle_counts` and lines, and `bottle_received`. Each received row stores `after_count` (the latest count id) so the window between two counts is exact. The report compares the last two counts: used = before + received - now; expected = linked item sold between the two counts × pour.
- **Incidents:** `incidents`, `incident_notes`, `incident_photos` (up to 6). Staff see only their own reports. Clinic or ambulance marks the manager alert URGENT. The manager log's "incident" note type is unchanged.
- **Sidework:** `sidework_tasks` (open, mid, close), `sidework_days`, `sidework_rotation`. "Hand out jobs" gives tasks, in shift and name order, to the people scheduled that day plus anyone clocked in today, starting one further along each time; done jobs keep their owner. The lock-screen time card shows your jobs today (`extra.sidework`) and ticks them off with request kind `sidework_done`.
- **Valet and coat check:** `claim_tickets`, with a random token per ticket. The guest page `/c/:token` shows the status and has one button to ask for the car or coat, which alerts staff. "Ready" pushes to the waitlist guest when linked. There is no SMS provider; staff can text the link from their own phone.
- New setting: `oil_tpm_max` (24).

### 3zd. Round 30: wine cellar, draft kegs, gas tanks, staff under 18, standing orders, event sheets, manager on duty

`server/src/backbar.js` (`registerBackbar`, after `registerSidework`) and `backend/internal/server/backbar.go` (migration `0010_backbar.sql`). Client: `client/src/pages/Backbar.tsx`. Contract test: `tests/contract_backbar.py`.

- **Wine cellar:** `wines` (bin, vintage, colour, size, cost, bottle and glass price, on hand, par), `wine_moves` and `wine_open`. Staff log sold or broken bottles and open one for the glass; managers log received, comped and counted. A count sets on hand and stores the difference. Cost and margin are manager only. Managers get one alert when a wine first drops below par.
- **Draft kegs:** `keg_beers` (keg size in litres, pour ml, linked menu item, full kegs on hand, par) and `keg_taps`. Tapping a line kicks whatever was on it. The level is sales-based: pours sold = linked item qty on paid, non-void orders since the tap. A kicked keg stores the pours sold, so yield = sold / (size / pour).
- **Gas tanks:** `tanks` (CO2, propane, nitrogen, beer gas) and `tank_swaps`. A swap uses a full spare and resets the level to 100%. "A tank lasts" is the average gap between swaps in 90 days; "next swap in" counts down from the last one.
- **Staff under 18:** `minor_staff` (birth date; only 12 to 17 accepted). Settings `minor_day_hours` (8), `minor_week_hours` (40), `minor_latest_end` (22:00). `h.shiftConflicts` is wrapped so adding a shift on the schedule returns "under 18: ..." warnings (the day, the payroll week from `payroll_week_start`, the finish time). `/staff/minors` lists the next 14 days of problem shifts. These are warnings, not blocks, and the defaults are not legal advice. Shift swaps (people.js) still call the unwrapped check.
- **Standing orders:** `standing_orders` (supplier, weekday, fixed amounts or up to par, lines as JSON). Running one makes a draft purchase order. A 15-minute sweep makes it on its weekday after 06:00 local, once a day, and pushes to managers. Up to par with nothing short makes nothing (409 when run by hand).
- **Event sheets:** `event_sheets` (menu, timeline, setup, staffing, bar, allergies, notes; draft or final). Rooms and catering already existed; this only adds the sheet. One can be started from a room booking (prefilled, one sheet per booking). Marking final within 7 days pushes to the whole team. Today's sheets show on the lineup (`events`).
- **Manager on duty:** `mod_days` (day, open or close, user). Setting `mod_split` (15:00). With nobody set, the open is the first scheduled manager or owner starting before the split and the close is the one ending latest after it (`auto: true`). It shows on the lineup (`mod`) and so on the lock-screen time card.
- The lineup's `mod` and `events` make `h.lineupFor` non-null, so the time card shows the lineup box whenever a manager is scheduled.
- New settings: `minor_day_hours`, `minor_week_hours`, `minor_latest_end`, `mod_split`.

### 3ze. Round 31: fire and safety gear checks, delivery app payouts

`server/src/safety.js` (`registerSafety`, after `registerBackbar`) and `backend/internal/server/safety.go` (migration `0011_safety.sql`). Client: `client/src/pages/Safety.tsx`. Contract test: `tests/contract_safety.py`.

- **Fire and safety gear:** `safety_gear` (kind, location, check interval in days, optional expiry or next-service date), `safety_checks` (ok or problem with a note) and `safety_alerts` (one row per alert sent). Each kind has a default interval (eyewash 7 days, sprinklers 90, the rest 30). Status: never, problem (the last check failed), overdue, due (within 3 days) or ok. The next check is the business-local date of the last check plus the interval. Any staff member can log a check; a problem pushes to managers at once. An hourly sweep pushes overdue gear once per due date, and gear expiring within 14 days once per expiry date. It is a walk-round log only; licensed yearly servicing still goes in the expiry date. The weekly deep-clean checklist line "Check fire extinguisher" and permits are unchanged.
- **Delivery app payouts:** `delivery_apps` (agreed commission %), `app_orders` (unique per app and order number) and `app_payouts` (the days covered and the amount). There is no live link to DoorDash, Uber Eats or others: managers paste the app's CSV order report, and the client reads the columns by name (`parseReport` in Safety.tsx) and sends rows in cents. Net per order = subtotal + tax + tip - commission - fees + adjustments. A payout's expected amount is the net of that app's orders inside its dates; within 5 cents counts as a match. A commission more than 1 cent over the agreed % is flagged as overcharged. Orders outside every payout's dates are "not paid out yet", and late after 14 days. Payout dates for one app can't overlap, and one payout covers at most 63 days.

### 3zf. Round 32: staff survey, restroom rounds, rest between shifts, tip credit, recurring bills, storage map, local events, void and comp reasons

Two modules, both registered after `registerSafety`: `server/src/teamcare.js` (`registerTeamCare`) and `server/src/books.js` (`registerBooks`), ported in `backend/internal/server/teamcare.go` and `books.go` (migration `0012_round32.sql`). Client: `client/src/pages/TeamCare.tsx` and `client/src/pages/Books.tsx`. Contract tests: `tests/contract_teamcare.py` and `tests/contract_books.py`.

- **Staff survey:** `survey_questions` (three seeded; at most five active), `survey_done (month, user_id, skipped)` and, kept apart so they can't be joined back to a person, `survey_answers (month, question_id, score)` and `survey_comments (month, text)`. The lock screen's `extra.survey` holds this month's questions until the person answers or skips; it answers with request kind `survey`. `GET /staff-survey` hides scores and comments for any month with fewer than three answers. Setting `survey_enabled` (default on). This is separate from the older per-shift "pulse" rating at clock-out (`shift_pulse` in line.js), which is named and 1–4.
- **Restroom rounds:** `round_spots` (token, minutes between checks, open window), `round_checks`, `round_alerts`. The QR opens the public page `/spot/:token` (API `GET/POST /api/spot/:token`); checking in needs a staff PIN and uses the same wrong-PIN lockout as the lock screen. `GET /rounds?date=` shows checks and the gaps longer than the interval, inside the window. Every 5 minutes managers get one push when a spot has gone twice its interval unchecked. Note `/r/` was already the receipt link, hence `/spot/`.
- **Rest between shifts:** setting `rest_min_hours` (default 10, 0 = off). `h.shiftConflicts` is wrapped a third time (people.js → backbar.js under-18 → teamcare.js), so schedule warnings now include "only N hours of rest…". Same-day split shifts are not compared. `GET /rest-gaps?from&to` lists pairs in up to two months.
- **Tip credit check:** setting `min_wage_cents` (0 = off). `GET /tip-credit?week=` runs `payroll()` for the payroll week and, for anyone paid below minimum, compares wages plus tips (pool payouts plus declared cash tips) with minimum wage for every hour (time and a half for overtime). Owner only.
- **Recurring bills:** `recurring_bills` (every weekly/monthly/quarterly/yearly, `due_day` so a 31st bill lands on the 28th/30th/31st without drifting), `recurring_paid`, `recurring_alerts`. Mark paid advances the due date; only the latest payment can be undone. Owner only; an hourly sweep reminds the owner three days before a non-autopay bill. (`bill_payments` is the supplier-bills table in owner.js; don't reuse the name.)
- **Storage map:** `storage_areas` (sort) and `storage_spots (ingredient_id PK, area_id, shelf, sort)`, kept off `ingredients` so `GET /ingredients` is unchanged. `GET /count-walk` is the stock count list in walking order; the Stock count page now uses it.
- **Local events:** `local_events` (kind, size, one to fourteen days). Each past day is compared with the average of the same weekday over the four weeks before (paid orders by `paid_at`); upcoming events get an expected lift from past events of the same kind (same size preferred). `h.localEventsOn(date)` is there for the lineup but not used yet.
- **Voids and comps:** `void_log` (kind void or comp, amount, reason, note, who, who approved). The existing void route now takes an optional `{reason, note}`; free text that isn't one of the reasons is stored as `other` with the text as the note (older callers sent `reason: 'contract test'`). Setting `void_reason_required` (default off). New `POST /orders/:id/comp` (amount or percent, reason required, `managerOr('discount')`) re-totals the order and respects `tax_exempt`; paid orders must be refunded instead. `GET /voids-comps?days=` totals by person and reason.
- Fixed in passing: the `validDay` helpers in backbar.js, safety.js and upkeep.js threw (a 500) on an impossible month such as `2026-13-01`; they now return false.

### 3zg. Round 33: timesheet sign-off, open shifts, staff handbook, leaving checklist, cooling log, online reviews, high chairs and access, 86 history

Two modules, both registered after `registerBooks`: `server/src/teamdesk.js` (`registerTeamDesk`) and `server/src/floorlog.js` (`registerFloorLog`), ported in `backend/internal/server/teamdesk.go` and `floorlog.go` (migration `0013_round33.sql`). Client: `client/src/pages/TeamDesk.tsx` and `client/src/pages/FloorLog.tsx`. Contract tests: `tests/contract_teamdesk.py` and `tests/contract_floorlog.py`.

- **Timesheet sign-off:** `timesheet_signoffs (week, user_id, ok, note, hours, …, resolved_by, resolve_note)`. "Last week" is the payroll week (`payroll_week_start`) before this one. The lock screen's `extra.timesheet` holds last week's closed shifts until the person answers (request kind `timesheet`, `{ok, note}`; a note is required when `ok` is false and managers get a push). `GET /timesheets?week=` lists everyone with hours that week, with `changed` when hours moved after they signed; `POST /timesheets/:week/:userId/resolve`. Setting `timesheet_signoff` (default on).
- **Open shifts:** `open_shifts (day, start, end_time, position, note, status open|claimed|cancelled, claimed_by, schedule_id)`. Posting several makes one row each. Claiming (lock request kind `open_claim` or `POST /open-shifts/:id/claim`) inserts a `schedule` row and returns `h.shiftConflicts` warnings; it refuses a shift that overlaps the person's own schedule. This is separate from shift swaps (giving away your own shift), which still need a manager to confirm.
- **Staff handbook:** `policies (title, body, version, active)` and `policy_signs (policy_id, user_id PK, version)`. The version only goes up when the body changes. Unsigned policies show on the lock screen (`extra.policies`, request kind `policy_sign`).
- **Leaving checklist:** `leavers`. Steps are worked out live: future schedule rows after the last day, an open clock-in, gear still held (`h.gearHeldBy`), final pay and exit conversation (ticked by hand), PIN off (user inactive, via the existing `PUT /users/:id`). Closing needs every step done.
- **Cooling log:** `cooling_batches`, `cooling_temps`, `cooling_alerts`. Stage one is 135→70°F within 120 min of the start, stage two →41°F within 360 min of the start. A failed batch must be reheated or thrown out (`/cooling/:id/action`). A 60-second sweep pushes a check reminder every 30 minutes, a warning 15 minutes before a deadline, and an alert on failure, once each. Separate from the fridge temperature logs.
- **Online reviews:** `reviews` (source, rating 1-5, day, replied_at). Entered by hand; there is no Google or Yelp import. A rating of 2 or less pushes managers. `GET /reviews?days&source` gives averages, a six-month trend and counts by site. Separate from the guest feedback collected after a visit.
- **High chairs and access:** `guest_needs (kind booking|guest, ref_id, high_chairs, boosters, wheelchair, note)`, kept off `bookings` and `guests`. `GET /needs?date=` lists that day's bookings (and, for today, the waitlist and seated parties) and works out the peak number of high chairs and boosters in use at once (a booking holds them for `booking_duration_minutes`), compared with settings `high_chairs` and `boosters` (0 = no warning).
- **86 history:** `eightysix_log (item_id, name, price_cents, out_at, back_at)`. `h.sync86` runs every minute and on `GET /eighty-six`: any menu item with `stock <= 0` opens a row and a row closes when the item comes back, so it catches the KDS 86 button, the menu page and running out through sales alike, to within a minute. Lost sales are the item's average quantity sold in the same window on the same weekday over the four previous weeks (window capped at 24 hours) times its price.

### 3zh. Round 34: server section history

`server/src/sectionlog.js` (`registerSectionLog`, after `registerFloorLog`), ported in `backend/internal/server/sectionlog.go` (migration `0014_round34.sql`). Client: `client/src/pages/SectionHistory.tsx` (`/section-history`, managers, restaurants). Contract test: `tests/contract_sectionlog.py`.

- `section_log (section_id, section_name, user_id, start_at, end_at)`. Nothing in huddle.js writes to it: `h.syncSections` (every minute and at the start of `GET /section-history`) compares each section's tables' `server_id` with the open rows, closes the ones that no longer hold and opens new ones. A section with tables split between servers gets one row per server. The section assign, clear and delete routes in huddle.js/huddle.go also call it straight away, so those start and end stints to the second; anything else that sets a server (the per-table floor assign and so on) is picked up within a minute.
- `GET /section-history?from&to` (default 28 days, at most 92, `to` no later than today). Closed stints under 10 minutes are dropped as mis-taps. Paid orders on a table in a section are credited to the stint that covered their `created_at`: the one belonging to `created_by` if there is one, otherwise the earliest. Stints are picked by when they started, so one that began before `from` is left out even if it ran into the window. The table-to-section mapping used is the current one, so orders on a table that has since moved section count for its new section, and a deleted section keeps its stints (under its logged name, `removed: true`) but no longer gets orders.
- `sections` are sorted by sales per hour. `servers[].topShare` is the percentage of each person's stints spent in the best section. `suggest` hands the sections, best first, to the people on the clock now, each going to whoever has worked it least in the period. The page's "Hand out sections" calls the existing assign route for each.

### 3zi. Round 35: food cost, price simulator, purchase budget, paid-outs, paid time off, recalls, house accounts, check-backs, booking waitlist

Two modules: `server/src/ledger.js` (`registerLedger`) and `server/src/guestdesk.js` (`registerGuestDesk`), both after `registerSectionLog`, ported in `backend/internal/server/ledger.go` and `guestdesk.go` (migration `0015_round35.sql`). Client: `client/src/pages/Ledger.tsx` and `GuestDesk.tsx`. Contract tests: `tests/contract_ledger.py`, `tests/contract_guestdesk.py`. New settings: `budget_food_pct`, `budget_drinks_pct`, `budget_supplies_pct` (0 is off), `pto_hours_per_30` (0 is off), `pto_cap_hours` (0 is no cap), `pto_start`, `checkback_minutes` (0 is off).

- **Food cost** (`GET /food-cost?from&to`, managers, `/food-cost`). Built on `ingredient_moves`: `sale`/`void` deltas are what recipes say was used, `waste…` is logged waste, and `count` deltas are the gap a stock count found. Unexplained cost is the negative count gap times cost. Totals are compared with paid sales (subtotal less discount). Ingredients sold but never counted in the window are flagged, since their gap is hidden.
- **Price simulator** (`GET/POST /price-sim`, managers, `/price-sim`). Sensitivity is measured from `price_changes` in the last year (sales per day 28 days before vs up to 28 days after, needing at least 14 days after, each clamped to -3..0.5, averaged); -0.5 when there is no history. POST estimates new quantity = qty × (1 + e × price change %), with revenue, food cost % and profit after recipe cost. "Put these prices on the menu" calls the existing `PUT /menu/:id`.
- **Purchase budget** (`GET /purchase-budget?weeks`, owner, `/purchase-budget`). Supplier bills (not void) by `bill_date` per Monday week and category, against that week's paid sales. `h.budgetSweep` (hourly) pushes the owner once per week per category (`budget_alerts`).
- **Paid-outs** (`/paid-outs`). The cash drawer already recorded paid-outs with a reason (`cash_moves` kind `out`); this adds `paidout_info (move_id, category, vendor)` and a receipt photo or PDF in `assets` under `paidout:<id>`. Staff can attach a receipt to their own paid-out; managers to any.
- **Paid time off** (`/pto`, `/pto/:userId`, `/time-off-bank`). Balance is replayed in time order: each closed shift (after `pto_start`) earns worked hours × rate / 30, capped at `pto_cap_hours`; `pto_entries` of kind `use` (blocked past the balance) and `adjust` (+/-). `h.ptoFor` puts `{balance, rate, cap, atCap}` on the lock-screen time card (`extra.pto`), null when off.
- **Recalls** (`/recalls`). Optional links to an ingredient (shows stock and open lots) and a supplier. Adding one pushes everyone. Actions: pulled, discarded, returned, none found; discarded or returned with "take off stock" lowers stock and logs `waste: recall`. Can't close with no actions; can't delete once actions exist.
- **House accounts** (`/house-accounts`). `POST /house-accounts/:id/charge {orderId, tipCents}` closes an open order like the pay route (method `account`, no cash discount or card surcharge; a still-cooking order stays on the kitchen screen as prepaid) and records `account_charges`; refused over the limit or on a closed account. Payments (`account_payments`), a monthly statement with opening and closing balance, and email (needs SMTP and an account email).
- **Watch list today** (`GET /watch/today`). The guest watch list in office.js (levels note/warn/ban) already warned while typing into the waitlist form. This checks everyone waiting and every booking for today against it, shown as a banner on the Waitlist and Bookings pages. No second list.
- **Check-backs** (`/checkbacks`). `h.checkbackSync` gives each table order whose `ready_at` is in the last 3 hours a row due `checkback_minutes` later, owned by the table's `server_id` (else `created_by`); `h.checkbackSweep` (30s) pushes that person once. Report: per server, share checked, within 5 minutes of the nudge, and average minutes after food was ready.
- **Booking waitlist** (customer `GET/POST /api/c/bookings/wishes`, `DELETE /api/c/bookings/wishes/:id`; staff `GET /booking-wishes`). Under `/api/c/bookings/` because Node's `/api/c/:token` would otherwise catch it. Only when no slot in the range is open now; at most 3 active per customer and one per day. `h.wishSweep` (every minute, after every cancellation via a wrapped `h.onBookingCancel`, and on the staff GET) marks a wish notified with the first open slot, sends a push and an email, and expires past days.
- Also fixed: Node's JSON body limit for most routes was 64 KB while Go allowed 2 MB, so photo uploads (bill photos, recipe photos) over 64 KB failed on Node only. Now 2 MB on both.

### 3zj. Round 36: pest log, driver cash, comp limits, blackouts, holiday pay, spend per guest, app prices, set menus, theme nights

Two modules: `server/src/backroom.js` (`registerBackroom`) and `server/src/menuplus.js` (`registerMenuPlus`), both after `registerGuestDesk`, ported in `backend/internal/server/backroom.go` and `menuplus.go` (migration `0016_round36.sql`). Client: `client/src/pages/Backroom.tsx` and `MenuPlus.tsx`. Contract tests: `tests/contract_backroom.py`, `tests/contract_menuplus.py`. Settings: `comp_limit_cents` (only the owner can change it; the settings PUT answers 403 otherwise), `driver_float_cents`.

- **Pest control log** (`/pest-log`). Anyone can `POST /pest/sightings` (area, pest from a fixed list, severity; high pushes managers). Managers: `GET /pest` (open count, last visit, next due and overdue from the latest visit's `next_due`, 90-day hot spots), resolve with a note, `POST/DELETE /pest/visits`, `GET /pest/report?from&to` (printed as the inspector record).
- **Driver cash check-out** (`/driver-cash`, managers). Per driver, delivered non-void delivery orders that local day: cash collected (`total_cents` of cash orders), cash tips kept, card tips (paid through payroll), float (`driver_floats`, default `driver_float_cents`). Hand in = float + cash − cash tips. `POST /driver-cash/settle` snapshots it into `driver_settles`; a non-zero over/short needs a note; $5+ pushes the owner. Undo with DELETE.
- **Comp allowance** (`/comp-limits`). `h.compCheck(req, amount)` runs in the comp route (books.js). The person charged is the approving manager (`req.approvedBy`) or the manager ringing it; owners are exempt. Used = this local month's `void_log` comps where `COALESCE(approved_by, user_id)` is that person. Over the limit: a manager gets 403 `needsApproval: 'comp_over'`; `/approve` for `comp_over` needs the owner's PIN (guard.js). Staff whose approver is over are told to ask the owner. Per-manager overrides in `comp_limits` (owner only).
- **Time-off blackouts** (`/blackouts`). `timeoff_blackouts (start_date, end_date, reason, mode block|flag)`, at most 61 days each. `act.timeOff` in people.js asks `h.blackoutFor`: block answers 409 with the reason; flag lets it through and adds a note to the manager push. `GET /blackouts` (all staff) lists upcoming ones and, for managers, pending requests that overlap one. Shown on the time-off form in My shifts and on the lock screen (`extra.blackouts`).
- **Holiday pay** (`/holiday-pay`, owner). `premium_days (day unique, kind multiplier|bonus)`. `payroll()` in back.js: a multiplier day adds hours × rate × (multiplier − 1) for every shift clocked in that local day (on top of overtime); a bonus day adds the bonus once per person who worked. New fields `premiumPayCents`, `premiumDays`; gross includes it; CSV gets a Holiday pay column, Gusto `holiday_pay`, ADP Earnings 5 `HOL`.
- **Spend per guest** (`GET /spend-per-guest?from&to`, managers). Paid non-void orders matched to a seated table party: `orders.guest_id` if it is a table guest, else the table guest seated at `table_id` when the order was made. Each party's orders are summed; guests = `party_size`. Broken down by daypart (local hour of the first order: breakfast <11, lunch <15, afternoon <17, dinner <22, late), weekday, server (`created_by` of the first order) and Monday week, with first-to-last-week trend. Unmatched orders are counted separately.
- **Delivery app prices** (`/app-prices`). Per app `app_markups (markup_pct, round_to 0/5/10/25/50/100)` and per-item `app_item_prices` overrides. Each active item: app price, the app's commission (from `delivery_apps.commission_pct`), what you keep, recipe food cost and margin. `?format=csv` downloads the price list to load into the app.
- **Set menus** (`/set-menus`). `prix_fixe` with courses JSON `[{name, fire 1..3, itemIds}]` (2 to 8 courses). `POST /prix-fixe/:id/order {tableId, customerName, guests: [{picks, note}]}` checks each pick, runs the lines through `priceLines` (availability, stock), splits the per-guest price across that guest's dishes by their menu price (like combos), sets `course` to the course's fire step and `seat` to the guest number, then `insertOrder`. Courses 2 and 3 wait for the existing fire / auto-fire. Sales in `prix_fixe_sales`.
- **Theme nights** (`/theme-nights`). `theme_nights (dow, start_time, end_time, starts_on, ends_on)`. Everyone sees the next four weeks. `GET /theme-nights/:id/lift`: paid sales created inside the time window on the last 12 past theme nights vs the same window on the 8 same weekdays before the first one (weekdays with no sales are left out of the baseline).
- Overlap notes: combos (plus.js) already sold several dishes at one price; set menus add per-guest seats and course firing. The voids and comps report already listed comps; the allowance is new.

### 3zk. Round 37: walkouts, server cash-out, overtime pre-approval, employee discount, catering equipment, seasonal menu, new dishes, health inspections, dormant gift cards, attach rate

Two modules: `server/src/frontline.js` (`registerFrontline`) and `server/src/menulife.js` (`registerMenuLife`), both after `registerMenuPlus`, ported in `backend/internal/server/frontline.go` and `menulife.go` (migration `0017_round37.sql`). Client: `client/src/pages/Frontline.tsx` and `MenuLife.tsx`. Contract tests: `tests/contract_frontline.py`, `tests/contract_menulife.py`. Settings: `employee_discount_pct` (0 is off) and `employee_discount_cap_cents` (monthly, 0 is no limit), panel Settings > Payments > Employee discount.

- **Walkouts** (`/walkouts`, managers; also a Walkout button on open orders). `POST /walkouts {orderId}` voids the order (a `void_log` row, reason `other`, note `Walkout`) and takes the amount, table, section and server from it; without an order, `amountCents` and `tableLabel`. Camera and police references. `POST /walkouts/:id/recovered {cents}`; a walkout that closed an order can't be deleted. `GET /walkouts?from&to` adds totals and counts by server, section and local hour. Managers get a push.
- **Server cash-out** (`/server-cashout`, managers). For each person who closed a paid, non-delivery check that local day, the figures come from `h.serverCheckout` (station.js), so they always match the Server checkouts panel: cash taken, cash tips, card tips, hand in (`dueToHouseCents`, negative when the house owes the server). `POST /server-cashout/settle {userId, day, countedCents, note}` stores it in `server_settles` with the over/short; a non-zero over/short needs a note; one per person per day; `DELETE` undoes it.
- **Overtime pre-approval** (`/overtime-requests` for managers; staff ask on My shifts). `ot_requests (day, hours, reason, status pending|approved|declined|cancelled, used_at)`. Staff `POST /me/ot-requests` (today to 30 days ahead, one open request per day), `DELETE` cancels until used. `POST /ot-requests/:id/decide {approve}`; a manager can't decide their own (owners can). frontline.js wraps `h.punchGuard`: when the overtime guard (crew.js) would ask for a manager PIN at clock-in and the person has an approved request for today, the punch goes through with `approvedBy` = the approving manager, `used_at` is set and `overtime.preapproved` is audited (not on `where: 'check'`).
- **Employee discount** (`/employee-discount`, managers; an Employee discount button on open orders when it is on). `POST /orders/:id/employee-discount {pin}`: the PIN names who it is for (`findUserByPin`), the percent comes off what is left after other discounts, capped by what is left of that person's monthly limit (`employee_discounts`, this local month). Totals recompute like a comp. Separate from staff meals (`staff_meal_*`, on shift).
- **Catering equipment** (`/catering-gear`, managers). `cater_gear (name, qty, deposit_cents, active)` and `cater_loans (qty, client, phone, due_date, deposit_cents, returned_at, condition ok|damaged|missing, refund_cents)`. Lending checks what is free; the deposit defaults to deposit each × qty; returns default the refund to the whole deposit when ok and 0 otherwise; damaged or missing needs a note. Quantity can't drop below what is out.
- **Seasonal menu** (`/seasonal-menu`, managers). `menu_seasons (item_id, start_md, end_md, applied)`; seasons can wrap New Year. `h.seasonSweep` (every 10 minutes per location and on save) sets `menu_items.active` only when the season state changes (`applied`), so a manual on/off holds until the next change; an item with stock 0 stays off.
- **New dishes** (`/new-dishes`, managers). `dish_launches (item_id unique, launched_on, tasting_id, target_cost_pct, note)`. For the first 30 days: units and sales (priced lines, paid non-void), per day vs the average of the other active dishes in the category, rank, remakes (`note LIKE 'REMAKE:%'`), recipe food cost % vs the target, and units by week.
- **Health inspections** (`/health-inspections`, managers). Tables `health_inspections` and `health_violations` (`inspections` is the self-inspection checklist in counter.js). Score, grade, result pass|conditional|fail, re-inspection date, violations with code, critical and fix-by; mark fixed with a note. `GET /inspections` adds open and overdue counts, the next re-inspection, the last score and repeat codes (cited on 2 or more inspections).
- **Dormant gift cards** (`/dormant-gift-cards`, managers). `GET /gift-cards/dormant?days` (30 to 3650, default 365). Last use = latest `gift_txns.at` or the issue date. Active cards with a balance, bucketed by idle time, plus the dormant list with masked codes.
- **Attach rate** (`/attach-rate`, managers). `GET /attach-rate?from&to`: each paid check's set of categories (priced lines only), the share of checks with each category overall and per server (`orders.created_by`).
- Overlap notes: the overtime guard at clock-in already existed (crew.js); this adds asking ahead. The Server checkouts panel (station.js) already showed cash to hand in; the cash-out page uses the same numbers and adds the count, over/short and sign-off. Staff meals already had a discount for on-shift meals; the employee discount is for off-duty visits with a monthly limit. Staff gear loans (office.js) are for staff, not customers. Tastings already recorded the launch decision; New dishes follows the dish after launch. Gift card liability was already in the accounting export; this shows how old it is. Upsell suggestions already existed; attach rate measures who sells the extras.

### 3zl. Round 38: corkage and cake cutting, container deposits and bag fees, pairings, lost sales, cash drop alerts, hiring, mystery shopper, shout-outs

Two modules: `server/src/checkadds.js` (`registerCheckAdds`) and `server/src/teamcycle.js` (`registerTeamCycle`), both after `registerMenuLife`, ported in `backend/internal/server/checkadds.go` and `teamcycle.go` (migration `0018_round38.sql`). Client: `client/src/pages/CheckAdds.tsx` and `TeamCycle.tsx`. Contract tests: `tests/contract_checkadds.py`, `tests/contract_teamcycle.py`. Settings (all `0` = off): `corkage_cents`, `corkage_free_bottles`, `cake_fee_cents`, `bag_fee_cents`, `cash_drop_limit_cents`, in the Settings panel "Check fees and cash drops" (Payments).

- **Check fees** all go into `orders.fee_cents` and `total_cents` (untaxed, never on kitchen tickets); `check_fees (order_id, kind container|bag|corkage|cake, label, qty, unit_cents, cents, waived_cents, note)` keeps the breakdown. An `orderHooks.inserted` hook (inside `insertOrder`'s transaction) adds a container deposit per item with an `item_fees` row (qty × cents, one row per item by item id) and the bag fee when the order has a fulfillment other than `dine_in`. Only orders rung through `insertOrder` get them: lines added later do not, and the online checkout preview does not show the bag fee ahead of time.
- **Corkage and cake cutting** (a "Corkage or cake" button on open orders when either fee is on). `POST /orders/:id/byo {bottles, cakeGuests, waive, note}`: corkage = max(0, bottles − free) × corkage, cake = guests × cake fee; replaces the earlier rows and moves `fee_cents` by the difference. Waiving needs a manager and a reason. 409 on paid or void checks, or when both fees are off.
- **Check fees page** (`/check-fees`, managers): `GET/PUT/DELETE /item-fees/:itemId {cents, label}` and `GET /check-fees?from&to` (paid non-void checks by `paid_at`): per kind, per label, and the waived list.
- **Pairings** (`/pairings`, managers). `item_pairings (item_id, pair_id, note, sort)`, up to 3 per dish. `GET /pairings?from&to`: for each dish, paid checks with it, how many also had a pairing, and per pairing. `GET /pairings/for?items=1,2` (any staff): active pairings not already on the check, shown on open orders as a suggestion.
- **Lost sales** (`/lost-sales`, all staff log; managers see the report). `lost_sales (item_id or name, qty, reason sold_out|not_on_menu|too_long|price|other, note)`. `GET /lost-sales?from&to` groups by item (or lower-cased name), values menu items at menu price, and splits by reason. Staff can remove their own; managers any.
- **Cash drop alerts** (`/cash-drops`, managers). `h.cashDropSweep` (every 2 minutes per location, on `POST /cash-drops/check` and after a drop) reads the open drawer's expected cash from ops.js `cashSummary` (exposed through `h.expose`). Over the limit, level = floor((expected − 1) / limit); a new higher level inserts a `cash_drop_alerts` row and pushes managers; alerts above the current level are cleared (time to drop = cleared − at). `POST /cash-drops {amountCents, note}` writes a `cash_moves` out row "Cash drop" (refused with the safe log on: drop from the Safe page, whose "Drop to safe" also counts, since drops are any out move with "drop" in the reason).
- **Hiring** (`/hiring`, managers). `applicants (stage new|interview|trial|offer|hired|rejected|withdrawn, source, referred_by, rating, interview_at 'YYYY-MM-DD HH:MM', trial_day)` and `applicant_notes`. `POST /applicants/:id/hire {role, pin, hourlyCents}` makes the staff login (security.js PIN rules; a manager hire is owner-only), marks them hired and pushes the referrer. `pastStaff` matches the name against the existing Leaving checklist (`leavers`) and shows its rehire answer. Sources table and average days to hire over 12 months.
- **Mystery shopper** (`/mystery-shopper`, managers). `shop_visits (day, shopper, daypart, server_id, section, scores JSON of 8 areas 1–5 or null, pct, notes)`; at least 3 scored; pct = sum × 100 / (n × 5). Averages by area (weakest = lowest), by server and by month.
- **Shout-outs** (`/shoutouts`, all staff). `shoutouts (from_id, to_id, tag, body, hidden)`; not to yourself, active teammates only, 10 a day per person (429). The recipient gets a push. The author can take one back for 15 minutes; after that a manager hides it. Month leaderboard and your own given and received.
- Overlap notes: offboarding was dropped as a new feature because the Leaving checklist (teamdesk.js `/leavers`) already does it; hiring links to it instead. The safe log already records drops; cash drop alerts add the limit and the push, and a quick drop when the safe log is off. Delivery fees, card surcharges and auto-gratuity are separate settings and not in `check_fees`.

### 3zm. Round 39: blind drawer counts, tip adjustments, merchandise, recipe history, line cleaning, pay advances, referral bonuses, shadow shifts, interview scorecards

Two modules: `server/src/opsbook.js` (`registerOpsBook`) and `server/src/crewpath.js` (`registerCrewPath`), both after `registerTeamCycle`, ported in `backend/internal/server/opsbook.go` and `crewpath.go` (migration `0019_round39.sql`). Client: `client/src/pages/OpsBook.tsx` and `CrewPath.tsx`. Contract tests: `tests/contract_opsbook.py`, `tests/contract_crewpath.py`. Settings: `blind_count` ('0'/'1'), `tip_adjust_hours` (0–168, 0 off, default 24), `line_clean_days` (0–90, default 14) in the panel "Drawer counts, tips and draft lines" (Payments); `pay_advance_max_cents` (0 off), `staff_referral_bonus_cents` (0 off), `staff_referral_days` (default 90) in "Pay advances and referral bonuses" (Team).

- **Blind drawer counts.** With `blind_count = '1'`, `GET /cash` gives staff `cashSalesCents: null, expectedCents: null, blind: true` (managers and owners still see them); the Cash page and count dialog hide the expected total, and the close toast shows over or short. `GET /drawer-counts?days` (managers, 7–365): closes with counted, expected and variance, by person (closes, within $1, over, short, worst, average miss) and totals.
- **Tip adjustments.** `GET/POST /orders/:id/tip-adjust {tipCents, reason slip|typo|guest_request|other, note}` ("Adjust tip" on paid card checks in Orders). Only paid, non-void card checks rung by staff (`source = 'staff'`; online and table payments go through the card processor), within `tip_adjust_hours` of `paid_at`, and not once a `tip_payouts` period covers the paid local day. The server on the check or a manager; raising a tip above half the subtotal needs a manager (403 `needsManager`); 'other' needs a note. Moves `tip_cents` and `total_cents` and keeps a `tip_adjustments` row. `GET /tip-adjustments?from&to` (managers) flags changes by someone other than the server, repeat changes on a check, and raises of $20 or more.
- **Merchandise** (`/merchandise`, managers). `merch_products`, `merch_variants (product_id, label, item_id UNIQUE, par)` and `merch_stock_moves`. Each size is a `menu_items` row in category "Merchandise" named "Name (Size)", `guest_orderable = 0`, with its own `stock` (sales take stock off through the existing stock code). KDS boards and kitchen tickets (`print.js` `ticketLines`) leave merchandise out, and paying a check with only merchandise closes it straight away (index.js pay: not "still cooking"). Stock: add or set with a note; a size with sales cannot be removed (turn the product off). Report: sold, sales, margin after cost, stock at cost, and sizes under par.
- **Recipe history** (`/recipe-history`, managers). back.js exports `recipeHooks`; PUT /recipes passes the old and new lines, and opsbook saves a `recipe_changes` row when they differ (lines normalised and sorted). `GET /recipe-history?days&itemId`: per change, ingredients added, removed or changed, plate cost before and after at today's ingredient costs, and the share of the price.
- **Line cleaning** (`/line-cleaning`, all staff). `line_cleanings (line, method full|flush, note, user_id, at)`. `GET /line-cleaning` lists lines on tap (from `keg_taps`/`keg_beers`) plus lines cleaned in the last year, with days since, due date and overdue (on tap and never cleaned or past `line_clean_days`). The author can remove an entry for an hour; managers any time. `h.lineCleanSweep` (hourly) pushes managers once per line and last-cleaning (`line_clean_alerts`).
- **Pay advances** (`/pay-advances`, owner). `pay_advances (amount, periods 1–6, reason, from_drawer, status open|repaid|forgiven)` and `advance_repayments`. One open advance per person; `fromDrawer` needs an open drawer and writes a cash out "Pay advance: Name". Paid back by hand, forgiven with a note, or deleted when nothing was repaid and it did not come from the drawer.
- **Referral bonuses** (`/referral-bonuses`, managers see; owner pays). teamcycle.js exports `hireHooks`, run inside the hire transaction; crewpath adds a `referral_bonuses` row when the applicant was referred and a bonus is set, due `staff_referral_days` after the hire. Status waiting, due, lost (the hire is no longer active), paid or void.
- **Pay adjustments** (on the Payroll page). `GET /pay-adjustments?from&to` (owner): each open advance's installment (ceil(amount / periods), capped at the balance; skipped if already recorded for that `period_to`) and the due referral bonuses. `POST /pay-adjustments/record {from, to}` records the repayments and marks the bonuses paid. They are not added into the payroll totals or files; the owner enters them in their payroll service.
- **Shadow shifts** (`/shadow-shifts`). `shadow_plans (trainee, trainer, shifts_needed)` and `shadow_shifts`, each booked shift also a `schedule` row with note "Shadow: Trainer". The trainer or a manager (never the trainee) signs a shift after its day with 1–5 stars, notes and skills; the skills sign the existing `training_progress` modules. Clear needs the signed shifts and every required module for their role. `GET /me/shadow` gives the trainee their plan and trainers their shifts to sign.
- **Interview scorecards** (`/interview-scorecards`, managers; scoring on the Hiring applicant card). `interview_kits (position, questions JSON 1–12, active)`, one active kit per job; `interview_scores` one per applicant, kit and interviewer; pct = sum × 100 / (n × 5). A kit with scores keeps its number of questions. `GET /interview-compare?position` ranks applicants by average.
- Overlap notes: training sign-off already existed (plus.js); shadow shifts sign those modules rather than adding a new list. Kegs were already tracked (backbar.js); line cleaning reads the taps from there. Guest referral rewards (`referral_enabled`) are for customers and separate from staff referral bonuses. Pay advances and bonuses are listed for the payroll run, not built into the payroll file. Merchandise orders still appear in Orders and sales reports.

### 3zn. Round 40: fair schedule, pay rates, hours wanted, alcohol service log, no-shows, donations, ingredient swaps, utility meters, supplier contracts

Two modules: `server/src/shiftrules.js` (`registerShiftRules`) and `server/src/backline.js` (`registerBackLine`), both after `registerCrewPath`, ported in `backend/internal/server/shiftrules.go` and `backline.go` (migration `0020_round40.sql`). Client: `client/src/pages/ShiftRules.tsx` and `BackLine.tsx`. Contract tests: `tests/contract_shiftrules.py`, `tests/contract_backline.py`. Settings: `fair_notice_days`, `fair_premium_cents`, `pay_review_months` (Team panel "Fair schedule and pay reviews"); `noshow_flag_count`, `noshow_block`, `donation_budget_cents` (Guests panel "No-shows and donations").

- **Fair schedule** (`/fair-schedule`, managers). `POST /schedule-posts {weekStart}` snapshots the week (`schedule_posts.snapshot` and `baseline`; week start follows `payroll_week_start`); 409 if the week started or is already posted, 400 with no shifts; all staff are told. Nothing hooks the many schedule writers: `detectScheduleChanges()` (on GET and every 10 minutes) diffs each recent post's baseline against `schedule` and logs `schedule_changes` (added, removed, changed; a reassignment is a removal plus an add), late when posted inside `fair_notice_days` of the shift, with `fair_premium_cents` owed. `POST /schedule-changes/:id/waive {note}` zeroes it. `GET /me/schedule-changes` for staff. Payroll files are not changed.
- **Pay rates** (`/pay-rates`, owner). ops.js exports `wageHooks`; the wage PUT takes an optional `reason`, and a changed rate logs a `pay_rates` row (kind change). `hireHooks` logs kind hired. `POST /pay-rates/:id/review {note}` logs a review. The next review is the last row (or the hire date) plus `pay_review_months` × 30.4 days. A last raise ignores first rates set from $0.
- **Hours wanted** (`/hours-wanted`, everyone). `hours_wanted (user_id PK, min_hours, max_hours, note)`; `GET/PUT /me/hours-wanted`, `PUT /hours-wanted/:id` (managers), `GET /hours-wanted?weekStart` with scheduled hours and status over/under/ok/unset. Shifts shows a strip of people outside their range.
- **Alcohol service log** (`/service-log`, everyone). `service_incidents (kind cutoff|refused|fake_id|ride|other, place, guest, note, signed_by)`. Place or guest needed; other needs a note; managers are pushed. Staff see their own. Another manager signs (the owner may sign their own); unsigned entries can be deleted by a manager, or by the author within an hour.
- **No-shows** (`/no-shows`, managers; shown when bookings are on). Counted from `bookings.status = 'noshow'` in the last 365 days. `GET /no-show-flags` (any staff) puts a "N no-shows" chip on Bookings. With `noshow_block = '1'`, `POST /api/c/bookings` refuses flagged guests with 403 "Please call us to book."
- **Donations** (`/donations`, managers). `donation_requests` new → approved/declined → fulfilled. A gift card gift issues a card through `h.issueCard` (source donation) and shows how much has been used. A manager cannot give past `donation_budget_cents` for the year (403 needsManager); the owner can.
- **Ingredient swaps** (`/substitutions`, all see; managers post). `substitutions (ingredient_id, sub_name, adds_allergens, until_day, ended_at)`, one active per ingredient. Each lists the dishes using the ingredient (`item_recipes`) and the allergens the swap adds that the dish did not already list. Everyone is pushed.
- **Utility meters** (`/meters`, managers; any staff can post a reading). `utility_meters`, `meter_readings UNIQUE(meter_id, day)`, readings must not go down over time. Periods give use, per day, cost, paid checks and per check; a spike is per day over 1.5× the average of up to four earlier periods (needs two).
- **Supplier contracts** (`/supplier-contracts`, managers; owner deletes). `supplier_contracts`, `contract_prices`; status upcoming/active/expiring (within `notice_days`)/ended. Overcharges are received PO lines from that supplier in the window costing over the agreed price (+0.5¢). An hourly sweep pushes managers once per contract end date (`contract_alerts`).
- Overlap notes: pickup shelf numbers were already built (pass.js shelves, shown to the guest), so round 40 did not add a second shelf system. A general incident log exists (sidework.js) and counter age checks cover ID at order time; the alcohol log is a separate quick bar log with sign-off. Round-up donations at the counter (counter.js) are guest donations, separate from these requests.

### 3zo. Command Center from outside the store (/command)

Like the owner Command Center in the other apps (`/command/`, own email and password, phone and desktop). `server/src/command.js` (`registerCommand`, after `registerBackLine`), ported in `backend/internal/server/command.go` (migration `0021_command.sql`). Client: `client/src/pages/CommandPortal.tsx` (route `/command/*` in main.tsx, before the staff app), and a "Command Center sign-in" panel on Security. Contract test: `tests/contract_command.py`.

- `users.login_email` (unique, lowercased), `pw_hash` (bcrypt 12), `pw_set_at`. Owners and managers set their own on Security (`PUT /me/login {email, password, pin}`): the PIN confirms it's them, the password needs 10+ characters and cannot be the email, and the owner gets a push.
- `POST /api/auth/password {email, password}`: same rate limit, IP lockout and `authGate` as the PIN login, so two-step codes (then `POST /api/auth/2fa` with the ticket) and approved-devices-only still apply. Staff accounts cannot sign in this way. It always runs a bcrypt compare, so a wrong email takes as long as a wrong password.
- Owner controls: `POST /command-logins/enabled {on}` (setting `command_login`, default on; kept out of the general settings PUT), `GET /command-logins`, `DELETE /users/:id/login` (also signs that person out everywhere).
- `GET /command/overview` (managers): sales today/7/30 days each against the period before, average check, 14 days of sales, sales by channel (orders.source), 8 best sellers, products (on, turned off, sold out = active with stock <= 0, running low = stock <= low_stock, with the lists), online ordering (`online_enabled` plus the rush state) and customers. The page's switches use the existing routes: `PUT /settings {online_enabled}`, `POST /rush/pause {minutes}` and `PUT /menu/:id {active}`. It installs to the home screen with its own `command.webmanifest`.
- The page: today's tiles (from `/dashboard` and `/shifts`), a "Needs you" list built from the round 39–40 pages (unsigned service log entries, predictability pay owed, contracts ending or overbilled, meter spikes, donation requests, pay reviews due, bookings from repeat no-shows, swaps that add allergens, hours outside what people want), and shortcuts into the back office. Refreshes every minute. The same session cookie opens the full back office; its idle lock still applies.

### 3zp. Round 41: Command Center extras, Watchkeel link, staff and guest watch, phone app

- **Command Center additions** (`command.js` / `command.go`):
  - `/command/overview` gained `close`: the latest day with a 'close' checklist run, with each close checklist's done/total and who finished it, the last cash drawer closed (counted − expected), and temperatures out of range in the last 24 hours. It reads the existing checklists, cash sessions and temp logs.
  - It also gained `priceRules`: each price rule with `live` from plus.js `activeRules()`. `POST /command/price-rules/:id/active {on}` (managers) switches one on or off.
  - The page lists "Your locations" from the existing `GET /locations` when there is more than one, and its Show button calls `/locations/switch`.
- **Watchkeel link key removed (round 42):** the read-only `bhk_` key (`/command-link`, `GET /api/link/overview`) is gone from both servers and Security. BuzzHub is sold to each client; Watchkeel's BuzzHub card now oversees the product (clients, fees, invoices) from Watchkeel's own records. The `command_links` table (migration 0025) is left in place, unused. App health for Watchkeel is the separate Watchkeel link v1 (`/api/watchkeel/v1/status`).
- **Staff and guest watch** (`watchreports.js` / `watchreports.go`, page `/watch-reports`, test `contract_watchreports.py`), read-only:
  - `GET /watch-reports/staff?days=` (7–90): sales, discounts, comps, voids and refunds per person, with %s. A flag means at least 2× the team % and at least 3 events.
  - `GET /watch-reports/returns?months=` (3–12): first-visit cohorts, back within 30/60/90 days, null until the window has passed.
  - Sources are documented in the module. The older `/voids-comps` in books.js is unchanged.
- **Watch alerts** (`watchalerts.js` / `watchalerts.go`, migration `0022`, page `/watch-alerts`, test `contract_watchalerts.py`):
  - Sales pace: today's sales against the average of the same weekday over the last 4 weeks, up to the same time of day (needs 2+ weeks with sales). Settings `pace_alert`, `pace_alert_pct`, `pace_alert_hour`. A 10-minute sweep sends at most one push a day, kept in `pace_alerts`. `GET /watch-alerts/pace`; `POST /watch-alerts/pace/check` runs the check now.
  - Big-ticket alerts: `bigticket_order_cents`, `bigticket_refund_cents` and `bigticket_drawer_cents` (0 = off; only owners change them). `h.bigTicket(kind, cents, detail)` is called where orders are paid (till, split bill, gift card, delivery, house account), on refunds and on drawer close. It pushes to owners and logs to `bigticket_alerts`. `GET` / `PUT /watch-alerts/big`.
  - The phone Command Center shows a line when sales are behind pace.
- **Prices and reviews** (`pricedesk.js` / `pricedesk.go`, migration `0024`, page `/price-desk`, test `contract_pricedesk.py`):
  - Price planner: `POST /price-plan/preview` (managers) works by %, by amount or by category, with rounding. It shows 30-day units, projected sales and food cost % from recipe costs. `apply` (owners) writes batches into the existing office.js `price_changes` table, which gains `batch`, `user_id` and `undone_at`. `GET /price-plan/history`; `POST /price-plan/undo/:batch` restores only the dishes still at the batch price.
  - Google reviews desk: `google_place_id` (a setting) and the Places API key (owner only, kept in `pricedesk_secrets`, never returned). `GET /reviews-desk` fetches Place Details reviews server-side, cached 30 minutes. Reply drafts are chosen by star rating. Replies can't be posted to Google without Business Profile access, so the page copies the reply and opens business.google.com/reviews, and "I replied" records it. The manual reviews in floorlog.js are unchanged. Happy hour pricing already existed in plus.js and was not rebuilt.
- **Phone app:** `client/native-command` is a Capacitor shell (Android and iOS projects) that loads the live `/command`. See README "Command Center phone app".

### 3zq. Watchkeel licence check (2026-12-21)

`server/src/license.js` follows Watchkeel's licence contract (watchkeel-site `docs/license-kit.md`). Settings `WATCHKEEL_URL`, `WATCHKEEL_LICENSE_KEY` (falls back to `WATCHKEEL_LINK_KEY`), `WATCHKEEL_LICENSE_PUBKEY`; with no key the module is a no-op. Test: `server/test/license.test.js` (fake Watchkeel with its own Ed25519 key).
- Checks at start-up (after 2 s) and once a day at a random time; `GET {WATCHKEEL_URL}/api/license/v1/check` with the key as Bearer. Only answers whose `sig` verifies over the exact `license` bytes (taken from the response text with `rawMember`, never re-serialised) are used. Built-in `crypto.verify` only.
- The last verified answer is kept in `DATA_DIR/.watchkeel-license.json` (raw bytes + signature, verified again on load) and trusted until `expires`; then full. Errors, timeouts, non-200 and 401 never change the mode (logged).
- `licenseGate` (mounted in index.js after `locationMiddleware`): readonly refuses non-GET `/api` requests with 423 + `reason`, except the `WRITE_OK` list (PIN/password/2FA sign-in, sign-out, customer sign-in/out, `/staff/locations/switch`, `/staff/license/check`, Stripe and Square webhooks) and `/api/auth/timecard` with action `check`. Suspended also answers guest pages (`PUBLIC_PAGES`, the routes in `client/src/main.tsx` before the staff `/*`; **keep that list in step when guest pages are added**) with a plain 503 page and other public API reads with 503; signed-in staff keep reading (exports) and the lock screen's few public reads stay open.
- Autopilot (`runJob`) skips scheduled runs while not full. club.js's one-off renewal run 20 s after start-up doesn't go through Autopilot.
- Routes: `GET /api/staff/license` (any staff; `banner` is the text to show), `POST /api/staff/license/check` (managers). Client: `pages/License.tsx` (`LicenseBanner` in the staff Shell, `LicensePanel` in Settings → Business), and a `.lic-banner` line in the `/command/` console.
- **Go backend:** `backend/internal/server/license.go` is the port (`crypto/ed25519`, `json.RawMessage` for the exact licence bytes). Same settings, gate (wrapped round the mux in `routes()`), lists, routes, Autopilot pause (`runJob`) and the same state file, so the switch-over keeps the licence answer. Test: `license_test.go` (fake Watchkeel; `TestLicenseThroughApp` needs `TEST_DATABASE_URL`). **When a list changes in `license.js`, change it in `license.go` too.**

### 3zr. App automations belong to each location's owner (2026-12-21)

- `autopilot-jobs.json` / `autopilot_jobs.json` give every job a `scope`. `platform` (only `device-cleanup` today) keeps the global switch in main's `autopilot_jobs`, and the Command Center and Watchkeel can pause it or run it now. `account` (every other job) is switched per location in that location's `autopilot_account_jobs` (no row = on; migration `0027_account_automations.sql`). New jobs: pick `account` if the job touches a location's guests, team, records or files.
- Node: `forEachLocation` (db.js) leaves out a location whose owner turned the running job off (`setLocationSkip`, set by autopilot.js from the job's async context), so every job must loop with `forEachLocation`. Go: `runJob` checks `accountJobOn` per location.
- Routes (owners only): `GET /api/staff/automations`, `PUT /api/staff/automations/:key {enabled}` (audit `automation.switch`). Client: `pages/Automations.tsx`, Settings → Business → Automations. `POST /api/watchkeel/v1/jobs/{key}` and `/api/staff/command/jobs/:key` answer 409 for account jobs; `/status` jobs carry `scope` and, for account jobs, `accountsOff`. At start-up an account job paused globally becomes off in each existing location and the global pause is cleared (`moveGlobalPauses`). Contract test: `tests/contract_automations.py`.

## 4. Architecture
```
package.json        root: postinstall installs server+client; build → client; start → server
railway.json        Railway build/deploy config
server/src/
  index.js          Express app, all REST routes, Socket.IO, static hosting of client/dist
  db.js             SQLite schema (settings, users, tables, guests, menu_items, orders, order_items, audit), settings, demo seed
  security.js       PIN hashing/lookup, weak-PIN rules, IP lockout, JWT cookie sessions, role middleware, CSRF guard
  sms.js            Optional Twilio SMS fallback (env-gated)
client/src/
  main.jsx          Routes: /b/:token (guest), /join (self check-in), /* (command center)
  lib.js            fetch wrapper (adds X-BuzzHub header), sockets, money/time utils, Lenis hook, WebAudio buzz sounds, accent theming
  ui.jsx            Icons, Puck (pager LED), Modal, Toasts
  styles.css        All styling. Design tokens at top (graphite + amber "pager LED" palette, Bricolage Grotesque + Instrument Sans)
  bits/             React Bits components copied in (Aurora, SplitText, ShinyText, SpotlightCard, ClickSpark, StarBorder) + license
  pages/
    CommandCenter.jsx  Boot (setup → lock → shell), nav rail, idle auto-lock, staff socket, useLive() data hook
    Lock.jsx           PIN keypad (keyboard too), wrong-PIN shake, lockout countdown
    Setup.jsx          First-run claim with setup code
    Dashboard.jsx      KPIs, sales by hour, best sellers, activity feed
    Waitlist.jsx       Queue (tables + pickup), add guest, QR modal, buzz modal (assign table + message), seat/remove, door code
    Floor.jsx          Tables by zone; open/held/seated/dirty; buzz-and-hold
    Register.jsx       POS grid, ticket, discount, tax, pickup buzzer, PayModal (tips, cash change)
    Orders.jsx         Open/closed orders; Ready → buzzes customer; pay; void (manager)
    Admin.jsx          Menu, Staff (PINs/roles/revoke), Settings, Security log
    Guest.jsx          Phone buzzer: big puck, position/ETA, alarm (sound/vibrate/flash/notification), ack, wake lock
    Join.jsx           Self check-in form
```

### Realtime model
- Staff sockets authenticate with the session cookie and join `staff`, `user:<id>`, and `owners` (manager+).
- Guest sockets authenticate with `auth.guestToken` and join `guest:<id>`.
- The server emits `sync {scope}` (guests/tables/orders/menu). Pages refetch through `useLive()`.
- `buzz` and `guest:update` go to guests. `guest:ack`, `security`, `force-lock` and `settings` go to staff.

### Key API routes
- Public: `GET /api/setup/status`, `POST /api/setup`, `POST /api/auth/login|logout`, `GET /api/auth/me`, `GET /api/public/business`, `POST /api/public/join`, `GET /api/g/:token`, `POST /api/g/:token/ack|leave`, `GET /healthz`
- Staff (cookie): `/api/staff/settings`, `/dashboard`, `/guests` (+ `/:id/qr|buzz|seat|remove`), `/join-qr`, `/tables` (+ `/:id/status`), `/menu`, `/orders` (+ `/:id/ready|pay|void`), `/users` (+ `/:id/revoke`), `/audit`
- Every non-GET `/api` request must send the header `X-BuzzHub: 1` (CSRF guard).

## 5. Security design (keep these guarantees)
- PINs are 4–8 digits, bcrypt cost 12, and unique across active users. A weak list and repeated digits are rejected.
- Login: 15 requests per minute per IP, plus escalating lockout after 5 failures (30s → 2m → 8m → 32m → 1h cap). Managers get a live alert on each bad PIN.
- Session: JWT in an httpOnly, SameSite=Strict cookie (Secure in production), 12h. `users.session_version` must match, so PIN/role changes, disabling and "sign out everywhere" revoke sessions immediately.
- Roles staff < manager < owner are enforced server-side. Only the owner changes roles, and the last active owner can't be removed.
- Prices are computed on the server from item IDs. Discounts over 10% need a manager.
- zod validation on every input, Helmet CSP, 64 KB JSON limit, `Cache-Control: no-store` on the API.
- Guest tokens are 18 random bytes (base64url). The guest view exposes only the first name and their own status.
- First-run claim requires `SETUP_CODE` (or a random code printed to the logs).
- The audit log records every auth event, change, sale and buzz, with IP.

## 6. Known limits / good next features
- iOS Safari can't vibrate from the web. Sound, flash and notifications are used instead (Web Push needs a home-screen PWA on iOS). Possible upgrade: a service worker + Web Push so alerts work with the page closed.
- Card-present payments are recorded only; phone/online payments use Stripe Checkout once `STRIPE_SECRET_KEY` (+ `STRIPE_WEBHOOK_SECRET`) is set on Railway. Next step: Stripe Terminal.
- SQLite = a single instance. Fine for one location. Move to Postgres for multi-location.
- Ideas: printable receipts/kitchen tickets, reservations, multiple locations, end-of-day report export (CSV), menu modifiers, per-terminal device registration, optional 2FA for owners.

## 7. Run locally
```bash
npm install && npm run build
SETUP_CODE=123456 DATA_DIR=./data npm start   # http://localhost:8080
```
Dev: `npm run dev:server` (8080) + `npm run dev:client` (Vite 5173, proxies the API and sockets).

## 8. Owner context
- GitHub user: `georgewitchley-dot`. The owner hosts other apps (e.g. HazardHarbor) on Railway.
- The owner prefers having everything done for them end to end, including deploys.

### Round 42: price results, staff detail, rating trend, required services, keys and codes, catering scaling, Command Center hours and widgets
- **Did the price change work?** `GET /price-desk/results?days=14` (7–30): units and sales of each dish N days before and after each price change in the last 90 days (per-day rates; "still collecting" until N days pass). Price planner tab.
- **Staff watch detail:** `GET /watch-reports/staff/:id?days=`: every discount, comp, void and refund behind a person's totals (same sources, adds up). Modal on Watch reports.
- **Google rating trend:** table `google_rating_days` (migration 0028), one row a day whenever the reviews desk fetches from Google; `GET /reviews-desk/trend`.
- **Required services:** `equipment.required_kind` (hood, grease_trap, fire_suppression, other), certificate number and photo on service visits (`assets` key `eqcert:<event id>`), `GET/POST /required-services`, `POST /required-services/setup`; the daily equipment reminder covers them (migration 0030).
- **Keys, fobs and alarm codes:** gear kinds include fob and alarm_code (never the code itself: runs of 4+ digits are refused). Turning a person off returns `stillHeld` and alerts owners; `GET /office/gear/collect`.
- **Scale for catering:** `POST /recipes/scale` (no table): scaled ingredients, friendly units, combined shopping list, cost, steps. Page `/catering-scale`.
- **Command Center (`/command/`):** `GET /command/hours` (today by hour against the same weekday over 4 weeks) on Today and Sales; `GET/PUT/DELETE /command/layout` keeps each person's Today widgets and order (table `command_layouts`, migration 0029); "Customize" on Today.
- **Removed:** the old Watchkeel `bhk_` link key (see above). Watchkeel's BuzzHub card now counts BuzzHub clients, fees and invoices from Watchkeel's own records.

### Round 43: put a price back, inspector binder, catering orders, hourly staff and hour detail, monthly staff note, review reminders, key check-in, team layout
- **Put the old price back:** `POST /price-desk/put-back/:id` (owner) restores one dish's old price from a "Did it work?" row (`worse`, `canPutBack`); new column `price_changes.put_back_of` (migration 0031).
- **Monthly staff watch note:** `GET /watch-reports/monthly`, `POST /watch-reports/monthly/send`; autopilot job `staff-watch-monthly`; setting `staff_watch_monthly`; table `staff_watch_months`.
- **Low review reminders:** reviews saved on each fetch (`google_reviews_seen`); `GET /reviews-desk/waiting`, `POST /reviews-desk/waiting/check`; autopilot job `review-reminders` (1–3 stars, no reply after 2 days, reviews from the last 30 days).
- **Inspector binder:** `GET /inspector-binder?days=` gathers required services, permits, safety gear, temperature logs and staff certificates; print page `/inspector-binder`.
- **Key check-in every 3 months:** `gear_loans` check columns and `gear_check_rounds` (migration 0032); `/office/gear/checkin*`, `/office/gear/loans/:id/{answer,clear}`; asked on the lock screen after PIN (`gear_check`); autopilot job `gear-checkin`; setting `gear_checkin`.
- **Catering to supplier orders:** `POST /recipes/scale/order` makes one draft purchase order per supplier through the shared `createDraftPo`.
- **Command Center:** each hour in `/command/hours` has `staff` (people on the clock); `GET /command/hours/:hour` lists that hour's checks and who worked; `PUT/DELETE /command/layout/standard` (owner) sets the team's standard Today layout (`command_layouts` row user 0).

### Round 44: send-home nudge, price result push, inspector share link, lock changes, on-order for catering, hour vs last week, staff trend, inspection widget, review reply speed
- **Send someone home:** settings `sendhome_per_person_cents` (0 = off) and `sendhome_hours`; autopilot job `send-home`; `GET /watch-alerts/send-home`, `POST /watch-alerts/send-home/check`; table `sendhome_nudges` (migration 0033). Shares `staffByHour` (command.js, now exported; walks any day).
- **Price result ready:** autopilot job `price-results` pushes the owner once per change when its 14-day window completes (within 3 days); `GET /price-desk/results/ready`, `POST .../check`; table `price_result_pushes`.
- **Review reply speed:** `GET /reviews-desk/reply-speed?months=`.
- **Inspector share link:** `GET/POST/DELETE /inspector-binder/links`; public `GET /api/public/binder/:token` (+ `/service/:id`, `/cert/:id` photos); only a SHA-256 hash of the token is stored (`binder_links`, migration 0034); page `/inspect/:token` (in license PUBLIC_PAGES).
- **Lock changes:** `lock_changes` opened when a key, fob or code is reported gone, marked lost (`POST /office/gear/loans/:id/lost`) or held by someone turned off; `GET /office/lock-changes`, `POST .../:id/done|skip`; open ones older than 7 days in the Command Center's Needs you.
- **Catering on order:** `subtractOnOrder` on `POST /recipes/scale/order` counts what is still to come on sent purchase orders.
- **Staff trend:** `GET /watch-reports/staff/:id/trend?months=`.
- **Command Center:** `/command/hours/:hour` adds `lastWeek` and each order's `clock` (business time); new Today widget `inspect` (shown by default) from the inspector binder summary.

### Round 45: who could go home, inspector opened, instant low review alert, catering holds, planned price changes, staff month notes, pest control in the binder, When you sell, daily sales goal
- **Send-home names:** the labor screen's rule is shared (`pickSendHome` in more.js, `morePickSendHome` in more.go); the send-home push and `GET /watch-alerts/send-home` (`suggest`) name up to two people. The nudge skips the labor-% check (it already knows the hours are slow).
- **Inspector opened the link:** `binder_links.first_viewed_at` (migration 0035) set once; owners and the link's maker get a push. Nothing about the viewer is kept.
- **Instant low review alert:** setting `review_alert_instant` (default on); 1–2 star reviews posted in the last 7 days push managers and owners on first sight (`google_reviews_seen.alerted_at`); the 2-day reminder then starts "Still no reply."
- **Catering holds:** `catering_holds`, `catering_hold_lines` (migration 0036); `GET/POST /catering-holds`, `.../:id/release|used`, `.../check`; held amounts are left out of low stock, auto reorder, suggested orders, par standing orders and other events' catering lists; job `catering-holds` expires holds 2 days after the event. Shared stock helper `adjustStock` / `backAdjustStock`.
- **Planned price changes:** `price_schedules`, `price_schedule_items` (0036); `GET/POST /price-schedule`, `.../:id/cancel`, `.../check`; job `scheduled-prices` (every minute) applies through the same code as the planner (`applyPrices` / `pricedeskApply`); skipped when the price was changed by hand since.
- **Staff month notes:** `staff_watch_notes` (0037); `GET/POST /watch-reports/staff/:id/notes`, `DELETE /watch-reports/notes/:id`; never shown to the person they're about; audit without the text; trend months carry `notes`.
- **Pest control in the inspector binder:** `pest` section (sightings, visits, last visit, next due) and `summary.pestOpen`, in the binder and the inspector's link copy (short names).
- **Command Center:** Sales → When you sell (`GET /command/heatmap?weeks=`) and daily sales goals (`GET/PUT /command/goals`, owner; table `command_goals`, migration 0038); `/command/hours` adds `goal` per hour, `soFar.goal` and `goalDay`.

### Round 46: schedule check, goal results, pest visit reminders, catering on the prep list, price changes in the Command Center, allergens in the binder, sold out too early, note follow-ups, notes at pay review
- **Schedule check:** `GET /schedule-check?weekStart=` (schedcheck.js / schedcheck.go): scheduled people per hour against the last 8 weeks' sales for that weekday and hour; flags "Too few people" and "More people than sales". Panel on Shifts.
- **Goal results:** `GET /command/goals/results?days=`, `POST .../check`; job `goal-results` pushes owners and managers once a morning about yesterday (table `command_goal_results`, migration 0042, keeps the goal as it was). Command Center: Sales → When you sell shows the last 7 days against the goal.
- **Pest visit reminders:** job `pest-visit-reminders`: 7 days before the next visit, the day it is overdue, then weekly (table `pest_visit_reminders`, migration 0039); `POST /pest/reminders/check`; in Needs you.
- **Catering on the prep list:** `catering_holds.prep_day_before` (migration 0040); `GET /prep` and `GET /api/kds/prep` add `catering` groups ("For <event>"); ticked through `/api/kds/prep-log` kind `catering`; `POST /catering-holds/:id/prep-day`.
- **Price changes in the Command Center:** Menu → Price changes (client only; reads `/price-schedule` and `/price-desk/results`).
- **Allergens in the inspector binder:** `allergens` section and `summary.allergensNoInfo`, in the binder and the inspector's link copy.
- **Sold out too early:** `GET /eighty-six/too-early`, `POST .../send` (soldearly.js / soldearly.go); job `sold-out-early` (Mondays from 8am, top 3, only when there are any).
- **Note follow-ups:** `staff_watch_notes` follow-up columns (0039); `followUpOn` on new notes; `POST /watch-reports/notes/:id/follow-up` (done or dismiss); job `staff-note-follow-ups` pushes the writer (owners if the writer left), never the note text; `POST /watch-reports/follow-ups/check`.
- **Notes at pay review:** `GET /watch-reports/staff/:id/recent-notes` (12 months, nothing for yourself), shown on the pay rates screen.
- **Known, already on main before this round:** `contract_reach.py` "/go page identical" (Node 200, Go 500) and `contract_desk.py` (stops: no supplier 1) fail the same way on main.

### Round 47: labor forecast, flagged schedule warning, suggested goals, raise par, tips per hour, choose your own pushes, catering deposits, same day last year, Go /go page fix
- **Labor forecast:** `GET /schedule-check` adds `labor` (scheduled hours × pay rate, weekly overtime after `ot_weekly_hours` and premium days as in payroll, against the 8-week usual sales; % vs `labor_target_pct`; `noRate` people).
- **Flagged schedule warning:** `POST /schedule-posts` answers 409 `{needsConfirm, warnings}` when the week has "Too few people" hours or labor over target; `confirm: true` posts it and the audit notes the warnings.
- **Suggested goals:** `GET /command/goals/suggest?weeks=&pct=` (average per weekday plus a percent, whole dollars); "Suggest" in Sales → When you sell.
- **Same day last year:** `/command/hours` adds `lastYear` (52 weeks back) and `hours[].lastYear`; goal results days add `lastYearCents`.
- **Raise par:** `POST /eighty-six/too-early/:itemId/raise-par` through the shared par setter (`h.setPrepPar` / `flowSetPrepPar`).
- **Tips per hour:** `GET /tips/per-hour?weeks=` (tiphours.js / tiphours.go): pooled tips as a payout would split them, or tips on orders each person took when the pool is off.
- **Catering deposits:** `catering_holds.price_cents`, `catering_hold_payments` (migration 0044); `PUT /catering-holds/:id/price`, `POST/DELETE /catering-holds/:id/payments`; past events with a balance in Needs you.
- **Push choices:** `push-kinds.json` / `push_kinds.json` (identical; `TestPushKindListsMatch`, `TestEveryPushHasAKind` checks every push tag has a kind); `push_choices_off` (migration 0045); `GET/PUT /me/push-choices`, `GET /push-choices/preview` (owners). pushToUsers skips managers and owners who turned a kind off; "Safety and security" is always on. **Every new push tag must be added to both kind files.**
- **Go /go page:** JSON-LD `<` now escaped as `\u003c` like Node (it was a no-op); no built client answers like other pages instead of 500. `contract_reach.py` now compares page bodies; `contract_desk.py` no longer assumes ids.

### Round 48: quiet hours, cut-here suggestions, special-day goals, week vs last year, no-deposit warning, price watch wording, promo results, missed meal breaks, tips per hour card
- **Quiet hours for pushes:** `push_quiet`, `push_held` (migration 0046); GET/PUT `/me/push-choices` add `quietHours`, `quietNow`, `held`; `DELETE /me/push-held`. pushToUsers holds non-safety pushes during a person's quiet hours (newest per tag, 50 max); job "push quiet hours" (key quiet-hours, every 15 min) sends one summary when they end. Changing quiet hours to off releases at once.
- **Cut here:** `/schedule-check` `labor.days[].cuts`, `afterPct`, `stillOverCents`: 30-minute cuts on over-target days, never making a "Too few people" hour, shifts kept at 3 hours or more. Pricing shared with the forecast (`priceShifts` / `schedcheckPrice`). No Apply button: there is no audited route that edits a scheduled shift.
- **Special-day goals:** `command_goal_days` (migration 0049); `PUT /command/goals/day`, `DELETE /command/goals/day/:day` (owner); a date's goal wins over the weekday goal in the hour view, goal results, streak and morning push. `GET /command/goals` adds `days`.
- **Week vs last year:** `GET /command/week-vs-last-year?ago=` (Monday to Sunday vs 364 days back); Command Center Sales → Vs last year. Store → Tips per hour reads `/tips/per-hour`.
- **No deposit yet:** setting `catering_deposit_days` (default 3, 0 off), `catering_holds.deposit_warned_at` (migration 0047), job "catering deposits", `POST /catering-holds/deposit-check`, Needs you item.
- **Price watch:** already existed (plus.js / plus.go, `ingredient_costs`); alerts now name the price change and affected dishes with plate cost; report adds `supplier`, `alerted`.
- **Promo results:** `GET /promos/results?days=` (promoresults.js / promoresults.go) on the Marketing page.
- **Missed meal breaks:** the existing `/breaks/compliance` gains `weeks`, `byWeek`, clock times; page renamed "Missed meal breaks", linked from payroll.
- Migration 0048 is unused.

### Round 49: edit a scheduled shift, apply cuts, overtime heads-up, last year in the morning push, catering/cost/promo cards, voids by week, menu mix
- **Edit a shift:** `PUT /schedule/:id` (schededit.go; shiftrules.js) with the add route's checks and warnings; audit `schedule.edit`, and `DELETE /schedule/:id` now audits `schedule.remove`. On a posted week it runs the schedule-change sweep at once, reports predictability pay, and alerts the people on the shift (tag `schedule`).
- **Apply cuts:** "Where to cut" has Apply and Apply all; the `POST /schedule-posts` 409 adds `cuts` when labor is over target (`scheduleWarningsFull` / `schedcheckWarningsFull`).
- **Overtime heads-up:** otheads.js / otheads.go, job "overtime heads-up" (15 min), `GET /overtime-heads-up`, `POST /overtime-heads-up/check`, Needs you. It replaces the old 38-hour "overtime soon" branch in `laborAlerts` (same `ot:<user>:<week>` key and tag, still honours `ot_alerts`); an approved overtime request covering the hours means no push.
- **Morning goal push:** adds "Last year: $X (up/down N%)." for the same weekday 52 weeks back.
- **Command Center cards (client only):** Store → Catering (`/catering-holds`), Menu → Cost changes (`/price-watch?days=30`), Sales → Promo codes (`/promos/results`).
- **Voids, refunds and comps by week:** `GET /watch-reports/weeks?weeks=` (watchreports.js / watchweeks.go) on the Staff and guest watch page.
- **Menu mix:** `GET /menu-mix?period=month|4w` (menumix.js / menumix.go) on the Menu engineering page.
- No migrations this round.

### Round 50: deleted-shift alert, shifts past midnight, price to keep the margin, book catering again, labor by location, three Command Center cards, goals from last year
- **Deleting a shift on a posted week:** `DELETE /schedule/:id` now runs the schedule-change sweep at once, works out predictability pay, alerts the person (tag `schedule`) when the shift is today or later, and answers `{ok, posted, premiumCents, notice}` (shiftrules.js `scheduleRemoved`; schededit.go `schededitRemoved`).
- **Shifts past midnight:** a shift whose end is not after its start ends the next morning in the rest-between-shifts warning (teamcare), the under-18 rules (backbar) and the availability warning (people). Still reading times without the date, not changed: team.js staffing forecast, backbar manager on duty, smart.js auto-schedule hourly counts, otheads after midnight, and some end-time displays.
- **Price to keep the margin:** `GET /price-watch` dishes add `suggestCents` / `suggestUpCents` (price × costNow / costBefore, rounded up to $0.25); the cost-rise alert names it; owners schedule it with the existing `POST /price-schedule`.
- **Book catering again:** `POST /catering-holds/:id/copy {eventDate, name?}` (lines, price, prep flag; no payments; `leftOut` for ingredients gone); `GET /catering-holds` adds `timesBooked` (a trailing " (again)" is ignored).
- **Labor by location:** `GET /locations/labor` (owner; loclabor.js / loclabor.go): today, this week, last week and the scheduled rest of the week per location against its own target, worst first; panel on All locations.
- **Command Center (client):** Store → Overtime, Store → Voids and refunds, Menu → Menu mix. `GET /command/goals/suggest?from=lastyear` averages the same weeks a year ago (days with sales only) and adds `from`, `firstDay`, `lastDay`, `goals[].days`.
- No migrations this round.

### Round 51: shifts past midnight (the rest), scheduled vs worked, catering quote/invoice and book-again reminders, overtime by week, a fuller weekly owner report, three Command Center cards
- **Shifts past midnight:** an end at or before the start means the next morning in the staffing forecast (team), manager on duty (backbar), auto-schedule hourly counts (smart), overtime heads-up (looks at today's and yesterday's shifts), the open-shift clash check (teamdesk) and the cash-flow labor estimate (desk). Time card shifts carry `nextDay`; `shiftRangeText` / `schedcheckRangeText` say "(next day)". Left: `whosOn().scheduledEnd` reads today's schedule only.
- **Scheduled vs worked:** `GET /schedule-vs-worked?week=` (schedworked.js / .go), on the Shifts page.
- **Catering:** migration 0057 adds client name/email/phone/note, `add_tax` (opt-in, uses `tax_rate`) and `repeat_warned_at`. `PUT /catering-holds/:id/client`, `GET /catering-holds/:id/invoice` (quote / invoice / paid), `POST .../invoice/email`. Setting `catering_repeat_days` (default 30) and job "catering repeats" (tag `catering-repeat-<id>`, in the Catering and events alert group); `POST /catering-holds/repeat-check`.
- **Overtime by week:** `GET /overtime/weeks?weeks=` (otweeks.js / .go) on the Overtime requests page.
- **Weekly owner report:** adds `overtime`, `watch`, `menuMix` (7 days vs the 7 before) and `locations` (2+ locations), each null when empty, plus up to four lines at the end of the text and email.
- **Command Center (client):** Sales → Locations adds Labor by location (owners), Menu → Keep the margin (owners schedule the price for 6 am tomorrow), Menu → Waste.
- **Fixed later (round 52):** payroll used to read `payroll_week_start` 0 (Sunday) as Monday. Every pay-week reader now goes through `payWeekStartDow` (db.js / back.go): 0 = Sunday … 6 = Saturday, Monday when unset or invalid. Businesses on Sunday weeks get payroll overtime (and overtime by week, scheduled vs worked, labor by location, the weekly report, timesheet sign-off and tip-credit weeks) split Sunday–Saturday, also when an old period is exported again; nothing stored was rewritten (old `timesheet_signoffs` rows keep their Monday `week`). `whos-on` now looks at yesterday's overnight shifts too and adds `nextDay` and `scheduledEndAt`.
- **Known flaky test (fixed in round 52):** `contract_sidework.py` steps 79–80 failed when a minute ticked over between the Node and Go halves, because the test took a fresh time for each insert. The test now uses one fixed time for both; the servers were right.

### Round 52: Sunday pay weeks, overnight "who's on", catering calendar, online deposit and prep, waste watch, two Command Center cards
- **Pay weeks starting Sunday:** one helper (`payWeekStartDow` in db.js and back.go) reads `payroll_week_start` everywhere; 0 now means Sunday in payroll, exports, overtime by week, scheduled vs worked, labor by location, the weekly report, timesheet sign-off, tip credit and the under-18 weekly hours. Payroll is not stored, so past periods recompute the new way; old `timesheet_signoffs` rows from Sunday-week businesses keep their Monday dates.
- **Who's on, overnight:** `shiftNow` / `timeclockShiftNow` look at today's and yesterday's shifts; `scheduledEndAt` and `nextDay` added. Left: clock-in late/early notes and `scheduledToday` still read today's schedule only.
- **Catering calendar:** migration 0059 adds `catering_feed` (one secret link, owner-only GET/POST/DELETE `/catering-holds/feed`) and the public `/cal/catering/<token>.ics`.
- **Online deposit:** the invoice gets `payLink`; public `/cpay/<token>` creates a `kind='catering'` payment through the shared pay page; `payHooks.catering` records it once (`catering_hold_payments.payment_id`).
- **Catering prep:** GET `/prep` adds `cateringNeeds` (ingredients combined across events, shortfalls); a Prep list view on Scale for catering.
- **Waste watch:** job "waste watch" (hourly, once per payroll week, table `waste_alerts`, migration 0060), setting `waste_alert_pct` (default 3, owner-only), GET `/waste/watch`, POST `/waste/watch/check`, Needs you item, push tag `waste-<week>` in the "stock" kind.
- **Command Center (client):** Store → Overtime by week, Store → Scheduled vs worked.

### Round 53: overnight late notes, Sunday sign-off notice, labor target suggestions, catering service charge and card test, waste by person
- **Overnight clock-ins:** clock-in late/early is measured against the shift being clocked into (today's or last night's past-midnight shift, via `shiftNow`); the punch answer adds `shiftStart`. With two shifts today the nearer one is used. The time card's `scheduledToday` lists last night's still-running shift first with `lastNight: true`; crew.js leaves those rows out of today's planned hours.
- **Sign-off notice:** on Sunday-week businesses, a pending week that overlaps a week signed under the old Monday start carries `overlapsOldWeek: {week, text}` (staff prompt and manager's GET `/timesheets`). Nothing stored is rewritten.
- **Labor target suggestion:** GET `/labor-target/suggest` (owner) and `suggest` per location in GET `/locations/labor`: median labor % of the last 12 full pay weeks with sales (at least 4), with a stretch target. Settings shows "Use N%".
- **Catering service charge:** migration 0062 (`service_pct`, `tip_pct`), setting `catering_service_pct` (default 0). Service = price × pct, not taxed (same as order auto-gratuity); total = price + service + tax drives deposit, balance, pay link, invoice and feed. If a state taxes mandatory service charges, it is a one-line change on each server. Suggested gratuity is shown on the quote only, never owed.
- **Card payments for catering:** a card payment for a released event, or one above what is owed, is still recorded (the money was taken), audited, and owners are told to refund. `contract_lane_b11.py` runs the Stripe/Square webhook steps only with `STRIPE_WEBHOOK_SECRET` / `SQUARE_WEBHOOK_SIGNATURE_KEY` set for the test servers; without them it skips those steps.
- **Waste by person:** GET `/waste/people?days=7|30|90` (managers): per person waste, share, top reasons/items/shifts (menuplus dayparts), waste per hour worked; "check in" when at least twice the team rate per hour and 3+ entries. Waste page "By person", worded as a training aid.
- **Test timing audit:** the other suites compare elapsed time, not clock times, so a fixed start time would make them worse; none changed (list in the round 53 PR).
- **Command Center (client):** Catering adds prep in the next 3 days and payments made online; Waste shows the alert line.

### Round 54: under-18 breaks, every contract suite runs under go.sh, unusual supplier orders, catering tax on service, refunds and ratings
- **Under-18 breaks:** settings `minor_break_after_hours` (default 5, 0 = off) and `minor_break_min` (default 30). GET `/breaks/compliance` checks minors (age on the shift date, from `minor_staff`) against their own rule; missed rows add `minor` and `reason`. The live "break needed" push (`laborAlerts` / `backLaborAlerts`) uses the minor line too. There is no Needs you item for missed breaks.
- **Contract suites:** the 13 that crashed under go.sh (timeclock, more, people, crew, house, flow, plus, station, seat, owner, pace, run, smart) were stale tests needing `fresh_data.py` history. `tests/freshkit.py ensure()` now seeds it through each server's API when missing; `fresh_data.py` is a `seed(base)` function (fresh.sh unchanged). Suites that shared one random token now read each server's own. contract_house failed one check once in 7 runs; not reproduced.
- **Unusual supplier orders:** a line over 3× the item's median of its last 6 sent/received orders (needs 3), or a total over 2× the supplier's median; `unusual` on POST `/purchase-orders` and drafts; sending anyway is never blocked and is audited `po.send_unusual`.
- **Catering:** setting `catering_service_taxed` (tax on price + service, one function each side; turning it off later can leave a taxed-and-paid event looking overpaid). Refunds: migration 0065 table `catering_hold_refunds`, owner POST `/catering-holds/:id/payments/:paymentId/refund`; card payments go through the existing `refundRef` (Stripe/Square/PayPal), others are recorded with "Give the money back by hand"; the real provider call is untested (no fake provider address). Ratings: table `catering_hold_feedback`, public `/rate-event/:token`, setting `catering_feedback_days` (default 1), job "catering feedback", ≤2 stars alerts owners (tag `catrate-*` in the "reviews" kind).
- **Command Center (client):** suggested target column on Labor by location, By person on Waste, service charges, suggested gratuity and refunds on Catering.
- **contract_lane_b11.py** needs `STRIPE_WEBHOOK_SECRET=whsec_lane2test SQUARE_WEBHOOK_SIGNATURE_KEY=sqkey_lane2test` for its card steps; contract_commerce.py must run without them (it expects the webhooks off).

### Round 56: refunds that can't go out twice, price creep alert, online quote acceptance, Command Center cards
- **Refunds:** migration 0069 adds `refund_attempts`; a pending row is written before the provider call. Key `bh-rf-<attempt id>-<sha256 prefix>` goes out as Stripe `Idempotency-Key`, Square `idempotency_key` and PayPal `PayPal-Request-Id`. A second refund of the same payment while one runs gets 409 "A refund for this payment is already in progress." A clear 4xx marks the attempt failed (a retry gets a new key); an unclear result (timeout, 5xx, or pending over 2 minutes) reuses the same key for the same amount, and a different amount gets 409. A second ticket cancel gets 409. Refund buttons are disabled while one runs. Test: contract_lane_b14.py (fake provider, port 18142); lane_b13 updated.
- **Price creep alert:** job `price-creep` (hourly, acts Mondays from 9:00) uses setting `price_creep_pct`; table `price_creep_alerts`; push tag `price-creep-<id>` under "Price changes"; POST `/suppliers/price-creep/check`; a Needs you item; `alertedAt` on the report.
- **Quote acceptance:** page `/quote/<token>`, GET `/api/catering-quote/:token`, POST `/api/catering-quote/:token/accept {name, agree}`; columns `accepted_at/name/total_cents/ip` plus history table `catering_quote_accepts`; "changed since accepted" when the total moves; audited `catering.accept`, push tag `cat-accept-<id>`. Setting `catering_require_accept` (default 0).
- **Command Center (client):** Menu "Suppliers raising prices" (30/90/180 days) and Store "Certificates" (expiring soon and missing required ones).
- **Close:** the round 55 open item about double refunds is fixed by the above.

### Round 57 (lane A): catering quotes expire and get one follow-up, monthly sales tax report
- **Quote expiry:** setting `catering_quote_valid_days` (default 14, 0 = never). Migration 0070 adds `catering_holds.quote_sent_on` (the day the quote link was first made; older quotes with a link count from the day the event was made), `quote_valid_until` (the manager's own date), `quote_followup_at`, `quote_followup_emailed`. PUT `/catering-holds/:id/quote-valid {validUntil: date|null}` (today to a year out; null goes back to the setting) and POST `/catering-holds/:id/quote-renew` (today + the setting's days; 409 when quotes never expire), both managers, audited `catering.quote_valid` / `catering.quote_renew`, 409 for accepted or released events. The event and invoice add `quoteValidUntil`, `quoteExpired` (event also `quoteSentOn`, `quoteValidSet`, `quoteFollowupAt`, `quoteFollowupEmailed`); the quote page adds `validUntil`, `validDay`, `expired`, `expiredText`, and `canAccept` is false once expired. Accepting an expired quote gets **410** "This quote expired on <day>. Contact us and we will send you a new one." Accepted quotes (accepted_at set) never expire. The emailed quote says "This quote is valid until <day>."
- **Quote follow-up:** setting `catering_quote_followup_days` (default 3, 0 = off); job "catering quote followup" (`catering-quote-followup`, hourly, both job lists), new files `catfollow.js` / `catfollow.go`. Booked (held) events today or later with a price and a client email, not accepted, not expired, whose quote was sent at least N days ago (and not more than N+30): one email to the client with the quote link and the valid-until day (the catering feedback email path, `emailGuest`), owners told (push tag `cat-followup-<id>`, catering kind), audited `catering.quote_followup`, once per event. Without email (or a public address) the client isn't emailed but it is still marked done and the owners are told to get in touch themselves; a failed send is retried next run. POST `/catering-holds/quote-followup-check` (managers) answers `{days, emailEnabled, count, reminded: [{id, name, eventDate, clientName, clientEmail, emailed, validUntil, text}]}`. Client: Scale for catering shows "Quote valid until" / "Quote expired" with Renew and Change date, and the two settings with Check now.
- **Monthly sales tax:** the old owner-only GET `/sales-tax` (desk.js, one period, orders only) is kept as it was; the new GET `/reports/sales-tax?from=YYYY-MM&to=YYYY-MM` (owners and managers, at most 24 months, default the last 12; `&format=csv`) in `salestax.js` / `salestax.go` counts each order in its own local month (`localdate`), adds catering events that took place that month with sales tax added (price, plus the service charge when `catering_service_taxed`; tax at the current rate, the same sum as the invoice; held, used or let go, on or before today), the rate(s) in effect from `settings_history` (rate at the start of the month plus any change during it), refunds apart like the daily report (sales and tax not reduced), a `text` line per month, totals and a `note`. The Sales tax page (Money) now shows this month table with totals, Print (print CSS) and Download CSV, and is open to managers. Note: the old report's refund column was always 0 (it read a `created_at` column refunds don't have); left alone. Test: contract_lane_a15.py.

### Round 56 (lane A): copy last week tells the team and shows the cost; test jars per run; save-time audit
- **Copy last week:** POST `/schedule/copy-week` takes `notify` (default true). After a real copy each person gets one alert (tag `schedule`, "New shifts on the schedule": "Your shifts for the week of Mar 8: Mon 9 am–5 pm, Wed 4–11 pm"), but not for a week that is already over. Preview and result add `notify`, `tell` [{name, text}], `tellText` and `cost` {laborCents, hours, salesCents, basis (lastYear / recent / null), pct, targetPct, over, noRate, text}: the target week's wages after the copy (the schedule check's labor forecast: hours x pay rate, overtime and premium days like payroll) against sales after discounts in the same week last year, else the average week of the 4 full weeks before this one. A preview adds the shifts inside a savepoint / transaction and rolls them back (on Go the schedule id sequence still moves). Test: contract_lane_a14.py.
- **Contract tests:** cookie jars are per run (`jarpath()`); `CONTRACT_SPLIT_SECONDS=1` makes Go answer in a later second than Node did just before, which shows any check comparing a save time exactly. A sweep of 106 suites with it found only the old house check (already fixed).

### Round 55 (lane B): refunds tested against a fake provider, review asks after good catering ratings, supplier price creep
- **Fake payment provider (tests only):** `fakeproviders.js` / `fakeproviders.go` let `STRIPE_API_BASE` / `SQUARE_API_BASE` / `PAYPAL_API_BASE` replace the provider address for checkout, verify, refunds and every other Stripe/Square/PayPal call, but only when `BUZZHUB_TEST_PROVIDERS=1`, NODE_ENV/APP_ENV aren't `production`, no `RAILWAY_*` variable is set, that provider uses test keys (`sk_test_`, `SQUARE_ENVIRONMENT=sandbox`, `PAYPAL_ENVIRONMENT=sandbox`) and the address is http(s)://localhost or 127.0.0.1. Otherwise the real address is used and the reason is logged once. Railway runs `npm start` (NODE_ENV=production) and sets `RAILWAY_*` on every deploy, so it can't turn on there. `contract_lane_b13.py` runs the fake; `run_all.sh` starts the servers with the override for it.
- **Review ask:** setting `catering_review_ask_days` (default 2, 0 = off); migration 0067 adds `review_ask_at` / `review_sent_at` to `catering_hold_feedback`. The "catering feedback" job emails a 4-5 star client once with `review_url` ("Leave us a review"); no review link or no client email = nothing; ratings older than 30 days are skipped; without email it waits. Feedback list items add `reviewAsk` (soon / waiting / asked), `reviewAskedAt`, `reviewAskMessage`; feedback-check adds `asked`, `reviewSent`. Orders' ratings (desk.js) have no review follow-up, only the link on the rating page.
- **Supplier price creep:** GET `/suppliers/price-creep?days=90` (managers, 7-365) from received supplier orders (`po_lines.cost_cents`, `received_qty`): per supplier first vs last unit cost per item, rises, spend-weighted average change, extra a month at the volume bought; flagged above `price_creep_pct` (default 5, 0 = off). Shown at the top of Purchasing → Price watch.

### Round 55: house flake fixed, copy last week, certificate gaps, Command Center cards
- **contract_house.py:** failed when the Node and Go deposit saves landed in different seconds (`created_at` compared exactly). It now checks `created_at` only for its format. Ties in house.js / house.go sorts (temperature log, checklist runs, events, deposits) now break on id in both servers.
- **Copy last week's schedule:** POST `/schedule/copy-week {from, to, dryRun?}` (managers); skips people no longer on the team, approved time off, unavailability and duplicate starts, with a reason each; overnight shifts keep their next-day end; audited `schedule.copy_week`. Shifts page "Copy last week".
- **Certificates:** reminders at 30 and 7 days and after expiry already existed (`desk-alerts`); added the reminder on the expiry day itself, "1 day" wording, Needs you items for expired certificates, and an "Expiring soon" list on the Certificates page.
- **Command Center (client):** Store → Missed breaks (under 18 shown apart), Store → Supplier orders (drafts to check), catering ratings on the Catering card.
- **Fixed in round 56:** contract_backroom.py crashed once in about 10 runs this round with `KeyError: 'id'`. Cause: the suites' cookie jars had fixed `/tmp` paths, so two lanes running the same suite at once shared them; one run's login removed a jar the other was using, which then went out signed out (401 `Locked`) and stayed that way. The servers were fine. Jars are now per run (`jarpath()` in contractlib.py; see tests/README.md).
- **Fixed in round 56:** Square refunds used a random idempotency key per call and Stripe refunds sent none, so a double-click could refund twice (see round 56).
