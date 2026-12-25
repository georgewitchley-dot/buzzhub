package server

import (
	"encoding/base64"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of owner.js (round 10): order again, tip-out by role, calories, manager log book, equipment
// maintenance, auto reorder, loyalty tiers, call server button, weekly owner report, languages,
// supplier bills (accounts payable).

func init() { modules = append(modules, (*App).registerOwner) }

/* ---------- small helpers ---------- */

// ownerNum is JavaScript's Number(v) (NaN when it isn't a number).
func ownerNum(v any) float64 {
	switch x := v.(type) {
	case int64:
		return float64(x)
	case int:
		return float64(x)
	}
	if f, ok := jsNumber(v); ok {
		return f
	}
	return math.NaN()
}

// ownerAddDays is addDays(d, n) from owner.js (noon UTC + n days, so fractions work like Node's).
func ownerAddDays(d string, n float64) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	t = t.Add(12 * time.Hour).Add(time.Duration(n * 86400000 * float64(time.Millisecond)))
	return t.Format("2006-01-02")
}

func ownerDaysBetween(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return roundJS(tb.Sub(ta).Hours() / 24)
}

func ownerFmt(cents any) string { return "$" + fmt.Sprintf("%.2f", f64(cents)/100) }

func (c *C) ownerTZ() *time.Location { return loadTZ(c.S()["timezone"]) }
func (c *C) ownerToday() string      { return time.Now().In(c.ownerTZ()).Format("2006-01-02") }
func (c *C) ownerHM() string         { return time.Now().In(c.ownerTZ()).Format("15:04") }
func (c *C) ownerDow() int           { return int(time.Now().In(c.ownerTZ()).Weekday()) }

// ownerOnce is once(key): true the first time a key is seen.
func (c *C) ownerOnce(key string) (bool, error) {
	r, err := c.Run(`INSERT OR IGNORE INTO owner_alerts (key) VALUES (?)`, key)
	return r.Changes > 0, err
}

// ownerDayBounds is dayBounds(date) from ops.js: the UTC start/end of a local business day.
func (c *C) ownerDayBounds(date string) (string, string) {
	mid, _ := time.Parse("2006-01-02 15:04", date+" 12:00")
	_, off := mid.In(c.ownerTZ()).Zone()
	d0, _ := time.Parse("2006-01-02", date)
	start := d0.Add(-time.Duration(off) * time.Second)
	end := start.Add(24 * time.Hour)
	const f = "2006-01-02 15:04:05"
	return start.Format(f), end.Format(f)
}

// ownerTzOffsetMin is the business time zone's current offset from UTC in minutes.
func (c *C) ownerTzOffsetMin() int {
	_, off := time.Now().In(c.ownerTZ()).Zone()
	return off / 60
}

// ownerTry runs queries that Node wrapped in try/catch (a missing table) without spoiling the transaction.
func (c *C) ownerTry(fn func() error) { _ = c.Tx.Savepoint(c.Ctx, fn) }

func ownerMs(ts string) time.Time {
	t, err := time.Parse("2006-01-02 15:04:05", ts)
	if err != nil {
		t, _ = time.Parse("2006-01-02T15:04:05", ts)
	}
	return t
}

// ownerShiftHours: hours of a shift inside [a, z), less its break.
func ownerShiftHours(s store.Row, a, z string) float64 {
	st := str(s["clock_in"])
	if st < a {
		st = a
	}
	en := str(s["clock_out"])
	if s["clock_out"] == nil || en > z {
		en = z
	}
	return math.Max(0, ownerMs(en).Sub(ownerMs(st)).Hours()-f64(s["break_minutes"])/60)
}

// ownerLocaleLess approximates String.prototype.localeCompare for names.
func ownerLocaleLess(a, b string) bool {
	la, lb := strings.ToLower(a), strings.ToLower(b)
	if la != lb {
		return la < lb
	}
	return a > b
}

func ownerList(v any) []any { l, _ := v.([]any); return l }

var ownerLangs = map[string]string{"en": "English", "es": "Español", "fr": "Français", "zh": "中文", "vi": "Tiếng Việt"}
var ownerTipRoles = []string{"server", "bartender", "busser", "runner", "host", "kitchen"}

/* ---------- calories on every menu ---------- */

func (c *C) ownerCaloriesMap() (map[int64]int64, error) {
	rows, err := c.All(`SELECT r.item_id, SUM(r.qty * g.kcal) k, SUM(CASE WHEN g.kcal IS NULL THEN 1 ELSE 0 END) missing FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id GROUP BY r.item_id`)
	if err != nil {
		return nil, err
	}
	out := map[int64]int64{}
	for _, r := range rows {
		if !truthy(r["missing"]) && truthy(r["k"]) {
			out[i64(r["item_id"])] = roundJS(f64(r["k"]))
		}
	}
	man, err := c.All(`SELECT id, calories FROM menu_items WHERE calories IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	for _, r := range man {
		out[i64(r["id"])] = i64(r["calories"])
	}
	return out, nil
}

/* ---------- loyalty tiers ---------- */

func (c *C) ownerTierFor(customerID any) (any, error) {
	var tiers []map[string]any
	for _, t := range ownerList(jparse(c.S()["loyalty_tiers"], []any{})) {
		m, ok := t.(map[string]any)
		if ok && truthy(m["name"]) && ownerNum(m["minCents"]) > 0 {
			tiers = append(tiers, m)
		}
	}
	sort.SliceStable(tiers, func(i, j int) bool { return ownerNum(tiers[i]["minCents"]) > ownerNum(tiers[j]["minCents"]) })
	if len(tiers) == 0 || !truthy(customerID) {
		return nil, nil
	}
	spentV, err := c.Val(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE customer_id = ? AND paid_at > datetime('now','-365 days') AND status <> 'void'`, customerID)
	if err != nil {
		return nil, err
	}
	spent := f64(spentV)
	var tier, next any
	for _, t := range tiers {
		if spent >= ownerNum(t["minCents"]) {
			pct := ownerNum(t["pct"])
			if math.IsNaN(pct) {
				pct = 0
			}
			perk := t["perk"]
			if !truthy(perk) {
				perk = ""
			}
			tier = M{"name": t["name"], "pct": pct, "perk": perk}
			break
		}
	}
	for i := len(tiers) - 1; i >= 0; i-- {
		if spent < ownerNum(tiers[i]["minCents"]) {
			next = M{"name": tiers[i]["name"], "needCents": ownerNum(tiers[i]["minCents"]) - spent}
			break
		}
	}
	return M{"spentCents": spentV, "tier": tier, "next": next}, nil
}

/* ---------- tip-out by role ---------- */

