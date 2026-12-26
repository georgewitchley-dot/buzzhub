package server

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of back.js: recipes and food cost, suppliers and purchase orders, payroll export with
// overtime and break alerts. Ingredient stock follows sales through the order hooks.

func init() { modules = append(modules, (*App).registerBack) }

/* ---------- small helpers shared by back.go, club.go, crm.go and reach.go ---------- */

// backNum is JS `Number(v) || def`.
// payWeekStartDow is db.js payWeekStartDow(s): the day the pay week starts, 0 = Sunday … 6 = Saturday, Monday (1)
// when payroll_week_start is missing or not a whole number from 0 to 6. Every pay-week reader goes through it so
// payroll, overtime by week, scheduled vs worked, labor by location, the weekly owner report, the time card and the
// rest agree. Before round 52 payroll read 0 as Monday; a business on Sunday weeks now gets payroll overtime split
// Sunday–Saturday, including any past pay period exported again.
func payWeekStartDow(s map[string]string) int {
	raw, ok := s["payroll_week_start"]
	if !ok || strings.TrimSpace(raw) == "" {
		return 1
	}
	f, ok := huddleJSNumber(raw)
	if !ok || f != math.Trunc(f) || f < 0 || f > 6 {
		return 1
	}
	return int(f)
}

func backNum(v string, def float64) float64 {
	t := strings.TrimSpace(v)
	if t == "" {
		return def
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil || f == 0 || math.IsNaN(f) {
		return def
	}
	return f
}

// backRound is round(n, d) = Math.round(n * 10^d) / 10^d.
// backMedian is the middle value (the mean of the two middle values for an even count).
func backMedian(xs []float64) float64 {
	a := append([]float64(nil), xs...)
	sort.Float64s(a)
	n := len(a)
	if n%2 == 1 {
		return a[(n-1)/2]
	}
	return (a[n/2-1] + a[n/2]) / 2
}

func backRound(n float64, d int) float64 {
	p := math.Pow(10, float64(d))
	return float64(roundJS(n*p)) / p
}

// backDayBounds is ops.js dayBounds: UTC 'YYYY-MM-DD HH:MM:SS' bounds of a local business day.
func backDayBounds(date, tz string) (string, string) {
	d, err := time.Parse("2006-01-02", date)
	if err != nil {
		d = time.Now().UTC().Truncate(24 * time.Hour)
	}
	mid := d.Add(12 * time.Hour)
	_, off := mid.In(loadTZ(tz)).Zone()
	start := d.Add(-time.Duration(off) * time.Second)
	end := start.Add(24 * time.Hour)
	const f = "2006-01-02 15:04:05"
	return start.Format(f), end.Format(f)
}

// backJSStr is String(v) for database / computed values.
func backJSStr(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case float64:
		return fmtJSNum(x)
	case int64:
		return itoa(x)
	case int:
		return strconv.Itoa(x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	}
	return str(v)
}

var backCSVLead = regexp.MustCompile(`^[=+\-@]`)
var backCSVQuote = regexp.MustCompile(`[",\n]`)

func backCSVCell(v any) string {
	s := backJSStr(v)
	if backCSVLead.MatchString(s) {
		return "'" + s
	}
	if backCSVQuote.MatchString(s) {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
	return s
}

func (c *C) backSendCSV(name, body string) error {
	c.W.Header().Set("Content-Type", "text/csv; charset=utf-8")
	c.W.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	c.W.WriteHeader(200)
	_, _ = c.W.Write([]byte(body))
	return nil
}

func backNowTs() string { return time.Now().UTC().Format("2006-01-02 15:04:05") }

func backMs(ts string) float64 {
	return float64(parseTS(strings.Replace(ts, "T", " ", 1)).UnixMilli())
}

func backHoursOf(s store.Row) float64 {
	out := str(s["clock_out"])
	if out == "" {
		out = backNowTs()
	}
	h := (backMs(out)-backMs(str(s["clock_in"])))/3600000 - f64(s["break_minutes"])/60
	return math.Max(0, h)
}

func backLocalDate(ts, tz string) string {
	return parseTS(ts).In(loadTZ(tz)).Format("2006-01-02")
}

func backWeekStartOf(date string, startDow int) string {
	return addDays(date, -((dow(date) - startDow + 7) % 7))
}

/* ---------- ingredient stock follows sales ---------- */

func (c *C) backLowCheck(ingID any) error {
	g, err := c.One(`SELECT * FROM ingredients WHERE id = ?`, ingID)
	if err != nil || g == nil || g["stock"] == nil {
		return err
	}
	// low means what is available (stock less what catering holds set aside, caterhold.go) is at or under the low mark
	held, err := c.caterholdQty(i64(g["id"]))
	if err != nil {
		return err
	}
	avail := f64(g["stock"]) - held
	if avail <= f64(g["low"]) && !truthy(g["low_alerted"]) {
		if _, err := c.Run(`UPDATE ingredients SET low_alerted = 1 WHERE id = ?`, g["id"]); err != nil {
			return err
		}
		body := fmt.Sprintf("%s is down to %s %s. Add it to a supplier order.", str(g["name"]), fmtJSNum(backRound(f64(g["stock"]), 2)), str(g["unit"]))
		if held > 0 {
			body = fmt.Sprintf("%s is down to %s %s after what is set aside for catering. Add it to a supplier order.", str(g["name"]), fmtJSNum(backRound(avail, 2)), str(g["unit"]))
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": running low",
			"body": body, "tag": "ing-" + backJSStr(g["id"]), "url": "/purchasing"}, 0)
	} else if avail > f64(g["low"]) && truthy(g["low_alerted"]) {
		if _, err := c.Run(`UPDATE ingredients SET low_alerted = 0 WHERE id = ?`, g["id"]); err != nil {
			return err
		}
	}
	return nil
}

// backAdjustStock is adjustStock: sets an ingredient's stock to next, with its move, low check and audit. Used by stock
// counts and by catering holds marked used (caterhold.go). Gives the new stock, rounded.
func (c *C) backAdjustStock(g store.Row, next float64, reason, action, note string) (float64, error) {
	cur := f64(g["stock"])
	if _, err := c.Run(`UPDATE ingredients SET stock = ? WHERE id = ?`, next, g["id"]); err != nil {
		return 0, err
	}
	if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, ?, ?)`, g["id"], next-cur, reason, c.U.ID); err != nil {
		return 0, err
	}
	if err := c.backLowCheck(g["id"]); err != nil {
		return 0, err
	}
	if err := c.Audit(action, fmt.Sprintf("%s: %s → %s %s%s", str(g["name"]), fmtJSNum(backRound(cur, 2)), fmtJSNum(backRound(next, 2)), str(g["unit"]), note)); err != nil {
		return 0, err
	}
	return backRound(next, 2), nil
}

/* ---------- payroll ---------- */

type backPerson struct {
	UserID                    int64
	Name, Role                string
	Rate                      int64
	Regular, Overtime         float64
	Shifts, NoBreak, Declared int64
	OpenShift                 bool
	Premium                   float64
	PremDays                  []string
}

func (c *C) backPayroll(from, to string) (M, error) {
	s := c.S()
	tz := s["timezone"]
	otAt := backNum(s["ot_weekly_hours"], 40)
	startDow := payWeekStartDow(s) // 0 = Sunday (it used to count as Monday here)
	wkFrom := backWeekStartOf(from, startDow)
	a, _ := backDayBounds(wkFrom, tz)
	_, z := backDayBounds(to, tz)
	rows, err := c.All(`SELECT s.*, u.name, u.role, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in >= ? AND s.clock_in < ? ORDER BY s.clock_in`, a, z)
	if err != nil {
		return nil, err
	}
	people := map[int64]*backPerson{}
	order := []int64{}
	weekHours := map[string]float64{}
	breakAfter := backNum(s["break_after_hours"], 6)
	prem, err := c.backroomPremiumDaysIn(from, to)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		d := backLocalDate(str(r["clock_in"]), tz)
		wk := backWeekStartOf(d, startDow)
		hrs := backHoursOf(r)
		uid := i64(r["user_id"])
		key := fmt.Sprintf("%d|%s", uid, wk)
		before := weekHours[key]
		weekHours[key] = before + hrs
		if d < from || d > to {
			continue
		}
		ot := math.Max(0, before+hrs-otAt) - math.Max(0, before-otAt)
		p := people[uid]
		if p == nil {
			p = &backPerson{UserID: uid, Name: str(r["name"]), Role: str(r["role"]), Rate: i64(r["hourly_cents"])}
			people[uid] = p
			order = append(order, uid)
		}
		p.Declared += i64(r["declared_tips_cents"])
		p.Regular += hrs - ot
		p.Overtime += ot
		p.Shifts++
		if r["clock_out"] == nil {
			p.OpenShift = true
		}
		if pd := prem[d]; pd != nil {
			seen := slices.Contains(p.PremDays, d)
			if str(pd["kind"]) == "bonus" {
				if !seen {
					p.Premium += f64(pd["bonus_cents"])
				}
			} else {
				p.Premium += hrs * float64(p.Rate) * (f64(pd["multiplier"]) - 1)
			}
			if !seen {
				p.PremDays = append(p.PremDays, d)
			}
		}
		if hrs > breakAfter && !truthy(r["break_minutes"]) {
			p.NoBreak++
		}
	}
	tips, err := c.All(`SELECT user_id, SUM(cents) c FROM tip_payouts WHERE period_to >= ? AND period_from <= ? GROUP BY user_id`, from, to)
	if err != nil {
		return nil, err
	}
	tipMap := map[int64]int64{}
	for _, t := range tips {
		tipMap[i64(t["user_id"])] = i64(t["c"])
	}
	list := []*backPerson{}
	for _, id := range order {
		list = append(list, people[id])
	}
	sort.SliceStable(list, func(i, j int) bool { return backLocaleLess(list[i].Name, list[j].Name) })
	out := []M{}
	tHours, tOT, tGross, tTips := 0.0, 0.0, int64(0), int64(0)
	for _, p := range list {
		reg, ot := backRound(p.Regular, 2), backRound(p.Overtime, 2)
		regPay := roundJS(reg * float64(p.Rate))
		otPay := roundJS(ot * float64(p.Rate) * 1.5)
		tip := tipMap[p.UserID]
		premPay := roundJS(p.Premium)
		gross := regPay + otPay + premPay + tip
		out = append(out, M{"userId": p.UserID, "name": p.Name, "role": p.Role, "rateCents": p.Rate, "regular": reg, "overtime": ot, "shifts": p.Shifts,
			"openShift": p.OpenShift, "noBreak": p.NoBreak, "declared": p.Declared, "declaredTipsCents": p.Declared, "regularPayCents": regPay,
			"overtimePayCents": otPay, "premiumPayCents": premPay, "premiumDays": len(p.PremDays), "tipsCents": tip, "grossCents": gross})
		tHours = backRound(tHours+reg+ot, 2)
		tOT = backRound(tOT+ot, 2)
		tGross += gross
		tTips += tip
	}
	return M{"from": from, "to": to, "overtimeAfter": otAt, "people": out, "totals": M{"hours": tHours, "overtime": tOT, "grossCents": tGross, "tipsCents": tTips}}, nil
}

// backLocaleLess approximates String.localeCompare for names (case-insensitive first).
func backLocaleLess(a, b string) bool {
	la, lb := strings.ToLower(a), strings.ToLower(b)
	if la != lb {
		return la < lb
	}
	return a > b
}

func (c *C) backLaborAlerts() error {
	s := c.S()
	if s["ot_alerts"] != "1" {
		return nil
	}
	breakAfter := backNum(s["break_after_hours"], 6)
	// Staff under 18 get the alert at their own break line (minor_break_after_hours, 0 = off).
	minorAfter := 0.0
	if ma, ok := huddleJSNumber(s["minor_break_after_hours"]); ok && !math.IsNaN(ma) && !math.IsInf(ma, 0) && ma > 0 {
		minorAfter = ma
	}
	tz := opsTZ(c)
	open, err := c.All(`SELECT s.*, u.name, m.birth_date FROM shifts s JOIN users u ON u.id = s.user_id LEFT JOIN minor_staff m ON m.user_id = s.user_id WHERE s.clock_out IS NULL`)
	if err != nil {
		return err
	}
	fire := func(key, title, body string) error {
		r, err := c.Run(`INSERT OR IGNORE INTO labor_alerts (key) VALUES (?)`, key)
		if err != nil {
			return err
		}
		if r.Changes > 0 {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": title, "body": body, "tag": key, "url": "/shifts"}, 0)
		}
		return nil
	}
	for _, sh := range open {
		// Overtime coming up: see otheads.go (job "overtime heads-up"), which replaced the old "overtime soon" alert here.
		minor := minorAfter > 0 && str(sh["birth_date"]) != "" && backbarAgeOn(str(sh["birth_date"]), str(sideworkLocalDateOf(sh["clock_in"], tz))) < 18
		line, tail := breakAfter, ""
		if minor {
			line, tail = minorAfter, " They are under 18."
		}
		if h := backHoursOf(sh); h >= line && !truthy(sh["break_minutes"]) {
			if err := fire("break:"+backJSStr(sh["id"]), s["business_name"]+": break needed",
				fmt.Sprintf("%s has worked %s hours without a break.%s", str(sh["name"]), fmtJSNum(backRound(h, 1)), tail)); err != nil {
				return err
			}
		}
	}
	return nil
}

var backDateRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func (a *App) registerBack(rt *router) {
	a.orders.inserted = append(a.orders.inserted, func(c *C, orderID int64, lines []M, userID any) error {
		touched := []any{}
		seen := map[int64]bool{}
		for _, l := range lines {
			recs, err := c.All(`SELECT r.ingredient_id, r.qty FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ? AND g.stock IS NOT NULL`, l["item_id"])
			if err != nil {
				return err
			}
			for _, r := range recs {
				d := -(f64(r["qty"]) * f64(l["qty"]))
				if _, err := c.Run(`UPDATE ingredients SET stock = stock + ? WHERE id = ?`, d, r["ingredient_id"]); err != nil {
					return err
				}
				if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, order_id, user_id) VALUES (?, ?, 'sale', ?, ?)`, r["ingredient_id"], d, orderID, orNil(userID)); err != nil {
					return err
				}
				if id := i64(r["ingredient_id"]); !seen[id] {
					seen[id] = true
					touched = append(touched, r["ingredient_id"])
				}
			}
		}
		for _, id := range touched {
			if err := c.backLowCheck(id); err != nil {
				return err
			}
		}
		return nil
	})
	a.orders.voided = append(a.orders.voided, func(c *C, orderID int64, userID any) error {
		ms, err := c.All(`SELECT ingredient_id, SUM(delta) d FROM ingredient_moves WHERE order_id = ? GROUP BY ingredient_id`, orderID)
		if err != nil {
			return err
		}
		for _, m := range ms {
			if f64(m["d"]) == 0 {
				continue
			}
			if _, err := c.Run(`UPDATE ingredients SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL`, f64(m["d"]), m["ingredient_id"]); err != nil {
				return err
			}
			if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, order_id, user_id) VALUES (?, ?, 'void', ?, ?)`, m["ingredient_id"], -f64(m["d"]), orderID, orNil(userID)); err != nil {
				return err
			}
			if err := c.backLowCheck(m["ingredient_id"]); err != nil {
				return err
			}
		}
		return nil
	})

	/* ================= Ingredients and recipes ================= */
	ingFields := func(partial bool) *valid.ObjectS {
		name := valid.String().Trim().Min(1).Max(60)
		unit := valid.String().Trim().Min(1).Max(12)
		cost := valid.Number().Min(0).Max(1000000)
		if partial {
			name, unit, cost = name.Optional(), unit.Optional(), cost.Optional()
		}
		// zod 4 still applies defaults inside .partial(), so low and track keep their defaults
		return valid.Ordered("name", name, "unit", unit, "costCents", cost,
			"low", valid.Number().Min(0).Max(1e6).Default(0), "par", valid.Number().Min(0).Max(1e6).Nullable().Optional(),
			"supplierId", valid.Int().Nullable().Optional(), "track", valid.Bool().Default(true),
			"supplierCode", valid.String().Trim().Max(40).Optional()) // round 61 (supdelivery.go)
	}
	ingSchema, ingPartial := ingFields(false), ingFields(true)

	ingRows := func(c *C) ([]M, error) {
		used, err := c.All(`SELECT ingredient_id, -SUM(delta) u FROM ingredient_moves WHERE reason = 'sale' AND at > datetime('now','-7 days') GROUP BY ingredient_id`)
		if err != nil {
			return nil, err
		}
		used7 := map[int64]float64{}
		for _, r := range used {
			used7[i64(r["ingredient_id"])] = f64(r["u"])
		}
		rows, err := c.All(`SELECT g.*, s.name supplier FROM ingredients g LEFT JOIN suppliers s ON s.id = g.supplier_id WHERE g.active = 1 ORDER BY g.name`)
		if err != nil {
			return nil, err
		}
		held, err := c.caterholdHeld(0)
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, g := range rows {
			u := used7[i64(g["id"])]
			per := u / 7
			m := M{}
			for k, v := range g {
				m[k] = v
			}
			m["lowMark"] = g["low"]
			var stock, daysLeft any
			if g["stock"] != nil {
				stock = backRound(f64(g["stock"]), 2)
				if per > 0 {
					daysLeft = math.Max(0, math.Floor(f64(g["stock"])/per))
				}
			}
			m["stock"], m["daysLeft"] = stock, daysLeft
			m["used7"] = backRound(u, 2)
			hq, heldFor := 0.0, []M{}
			if e := held[i64(g["id"])]; e != nil {
				hq, heldFor = e.qty, e.holds
			}
			m["low"] = g["stock"] != nil && f64(g["stock"])-hq <= f64(g["low"])
			m["held"], m["heldFor"], m["available"] = backRound(hq, 2), heldFor, nil
			if g["stock"] != nil {
				m["available"] = backRound(f64(g["stock"])-hq, 2)
			}
			out = append(out, m)
		}
		return out, nil
	}
	costing := func(c *C) ([]M, error) {
		items, err := c.All(`SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY category, name`)
		if err != nil {
			return nil, err
		}
		soldRows, err := c.All(`SELECT oi.item_id, SUM(oi.qty) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at > datetime('now','-30 days') AND o.status <> 'void' GROUP BY oi.item_id`)
		if err != nil {
			return nil, err
		}
		sold := map[int64]any{}
		for _, r := range soldRows {
			sold[i64(r["item_id"])] = r["n"]
		}
		out := []M{}
		for _, m := range items {
			rec, err := c.All(`SELECT r.ingredient_id, r.qty, g.name, g.unit, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?`, m["id"])
			if err != nil {
				return nil, err
			}
			lines := []M{}
			sum := 0.0
			for _, r := range rec {
				cc := backRound(f64(r["qty"])*f64(r["cost_cents"]), 1)
				sum += cc
				lines = append(lines, M{"ingredientId": r["ingredient_id"], "name": r["name"], "unit": r["unit"], "qty": r["qty"], "costCents": cc})
			}
			cost := roundJS(sum)
			price := i64(m["price_cents"])
			var costPct any
			if len(lines) > 0 && price != 0 {
				costPct = backRound(float64(cost)/float64(price)*100, 1)
			}
			s := sold[i64(m["id"])]
			if s == nil {
				s = int64(0)
			}
			out = append(out, M{"id": m["id"], "name": m["name"], "category": m["category"], "priceCents": price, "costCents": cost, "costPct": costPct,
				"profitCents": price - cost, "sold30": s, "lines": lines})
		}
		return out, nil
	}
	rt.staff("GET /ingredients", "manager", func(c *C) error {
		items, err := costing(c)
		if err != nil {
			return err
		}
		sales, cost := 0.0, 0.0
		for _, i := range items {
			if len(i["lines"].([]M)) == 0 {
				continue
			}
			sales += f64(i["sold30"]) * f64(i["priceCents"])
			cost += f64(i["sold30"]) * f64(i["costCents"])
		}
		ings, err := ingRows(c)
		if err != nil {
			return err
		}
		sups, err := c.All(`SELECT * FROM suppliers WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		// round 61: delivery days, lead time, next delivery (supdelivery.go)
		today := c.ownerToday()
		for _, s := range sups {
			for k, v := range supdeliveryFields(s, today) {
				s[k] = v
			}
		}
		var fc any
		if sales != 0 {
			fc = backRound(cost/sales*100, 1)
		}
		return c.JSON(M{"ingredients": ings, "items": items, "suppliers": sups, "foodCostPct": fc, "target": backNum(c.S()["food_cost_target"], 30)})
	})
	rt.staff("POST /ingredients", "manager", func(c *C) error {
		b, err := c.Body(ingSchema)
		if err != nil {
			return err
		}
		var stock any
		if truthy(b["track"]) {
			stock = int64(0)
		}
		r, err := c.Run(`INSERT INTO ingredients (name, unit, cost_cents, stock, low, par, supplier_id, supplier_code) VALUES (?,?,?,?,?,?,?,?)`, b["name"], b["unit"], b["costCents"], stock, b["low"], b["par"], orNil(b["supplierId"]), orNil(b["supplierCode"]))
		if err != nil {
			return err
		}
		if err := c.Audit("ingredient.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /ingredients/{id}", "manager", func(c *C) error {
		b, err := c.Body(ingPartial)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT * FROM ingredients WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		pick := func(k string, def any) any {
			if v, ok := b[k]; ok && v != nil {
				return v
			}
			return def
		}
		par := g["par"]
		if v, ok := b["par"]; ok {
			par = v
		}
		sup := g["supplier_id"]
		if v, ok := b["supplierId"]; ok {
			sup = v
		}
		stock := g["stock"]
		if b["track"] == false {
			stock = nil
		} else if g["stock"] == nil && truthy(b["track"]) {
			stock = int64(0)
		}
		code := g["supplier_code"]
		if v, ok := b["supplierCode"]; ok {
			code = orNil(v)
		}
		if _, err := c.Run(`UPDATE ingredients SET name=?, unit=?, cost_cents=?, low=?, par=?, supplier_id=?, stock=?, supplier_code=? WHERE id=?`,
			pick("name", g["name"]), pick("unit", g["unit"]), pick("costCents", g["cost_cents"]), pick("low", g["low"]), par, sup, stock, code, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /ingredients/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE ingredients SET active = 0 WHERE id = ?`, id); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM item_recipes WHERE ingredient_id = ?`, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	countSchema := valid.Ordered("qty", valid.Number().Min(-1e6).Max(1e6), "mode", valid.Enum("set", "add", "waste"))
	rt.staff("POST /ingredients/{id}/count", "manager", func(c *C) error {
		b, err := c.Body(countSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT * FROM ingredients WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		qty, mode := f64(b["qty"]), str(b["mode"])
		cur := f64(g["stock"])
		next := qty
		reason := "count"
		switch mode {
		case "add":
			next, reason = cur+qty, "added"
		case "waste":
			next, reason = cur-math.Abs(qty), "waste"
		}
		stock, err := c.backAdjustStock(g, next, reason, "ingredient."+mode, "")
		if err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"ok": true, "stock": stock})
	})
	recipeSchema := valid.Ordered("lines", valid.Array(valid.Ordered("ingredientId", valid.Int(), "qty", valid.Number().Positive().Max(10000))).Max(40))
	rt.staff("PUT /recipes/{itemId}", "manager", func(c *C) error {
		f, perr := strconv.ParseFloat(strings.TrimSpace(c.Param("itemId")), 64)
		if strings.TrimSpace(c.Param("itemId")) == "" {
			f, perr = 0, nil
		}
		if perr != nil || f != math.Trunc(f) || math.IsInf(f, 0) {
			return bad("Bad item")
		}
		itemID := int64(f)
		b, err := c.Body(recipeSchema)
		if err != nil {
			return err
		}
		before, err := c.All(`SELECT ingredient_id, qty FROM item_recipes WHERE item_id = ?`, itemID)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM item_recipes WHERE item_id = ?`, itemID); err != nil {
			return err
		}
		lines, _ := b["lines"].([]any)
		for _, x := range lines {
			l := x.(map[string]any)
			if _, err := c.Run(`INSERT OR REPLACE INTO item_recipes (item_id, ingredient_id, qty) VALUES (?, ?, ?)`, itemID, l["ingredientId"], l["qty"]); err != nil {
				return err
			}
		}
		// the recipe change history (opsbook)
		if err := c.opsbookRecipeHook(itemID, before, lines); err != nil {
			return err
		}
		if err := c.Audit("recipe.save", fmt.Sprintf("item %d: %d ingredients", itemID, len(lines))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ================= Suppliers and purchase orders ================= */
	// round 61 (supdelivery.go): deliveryDays ([1,4] or "1,4"), leadDays (0-14) and attachCsv; left out on a change = kept
	supSchema := valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "email", valid.String().Trim().Email().Max(120).Optional().Or(valid.Literal("")),
		"phone", valid.String().Trim().Max(30).Optional(), "notes", valid.String().Trim().Max(200).Optional(),
		"deliveryDays", valid.Any(), "leadDays", valid.Any(), "attachCsv", valid.Bool().Optional())
	supDelivery := func(b valid.M) (days, lead, csv any, err error) {
		if v, ok := b["deliveryDays"]; ok {
			if days, err = supdeliveryDaysArg(v); err != nil {
				return
			}
		}
		if v, ok := b["leadDays"]; ok {
			if lead, err = supdeliveryLeadArg(v); err != nil {
				return
			}
		}
		if v, ok := b["attachCsv"]; ok {
			csv = int64(0)
			if v == true {
				csv = int64(1)
			}
		}
		return
	}
	rt.staff("POST /suppliers", "manager", func(c *C) error {
		b, err := c.Body(supSchema)
		if err != nil {
			return err
		}
		days, lead, csv, err := supDelivery(b)
		if err != nil {
			return err
		}
		if days == nil {
			days = ""
		}
		if lead == nil {
			lead = int64(1)
		}
		if csv == nil {
			csv = int64(1)
		}
		r, err := c.Run(`INSERT INTO suppliers (name, email, phone, notes, delivery_days, lead_days, attach_csv) VALUES (?,?,?,?,?,?,?)`, b["name"], orNil(b["email"]), orNil(b["phone"]), orNil(b["notes"]), days, lead, csv)
		if err != nil {
			return err
		}
		if err := c.Audit("supplier.add", str(b["name"])); err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /suppliers/{id}", "manager", func(c *C) error {
		b, err := c.Body(supSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		days, lead, csv, err := supDelivery(b)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE suppliers SET name=?, email=?, phone=?, notes=?, delivery_days=COALESCE(?, delivery_days), lead_days=COALESCE(?, lead_days), attach_csv=COALESCE(?, attach_csv) WHERE id=?`,
			b["name"], orNil(b["email"]), orNil(b["phone"]), orNil(b["notes"]), days, lead, csv, id); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /suppliers/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE suppliers SET active = 0 WHERE id = ?`, id); err != nil {
			return err
		}
		return c.OK()
	})

	poView := func(c *C, po store.Row) (M, error) {
		lines, err := c.All(`SELECT l.*, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id`, po["id"])
		if err != nil {
			return nil, err
		}
		sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, po["supplier_id"])
		if err != nil {
			return nil, err
		}
		out := M{}
		for k, v := range po {
			out[k] = v
		}
		ls := []M{}
		total := 0.0
		for _, l := range lines {
			m := M{}
			for k, v := range l {
				m[k] = v
			}
			m["lineCents"] = roundJS(f64(l["qty"]) * f64(l["cost_cents"]))
			total += f64(l["qty"]) * f64(l["cost_cents"])
			ls = append(ls, m)
		}
		if sup == nil {
			out["supplier"] = nil
		} else {
			// round 61: delivery days, lead time, next delivery, attachCsv (supdelivery.go)
			for k, v := range supdeliveryFields(sup, c.ownerToday()) {
				sup[k] = v
			}
			out["supplier"] = sup
		}
		out["lines"], out["totalCents"] = ls, roundJS(total)
		// round 60: expectedOn and late (poexpect.go)
		for k, v := range poexpectFields(po, c.ownerToday()) {
			out[k] = v
		}
		// round 62: the supplier's confirmation (supconfirm.go) and the credit request for a short delivery (pocredit.go)
		conf, err := c.supconfirmFields(po)
		if err != nil {
			return nil, err
		}
		cred, err := c.pocreditFields(po)
		if err != nil {
			return nil, err
		}
		for _, m := range []M{conf, cred} {
			for k, v := range m {
				out[k] = v
			}
		}
		return out, nil
	}
	// unusualPo is what looks unusual on a draft order, so the owner can check before sending: a line more than 3x that item's
	// usual amount (the middle of its last 6 orders, needing at least 3), or a total more than 2x the usual total for this
	// supplier (same rule). Only earlier orders that were sent or received count.
	unusualPo := func(c *C, po store.Row) ([]M, error) {
		out := []M{}
		lines, err := c.All(`SELECT l.ingredient_id, SUM(l.qty) qty, MIN(l.id) firstid, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? GROUP BY l.ingredient_id, g.name, g.unit ORDER BY firstid`, po["id"])
		if err != nil {
			return nil, err
		}
		for _, l := range lines {
			rows, err := c.All(`SELECT SUM(l.qty) q FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id WHERE l.ingredient_id = ? AND p.id < ? AND p.status IN ('sent','received') GROUP BY p.id ORDER BY p.id DESC LIMIT 6`, l["ingredient_id"], po["id"])
			if err != nil {
				return nil, err
			}
			if len(rows) < 3 {
				continue
			}
			past := []float64{}
			for _, r := range rows {
				past = append(past, f64(r["q"]))
			}
			usual, qty := backRound(backMedian(past), 1), backRound(f64(l["qty"]), 2)
			if usual > 0 && qty > 3*usual {
				name, unit := str(l["name"]), str(l["unit"])
				out = append(out, M{"item": name, "ingredientId": l["ingredient_id"], "qty": qty, "usual": usual, "unit": unit,
					"text": fmt.Sprintf("%s: %s %s, usually about %s %s.", name, fmtJSNum(qty), unit, fmtJSNum(usual), unit)})
			}
		}
		rows, err := c.All(`SELECT SUM(l.qty * l.cost_cents) t FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id WHERE p.supplier_id = ? AND p.id < ? AND p.status IN ('sent','received') GROUP BY p.id ORDER BY p.id DESC LIMIT 6`, po["supplier_id"], po["id"])
		if err != nil {
			return nil, err
		}
		if len(rows) >= 3 {
			totals := []float64{}
			for _, r := range rows {
				totals = append(totals, float64(roundJS(f64(r["t"]))))
			}
			t, err := c.One(`SELECT COALESCE(SUM(qty * cost_cents), 0) t FROM po_lines WHERE po_id = ?`, po["id"])
			if err != nil {
				return nil, err
			}
			total, usual := roundJS(f64(t["t"])), roundJS(backMedian(totals))
			if usual > 0 && total > 2*usual {
				out = append(out, M{"item": "Order total", "ingredientId": nil, "qty": total, "usual": usual, "unit": "cents",
					"text": fmt.Sprintf("Order total: %s, usually about %s.", backroomMoney(total), backroomMoney(usual))})
			}
		}
		return out, nil
	}
	rt.staff("GET /purchase-orders", "manager", func(c *C) error {
		pos, err := c.All(`SELECT * FROM purchase_orders ORDER BY id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		list := []M{}
		for _, po := range pos {
			v, err := poView(c, po)
			if err != nil {
				return err
			}
			if str(po["status"]) == "draft" {
				if v["unusual"], err = unusualPo(c, po); err != nil {
					return err
				}
			}
			list = append(list, v)
		}
		// what catering holds set aside is not available
		gs, err := c.All(`SELECT * FROM ingredients WHERE active = 1 AND stock IS NOT NULL`)
		if err != nil {
			return err
		}
		held, err := c.caterholdHeld(0)
		if err != nil {
			return err
		}
		sugg := []M{}
		for _, g := range gs {
			hq := 0.0
			if e := held[i64(g["id"])]; e != nil {
				hq = e.qty
			}
			if f64(g["stock"])-hq > f64(g["low"]) {
				continue
			}
			target := f64(g["low"]) * 3
			if g["par"] != nil {
				target = f64(g["par"])
			}
			sugg = append(sugg, M{"ingredientId": g["id"], "name": g["name"], "unit": g["unit"], "supplierId": g["supplier_id"], "stock": backRound(f64(g["stock"]), 2),
				"held": backRound(hq, 2), "qty": backRound(math.Max(1, target-(f64(g["stock"])-hq)), 2), "costCents": g["cost_cents"]})
		}
		return c.JSON(M{"orders": list, "suggested": sugg, "emailEnabled": emailEnabled()})
	})
	poSchema := valid.Ordered("supplierId", valid.Int(), "notes", valid.String().Trim().Max(300).Optional(),
		"lines", valid.Array(valid.Ordered("ingredientId", valid.Int(), "qty", valid.Number().Positive().Max(1e6), "costCents", valid.Number().Min(0).Max(1e6).Optional())).Min(1).Max(100),
		"expectedOn", valid.String().Nullable().Optional())
	// createDraftPo makes one draft supplier order (supplierId, notes, lines [{ingredientId, qty, costCents?}]) and audits it;
	// gives the order view. Used by POST /purchase-orders and by catering orders (recipescale.go), as h.createDraftPo in Node.
	createDraftPo := func(c *C, supplierID, notes any, lines []any) (M, error) {
		ok, err := c.One(`SELECT 1 FROM suppliers WHERE id = ? AND active = 1`, supplierID)
		if err != nil {
			return nil, err
		}
		if ok == nil {
			return nil, bad("Pick a supplier")
		}
		r, err := c.Run(`INSERT INTO purchase_orders (supplier_id, notes, created_by) VALUES (?,?,?)`, supplierID, orNil(notes), c.U.ID)
		if err != nil {
			return nil, err
		}
		pid := r.LastID
		for _, x := range lines {
			l := x.(map[string]any)
			g, err := c.One(`SELECT cost_cents FROM ingredients WHERE id = ?`, l["ingredientId"])
			if err != nil {
				return nil, err
			}
			if g == nil {
				continue
			}
			cost := g["cost_cents"]
			if v, ok := l["costCents"]; ok && v != nil {
				cost = v
			}
			if _, err := c.Run(`INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents) VALUES (?,?,?,?)`, pid, l["ingredientId"], l["qty"], cost); err != nil {
				return nil, err
			}
		}
		// round 61: the supplier's next delivery day (supdelivery.go)
		if _, err := c.supdeliverySetDefault(pid); err != nil {
			return nil, err
		}
		if err := c.Audit("po.create", fmt.Sprintf("PO %d", pid)); err != nil {
			return nil, err
		}
		po, err := c.Get(`SELECT * FROM purchase_orders WHERE id = ?`, pid)
		if err != nil {
			return nil, err
		}
		return poView(c, po)
	}
	a.G["createDraftPo"] = func(c *C, args ...any) (any, error) {
		return createDraftPo(c, args[0], args[1], args[2].([]any))
	}
	rt.staff("POST /purchase-orders", "manager", func(c *C) error {
		b, err := c.Body(poSchema)
		if err != nil {
			return err
		}
		// round 60: when the supplier should deliver it (poexpect.go)
		expected, err := poexpectOf(b["expectedOn"])
		if err != nil {
			return err
		}
		v, err := createDraftPo(c, b["supplierId"], b["notes"], b["lines"].([]any))
		if err != nil {
			return err
		}
		if expected != nil {
			if _, err := c.Run(`UPDATE purchase_orders SET expected_on = ? WHERE id = ?`, expected, v["id"]); err != nil {
				return err
			}
			row, err := c.Get(`SELECT * FROM purchase_orders WHERE id = ?`, v["id"])
			if err != nil {
				return err
			}
			if v, err = poView(c, row); err != nil {
				return err
			}
		}
		po := store.Row{}
		for k, x := range v {
			po[k] = x
		}
		if v["unusual"], err = unusualPo(c, po); err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /purchase-orders/{id}/send", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ? AND status = 'draft'`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return conflict("This order was already sent")
		}
		// round 60: the expected delivery day can be set when sending (poexpect.go); left out, it is kept
		if raw, _ := c.Raw().(map[string]any); raw != nil {
			if x, ok := raw["expectedOn"]; ok {
				exp, err := poexpectOf(x)
				if err != nil {
					return err
				}
				if _, err := c.Run(`UPDATE purchase_orders SET expected_on = ?, late_warned_at = NULL WHERE id = ?`, exp, po["id"]); err != nil {
					return err
				}
				po["expected_on"] = exp
			}
		}
		rawBody, _ := c.Raw().(map[string]any)
		if _, ok := rawBody["expectedOn"]; !ok && str(po["expected_on"]) == "" {
			// round 61: the supplier's next delivery day (supdelivery.go)
			if po["expected_on"], err = c.supdeliverySetDefault(po["id"]); err != nil {
				return err
			}
		}
		v, err := poView(c, po)
		if err != nil {
			return err
		}
		odd, err := unusualPo(c, po)
		if err != nil {
			return err
		}
		s := c.S()
		emailed := false
		body, _ := c.Raw().(map[string]any)
		sup, _ := v["supplier"].(store.Row)
		if body != nil && truthy(body["email"]) && sup != nil && truthy(sup["email"]) && emailEnabled() {
			parts := []string{}
			for _, l := range v["lines"].([]M) {
				parts = append(parts, fmt.Sprintf("%s %s %s", fmtJSNum(backRound(f64(l["qty"]), 2)), str(l["unit"]), str(l["name"])))
			}
			notes := ""
			if truthy(po["notes"]) {
				notes = "\n\nNotes: " + str(po["notes"])
			}
			if e := str(po["expected_on"]); e != "" {
				notes += "\n\nPlease deliver by " + poexpectDeliverBy(e) + "."
			}
			// round 61: the order as a spreadsheet too (supdelivery.go)
			var files []emailAttachment
			if sup["attachCsv"] == true {
				notes += "\n\nThe order is attached as a spreadsheet."
				csv, err := c.supdeliveryCSV(po["id"])
				if err != nil {
					return err
				}
				files = []emailAttachment{{Filename: "order-" + backJSStr(po["id"]) + ".csv", ContentType: "text/csv", Content: []byte(csv)}}
			}
			// round 62: the supplier confirms from this link (supconfirm.go)
			confirm, err := c.supconfirmLink(po["id"])
			if err != nil {
				return err
			}
			notes += "\n\nPlease confirm the order, or tell us a different delivery date, with the link below."
			var sendErr error
			emailed, sendErr = emailGuest(str(sup["email"]), emailMsg{Kind: "supplier-order", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("Order %s from %s", backJSStr(po["id"]), s["business_name"]),
				Message: fmt.Sprintf("Hello %s,\n\nPlease send:\n%s%s\n\nThank you.", str(sup["name"]), strings.Join(parts, "\n"), notes), Link: confirm, Accent: s["accent"], Button: "Confirm the order", Attachments: files})
			if sendErr != nil {
				emailed = false
			}
			if emailed {
				if err := c.supconfirmEmailed(po["id"]); err != nil {
					return err
				}
			}
		}
		if _, err := c.Run(`UPDATE purchase_orders SET status = 'sent', sent_at = datetime('now') WHERE id = ?`, po["id"]); err != nil {
			return err
		}
		suffix := ""
		if emailed {
			suffix = " emailed"
		}
		if err := c.Audit("po.send", "PO "+backJSStr(po["id"])+suffix); err != nil {
			return err
		}
		if len(odd) > 0 {
			texts := []string{}
			for _, u := range odd {
				texts = append(texts, str(u["text"]))
			}
			if err := c.Audit("po.send_unusual", "PO "+backJSStr(po["id"])+" sent anyway: "+strings.Join(texts, " ")); err != nil {
				return err
			}
		}
		return c.JSON(M{"ok": true, "emailed": emailed, "unusual": len(odd)})
	})
	recvSchema := valid.Ordered("lines", valid.Array(valid.Ordered("lineId", valid.Int(), "qty", valid.Number().Min(0).Max(1e6), "costCents", valid.Number().Min(0).Max(1e6))))
	rt.staff("POST /purchase-orders/{id}/receive", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ? AND status IN ('draft','sent')`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return conflict("This order is already closed")
		}
		b, err := c.Body(recvSchema)
		if err != nil {
			return err
		}
		poID := backJSStr(po["id"])
		for _, x := range b["lines"].([]any) {
			l := x.(map[string]any)
			row, err := c.One(`SELECT * FROM po_lines WHERE id = ? AND po_id = ?`, l["lineId"], po["id"])
			if err != nil {
				return err
			}
			if row == nil {
				continue
			}
			if _, err := c.Run(`UPDATE po_lines SET received_qty = ?, cost_cents = ? WHERE id = ?`, l["qty"], l["costCents"], row["id"]); err != nil {
				return err
			}
			if f64(l["qty"]) > 0 {
				if _, err := c.Run(`UPDATE ingredients SET stock = COALESCE(stock, 0) + ?, cost_cents = ? WHERE id = ?`, l["qty"], l["costCents"], row["ingredient_id"]); err != nil {
					return err
				}
				if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, ?, ?)`, row["ingredient_id"], l["qty"], "received PO "+poID, c.U.ID); err != nil {
					return err
				}
				if err := c.backLowCheck(row["ingredient_id"]); err != nil {
					return err
				}
				if _, err := c.G("onReceive", row["ingredient_id"], l["qty"], "PO "+poID); err != nil {
					return err
				}
			}
		}
		if _, err := c.Run(`UPDATE purchase_orders SET status = 'received', received_at = datetime('now') WHERE id = ?`, po["id"]); err != nil {
			return err
		}
		if err := c.Audit("po.receive", "PO "+poID); err != nil {
			return err
		}
		c.Notify("menu")
		// lines paid above a price agreed with the supplier (supplierscore.go) are flagged on the answer
		over, err := c.G("overContractAnswer", po["id"])
		if err != nil {
			return err
		}
		if m, ok := over.(M); ok {
			out := M{"ok": true}
			for k, v := range m {
				out[k] = v
			}
			return c.JSON(out)
		}
		return c.OK()
	})
	rt.staff("POST /purchase-orders/{id}/cancel", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE purchase_orders SET status = 'cancelled' WHERE id = ? AND status IN ('draft','sent')`, id); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= Payroll ================= */
	rt.staff("GET /payroll", "owner", func(c *C) error {
		to := c.Q("to")
		if !backDateRE.MatchString(to) {
			to = localNow(c.S()["timezone"]).Date
		}
		from := c.Q("from")
		if !backDateRE.MatchString(from) {
			from = addDays(to, -13)
		}
		if to < from {
			return bad("The end date is before the start date")
		}
		p, err := c.backPayroll(from, to)
		if err != nil {
			return err
		}
		format := c.Q("format")
		if format == "gusto" || format == "adp" {
			if err := c.Audit("payroll.export", fmt.Sprintf("%s %s..%s", format, from, to)); err != nil {
				return err
			}
			if !c.Has("payrollFile") {
				return fail(500, "Server error")
			}
			body, err := c.G("payrollFile", p, format)
			if err != nil {
				return err
			}
			return c.backSendCSV(fmt.Sprintf("%s-hours-%s-to-%s.csv", format, from, to), str(body))
		}
		if format == "csv" {
			if err := c.Audit("payroll.export", fmt.Sprintf("%s..%s", from, to)); err != nil {
				return err
			}
			return c.backSendCSV(fmt.Sprintf("payroll-%s-to-%s.csv", from, to), backPayrollCSV(p))
		}
		return c.JSON(p)
	})

	a.every("labor alerts", 10*time.Minute, func(c *C) error { return c.backLaborAlerts() })
}

// backPayrollCSV is the payroll report as CSV (the payroll download, and the accountant summary's attachment).
func backPayrollCSV(p M) string {
	rows := []string{}
	head := []any{"Name", "Role", "Shifts", "Regular hours", "Overtime hours", "Hourly rate", "Regular pay", "Overtime pay", "Tips paid", "Cash tips declared", "Holiday pay", "Gross"}
	all := [][]any{head}
	for _, x := range p["people"].([]M) {
		all = append(all, []any{x["name"], x["role"], x["shifts"], x["regular"], x["overtime"], dollars(i64(x["rateCents"])), dollars(i64(x["regularPayCents"])),
			dollars(i64(x["overtimePayCents"])), dollars(i64(x["tipsCents"])), dollars(i64(x["declaredTipsCents"])), dollars(i64(x["premiumPayCents"])), dollars(i64(x["grossCents"]))})
	}
	for _, r := range all {
		cells := []string{}
		for _, v := range r {
			cells = append(cells, backCSVCell(v))
		}
		rows = append(rows, strings.Join(cells, ","))
	}
	return strings.Join(rows, "\n")
}
