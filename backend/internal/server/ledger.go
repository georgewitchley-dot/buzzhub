package server

import (
	"encoding/base64"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of ledger.js (round 35): theoretical vs actual food cost, a menu price simulator, a weekly purchase budget,
// paid-out categories and receipts, paid time off accrual, and product recalls.
// (The tables are created by migrations/0015_round35.sql.)

func init() { modules = append(modules, (*App).registerLedger) }

var (
	ledgerCats    = []string{"food", "drinks", "supplies"}
	ledgerPOCats  = []string{"food", "drinks", "supplies", "repairs", "delivery", "tips", "other"}
	ledgerActions = []string{"pulled", "discarded", "returned", "none_found"}
)

func ledgerR1(x float64) float64 { return float64(roundJS(x*10)) / 10 }
func ledgerR2(x float64) float64 { return float64(roundJS(x*100)) / 100 }

// ledgerSQLAt is new Date(ms).toISOString() as 'YYYY-MM-DD HH:MM:SS'.
func ledgerSQLAt(ms int64) string { return opsFmtSQL(time.UnixMilli(ms)) }

// ledgerNumOr is Math.floor(Number(req.query[name])) || def.
func ledgerNumOr(c *C, name string, def float64) float64 {
	n := math.Floor(safetyQNum(c, name))
	if math.IsNaN(n) || n == 0 {
		return def
	}
	return n
}

// ledgerMondayOf is mondayOf(d): the Monday on or before d.
func ledgerMondayOf(d string) string {
	t, _ := time.Parse("2006-01-02", d)
	return addDays(d, -((int(t.Weekday()) + 6) % 7))
}

// ledgerRange is rangeQ(req.query, days): to no later than today, from defaults to `days` before, at most 92 days back.
func (c *C) ledgerRange(days int) (from, to, start, end string) {
	today := opsToday(c)
	to = today
	if d, ok := sectionQDay(c, "to"); ok && d <= today {
		to = d
	}
	from = addDays(to, -(days - 1))
	if d, ok := sectionQDay(c, "from"); ok && d <= to {
		from = d
	}
	if lim := addDays(to, -91); from < lim {
		from = lim
	}
	tz := opsTZ(c)
	start, _ = opsDayBounds(from, tz)
	_, end = opsDayBounds(to, tz)
	return
}

func (c *C) ledgerSalesIn(start, end string) (int64, error) {
	v, err := c.Val(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at COLLATE "C" >= ? AND paid_at COLLATE "C" < ?`, start, end)
	return i64(v), err
}

/* ---------- price simulator ---------- */

func (c *C) ledgerRecipeCost() (map[int64]float64, error) {
	rows, err := c.All(`SELECT r.item_id, r.qty, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id ORDER BY r.item_id, r.ingredient_id`)
	if err != nil {
		return nil, err
	}
	out := map[int64]float64{}
	for _, r := range rows {
		out[i64(r["item_id"])] += f64(r["qty"]) * f64(r["cost_cents"])
	}
	return out, nil
}

func (c *C) ledgerSoldBetween(itemID any, a, b string) (float64, error) {
	v, err := c.Val(`SELECT COALESCE(SUM(i.qty),0) q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id = ? AND o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at COLLATE "C" >= ? AND o.paid_at COLLATE "C" < ?`, itemID, a, b)
	return f64(v), err
}

// ledgerElasticity: how much sales moved after past price changes (% change in sales per day over % change in price,
// 28 days either side). measured is nil when there is nothing to go on.
func (c *C) ledgerElasticity() (any, int, error) {
	now := nowMs()
	rows, err := c.All(`SELECT * FROM price_changes WHERE at COLLATE "C" >= ? ORDER BY id`, ledgerSQLAt(now-365*86400000))
	if err != nil {
		return nil, 0, err
	}
	es := []float64{}
	for _, ch := range rows {
		at := str(ch["at"])
		t := opsMs(at)
		afterDays := math.Min(28, math.Floor(float64(now-t)/86400000))
		oldC, newC := f64(ch["old_cents"]), f64(ch["new_cents"])
		if afterDays < 14 || oldC == 0 || oldC == newC {
			continue
		}
		b, err := c.ledgerSoldBetween(ch["item_id"], ledgerSQLAt(t-28*86400000), at)
		if err != nil {
			return nil, 0, err
		}
		a, err := c.ledgerSoldBetween(ch["item_id"], at, ledgerSQLAt(t+int64(afterDays)*86400000))
		if err != nil {
			return nil, 0, err
		}
		before, after := b/28, a/afterDays
		if before == 0 {
			continue
		}
		e := ((after - before) / before) / ((newC - oldC) / oldC)
		es = append(es, math.Max(-3, math.Min(0.5, e)))
	}
	if len(es) == 0 {
		return nil, 0, nil
	}
	sum := 0.0
	for _, e := range es {
		sum += e
	}
	return ledgerR2(sum / float64(len(es))), len(es), nil
}

type ledgerSimItem struct {
	id, priceCents    int64
	name, category    any
	cost              any // int64 or nil
	foodPct           any
	qty, revenueCents int64
}

func (x ledgerSimItem) out() M {
	return M{"id": x.id, "name": x.name, "category": x.category, "priceCents": x.priceCents, "costCents": x.cost, "foodPct": x.foodPct, "qty": x.qty, "revenueCents": x.revenueCents}
}

func (c *C) ledgerSimItems(days int) ([]ledgerSimItem, error) {
	start, _ := opsDayBounds(addDays(opsToday(c), -(days-1)), opsTZ(c))
	cost, err := c.ledgerRecipeCost()
	if err != nil {
		return nil, err
	}
	srows, err := c.All(`SELECT i.item_id, SUM(i.qty) q, SUM(i.qty * i.price_cents) rev FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id IS NOT NULL AND o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at COLLATE "C" >= ? GROUP BY i.item_id`, start)
	if err != nil {
		return nil, err
	}
	sold := map[int64]store.Row{}
	for _, r := range srows {
		sold[i64(r["item_id"])] = r
	}
	rows, err := c.All(`SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY category COLLATE "C", sort, id`)
	if err != nil {
		return nil, err
	}
	out := []ledgerSimItem{}
	for _, m := range rows {
		x := ledgerSimItem{id: i64(m["id"]), name: m["name"], category: m["category"], priceCents: i64(m["price_cents"])}
		if v, ok := cost[x.id]; ok {
			cc := roundJS(v)
			x.cost = cc
			if x.priceCents != 0 {
				x.foodPct = ledgerR1(float64(cc) / float64(x.priceCents) * 100)
			}
		}
		if s := sold[x.id]; s != nil {
			x.qty, x.revenueCents = i64(s["q"]), i64(s["rev"])
		}
		out = append(out, x)
	}
	return out, nil
}

/* ---------- purchase budget ---------- */

func (c *C) ledgerBudgets() map[string]float64 {
	s := c.S()
	num := func(k string) float64 {
		n, ok := huddleJSNumber(s[k])
		if !ok || math.IsNaN(n) {
			return 0
		}
		return n
	}
	return map[string]float64{"food": num("budget_food_pct"), "drinks": num("budget_drinks_pct"), "supplies": num("budget_supplies_pct")}
}

type ledgerWeek struct {
	week, to string
	sales    int64
	spend    map[string]int64
	pct      map[string]any
	over     map[string]bool
	left     map[string]any
}

func (w ledgerWeek) out() M {
	spend, pct, over, left := M{}, M{}, M{}, M{}
	for _, k := range ledgerCats {
		spend[k], pct[k], over[k], left[k] = w.spend[k], w.pct[k], w.over[k], w.left[k]
	}
	return M{"week": w.week, "to": w.to, "salesCents": w.sales, "spend": spend, "pct": pct, "over": over, "leftCents": left}
}

func (c *C) ledgerWeekView(week, limit string) (ledgerWeek, error) {
	to := addDays(week, 6)
	tz := opsTZ(c)
	start, _ := opsDayBounds(week, tz)
	last := to
	if limit != "" && limit < to {
		last = limit
	}
	_, end := opsDayBounds(last, tz)
	sales, err := c.ledgerSalesIn(start, end)
	if err != nil {
		return ledgerWeek{}, err
	}
	w := ledgerWeek{week: week, to: to, sales: sales, spend: map[string]int64{}, pct: map[string]any{}, over: map[string]bool{}, left: map[string]any{}}
	bud := c.ledgerBudgets()
	for _, k := range ledgerCats {
		v, err := c.Val(`SELECT COALESCE(SUM(amount_cents),0) c FROM supplier_bills WHERE status <> 'void' AND category = ? AND bill_date COLLATE "C" >= ? AND bill_date COLLATE "C" <= ?`, k, week, to)
		if err != nil {
			return ledgerWeek{}, err
		}
		sp := i64(v)
		w.spend[k] = sp
		w.pct[k] = nil
		if sales != 0 {
			w.pct[k] = ledgerR1(float64(sp) / float64(sales) * 100)
		}
		capC := roundJS(float64(sales) * bud[k] / 100)
		w.over[k] = bud[k] > 0 && sp > capC
		w.left[k] = nil
		if bud[k] > 0 {
			w.left[k] = capC - sp
		}
	}
	return w, nil
}

func (c *C) ledgerBudgetSweep() error {
	bud := c.ledgerBudgets()
	any0 := false
	for _, k := range ledgerCats {
		if bud[k] > 0 {
			any0 = true
		}
	}
	if !any0 {
		return nil
	}
	today := opsToday(c)
	w, err := c.ledgerWeekView(ledgerMondayOf(today), today)
	if err != nil {
		return err
	}
	for _, k := range ledgerCats {
		if !w.over[k] {
			continue
		}
		key := fmt.Sprintf("budget:%s:%s", w.week, k)
		r, err := c.Run(`INSERT INTO budget_alerts (key, at) VALUES (?,?) ON CONFLICT DO NOTHING`, key, store.Now())
		if err != nil {
			return err
		}
		if r.Changes > 0 {
			pct := "null"
			if p, ok := w.pct[k].(float64); ok {
				pct = fmtJSNum(p)
			}
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": fmt.Sprintf("%s: %s spending over budget", c.safetyBiz(), k),
				"body": fmt.Sprintf("%s bills this week are %s%% of sales (budget %s%%).", k, pct, fmtJSNum(bud[k])), "tag": key, "url": "/purchase-budget"}, 0)
		}
	}
	return nil
}

/* ---------- paid-outs ---------- */

func (c *C) ledgerOutMove(id int64) (store.Row, error) {
	m, err := c.One(`SELECT * FROM cash_moves WHERE id = ? AND kind = 'out'`, id)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, notFound("Not found")
	}
	return m, nil
}

/* ---------- paid time off ---------- */

type ledgerPTOCfg struct {
	rate, cap float64
	start     string
}

func (c *C) ledgerPTOCfg() ledgerPTOCfg {
	s := c.S()
	num := func(k string) float64 {
		n, ok := huddleJSNumber(s[k])
		if !ok || math.IsNaN(n) {
			return 0
		}
		return n
	}
	p := ledgerPTOCfg{rate: num("pto_hours_per_30"), cap: num("pto_cap_hours")}
	if backbarValidDay(s["pto_start"]) {
		p.start = s["pto_start"]
	}
	return p
}

func (p ledgerPTOCfg) out(m M) M {
	m["rate"], m["cap"], m["start"] = p.rate, p.cap, p.start
	return m
}

type ledgerPTO struct {
	earned, used, adjusted, balance float64
	atCap                           bool
	entries                         []M
}

func (p ledgerPTO) out(m M, withEntries bool) M {
	m["earned"], m["used"], m["adjusted"], m["balance"], m["atCap"] = p.earned, p.used, p.adjusted, p.balance, p.atCap
	if withEntries {
		m["entries"] = p.entries
	}
	return m
}

// ledgerPTOOf is ptoOf(uid): earned as worked (closed shifts), capped at the most anyone can hold; uses and adjustments
// in the order they were entered.
func (c *C) ledgerPTOOf(uid any) (ledgerPTO, error) {
	cfg := c.ledgerPTOCfg()
	type ev struct {
		at    string
		ord   int
		kind  string
		hours float64
	}
	evs := []ev{}
	since := "0000"
	if cfg.start != "" {
		since, _ = opsDayBounds(cfg.start, opsTZ(c))
	}
	shifts, err := c.All(`SELECT clock_in, clock_out, break_minutes FROM shifts WHERE user_id = ? AND clock_out IS NOT NULL AND clock_in COLLATE "C" >= ? ORDER BY clock_out COLLATE "C", id`, uid, since)
	if err != nil {
		return ledgerPTO{}, err
	}
	for _, s := range shifts {
		hrs := math.Max(0, float64(opsMs(str(s["clock_out"]))-opsMs(str(s["clock_in"])))/3600000-float64(i64(s["break_minutes"]))/60)
		evs = append(evs, ev{at: str(s["clock_out"]), kind: "earn", hours: hrs * cfg.rate / 30})
	}
	entries, err := c.All(`SELECT e.*, u.name by_name FROM pto_entries e LEFT JOIN users u ON u.id = e.created_by WHERE e.user_id = ? ORDER BY e.at, e.id`, uid)
	if err != nil {
		return ledgerPTO{}, err
	}
	for _, e := range entries {
		evs = append(evs, ev{at: str(e["at"]), ord: 1, kind: str(e["kind"]), hours: f64(e["hours"])})
	}
	sort.SliceStable(evs, func(i, j int) bool {
		if evs[i].at != evs[j].at {
			return evs[i].at < evs[j].at
		}
		return evs[i].ord < evs[j].ord
	})
	var bal, earned, used, adjusted float64
	for _, e := range evs {
		switch e.kind {
		case "earn":
			room := math.Inf(1)
			if cfg.cap > 0 {
				room = math.Max(0, cfg.cap-bal)
			}
			add := math.Min(room, e.hours)
			bal += add
			earned += add
		case "use":
			bal -= e.hours
			used += e.hours
		default:
			bal += e.hours
			adjusted += e.hours
		}
	}
	list := []M{}
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		list = append(list, M{"id": e["id"], "kind": e["kind"], "hours": ledgerR2(f64(e["hours"])), "day": e["day"], "note": e["note"], "by": orNil(e["by_name"]), "at": e["at"]})
	}
	return ledgerPTO{earned: ledgerR2(earned), used: ledgerR2(used), adjusted: ledgerR2(adjusted), balance: ledgerR2(bal), atCap: cfg.cap > 0 && bal >= cfg.cap-0.005, entries: list}, nil
}

// ledgerPTOFor is h.ptoFor: the balance on the clock-in screen (nil when PTO is off).
func (c *C) ledgerPTOFor(uid any) (any, error) {
	cfg := c.ledgerPTOCfg()
	if cfg.rate == 0 {
		return nil, nil
	}
	p, err := c.ledgerPTOOf(uid)
	if err != nil {
		return nil, err
	}
	return M{"balance": p.balance, "rate": cfg.rate, "cap": cfg.cap, "atCap": p.atCap}, nil
}

// ledgerUserParam is Number(req.params.userId) as a positive integer (0 when it is not one).
func ledgerUserParam(c *C) int64 {
	n, ok := huddleJSNumber(c.Param("userId"))
	if !ok || n <= 0 || n != math.Trunc(n) || n > 1<<53 {
		return 0
	}
	return int64(n)
}

func ledgerPTOSchema() *valid.ObjectS {
	return valid.Ordered("kind", valid.Enum("use", "adjust"), "hours", valid.Number().Min(-400).Max(400), "day", safetyDayField("Pick the day"),
		"note", valid.String().Trim().Max(200).Default(""))
}

/* ---------- recalls ---------- */

func (c *C) ledgerRecall(id int64) (store.Row, error) {
	r, err := c.One(`SELECT * FROM recalls WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	return r, nil
}

func (c *C) ledgerRecallView(r store.Row) (M, error) {
	var ing any
	if truthy(r["ingredient_id"]) {
		g, err := c.One(`SELECT id, name, unit, stock FROM ingredients WHERE id = ?`, r["ingredient_id"])
		if err != nil {
			return nil, err
		}
		if g != nil {
			lots, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(qty),0) q FROM ingredient_lots WHERE ingredient_id = ? AND status = 'open'`, g["id"])
			if err != nil {
				return nil, err
			}
			var stock any
			if g["stock"] != nil {
				stock = ledgerR2(f64(g["stock"]))
			}
			ing = M{"id": g["id"], "name": g["name"], "unit": g["unit"], "stock": stock, "openLots": i64(lots["n"]), "lotQty": ledgerR2(f64(lots["q"]))}
		}
	}
	var sup any
	if truthy(r["supplier_id"]) {
		s, err := c.One(`SELECT name FROM suppliers WHERE id = ?`, r["supplier_id"])
		if err != nil {
			return nil, err
		}
		if s != nil {
			sup = orNil(s["name"])
		}
	}
	nm := func(id any) (any, error) {
		if !truthy(id) {
			return nil, nil
		}
		u, err := c.One(`SELECT name FROM users WHERE id = ?`, id)
		if err != nil || u == nil {
			return nil, err
		}
		return orNil(u["name"]), nil
	}
	createdBy, err := nm(r["created_by"])
	if err != nil {
		return nil, err
	}
	closedBy, err := nm(r["closed_by"])
	if err != nil {
		return nil, err
	}
	arows, err := c.All(`SELECT a.*, u.name by_name FROM recall_actions a LEFT JOIN users u ON u.id = a.user_id WHERE a.recall_id = ? ORDER BY a.id`, r["id"])
	if err != nil {
		return nil, err
	}
	actions := []M{}
	for _, a := range arows {
		var qty any
		if a["qty"] != nil {
			qty = ledgerR2(f64(a["qty"]))
		}
		actions = append(actions, M{"id": a["id"], "action": a["action"], "qty": qty, "note": a["note"], "by": orNil(a["by_name"]), "at": a["at"]})
	}
	return M{"id": r["id"], "product": r["product"], "supplierId": r["supplier_id"], "supplier": sup, "lots": r["lots"], "reason": r["reason"], "source": r["source"],
		"noticeDate": r["notice_date"], "status": r["status"], "createdBy": createdBy, "createdAt": r["created_at"], "closedBy": closedBy, "closedAt": orNil(r["closed_at"]),
		"ingredient": ing, "actions": actions}, nil
}

func ledgerRecallSchema() *valid.ObjectS {
	return valid.Ordered("product", valid.String().Trim().MinMsg(1, "What is recalled?").Max(120),
		"supplierId", valid.Int().Positive().Nullable().Optional(), "ingredientId", valid.Int().Positive().Nullable().Optional(),
		"lots", valid.String().Trim().Max(200).Default(""), "reason", valid.String().Trim().Max(300).Default(""), "source", valid.String().Trim().Max(120).Default(""),
		"noticeDate", safetyDayField("Pick the date of the notice"))
}

func (c *C) ledgerCheckRefs(b valid.M) error {
	if truthy(b["supplierId"]) {
		r, err := c.One(`SELECT 1 x FROM suppliers WHERE id = ?`, b["supplierId"])
		if err != nil {
			return err
		}
		if r == nil {
			return bad("Unknown supplier")
		}
	}
	if truthy(b["ingredientId"]) {
		r, err := c.One(`SELECT 1 x FROM ingredients WHERE id = ?`, b["ingredientId"])
		if err != nil {
			return err
		}
		if r == nil {
			return bad("Unknown ingredient")
		}
	}
	if str(b["noticeDate"]) > opsToday(c) {
		return bad("That date is in the future")
	}
	return nil
}

func (a *App) registerLedger(rt *router) {
	a.G["ptoFor"] = func(c *C, args ...any) (any, error) { return c.ledgerPTOFor(args[0]) }
	a.G["budgetSweep"] = func(c *C, args ...any) (any, error) { return nil, c.ledgerBudgetSweep() }
	a.every("budget sweep", time.Hour, func(c *C) error { return c.ledgerBudgetSweep() })

	/* ================= theoretical vs actual food cost ================= */
	rt.staff("GET /food-cost", "manager", func(c *C) error {
		from, to, start, end := c.ledgerRange(7)
		moves, err := c.All(`SELECT ingredient_id, delta, reason FROM ingredient_moves WHERE at COLLATE "C" >= ? AND at COLLATE "C" < ? ORDER BY id`, start, end)
		if err != nil {
			return err
		}
		ings, err := c.All(`SELECT id, name, unit, cost_cents FROM ingredients ORDER BY id`)
		if err != nil {
			return err
		}
		type tally struct {
			sold, wasted, gap float64
			counts            int64
		}
		by := map[int64]*tally{}
		for _, m := range moves {
			id := i64(m["ingredient_id"])
			t := by[id]
			if t == nil {
				t = &tally{}
				by[id] = t
			}
			why, d := str(m["reason"]), f64(m["delta"])
			switch {
			case why == "sale" || why == "void":
				t.sold -= d
			case strings.HasPrefix(why, "waste"):
				t.wasted -= d
			case why == "count":
				t.gap += d
				t.counts++
			}
		}
		type row struct {
			id                       int64
			name                     string
			sold, wasted             float64
			counts                   int64
			counted                  bool
			theo, waste, unexplained int64
			out                      M
		}
		rows := []row{}
		for _, g := range ings {
			id := i64(g["id"])
			t := by[id]
			if t == nil {
				continue
			}
			cost := f64(g["cost_cents"])
			x := row{id: id, name: str(g["name"]), sold: ledgerR2(t.sold), wasted: ledgerR2(t.wasted), counts: t.counts, counted: t.counts > 0,
				theo: roundJS(t.sold * cost), waste: roundJS(t.wasted * cost), unexplained: roundJS(-t.gap * cost)}
			if x.sold == 0 && x.wasted == 0 && x.counts == 0 {
				continue
			}
			var pct any
			if t.sold > 0 {
				pct = ledgerR1(-t.gap / t.sold * 100)
			}
			x.out = M{"id": id, "name": g["name"], "unit": g["unit"], "costCents": ledgerR2(cost), "sold": x.sold, "wasted": x.wasted, "countGap": ledgerR2(t.gap), "counts": x.counts,
				"counted": x.counted, "theoreticalCents": x.theo, "wasteCents": x.waste, "unexplainedCents": x.unexplained, "unexplainedPct": pct}
			rows = append(rows, x)
		}
		sort.SliceStable(rows, func(i, j int) bool {
			a, b := rows[i], rows[j]
			if a.unexplained != b.unexplained {
				return b.unexplained < a.unexplained
			}
			if d := sectionCmp(a.name, b.name); d != 0 {
				return d < 0
			}
			return a.id < b.id
		})
		var theo, waste, unexplained int64
		notCounted := 0
		list := []M{}
		for _, x := range rows {
			theo += x.theo
			waste += x.waste
			unexplained += x.unexplained
			if x.sold > 0 && !x.counted {
				notCounted++
			}
			list = append(list, x.out)
		}
		sales, err := c.ledgerSalesIn(start, end)
		if err != nil {
			return err
		}
		actual := theo + waste + unexplained
		var theoPct, actualPct any
		if sales != 0 {
			theoPct = ledgerR1(float64(theo) / float64(sales) * 100)
			actualPct = ledgerR1(float64(actual) / float64(sales) * 100)
		}
		return c.JSON(M{"from": from, "to": to, "salesCents": sales, "theoreticalCents": theo, "wasteCents": waste, "unexplainedCents": unexplained, "actualCents": actual,
			"theoreticalPct": theoPct, "actualPct": actualPct, "notCounted": notCounted, "list": list})
	})

	/* ================= menu price simulator ================= */
	rt.staff("GET /price-sim", "manager", func(c *C) error {
		days := int(math.Min(90, math.Max(7, ledgerNumOr(c, "days", 28))))
		measured, n, err := c.ledgerElasticity()
		if err != nil {
			return err
		}
		used := measured
		if used == nil {
			used = -0.5
		}
		items, err := c.ledgerSimItems(days)
		if err != nil {
			return err
		}
		out := []M{}
		for _, x := range items {
			out = append(out, x.out())
		}
		return c.JSON(M{"days": days, "elasticity": M{"measured": measured, "changes": n, "used": used}, "items": out})
	})
	rt.staff("POST /price-sim", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("days", valid.Int().Min(7).Max(90).Default(28), "elasticity", valid.Number().Min(-3).Max(0).Optional(),
			"changes", valid.Array(valid.Ordered("itemId", valid.Int().Positive(), "priceCents", valid.Int().Min(0).Max(1_000_000))).MinMsg(1, "Change at least one price").Max(300)))
		if err != nil {
			return err
		}
		days := int(i64(valid.ToFloat(b["days"])))
		items, err := c.ledgerSimItems(days)
		if err != nil {
			return err
		}
		byID := map[int64]bool{}
		for _, x := range items {
			byID[x.id] = true
		}
		changes, _ := b["changes"].([]any)
		next := map[int64]int64{}
		for _, ch := range changes {
			m := ch.(valid.M)
			id := int64(valid.ToFloat(m["itemId"]))
			if !byID[id] {
				return bad("Unknown item")
			}
			next[id] = int64(valid.ToFloat(m["priceCents"]))
		}
		var e float64
		if v, ok := b["elasticity"]; ok && v != nil {
			e = valid.ToFloat(v)
		} else {
			measured, _, err := c.ledgerElasticity()
			if err != nil {
				return err
			}
			e = -0.5
			if measured != nil {
				e = measured.(float64)
			}
		}
		list := []M{}
		var tRev, tNRev, tProfit, tNProfit int64
		for _, i := range items {
			np, ok := next[i.id]
			if !ok {
				continue
			}
			pct := 0.0
			if i.priceCents != 0 {
				pct = float64(np-i.priceCents) / float64(i.priceCents)
			}
			qty := float64(i.qty)
			nq := math.Max(0, qty*(1+e*pct))
			unit := 0.0
			if i.cost != nil {
				unit = float64(i.cost.(int64))
			}
			rev := i.qty * i.priceCents
			nrev := roundJS(nq * float64(np))
			var newFood any
			if i.cost != nil && np != 0 {
				newFood = ledgerR1(unit / float64(np) * 100)
			}
			profit := roundJS(float64(rev) - qty*unit)
			nprofit := roundJS(float64(nrev) - nq*unit)
			tRev += rev
			tNRev += nrev
			tProfit += profit
			tNProfit += nprofit
			list = append(list, M{"id": i.id, "name": i.name, "oldCents": i.priceCents, "newCents": np, "qty": i.qty, "newQty": ledgerR1(nq), "revenueCents": rev, "newRevenueCents": nrev,
				"costCents": i.cost, "foodPct": i.foodPct, "newFoodPct": newFood, "profitCents": profit, "newProfitCents": nprofit, "noRecipe": i.cost == nil})
		}
		return c.JSON(M{"days": days, "elasticity": e, "list": list, "totals": M{"revenueCents": tRev, "newRevenueCents": tNRev, "profitCents": tProfit, "newProfitCents": tNProfit}})
	})

	/* ================= weekly purchase budget ================= */
	rt.staff("GET /purchase-budget", "owner", func(c *C) error {
		weeks := int(math.Min(26, math.Max(1, ledgerNumOr(c, "weeks", 8))))
		today := opsToday(c)
		cur := ledgerMondayOf(today)
		list := []M{}
		for i := 0; i < weeks; i++ {
			w, err := c.ledgerWeekView(addDays(cur, -7*i), today)
			if err != nil {
				return err
			}
			list = append(list, w.out())
		}
		bud := c.ledgerBudgets()
		return c.JSON(M{"budgets": M{"food": bud["food"], "drinks": bud["drinks"], "supplies": bud["supplies"]}, "today": today, "list": list})
	})

	/* ================= paid-outs: category, vendor and receipt ================= */
	rt.staff("GET /paid-outs", "manager", func(c *C) error {
		from, to, start, end := c.ledgerRange(30)
		rows, err := c.All(`SELECT m.id, m.amount_cents, m.reason, m.at, u.name by_name, p.category, p.vendor, (SELECT 1 FROM assets a WHERE a.key = 'paidout:' || m.id) has_receipt FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN paidout_info p ON p.move_id = m.id WHERE m.kind = 'out' AND m.at COLLATE "C" >= ? AND m.at COLLATE "C" < ? ORDER BY m.at COLLATE "C" DESC, m.id DESC`, start, end)
		if err != nil {
			return err
		}
		tz := opsTZ(c)
		type po struct {
			cents        int64
			category, by string
			receipt      bool
			out          M
		}
		list := []po{}
		var total int64
		noReceipt, noCategory := 0, 0
		for _, m := range rows {
			x := po{cents: i64(m["amount_cents"]), category: str(m["category"]), by: str(m["by_name"]), receipt: truthy(m["has_receipt"])}
			x.out = M{"id": m["id"], "at": m["at"], "day": sideworkLocalDateOf(m["at"], tz), "amountCents": x.cents, "reason": str(m["reason"]), "by": orNil(m["by_name"]),
				"category": orNil(m["category"]), "vendor": str(m["vendor"]), "receipt": x.receipt}
			total += x.cents
			if !x.receipt {
				noReceipt++
			}
			if x.category == "" {
				noCategory++
			}
			list = append(list, x)
		}
		group := func(key func(po) string) []M {
			type g struct {
				key   string
				count int
				cents int64
			}
			gs := []*g{}
			idx := map[string]*g{}
			for _, x := range list {
				k := key(x)
				if k == "" {
					k = "none"
				}
				t := idx[k]
				if t == nil {
					t = &g{key: k}
					idx[k] = t
					gs = append(gs, t)
				}
				t.count++
				t.cents += x.cents
			}
			sort.SliceStable(gs, func(i, j int) bool {
				if gs[i].cents != gs[j].cents {
					return gs[j].cents < gs[i].cents
				}
				return sectionCmp(gs[i].key, gs[j].key) < 0
			})
			out := []M{}
			for _, t := range gs {
				out = append(out, M{"key": t.key, "count": t.count, "cents": t.cents})
			}
			return out
		}
		outList := []M{}
		for i, x := range list {
			if i >= 300 {
				break
			}
			outList = append(outList, x.out)
		}
		return c.JSON(M{"from": from, "to": to, "count": len(list), "totalCents": total, "noReceipt": noReceipt, "noCategory": noCategory,
			"byCategory": group(func(x po) string { return x.category }), "byPerson": group(func(x po) string { return x.by }), "list": outList})
	})
	rt.staff("PUT /paid-outs/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.ledgerOutMove(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("category", valid.Enum(ledgerPOCats...), "vendor", valid.String().Trim().Max(60).Default("")))
		if err != nil {
			return err
		}
		if err := c.assertOpenAt(m["at"]); err != nil { // round 62: closed months
			return err
		}
		if _, err := c.Run(`INSERT INTO paidout_info (move_id, category, vendor) VALUES (?,?,?) ON CONFLICT(move_id) DO UPDATE SET category = excluded.category, vendor = excluded.vendor`, m["id"], b["category"], b["vendor"]); err != nil {
			return err
		}
		c.Notify("cash")
		return c.OK()
	})
	// whoever took the money out can add the receipt; managers can for anyone
	rt.staff("PUT /paid-outs/{id}/receipt", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.ledgerOutMove(id)
		if err != nil {
			return err
		}
		if c.U.Role == "staff" && i64(m["user_id"]) != c.U.ID {
			return forbidden("Not allowed")
		}
		b, err := c.Body(valid.Ordered("dataUrl", valid.String().Max(1_400_000)))
		if err != nil {
			return err
		}
		x := ownerFileRE.FindStringSubmatch(str(b["dataUrl"]))
		if x == nil {
			return bad("Upload a photo or a PDF")
		}
		buf, err := base64.StdEncoding.DecodeString(x[3])
		if err != nil {
			buf, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(x[3], "="))
		}
		sig := map[string][]byte{"png": {0x89, 0x50, 0x4e, 0x47}, "jpeg": {0xff, 0xd8, 0xff}, "webp": {0x52, 0x49, 0x46, 0x46}, "": {0x25, 0x50, 0x44, 0x46}}[x[2]]
		okSig := len(buf) >= len(sig)
		for i := 0; okSig && i < len(sig); i++ {
			okSig = buf[i] == sig[i]
		}
		if len(buf) > 1_000_000 || !okSig {
			return bad("That file is not valid (max 1 MB)")
		}
		if _, err := c.Run(`INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`, fmt.Sprintf("paidout:%d", i64(m["id"])), x[1], buf); err != nil {
			return err
		}
		if err := c.Audit("cash.receipt", strings.TrimSpace(fmt.Sprintf("%.2f %s", float64(i64(m["amount_cents"]))/100, str(m["reason"])))); err != nil {
			return err
		}
		c.Notify("cash")
		return c.OK()
	})
	rt.staff("GET /paid-outs/{id}/receipt", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT mime, data FROM assets WHERE key = ?`, fmt.Sprintf("paidout:%d", id))
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		c.W.Header().Set("Content-Type", str(r["mime"]))
		c.W.Header().Set("Cache-Control", "private, max-age=3600")
		data, _ := r["data"].([]byte)
		_, _ = c.W.Write(data)
		return nil
	})
	rt.staff("DELETE /paid-outs/{id}/receipt", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.ledgerOutMove(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM assets WHERE key = ?`, fmt.Sprintf("paidout:%d", i64(m["id"]))); err != nil {
			return err
		}
		c.Notify("cash")
		return c.OK()
	})

	/* ================= paid time off ================= */
	rt.staff("GET /pto", "manager", func(c *C) error {
		cfg := c.ledgerPTOCfg()
		users, err := c.All(`SELECT id, name, role FROM users WHERE active = 1 ORDER BY name COLLATE "C", id`)
		if err != nil {
			return err
		}
		list := []M{}
		for _, u := range users {
			p, err := c.ledgerPTOOf(u["id"])
			if err != nil {
				return err
			}
			list = append(list, p.out(M{"userId": u["id"], "name": u["name"], "role": u["role"]}, false))
		}
		return c.JSON(cfg.out(M{"on": cfg.rate > 0, "list": list}))
	})
	rt.staff("GET /pto/{userId}", "staff", func(c *C) error {
		uid := ledgerUserParam(c)
		if uid == 0 {
			return notFound("Not found")
		}
		if c.U.Role == "staff" && uid != c.U.ID {
			return forbidden("Not allowed")
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ?`, uid)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		p, err := c.ledgerPTOOf(u["id"])
		if err != nil {
			return err
		}
		return c.JSON(p.out(c.ledgerPTOCfg().out(M{"userId": u["id"], "name": u["name"]}), true))
	})
	rt.staff("POST /pto/{userId}", "manager", func(c *C) error {
		uid := ledgerUserParam(c)
		var u store.Row
		if uid != 0 {
			var err error
			if u, err = c.One(`SELECT id, name FROM users WHERE id = ?`, uid); err != nil {
				return err
			}
		}
		if u == nil {
			return notFound("Not found")
		}
		b, err := zodBody(c, ledgerPTOSchema(), func() bool {
			return zodIsEnum(c, "kind", false, "use", "adjust") && zodIsNum(c, "hours", false, false) && zodIsStr(c, "day", false) && zodIsStr(c, "note", true)
		}, func(b valid.M) []string {
			var kind string
			var hours float64
			if b != nil {
				kind, hours = str(b["kind"]), valid.ToFloat(b["hours"])
			} else {
				kind = zodRawStr(c, "kind", "")
				v, _ := zodRaw(c, "hours")
				hours, _ = v.(float64)
			}
			if (kind == "use" && hours > 0) || (kind != "use" && hours != 0) {
				return nil
			}
			return []string{"hours: Enter the hours"}
		})
		if err != nil {
			return err
		}
		if err := c.assertOpen(str(b["day"])); err != nil { // round 62: closed months
			return err
		}
		kind, hours := str(b["kind"]), valid.ToFloat(b["hours"])
		if kind == "use" {
			p, err := c.ledgerPTOOf(u["id"])
			if err != nil {
				return err
			}
			if hours > p.balance+0.005 {
				return conflict(fmt.Sprintf("Only %s hours available", fmtJSNum(p.balance)))
			}
		}
		r, err := c.Run(`INSERT INTO pto_entries (user_id, kind, hours, day, note, created_by, at) VALUES (?,?,?,?,?,?,?)`, u["id"], kind, hours, b["day"], b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("pto."+kind, fmt.Sprintf("%s: %s h", str(u["name"]), fmtJSNum(hours))); err != nil {
			return err
		}
		p, err := c.ledgerPTOOf(u["id"])
		if err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID, "balance": p.balance})
	})
	rt.staff("DELETE /pto/entries/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.One(`SELECT * FROM pto_entries WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if e == nil {
			return notFound("Not found")
		}
		if err := c.assertOpen(str(e["day"])); err != nil { // round 62: closed months
			return err
		}
		if _, err := c.Run(`DELETE FROM pto_entries WHERE id = ?`, e["id"]); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= product recalls ================= */
	rt.staff("GET /recalls", "manager", func(c *C) error {
		since := addDays(opsToday(c), -365)
		rows, err := c.All(`SELECT * FROM recalls WHERE status = 'open' OR notice_date >= ? ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, notice_date DESC, id DESC`, since)
		if err != nil {
			return err
		}
		open, closed := []M{}, []M{}
		for _, r := range rows {
			v, err := c.ledgerRecallView(r)
			if err != nil {
				return err
			}
			if str(r["status"]) == "open" {
				open = append(open, v)
			} else {
				closed = append(closed, v)
			}
		}
		return c.JSON(M{"open": open, "closed": closed})
	})
	rt.staff("POST /recalls", "manager", func(c *C) error {
		b, err := c.Body(ledgerRecallSchema())
		if err != nil {
			return err
		}
		if err := c.ledgerCheckRefs(b); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO recalls (product, supplier_id, ingredient_id, lots, reason, source, notice_date, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
			b["product"], b["supplierId"], b["ingredientId"], b["lots"], b["reason"], b["source"], b["noticeDate"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		product, lots := str(b["product"]), str(b["lots"])
		if err := c.Audit("recall.add", product); err != nil {
			return err
		}
		body := "Don't use it. Set it aside and tell a manager."
		if lots != "" {
			body = "Lots " + lots + ". " + body
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": fmt.Sprintf("%s: recall on %s", c.safetyBiz(), product), "body": body,
			"tag": fmt.Sprintf("recall-%d", r.LastID), "url": "/recalls"}, 0)
		c.Notify("recalls")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /recalls/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.ledgerRecall(id)
		if err != nil {
			return err
		}
		b, err := c.Body(ledgerRecallSchema())
		if err != nil {
			return err
		}
		if err := c.ledgerCheckRefs(b); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE recalls SET product = ?, supplier_id = ?, ingredient_id = ?, lots = ?, reason = ?, source = ?, notice_date = ? WHERE id = ?`,
			b["product"], b["supplierId"], b["ingredientId"], b["lots"], b["reason"], b["source"], b["noticeDate"], r["id"]); err != nil {
			return err
		}
		c.Notify("recalls")
		return c.OK()
	})
	rt.staff("POST /recalls/{id}/actions", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.ledgerRecall(id)
		if err != nil {
			return err
		}
		if str(r["status"]) != "open" {
			return conflict("This recall is closed")
		}
		b, err := c.Body(valid.Ordered("action", valid.Enum(ledgerActions...), "qty", valid.Number().Min(0).Max(100000).Nullable().Optional(),
			"note", valid.String().Trim().Max(300).Default(""), "takeFromStock", valid.Bool().Default(false)))
		if err != nil {
			return err
		}
		action := str(b["action"])
		var qty any
		qf := 0.0
		if v, ok := b["qty"]; ok && v != nil {
			qf = valid.ToFloat(v)
			qty = qf
		}
		if _, err := c.Run(`INSERT INTO recall_actions (recall_id, action, qty, note, user_id, at) VALUES (?,?,?,?,?,?)`, r["id"], action, qty, b["note"], c.U.ID, store.Now()); err != nil {
			return err
		}
		took := 0.0
		// throwing out or sending back recalled stock takes it off the shelf count, logged as waste
		if b["takeFromStock"] == true && qf != 0 && (action == "discarded" || action == "returned") && truthy(r["ingredient_id"]) {
			g, err := c.One(`SELECT id, stock FROM ingredients WHERE id = ?`, r["ingredient_id"])
			if err != nil {
				return err
			}
			if g != nil && g["stock"] != nil {
				took = qf
				if _, err := c.Run(`UPDATE ingredients SET stock = stock - ? WHERE id = ?`, qf, g["id"]); err != nil {
					return err
				}
				if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, 'waste: recall', ?)`, g["id"], -qf, c.U.ID); err != nil {
					return err
				}
			}
		}
		detail := str(r["product"])
		if qty != nil {
			detail += " " + fmtJSNum(qf)
		}
		if err := c.Audit("recall."+action, detail); err != nil {
			return err
		}
		c.Notify("recalls")
		if took != 0 {
			c.Notify("menu")
		}
		return c.JSON(M{"ok": true, "tookFromStock": ledgerR2(took)})
	})
	rt.staff("POST /recalls/{id}/close", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.ledgerRecall(id)
		if err != nil {
			return err
		}
		if str(r["status"]) != "open" {
			return conflict("Already closed")
		}
		a, err := c.One(`SELECT 1 x FROM recall_actions WHERE recall_id = ?`, r["id"])
		if err != nil {
			return err
		}
		if a == nil {
			return conflict("Log what you did with it first")
		}
		if _, err := c.Run(`UPDATE recalls SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?`, c.U.ID, store.Now(), r["id"]); err != nil {
			return err
		}
		if err := c.Audit("recall.close", str(r["product"])); err != nil {
			return err
		}
		c.Notify("recalls")
		return c.OK()
	})
	rt.staff("DELETE /recalls/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.ledgerRecall(id)
		if err != nil {
			return err
		}
		a, err := c.One(`SELECT 1 x FROM recall_actions WHERE recall_id = ?`, r["id"])
		if err != nil {
			return err
		}
		if a != nil {
			return conflict("It has actions logged. Close it instead.")
		}
		if _, err := c.Run(`DELETE FROM recalls WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		c.Notify("recalls")
		return c.OK()
	})
}