func (c *C) ownerTipouts(from, to string) (M, error) {
	a, _ := c.ownerDayBounds(from)
	_, z2 := c.ownerDayBounds(to)
	var rules []map[string]any
	for _, r := range ownerList(jparse(c.S()["tipout_rules"], []any{})) {
		m, ok := r.(map[string]any)
		if ok && truthy(m["from"]) && truthy(m["to"]) && ownerNum(m["pct"]) > 0 {
			rules = append(rules, m)
		}
	}
	users, err := c.All(`SELECT id, name, tip_role FROM users WHERE active = 1`)
	if err != nil {
		return nil, err
	}
	salesRows, err := c.All(`SELECT created_by u, COALESCE(SUM(subtotal_cents - discount_cents),0) s, COALESCE(SUM(tip_cents),0) t FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void' AND created_by IS NOT NULL GROUP BY created_by`, a, z2)
	if err != nil {
		return nil, err
	}
	sales := map[int64]store.Row{}
	for _, r := range salesRows {
		sales[i64(r["u"])] = r
	}
	hours := map[int64]float64{}
	shifts, err := c.All(`SELECT user_id, clock_in, clock_out, break_minutes FROM shifts WHERE clock_in < ? AND COALESCE(clock_out, ?) > ?`, z2, z2, a)
	if err != nil {
		return nil, err
	}
	for _, s := range shifts {
		hours[i64(s["user_id"])] += ownerShiftHours(s, a, z2)
	}
	type person struct {
		id                       int64
		name, role               string
		sales, tips, gives, gets int64
		hours                    float64
	}
	var people []*person
	for _, u := range users {
		id := i64(u["id"])
		p := &person{id: id, name: str(u["name"]), role: str(u["tip_role"]), hours: math.Round(hours[id]*100) / 100}
		if s := sales[id]; s != nil {
			p.sales, p.tips = i64(s["s"]), i64(s["t"])
		}
		people = append(people, p)
	}
	sort.Slice(people, func(i, j int) bool { return people[i].id < people[j].id }) // JS objects keep integer keys in order
	lines := []any{}
	for _, r := range rules {
		var givers, takers []*person
		for _, p := range people {
			if p.role == str(r["from"]) {
				givers = append(givers, p)
			}
			if p.role == str(r["to"]) && p.hours > 0 {
				takers = append(takers, p)
			}
		}
		if len(takers) == 0 {
			continue
		}
		pot := int64(0)
		for _, g := range givers {
			base := g.sales
			if str(r["base"]) == "tips" {
				base = g.tips
			}
			amt := roundJS(float64(base) * ownerNum(r["pct"]) / 100)
			if amt > 0 {
				g.gives += amt
				pot += amt
			}
		}
		hrs := 0.0
		for _, t := range takers {
			hrs += t.hours
		}
		left := pot
		for i, t := range takers {
			share := left
			if i != len(takers)-1 {
				share = roundJS(float64(pot) * t.hours / hrs)
			}
			left -= share
			t.gets += share
		}
		l := M{}
		for k, v := range r {
			l[k] = v
		}
		l["potCents"] = pot
		lines = append(lines, l)
	}
	var list []*person
	for _, p := range people {
		if p.role != "" && (p.sales != 0 || p.tips != 0 || p.hours != 0 || p.gets != 0) {
			list = append(list, p)
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return ownerLocaleLess(list[i].name, list[j].name) })
	out := []any{}
	for _, p := range list {
		out = append(out, M{"userId": p.id, "name": p.name, "role": p.role, "salesCents": p.sales, "tipsCents": p.tips, "hours": p.hours,
			"givesCents": p.gives, "getsCents": p.gets, "netCents": p.tips - p.gives + p.gets})
	}
	return M{"from": from, "to": to, "rules": lines, "people": out}, nil
}

/* ---------- weekly owner report ---------- */

func (c *C) ownerWeekSum(from, to string) (M, error) {
	a, _ := c.ownerDayBounds(from)
	_, z2 := c.ownerDayBounds(to)
	o, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents - discount_cents),0) s, COALESCE(SUM(tip_cents),0) t FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, a, z2)
	if err != nil {
		return nil, err
	}
	shifts, err := c.All(`SELECT s.clock_in, s.clock_out, s.break_minutes, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in < ? AND COALESCE(s.clock_out, ?) > ?`, z2, z2, a)
	if err != nil {
		return nil, err
	}
	laborF := 0.0
	for _, s := range shifts {
		laborF += ownerShiftHours(s, a, z2) * f64(s["hourly_cents"])
	}
	labor := roundJS(laborF)
	food, err := c.Get(`SELECT COALESCE(SUM(oi.qty * (SELECT SUM(r.qty * g.cost_cents) FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = oi.item_id)),0) c, COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM item_recipes r WHERE r.item_id = oi.item_id) THEN oi.qty * oi.price_cents ELSE 0 END),0) base FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void'`, a, z2)
	if err != nil {
		return nil, err
	}
	var waste any = int64(0)
	c.ownerTry(func() error {
		v, err := c.Val(`SELECT COALESCE(SUM(cost_cents),0) c FROM waste_log WHERE at >= ? AND at < ?`, a, z2)
		if err == nil {
			waste = v
		}
		return err
	})
	top, err := c.All(`SELECT oi.name, SUM(oi.qty) q, SUM(oi.qty * oi.price_cents) c FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' GROUP BY oi.name ORDER BY c DESC LIMIT 5`, a, z2)
	if err != nil {
		return nil, err
	}
	mod := fmt.Sprintf("'%d minutes'", c.ownerTzOffsetMin())
	best, err := c.One(`SELECT substr(datetime(paid_at, `+mod+`),1,10) d, SUM(subtotal_cents - discount_cents) s FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void' GROUP BY substr(datetime(paid_at, `+mod+`),1,10) ORDER BY s DESC, d DESC LIMIT 1` /* SQLite's top-1 sort keeps the later day on ties */, a, z2)
	if err != nil {
		return nil, err
	}
	var rating any
	c.ownerTry(func() error {
		r, err := c.Get(`SELECT ROUND(AVG(rating),1) r, COUNT(*) n FROM feedback WHERE rating IS NOT NULL AND responded_at >= ? AND responded_at < ?`, a, z2)
		if err == nil {
			rating = r
		}
		return err
	})
	n, s := i64(o["n"]), f64(o["s"])
	var avg int64
	if n != 0 {
		avg = roundJS(s / float64(n))
	}
	var laborPct, foodPct, bestDay any
	if s != 0 {
		laborPct = float64(roundJS(float64(labor)/s*1000)) / 10
	}
	if b := f64(food["base"]); b != 0 {
		foodPct = float64(roundJS(f64(food["c"])/b*1000)) / 10
	}
	if best != nil {
		bestDay = orNil(best["d"])
	}
	return M{"orders": o["n"], "salesCents": o["s"], "tipsCents": o["t"], "avgCents": avg, "laborCents": labor, "laborPct": laborPct, "foodCostPct": foodPct,
		"wasteCents": waste, "top": top, "bestDay": bestDay, "rating": rating}, nil
}

func (c *C) ownerWeeklyReport(weekStart string) (M, error) {
	end := ownerAddDays(weekStart, 6)
	now, err := c.ownerWeekSum(weekStart, end)
	if err != nil {
		return nil, err
	}
	prev, err := c.ownerWeekSum(ownerAddDays(weekStart, -7), ownerAddDays(weekStart, -1))
	if err != nil {
		return nil, err
	}
	billsDue := []store.Row{}
	c.ownerTry(func() error {
		r, err := c.All(`SELECT b.due_date, b.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM bill_payments p WHERE p.bill_id = b.id),0) owed, s.name FROM supplier_bills b JOIN suppliers s ON s.id = b.supplier_id WHERE b.status = 'open' AND b.due_date <= ? ORDER BY b.due_date`, ownerAddDays(end, 14))
		if err == nil {
			billsDue = r
		}
		return err
	})
	var change any
	if ps := f64(prev["salesCents"]); ps != 0 {
		change = float64(roundJS((f64(now["salesCents"])-ps)/ps*1000)) / 10
	}
	out := M{"business": c.S()["business_name"], "from": weekStart, "to": end, "now": now, "prev": prev, "changePct": change, "billsDue": billsDue}
	// Round 50: overtime, the void/refund/comp watch, menu mix and labor by location (otweeks.go), each nil when there is nothing to say.
	extras, err := c.otweeksReportExtras(weekStart, end)
	if err != nil {
		return nil, err
	}
	for k, v := range extras {
		out[k] = v
	}
	return out, nil
}

func ownerPP(v any) string {
	if v == nil {
		return "n/a"
	}
	return fmtJSNum(f64(v)) + "%"
}

