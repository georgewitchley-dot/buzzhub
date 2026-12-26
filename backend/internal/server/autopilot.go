package server

import (
	"context"
	"crypto/subtle"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Autopilot and Command Center Link v1 (port of autopilot.js).
//
// Every background job (a.every) is listed in autopilot_jobs.json with a key, a plain name and what it does.
// Each one has an on/off switch kept in the main location's autopilot_jobs table, checked before every
// scheduled run, and a record of its last run, last success, last error and how many runs failed in a row.
// Runs that changed something go into a "Handled for you" feed for 72 hours.
//
// Each job has a scope. "platform" jobs look after BuzzHub itself (device sign-in housekeeping): the switch above is
// theirs, and the Command Center and Watchkeel can pause them or run them now. "account" jobs work on one location's
// own guests, team, records and files (reminders, alerts, clean-ups): each location's owner turns them on or off for
// that location in Settings > Business > Automations (autopilot_account_jobs in that location's schema, on unless
// turned off). The Command Center and Watchkeel only see their health and how many locations turned each one off.
//
// The same jobs, needs and feed power the Command Center's Today screen (/api/staff/command/autopilot) and the
// Watchkeel link (/api/watchkeel/v1/*, Bearer WATCHKEEL_LINK_KEY; 404 when the variable isn't set).
// Nothing personal goes out: counts and short titles only.

func init() { modules = append(modules, (*App).registerAutopilot) }

//go:embed autopilot_jobs.json
var autopilotJSON []byte

type jobMeta struct {
	Run   string `json:"run"`
	Key   string `json:"key"`
	Name  string `json:"name"`
	Desc  string `json:"desc"`
	Every string `json:"every"`
	Group string `json:"group"`
	Scope string `json:"scope"` // "platform" or "account"
}

// accountOwned is the answer when the Command Center or Watchkeel tries to switch or run an account job.
const accountOwned = "Each account's administrator controls this in the app."

func isAccountJob(key string) bool { return jobMetaKey[key].Scope == "account" }

var (
	jobMetas    []jobMeta
	jobMetaRun  = map[string]jobMeta{}
	jobMetaKey  = map[string]jobMeta{}
	versionOnce sync.Once
	appVersion  string
	linkSeenMu  sync.Mutex
	linkSeen    any // when Watchkeel last called with the right key (since this process started)
)

func init() {
	if err := json.Unmarshal(autopilotJSON, &jobMetas); err != nil {
		panic("autopilot_jobs.json: " + err.Error())
	}
	for _, m := range jobMetas {
		jobMetaRun[m.Run] = m
		jobMetaKey[m.Key] = m
	}
}

// iso turns a stored "YYYY-MM-DD HH:MM:SS" (UTC) into RFC 3339, or nil.
func iso(v any) any {
	s := str(v)
	if s == "" {
		return nil
	}
	if t, err := time.Parse("2006-01-02 15:04:05", s); err == nil {
		return t.UTC().Format(time.RFC3339)
	}
	return s
}

// firstLine keeps an error short: no SQL, no detail.
func firstLine(err error) string {
	s, _, _ := strings.Cut(err.Error(), "\n")
	if len(s) > 160 {
		s = s[:160]
	}
	return s
}

func (a *App) inMain(ctx context.Context, fn func(c *C) error) error {
	return a.db.In(ctx, "main", func(tx *store.Tx) error {
		return fn(&C{a: a, Tx: tx, Ctx: ctx, R: &http.Request{Header: http.Header{}}, W: newBuf()})
	})
}

// jobEnabled reads the switch; a job with no row yet is on (every job ran before switches existed).
func (a *App) jobEnabled(ctx context.Context, key string) bool {
	on := true
	_ = a.inMain(ctx, func(c *C) error {
		r, err := c.One(`SELECT enabled FROM autopilot_jobs WHERE key = ?`, key)
		if err == nil && r != nil {
			on = truthy(r["enabled"])
		}
		return nil
	})
	return on
}

// accountJobOn: is this account job on in the location c is in? On unless its owner turned it off. Platform jobs: always.
func (c *C) accountJobOn(key string) (bool, error) {
	if !isAccountJob(key) {
		return true, nil
	}
	r, err := c.One(`SELECT enabled FROM autopilot_account_jobs WHERE key = ?`, key)
	if err != nil {
		return false, err
	}
	return r == nil || truthy(r["enabled"]), nil
}

// accountJobs lists the account jobs with the switch of the location c is in, for its owner.
func (c *C) accountJobs() ([]M, error) {
	rows, err := c.All(`SELECT key FROM autopilot_account_jobs WHERE enabled = 0`)
	if err != nil {
		return nil, err
	}
	off := map[string]bool{}
	for _, r := range rows {
		off[str(r["key"])] = true
	}
	out := []M{}
	for _, m := range jobMetas {
		if m.Scope == "account" {
			out = append(out, M{"key": m.Key, "name": m.Name, "desc": m.Desc, "group": m.Group, "enabled": !off[m.Key]})
		}
	}
	return out, nil
}

// accountOffCounts: how many locations turned each account job off (counts only).
func (a *App) accountOffCounts(ctx context.Context) map[string]int64 {
	n := map[string]int64{}
	for _, slug := range a.allSlugs(ctx) {
		_ = a.db.In(ctx, slug, func(tx *store.Tx) error {
			rows, err := tx.All(ctx, `SELECT key FROM autopilot_account_jobs WHERE enabled = 0`)
			if err != nil {
				return err
			}
			for _, r := range rows {
				n[str(r["key"])]++
			}
			return nil
		})
	}
	return n
}

// moveGlobalPauses: an account job someone paused for everyone before locations had their own switches stays off.
// It becomes off in every location there is now (as that location's own setting), and the global pause is cleared.
// Safe to repeat. Returns how many jobs moved.
func (a *App) moveGlobalPauses(ctx context.Context) (int, error) {
	var paused []string
	if err := a.inMain(ctx, func(c *C) error {
		rows, err := c.All(`SELECT key FROM autopilot_jobs WHERE enabled = 0`)
		for _, r := range rows {
			if k := str(r["key"]); isAccountJob(k) {
				paused = append(paused, k)
			}
		}
		return err
	}); err != nil || len(paused) == 0 {
		return 0, err
	}
	now := store.Now()
	slugs := a.allSlugs(ctx)
	for _, slug := range slugs {
		if err := a.db.In(ctx, slug, func(tx *store.Tx) error {
			for _, k := range paused {
				if _, err := tx.Run(ctx, `INSERT INTO autopilot_account_jobs (key, enabled, changed_by, changed_at) VALUES (?, 0, 'Moved from the Command Center', ?) ON CONFLICT (key) DO NOTHING`, k, now); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return 0, err
		}
	}
	if err := a.inMain(ctx, func(c *C) error {
		for _, k := range paused {
			if _, err := c.Run(`UPDATE autopilot_jobs SET enabled = 1, changed_by = 'Moved to each location', changed_at = ? WHERE key = ?`, now, k); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return 0, err
	}
	a.log.Info("autopilot: paused account jobs moved to each location", "jobs", strings.Join(paused, ", "), "locations", len(slugs))
	return len(paused), nil
}

// runJob runs a job once in every location, then records how it went. Scheduled runs skip a job that is off
// or still running; a run asked for by the owner waits for a running one to finish.
func (a *App) runJob(ctx context.Context, j *job, manual bool) {
	if manual {
		j.mu.Lock()
	} else if !j.mu.TryLock() {
		return
	}
	defer j.mu.Unlock()
	account := isAccountJob(j.key)
	if !manual && !account && !a.jobEnabled(ctx, j.key) { // account jobs are switched per location, below
		return
	}
	if !manual && !licenseAllowsWrites() { // read-only or suspended licence: nothing runs on its own
		return
	}
	var firstErr error
	changed := 0
	for _, slug := range a.allSlugs(ctx) {
		jctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		err := a.db.In(jctx, slug, func(tx *store.Tx) error {
			c := &C{a: a, Tx: tx, Ctx: jctx, R: &http.Request{Header: http.Header{}}, W: newBuf()}
			if account { // this location's owner turned it off: leave this location out
				if on, err := c.accountJobOn(j.key); err != nil || !on {
					return err
				}
			}
			if err := j.fn(c); err != nil {
				return err
			}
			// a transaction id is only given out once something was written
			w, err := tx.Val(jctx, `SELECT (txid_current_if_assigned() IS NOT NULL)`)
			if err == nil && truthy(w) {
				changed++
			}
			return nil
		})
		cancel()
		if err != nil {
			a.log.Error("job failed", "job", j.name, "location", slug, "err", err)
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	if err := a.recordJob(ctx, j.key, firstErr, changed); err != nil {
		a.log.Error("autopilot record failed", "job", j.name, "err", err)
	}
}

func (a *App) recordJob(ctx context.Context, key string, runErr error, changed int) error {
	now := store.Now()
	var lastOK any
	errText, streak := "", 0
	if runErr != nil {
		errText, streak = firstLine(runErr), 1
	} else {
		lastOK = now
	}
	return a.inMain(ctx, func(c *C) error {
		if _, err := c.Run(`INSERT INTO autopilot_jobs (key, enabled, last_run, last_ok, last_err, streak, runs) VALUES (?, 1, ?, ?, ?, ?, 1)
			ON CONFLICT (key) DO UPDATE SET last_run = excluded.last_run, last_ok = COALESCE(excluded.last_ok, autopilot_jobs.last_ok), last_err = excluded.last_err,
			streak = CASE WHEN excluded.last_err = '' THEN 0 ELSE autopilot_jobs.streak + 1 END, runs = autopilot_jobs.runs + 1`, key, now, lastOK, errText, streak); err != nil {
			return err
		}
		if changed == 0 || runErr != nil {
			return nil
		}
		// one feed line per job per hour, counting the runs that changed something
		last, err := c.One(`SELECT id FROM autopilot_feed WHERE job = ? AND at >= datetime('now','-1 hour') ORDER BY at DESC, id DESC LIMIT 1`, key)
		if err != nil {
			return err
		}
		if last != nil {
			_, err = c.Run(`UPDATE autopilot_feed SET at = ?, n = n + 1 WHERE id = ?`, now, last["id"])
			return err
		}
		if _, err := c.Run(`INSERT INTO autopilot_feed (job, at, n) VALUES (?, ?, 1)`, key, now); err != nil {
			return err
		}
		_, err = c.Run(`DELETE FROM autopilot_feed WHERE at < datetime('now','-72 hours')`)
		return err
	})
}

func (a *App) jobByKey(key string) *job {
	for _, j := range a.jobs {
		if j.key == key {
			return j
		}
	}
	return nil
}

/* ---------- views ---------- */

// account jobs: "enabled" is always true here (each location has its own switch); accountsOff counts the locations
// that turned it off.
func jobView(m jobMeta, r store.Row, off map[string]int64) M {
	v := M{"key": m.Key, "name": m.Name, "desc": m.Desc, "group": m.Group, "every": m.Every, "enabled": true,
		"lastRun": nil, "lastOk": nil, "lastErr": "", "streak": int64(0), "scope": m.Scope}
	if m.Scope == "account" {
		v["accountsOff"] = off[m.Key]
	}
	if r != nil {
		if m.Scope != "account" {
			v["enabled"] = truthy(r["enabled"])
		}
		v["lastRun"], v["lastOk"] = iso(r["last_run"]), iso(r["last_ok"])
		v["lastErr"], v["streak"] = str(r["last_err"]), i64(r["streak"])
	}
	return v
}

// autopilotJobs lists every job in the main location's records (c must be in main).
func (c *C) autopilotJobs(off map[string]int64) ([]M, error) {
	rows, err := c.All(`SELECT * FROM autopilot_jobs`)
	if err != nil {
		return nil, err
	}
	by := map[string]store.Row{}
	for _, r := range rows {
		by[str(r["key"])] = r
	}
	out := []M{}
	for _, m := range jobMetas {
		out = append(out, jobView(m, by[m.Key], off))
	}
	return out, nil
}

func feedText(name string, n int64) string {
	if n > 1 {
		return fmt.Sprintf("%s made updates (%d runs)", name, n)
	}
	return name + " made updates"
}

func (c *C) autopilotFeed() ([]M, error) {
	rows, err := c.All(`SELECT job, at, n FROM autopilot_feed WHERE at >= datetime('now','-72 hours') ORDER BY at DESC, id DESC LIMIT 30`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		m, ok := jobMetaKey[str(r["job"])]
		if !ok {
			continue
		}
		out = append(out, M{"at": iso(r["at"]), "text": feedText(m.Name, i64(r["n"])), "path": "/command/#autopilot"})
	}
	return out, nil
}

// autopilotLocation is one location's key numbers and what needs the owner there.
func (c *C) autopilotLocation(prefix string) (M, []M, error) {
	o, err := c.commandOverview()
	if err != nil {
		return nil, nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	sales := o["sales"].(M)
	p := o["products"].(M)
	cl := o["close"].(M)
	on := o["online"].(M)
	needs := []M{}
	add := func(id, sev, title, detail, at, hash string) {
		needs = append(needs, M{"id": c.Slug() + ":" + id, "severity": sev, "title": prefix + title, "detail": detail, "at": at, "path": "/command/#" + hash})
	}
	plural := func(n int, one, many string) string {
		if n == 1 {
			return "1 " + one
		}
		return fmt.Sprintf("%d %s", n, many)
	}
	if n := p["soldOut"].(int); n > 0 {
		add("sold-out", "urgent", plural(n, "menu item is sold out", "menu items are sold out"), "Still on the menu. Take them off or restock.", now, "menu")
	}
	if n := i64(cl["tempsOut24h"]); n > 0 {
		add("temps", "urgent", plural(int(n), "temperature out of range", "temperatures out of range"), "Logged in the last 24 hours.", now, "store")
	}
	if n := p["low"].(int); n > 0 {
		add("low-stock", "soon", plural(n, "menu item is running low", "menu items are running low"), "Restock before they sell out.", now, "menu")
	}
	if on["enabled"] == true && on["level"] == "paused" {
		add("online-paused", "soon", "Online ordering is paused", "Guests can't order online until it resumes.", now, "menu")
	}
	pace, err := c.watchPaceView()
	if err != nil {
		return nil, nil, err
	}
	if pace["behind"] == true {
		add("pace", "soon", fmt.Sprintf("Sales are at %v%% of a normal %s", pace["ratio"], pace["weekday"]), "Counted up to this time of day.", now, "sales")
	}
	locks, err := c.lockchangeLate()
	if err != nil {
		return nil, nil, err
	}
	if locks > 0 {
		add("lock-changes", "soon", plural(locks, "lock or alarm code still to change", "locks or alarm codes still to change"), "A key, fob or code went missing over a week ago. See Back office, Keys and gear.", now, "store")
	}
	pest, err := c.backroomPestStatus()
	if err != nil {
		return nil, nil, err
	}
	if pest["overdue"] == true {
		add("pest-visit", "soon", "Pest control visit is overdue", fmt.Sprintf("It was due on %s. Book it, then log the visit in the Pest control log.", str(pest["nextDue"])), now, "store")
	} else if nd := str(pest["nextDue"]); nd != "" && i64(pest["daysToNext"]) <= 7 {
		title := "Pest control visit is due today"
		if d := i64(pest["daysToNext"]); d != 0 {
			title = "Pest control visit due in " + plural(int(d), "day", "days")
		}
		add("pest-visit", "info", title, fmt.Sprintf("Due on %s. Check it is booked.", nd), now, "store")
	}
	owed, err := c.caterholdOwed()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range owed {
		add(fmt.Sprintf("catering-owed-%d", i64(x["id"])), "soon", "Balance owed for "+str(x["name"]),
			fmt.Sprintf("%s still to collect. The event was on %s. Record payments on the Scale for catering page.", watchMoney(i64(x["owedCents"])), str(x["eventDate"])), now, "store")
	}
	catReqs, err := c.caterreqOpen()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range catReqs {
		add(fmt.Sprintf("cat-request-%d", i64(x["id"])), "soon", str(x["title"]), str(x["detail"]), now, "store/catering")
	}
	catAllergy, err := c.caterallergyDue()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range catAllergy {
		add(fmt.Sprintf("cat-allergy-%d", i64(x["id"])), "soon", str(x["title"]), str(x["detail"]), now, "store/catering")
	}
	// round 63: a spending type at or over its monthly budget (monthbudget.go); no Command Center section for budgets, so Suppliers
	budOver, err := c.monthbudgetOver()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range budOver {
		add("budget-over-"+str(x["key"]), "soon", str(x["title"]), str(x["detail"]), now, "sales/books")
	}
	// round 64: petty cash spends without a receipt (pettycash.go)
	petty, err := c.pettycashReceiptsDue()
	if err != nil {
		return nil, nil, err
	}
	if petty != nil {
		add("petty-receipts", "info", str(petty["title"]), str(petty["detail"]), now, "sales/books")
	}
	nodep, err := c.caterholdNoDeposit()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range nodep {
		add(fmt.Sprintf("catering-deposit-%d", i64(x["id"])), "soon", "No deposit yet for "+str(x["name"]),
			fmt.Sprintf("%s quoted and nothing paid yet. The event is on %s. Record the deposit on the Scale for catering page.", watchMoney(i64(x["priceCents"])), str(x["eventDate"])), now, "store")
	}
	ohu, err := c.otheadsList()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range ohu["people"].([]M) {
		if x["covered"].(bool) {
			continue
		}
		title := str(x["name"]) + " is in overtime"
		if !x["already"].(bool) {
			title = str(x["name"]) + " goes into overtime at " + str(x["crossLabel"])
		}
		add(fmt.Sprintf("overtime-%d", i64(x["userId"])), "soon", title, str(x["text"]), now, "store")
	}
	waste, err := c.wasteWatch()
	if err != nil {
		return nil, nil, err
	}
	if waste["over"].(bool) {
		add("waste", "soon", fmt.Sprintf("Waste is at %s%% of sales", wasteNumText(f64(waste["pct"]))),
			fmt.Sprintf("%s Your line is %s%%. See the Waste log.", str(waste["text"]), wasteNumText(f64(waste["alertPct"]))), now, "store")
	}
	creep, err := c.priceCreepFlagged()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range creep {
		add(fmt.Sprintf("price-creep-%d", i64(x["supplierId"])), "info", str(x["name"])+" prices are creeping up", str(x["text"])+" See Purchasing, Price watch.", now, "store")
	}
	rs, err := c.refundsStuck()
	if err != nil {
		return nil, nil, err
	}
	if n := i64(rs["count"]); n > 0 {
		title := fmt.Sprintf("%d refunds have no clear answer yet", n)
		if n == 1 {
			title = "A refund has no clear answer yet"
		}
		add("refunds-stuck", "soon", title, str(rs["text"])+" Then mark each one refunded or not refunded.", now, "store/stuckref")
	}
	expired, err := c.deskExpiredCerts()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range expired {
		add(fmt.Sprintf("cert-expired-%d", i64(x["id"])), "soon", fmt.Sprintf("%s's %s has expired", str(x["name"]), str(x["kind"])),
			fmt.Sprintf("It expired on %s. Once it is renewed, add the new one on the Certificates page.", str(x["expires"])), now, "store")
	}
	renewals, err := c.certrenewPending()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range renewals {
		add(fmt.Sprintf("cert-renewal-%d", i64(x["id"])), "soon", fmt.Sprintf("%s sent a renewed %s", str(x["name"]), str(x["kind"])),
			fmt.Sprintf("New expiry date %s. Check the photo, then approve it on the Certificates page.", str(x["expires"])), now, "store")
	}
	taxdue, err := c.taxfilingDue()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range taxdue {
		sev := "soon"
		if x["late"] == true {
			sev = "urgent"
		}
		add("salestax-"+str(x["period"]), sev, str(x["title"]), str(x["text"]), now, "sales/tax")
	}
	autoSkipped, err := c.copyweekAutoSkipped()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range autoSkipped {
		add(fmt.Sprintf("template-auto-%d", i64(x["id"])), "soon", str(x["title"]), str(x["detail"]), now, "store")
	}
	claimsStale, err := c.equipcareStale()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range claimsStale {
		add(fmt.Sprintf("eq-claim-%d", i64(x["id"])), "soon", str(x["title"]), str(x["detail"]), now, "store/equipment")
	}
	invOverdue, err := c.invcreditOverdue()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range invOverdue {
		add(fmt.Sprintf("inv-overdue-%d", i64(x["id"])), "soon", str(x["title"]), str(x["detail"]), now, "sales/invoices")
	}
	planStep, err := c.invplanStepList()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range planStep {
		add(fmt.Sprintf("inv-plan-step-%d", i64(x["id"])), "soon", str(x["title"]), str(x["detail"]), now, "sales/invoices")
	}
	overContract, err := c.supplierscoreOverRecent()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range overContract {
		add(fmt.Sprintf("over-contract-%d", i64(x["poId"])), "soon", str(x["supplier"])+" charged more than agreed", str(x["text"])+" See Purchasing, Supplier contracts.", now, "store/suppliers")
	}
	poLate, err := c.poexpectLateList()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range poLate {
		add(fmt.Sprintf("po-late-%d", i64(x["poId"])), "soon", str(x["title"]), str(x["detail"]), now, "store/orders")
	}
	poUnconfirmed, err := c.supconfirmUnconfirmed()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range poUnconfirmed {
		add(fmt.Sprintf("po-unconfirmed-%d", i64(x["poId"])), "soon", str(x["title"]), str(x["detail"]), now, "store/orders")
	}
	poCreditStale, err := c.pofollowCreditStale()
	if err != nil {
		return nil, nil, err
	}
	for _, x := range poCreditStale {
		add(fmt.Sprintf("po-credit-stale-%d", i64(x["poId"])), "soon", str(x["title"]), str(x["detail"]), now, "store/orders")
	}
	// round 63: shown on the Books card
	depUnc, err := c.depositsUncovered()
	if err != nil {
		return nil, nil, err
	}
	if depUnc != nil {
		add("dep-uncovered", "soon", str(depUnc["title"]), str(depUnc["detail"]), now, "sales/books")
	}
	mailFail, err := c.emaillogFailing()
	if err != nil {
		return nil, nil, err
	}
	if mailFail != nil {
		add("emails-failed", "soon", str(mailFail["title"]), str(mailFail["text"]), now, "store/emails")
	}
	if d, ok := cl["drawer"].(M); ok {
		if diff := i64(d["diffCents"]); diff <= -500 || diff >= 500 {
			word := "short"
			if diff > 0 {
				word = "over"
			}
			if diff < 0 {
				diff = -diff
			}
			add("drawer", "info", fmt.Sprintf("Last cash drawer was %s %s", word, watchMoney(diff)), "Check the count in Cash.", str(iso(d["closedAt"])), "store")
		}
	}
	k := M{"today": i64(sales["today"].(M)["cents"]), "week": i64(sales["week"].(M)["cents"]),
		"monthCents": i64(sales["month"].(M)["cents"]), "monthChecks": i64(sales["month"].(M)["checks"]),
		"open": i64(o["openOrders"]), "soldOut": int64(p["soldOut"].(int))}
	return k, needs, nil
}

// autopilotStatus is the whole Link v1 status, built from every location.
func (a *App) autopilotStatus(ctx context.Context, base string) (M, error) {
	off := a.accountOffCounts(ctx)
	start := time.Now()
	dbOK := true
	var jobs, feed []M
	if err := a.inMain(ctx, func(c *C) error {
		var err error
		if _, err = c.Val(`SELECT 1`); err != nil {
			return err
		}
		if jobs, err = c.autopilotJobs(off); err != nil {
			return err
		}
		feed, err = c.autopilotFeed()
		return err
	}); err != nil {
		dbOK = false
	}
	dbMs := time.Since(start).Milliseconds()
	slugs := a.allSlugs(ctx)
	tot := M{"today": int64(0), "week": int64(0), "monthCents": int64(0), "monthChecks": int64(0), "open": int64(0), "soldOut": int64(0)}
	needs := []M{}
	for _, slug := range slugs {
		err := a.db.In(ctx, slug, func(tx *store.Tx) error {
			c := &C{a: a, Tx: tx, Ctx: ctx, R: &http.Request{Header: http.Header{}}, W: newBuf()}
			prefix := ""
			if len(slugs) > 1 {
				prefix = c.S()["business_name"] + ": "
			}
			k, n, err := c.autopilotLocation(prefix)
			if err != nil {
				return err
			}
			for key, v := range k {
				tot[key] = i64(tot[key]) + i64(v)
			}
			needs = append(needs, n...)
			return nil
		})
		if err != nil {
			a.log.Error("autopilot status", "location", slug, "err", err)
			dbOK = false
		}
	}
	failing := 0
	for _, j := range jobs {
		if j["enabled"] == true && i64(j["streak"]) >= 3 {
			failing++
			needs = append([]M{{"id": "job:" + str(j["key"]), "severity": "urgent", "title": str(j["name"]) + " keeps failing",
				"detail": fmt.Sprintf("The last %d runs failed. The next run tries again.", i64(j["streak"])), "at": j["lastRun"], "path": "/command/#autopilot"}}, needs...)
		}
	}
	rank := map[string]int{"urgent": 0, "soon": 1, "info": 2}
	sortStable(needs, func(x, y M) bool { return rank[str(x["severity"])] < rank[str(y["severity"])] })
	avg := int64(0)
	if n := i64(tot["monthChecks"]); n > 0 {
		avg = (i64(tot["monthCents"]) + n/2) / n
	}
	status := "up"
	if !dbOK {
		status = "down"
	} else if failing > 0 {
		status = "degraded"
	}
	if jobs == nil {
		jobs = []M{}
	}
	if feed == nil {
		feed = []M{}
	}
	return M{
		"app": "buzzhub", "name": "BuzzHub", "version": buildVersion(), "at": time.Now().UTC().Format(time.RFC3339),
		"command": strings.TrimRight(base, "/") + "/command/",
		"health":  M{"status": status, "checks": []M{{"name": "Database", "ok": dbOK, "ms": dbMs}, {"name": "Autopilot", "ok": failing == 0, "ms": 0}}},
		"kpis": []M{
			{"key": "sales_today", "label": "Sales today", "value": tot["today"], "unit": "cents"},
			{"key": "sales_7d", "label": "Last 7 days", "value": tot["week"], "unit": "cents"},
			{"key": "avg_check_30d", "label": "Average check, 30 days", "value": avg, "unit": "cents"},
			{"key": "open_orders", "label": "Open orders", "value": tot["open"], "unit": "count"},
			{"key": "sold_out", "label": "Sold out", "value": tot["soldOut"], "unit": "count"},
		},
		"needs": needs, "jobs": jobs, "feed": feed,
	}, nil
}

func sortStable(xs []M, less func(a, b M) bool) {
	for i := 1; i < len(xs); i++ {
		for k := i; k > 0 && less(xs[k], xs[k-1]); k-- {
			xs[k], xs[k-1] = xs[k-1], xs[k]
		}
	}
}

// buildVersion is the deploy's git sha (Railway sets RAILWAY_GIT_COMMIT_SHA), else APP_VERSION, else "dev".
func buildVersion() string {
	versionOnce.Do(func() {
		for _, k := range []string{"APP_VERSION", "RAILWAY_GIT_COMMIT_SHA", "SOURCE_VERSION"} {
			if v := strings.TrimSpace(os.Getenv(k)); v != "" {
				if len(v) > 12 {
					v = v[:12]
				}
				appVersion = v
				return
			}
		}
		appVersion = "dev"
	})
	return appVersion
}

// setJob switches a job on or off, or runs it now, and answers the job.
func (a *App) setJob(ctx context.Context, key string, b valid.M, who string) (M, error) {
	m, ok := jobMetaKey[key]
	j := a.jobByKey(key)
	if !ok || j == nil {
		return nil, notFound("No job with that name")
	}
	if m.Scope != "platform" { // each location's owner controls it; nothing changes here
		return nil, conflict(accountOwned)
	}
	if b["enabled"] == nil && b["run"] != true {
		return nil, bad(`Send {"enabled": true|false} or {"run": true}`)
	}
	if on, isBool := b["enabled"].(bool); isBool {
		v := 0
		if on {
			v = 1
		}
		if err := a.inMain(ctx, func(c *C) error {
			if _, err := c.Run(`INSERT INTO autopilot_jobs (key, enabled, changed_by, changed_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled, changed_by = excluded.changed_by, changed_at = excluded.changed_at`, key, v, who, store.Now()); err != nil {
				return err
			}
			word := "off"
			if on {
				word = "on"
			}
			return c.AuditAs(nil, "autopilot.switch", fmt.Sprintf("%s %s (%s)", m.Name, word, who), "")
		}); err != nil {
			return nil, err
		}
	}
	if b["run"] == true {
		rctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		a.runJob(rctx, j, true)
		cancel()
	}
	var out M
	err := a.inMain(ctx, func(c *C) error {
		r, err := c.One(`SELECT * FROM autopilot_jobs WHERE key = ?`, key)
		out = jobView(m, r, nil)
		return err
	})
	return out, err
}

var jobBody = valid.Object(map[string]valid.Schema{"enabled": valid.Bool().Optional(), "run": valid.Bool().Optional()})

/* ---------- routes ---------- */

// linkAuth checks "Authorization: Bearer <WATCHKEEL_LINK_KEY>". With no key set the link doesn't exist (404).
func linkAuth(r *http.Request) (int, string) {
	key := os.Getenv("WATCHKEEL_LINK_KEY")
	if key == "" {
		return 404, "Not found"
	}
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || subtle.ConstantTimeCompare([]byte(strings.TrimSpace(got)), []byte(key)) != 1 {
		return 401, "That link key is not right"
	}
	linkSeenMu.Lock()
	linkSeen = time.Now().UTC().Format(time.RFC3339)
	linkSeenMu.Unlock()
	return 0, ""
}

func (a *App) registerAutopilot(rt *router) {
	linkLim := a.lim(newLimiter(60, time.Minute), "Too many requests. Slow down.", false)
	link := func(next func(w http.ResponseWriter, r *http.Request)) http.Handler {
		return linkLim(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if code, msg := linkAuth(r); code != 0 {
				writeJSON(w, code, M{"error": msg})
				return
			}
			next(w, r)
		}))
	}
	rt.mux.Handle("GET /api/watchkeel/v1/status", link(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		st, err := a.autopilotStatus(ctx, (&C{a: a, R: r}).PublicBase())
		if err != nil {
			writeJSON(w, 500, M{"error": "Server error"})
			return
		}
		writeJSON(w, 200, st)
	}))
	rt.mux.Handle("POST /api/watchkeel/v1/jobs/{key}", link(func(w http.ResponseWriter, r *http.Request) {
		var raw any
		if err := readJSON(r, &raw); err != nil {
			writeJSON(w, 400, M{"error": "Invalid input"})
			return
		}
		b, err := valid.Obj(jobBody, raw)
		if err != nil {
			writeJSON(w, 400, M{"error": err.Error()})
			return
		}
		j, err := a.setJob(r.Context(), r.PathValue("key"), b, "Watchkeel")
		if err != nil {
			if he, ok := err.(*HTTPError); ok {
				writeJSON(w, he.Status, M{"error": he.Msg})
				return
			}
			writeJSON(w, 500, M{"error": "Server error"})
			return
		}
		writeJSON(w, 200, j)
	}))

	// The Command Center's own view of the same thing (signed-in owners and managers).
	rt.staff("GET /command/autopilot", "manager", func(c *C) error {
		ctx, cancel := context.WithTimeout(c.Ctx, 15*time.Second)
		defer cancel()
		st, err := a.autopilotStatus(ctx, c.PublicBase())
		if err != nil {
			return err
		}
		linkSeenMu.Lock()
		st["link"] = M{"configured": os.Getenv("WATCHKEEL_LINK_KEY") != "", "lastSeen": linkSeen}
		linkSeenMu.Unlock()
		return c.JSON(st)
	})
	rt.staff("POST /command/jobs/{key}", "owner", func(c *C) error {
		b, err := c.Body(jobBody)
		if err != nil {
			return err
		}
		j, err := a.setJob(c.Ctx, c.Param("key"), b, c.U.Name)
		if err != nil {
			return err
		}
		return c.JSON(j)
	})

	// Settings > Business > Automations: this location's owner turns the account jobs on or off for this location.
	rt.staff("GET /automations", "owner", func(c *C) error {
		list, err := c.accountJobs()
		if err != nil {
			return err
		}
		c.W.Header().Set("Cache-Control", "private, no-store")
		return c.JSON(M{"jobs": list})
	})
	rt.staff("PUT /automations/{key}", "owner", func(c *C) error {
		m, ok := jobMetaKey[c.Param("key")]
		if !ok || m.Scope != "account" {
			return notFound("No automation with that name")
		}
		b, err := c.Body(automationBody)
		if err != nil {
			return err
		}
		on, v, word := b["enabled"] == true, 0, "off"
		if on {
			v, word = 1, "on"
		}
		if _, err := c.Run(`INSERT INTO autopilot_account_jobs (key, enabled, changed_by, changed_at) VALUES (?, ?, ?, ?)
			ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled, changed_by = excluded.changed_by, changed_at = excluded.changed_at`, m.Key, v, c.U.Name, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("automation.switch", m.Name+" "+word); err != nil {
			return err
		}
		c.W.Header().Set("Cache-Control", "private, no-store")
		return c.JSON(M{"key": m.Key, "name": m.Name, "desc": m.Desc, "group": m.Group, "enabled": on})
	})
}

var automationBody = valid.Object(map[string]valid.Schema{"enabled": valid.Bool()})
