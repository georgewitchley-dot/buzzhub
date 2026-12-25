package server

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of safety.js (round 31): fire and safety gear checks (extinguishers, first-aid kits, AED, eyewash, alarms)
// with due dates and expiry, and delivery app payouts (paste the app's order report, enter each payout, see what
// doesn't add up).
// (The tables are created by migrations/0011_safety.sql.)

func init() { modules = append(modules, (*App).registerSafety) }

// safetyKinds is KINDS: the gear kinds and their default check interval in days (in the order Node lists them).
var (
	safetyKindNames = []string{"extinguisher", "first_aid", "aed", "eyewash", "alarm", "sprinkler", "emergency_light", "other"}
	safetyKindDays  = map[string]int64{"extinguisher": 30, "first_aid": 30, "aed": 30, "eyewash": 7, "alarm": 30, "sprinkler": 90, "emergency_light": 30, "other": 30}
)

/* ---------- JS-like helpers ---------- */

// safetyDaysBetween is daysBetween(a, b): whole days from one YYYY-MM-DD to another.
func safetyDaysBetween(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return roundJS(tb.Sub(ta).Hours() / 24)
}

func safetyDayField(msg string) *valid.StringS { return valid.String().Refine(backbarValidDay, msg) }

// safetyQ is req.query[name] when it is a single string (Express gives an array for a repeated key).
func safetyQ(c *C, name string) (string, bool) {
	v, ok := c.R.URL.Query()[name]
	if !ok || len(v) != 1 {
		return "", false
	}
	return v[0], true
}

// safetyQNum is Number(req.query[name]); NaN when absent or repeated.
func safetyQNum(c *C, name string) float64 {
	s, ok := safetyQ(c, name)
	if !ok {
		return math.NaN()
	}
	if f, ok := huddleJSNumber(s); ok {
		return f
	}
	return math.NaN()
}

func (c *C) safetyBiz() string { return c.S()["business_name"] }

/* ---------- fire and safety gear ---------- */

func safetyGearSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(60), "kind", valid.Enum(safetyKindNames...),
		"location", valid.String().Trim().Max(60).Default(""), "everyDays", valid.Int().Min(1).Max(365).Optional(),
		"expires", safetyDayField("Pick a real date").Nullable().Optional(), "notes", valid.String().Trim().Max(300).Default(""))
}

// safetyGearArgs is the column values of a parsed gear body: everyDays ?? KINDS[kind], and expires (null by default).
func safetyGearArgs(b valid.M) (every int64, expires any) {
	every = safetyKindDays[str(b["kind"])]
	if v, ok := b["everyDays"]; ok && v != nil {
		every = i64(v)
	}
	return every, b["expires"]
}

func (c *C) safetyGear(id any) (store.Row, error) {
	return c.backbarActive("safety_gear", id)
}

const safetyCheckSQL = `SELECT c.*, u.name by_name FROM safety_checks c LEFT JOIN users u ON u.id = c.user_id WHERE c.gear_id = ? ORDER BY c.at DESC, c.id DESC`

func (c *C) safetyGearView(g store.Row, today string) (M, error) {
	l, err := c.One(safetyCheckSQL+` LIMIT 1`, g["id"])
	if err != nil {
		return nil, err
	}
	var nextDue any
	status := "never"
	var last any
	if l != nil {
		nd := addDays(str(sideworkLocalDateOf(l["at"], opsTZ(c))), int(i64(g["every_days"])))
		nextDue = nd
		switch {
		case !truthy(l["ok"]):
			status = "problem"
		case nd < today:
			status = "overdue"
		case nd <= addDays(today, 3):
			status = "due"
		default:
			status = "ok"
		}
		last = M{"at": l["at"], "by": orNil(l["by_name"]), "ok": truthy(l["ok"]), "note": l["note"]}
	}
	var expires, expiresIn any
	expiring := false
	if truthy(g["expires"]) {
		expires = g["expires"]
		n := safetyDaysBetween(today, str(g["expires"]))
		expiresIn = n
		expiring = n <= 30
	}
	return M{"id": g["id"], "name": g["name"], "kind": g["kind"], "location": g["location"], "everyDays": g["every_days"], "expires": expires, "expiresIn": expiresIn,
		"expiring": expiring, "notes": g["notes"], "lastCheck": last, "nextDue": nextDue, "status": status}, nil
}

