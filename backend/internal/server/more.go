package server

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of more.js (round 9): menu schedules, kitchen stations, gift card bonuses, punch cards,
// scheduled orders, live labor percent, reservation timeline, waste tracker, grab-and-go labels.

func init() { modules = append(modules, (*App).registerMore) }

var moreReasons = []string{"expired", "dropped", "overcooked", "returned", "over-prepped", "other"}

// moreLocalStamp is localStamp: local "YYYY-MM-DD HH:MM", offsetMin minutes from now.
func (c *C) moreLocalStamp(offsetMin float64) string {
	return time.Now().Add(time.Duration(offsetMin * float64(time.Minute))).In(loadTZ(c.S()["timezone"])).Format("2006-01-02 15:04")
}

func moreCovers(r store.Row, i M) bool {
	return plusHasID(plusIDs(r["item_ids"]), i64(i["id"])) || plusHasStr(plusStrs(r["categories"]), str(i["category"]))
}

func (c *C) moreScheduleState() (all, live []store.Row, err error) {
	now := plusLocalDH(c)
	all, err = c.All(`SELECT * FROM menu_schedules WHERE active = 1 ORDER BY id`)
	if err != nil {
		return nil, nil, err
	}
	live = []store.Row{}
	for _, r := range all {
		if plusInWindow(r, now) {
			live = append(live, r)
		}
	}
	return all, live, nil
}

func moreAdjust(c *C, items []M) ([]M, error) {
	all, live, err := c.moreScheduleState()
	if err != nil || len(all) == 0 {
		return items, err
	}
	isLive := map[int64]bool{}
	for _, r := range live {
		isLive[i64(r["id"])] = true
	}
	out := []M{}
	for _, i := range items {
		mine, ok := 0, false
		for _, r := range all {
			if moreCovers(r, i) {
				mine++
				if isLive[i64(r["id"])] {
					ok = true
				}
			}
		}
		if mine == 0 || ok {
			out = append(out, i)
		}
	}
	return out, nil
}

func (c *C) moreCustomerPunches(customerID any) ([]M, error) {
	rows, err := c.All(`SELECT c.*, p.name, p.uses, p.item_ids, p.categories FROM punch_cards c JOIN punch_plans p ON p.id = c.plan_id WHERE c.customer_id = ? AND c.uses_left > 0 AND c.expires_on >= ? ORDER BY c.expires_on, c.id`, customerID, plusToday(c))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"id": r["id"], "name": r["name"], "usesLeft": r["uses_left"], "uses": r["uses"], "expiresOn": r["expires_on"]})
	}
	return out, nil
}

func (c *C) moreIssuePunch(customerID, planID, paymentID, orderID any) (int64, error) {
	p, err := c.One(`SELECT * FROM punch_plans WHERE id = ?`, planID)
	if err != nil {
		return 0, err
	}
	if p == nil {
		return 0, notFound("Plan not found")
	}
	r, err := c.Run(`INSERT INTO punch_cards (customer_id, plan_id, uses_left, expires_on, payment_id, order_id) VALUES (?,?,?,?,?,?)`, customerID, p["id"], p["uses"], addDays(plusToday(c), int(i64(p["valid_days"]))), paymentID, orderID)
	return r.LastID, err
}

func moreHours(a, b string) float64 {
	ta, _ := time.Parse("2006-01-02 15:04:05", a)
	tb, _ := time.Parse("2006-01-02 15:04:05", b)
	return math.Max(0, tb.Sub(ta).Hours())
}

func (c *C) moreLaborNow() (M, error) {
	s := c.S()
	start, end := plusDayBounds(plusToday(c), s["timezone"])
	nowSQL := plusNowSQL()
	shifts, err := c.All(`SELECT s.*, u.name, u.role, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in < ? AND (s.clock_out IS NULL OR s.clock_out >= ?) ORDER BY s.id`, end, start)
	if err != nil {
		return nil, err
	}
	type person struct {
		m     M
		on    bool
		hours float64
		rate  float64
		role  string
		name  string
	}
	people := []person{}
	var laborCents int64
	for _, x := range shifts {
		from := str(x["clock_in"])
		if from < start {
			from = start
		}
		to := str(x["clock_out"])
		if to == "" {
			to = nowSQL
		}
		h := math.Max(0, moreHours(from, to)-f64(x["break_minutes"])/60)
		rate := f64(x["hourly_cents"])
		hours := float64(roundJS(h*10)) / 10
		cents := roundJS(h * rate)
		laborCents += cents
		on := x["clock_out"] == nil
		people = append(people, person{M{"userId": x["user_id"], "name": x["name"], "role": x["role"], "on": on, "hours": hours, "cents": cents, "rate": x["hourly_cents"]}, on, hours, rate, str(x["role"]), str(x["name"])})
	}
	sales, err := c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
	if err != nil {
		return nil, err
	}
	target := plusNumOr(s["labor_target_pct"], 25)
	var pct any
	pf := 0.0
	if sales != 0 {
		pf = float64(roundJS(float64(laborCents)/float64(sales)*1000)) / 10
		pct = pf
	}
	onNow := 0
	var perHour float64
	for _, p := range people {
		if p.on {
			onNow++
			perHour += p.rate
		}
	}
	pm := []M{}
	for _, p := range people {
		pm = append(pm, p.m)
	}
	home := []M{}
	if pct != nil && pf > target {
		home = morePickSendHome(pm, s["staff_min"])
	}
	return M{"salesCents": sales, "laborCents": laborCents, "pct": pct, "targetPct": plusNum(target), "onNow": onNow, "burnPerHourCents": plusNum(perHour), "people": pm, "suggestHome": home}, nil
}

