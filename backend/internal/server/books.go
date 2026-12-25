package server

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of books.js (round 32): recurring bills (rent, loans, insurance, subscriptions), a storage map so the stock
// count follows the walk through the building, a local events calendar with how busy similar days were, and reasons
// for every void and comp with totals by person and by reason.
// (The tables are created by migrations/0012_round32.sql.)

func init() { modules = append(modules, (*App).registerBooks) }

var (
	booksVoidReasons = []string{"mistake", "changed_mind", "quality", "long_wait", "duplicate", "test", "vip", "birthday", "staff_meal", "other", "none"}
	booksCats        = []string{"rent", "loan", "lease", "insurance", "utilities", "subscription", "tax", "other"}
	booksEveryKeys   = []string{"weekly", "monthly", "quarterly", "yearly"}
	booksEvery       = map[string]float64{"weekly": 52.0 / 12, "monthly": 1, "quarterly": 1.0 / 3, "yearly": 1.0 / 12}
	booksEKinds      = []string{"concert", "sports", "festival", "convention", "holiday", "school", "other"}
)

/* ---------- JS-like helpers ---------- */

// booksAddDaysF is addDays(d, n) for a possibly fractional n (JS adds n * 86400000 ms to noon UTC).
func booksAddDaysF(d string, n float64) string {
	t, _ := time.Parse("2006-01-02", d)
	t = t.Add(12 * time.Hour).Add(time.Duration(n * float64(24*time.Hour)))
	return t.Format("2006-01-02")
}

// booksDim is dim(y, m): the days in month m (1-12) of year y.
func booksDim(y, m int) int { return time.Date(y, time.Month(m)+1, 0, 0, 0, 0, 0, time.UTC).Day() }

// booksAddMonths is addMonths(d, n, dueDay): forward by whole months, landing on dueDay or the month's last day.
func booksAddMonths(d string, n, dueDay int) string {
	y, _ := strconv.Atoi(d[0:4])
	mo, _ := strconv.Atoi(d[5:7])
	m := mo - 1 + n
	ny := y + int(math.Floor(float64(m)/12))
	nm := (m%12+12)%12 + 1
	day := dueDay
	if dim := booksDim(ny, nm); dim < day {
		day = dim
	}
	return fmt.Sprintf("%d-%02d-%02d", ny, nm, day)
}

func booksAdvance(b store.Row, d string) string {
	switch str(b["every"]) {
	case "weekly":
		return addDays(d, 7)
	case "monthly":
		return booksAddMonths(d, 1, int(i64(b["due_day"])))
	case "quarterly":
		return booksAddMonths(d, 3, int(i64(b["due_day"])))
	}
	return booksAddMonths(d, 12, int(i64(b["due_day"])))
}

func booksMonthly(b store.Row) int64 {
	return roundJS(float64(i64(b["amount_cents"])) * booksEvery[str(b["every"])])
}

func booksSortRows(rows []store.Row, keys ...string) {
	sort.SliceStable(rows, func(i, j int) bool {
		for _, k := range keys {
			if x := upkeepCmp(str(rows[i][k]), str(rows[j][k])); x != 0 {
				return x < 0
			}
		}
		return i64(rows[i]["id"]) < i64(rows[j]["id"])
	})
}

/* ---------- recurring bills ---------- */

func booksBillSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(60), "category", valid.Enum(booksCats...),
		"amountCents", valid.Int().MinMsg(1, "Enter the amount").Max(100_000_000), "every", valid.Enum(booksEveryKeys...),
		"nextDue", safetyDayField("Pick the next due date"), "autopay", valid.Bool().Default(false), "notes", valid.String().Trim().Max(300).Default(""))
}

func (c *C) booksBill(id any) (store.Row, error) { return c.backbarActive("recurring_bills", id) }

func (c *C) booksBillView(b store.Row, today string) (M, error) {
	dueIn := safetyDaysBetween(today, str(b["next_due"]))
	last, err := c.One(`SELECT paid_on, amount_cents FROM recurring_paid WHERE bill_id = ? ORDER BY id DESC LIMIT 1`, b["id"])
	if err != nil {
		return nil, err
	}
	var lastPaid any
	if last != nil {
		lastPaid = M{"on": last["paid_on"], "amountCents": last["amount_cents"]}
	}
	status := "ok"
	if dueIn < 0 {
		status = "overdue"
	} else if dueIn <= 7 {
		status = "due"
	}
	return M{"id": b["id"], "name": b["name"], "category": b["category"], "amountCents": b["amount_cents"], "every": b["every"], "nextDue": b["next_due"], "autopay": truthy(b["autopay"]),
		"notes": b["notes"], "monthlyCents": booksMonthly(b), "dueIn": dueIn, "status": status, "lastPaid": lastPaid}, nil
}