func ownerReportText(r M) string {
	n := r["now"].(M)
	sales := fmt.Sprintf("Sales: %s from %d orders", ownerFmt(n["salesCents"]), i64(n["orders"]))
	if r["changePct"] != nil {
		sign := ""
		if f64(r["changePct"]) >= 0 {
			sign = "+"
		}
		sales += fmt.Sprintf(" (%s%s%% vs the week before)", sign, fmtJSNum(f64(r["changePct"])))
	}
	parts := []string{"Week of " + str(r["from"]) + " to " + str(r["to"]), "", sales,
		fmt.Sprintf("Average ticket: %s. Tips: %s.", ownerFmt(n["avgCents"]), ownerFmt(n["tipsCents"])),
		fmt.Sprintf("Labor: %s (%s of sales). Food cost: %s. Waste: %s.", ownerFmt(n["laborCents"]), ownerPP(n["laborPct"]), ownerPP(n["foodCostPct"]), ownerFmt(n["wasteCents"]))}
	if n["bestDay"] != nil {
		parts = append(parts, "Best day: "+str(n["bestDay"])+".")
	} else {
		parts = append(parts, "")
	}
	if rt, ok := n["rating"].(store.Row); ok && truthy(rt["n"]) {
		parts = append(parts, fmt.Sprintf("Guest rating: %s / 5 from %d reviews.", fmtJSNum(f64(rt["r"])), i64(rt["n"])))
	} else {
		parts = append(parts, "")
	}
	parts = append(parts, "")
	if top, _ := n["top"].([]store.Row); len(top) > 0 {
		var t []string
		for _, x := range top {
			t = append(t, fmt.Sprintf("%s (%s)", str(x["name"]), fmtJSNum(f64(x["q"]))))
		}
		parts = append(parts, "Top sellers: "+strings.Join(t, ", ")+".")
	}
	if bills, _ := r["billsDue"].([]store.Row); len(bills) > 0 {
		var t []string
		for _, b := range bills {
			t = append(t, fmt.Sprintf("%s %s on %s", str(b["name"]), ownerFmt(b["owed"]), str(b["due_date"])))
		}
		parts = append(parts, "\nSupplier bills due in the next two weeks: "+strings.Join(t, "; ")+".")
	}
	if extra := otweeksText(r); len(extra) > 0 {
		parts = append(parts, "\n"+strings.Join(extra, "\n"))
	}
	var out []string
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, "\n")
}

func (c *C) ownerLastMonday() string {
	t := c.ownerToday()
	return ownerAddDays(t, float64(-((dow(t)+6)%7)-7))
}

func (c *C) ownerSendReport(week string, auto bool) (M, error) {
	s := c.S()
	r, err := c.ownerWeeklyReport(week)
	if err != nil {
		return nil, err
	}
	text := ownerReportText(r)
	emailed := 0
	// round 61: on Mondays, an address that gets the weekly report by email with its spreadsheet (weeklymail.go) is not sent this one too
	covered := map[string]bool{}
	if auto && s["weekly_report_mail"] == "1" {
		for _, x := range strings.Split(s["weekly_report_emails"], ",") {
			if x = strings.ToLower(strings.TrimSpace(x)); x != "" {
				covered[x] = true
			}
		}
	}
	if emailEnabled() {
		for _, addr := range strings.Split(s["report_email"], ",") {
			addr = strings.TrimSpace(addr)
			if addr == "" || covered[strings.ToLower(addr)] {
				continue
			}
			ok, err := emailGuest(addr, emailMsg{Kind: "weekly-report", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("%s: weekly report, %s to %s", s["business_name"], r["from"], r["to"]), Message: text, Accent: s["accent"], Button: "Open the command center", Link: c.a.cfg.PublicURL})
			if ok && err == nil {
				emailed++
			}
		}
	}
	n := r["now"].(M)
	body := ""
	if r["changePct"] != nil {
		sign := ""
		if f64(r["changePct"]) >= 0 {
			sign = "+"
		}
		body = fmt.Sprintf("%s%s%% vs the week before. ", sign, fmtJSNum(f64(r["changePct"])))
	}
	lp := "n/a"
	if n["laborPct"] != nil {
		lp = fmtJSNum(f64(n["laborPct"]))
	}
	body += "Labor " + lp + "%. Tap for the full report."
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": s["business_name"] + ": last week " + ownerFmt(n["salesCents"]), "body": body, "tag": "weekly", "url": "/report"}, 0)
	return M{"emailed": emailed, "text": text}, nil
}

/* ---------- supplier bills ---------- */

func (c *C) ownerBillView(b store.Row) (store.Row, error) {
	paid, err := c.Val(`SELECT COALESCE(SUM(amount_cents),0) c FROM bill_payments WHERE bill_id = ?`, b["id"])
	if err != nil {
		return nil, err
	}
	s, err := c.One(`SELECT name, email, phone FROM suppliers WHERE id = ?`, b["supplier_id"])
	if err != nil {
		return nil, err
	}
	owed := int64(0)
	if str(b["status"]) != "void" {
		owed = int64(math.Max(0, float64(i64(b["amount_cents"])-i64(paid))))
	}
	today := c.ownerToday()
	overdue := int64(0)
	if str(b["status"]) == "open" && str(b["due_date"]) < today {
		overdue = ownerDaysBetween(str(b["due_date"]), today)
	}
	b["supplier"], b["supplierEmail"] = "?", ""
	if s != nil {
		if truthy(s["name"]) {
			b["supplier"] = s["name"]
		}
		if truthy(s["email"]) {
			b["supplierEmail"] = s["email"]
		}
	}
	b["paidCents"], b["owedCents"], b["overdueDays"] = paid, owed, overdue
	b["photo"] = nil
	if str(b["photo_version"]) != "0" {
		b["photo"] = fmt.Sprintf("/api/staff/supplier-bills/%v/photo?v=%s", b["id"], str(b["photo_version"]))
	}
	if b["payments"], err = c.All(`SELECT p.*, u.name by_name FROM bill_payments p LEFT JOIN users u ON u.id = p.user_id WHERE bill_id = ? ORDER BY p.id`, b["id"]); err != nil {
		return nil, err
	}
	return b, nil
}

func (c *C) ownerBillViews(rows []store.Row) ([]store.Row, error) {
	for i, r := range rows {
		v, err := c.ownerBillView(r)
		if err != nil {
			return nil, err
		}
		rows[i] = v
	}
	return rows, nil
}

func (c *C) ownerPoTotal(poID any) (int64, error) {
	v, err := c.Val(`SELECT COALESCE(SUM(COALESCE(received_qty, qty) * cost_cents),0) c FROM po_lines WHERE po_id = ?`, poID)
	return roundJS(f64(v)), err
}

/* ---------- auto reorder ---------- */

