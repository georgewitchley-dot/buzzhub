package server

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of menulife.js (round 37): seasonal menu dates, the first 30 days of a new dish, health inspection results,
// dormant gift card balances, and dessert / drink / side attach rate by server.
// (The tables are created by migrations/0017_round37.sql.)

func init() { modules = append(modules, (*App).registerMenuLife) }

var menulifeMDRE = regexp.MustCompile(`^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`)

// menulifeValidMd is validMd(s): a real month-day like 10-01 (leap year, so 02-29 is allowed).
func menulifeValidMd(s string) bool { return menulifeMDRE.MatchString(s) && backbarValidDay("2024-"+s) }

// menulifeInSeason is inSeason(md, a, b): a season may wrap past the new year.
func menulifeInSeason(md, a, b string) bool {
	if a <= b {
		return md >= a && md <= b
	}
	return md >= a || md <= b
}

// menulifeNumParam is Number(req.params[name]) used as an id: nil when it is not a number.
func menulifeNumParam(c *C, name string) any {
	p := c.Param(name)
	n, ok := huddleJSNumber(p)
	if !ok || n != float64(int64(n)) {
		return nil
	}
	return int64(n)
}

/* ---------- seasonal menu ---------- */

// menulifeSeasonSweep is h.seasonSweep(): turns seasonal dishes on when their season starts and off when it ends;
// only acts when the season state changes.
func (c *C) menulifeSeasonSweep() (int, error) {
	md := opsToday(c)[5:]
	rows, err := c.All(`SELECT s.*, m.stock FROM menu_seasons s JOIN menu_items m ON m.id = s.item_id ORDER BY s.item_id`)
	if err != nil {
		return 0, err
	}
	changed := 0
	for _, s := range rows {
		want := "off"
		if menulifeInSeason(md, str(s["start_md"]), str(s["end_md"])) {
			want = "on"
		}
		if s["applied"] != nil && str(s["applied"]) == want {
			continue
		}
		active := int64(0)
		if want == "on" && (s["stock"] == nil || i64(s["stock"]) > 0) {
			active = 1
		}
		if _, err := c.Run(`UPDATE menu_items SET active = ? WHERE id = ?`, active, s["item_id"]); err != nil {
			return 0, err
		}
		if _, err := c.Run(`UPDATE menu_seasons SET applied = ?, changed_at = ? WHERE item_id = ?`, want, store.Now(), s["item_id"]); err != nil {
			return 0, err
		}
		action := "menu.season_off"
		if want == "on" {
			action = "menu.season_on"
		}
		if err := c.AuditAs(nil, action, fmt.Sprintf("item %d", i64(s["item_id"])), ""); err != nil {
			return 0, err
		}
		changed++
	}
	if changed > 0 {
		c.Notify("menu")
	}
	return changed, nil
}

func menulifeNextChange(s store.Row, today string) any {
	a, b := str(s["start_md"]), str(s["end_md"])
	now := menulifeInSeason(today[5:], a, b)
	for i := 1; i <= 366; i++ {
		d := addDays(today, i)
		if menulifeInSeason(d[5:], a, b) != now {
			return d
		}
	}
	return nil
}

/* ---------- new dish: the first 30 days ---------- */