// booksBillsSweep is h.billsSweep: tell the owner once about each bill due within three days (or overdue).
func (c *C) booksBillsSweep() error {
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM recurring_bills WHERE active = 1 AND autopay = 0 AND next_due <= ?`, addDays(today, 3))
	if err != nil {
		return err
	}
	for _, b := range rows {
		key := fmt.Sprintf("bill:%v:%s", b["id"], str(b["next_due"]))
		r, err := c.Run(`INSERT INTO recurring_alerts (key, at) VALUES (?, ?) ON CONFLICT DO NOTHING`, key, store.Now())
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			continue
		}
		dueIn := safetyDaysBetween(today, str(b["next_due"]))
		when := fmt.Sprintf("is due in %d days", dueIn)
		switch {
		case dueIn < 0:
			when = "is overdue"
		case dueIn == 0:
			when = "is due today"
		case dueIn == 1:
			when = "is due in 1 day"
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": fmt.Sprintf("%s: %s %s", c.safetyBiz(), str(b["name"]), when),
			"body": fmt.Sprintf("$%s due %s.", dollars(i64(b["amount_cents"])), str(b["next_due"])), "tag": key, "url": "/recurring-bills"}, 0)
	}
	return nil
}

/* ---------- storage map ---------- */

func (c *C) booksArea(id any) (store.Row, error) { return c.backbarActive("storage_areas", id) }

func (c *C) booksAreas() ([]store.Row, error) {
	return c.All(`SELECT * FROM storage_areas WHERE active = 1 ORDER BY sort, id`)
}

// booksWalk is walk(): the areas, the items placed in them in walking order, and the items not on the map.
func (c *C) booksWalk() (as, placed, loose []store.Row, err error) {
	ings, err := c.All(`SELECT i.id, i.name, i.unit, i.stock, i.barcode, s.area_id, s.shelf, s.sort FROM ingredients i LEFT JOIN storage_spots s ON s.ingredient_id = i.id WHERE i.active = 1`)
	if err != nil {
		return nil, nil, nil, err
	}
	as, err = c.booksAreas()
	if err != nil {
		return nil, nil, nil, err
	}
	pos := map[int64]int{}
	for i, a := range as {
		pos[i64(a["id"])] = i
	}
	for _, x := range ings {
		if _, ok := pos[i64(x["area_id"])]; ok && x["area_id"] != nil {
			placed = append(placed, x)
		} else {
			loose = append(loose, x)
		}
	}
	sort.SliceStable(placed, func(i, j int) bool {
		a, b := placed[i], placed[j]
		if pa, pb := pos[i64(a["area_id"])], pos[i64(b["area_id"])]; pa != pb {
			return pa < pb
		}
		if sa, sb := i64(a["sort"]), i64(b["sort"]); sa != sb {
			return sa < sb
		}
		if x := upkeepCmp(str(a["name"]), str(b["name"])); x != 0 {
			return x < 0
		}
		return i64(a["id"]) < i64(b["id"])
	})
	booksSortRows(loose, "name")
	return as, placed, loose, nil
}

// booksSameIDs is the "list every X once" check: ids holds each of have exactly once.
func booksSameIDs(ids []any, have []int64) bool {
	if len(ids) != len(have) {
		return false
	}
	in := map[int64]bool{}
	for _, h := range have {
		in[h] = true
	}
	seen := map[int64]bool{}
	for _, v := range ids {
		id := i64(v)
		if !in[id] {
			return false
		}
		seen[id] = true
	}
	return len(seen) == len(have)
}

func booksIDsSchema(max int) *valid.ObjectS {
	return valid.Ordered("ids", valid.Array(valid.Int().Positive()).Max(max))
}

/* ---------- local events ---------- */

func booksEventSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(80), "kind", valid.Enum(booksEKinds...), "day", safetyDayField("Pick the day"),
		"endDay", safetyDayField("Pick a real date").Optional(), "venue", valid.String().Trim().Max(60).Default(""),
		"size", valid.Enum("small", "medium", "large").Default("medium"), "notes", valid.String().Trim().Max(300).Default(""))
}

// booksEventBody is parse(eventSchema, req.body), with its refine on endDay (see zodBody).
func (c *C) booksEventBody() (valid.M, error) {
	return zodBody(c, booksEventSchema(), func() bool {
		return zodIsStr(c, "name", false) && zodIsEnum(c, "kind", false, booksEKinds...) && zodIsStr(c, "day", false) && zodIsStr(c, "endDay", true) &&
			zodIsStr(c, "venue", true) && zodIsEnum(c, "size", true, "small", "medium", "large") && zodIsStr(c, "notes", true)
	}, func(b valid.M) []string {
		day, end := zodRawStr(c, "day", ""), zodRawStr(c, "endDay", "")
		if end == "" || (end >= day && backbarValidDay(day) && backbarValidDay(end) && safetyDaysBetween(day, end) <= 13) {
			return nil
		}
		return []string{"endDay: Ends before it starts, or runs over two weeks"}
	})
}

func booksEndDay(b valid.M) string {
	if e := str(b["endDay"]); e != "" {
		return e
	}
	return str(b["day"])
}

func (c *C) booksDayStats(d string) (int64, int64, error) {
	a, z := opsDayBounds(d, opsTZ(c))
	r, err := c.Get(`SELECT COUNT(*) c, COALESCE(SUM(total_cents),0)::bigint s FROM orders WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?`, a, z)
	if err != nil {
		return 0, 0, err
	}
	return i64(r["c"]), i64(r["s"]), nil
}

// booksDayVsUsual is dayVsUsual(d): a day against the same weekday in the four weeks before it.
func (c *C) booksDayVsUsual(d string) (M, error) {
	xc, xs, err := c.booksDayStats(d)
	if err != nil {
		return nil, err
	}
	var bc, bsum int64
	for _, n := range []int{7, 14, 21, 28} {
		cc, ss, err := c.booksDayStats(addDays(d, -n))
		if err != nil {
			return nil, err
		}
		bc += cc
		bsum += ss
	}
	bo, bs := float64(bc)/4, float64(bsum)/4
	var lift any
	if bs > 0 {
		lift = roundJS(((float64(xs) - bs) / bs) * 100)
	}
	return M{"day": d, "orders": xc, "salesCents": xs, "usualOrders": float64(roundJS(bo*10)) / 10, "usualSalesCents": roundJS(bs), "liftPct": lift}, nil
}

func (c *C) booksEventView(e store.Row, today string) (M, error) {
	history := []M{}
	lifts := []int64{}
	for d := str(e["day"]); d <= str(e["end_day"]); d = addDays(d, 1) {
		if d >= today {
			continue
		}
		h, err := c.booksDayVsUsual(d)
		if err != nil {
			return nil, err
		}
		history = append(history, h)
		if h["liftPct"] != nil {
			lifts = append(lifts, h["liftPct"].(int64))
		}
	}
	var lift any
	if len(lifts) > 0 {
		var s int64
		for _, l := range lifts {
			s += l
		}
		lift = roundJS(float64(s) / float64(len(lifts)))
	}
	return M{"id": e["id"], "name": e["name"], "kind": e["kind"], "day": e["day"], "endDay": e["end_day"], "venue": e["venue"], "size": e["size"], "notes": e["notes"],
		"past": str(e["end_day"]) < today, "history": history, "liftPct": lift}, nil
}

/* ---------- void and comp reasons ---------- */

func booksIsReason(r string) bool {
	for _, x := range booksVoidReasons {
		if x == r {
			return true
		}
	}
	return false
}

// booksVoidReason is h.voidReason(body). Older callers send a free-text reason; anything not on the list is kept as
// 'other' with the text as the note.
func (c *C) booksVoidReason() (M, error) {
	b, err := c.Body(valid.Ordered("reason", valid.String().Trim().Max(200).Optional(), "note", valid.String().Trim().Max(200).Default("")))
	if err != nil {
		return nil, err
	}
	reason, note := str(b["reason"]), str(b["note"])
	if reason == "none" {
		reason = ""
	}
	if reason != "" && !booksIsReason(reason) {
		if note == "" {
			note = reason
		}
		reason = "other"
	}
	if reason == "other" && note == "" {
		return nil, bad("Say why")
	}
	if reason == "" && c.S()["void_reason_required"] == "1" {
		return nil, bad("Pick a reason for the void")
	}
	if reason == "" {
		reason = "none"
	}
	return M{"reason": reason, "note": note}, nil
}

// booksCompSchema is compSchema. Its errorMap ("Pick a reason") is a zod 3 option that zod 4 ignores, so Node
// answers with the plain enum message; this does the same.
func booksCompSchema() *valid.ObjectS {
	return valid.Ordered("amountCents", valid.Int().Min(1).Max(10_000_000).Optional(), "percent", valid.Number().Min(1).Max(100).Optional(),
		"reason", valid.Enum(booksCompReasons()...), "note", valid.String().Trim().Max(200).Default(""))
}

func booksCompReasons() []string {
	reasons := []string{}
	for _, r := range booksVoidReasons {
		if r != "none" {
			reasons = append(reasons, r)
		}
	}
	return reasons
}

// booksCompBody is parse(compSchema, req.body) with both its refines (see zodBody).
func (c *C) booksCompBody() (valid.M, error) {
	return zodBody(c, booksCompSchema(), func() bool {
		return zodIsNum(c, "amountCents", true, true) && zodIsNum(c, "percent", false, true) && zodIsEnum(c, "reason", false, booksCompReasons()...) && zodIsStr(c, "note", true)
	}, func(b valid.M) []string {
		out := []string{}
		_, a := zodRaw(c, "amountCents")
		_, p := zodRaw(c, "percent")
		if a == p {
			out = append(out, "input: Give an amount or a percent")
		}
		note := strings.TrimSpace(zodRawStr(c, "note", ""))
		if zodRawStr(c, "reason", "") == "other" && note == "" {
			out = append(out, "note: Say why")
		}
		return out
	})
}

func (c *C) booksVoidsComps() error {
	n := safetyQNum(c, "days")
	if math.IsNaN(n) || n == 0 {
		n = 30
	}
	days := math.Min(90, math.Max(1, n))
	to := opsToday(c)
	from := booksAddDaysF(to, -(days - 1))
	tz := opsTZ(c)
	a, _ := opsDayBounds(from, tz)
	_, z := opsDayBounds(to, tz)
	rows, err := c.All(`SELECT v.*, o.number, u.name by_name, a.name ok_name FROM void_log v LEFT JOIN orders o ON o.id = v.order_id LEFT JOIN users u ON u.id = v.user_id
		LEFT JOIN users a ON a.id = v.approved_by WHERE v.at >= ? AND v.at < ? ORDER BY v.at DESC, v.id DESC`, a, z)
	if err != nil {
		return err
	}
	type tally struct {
		m            M
		sortKey      string
		voids, comps int64
		voidC, compC int64
	}
	tallyBy := func(key func(store.Row) string, init func(store.Row) (M, string)) []*tally {
		idx := map[string]*tally{}
		out := []*tally{}
		for _, r := range rows {
			k := key(r)
			t := idx[k]
			if t == nil {
				m, sk := init(r)
				t = &tally{m: m, sortKey: sk}
				idx[k] = t
				out = append(out, t)
			}
			if str(r["kind"]) == "void" {
				t.voids++
				t.voidC += i64(r["amount_cents"])
			} else {
				t.comps++
				t.compC += i64(r["amount_cents"])
			}
		}
		sort.SliceStable(out, func(i, j int) bool {
			ti, tj := out[i].voidC+out[i].compC, out[j].voidC+out[j].compC
			if ti != tj {
				return ti > tj
			}
			return upkeepCmp(out[i].sortKey, out[j].sortKey) < 0
		})
		return out
	}
	view := func(ts []*tally) []M {
		out := []M{}
		for _, t := range ts {
			m := M{"voids": t.voids, "voidCents": t.voidC, "comps": t.comps, "compCents": t.compC}
			for k, v := range t.m {
				m[k] = v
			}
			out = append(out, m)
		}
		return out
	}
	byReason := tallyBy(func(r store.Row) string { return str(r["reason"]) }, func(r store.Row) (M, string) { return M{"reason": r["reason"]}, str(r["reason"]) })
	byStaff := tallyBy(func(r store.Row) string { return strconv.FormatInt(i64(r["user_id"]), 10) }, func(r store.Row) (M, string) {
		name := "Unknown"
		if truthy(r["by_name"]) {
			name = str(r["by_name"])
		}
		return M{"userId": orNil(r["user_id"]), "name": name}, name
	})
	var vc, vs, cc, cs, none int64
	recent := []M{}
	for i, r := range rows {
		if str(r["kind"]) == "void" {
			vc++
			vs += i64(r["amount_cents"])
		} else if str(r["kind"]) == "comp" {
			cc++
			cs += i64(r["amount_cents"])
		}
		if str(r["reason"]) == "none" {
			none++
		}
		if i < 100 {
			recent = append(recent, M{"id": r["id"], "kind": r["kind"], "orderId": r["order_id"], "number": r["number"], "at": r["at"], "cents": r["amount_cents"], "reason": r["reason"],
				"note": r["note"], "by": orNil(r["by_name"]), "approvedBy": orNil(r["ok_name"])})
		}
	}
	return c.JSON(M{"from": from, "to": to, "required": c.S()["void_reason_required"] == "1", "voids": M{"count": vc, "cents": vs}, "comps": M{"count": cc, "cents": cs},
		"noReason": none, "byReason": view(byReason), "byStaff": view(byStaff), "recent": recent})
}

func (a *App) registerBooks(rt *router) {
	/* ================= recurring bills ================= */
	rt.staff("GET /recurring-bills", "owner", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT * FROM recurring_bills WHERE active = 1`)
		if err != nil {
			return err
		}
		booksSortRows(rows, "next_due", "name")
		list := []M{}
		byCat := map[string]int64{}
		cats := []string{}
		var monthlyTotal int64
		overdue := 0
		for _, b := range rows {
			v, err := c.booksBillView(b, today)
			if err != nil {
				return err
			}
			list = append(list, v)
			cat := str(b["category"])
			if _, ok := byCat[cat]; !ok {
				cats = append(cats, cat)
			}
			byCat[cat] += v["monthlyCents"].(int64)
			monthlyTotal += v["monthlyCents"].(int64)
			if v["status"] == "overdue" {
				overdue++
			}
		}
		// what falls due in the next 30 days, counting weekly bills more than once
		var next30 int64
		end := addDays(today, 30)
		for _, raw := range rows {
			d := str(raw["next_due"])
			for i := 0; i < 10 && d <= end; i++ {
				next30 += i64(raw["amount_cents"])
				d = booksAdvance(raw, d)
			}
		}
		sort.SliceStable(cats, func(i, j int) bool {
			if byCat[cats[i]] != byCat[cats[j]] {
				return byCat[cats[i]] > byCat[cats[j]]
			}
			return upkeepCmp(cats[i], cats[j]) < 0
		})
		byCategory := []M{}
		for _, k := range cats {
			byCategory = append(byCategory, M{"category": k, "monthlyCents": byCat[k]})
		}
		return c.JSON(M{"list": list, "monthlyTotalCents": monthlyTotal, "next30Cents": next30, "overdue": overdue, "byCategory": byCategory})
	})
	rt.staff("POST /recurring-bills", "owner", func(c *C) error {
		b, err := c.Body(booksBillSchema())
		if err != nil {
			return err
		}
		due, _ := strconv.Atoi(str(b["nextDue"])[8:])
		auto := 0
		if b["autopay"] == true {
			auto = 1
		}
		r, err := c.Run(`INSERT INTO recurring_bills (name, category, amount_cents, every, next_due, due_day, autopay, notes) VALUES (?,?,?,?,?,?,?,?)`,
			b["name"], b["category"], b["amountCents"], b["every"], b["nextDue"], due, auto, b["notes"])
		if err != nil {
			return err
		}
		if err := c.Audit("bill.add", fmt.Sprintf("%s %s %s", str(b["name"]), dollars(i64(b["amountCents"])), str(b["every"]))); err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /recurring-bills/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		cur, err := c.booksBill(id)
		if err != nil {
			return err
		}
		b, err := c.Body(booksBillSchema())
		if err != nil {
			return err
		}
		due := i64(cur["due_day"])
		if str(b["nextDue"]) != str(cur["next_due"]) {
			n, _ := strconv.Atoi(str(b["nextDue"])[8:])
			due = int64(n)
		}
		auto := 0
		if b["autopay"] == true {
			auto = 1
		}
		if _, err := c.Run(`UPDATE recurring_bills SET name = ?, category = ?, amount_cents = ?, every = ?, next_due = ?, due_day = ?, autopay = ?, notes = ? WHERE id = ?`,
			b["name"], b["category"], b["amountCents"], b["every"], b["nextDue"], due, auto, b["notes"], cur["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /recurring-bills/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.booksBill(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE recurring_bills SET active = 0 WHERE id = ?`, b["id"]); err != nil {
			return err
		}
		if err := c.Audit("bill.remove", str(b["name"])); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /recurring-bills/{id}/paid", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.booksBill(id)
		if err != nil {
			return err
		}
		p, err := c.Body(valid.Ordered("paidOn", safetyDayField("Pick a real date").Optional(), "amountCents", valid.Int().Min(1).Max(100_000_000).Optional()))
		if err != nil {
			return err
		}
		paidOn := str(p["paidOn"])
		if paidOn == "" {
			paidOn = opsToday(c)
		}
		if err := c.assertOpen(paidOn); err != nil { // round 62: closed months
			return err
		}
		amount := b["amount_cents"]
		if v, ok := p["amountCents"]; ok {
			amount = v
		}
		next := booksAdvance(b, str(b["next_due"]))
		if _, err := c.Run(`INSERT INTO recurring_paid (bill_id, due_on, paid_on, amount_cents, user_id, created_at) VALUES (?,?,?,?,?,?)`, b["id"], b["next_due"], paidOn, amount, c.U.ID, store.Now()); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE recurring_bills SET next_due = ? WHERE id = ?`, next, b["id"]); err != nil {
			return err
		}
		if err := c.Audit("bill.paid", fmt.Sprintf("%s due %s", str(b["name"]), str(b["next_due"]))); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "nextDue": next})
	})
	rt.staff("GET /recurring-bills/{id}/payments", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.booksBill(id)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT p.id, p.due_on, p.paid_on, p.amount_cents, u.name by_name FROM recurring_paid p LEFT JOIN users u ON u.id = p.user_id WHERE p.bill_id = ? ORDER BY p.id DESC LIMIT 60`, b["id"])
		if err != nil {
			return err
		}
		out := []M{}
		for _, p := range rows {
			out = append(out, M{"id": p["id"], "dueOn": p["due_on"], "paidOn": p["paid_on"], "amountCents": p["amount_cents"], "by": orNil(p["by_name"])})
		}
		return c.JSON(out)
	})
	// Undo the latest payment only, which puts the due date back.
	rt.staff("DELETE /recurring-paid/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM recurring_paid WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		latest, err := c.Get(`SELECT id FROM recurring_paid WHERE bill_id = ? ORDER BY id DESC LIMIT 1`, p["bill_id"])
		if err != nil {
			return err
		}
		if i64(latest["id"]) != i64(p["id"]) {
			return conflict("Only the latest payment can be undone")
		}
		if err := c.assertOpen(str(p["paid_on"])); err != nil { // round 62: closed months
			return err
		}
		if _, err := c.Run(`DELETE FROM recurring_paid WHERE id = ?`, p["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE recurring_bills SET next_due = ? WHERE id = ?`, p["due_on"], p["bill_id"]); err != nil {
			return err
		}
		return c.OK()
	})
	a.G["billsSweep"] = func(c *C, args ...any) (any, error) { return nil, c.booksBillsSweep() }
	a.every("recurring bills", time.Hour, func(c *C) error { return c.booksBillsSweep() })

	/* ================= storage map ================= */
	rt.staff("GET /storage-map", "manager", func(c *C) error {
		as, placed, loose, err := c.booksWalk()
		if err != nil {
			return err
		}
		areas := []M{}
		for _, a := range as {
			items := []M{}
			for _, x := range placed {
				if i64(x["area_id"]) == i64(a["id"]) {
					items = append(items, M{"ingredientId": x["id"], "name": x["name"], "unit": x["unit"], "shelf": x["shelf"]})
				}
			}
			areas = append(areas, M{"id": a["id"], "name": a["name"], "items": items})
		}
		unplaced := []M{}
		for _, x := range loose {
			unplaced = append(unplaced, M{"ingredientId": x["id"], "name": x["name"], "unit": x["unit"]})
		}
		return c.JSON(M{"areas": areas, "unplaced": unplaced})
	})
	// The stock count in walking order: area by area, shelf by shelf, then anything not on the map.
	rt.staff("GET /count-walk", "manager", func(c *C) error {
		as, placed, loose, err := c.booksWalk()
		if err != nil {
			return err
		}
		names := map[int64]any{}
		for _, a := range as {
			names[i64(a["id"])] = a["name"]
		}
		out := []M{}
		for _, x := range append(placed, loose...) {
			var area any
			shelf := any("")
			if n, ok := names[i64(x["area_id"])]; ok && x["area_id"] != nil {
				area, shelf = orNil(n), x["shelf"]
			}
			out = append(out, M{"id": x["id"], "name": x["name"], "unit": x["unit"], "stock": x["stock"], "barcode": x["barcode"], "area": area, "shelf": shelf})
		}
		return c.JSON(out)
	})
	areaName := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(40))
	}
	rt.staff("POST /storage-areas", "manager", func(c *C) error {
		b, err := c.Body(areaName())
		if err != nil {
			return err
		}
		m, err := c.Val(`SELECT MAX(sort) m FROM storage_areas WHERE active = 1`)
		if err != nil {
			return err
		}
		sortN := int64(0)
		if m != nil {
			sortN = i64(m) + 1
		}
		r, err := c.Run(`INSERT INTO storage_areas (name, sort) VALUES (?,?)`, b["name"], sortN)
		if err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /storage-areas/order", "manager", func(c *C) error {
		b, err := c.Body(booksIDsSchema(200))
		if err != nil {
			return err
		}
		as, err := c.booksAreas()
		if err != nil {
			return err
		}
		have := []int64{}
		for _, a := range as {
			have = append(have, i64(a["id"]))
		}
		ids, _ := b["ids"].([]any)
		if !booksSameIDs(ids, have) {
			return bad("List every area once")
		}
		for i, id := range ids {
			if _, err := c.Run(`UPDATE storage_areas SET sort = ? WHERE id = ?`, i, id); err != nil {
				return err
			}
		}
		return c.OK()
	})
	rt.staff("PUT /storage-areas/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ar, err := c.booksArea(id)
		if err != nil {
			return err
		}
		b, err := c.Body(areaName())
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE storage_areas SET name = ? WHERE id = ?`, b["name"], ar["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /storage-areas/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ar, err := c.booksArea(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE storage_areas SET active = 0 WHERE id = ?`, ar["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM storage_spots WHERE area_id = ?`, ar["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	// Put the items of one area in walking order (shelves are labels; the order is what the count follows).
	rt.staff("PUT /storage-areas/{id}/items", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ar, err := c.booksArea(id)
		if err != nil {
			return err
		}
		b, err := c.Body(booksIDsSchema(1000))
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT ingredient_id FROM storage_spots WHERE area_id = ?`, ar["id"])
		if err != nil {
			return err
		}
		have := []int64{}
		for _, r := range rows {
			have = append(have, i64(r["ingredient_id"]))
		}
		ids, _ := b["ids"].([]any)
		if !booksSameIDs(ids, have) {
			return bad("List every item in this area once")
		}
		for i, iid := range ids {
			if _, err := c.Run(`UPDATE storage_spots SET sort = ? WHERE ingredient_id = ?`, i, iid); err != nil {
				return err
			}
		}
		return c.OK()
	})
	rt.staff("PUT /storage-spots/{ingredientId}", "manager", func(c *C) error {
		n, ok := huddleJSNumber(c.Param("ingredientId"))
		if !ok || !backbarIsInt(n) || n <= 0 || n > math.MaxInt64/2 {
			return notFound("Not found")
		}
		iid := int64(n)
		if r, err := c.One(`SELECT 1 x FROM ingredients WHERE id = ? AND active = 1`, iid); err != nil {
			return err
		} else if r == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("areaId", valid.Int().Positive().Nullable(), "shelf", valid.String().Trim().Max(30).Default("")))
		if err != nil {
			return err
		}
		if b["areaId"] == nil {
			if _, err := c.Run(`DELETE FROM storage_spots WHERE ingredient_id = ?`, iid); err != nil {
				return err
			}
			return c.OK()
		}
		if _, err := c.booksArea(b["areaId"]); err != nil {
			return err
		}
		cur, err := c.One(`SELECT * FROM storage_spots WHERE ingredient_id = ?`, iid)
		if err != nil {
			return err
		}
		if cur != nil && i64(cur["area_id"]) == i64(b["areaId"]) {
			if _, err := c.Run(`UPDATE storage_spots SET shelf = ? WHERE ingredient_id = ?`, b["shelf"], iid); err != nil {
				return err
			}
			return c.OK()
		}
		m, err := c.Val(`SELECT MAX(sort) m FROM storage_spots WHERE area_id = ?`, b["areaId"])
		if err != nil {
			return err
		}
		sortN := int64(0)
		if m != nil {
			sortN = i64(m) + 1
		}
		if _, err := c.Run(`INSERT INTO storage_spots (ingredient_id, area_id, shelf, sort) VALUES (?,?,?,?) ON CONFLICT(ingredient_id) DO UPDATE SET area_id = excluded.area_id, shelf = excluded.shelf, sort = excluded.sort`,
			iid, b["areaId"], b["shelf"], sortN); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= local events ================= */
	rt.staff("GET /local-events", "manager", func(c *C) error {
		today := opsToday(c)
		from := addDays(today, -30)
		if s, ok := safetyQ(c, "from"); ok && backbarValidDay(s) {
			from = s
		}
		to := addDays(today, 90)
		if s, ok := safetyQ(c, "to"); ok && backbarValidDay(s) {
			to = s
		}
		if to < from || safetyDaysBetween(from, to) > 366 {
			return bad("Pick up to a year")
		}
		rows, err := c.All(`SELECT * FROM local_events WHERE end_day >= ? AND day <= ?`, from, to)
		if err != nil {
			return err
		}
		booksSortRows(rows, "day", "name")
		list := []M{}
		for _, e := range rows {
			v, err := c.booksEventView(e, today)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		// what similar past events did, by kind and size, for the ones still coming
		prows, err := c.All(`SELECT * FROM local_events WHERE end_day < ? AND day >= ?`, today, addDays(today, -730))
		if err != nil {
			return err
		}
		past := []M{}
		for _, e := range prows {
			v, err := c.booksEventView(e, today)
			if err != nil {
				return err
			}
			if v["liftPct"] != nil {
				past = append(past, v)
			}
		}
		for _, e := range list {
			if e["past"] == true {
				continue
			}
			same, sameSize := []M{}, []M{}
			for _, p := range past {
				if p["kind"] == e["kind"] && i64(p["id"]) != i64(e["id"]) {
					same = append(same, p)
					if p["size"] == e["size"] {
						sameSize = append(sameSize, p)
					}
				}
			}
			pool := same
			if len(sameSize) > 0 {
				pool = sameSize
			}
			if len(pool) == 0 {
				e["expect"] = nil
				continue
			}
			var s int64
			for _, p := range pool {
				s += p["liftPct"].(int64)
			}
			e["expect"] = M{"liftPct": roundJS(float64(s) / float64(len(pool))), "basedOn": len(pool), "sameSize": len(sameSize) > 0}
		}
		return c.JSON(M{"from": from, "to": to, "today": today, "list": list})
	})
	rt.staff("POST /local-events", "manager", func(c *C) error {
		b, err := c.booksEventBody()
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO local_events (name, kind, day, end_day, venue, size, notes) VALUES (?,?,?,?,?,?,?)`, b["name"], b["kind"], b["day"], booksEndDay(b), b["venue"], b["size"], b["notes"])
		if err != nil {
			return err
		}
		c.Notify("events")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /local-events/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if r, err := c.One(`SELECT 1 x FROM local_events WHERE id = ?`, id); err != nil {
			return err
		} else if r == nil {
			return notFound("Not found")
		}
		b, err := c.booksEventBody()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE local_events SET name = ?, kind = ?, day = ?, end_day = ?, venue = ?, size = ?, notes = ? WHERE id = ?`,
			b["name"], b["kind"], b["day"], booksEndDay(b), b["venue"], b["size"], b["notes"], id); err != nil {
			return err
		}
		c.Notify("events")
		return c.OK()
	})
	rt.staff("DELETE /local-events/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM local_events WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("events")
		return c.OK()
	})
	// For the pre-shift lineup and forecasts: what is on nearby today.
	a.G["localEventsOn"] = func(c *C, args ...any) (any, error) {
		d := str(args[0])
		return c.All(`SELECT name, kind, venue, size FROM local_events WHERE day <= ? AND end_day >= ? ORDER BY day, name, id`, d, d)
	}

	/* ================= void and comp reasons ================= */
	a.G["voidReason"] = func(c *C, args ...any) (any, error) {
		m, err := c.booksVoidReason()
		if err != nil {
			return nil, err
		}
		return m, nil
	}
	a.G["voidLogged"] = func(c *C, args ...any) (any, error) {
		o, why, user := args[0].(store.Row), args[1].(M), args[2].(*auth.User)
		var approved any
		if by, _ := args[3].(*auth.User); by != nil {
			approved = by.ID
		}
		_, err := c.Run(`INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, approved_by, at) VALUES (?,?,?,?,?,?,?,?)`,
			"void", o["id"], o["total_cents"], why["reason"], why["note"], user.ID, approved, store.Now())
		return nil, err
	}
	rt.staff("POST /orders/{id}/comp", "staff", func(c *C) error {
		by, err := c.managerOr("discount")
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Not found")
		}
		b, err := c.booksCompBody()
		if err != nil {
			return err
		}
		if str(o["status"]) == "void" {
			return conflict("That order is void")
		}
		if truthy(o["paid_at"]) {
			return conflict("That order is paid. Refund it instead.")
		}
		if err := c.assertOpenOrder(o); err != nil { // round 62: closed months
			return err
		}
		sub, err := c.N(`SELECT COALESCE(SUM(qty * price_cents),0)::bigint c FROM order_items WHERE order_id = ?`, o["id"])
		if err != nil {
			return err
		}
		disc0 := i64(o["discount_cents"])
		if disc0 > sub {
			disc0 = sub
		}
		room := sub - disc0
		if room <= 0 {
			return conflict("Nothing left to comp")
		}
		var want int64
		if v, ok := b["amountCents"]; ok {
			want = i64(v)
		} else {
			want = roundJS((float64(sub) * valid.ToFloat(b["percent"])) / 100)
		}
		amount := want
		if room < amount {
			amount = room
		}
		overOk, err := c.backroomCompCheck(by, amount)
		if err != nil {
			return err
		}
		disc := disc0 + amount
		var tax int64
		if !truthy(o["tax_exempt"]) {
			rate, ok := huddleJSNumber(c.S()["tax_rate"])
			if !ok {
				rate = math.NaN()
			}
			tax = roundJS((float64(sub-disc) * rate) / 100)
		}
		total := sub - disc + tax + i64(o["fee_cents"])
		if _, err := c.Run(`UPDATE orders SET subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ? WHERE id = ?`, sub, disc, tax, total, o["id"]); err != nil {
			return err
		}
		var approved any
		if by != nil {
			approved = by.ID
		}
		if _, err := c.Run(`INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, approved_by, at) VALUES (?,?,?,?,?,?,?,?)`,
			"comp", o["id"], amount, b["reason"], b["note"], c.U.ID, approved, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("order.comp", fmt.Sprintf("#%v %s %s%s", o["number"], dollars(amount), str(b["reason"]), approvedNote(by, " (approved by %s)"))); err != nil {
			return err
		}
		if overOk != nil {
			if err := c.Audit("comp.over_ok", fmt.Sprintf("#%v %s over the monthly allowance, approved by %s", o["number"], dollars(amount), overOk.Name)); err != nil {
				return err
			}
		}
		c.Notify("orders")
		return c.JSON(M{"ok": true, "compCents": amount, "totalCents": total})
	})
	rt.staff("GET /voids-comps", "manager", func(c *C) error { return c.booksVoidsComps() })
}