func (c *C) ownerAutoReorder(userID any) ([]any, error) {
	s := c.S()
	made := []any{}
	// what is available: stock less what catering holds set aside (caterhold.go)
	all, err := c.All(`SELECT * FROM ingredients WHERE active = 1 AND stock IS NOT NULL AND supplier_id IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	held, err := c.caterholdHeld(0)
	if err != nil {
		return nil, err
	}
	avail := func(g store.Row) float64 {
		if e := held[i64(g["id"])]; e != nil {
			return f64(g["stock"]) - e.qty
		}
		return f64(g["stock"])
	}
	low := []store.Row{}
	for _, g := range all {
		if avail(g) <= f64(g["low"]) {
			low = append(low, g)
		}
	}
	openRows, err := c.All(`SELECT l.ingredient_id FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id WHERE p.status IN ('draft','sent')`)
	if err != nil {
		return nil, err
	}
	open := map[int64]bool{}
	for _, r := range openRows {
		open[i64(r["ingredient_id"])] = true
	}
	type line struct {
		g   store.Row
		qty float64
	}
	bySup := map[int64][]line{}
	var sids []int64
	for _, g := range low {
		if open[i64(g["id"])] {
			continue
		}
		par := f64(g["low"]) * 3
		if g["par"] != nil {
			par = f64(g["par"])
		}
		qty := math.Max(1, float64(roundJS((par-avail(g))*100))/100)
		sid := i64(g["supplier_id"])
		if _, ok := bySup[sid]; !ok {
			sids = append(sids, sid)
		}
		bySup[sid] = append(bySup[sid], line{g, qty})
	}
	sort.Slice(sids, func(i, j int) bool { return sids[i] < sids[j] })
	for _, sid := range sids {
		lines := bySup[sid]
		ok, err := c.One(`SELECT 1 FROM suppliers WHERE id = ? AND active = 1`, sid)
		if err != nil {
			return nil, err
		}
		if ok == nil {
			continue
		}
		res, err := c.Run(`INSERT INTO purchase_orders (supplier_id, notes, created_by, auto) VALUES (?, 'Made automatically for low stock', ?, 1)`, sid, userID)
		if err != nil {
			return nil, err
		}
		items := []any{}
		for _, l := range lines {
			if _, err := c.Run(`INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents) VALUES (?,?,?,?)`, res.LastID, l.g["id"], l.qty, l.g["cost_cents"]); err != nil {
				return nil, err
			}
			items = append(items, fmt.Sprintf("%s %s %s", fmtJSNum(l.qty), str(l.g["unit"]), str(l.g["name"])))
		}
		// round 61: the supplier's next delivery day (supdelivery.go)
		if _, err := c.supdeliverySetDefault(res.LastID); err != nil {
			return nil, err
		}
		made = append(made, M{"poId": res.LastID, "supplierId": sid, "items": items})
	}
	if len(made) > 0 {
		pl := "s"
		if len(made) == 1 {
			pl = ""
		}
		if err := c.AuditAs(nil, "po.auto", fmt.Sprintf("%d draft order%s", len(made), pl), ""); err != nil {
			return nil, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": fmt.Sprintf("%s: supplier order%s ready", s["business_name"], pl),
			"body": fmt.Sprintf("%d draft order%s for low stock. Check and send them in Purchasing.", len(made), pl), "tag": "auto-po", "url": "/purchasing"}, 0)
	}
	return made, nil
}

/* ---------- equipment ---------- */

func (c *C) ownerEqView(e store.Row) (store.Row, error) {
	today := c.ownerToday()
	var next, due, warranty any
	if truthy(e["service_every_days"]) && truthy(e["last_service"]) {
		n := ownerAddDays(str(e["last_service"]), f64(e["service_every_days"]))
		next, due = n, ownerDaysBetween(today, n)
	}
	open, err := c.Val(`SELECT COUNT(*) n FROM equipment_events WHERE equipment_id = ? AND status = 'open'`, e["id"])
	if err != nil {
		return nil, err
	}
	spent, err := c.Val(`SELECT COALESCE(SUM(cost_cents),0) c FROM equipment_events WHERE equipment_id = ? AND at > datetime('now','-365 days')`, e["id"])
	if err != nil {
		return nil, err
	}
	if truthy(e["warranty_until"]) {
		warranty = str(e["warranty_until"]) >= today
	}
	e["nextService"], e["dueInDays"], e["openIssues"], e["spentYearCents"], e["warrantyOk"] = next, due, open, spent, warranty
	for k, v := range warrantyFields(e, today) {
		e[k] = v
	}
	// round 59: repairs in the last 12 months, the replace hint and open claims (equipcare.go)
	more, err := c.equipcareFields(e, today)
	if err != nil {
		return nil, err
	}
	for k, v := range more {
		e[k] = v
	}
	return e, nil
}

var (
	ownerDateRE   = `^\d{4}-\d{2}-\d{2}$`
	ownerDateRx   = regexp.MustCompile(ownerDateRE)
	ownerTableTok = regexp.MustCompile(`^[A-Za-z0-9_-]{16}$`)
	ownerFileRE   = regexp.MustCompile(`^data:(image/(png|jpeg|webp)|application/pdf);base64,([A-Za-z0-9+/=]+)$`)
)

var ownerCallKinds = map[string]string{"server": "needs their server", "check": "wants the check", "water": "would like water", "help": "needs help"}

func ownerIsMgr(role string) bool { return role == "manager" || role == "owner" }

func (a *App) registerOwner(rt *router) {
	a.menu.adjust = append(a.menu.adjust, func(c *C, items []M) ([]M, error) {
		if c.S()["show_calories"] != "1" {
			return items, nil
		}
		cal, err := c.ownerCaloriesMap()
		if err != nil {
			return nil, err
		}
		out := make([]M, len(items))
		for i, it := range items {
			if v, ok := cal[i64(it["id"])]; ok {
				n := M{}
				for k, x := range it {
					n[k] = x
				}
				n["calories"] = v
				it = n
			}
			out[i] = it
		}
		return out, nil
	})

	/* ===== order again ===== */
	// h.linkOrderCustomer(req, orderId): in Go the request is the C, so call c.G("linkOrderCustomer", orderID).
	a.G["linkOrderCustomer"] = func(c *C, args ...any) (any, error) {
		if len(args) == 0 {
			return nil, nil
		}
		cu := c.Customer()
		if cu == nil {
			return nil, nil
		}
		_, err := c.Run(`UPDATE orders SET customer_id = ? WHERE id = ? AND customer_id IS NULL`, cu.ID, args[len(args)-1])
		return nil, err
	}
	rt.pub("GET /api/c/orders", func(c *C) error {
		cu := c.Customer()
		if cu == nil {
			return c.JSON([]any{})
		}
		orders, err := c.All(`SELECT id, number, created_at, fulfillment, total_cents, status FROM orders WHERE customer_id = ? AND status <> 'void' ORDER BY id DESC LIMIT 10`, cu.ID)
		if err != nil {
			return err
		}
		for _, o := range orders {
			items, err := c.All(`SELECT item_id, name, qty, price_cents, mods, note FROM order_items WHERE order_id = ? AND item_id IS NOT NULL`, o["id"])
			if err != nil {
				return err
			}
			out := []any{}
			for _, i := range items {
				ids, names := []any{}, []any{}
				for _, m := range ownerList(jparse(i["mods"], []any{})) {
					mm, _ := m.(map[string]any)
					if truthy(mm["id"]) {
						ids = append(ids, mm["id"])
					}
					names = append(names, mm["name"])
				}
				out = append(out, M{"itemId": i["item_id"], "name": i["name"], "qty": i["qty"], "cents": i["price_cents"], "note": i["note"], "mods": ids, "modNames": names})
			}
			o["items"] = out
		}
		return c.JSON(orders)
	}, a.publicLim())

	/* ===== tip-out by role ===== */
	rt.staff("GET /tipouts", "manager", func(c *C) error {
		to := c.Q("to")
		if !ownerDateRx.MatchString(to) {
			to = c.ownerToday()
		}
		from := c.Q("from")
		if !ownerDateRx.MatchString(from) {
			from = ownerAddDays(to, -6)
		}
		r, err := c.ownerTipouts(from, to)
		if err != nil {
			return err
		}
		team, err := c.All(`SELECT id, name, role, tip_role FROM users WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		r["roles"], r["team"] = ownerTipRoles, team
		return c.JSON(r)
	})
	rt.staff("PUT /users/{id}/tip-role", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("tipRole", valid.Enum(append([]string{""}, ownerTipRoles...)...)))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE users SET tip_role = ? WHERE id = ?`, b["tipRole"], id); err != nil {
			return err
		}
		role := str(b["tipRole"])
		if role == "" {
			role = "none"
		}
		if err := c.Audit("tips.role", "user "+c.Param("id")+" → "+role); err != nil {
			return err
		}
		return c.OK()
	})

	/* ===== calories ===== */
	rt.staff("GET /nutrition", "manager", func(c *C) error {
		cal, err := c.ownerCaloriesMap()
		if err != nil {
			return err
		}
		ings, err := c.All(`SELECT id, name, unit, kcal FROM ingredients WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		items, err := c.All(`SELECT id, name, category, calories FROM menu_items ORDER BY category, name`)
		if err != nil {
			return err
		}
		for _, m := range items {
			var computed any
			if m["calories"] == nil {
				if v, ok := cal[i64(m["id"])]; ok {
					computed = v
				}
			}
			has, err := c.One(`SELECT 1 FROM item_recipes WHERE item_id = ?`, m["id"])
			if err != nil {
				return err
			}
			m["computed"], m["hasRecipe"] = computed, has != nil
		}
		return c.JSON(M{"show": c.S()["show_calories"] == "1", "ingredients": ings, "items": items})
	})
	rt.staff("PUT /ingredients/{id}/kcal", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("kcal", valid.Number().Min(0).Max(100000).Nullable()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE ingredients SET kcal = ? WHERE id = ?`, b["kcal"], id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("PUT /menu/{id}/calories", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("calories", valid.Int().Min(0).Max(10000).Nullable()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE menu_items SET calories = ? WHERE id = ?`, b["calories"], id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== manager log book ===== */
	canSee := func(c *C, e store.Row) bool { return str(e["audience"]) == "all" || ownerIsMgr(c.U.Role) }
	rt.staff("GET /logbook", "staff", func(c *C) error {
		days := ownerNum(c.Q("days"))
		if math.IsNaN(days) || days == 0 {
			days = 14
		}
		days = math.Min(90, math.Max(1, days))
		rows, err := c.All(`SELECT e.*, u.name by_name, (SELECT COUNT(*) FROM log_reads r WHERE r.entry_id = e.id) reads, (SELECT 1 FROM log_reads r WHERE r.entry_id = e.id AND r.user_id = ?) mine FROM log_entries e LEFT JOIN users u ON u.id = e.user_id WHERE e.day >= ? ORDER BY e.id DESC`, c.U.ID, ownerAddDays(c.ownerToday(), -days))
		if err != nil {
			return err
		}
		out := []any{}
		for _, e := range rows {
			if !canSee(c, e) {
				continue
			}
			e["read"] = truthy(e["mine"]) || i64(e["user_id"]) == c.U.ID
			out = append(out, e)
		}
		return c.JSON(out)
	})
	rt.staff("GET /logbook/unread", "staff", func(c *C) error {
		rows, err := c.All(`SELECT e.* FROM log_entries e WHERE e.must_read = 1 AND e.day >= ? AND (e.user_id IS NULL OR e.user_id <> ?) AND NOT EXISTS (SELECT 1 FROM log_reads r WHERE r.entry_id = e.id AND r.user_id = ?)`, ownerAddDays(c.ownerToday(), -7), c.U.ID, c.U.ID)
		if err != nil {
			return err
		}
		n := 0
		for _, e := range rows {
			if canSee(c, e) {
				n++
			}
		}
		return c.JSON(M{"n": n})
	})
	rt.staff("POST /logbook", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("kind", valid.Enum("86", "note", "incident", "maintenance", "staffing", "guest") /* zod lists "86" first */, "body", valid.String().Trim().Min(1).Max(2000),
			"mustRead", valid.Bool().Default(false), "audience", valid.Enum("managers", "all").Default("managers")))
		if err != nil {
			return err
		}
		aud := str(b["audience"])
		if aud == "managers" && !ownerIsMgr(c.U.Role) {
			aud = "all"
		}
		must := int64(0)
		if truthy(b["mustRead"]) {
			must = 1
		}
		if _, err := c.Run(`INSERT INTO log_entries (day, kind, body, must_read, audience, user_id) VALUES (?,?,?,?,?,?)`, c.ownerToday(), b["kind"], b["body"], must, aud, c.U.ID); err != nil {
			return err
		}
		if must == 1 {
			roles := []string{"manager", "owner"}
			if aud == "all" {
				roles = []string{"staff", "manager", "owner"}
			}
			c.a.pushToUsers(c.Ctx, c.Tx, roles, M{"title": c.S()["business_name"] + ": log note to read", "body": growthSlice(str(b["body"]), 120), "tag": "logbook", "url": "/logbook"}, 0)
		}
		if err := c.Audit("log.add", str(b["kind"])); err != nil {
			return err
		}
		c.Notify("logbook")
		return c.OK()
	})
	rt.staff("POST /logbook/{id}/read", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT OR IGNORE INTO log_reads (entry_id, user_id) VALUES (?, ?)`, id, c.U.ID); err != nil {
			return err
		}
		c.Notify("logbook")
		return c.OK()
	})
	rt.staff("GET /logbook/{id}/readers", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT u.name, r.at FROM log_reads r JOIN users u ON u.id = r.user_id WHERE r.entry_id = ? ORDER BY r.at`, id)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== equipment ===== */
	rt.staff("GET /equipment", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM equipment WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		for _, e := range rows {
			if _, err := c.ownerEqView(e); err != nil {
				return err
			}
		}
		return c.JSON(rows)
	})
	rt.staff("GET /equipment/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.One(`SELECT * FROM equipment WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if e == nil {
			return notFound("Not found")
		}
		if _, err := c.ownerEqView(e); err != nil {
			return err
		}
		if e["events"], err = c.All(`SELECT v.*, u.name by_name FROM equipment_events v LEFT JOIN users u ON u.id = v.user_id WHERE equipment_id = ? ORDER BY v.id DESC`, e["id"]); err != nil {
			return err
		}
		if e["claims"], err = c.equipcareClaimsFor(e["id"]); err != nil {
			return err
		}
		return c.JSON(e)
	})
	dateOrEmpty := func() valid.Schema { return valid.String().Regex(ownerDateRE).Optional().Or(valid.Literal("")) }
	eqSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "location", valid.String().Trim().Max(60).Optional(), "makeModel", valid.String().Trim().Max(80).Optional(),
			"serial", valid.String().Trim().Max(60).Optional(), "vendor", valid.String().Trim().Max(60).Optional(), "vendorPhone", valid.String().Trim().Max(30).Optional(),
			"warrantyUntil", dateOrEmpty(), "serviceEveryDays", valid.Int().Min(1).Max(1095).Nullable().Optional(), "lastService", dateOrEmpty(), "notes", valid.String().Trim().Max(500).Optional(),
			"warrantyNote", valid.String().Trim().Max(300).Optional(),
			"purchaseCents", valid.Int().Min(0).Max(100_000_000).Nullable().Optional(), "purchasedOn", dateOrEmpty())
	}
	eqArgs := func(b valid.M) []any {
		return []any{b["name"], orNil(b["location"]), orNil(b["makeModel"]), orNil(b["serial"]), orNil(b["vendor"]), orNil(b["vendorPhone"]), orNil(b["warrantyUntil"]), b["serviceEveryDays"], orNil(b["lastService"]), orNil(b["notes"]), orNil(b["warrantyNote"]), b["purchaseCents"], orNil(b["purchasedOn"])}
	}
	rt.staff("POST /equipment", "manager", func(c *C) error {
		b, err := c.Body(eqSchema())
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO equipment (name, location, make_model, serial, vendor, vendor_phone, warranty_until, service_every_days, last_service, notes, warranty_note, purchase_cents, purchased_on) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, eqArgs(b)...); err != nil {
			return err
		}
		if err := c.Audit("equipment.add", str(b["name"])); err != nil {
			return err
		}
		if _, err := c.equipcareSweep(); err != nil {
			return err
		}
		c.Notify("equipment")
		return c.OK()
	})
	rt.staff("PUT /equipment/{id}", "manager", func(c *C) error {
		b, err := c.Body(eqSchema())
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE equipment SET name=?, location=?, make_model=?, serial=?, vendor=?, vendor_phone=?, warranty_until=?, service_every_days=?, last_service=?, notes=?, warranty_note=?, purchase_cents=?, purchased_on=? WHERE id=?`, append(eqArgs(b), id)...); err != nil {
			return err
		}
		if _, err := c.equipcareSweep(); err != nil {
			return err
		}
		c.Notify("equipment")
		return c.OK()
	})
	rt.staff("DELETE /equipment/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE equipment SET active = 0 WHERE id = ?`, id); err != nil {
			return err
		}
		c.Notify("equipment")
		return c.OK()
	})
	rt.staff("POST /equipment/{id}/events", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("kind", valid.Enum("service", "repair", "issue", "note"), "notes", valid.String().Trim().Max(500).Optional(), "costCents", valid.Int().Min(0).Max(10_000_000).Default(0),
			"certNumber", valid.String().Trim().Max(60).Optional(), "photo", valid.String().Max(400000).Optional()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.One(`SELECT * FROM equipment WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if e == nil {
			return notFound("Not found")
		}
		var photo []byte
		if p := str(b["photo"]); p != "" {
			if !stationJpegRE.MatchString(p) {
				return bad("Bad photo")
			}
			raw := p[strings.Index(p, ",")+1:]
			if photo, err = base64.StdEncoding.DecodeString(raw); err != nil {
				photo, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(raw, "="))
			}
			if len(photo) < 3 || photo[0] != 0xff || photo[1] != 0xd8 || photo[2] != 0xff {
				return bad("That photo could not be read")
			}
		}
		hasPhoto := 0
		if photo != nil {
			hasPhoto = 1
		}
		cost := i64(b["costCents"])
		if cost != 0 && !ownerIsMgr(c.U.Role) {
			cost = 0
		}
		kind := str(b["kind"])
		status := "done"
		if kind == "issue" {
			status = "open"
		}
		ev, err := c.Run(`INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, user_id, cert_number, has_photo) VALUES (?,?,?,?,?,?,?,?)`, e["id"], kind, orNil(b["notes"]), cost, status, c.U.ID, orNil(b["certNumber"]), hasPhoto)
		if err != nil {
			return err
		}
		if photo != nil {
			if _, err := c.Run(`INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`, fmt.Sprintf("eqcert:%d", ev.LastID), "image/jpeg", photo); err != nil {
				return err
			}
		}
		if kind == "service" {
			if _, err := c.Run(`UPDATE equipment SET last_service = ? WHERE id = ?`, c.ownerToday(), e["id"]); err != nil {
				return err
			}
		}
		if kind == "repair" || kind == "service" {
			if _, err := c.Run(`UPDATE equipment_events SET status = 'done' WHERE equipment_id = ? AND status = 'open'`, e["id"]); err != nil {
				return err
			}
		}
		if kind == "issue" {
			body := growthSplitFirst(c.U.Name) + ": "
			if truthy(b["notes"]) {
				body += str(b["notes"])
			} else {
				body += "reported an issue"
			}
			if truthy(e["vendor_phone"]) {
				body += ". Vendor: " + str(e["vendor"]) + " " + str(e["vendor_phone"])
			}
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": " + str(e["name"]) + " problem", "body": body, "tag": fmt.Sprintf("eq-%v", e["id"]), "url": "/equipment"}, 0)
		}
		if err := c.Audit("equipment."+kind, str(e["name"])); err != nil {
			return err
		}
		if kind == "repair" || kind == "service" { // round 59: may be worth replacing now (equipcare.go)
			if _, err := c.equipcareSweep(); err != nil {
				return err
			}
		}
		c.Notify("equipment")
		// still under warranty: say so before anyone pays for a repair (warranty.go)
		if kind == "issue" || kind == "repair" {
			if w := warrantyRepairText(e, c.ownerToday()); w != "" {
				return c.JSON(M{"ok": true, "warranty": w})
			}
		}
		return c.OK()
	})
	rt.staff("GET /equipment-events/{id}/photo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT mime, data FROM assets WHERE key = ?`, fmt.Sprintf("eqcert:%d", id))
		if err != nil {
			return err
		}
		if r == nil {
			c.W.WriteHeader(404)
			return nil
		}
		c.W.Header().Set("Content-Type", str(r["mime"]))
		c.W.Header().Set("Cache-Control", "private, max-age=3600")
		data, _ := r["data"].([]byte)
		_, _ = c.W.Write(data)
		return nil
	})
	a.registerRequiredServices(rt)

	/* ===== auto reorder ===== */
	rt.staff("POST /purchase-orders/auto", "manager", func(c *C) error {
		made, err := c.ownerAutoReorder(c.U.ID)
		if err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"made": made})
	})

	/* ===== loyalty tiers ===== */
	// club.go registers memberDiscount first (files register in name order, as in Node); wrap it.
	prevMember := a.G["memberDiscount"]
	a.G["memberDiscount"] = func(c *C, args ...any) (any, error) {
		var m map[string]any
		if prevMember != nil {
			v, err := prevMember(c, args...)
			if err != nil {
				return nil, err
			}
			m, _ = v.(map[string]any)
		}
		var cid, sub any
		if len(args) > 0 {
			cid = args[0]
		}
		if len(args) > 1 {
			sub = args[1]
		}
		t, err := c.ownerTierFor(cid)
		if err != nil {
			return nil, err
		}
		var tc map[string]any
		if tm, ok := t.(M); ok {
			if tier, ok := tm["tier"].(M); ok && f64(tier["pct"]) != 0 {
				p := f64(tier["pct"])
				tc = M{"cents": roundJS(f64(sub) * p / 100), "pct": p, "plan": str(tier["name"]) + " tier"}
			}
		}
		if m == nil {
			if tc == nil {
				return nil, nil
			}
			return tc, nil
		}
		if tc == nil {
			return m, nil
		}
		if f64(tc["pct"]) > f64(m["pct"]) {
			return tc, nil
		}
		return m, nil
	}
	rt.pub("GET /api/c/tier", func(c *C) error {
		tiers := []any{}
		for _, t := range ownerList(jparse(c.S()["loyalty_tiers"], []any{})) {
			m, _ := t.(map[string]any)
			o := M{}
			for _, k := range []string{"name", "minCents", "pct", "perk"} {
				if v, ok := m[k]; ok {
					o[k] = v
				}
			}
			tiers = append(tiers, o)
		}
		var me any
		if cu := c.Customer(); cu != nil {
			var err error
			if me, err = c.ownerTierFor(cu.ID); err != nil {
				return err
			}
		}
		return c.JSON(M{"tiers": tiers, "me": me})
	}, a.publicLim())
	rt.staff("GET /customers/{id}/tier", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.ownerTierFor(id)
		if err != nil {
			return err
		}
		return c.JSON(t)
	})

	/* ===== call server ===== */
	rt.pub("POST /api/t/{token}/call", func(c *C) error {
		kinds := make([]string, 0, 4)
		for _, k := range []string{"server", "check", "water", "help"} {
			kinds = append(kinds, k)
		}
		b, err := c.Body(valid.Ordered("kind", valid.Enum(kinds...)))
		if err != nil {
			return err
		}
		var t store.Row
		if tok := c.Param("token"); ownerTableTok.MatchString(tok) {
			if t, err = c.One(`SELECT * FROM tables WHERE qr_token = ?`, tok); err != nil {
				return err
			}
		}
		if t == nil {
			return notFound("This table code is not valid")
		}
		if c.S()["table_calls"] != "1" {
			return forbidden("Please wave to your server.")
		}
		kind := str(b["kind"])
		recent, err := c.One(`SELECT id FROM table_calls WHERE table_id = ? AND kind = ? AND ack_at IS NULL AND at > datetime('now','-2 minutes')`, t["id"], kind)
		if err != nil {
			return err
		}
		if recent != nil {
			return c.JSON(M{"ok": true, "already": true})
		}
		if _, err := c.Run(`INSERT INTO table_calls (table_id, kind) VALUES (?, ?)`, t["id"], kind); err != nil {
			return err
		}
		label := c.S()["unit_label"] + " " + str(t["label"])
		c.Emit("staff", "security", M{"type": "call", "detail": label + " " + ownerCallKinds[kind]})
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": label + " " + ownerCallKinds[kind], "body": "Tap to open the floor.", "tag": fmt.Sprintf("call-%v", t["id"]), "url": "/floor"}, i64(t["server_id"]))
		c.Notify("tables")
		return c.OK()
	}, a.publicLim())
	rt.staff("GET /table-calls", "staff", func(c *C) error {
		rows, err := c.All(`SELECT c.*, t.label FROM table_calls c JOIN tables t ON t.id = c.table_id WHERE c.ack_at IS NULL AND c.at > datetime('now','-2 hours') ORDER BY c.id`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /table-calls/{id}/ack", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE table_calls SET ack_at = datetime('now'), ack_by = ? WHERE id = ? OR (table_id = (SELECT table_id FROM table_calls WHERE id = ?) AND ack_at IS NULL)`, c.U.ID, id, id); err != nil {
			return err
		}
		c.Notify("tables")
		return c.OK()
	})

	/* ===== weekly owner report ===== */
	rt.staff("GET /weekly-report", "owner", func(c *C) error {
		w := c.Q("week")
		if !ownerDateRx.MatchString(w) {
			w = c.ownerLastMonday()
		}
		r, err := c.ownerWeeklyReport(w)
		if err != nil {
			return err
		}
		r["text"] = ownerReportText(r)
		return c.JSON(r)
	})
	rt.staff("POST /weekly-report/send", "owner", func(c *C) error {
		raw, _ := c.Raw().(map[string]any)
		w, _ := raw["week"].(string)
		if !ownerDateRx.MatchString(w) {
			w = c.ownerLastMonday()
		}
		r, err := c.ownerSendReport(w, false)
		if err != nil {
			return err
		}
		if err := c.Audit("report.weekly", w); err != nil {
			return err
		}
		return c.JSON(r)
	})

	/* ===== languages ===== */
	rt.pub("GET /api/public/langs", func(c *C) error {
		out := []any{}
		for _, l := range ownerList(jparse(c.S()["languages"], []any{"en", "es"})) {
			code, _ := l.(string)
			if name, ok := ownerLangs[code]; ok {
				out = append(out, M{"code": code, "name": name})
			}
		}
		return c.JSON(out)
	}, a.publicLim())

	/* ===== supplier bills ===== */
	billSchema := func() *valid.ObjectS {
		return valid.Ordered("supplierId", valid.Int(), "poId", valid.Int().Nullable().Optional(), "number", valid.String().Trim().Max(40).Optional(),
			"billDate", valid.String().Regex(ownerDateRE), "dueDate", valid.String().Regex(ownerDateRE), "amountCents", valid.Int().Min(1).Max(100_000_000),
			"category", valid.Enum("food", "drinks", "supplies", "equipment", "rent", "utilities", "services", "other").Default("food"), "note", valid.String().Trim().Max(300).Optional())
	}
	rt.staff("GET /supplier-bills", "owner", func(c *C) error {
		status := c.Q("status")
		if status != "open" && status != "paid" && status != "all" {
			status = "open"
		}
		var list []store.Row
		var err error
		if status == "all" {
			list, err = c.All(`SELECT * FROM supplier_bills WHERE status <> 'void' ORDER BY due_date, id LIMIT 300`)
		} else {
			list, err = c.All(`SELECT * FROM supplier_bills WHERE status = ? ORDER BY due_date, id LIMIT 300`, status)
		}
		if err != nil {
			return err
		}
		if list, err = c.ownerBillViews(list); err != nil {
			return err
		}
		open, err := c.All(`SELECT * FROM supplier_bills WHERE status = 'open'`)
		if err != nil {
			return err
		}
		if open, err = c.ownerBillViews(open); err != nil {
			return err
		}
		var cur, d30, d60, d61, owed, dueWeek int64
		week := ownerAddDays(c.ownerToday(), 7)
		for _, b := range open {
			o, od := i64(b["owedCents"]), i64(b["overdueDays"])
			switch {
			case od == 0:
				cur += o
			case od <= 30:
				d30 += o
			case od <= 60:
				d60 += o
			default:
				d61 += o
			}
			owed += o
			if str(b["due_date"]) <= week {
				dueWeek += o
			}
		}
		unbilled, err := c.All(`SELECT p.id, p.received_at, s.name supplier, p.supplier_id FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id WHERE p.status = 'received' AND NOT EXISTS (SELECT 1 FROM supplier_bills b WHERE b.po_id = p.id AND b.status <> 'void') ORDER BY p.received_at DESC NULLS LAST LIMIT 20`)
		if err != nil {
			return err
		}
		for _, p := range unbilled {
			if p["totalCents"], err = c.ownerPoTotal(p["id"]); err != nil {
				return err
			}
		}
		sups, err := c.All(`SELECT id, name, terms_days FROM suppliers WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		return c.JSON(M{"bills": list, "aging": M{"current": cur, "d1_30": d30, "d31_60": d60, "d60": d61}, "owedCents": owed, "dueWeekCents": dueWeek, "unbilled": unbilled, "suppliers": sups})
	})
	rt.staff("POST /supplier-bills", "owner", func(c *C) error {
		b, err := c.Body(billSchema())
		if err != nil {
			return err
		}
		if str(b["dueDate"]) < str(b["billDate"]) {
			return bad("The due date is before the bill date")
		}
		if err := c.assertOpen(str(b["billDate"])); err != nil { // round 62: closed months
			return err
		}
		if s, err := c.One(`SELECT 1 FROM suppliers WHERE id = ?`, b["supplierId"]); err != nil {
			return err
		} else if s == nil {
			return bad("Pick a supplier")
		}
		if truthy(b["number"]) {
			d, err := c.One(`SELECT 1 FROM supplier_bills WHERE supplier_id = ? AND number = ? AND status <> 'void'`, b["supplierId"], b["number"])
			if err != nil {
				return err
			}
			if d != nil {
				return conflict(fmt.Sprintf("Bill %s from this supplier is already entered", str(b["number"])))
			}
		}
		res, err := c.Run(`INSERT INTO supplier_bills (supplier_id, po_id, number, bill_date, due_date, amount_cents, category, note, created_by) VALUES (?,?,?,?,?,?,?,?,?)`,
			b["supplierId"], b["poId"], orNil(b["number"]), b["billDate"], b["dueDate"], b["amountCents"], b["category"], orNil(b["note"]), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("bill.add", fmt.Sprintf("%s due %s", ownerFmt(b["amountCents"]), str(b["dueDate"]))); err != nil {
			return err
		}
		c.Notify("bills")
		return c.JSON(M{"id": res.LastID})
	})
	rt.staff("PUT /supplier-bills/{id}", "owner", func(c *C) error {
		b, err := c.Body(billSchema())
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		was, err := c.One(`SELECT bill_date FROM supplier_bills WHERE id = ? AND status <> 'void'`, id)
		if err != nil {
			return err
		}
		if was != nil {
			if err := c.assertOpen(str(was["bill_date"])); err != nil { // round 62: closed months
				return err
			}
			if err := c.assertOpen(str(b["billDate"])); err != nil { // round 62: closed months
				return err
			}
		}
		if _, err := c.Run(`UPDATE supplier_bills SET supplier_id=?, po_id=?, number=?, bill_date=?, due_date=?, amount_cents=?, category=?, note=? WHERE id=? AND status <> 'void'`,
			b["supplierId"], b["poId"], orNil(b["number"]), b["billDate"], b["dueDate"], b["amountCents"], b["category"], orNil(b["note"]), id); err != nil {
			return err
		}
		c.Notify("bills")
		return c.OK()
	})
	rt.staff("POST /supplier-bills/{id}/pay", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("amountCents", valid.Int().Min(1).Max(100_000_000), "method", valid.Enum("ach", "check", "card", "cash", "zelle", "other"),
			"reference", valid.String().Trim().Max(60).Optional(), "paidOn", valid.String().Regex(ownerDateRE)))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		bill, err := c.One(`SELECT * FROM supplier_bills WHERE id = ? AND status = 'open'`, id)
		if err != nil {
			return err
		}
		if bill == nil {
			return conflict("This bill is not open")
		}
		if err := c.assertOpen(str(b["paidOn"])); err != nil { // round 62: closed months
			return err
		}
		number := bill["number"]
		v, err := c.ownerBillView(bill)
		if err != nil {
			return err
		}
		amt, owedC := i64(b["amountCents"]), i64(v["owedCents"])
		if amt > owedC {
			return bad("Only " + ownerFmt(owedC) + " is owed on this bill")
		}
		if _, err := c.Run(`INSERT INTO bill_payments (bill_id, amount_cents, method, reference, paid_on, user_id) VALUES (?,?,?,?,?,?)`, v["id"], amt, b["method"], orNil(b["reference"]), b["paidOn"], c.U.ID); err != nil {
			return err
		}
		if amt == owedC {
			if _, err := c.Run(`UPDATE supplier_bills SET status = 'paid', paid_at = datetime('now') WHERE id = ?`, v["id"]); err != nil {
				return err
			}
		}
		if str(b["method"]) == "cash" {
			cs, err := c.One(`SELECT id FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1`)
			if err != nil {
				return err
			}
			if cs != nil {
				ref := str(number)
				if !truthy(number) {
					ref = str(v["id"])
				}
				if _, err := c.Run(`INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id) VALUES (?, 'out', ?, ?, ?)`, cs["id"], amt, fmt.Sprintf("Paid %s bill %s", str(v["supplier"]), ref), c.U.ID); err != nil {
					return err
				}
			}
		}
		if err := c.Audit("bill.pay", fmt.Sprintf("%s %s %s", str(v["supplier"]), ownerFmt(amt), str(b["method"]))); err != nil {
			return err
		}
		c.Notify("bills")
		c.Notify("cash")
		return c.OK()
	})
	rt.staff("POST /supplier-bills/{id}/void", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		was, err := c.One(`SELECT bill_date FROM supplier_bills WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if was != nil {
			if err := c.assertOpen(str(was["bill_date"])); err != nil { // round 62: closed months
				return err
			}
		}
		r, err := c.Run(`UPDATE supplier_bills SET status = 'void' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bill_payments p WHERE p.bill_id = supplier_bills.id)`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return conflict("A bill with payments cannot be voided")
		}
		if err := c.Audit("bill.void", "#"+c.Param("id")); err != nil {
			return err
		}
		c.Notify("bills")
		return c.OK()
	})
	rt.staff("PUT /supplier-bills/{id}/photo", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("dataUrl", valid.String().Max(1_400_000)))
		if err != nil {
			return err
		}
		m := ownerFileRE.FindStringSubmatch(str(b["dataUrl"]))
		if m == nil {
			return bad("Upload a photo or a PDF")
		}
		buf, err := base64.StdEncoding.DecodeString(m[3])
		if err != nil {
			buf, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(m[3], "="))
		}
		sig := map[string][]byte{"png": {0x89, 0x50, 0x4e, 0x47}, "jpeg": {0xff, 0xd8, 0xff}, "webp": {0x52, 0x49, 0x46, 0x46}, "": {0x25, 0x50, 0x44, 0x46}}[m[2]]
		okSig := len(buf) >= len(sig)
		for i := 0; okSig && i < len(sig); i++ {
			okSig = buf[i] == sig[i]
		}
		if len(buf) > 1_000_000 || !okSig {
			return bad("That file is not valid (max 1 MB)")
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`, fmt.Sprintf("bill:%d", id), m[1], buf); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE supplier_bills SET photo_version = ? WHERE id = ?`, itoa(nowMs()), id); err != nil {
			return err
		}
		c.Notify("bills")
		return c.OK()
	})
	rt.staff("GET /supplier-bills/{id}/photo", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT mime, data FROM assets WHERE key = ?`, fmt.Sprintf("bill:%d", id))
		if err != nil {
			return err
		}
		if r == nil {
			c.W.WriteHeader(404)
			return nil
		}
		c.W.Header().Set("Content-Type", str(r["mime"]))
		c.W.Header().Set("Cache-Control", "private, max-age=3600")
		data, _ := r["data"].([]byte)
		_, _ = c.W.Write(data)
		return nil
	})
	rt.staff("GET /supplier-bills.csv", "owner", func(c *C) error {
		rows, err := c.All(`SELECT * FROM supplier_bills WHERE status <> 'void' ORDER BY bill_date`)
		if err != nil {
			return err
		}
		if rows, err = c.ownerBillViews(rows); err != nil {
			return err
		}
		q := func(v any) string { return `"` + strings.ReplaceAll(str(v), `"`, `""`) + `"` }
		d := func(v any) string { return fmt.Sprintf("%.2f", f64(v)/100) }
		lines := []string{"Supplier,Bill number,Bill date,Due date,Category,Amount,Paid,Owed,Status"}
		for _, b := range rows {
			lines = append(lines, strings.Join([]string{q(b["supplier"]), q(b["number"]), str(b["bill_date"]), str(b["due_date"]), str(b["category"]), d(b["amount_cents"]), d(b["paidCents"]), d(b["owedCents"]), str(b["status"])}, ","))
		}
		c.W.Header().Set("Content-Type", "text/csv; charset=utf-8")
		c.W.Header().Set("Content-Disposition", `attachment; filename="supplier-bills.csv"`)
		_, _ = c.W.Write([]byte(strings.Join(lines, "\n")))
		return nil
	})
	rt.staff("PUT /suppliers/{id}/terms", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("days", valid.Int().Min(0).Max(180)))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE suppliers SET terms_days = ? WHERE id = ?`, b["days"], id); err != nil {
			return err
		}
		return c.OK()
	})

	/* ===== jobs ===== */
	a.every("owner", time.Minute, func(c *C) error {
		s := c.S()
		today, name, hm := c.ownerToday(), s["business_name"], c.ownerHM()
		// equipment service due / overdue, once a day after 9am
		if hm >= "09:00" {
			first, err := c.ownerOnce("eq:" + today)
			if err != nil {
				return err
			}
			if first {
				rows, err := c.All(`SELECT * FROM equipment WHERE active = 1 AND service_every_days IS NOT NULL AND last_service IS NOT NULL`)
				if err != nil {
					return err
				}
				var due []store.Row
				over := false
				for _, e := range rows {
					if _, err := c.ownerEqView(e); err != nil {
						return err
					}
					if e["dueInDays"] != nil && i64(e["dueInDays"]) <= 7 {
						due = append(due, e)
						over = over || i64(e["dueInDays"]) < 0
					}
				}
				// required services (hood, grease trap, fire suppression) with no visit on record yet get a nudge too
				never, err := c.All(`SELECT name FROM equipment WHERE active = 1 AND required_kind IS NOT NULL AND last_service IS NULL ORDER BY id`)
				if err != nil {
					return err
				}
				if len(due) > 0 || len(never) > 0 {
					word := "due soon"
					if over {
						word = "overdue"
					}
					var parts []string
					for _, e := range due {
						d := i64(e["dueInDays"])
						switch {
						case d < 0:
							parts = append(parts, fmt.Sprintf("%s %d days overdue", str(e["name"]), -d))
						case d == 0:
							parts = append(parts, str(e["name"])+" today")
						default:
							parts = append(parts, fmt.Sprintf("%s in %d days", str(e["name"]), d))
						}
					}
					for _, e := range never {
						parts = append(parts, str(e["name"])+": no visit on record")
					}
					if len(parts) > 3 {
						parts = parts[:3]
					}
					c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": name + ": equipment service " + word, "body": strings.Join(parts, ", "), "tag": "equipment", "url": "/equipment"}, 0)
				}
				bills, err := c.All(`SELECT * FROM supplier_bills WHERE status = 'open' AND due_date <= ?`, ownerAddDays(today, 3))
				if err != nil {
					return err
				}
				if bills, err = c.ownerBillViews(bills); err != nil {
					return err
				}
				var owing []store.Row
				for _, b := range bills {
					if i64(b["owedCents"]) > 0 {
						owing = append(owing, b)
					}
				}
				if len(owing) > 0 {
					var parts []string
					for i, b := range owing {
						if i == 3 {
							break
						}
						when := "due " + str(b["due_date"])
						if i64(b["overdueDays"]) != 0 {
							when = fmt.Sprintf("(%d days late)", i64(b["overdueDays"]))
						}
						parts = append(parts, fmt.Sprintf("%s %s %s", str(b["supplier"]), ownerFmt(b["owedCents"]), when))
					}
					pl := "s"
					if len(owing) == 1 {
						pl = ""
					}
					c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": fmt.Sprintf("%s: %d supplier bill%s due", name, len(owing), pl), "body": strings.Join(parts, ", "), "tag": "bills", "url": "/bills"}, 0)
				}
			}
		}
		// auto reorder, at most every 2 hours during the day
		if s["auto_reorder"] == "1" && hm >= "06:00" && hm <= "22:00" {
			var h int
			fmt.Sscanf(hm[:2], "%d", &h)
			first, err := c.ownerOnce(fmt.Sprintf("ar:%s:%d", today, h/2))
			if err != nil {
				return err
			}
			if first {
				if _, err := c.ownerAutoReorder(nil); err != nil {
					return err
				}
			}
		}
		// weekly owner report on Monday at the chosen hour
		hour := ownerNum(s["weekly_report_hour"])
		if !truthy(s["weekly_report_hour"]) {
			hour = 8
		}
		var h int
		fmt.Sscanf(hm[:2], "%d", &h)
		if s["weekly_report"] == "1" && c.ownerDow() == 1 && float64(h) >= hour {
			first, err := c.ownerOnce("wr:" + today)
			if err != nil {
				return err
			}
			if first {
				if _, err := c.ownerSendReport(c.ownerLastMonday(), true); err != nil {
					return err
				}
			}
		}
		// stale table calls clear themselves
		_, err := c.Run(`UPDATE table_calls SET ack_at = datetime('now') WHERE ack_at IS NULL AND at < datetime('now','-30 minutes')`)
		return err
	})
}