func (c *C) menulifeLaunchView(l store.Row, today string) (M, error) {
	launched := str(l["launched_on"])
	end := addDays(launched, 29)
	to := today
	if end < today {
		to = end
	}
	days := backroomDayDiff(launched, to) + 1
	if days < 0 {
		days = 0
	}
	itemID := i64(l["item_id"])
	m, err := c.One(`SELECT id, name, category, price_cents, active FROM menu_items WHERE id = ?`, itemID)
	if err != nil {
		return nil, err
	}
	if m == nil {
		m = store.Row{"name": "(removed)", "category": "", "price_cents": int64(0), "active": int64(0)}
	}
	base := M{"id": l["id"], "itemId": itemID, "name": m["name"], "category": m["category"], "launchedOn": launched, "note": l["note"], "tastingId": l["tasting_id"],
		"targetCostPct": l["target_cost_pct"]}
	if days == 0 {
		for k, v := range (M{"daysIn": 0, "done": false, "units": 0, "salesCents": 0, "perDay": 0, "categoryPerDay": nil, "rank": nil, "of": nil, "remakes": 0,
			"remakePct": nil, "costPct": nil, "weeks": []M{}}) {
			base[k] = v
		}
		return base, nil
	}
	tz := opsTZ(c)
	start, _ := opsDayBounds(launched, tz)
	_, fin := opsDayBounds(to, tz)
	sold, err := c.All(`SELECT oi.item_id, SUM(oi.qty)::bigint q, SUM(oi.qty * oi.price_cents)::bigint c FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.status <> 'void' AND o.paid_at IS NOT NULL AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ? AND oi.price_cents > 0 GROUP BY oi.item_id`, start, fin)
	if err != nil {
		return nil, err
	}
	soldQ := map[int64]int64{}
	var mineQ, mineC int64
	for _, s := range sold {
		if s["item_id"] == nil {
			continue
		}
		id := i64(s["item_id"])
		soldQ[id] = i64(s["q"])
		if id == itemID {
			mineQ, mineC = i64(s["q"]), i64(s["c"])
		}
	}
	prows, err := c.All(`SELECT id FROM menu_items WHERE category = ? AND active = 1 AND id <> ?`, m["category"], itemID)
	if err != nil {
		return nil, err
	}
	all := []int64{}
	var peerSum int64
	for _, p := range prows {
		q := soldQ[i64(p["id"])]
		peerSum += q
		all = append(all, q)
	}
	all = append(all, mineQ)
	sort.SliceStable(all, func(i, j int) bool { return all[i] > all[j] })
	rank := 0
	for i, q := range all {
		if q == mineQ {
			rank = i + 1
			break
		}
	}
	remV, err := c.Val(`SELECT COALESCE(SUM(oi.qty),0)::bigint n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND oi.note LIKE 'REMAKE:%' AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ?`,
		itemID, start, fin)
	if err != nil {
		return nil, err
	}
	remakes := i64(remV)
	cost, err := c.Val(`SELECT SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?`, itemID)
	if err != nil {
		return nil, err
	}
	weeks := []M{}
	for w := int64(0); w*7 < days; w++ {
		a := addDays(launched, int(w*7))
		b := addDays(a, 6)
		if !(b < to) {
			b = to
		}
		as, _ := opsDayBounds(a, tz)
		_, be := opsDayBounds(b, tz)
		q, err := c.Val(`SELECT COALESCE(SUM(oi.qty),0)::bigint q FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND oi.price_cents > 0 AND o.status <> 'void' AND o.paid_at IS NOT NULL AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ?`,
			itemID, as, be)
		if err != nil {
			return nil, err
		}
		weeks = append(weeks, M{"from": a, "to": b, "units": i64(q)})
	}
	var catPerDay, remakePct, costPct any
	if len(prows) > 0 {
		catPerDay = ledgerR1(float64(peerSum) / float64(len(prows)) / float64(days))
	}
	if mineQ != 0 {
		remakePct = ledgerR1(float64(remakes*100) / float64(mineQ))
	}
	if cost != nil && i64(m["price_cents"]) != 0 {
		costPct = ledgerR1(f64(cost) * 100 / float64(i64(m["price_cents"])))
	}
	for k, v := range (M{"daysIn": days, "done": end < today, "units": mineQ, "salesCents": mineC, "perDay": ledgerR1(float64(mineQ) / float64(days)), "categoryPerDay": catPerDay,
		"rank": rank, "of": len(all), "remakes": remakes, "remakePct": remakePct, "costPct": costPct, "weeks": weeks}) {
		base[k] = v
	}
	return base, nil
}

/* ---------- health inspections ---------- */

func menulifeVSchema() *valid.ObjectS {
	return valid.Ordered("code", valid.String().Trim().Max(20).Default(""), "description", valid.String().Trim().MinMsg(1, "Describe the violation").Max(300),
		"critical", valid.Bool().Default(false), "fixBy", safetyDayField("Pick a valid fix-by date").Nullable().Optional())
}

func menulifeInspSchema() *valid.ObjectS {
	return valid.Ordered("day", safetyDayField("Pick a valid inspection date"), "agency", valid.String().Trim().MinMsg(1, "Name the agency").Max(80),
		"inspector", valid.String().Trim().Max(60).Default(""), "kind", valid.Enum("routine", "follow_up", "complaint", "opening").Default("routine"),
		"score", valid.Number().Min(0).Max(1000).Nullable().Optional(), "grade", valid.String().Trim().Max(10).Default(""),
		"result", valid.Enum("pass", "conditional", "fail"), "notes", valid.String().Trim().Max(1000).Default(""),
		"reinspectDue", safetyDayField("Pick a valid re-inspection date").Nullable().Optional(),
		"violations", valid.Array(menulifeVSchema()).Max(60).Default([]any{}))
}