// morePickSendHome is pickSendHome(): who could go home, the longest-on hourly staff on the clock (at most 2), always
// keeping at least the minimum crew (setting staff_min). Shared by the labor screen and the "send someone home" push.
// people are moreLaborNow's "people" entries.
func morePickSendHome(people []M, staffMin string) []M {
	onNow := []M{}
	for _, p := range people {
		if p["on"] == true {
			onNow = append(onNow, p)
		}
	}
	minCrew := math.Max(1, plusNumOr(staffMin, 1))
	if !(float64(len(onNow)) > minCrew) {
		return []M{}
	}
	canGo := []M{}
	for _, p := range onNow {
		if str(p["role"]) == "staff" && f64(p["rate"]) > 0 {
			canGo = append(canGo, p)
		}
	}
	sort.SliceStable(canGo, func(i, j int) bool {
		hi, hj := f64(canGo[i]["hours"]), f64(canGo[j]["hours"])
		if hi != hj {
			return hi > hj
		}
		return f64(canGo[i]["rate"]) > f64(canGo[j]["rate"])
	})
	if n := len(onNow) - int(minCrew); n < len(canGo) {
		canGo = canGo[:n]
	}
	home := []M{}
	for i, p := range canGo {
		if i < 2 {
			home = append(home, M{"name": p["name"], "hours": p["hours"], "savesPerHourCents": plusNum(f64(p["rate"]))})
		}
	}
	return home
}

func (c *C) moreItemCost(itemID any) (float64, error) {
	v, err := c.Val(`SELECT SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?`, itemID)
	if err != nil {
		return 0, err
	}
	if f64(v) != 0 {
		return f64(v), nil
	}
	p, err := c.One(`SELECT price_cents FROM menu_items WHERE id = ?`, itemID)
	if err != nil || p == nil {
		return 0, err
	}
	return f64(p["price_cents"]) * plusOrNum(c.S()["food_cost_target"], 0, 30) / 100, nil
}