func (c *C) safetyAllGear() ([]M, error) {
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM safety_gear WHERE active = 1`)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		for _, k := range []string{"kind", "location", "name"} {
			if x := upkeepCmp(str(a[k]), str(b[k])); x != 0 {
				return x < 0
			}
		}
		return i64(a["id"]) < i64(b["id"])
	})
	out := []M{}
	for _, g := range rows {
		v, err := c.safetyGearView(g, today)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

// safetySweep is h.safetySweep: once per due date, tell managers what's overdue, and what expires within 14 days.
func (c *C) safetySweep() error {
	once := func(key string) (bool, error) {
		r, err := c.Run(`INSERT INTO safety_alerts (key, at) VALUES (?, ?) ON CONFLICT DO NOTHING`, key, store.Now())
		return r.Changes > 0, err
	}
	list, err := c.safetyAllGear()
	if err != nil {
		return err
	}
	late := []string{}
	for _, g := range list {
		if g["status"] != "overdue" {
			continue
		}
		ok, err := once(fmt.Sprintf("due-%v-%v", g["id"], g["nextDue"]))
		if err != nil {
			return err
		}
		if ok {
			s := str(g["name"])
			if loc := str(g["location"]); loc != "" {
				s += " (" + loc + ")"
			}
			late = append(late, s)
		}
	}
	if len(late) > 0 {
		c.upkeepTellManagers(c.safetyBiz()+": safety checks overdue", strings.Join(late, ", "), "/safety-gear", "safety-due")
	}
	exp := []string{}
	for _, g := range list {
		if g["expiresIn"] == nil || i64(g["expiresIn"]) > 14 {
			continue
		}
		ok, err := once(fmt.Sprintf("exp-%v-%v", g["id"], g["expires"]))
		if err != nil {
			return err
		}
		if ok {
			n := i64(g["expiresIn"])
			s := str(g["name"]) + " "
			switch {
			case n < 0:
				s += "expired"
			case n == 1:
				s += "expires in 1 day"
			default:
				s += fmt.Sprintf("expires in %d days", n)
			}
			exp = append(exp, s)
		}
	}
	if len(exp) > 0 {
		c.upkeepTellManagers(c.safetyBiz()+": safety gear expiring", strings.Join(exp, ", "), "/safety-gear", "safety-exp")
	}
	return nil
}

/* ---------- delivery app payouts ---------- */

func safetyAppSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name the app").Max(40), "commissionPct", valid.Number().Min(0).Max(50).Default(0))
}

func safetyCents(min float64) *valid.NumberS { return valid.Int().Min(min).Max(10_000_000) }

func safetyRowSchema() *valid.ObjectS {
	return valid.Ordered("ref", valid.String().Trim().MinMsg(1, "Every row needs an order number").Max(60), "day", safetyDayField("Every row needs a real date"),
		"subtotalCents", safetyCents(0), "taxCents", safetyCents(0).Default(0), "tipCents", safetyCents(0).Default(0), "commissionCents", safetyCents(0).Default(0),
		"feesCents", safetyCents(0).Default(0), "adjustCents", safetyCents(-10_000_000).Default(0))
}

func safetyNet(o store.Row) int64 {
	return i64(o["subtotal_cents"]) + i64(o["tax_cents"]) + i64(o["tip_cents"]) - i64(o["commission_cents"]) - i64(o["fees_cents"]) + i64(o["adjust_cents"])
}

func safetyExpComm(o, a store.Row) int64 {
	return roundJS((float64(i64(o["subtotal_cents"])) * f64(a["commission_pct"])) / 100)
}

func safetyOvercharged(o, a store.Row) bool {
	return i64(o["commission_cents"]) > safetyExpComm(o, a)+1
}

func (c *C) safetyCovered(appID any) ([]store.Row, error) {
	return c.All(`SELECT period_from, period_to FROM app_payouts WHERE app_id = ?`, appID)
}

func safetyIsPaid(o store.Row, cov []store.Row) bool {
	d := str(o["day"])
	for _, p := range cov {
		if d >= str(p["period_from"]) && d <= str(p["period_to"]) {
			return true
		}
	}
	return false
}

func (c *C) safetyCheckName(name string, id int64) error {
	same, err := c.sideworkSameName("delivery_apps", name, id)
	if err != nil {
		return err
	}
	if same {
		return conflict("That app is already on the list")
	}
	return nil
}

const safetyPaySQL = `SELECT p.*, a.name app_name FROM app_payouts p JOIN delivery_apps a ON a.id = p.app_id`

func (c *C) safetyPayoutView(p store.Row) (M, error) {
	os, err := c.All(`SELECT * FROM app_orders WHERE app_id = ? AND day >= ? AND day <= ?`, p["app_id"], p["period_from"], p["period_to"])
	if err != nil {
		return nil, err
	}
	var expected int64
	for _, o := range os {
		expected += safetyNet(o)
	}
	diff := i64(p["amount_cents"]) - expected
	status := "over"
	if diff >= -5 && diff <= 5 {
		status = "match"
	} else if diff < 0 {
		status = "short"
	}
	return M{"id": p["id"], "appId": p["app_id"], "app": p["app_name"], "from": p["period_from"], "to": p["period_to"], "amountCents": p["amount_cents"], "receivedOn": p["received_on"],
		"ref": p["ref"], "note": p["note"], "orders": len(os), "expectedCents": expected, "diffCents": diff, "status": status}, nil
}

func (c *C) safetyPayoutViews(rows []store.Row) error {
	out := []M{}
	for _, p := range rows {
		v, err := c.safetyPayoutView(p)
		if err != nil {
			return err
		}
		out = append(out, v)
	}
	return c.JSON(out)
}

func (a *App) registerSafety(rt *router) {
	/* ================= fire and safety gear ================= */
	rt.staff("GET /safety-gear", "staff", func(c *C) error {
		list, err := c.safetyAllGear()
		if err != nil {
			return err
		}
		var overdue, due, problems, expiring int
		for _, g := range list {
			switch g["status"] {
			case "overdue", "never":
				overdue++
			case "due":
				due++
			case "problem":
				problems++
			}
			if g["expiring"] == true {
				expiring++
			}
		}
		return c.JSON(M{"list": list, "counts": M{"overdue": overdue, "due": due, "problems": problems, "expiring": expiring}})
	})
	rt.staff("POST /safety-gear", "manager", func(c *C) error {
		b, err := c.Body(safetyGearSchema())
		if err != nil {
			return err
		}
		every, expires := safetyGearArgs(b)
		r, err := c.Run(`INSERT INTO safety_gear (name, kind, location, every_days, expires, notes) VALUES (?,?,?,?,?,?)`, b["name"], b["kind"], b["location"], every, expires, b["notes"])
		if err != nil {
			return err
		}
		if err := c.Audit("safety.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("safety")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /safety-gear/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.safetyGear(id)
		if err != nil {
			return err
		}
		b, err := c.Body(safetyGearSchema())
		if err != nil {
			return err
		}
		every, expires := safetyGearArgs(b)
		if _, err := c.Run(`UPDATE safety_gear SET name = ?, kind = ?, location = ?, every_days = ?, expires = ?, notes = ? WHERE id = ?`,
			b["name"], b["kind"], b["location"], every, expires, b["notes"], g["id"]); err != nil {
			return err
		}
		c.Notify("safety")
		return c.OK()
	})
	rt.staff("DELETE /safety-gear/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.safetyGear(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE safety_gear SET active = 0 WHERE id = ?`, g["id"]); err != nil {
			return err
		}
		c.Notify("safety")
		return c.OK()
	})
	rt.staff("POST /safety-gear/{id}/check", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.safetyGear(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("ok", valid.Bool().Default(true), "note", valid.String().Trim().Max(300).Default("")))
		if err != nil {
			return err
		}
		ok, note := b["ok"] == true, str(b["note"])
		if !ok && note == "" {
			return bad("Say what's wrong")
		}
		okN := 0
		if ok {
			okN = 1
		}
		if _, err := c.Run(`INSERT INTO safety_checks (gear_id, ok, note, user_id, at) VALUES (?,?,?,?,?)`, g["id"], okN, note, c.U.ID, store.Now()); err != nil {
			return err
		}
		if !ok {
			c.upkeepTellManagers(fmt.Sprintf("%s: problem with %s", c.safetyBiz(), str(g["name"])), fmt.Sprintf("%s: %s", c.U.Name, note), "/safety-gear", fmt.Sprintf("safety-%v", g["id"]))
		}
		action := "safety.check"
		if !ok {
			action = "safety.problem"
		}
		if err := c.Audit(action, str(g["name"])); err != nil {
			return err
		}
		c.Notify("safety")
		var next any
		if ok {
			next = addDays(opsToday(c), int(i64(g["every_days"])))
		}
		return c.JSON(M{"ok": true, "nextDue": next})
	})
	rt.staff("GET /safety-gear/{id}/checks", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.safetyGear(id)
		if err != nil {
			return err
		}
		rows, err := c.All(safetyCheckSQL+` LIMIT 24`, g["id"])
		if err != nil {
			return err
		}
		out := []M{}
		for _, x := range rows {
			out = append(out, M{"id": x["id"], "at": x["at"], "by": orNil(x["by_name"]), "ok": truthy(x["ok"]), "note": x["note"]})
		}
		return c.JSON(out)
	})
	a.G["safetySweep"] = func(c *C, args ...any) (any, error) { return nil, c.safetySweep() }
	a.every("safety gear", time.Hour, func(c *C) error { return c.safetySweep() })

	/* ================= delivery app payouts ================= */
	rt.staff("GET /delivery-apps", "manager", func(c *C) error {
		n := safetyQNum(c, "days")
		days := 30
		if backbarIsInt(n) && n >= 1 && n <= 366 {
			days = int(n)
		}
		today := opsToday(c)
		from, lateBefore := addDays(today, -(days-1)), addDays(today, -14)
		apps, err := c.All(`SELECT * FROM delivery_apps WHERE active = 1 ORDER BY name, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, a := range apps {
			all, err := c.All(`SELECT * FROM app_orders WHERE app_id = ? ORDER BY id`, a["id"])
			if err != nil {
				return err
			}
			cov, err := c.safetyCovered(a["id"])
			if err != nil {
				return err
			}
			var orders, sales, tax, tip, comm, fees, adjust, netC, over, refunds int64
			var unpaid, unpaidC, late int64
			for _, o := range all {
				d := str(o["day"])
				if d >= from && d <= today {
					orders++
					sales += i64(o["subtotal_cents"])
					tax += i64(o["tax_cents"])
					tip += i64(o["tip_cents"])
					comm += i64(o["commission_cents"])
					fees += i64(o["fees_cents"])
					adjust += i64(o["adjust_cents"])
					netC += safetyNet(o)
					if safetyOvercharged(o, a) {
						over++
					}
					if i64(o["adjust_cents"]) < 0 {
						refunds++
					}
				}
				if !safetyIsPaid(o, cov) {
					unpaid++
					unpaidC += safetyNet(o)
					if d < lateBefore {
						late++
					}
				}
			}
			var feePct any
			if sales != 0 {
				feePct = backbarR1(float64((comm+fees)*100) / float64(sales))
			}
			out = append(out, M{"id": a["id"], "name": a["name"], "commissionPct": f64(a["commission_pct"]), "orders": orders, "salesCents": sales, "taxCents": tax, "tipCents": tip,
				"commissionCents": comm, "feesCents": fees, "adjustCents": adjust, "netCents": netC, "feePct": feePct, "overcharged": over, "refunds": refunds,
				"unpaidOrders": unpaid, "unpaidCents": unpaidC, "lateOrders": late})
		}
		return c.JSON(out)
	})
	rt.staff("POST /delivery-apps", "manager", func(c *C) error {
		b, err := c.Body(safetyAppSchema())
		if err != nil {
			return err
		}
		if err := c.safetyCheckName(str(b["name"]), 0); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO delivery_apps (name, commission_pct) VALUES (?,?)`, b["name"], valid.ToFloat(b["commissionPct"]))
		if err != nil {
			return err
		}
		if err := c.Audit("apps.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("apppay")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /delivery-apps/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("delivery_apps", id)
		if err != nil {
			return err
		}
		b, err := c.Body(safetyAppSchema())
		if err != nil {
			return err
		}
		if err := c.safetyCheckName(str(b["name"]), i64(x["id"])); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE delivery_apps SET name = ?, commission_pct = ? WHERE id = ?`, b["name"], valid.ToFloat(b["commissionPct"]), x["id"]); err != nil {
			return err
		}
		c.Notify("apppay")
		return c.OK()
	})
	rt.staff("DELETE /delivery-apps/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("delivery_apps", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE delivery_apps SET active = 0 WHERE id = ?`, x["id"]); err != nil {
			return err
		}
		c.Notify("apppay")
		return c.OK()
	})
	rt.staff("POST /delivery-apps/{id}/orders", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("delivery_apps", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("rows", valid.Array(safetyRowSchema()).MinMsg(1, "Nothing to add").Max(2000)))
		if err != nil {
			return err
		}
		rows, _ := b["rows"].([]any)
		var added int64
		for _, it := range rows {
			if err := c.assertOpen(str(it.(valid.M)["day"])); err != nil { // round 62: closed months
				return err
			}
		}
		now := store.Now()
		for _, it := range rows {
			r := it.(valid.M)
			res, err := c.Run(`INSERT INTO app_orders (app_id, ref, day, subtotal_cents, tax_cents, tip_cents, commission_cents, fees_cents, adjust_cents, created_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
				x["id"], r["ref"], r["day"], r["subtotalCents"], r["taxCents"], r["tipCents"], r["commissionCents"], r["feesCents"], r["adjustCents"], now)
			if err != nil {
				return err
			}
			added += res.Changes
		}
		if err := c.Audit("apps.import", fmt.Sprintf("%s: %d", str(x["name"]), added)); err != nil {
			return err
		}
		c.Notify("apppay")
		return c.JSON(M{"ok": true, "added": added, "skipped": int64(len(rows)) - added})
	})
	rt.staff("GET /delivery-apps/{id}/orders", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("delivery_apps", id)
		if err != nil {
			return err
		}
		today := opsToday(c)
		to := today
		if s, ok := safetyQ(c, "to"); ok && backbarValidDay(s) {
			to = s
		}
		from := addDays(to, -29)
		if s, ok := safetyQ(c, "from"); ok && backbarValidDay(s) {
			from = s
		}
		cov, err := c.safetyCovered(x["id"])
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT * FROM app_orders WHERE app_id = ? AND day >= ? AND day <= ? ORDER BY day DESC, id DESC LIMIT 1000`, x["id"], from, to)
		if err != nil {
			return err
		}
		out := []M{}
		for _, o := range rows {
			out = append(out, M{"id": o["id"], "ref": o["ref"], "day": o["day"], "subtotalCents": o["subtotal_cents"], "taxCents": o["tax_cents"], "tipCents": o["tip_cents"],
				"commissionCents": o["commission_cents"], "feesCents": o["fees_cents"], "adjustCents": o["adjust_cents"], "netCents": safetyNet(o),
				"expectedCommissionCents": safetyExpComm(o, x), "overcharged": safetyOvercharged(o, x), "paid": safetyIsPaid(o, cov)})
		}
		return c.JSON(out)
	})
	rt.staff("DELETE /delivery-apps/{id}/orders/{orderId}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("delivery_apps", id)
		if err != nil {
			return err
		}
		oid, ok := huddleJSNumber(c.Param("orderId"))
		if !ok || !backbarIsInt(oid) || math.Abs(oid) > math.MaxInt64/2 {
			return notFound("Not found")
		}
		was, err := c.One(`SELECT day FROM app_orders WHERE id = ? AND app_id = ?`, int64(oid), x["id"])
		if err != nil {
			return err
		}
		if was != nil {
			if err := c.assertOpen(str(was["day"])); err != nil { // round 62: closed months
				return err
			}
		}
		r, err := c.Run(`DELETE FROM app_orders WHERE id = ? AND app_id = ?`, int64(oid), x["id"])
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("apppay")
		return c.OK()
	})
	rt.staff("POST /delivery-apps/{id}/payouts", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("delivery_apps", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("from", safetyDayField("Pick the first day it covers"), "to", safetyDayField("Pick the last day it covers"),
			"amountCents", safetyCents(-10_000_000), "receivedOn", safetyDayField("Pick a real date").Optional(),
			"ref", valid.String().Trim().Max(60).Default(""), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		from, to := str(b["from"]), str(b["to"])
		if to < from {
			return bad("The last day is before the first")
		}
		if safetyDaysBetween(from, to) > 62 {
			return bad("A payout can cover at most 63 days")
		}
		dup, err := c.One(`SELECT 1 x FROM app_payouts WHERE app_id = ? AND period_from <= ? AND period_to >= ?`, x["id"], to, from)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("Another payout already covers some of those days")
		}
		received := str(b["receivedOn"])
		if received == "" {
			received = opsToday(c)
		}
		r, err := c.Run(`INSERT INTO app_payouts (app_id, period_from, period_to, amount_cents, received_on, ref, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
			x["id"], from, to, b["amountCents"], received, b["ref"], b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("apps.payout", fmt.Sprintf("%s %s..%s", str(x["name"]), from, to)); err != nil {
			return err
		}
		c.Notify("apppay")
		p, err := c.One(safetyPaySQL+` WHERE p.id = ?`, r.LastID)
		if err != nil {
			return err
		}
		v, err := c.safetyPayoutView(p)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("GET /delivery-payouts", "manager", func(c *C) error {
		aid := safetyQNum(c, "appId")
		var rows []store.Row
		var err error
		if backbarIsInt(aid) && aid > 0 && aid < math.MaxInt64/2 {
			rows, err = c.All(safetyPaySQL+` WHERE p.app_id = ? ORDER BY p.period_to DESC, p.id DESC LIMIT 100`, int64(aid))
		} else {
			rows, err = c.All(safetyPaySQL + ` ORDER BY p.period_to DESC, p.id DESC LIMIT 100`)
		}
		if err != nil {
			return err
		}
		return c.safetyPayoutViews(rows)
	})
	rt.staff("DELETE /delivery-payouts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM app_payouts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("apppay")
		return c.OK()
	})
}