func (c *C) menulifeAddViolation(iid any, v valid.M) (int64, error) {
	r, err := c.Run(`INSERT INTO health_violations (inspection_id, code, description, critical, fix_by) VALUES (?,?,?,?,?)`, iid, v["code"], v["description"], frontlineBool(v["critical"]), orNil(v["fixBy"]))
	return r.LastID, err
}

/* ---------- registration ---------- */

func (a *App) registerMenuLife(rt *router) {
	/* ================= seasonal menu ================= */
	a.G["seasonSweep"] = func(c *C, args ...any) (any, error) { return c.menulifeSeasonSweep() }
	a.every("season sweep", 10*time.Minute, func(c *C) error { _, err := c.menulifeSeasonSweep(); return err })
	rt.staff("GET /menu-seasons", "manager", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT s.*, m.name, m.category, m.active FROM menu_seasons s JOIN menu_items m ON m.id = s.item_id ORDER BY s.start_md, m.name COLLATE "C", s.item_id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, s := range rows {
			out = append(out, M{"itemId": i64(s["item_id"]), "name": s["name"], "category": s["category"], "start": s["start_md"], "end": s["end_md"],
				"inSeason": menulifeInSeason(today[5:], str(s["start_md"]), str(s["end_md"])), "active": truthy(s["active"]), "nextChange": menulifeNextChange(s, today),
				"changedAt": s["changed_at"]})
		}
		return c.JSON(out)
	})
	rt.staff("PUT /menu-seasons/{itemId}", "manager", func(c *C) error {
		var m store.Row
		if id := menulifeNumParam(c, "itemId"); id != nil {
			var err error
			if m, err = c.One(`SELECT id, name FROM menu_items WHERE id = ?`, id); err != nil {
				return err
			}
		}
		if m == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("start", valid.String().Refine(menulifeValidMd, "Pick a start like 10-01"), "end", valid.String().Refine(menulifeValidMd, "Pick an end like 11-30")))
		if err != nil {
			return err
		}
		start, end := str(b["start"]), str(b["end"])
		if start == end {
			return bad("The season has to be longer than one day")
		}
		if _, err := c.Run(`INSERT INTO menu_seasons (item_id, start_md, end_md) VALUES (?,?,?) ON CONFLICT(item_id) DO UPDATE SET start_md = excluded.start_md, end_md = excluded.end_md, applied = NULL`,
			m["id"], start, end); err != nil {
			return err
		}
		if err := c.Audit("menu.season", fmt.Sprintf("%s %s..%s", str(m["name"]), start, end)); err != nil {
			return err
		}
		if _, err := c.menulifeSeasonSweep(); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /menu-seasons/{itemId}", "manager", func(c *C) error {
		var changes int64
		if id := menulifeNumParam(c, "itemId"); id != nil {
			r, err := c.Run(`DELETE FROM menu_seasons WHERE item_id = ?`, id)
			if err != nil {
				return err
			}
			changes = r.Changes
		}
		if changes == 0 {
			return notFound("Not found")
		}
		if err := c.Audit("menu.season_clear", "item "+c.Param("itemId")); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ================= new dish: the first 30 days ================= */
	rt.staff("GET /dish-launches", "manager", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT * FROM dish_launches ORDER BY launched_on DESC, id DESC`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, l := range rows {
			v, err := c.menulifeLaunchView(l, today)
			if err != nil {
				return err
			}
			out = append(out, v)
		}
		return c.JSON(out)
	})
	rt.staff("POST /dish-launches", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("itemId", valid.Int(), "launchedOn", safetyDayField("Pick a valid launch date"), "tastingId", valid.Int().Nullable().Optional(),
			"targetCostPct", valid.Number().Min(1).Max(100).Nullable().Optional(), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		m, err := c.One(`SELECT id, name FROM menu_items WHERE id = ?`, i64(b["itemId"]))
		if err != nil {
			return err
		}
		if m == nil {
			return bad("Pick a dish")
		}
		launched := str(b["launchedOn"])
		if launched > opsToday(c) {
			return bad("That date is in the future")
		}
		if truthy(b["tastingId"]) {
			t, err := c.One(`SELECT 1 x FROM tastings WHERE id = ?`, b["tastingId"])
			if err != nil {
				return err
			}
			if t == nil {
				return bad("Pick a tasting")
			}
		}
		dup, err := c.One(`SELECT 1 x FROM dish_launches WHERE item_id = ?`, m["id"])
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("That dish is already being tracked")
		}
		r, err := c.Run(`INSERT INTO dish_launches (item_id, launched_on, tasting_id, target_cost_pct, note, created_by, at) VALUES (?,?,?,?,?,?,?)`,
			m["id"], launched, b["tastingId"], b["targetCostPct"], b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("dish.launch", fmt.Sprintf("%s %s", str(m["name"]), launched)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /dish-launches/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM dish_launches WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ================= health inspection results ================= */
	rt.staff("GET /inspections", "manager", func(c *C) error {
		today := opsToday(c)
		list, err := c.All(`SELECT i.*, u.name created_by_name FROM health_inspections i LEFT JOIN users u ON u.id = i.created_by ORDER BY i.day DESC, i.id DESC LIMIT 60`)
		if err != nil {
			return err
		}
		out := []M{}
		openN, overdueN := 0, 0
		due := ""
		var lastScore any
		type rep struct {
			code string
			ids  map[int64]bool
		}
		reps := []*rep{}
		repIdx := map[string]*rep{}
		for _, i := range list {
			vrows, err := c.All(`SELECT v.*, u.name fixed_by_name FROM health_violations v LEFT JOIN users u ON u.id = v.fixed_by WHERE v.inspection_id = ? ORDER BY v.critical DESC, v.id`, i["id"])
			if err != nil {
				return err
			}
			vs := []M{}
			open, crit := 0, 0
			for _, x := range vrows {
				v := M{}
				for k, val := range x {
					v[k] = val
				}
				v["critical"] = truthy(x["critical"])
				fixed := truthy(x["fixed_at"])
				od := !fixed && truthy(x["fix_by"]) && str(x["fix_by"]) < today
				v["overdue"] = od
				if !fixed {
					open++
					openN++
					if od {
						overdueN++
					}
				}
				if truthy(x["critical"]) {
					crit++
				}
				if code := str(x["code"]); code != "" {
					r := repIdx[code]
					if r == nil {
						r = &rep{code: code, ids: map[int64]bool{}}
						repIdx[code] = r
						reps = append(reps, r)
					}
					r.ids[i64(i["id"])] = true
				}
				vs = append(vs, v)
			}
			row := M{}
			for k, val := range i {
				row[k] = val
			}
			row["violations"] = vs
			row["open"] = open
			row["critical"] = crit
			out = append(out, row)
			if d := str(i["reinspect_due"]); d != "" && d >= today && (due == "" || d < due) {
				due = d
			}
			if lastScore == nil && i["score"] != nil {
				lastScore = i["score"]
			}
		}
		sort.SliceStable(reps, func(a, b int) bool {
			if len(reps[a].ids) != len(reps[b].ids) {
				return len(reps[a].ids) > len(reps[b].ids)
			}
			return sectionCmp(reps[a].code, reps[b].code) < 0
		})
		repeats := []M{}
		for _, r := range reps {
			if len(r.ids) > 1 {
				repeats = append(repeats, M{"code": r.code, "times": len(r.ids)})
			}
		}
		return c.JSON(M{"inspections": out, "openViolations": openN, "overdueFixes": overdueN, "nextReinspect": orNilStr(due), "lastScore": lastScore, "repeats": repeats})
	})
	rt.staff("POST /inspections", "manager", func(c *C) error {
		b, err := c.Body(menulifeInspSchema())
		if err != nil {
			return err
		}
		day := str(b["day"])
		if day > opsToday(c) {
			return bad("That date is in the future")
		}
		re := str(b["reinspectDue"])
		if re != "" && re <= day {
			return bad("The re-inspection must be after the inspection")
		}
		r, err := c.Run(`INSERT INTO health_inspections (day, agency, inspector, kind, score, grade, result, notes, reinspect_due, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			day, b["agency"], b["inspector"], b["kind"], b["score"], b["grade"], b["result"], b["notes"], orNilStr(re), c.U.ID, store.Now())
		if err != nil {
			return err
		}
		vs, _ := b["violations"].([]any)
		for _, x := range vs {
			v, _ := x.(valid.M)
			if _, err := c.menulifeAddViolation(r.LastID, v); err != nil {
				return err
			}
		}
		score := ""
		if b["score"] != nil {
			score = " " + fmtJSNum(valid.ToFloat(b["score"]))
		}
		if err := c.Audit("inspection.add", fmt.Sprintf("%s %s %s%s", day, str(b["agency"]), str(b["result"]), score)); err != nil {
			return err
		}
		c.Notify("inspections")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /inspections/{id}/violations", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.One(`SELECT id FROM health_inspections WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if i == nil {
			return notFound("Not found")
		}
		v, err := c.Body(menulifeVSchema())
		if err != nil {
			return err
		}
		vid, err := c.menulifeAddViolation(i["id"], v)
		if err != nil {
			return err
		}
		c.Notify("inspections")
		return c.JSON(M{"id": vid})
	})
	rt.staff("POST /inspection-violations/{id}/fix", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		v, err := c.One(`SELECT * FROM health_violations WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if v == nil {
			return notFound("Not found")
		}
		if truthy(v["fixed_at"]) {
			return conflict("Already fixed")
		}
		b, err := c.Body(valid.Ordered("note", valid.String().Trim().MinMsg(1, "Say what was done").Max(300)))
		if err != nil {
			return err
		}
		note := str(b["note"])
		if _, err := c.Run(`UPDATE health_violations SET fixed_at = ?, fixed_by = ?, fix_note = ? WHERE id = ?`, store.Now(), c.U.ID, note, v["id"]); err != nil {
			return err
		}
		code := str(v["code"])
		if code == "" {
			code = "#" + strconv.FormatInt(i64(v["id"]), 10)
		}
		if err := c.Audit("inspection.fix", fmt.Sprintf("%s: %s", code, note)); err != nil {
			return err
		}
		c.Notify("inspections")
		return c.OK()
	})
	rt.staff("DELETE /inspections/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.One(`SELECT * FROM health_inspections WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if i == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`DELETE FROM health_violations WHERE inspection_id = ?`, i["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM health_inspections WHERE id = ?`, i["id"]); err != nil {
			return err
		}
		if err := c.Audit("inspection.delete", fmt.Sprintf("%s %s", str(i["day"]), str(i["agency"]))); err != nil {
			return err
		}
		c.Notify("inspections")
		return c.OK()
	})

	/* ================= dormant gift cards ================= */
	rt.staff("GET /gift-cards/dormant", "manager", func(c *C) error {
		days := int64(365)
		if qs := c.R.URL.Query()["days"]; len(qs) == 1 {
			if n, ok := huddleJSNumber(qs[0]); ok && n == float64(int64(n)) && n >= 30 && n <= 3650 {
				days = int64(n)
			}
		}
		today := opsToday(c)
		cards, err := c.All(`SELECT c.id, c.code, c.initial_cents, c.balance_cents, c.name, c.created_at,
        GREATEST(COALESCE((SELECT MAX(t.at COLLATE "C") FROM gift_txns t WHERE t.card_id = c.id), c.created_at) COLLATE "C", c.created_at COLLATE "C") last_at
      FROM gift_cards c WHERE c.status = 'active' AND c.balance_cents > 0 ORDER BY c.id`)
		if err != nil {
			return err
		}
		type card struct {
			row  store.Row
			idle int64
		}
		rows := []card{}
		var outstanding int64
		for _, r := range cards {
			la := str(r["last_at"])
			if len(la) > 10 {
				la = la[:10]
			}
			idle := backroomDayDiff(la, today)
			if idle < 0 {
				idle = 0
			}
			rows = append(rows, card{r, idle})
			outstanding += i64(r["balance_cents"])
		}
		bks := []struct {
			a, b  int64
			label string
		}{{0, 180, "Used in the last 6 months"}, {181, 365, "6 to 12 months"}, {366, 730, "1 to 2 years"}, {731, 1e9, "Over 2 years"}}
		buckets := []M{}
		for _, bk := range bks {
			n, bal := 0, int64(0)
			for _, r := range rows {
				if r.idle >= bk.a && r.idle <= bk.b {
					n++
					bal += i64(r.row["balance_cents"])
				}
			}
			buckets = append(buckets, M{"label": bk.label, "cards": n, "balanceCents": bal})
		}
		dorm := []card{}
		for _, r := range rows {
			if r.idle >= days {
				dorm = append(dorm, r)
			}
		}
		sort.SliceStable(dorm, func(i, j int) bool {
			a, b := dorm[i], dorm[j]
			if a.idle != b.idle {
				return a.idle > b.idle
			}
			if ab, bb := i64(a.row["balance_cents"]), i64(b.row["balance_cents"]); ab != bb {
				return ab > bb
			}
			return i64(a.row["id"]) < i64(b.row["id"])
		})
		dormant := []M{}
		var dormC int64
		for _, r := range dorm {
			code := []rune(str(r.row["code"]))
			if len(code) > 4 {
				code = code[len(code)-4:]
			}
			dormC += i64(r.row["balance_cents"])
			dormant = append(dormant, M{"id": r.row["id"], "code": "•••• " + string(code), "name": r.row["name"], "initialCents": i64(r.row["initial_cents"]),
				"balanceCents": i64(r.row["balance_cents"]), "issued": r.row["created_at"], "lastUsed": r.row["last_at"], "idleDays": r.idle})
		}
		if len(dormant) > 200 {
			dormant = dormant[:200]
		}
		return c.JSON(M{"days": days, "outstandingCents": outstanding, "cards": len(rows), "dormantCents": dormC, "buckets": buckets, "dormant": dormant})
	})

	/* ================= attach rate by server ================= */
	rt.staff("GET /attach-rate", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(28)
		lines, err := c.All(`SELECT o.id order_id, o.created_by, u.name, m.category FROM orders o JOIN users u ON u.id = o.created_by JOIN order_items oi ON oi.order_id = o.id JOIN menu_items m ON m.id = oi.item_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ? AND oi.price_cents > 0 ORDER BY o.id, oi.id`, start, end)
		if err != nil {
			return err
		}
		type check struct {
			uid  int64
			name string
			cats []string
			has  map[string]bool
		}
		checks := []*check{}
		byOrder := map[int64]*check{}
		for _, l := range lines {
			oid := i64(l["order_id"])
			ch := byOrder[oid]
			if ch == nil {
				ch = &check{uid: i64(l["created_by"]), name: str(l["name"]), has: map[string]bool{}}
				byOrder[oid] = ch
				checks = append(checks, ch)
			}
			cat := str(l["category"])
			if !ch.has[cat] {
				ch.has[cat] = true
				ch.cats = append(ch.cats, cat)
			}
		}
		catOrder := []string{}
		catCount := map[string]int64{}
		for _, ch := range checks {
			for _, k := range ch.cats {
				if _, ok := catCount[k]; !ok {
					catOrder = append(catOrder, k)
				}
				catCount[k]++
			}
		}
		total := int64(len(checks))
		sort.SliceStable(catOrder, func(i, j int) bool {
			a, b := catOrder[i], catOrder[j]
			if catCount[a] != catCount[b] {
				return catCount[a] > catCount[b]
			}
			return sectionCmp(a, b) < 0
		})
		categories := []M{}
		for _, k := range catOrder {
			pct := 0.0
			if total != 0 {
				pct = ledgerR1(float64(catCount[k]*100) / float64(total))
			}
			categories = append(categories, M{"name": k, "checks": catCount[k], "pct": pct})
		}
		type srv struct {
			uid    int64
			name   string
			checks int64
			counts map[string]int64
		}
		srvs := []*srv{}
		byUID := map[int64]*srv{}
		for _, ch := range checks {
			s := byUID[ch.uid]
			if s == nil {
				s = &srv{uid: ch.uid, name: ch.name, counts: map[string]int64{}}
				byUID[ch.uid] = s
				srvs = append(srvs, s)
			}
			s.checks++
			for _, k := range ch.cats {
				s.counts[k]++
			}
		}
		sort.SliceStable(srvs, func(i, j int) bool {
			if srvs[i].checks != srvs[j].checks {
				return srvs[i].checks > srvs[j].checks
			}
			return sectionCmp(srvs[i].name, srvs[j].name) < 0
		})
		servers := []M{}
		for _, s := range srvs {
			rates := M{}
			for _, k := range catOrder {
				rates[k] = ledgerR1(float64(s.counts[k]*100) / float64(s.checks))
			}
			servers = append(servers, M{"userId": s.uid, "name": s.name, "checks": s.checks, "rates": rates})
		}
		return c.JSON(M{"from": from, "to": to, "checks": total, "categories": categories, "servers": servers})
	})
}