// moreLogWaste is h.logWaste(b, user): b has itemId or ingredientId, qty, reason, note.
func (c *C) moreLogWaste(b M, user *auth.User) (int64, error) {
	var uid any
	if user != nil {
		uid = user.ID
	}
	qty := f64(b["qty"])
	var name string
	var unit any
	var cost int64
	if truthy(b["itemId"]) {
		m, err := c.One(`SELECT id, name, stock FROM menu_items WHERE id = ?`, b["itemId"])
		if err != nil {
			return 0, err
		}
		if m == nil {
			return 0, notFound("Item not found")
		}
		name = str(m["name"])
		ic, err := c.moreItemCost(m["id"])
		if err != nil {
			return 0, err
		}
		cost = roundJS(ic * qty)
		if m["stock"] != nil {
			if _, err := c.Run(`UPDATE menu_items SET stock = MAX(0, stock - ?) WHERE id = ?`, roundJS(qty), m["id"]); err != nil {
				return 0, err
			}
			if _, err := c.Run(`INSERT INTO stock_moves (item_id, delta, reason, user_id) VALUES (?, ?, ?, ?)`, m["id"], -roundJS(qty), "waste: "+str(b["reason"]), uid); err != nil {
				return 0, err
			}
		}
		recs, err := c.All(`SELECT ingredient_id, qty FROM item_recipes WHERE item_id = ?`, m["id"])
		if err != nil {
			return 0, err
		}
		for _, r := range recs {
			g, err := c.One(`SELECT stock FROM ingredients WHERE id = ?`, r["ingredient_id"])
			if err != nil {
				return 0, err
			}
			if g != nil && g["stock"] != nil {
				d := f64(r["qty"]) * qty
				if _, err := c.Run(`UPDATE ingredients SET stock = stock - ? WHERE id = ?`, d, r["ingredient_id"]); err != nil {
					return 0, err
				}
				if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, ?, ?)`, r["ingredient_id"], -d, "waste", uid); err != nil {
					return 0, err
				}
			}
		}
	} else {
		g, err := c.One(`SELECT * FROM ingredients WHERE id = ?`, b["ingredientId"])
		if err != nil {
			return 0, err
		}
		if g == nil {
			return 0, notFound("Ingredient not found")
		}
		name, unit = str(g["name"]), g["unit"]
		cost = roundJS(f64(g["cost_cents"]) * qty)
		if g["stock"] != nil {
			if _, err := c.Run(`UPDATE ingredients SET stock = stock - ? WHERE id = ?`, qty, g["id"]); err != nil {
				return 0, err
			}
			if _, err := c.Run(`INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, ?, ?)`, g["id"], -qty, "waste", uid); err != nil {
				return 0, err
			}
		}
	}
	_, err := c.Run(`INSERT INTO waste_log (item_id, ingredient_id, name, qty, unit, reason, cost_cents, note, user_id) VALUES (?,?,?,?,?,?,?,?,?)`, orNil(b["itemId"]), orNil(b["ingredientId"]), name, qty, unit, b["reason"], cost, orNil(b["note"]), uid)
	return cost, err
}

var moreStampRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func moreMinOf(x string) float64 {
	t, _ := time.Parse("2006-01-02 15:04", x)
	return float64(t.Unix()) / 60
}

func (a *App) registerMore(rt *router) {
	a.menu.adjust = append(a.menu.adjust, moreAdjust)

	/* ===== hooks other modules call ===== */
	a.G["giftBonus"] = func(c *C, args ...any) (any, error) {
		in, _ := args[0].(M)
		cents := i64(in["cents"])
		today := plusToday(c)
		p, err := c.One(`SELECT * FROM gift_promos WHERE active = 1 AND starts <= ? AND ends >= ? AND min_cents <= ? ORDER BY bonus_cents DESC, id LIMIT 1`, today, today, cents)
		if err != nil || p == nil || !c.Has("issueCard") {
			return nil, err
		}
		times := int64(1)
		if mc := i64(p["min_cents"]); mc > 0 && cents/mc > 1 {
			times = cents / mc
		}
		bonus := i64(p["bonus_cents"]) * times
		who := str(in["name"])
		if who == "" {
			who = "guest"
		}
		cv, err := c.G("issueCard", M{"cents": bonus, "name": "Bonus: " + who, "email": in["email"], "source": "bonus", "userId": in["userId"], "method": "comp"})
		if err != nil {
			return nil, err
		}
		card, _ := cv.(map[string]any)
		if _, err := c.Run(`UPDATE gift_cards SET valid_from = ?, valid_until = ? WHERE id = ?`, orNil(p["bonus_from"]), orNil(p["bonus_until"]), card["id"]); err != nil {
			return nil, err
		}
		code := str(card["code"])
		if email := str(in["email"]); email != "" && emailEnabled() {
			s := c.S()
			msg := fmt.Sprintf("Thanks for buying a gift card! Here's your $%s bonus card. Code: %s.", dollars(bonus), code)
			if truthy(p["bonus_from"]) {
				msg += " Good from " + str(p["bonus_from"])
			}
			if truthy(p["bonus_until"]) {
				msg += " until " + str(p["bonus_until"])
			}
			msg += "."
			m := emailMsg{Kind: "bonus-card", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "Your bonus card", Message: msg, Accent: s["accent"]}
			c.Tx.AfterCommit(func() { go func() { _, _ = emailGuest(email, m) }() })
		}
		last := code
		if len(last) > 4 {
			last = last[len(last)-4:]
		}
		if err := c.AuditAs(nil, "gift.bonus", fmt.Sprintf("%s: $%s …%s", str(p["name"]), dollars(bonus), last), ""); err != nil {
			return nil, err
		}
		return M{"code": code, "cents": bonus, "validFrom": p["bonus_from"], "validUntil": p["bonus_until"], "promo": p["name"]}, nil
	}
	a.G["giftUsable"] = func(c *C, args ...any) (any, error) {
		card, _ := args[0].(map[string]any)
		today := plusToday(c)
		if vf := str(card["valid_from"]); vf != "" && today < vf {
			return nil, conflict("This bonus card can be used from " + vf)
		}
		if vu := str(card["valid_until"]); vu != "" && today > vu {
			return nil, conflict("This bonus card expired on " + vu)
		}
		return nil, nil
	}
	a.G["checkSchedule"] = func(c *C, args ...any) (any, error) {
		when := str(args[0])
		s := c.S()
		if s["online_schedule"] != "1" {
			return nil, bad("Ordering ahead for later is not available")
		}
		if when < c.moreLocalStamp(plusNumOr(s["online_prep_minutes"], 15)) {
			return nil, bad("Pick a later time")
		}
		days := s["online_schedule_days"]
		if days == "" {
			days = "7"
		}
		if len(when) >= 10 && when[:10] > addDays(plusToday(c), int(plusNumber(days))) {
			return nil, bad("You can order up to " + days + " days ahead")
		}
		return nil, nil
	}
	a.G["logWaste"] = func(c *C, args ...any) (any, error) {
		b, _ := args[0].(map[string]any)
		var u *auth.User
		if len(args) > 1 {
			u, _ = args[1].(*auth.User)
		}
		return c.moreLogWaste(b, u)
	}
	// h.payHooks.punch
	a.G["payHooks.punch"] = func(c *C, args ...any) (any, error) {
		pay, _ := args[0].(map[string]any)
		m, _ := jparse(pay["meta"], M{}).(map[string]any)
		if ex, err := c.One(`SELECT 1 FROM punch_cards WHERE payment_id = ?`, pay["id"]); err != nil || ex != nil {
			return nil, err
		}
		if _, err := c.moreIssuePunch(plusNum(f64(m["customerId"])), plusNum(f64(m["planId"])), pay["id"], nil); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "punch.online", fmt.Sprintf("plan %s customer %s", plusJSString(m["planId"]), plusJSString(m["customerId"])), ""); err != nil {
			return nil, err
		}
		c.Notify("punch")
		return nil, nil
	}

	/* ===== menu schedules ===== */
	schedSchema := valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(40),
		"days", valid.Array(valid.Int().Min(0).Max(6)).Min(1),
		"start", valid.String().Regex(`^\d{2}:\d{2}$`),
		"end", valid.String().Regex(`^\d{2}:\d{2}$`),
		"itemIds", valid.Array(valid.Int()).Max(300).Default([]any{}),
		"categories", valid.Array(valid.String().Max(24)).Max(40).Default([]any{}),
		"active", valid.Bool().Optional(),
	)
	rt.staff("GET /menu-schedules", "manager", func(c *C) error {
		_, live, err := c.moreScheduleState()
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT * FROM menu_schedules ORDER BY start_time, id`)
		if err != nil {
			return err
		}
		for _, r := range rows {
			l := false
			for _, x := range live {
				if i64(x["id"]) == i64(r["id"]) {
					l = true
				}
			}
			r["days"], r["item_ids"], r["categories"], r["live"] = jparse(r["days"], []any{}), jparse(r["item_ids"], []any{}), jparse(r["categories"], []any{}), l
		}
		return c.JSON(M{"schedules": rows})
	})
	saveSched := func(c *C, b valid.M, id int64) error {
		if len(plusVIDs(b["itemIds"])) == 0 && len(plusVStrs(b["categories"])) == 0 {
			return bad("Pick the items or categories on this menu")
		}
		if str(b["start"]) == str(b["end"]) {
			return bad("Start and end times must be different")
		}
		args := []any{b["name"], plusJSON(b["days"]), b["start"], b["end"], plusJSON(b["itemIds"]), plusJSON(b["categories"])}
		var err error
		if id > 0 {
			_, err = c.Run(`UPDATE menu_schedules SET name=?, days=?, start_time=?, end_time=?, item_ids=?, categories=?, active=COALESCE(?, active) WHERE id=?`, append(args, plusActiveFlag(b), id)...)
		} else {
			_, err = c.Run(`INSERT INTO menu_schedules (name, days, start_time, end_time, item_ids, categories) VALUES (?,?,?,?,?,?)`, args...)
		}
		return err
	}
	rt.staff("POST /menu-schedules", "manager", func(c *C) error {
		b, err := c.Body(schedSchema)
		if err != nil {
			return err
		}
		if err := saveSched(c, b, 0); err != nil {
			return err
		}
		if err := c.Audit("menu.schedule", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("PUT /menu-schedules/{id}", "manager", func(c *C) error {
		b, err := c.Body(schedSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := saveSched(c, b, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /menu-schedules/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM menu_schedules WHERE id = ?`, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== kitchen stations ===== */
	stationSchema := valid.Ordered("itemIds", valid.Array(valid.Int()).Min(1).Max(100), "undo", valid.Bool().Optional())
	rt.staff("POST /kitchen/{id}/station", "staff", func(c *C) error {
		b, err := c.Body(stationSchema)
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
		q := `UPDATE order_items SET done_at = datetime('now') WHERE order_id = ? AND id = ?`
		if truthy(b["undo"]) {
			q = `UPDATE order_items SET done_at = NULL WHERE order_id = ? AND id = ?`
		}
		for _, iid := range plusVIDs(b["itemIds"]) {
			if _, err := c.Run(q, o["id"], iid); err != nil {
				return err
			}
		}
		left, err := c.N(`SELECT COUNT(*) c FROM order_items WHERE order_id = ? AND done_at IS NULL AND (course = 1 OR fired_at IS NOT NULL)`, o["id"])
		if err != nil {
			return err
		}
		held, err := c.N(`SELECT COUNT(*) c FROM order_items WHERE order_id = ? AND fired_at IS NULL AND course > 1`, o["id"])
		if err != nil {
			return err
		}
		c.Notify("orders")
		return c.JSON(M{"allDone": left == 0 && held == 0})
	})

	/* ===== gift card bonuses ===== */
	dateOrEmpty := func() valid.Schema {
		return valid.String().Regex(plusDateRE).Optional().Or(valid.Literal(""))
	}
	gpSchema := valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(60),
		"minCents", valid.Int().Min(100).Max(100000),
		"bonusCents", valid.Int().Min(100).Max(100000),
		"starts", valid.String().Regex(plusDateRE),
		"ends", valid.String().Regex(plusDateRE),
		"bonusFrom", dateOrEmpty(),
		"bonusUntil", dateOrEmpty(),
		"active", valid.Bool().Optional(),
	)
	rt.staff("GET /gift-promos", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM gift_promos ORDER BY ends DESC, id`)
		if err != nil {
			return err
		}
		for _, p := range rows {
			is, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(initial_cents),0) c FROM gift_cards WHERE source = 'bonus' AND created_at BETWEEN ? AND ?`, str(p["starts"])+" 00:00", str(p["ends"])+" 23:59")
			if err != nil {
				return err
			}
			p["issued"] = is
		}
		return c.JSON(rows)
	})
	rt.staff("POST /gift-promos", "manager", func(c *C) error {
		b, err := c.Body(gpSchema)
		if err != nil {
			return err
		}
		if str(b["ends"]) < str(b["starts"]) {
			return bad("The end date is before the start")
		}
		if _, err := c.Run(`INSERT INTO gift_promos (name, min_cents, bonus_cents, starts, ends, bonus_from, bonus_until) VALUES (?,?,?,?,?,?,?)`, b["name"], b["minCents"], b["bonusCents"], b["starts"], b["ends"], orNil(b["bonusFrom"]), orNil(b["bonusUntil"])); err != nil {
			return err
		}
		if err := c.Audit("gift.promo", str(b["name"])); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("PUT /gift-promos/{id}", "manager", func(c *C) error {
		b, err := c.Body(gpSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE gift_promos SET name=?, min_cents=?, bonus_cents=?, starts=?, ends=?, bonus_from=?, bonus_until=?, active=COALESCE(?, active) WHERE id=?`, b["name"], b["minCents"], b["bonusCents"], b["starts"], b["ends"], orNil(b["bonusFrom"]), orNil(b["bonusUntil"]), plusActiveFlag(b), id); err != nil {
			return err
		}
		return c.OK()
	})
	rt.pub("GET /api/public/gift-promo", func(c *C) error {
		t := plusToday(c)
		p, err := c.One(`SELECT name, min_cents, bonus_cents, ends, bonus_from, bonus_until FROM gift_promos WHERE active = 1 AND starts <= ? AND ends >= ? ORDER BY bonus_cents DESC, id LIMIT 1`, t, t)
		if err != nil {
			return err
		}
		if p == nil {
			return c.JSON(nil)
		}
		return c.JSON(p)
	}, a.publicLim())

	/* ===== punch cards ===== */
	planSchema := valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(40),
		"uses", valid.Int().Min(2).Max(100),
		"priceCents", valid.Int().Min(100).Max(1000000),
		"itemIds", valid.Array(valid.Int()).Max(100).Default([]any{}),
		"categories", valid.Array(valid.String().Max(24)).Max(20).Default([]any{}),
		"validDays", valid.Int().Min(7).Max(1095).Default(365),
		"online", valid.Bool().Default(true),
		"active", valid.Bool().Optional(),
	)
	rt.staff("GET /punch-plans", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM punch_plans ORDER BY active DESC, id`)
		if err != nil {
			return err
		}
		for _, p := range rows {
			sold, err := c.N(`SELECT COUNT(*) n FROM punch_cards WHERE plan_id = ?`, p["id"])
			if err != nil {
				return err
			}
			out, err := c.N(`SELECT COALESCE(SUM(uses_left),0) n FROM punch_cards WHERE plan_id = ? AND expires_on >= ?`, p["id"], plusToday(c))
			if err != nil {
				return err
			}
			p["item_ids"], p["categories"], p["sold"], p["outstanding"] = jparse(p["item_ids"], []any{}), jparse(p["categories"], []any{}), sold, out
		}
		return c.JSON(rows)
	})
	savePlan := func(c *C, b valid.M, id int64) error {
		if len(plusVIDs(b["itemIds"])) == 0 && len(plusVStrs(b["categories"])) == 0 {
			return bad("Pick the items this card can be used for")
		}
		args := []any{b["name"], b["uses"], b["priceCents"], plusJSON(b["itemIds"]), plusJSON(b["categories"]), b["validDays"], plusB01(b["online"])}
		var err error
		if id > 0 {
			_, err = c.Run(`UPDATE punch_plans SET name=?, uses=?, price_cents=?, item_ids=?, categories=?, valid_days=?, online=?, active=COALESCE(?, active) WHERE id=?`, append(args, plusActiveFlag(b), id)...)
		} else {
			_, err = c.Run(`INSERT INTO punch_plans (name, uses, price_cents, item_ids, categories, valid_days, online) VALUES (?,?,?,?,?,?,?)`, args...)
		}
		return err
	}
	rt.staff("POST /punch-plans", "manager", func(c *C) error {
		b, err := c.Body(planSchema)
		if err != nil {
			return err
		}
		if err := savePlan(c, b, 0); err != nil {
			return err
		}
		if err := c.Audit("punch.plan", str(b["name"])); err != nil {
			return err
		}
		c.Notify("punch")
		return c.OK()
	})
	rt.staff("PUT /punch-plans/{id}", "manager", func(c *C) error {
		b, err := c.Body(planSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := savePlan(c, b, id); err != nil {
			return err
		}
		c.Notify("punch")
		return c.OK()
	})
	rt.staff("GET /customers/{id}/punches", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		out, err := c.moreCustomerPunches(id)
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	sellSchema := valid.Ordered("customerId", valid.Int(), "planId", valid.Int(), "method", valid.Enum("cash", "card", "other"))
	rt.staff("POST /punch-cards", "staff", func(c *C) error {
		b, err := c.Body(sellSchema)
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM punch_plans WHERE id = ? AND active = 1`, b["planId"])
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Plan not found")
		}
		cu, err := c.One(`SELECT id, name FROM customers WHERE id = ?`, b["customerId"])
		if err != nil {
			return err
		}
		if cu == nil {
			return notFound("Customer not found")
		}
		o, err := c.insertOrder(newOrder{Lines: []M{{"item_id": nil, "name": fmt.Sprintf("%s (%v uses)", str(p["name"]), p["uses"]), "qty": int64(1), "price_cents": p["price_cents"], "note": nil, "mods": []modOpt{}}},
			Status: "paid", Source: "staff", CustomerName: cu["name"], CreatedBy: c.U.ID})
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE orders SET paid_at = ?, payment_method = ?, customer_id = ?, prepaid = 1 WHERE id = ?`, plusNowSQL(), b["method"], cu["id"], o.ID); err != nil {
			return err
		}
		id, err := c.moreIssuePunch(cu["id"], p["id"], nil, o.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("punch.sell", fmt.Sprintf("%s to %s (%s)", str(p["name"]), str(cu["name"]), str(b["method"]))); err != nil {
			return err
		}
		c.Notify("orders")
		c.Notify("punch")
		return c.JSON(M{"ok": true, "cardId": id, "number": o.Number})
	})
	useSchema := valid.Ordered("cardId", valid.Int())
	rt.staff("POST /orders/{id}/punch", "staff", func(c *C) error {
		b, err := c.Body(useSchema)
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
		if o == nil || str(o["status"]) == "paid" || str(o["status"]) == "void" || truthy(o["prepaid"]) {
			return conflict("This order is already closed")
		}
		card, err := c.One(`SELECT c.*, p.name, p.item_ids, p.categories FROM punch_cards c JOIN punch_plans p ON p.id = c.plan_id WHERE c.id = ?`, b["cardId"])
		if err != nil {
			return err
		}
		if card == nil || i64(card["uses_left"]) <= 0 {
			return conflict("That card has no uses left")
		}
		if str(card["expires_on"]) < plusToday(c) {
			return conflict("That card expired on " + str(card["expires_on"]))
		}
		used, err := c.N(`SELECT COUNT(*) n FROM punch_uses WHERE order_id = ?`, o["id"])
		if err != nil {
			return err
		}
		lines, err := c.All(`SELECT oi.*, m.category FROM order_items oi LEFT JOIN menu_items m ON m.id = oi.item_id WHERE oi.order_id = ? ORDER BY oi.price_cents DESC, oi.id`, o["id"])
		if err != nil {
			return err
		}
		ids, cats := plusIDs(card["item_ids"]), plusStrs(card["categories"])
		units := []store.Row{}
		for _, l := range lines {
			covers := (l["item_id"] != nil && plusHasID(ids, i64(l["item_id"]))) || (truthy(l["category"]) && plusHasStr(cats, str(l["category"])))
			if !covers {
				continue
			}
			for k := int64(0); k < i64(l["qty"]); k++ {
				units = append(units, l)
			}
		}
		if used >= int64(len(units)) {
			return conflict("Nothing on this order can use the " + str(card["name"]))
		}
		pick := units[used]
		sub := i64(o["subtotal_cents"])
		disc := i64(o["discount_cents"]) + i64(pick["price_cents"])
		if disc > sub {
			disc = sub
		}
		tax := roundJS(float64(sub-disc) * plusNumber(c.S()["tax_rate"]) / 100)
		if _, err := c.Run(`UPDATE orders SET discount_cents = ?, tax_cents = ?, total_cents = ? WHERE id = ?`, disc, tax, sub-disc+tax+i64(o["fee_cents"]), o["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE punch_cards SET uses_left = uses_left - 1 WHERE id = ?`, card["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO punch_uses (card_id, order_id, item_name, cents, user_id) VALUES (?,?,?,?,?)`, card["id"], o["id"], pick["name"], pick["price_cents"], c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("punch.use", fmt.Sprintf("#%v %s", o["number"], str(pick["name"]))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.JSON(M{"item": pick["name"], "cents": pick["price_cents"], "usesLeft": i64(card["uses_left"]) - 1, "discountCents": disc, "taxCents": tax})
	})
	rt.pub("GET /api/c/punches", func(c *C) error {
		cu := c.Customer()
		plans, err := c.All(`SELECT id, name, uses, price_cents, valid_days FROM punch_plans WHERE active = 1 AND online = 1 ORDER BY price_cents, id`)
		if err != nil {
			return err
		}
		cards := []M{}
		if cu != nil {
			if cards, err = c.moreCustomerPunches(cu.ID); err != nil {
				return err
			}
		}
		pay, err := c.G("onlinePayEnabled")
		if err != nil {
			return err
		}
		return c.JSON(M{"cards": cards, "plans": plans, "canBuy": truthy(pay)})
	}, a.publicLim())
	rt.pub("POST /api/c/punch-plans/{id}/buy", func(c *C) error {
		cu := c.Customer()
		if cu == nil {
			return fail(401, "Sign in first")
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM punch_plans WHERE id = ? AND active = 1 AND online = 1`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not available")
		}
		if pay, err := c.G("onlinePayEnabled"); err != nil {
			return err
		} else if !truthy(pay) {
			return fail(503, "Online payment is not set up. Buy it in person.")
		}
		r, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('punch', ?, 'card', ?, ?)`, p["price_cents"], p["name"], plusJSON(M{"customerId": cu.ID, "planId": p["id"]}))
		if err != nil {
			return err
		}
		base := c.PublicBase()
		l := ""
		if c.Slug() != "main" {
			l = "?l=" + c.Slug()
		}
		url, err := c.G("startPay", r.LastID, M{"base": base, "lines": []M{{"name": fmt.Sprintf("%s (%v uses)", str(p["name"]), p["uses"]), "cents": p["price_cents"]}}, "successUrl": base + "/account" + l, "cancelUrl": base + "/account" + l, "email": cu.Email, "descr": p["name"]})
		if err != nil {
			return err
		}
		return c.JSON(M{"url": url})
	}, a.publicLim())

	/* ===== scheduled orders ===== */
	rt.staff("GET /scheduled-orders", "staff", func(c *C) error {
		rows, err := c.All(`SELECT o.id, o.number, o.customer_name, o.scheduled_for, o.fulfillment, o.prepaid, o.sched_pay, o.total_cents FROM orders o WHERE o.status = 'held' AND o.scheduled_for IS NOT NULL ORDER BY o.scheduled_for, o.id`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== live labor ===== */
	rt.staff("GET /labor-now", "manager", func(c *C) error {
		l, err := c.moreLaborNow()
		if err != nil {
			return err
		}
		return c.JSON(l)
	})

	/* ===== reservation timeline ===== */
	rt.staff("GET /timeline", "staff", func(c *C) error {
		s := c.S()
		day := c.Q("day")
		if !moreStampRE.MatchString(day) {
			day = plusToday(c)
		}
		tables, err := c.All(`SELECT id, label, seats, zone FROM tables ORDER BY zone NULLS FIRST, id`)
		if err != nil {
			return err
		}
		bookings, err := c.All(`SELECT b.id, b.start_local, b.party_size, b.status, b.table_id, b.notes, b.service_name, COALESCE(b.duration_minutes, ?) duration, c.name, c.phone FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE substr(b.start_local,1,10) = ? AND b.status NOT IN ('cancelled') ORDER BY b.start_local, b.id`, roundJS(plusNumOr(s["booking_duration_minutes"], 90)), day)
		if err != nil {
			return err
		}
		or := func(k, d string) string {
			if s[k] == "" {
				return d
			}
			return s[k]
		}
		return c.JSON(M{"day": day, "open": or("booking_open", "09:00"), "close": or("booking_close", "22:00"), "step": plusNum(plusNumOr(s["booking_slot_minutes"], 30)), "tables": tables, "bookings": bookings})
	})
	placeSchema := valid.Ordered(
		"tableId", valid.Int().Nullable(),
		"startLocal", valid.String().Regex(`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$`),
		"duration", valid.Int().Min(15).Max(600).Optional(),
		"force", valid.Bool().Optional(),
	)
	rt.staff("PUT /bookings/{id}/place", "staff", func(c *C) error {
		b, err := c.Body(placeSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		bk, err := c.One(`SELECT * FROM bookings WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if bk == nil {
			return notFound("Not found")
		}
		defDur := roundJS(plusNumOr(c.S()["booking_duration_minutes"], 90))
		dur := i64(b["duration"])
		if dur == 0 {
			dur = i64(bk["duration_minutes"])
		}
		if dur == 0 {
			dur = defDur
		}
		start := str(b["startLocal"])
		force := truthy(b["force"])
		if truthy(b["tableId"]) && !force {
			a0 := moreMinOf(start)
			a1 := a0 + float64(dur)
			rows, err := c.All(`SELECT b.id, b.start_local, COALESCE(b.duration_minutes, ?) d, c.name FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.table_id = ? AND b.id <> ? AND substr(b.start_local,1,10) = ? AND b.status IN ('booked','checked_in') ORDER BY b.id`, defDur, b["tableId"], bk["id"], start[:10])
			if err != nil {
				return err
			}
			for _, x := range rows {
				s1 := moreMinOf(str(x["start_local"]))
				if s1 < a1 && s1+f64(x["d"]) > a0 {
					sl := str(x["start_local"])
					if len(sl) > 11 {
						sl = sl[11:]
					}
					return conflict(fmt.Sprintf("That table is booked for %s at %s", str(x["name"]), sl))
				}
			}
			t, err := c.One(`SELECT seats, label FROM tables WHERE id = ?`, b["tableId"])
			if err != nil {
				return err
			}
			if t != nil && i64(t["seats"]) < i64(bk["party_size"]) {
				return conflict(fmt.Sprintf("Table %v seats %v, the party is %v", t["label"], t["seats"], bk["party_size"]))
			}
		}
		if _, err := c.Run(`UPDATE bookings SET table_id = ?, start_local = ?, duration_minutes = ? WHERE id = ?`, b["tableId"], start, dur, bk["id"]); err != nil {
			return err
		}
		tl := "-"
		if b["tableId"] != nil {
			tl = fmt.Sprint(b["tableId"])
		}
		if err := c.Audit("booking.place", fmt.Sprintf("#%v %s table %s", bk["id"], start, tl)); err != nil {
			return err
		}
		c.Notify("bookings")
		return c.OK()
	})

	/* ===== waste tracker ===== */
	reasons := make([]string, len(moreReasons))
	copy(reasons, moreReasons)
	wasteSchema := valid.Ordered(
		"itemId", valid.Int().Optional(),
		"ingredientId", valid.Int().Optional(),
		"qty", valid.Number().Positive().Max(10000),
		"reason", valid.Enum(reasons...),
		"note", valid.String().Trim().Max(120).Optional(),
	)
	rt.staff("POST /waste", "staff", func(c *C) error {
		b, err := c.Body(wasteSchema)
		if err != nil {
			return err
		}
		if !truthy(b["itemId"]) == !truthy(b["ingredientId"]) {
			return bad("Pick a menu item or an ingredient")
		}
		cost, err := c.moreLogWaste(b, c.U)
		if err != nil {
			return err
		}
		what := fmt.Sprintf("ingredient %v", b["ingredientId"])
		if truthy(b["itemId"]) {
			what = fmt.Sprintf("item %v", b["itemId"])
		}
		if err := c.Audit("waste.log", fmt.Sprintf("%s %s (%s)", fmtJSNum(f64(b["qty"])), what, str(b["reason"]))); err != nil {
			return err
		}
		c.Notify("waste")
		c.Notify("menu")
		return c.JSON(M{"ok": true, "costCents": cost})
	})
	rt.staff("GET /waste/options", "staff", func(c *C) error {
		items, err := c.All(`SELECT id, name, category FROM menu_items ORDER BY category, name, id`)
		if err != nil {
			return err
		}
		ings, err := c.All(`SELECT id, name, unit FROM ingredients WHERE active = 1 ORDER BY name, id`)
		if err != nil {
			return err
		}
		return c.JSON(M{"items": items, "ingredients": ings, "reasons": moreReasons})
	})
	rt.staff("GET /waste", "staff", func(c *C) error {
		days := plusNumber(c.Q("days"))
		if math.IsNaN(days) || days == 0 {
			days = 7
		}
		days = math.Min(365, math.Max(1, days))
		start, _ := plusDayBounds(addDays(plusToday(c), -int(days-1)), c.S()["timezone"])
		rows, err := c.All(`SELECT w.*, u.name by_name FROM waste_log w LEFT JOIN users u ON u.id = w.user_id WHERE w.at >= ? ORDER BY w.id DESC`, start)
		if err != nil {
			return err
		}
		sum := func(k string) []M {
			idx := map[string]M{}
			order := []M{}
			for _, r := range rows {
				key := str(r[k])
				g := idx[key]
				if g == nil {
					g = M{"key": r[k], "cents": int64(0), "qty": 0.0, "n": int64(0)}
					idx[key] = g
					order = append(order, g)
				}
				g["cents"] = i64(g["cents"]) + i64(r["cost_cents"])
				g["qty"] = f64(g["qty"]) + f64(r["qty"])
				g["n"] = i64(g["n"]) + 1
			}
			sort.SliceStable(order, func(i, j int) bool { return i64(order[i]["cents"]) > i64(order[j]["cents"]) })
			return order
		}
		sales, err := c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND status <> 'void'`, start)
		if err != nil {
			return err
		}
		var total int64
		for _, r := range rows {
			total += i64(r["cost_cents"])
		}
		var pct any
		if sales != 0 {
			pct = plusNum(float64(roundJS(float64(total)/float64(sales)*1000)) / 10)
		}
		top := sum("name")
		if len(top) > 8 {
			top = top[:8]
		}
		lim := rows
		if len(lim) > 100 {
			lim = lim[:100]
		}
		return c.JSON(M{"days": plusNum(days), "totalCents": total, "pctOfSales": pct, "byReason": sum("reason"), "top": top, "rows": lim, "reasons": moreReasons})
	})

	/* ===== labels ===== */
	shelfSchema := valid.Ordered("days", valid.Int().Min(0).Max(365).Nullable())
	rt.staff("PUT /menu/{id}/shelf", "manager", func(c *C) error {
		b, err := c.Body(shelfSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE menu_items SET shelf_days = ? WHERE id = ?`, b["days"], id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== jobs: start scheduled orders, labor alert ===== */
	a.every("more-scheduled", time.Minute, func(c *C) error {
		s := c.S()
		startAt := c.moreLocalStamp(plusNumOr(s["online_prep_minutes"], 15))
		due, err := c.All(`SELECT id, number, customer_name FROM orders WHERE status = 'held' AND scheduled_for IS NOT NULL AND scheduled_for <= ? AND (prepaid = 1 OR sched_pay = 'later') ORDER BY id`, startAt)
		if err != nil {
			return err
		}
		for _, o := range due {
			if _, err := c.Run(`UPDATE orders SET status = 'sent', sent_at = datetime('now') WHERE id = ? AND status = 'held'`, o["id"]); err != nil {
				return err
			}
			name := o["customer_name"]
			if !truthy(name) {
				name = "Scheduled order"
			}
			c.Emit("staff", "online:new", M{"number": o["number"], "name": name, "fulfillment": "scheduled"})
		}
		if len(due) > 0 {
			c.Notify("orders")
		}
		if _, err := c.Run(`UPDATE orders SET status = 'void' WHERE status = 'held' AND scheduled_for IS NOT NULL AND sched_pay = 'now' AND prepaid = 0 AND created_at < datetime('now','-2 hours')`); err != nil {
			return err
		}
		if s["labor_alerts"] == "1" {
			l, err := c.moreLaborNow()
			if err != nil {
				return err
			}
			home, _ := l["suggestHome"].([]M)
			if l["pct"] != nil && i64(l["salesCents"]) > 20000 && f64(l["pct"]) > f64(l["targetPct"])+5 && len(home) > 0 {
				first, err := c.plusOnce(fmt.Sprintf("labor:%s:%d", plusToday(c), time.Now().UTC().Hour()))
				if err != nil {
					return err
				}
				if first {
					names := []string{}
					for _, p := range home {
						names = append(names, plusFirstWord(str(p["name"])))
					}
					c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": fmt.Sprintf("%s: labor at %s%%", s["business_name"], fmtJSNum(f64(l["pct"]))), "body": fmt.Sprintf("Target is %s%%. Consider sending %s home.", fmtJSNum(f64(l["targetPct"])), strings.Join(names, " or ")), "tag": "labor", "url": "/"}, 0)
				}
			}
		}
		return nil
	})
}
