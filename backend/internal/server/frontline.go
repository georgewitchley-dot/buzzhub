package server

import (
	"errors"
	"fmt"
	"sort"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of frontline.js (round 37): walkouts, server cash-out, overtime pre-approval, employee discount with a monthly
// cap, and catering equipment lent to customers.
// (The tables are created by migrations/0017_round37.sql.)

func init() {
	modules = append(modules, (*App).registerFrontline)
	// frontline.js wraps h.punchGuard after crew.js has set it; the Go files register in file name order,
	// so the wrap runs once every module is in.
	afterModules = append(afterModules, (*App).frontlineWrapPunchGuard)
}

// frontlineTellMgrs is tellMgrs(title, body, url): a push to managers and owners.
func (c *C) frontlineTellMgrs(title, body, url string) {
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.safetyBiz() + ": " + title, "body": body, "tag": url, "url": url}, 0)
}

/* ---------- walkouts ---------- */

type frontlineGroup struct {
	label        string
	count, lostC int64
}

func frontlineGroups(list []store.Row, key func(store.Row) string) []M {
	order := []*frontlineGroup{}
	idx := map[string]*frontlineGroup{}
	for _, w := range list {
		k := key(w)
		g := idx[k]
		if g == nil {
			g = &frontlineGroup{label: k}
			idx[k] = g
			order = append(order, g)
		}
		g.count++
		g.lostC += i64(w["amount_cents"]) - i64(w["recovered_cents"])
	}
	sort.SliceStable(order, func(i, j int) bool {
		a, b := order[i], order[j]
		if a.count != b.count {
			return a.count > b.count
		}
		if a.lostC != b.lostC {
			return a.lostC > b.lostC
		}
		return sectionCmp(a.label, b.label) < 0
	})
	out := []M{}
	for _, g := range order {
		out = append(out, M{"label": g.label, "count": g.count, "lostCents": g.lostC})
	}
	return out
}

func (c *C) frontlineWalkout() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	w, err := c.One(`SELECT * FROM walkouts WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if w == nil {
		return nil, notFound("Not found")
	}
	return w, nil
}

/* ---------- server cash-out ---------- */

func (c *C) frontlineServerDay(day string) ([]M, error) {
	start, end := opsDayBounds(day, opsTZ(c))
	rows, err := c.All(`SELECT DISTINCT o.created_by uid, u.name FROM orders o JOIN users u ON u.id = o.created_by
      WHERE o.paid_at COLLATE "C" >= ? AND o.paid_at COLLATE "C" < ? AND o.status <> 'void' AND o.driver_id IS NULL`, start, end)
	if err != nil {
		return nil, err
	}
	srows, err := c.All(`SELECT s.*, u.name settled_by_name FROM server_settles s LEFT JOIN users u ON u.id = s.settled_by WHERE s.day = ?`, day)
	if err != nil {
		return nil, err
	}
	settles := map[int64]store.Row{}
	for _, s := range srows {
		settles[i64(s["user_id"])] = s
	}
	sort.SliceStable(rows, func(i, j int) bool {
		if d := sectionCmp(str(rows[i]["name"]), str(rows[j]["name"])); d != 0 {
			return d < 0
		}
		return i64(rows[i]["uid"]) < i64(rows[j]["uid"])
	})
	out := []M{}
	for _, r := range rows {
		co, err := c.stationCheckout(r["uid"], day)
		if err != nil {
			return nil, err
		}
		var settled any
		if s := settles[i64(r["uid"])]; s != nil {
			settled = M{"id": s["id"], "countedCents": s["counted_cents"], "expectedCents": s["expected_cents"], "overShortCents": s["over_short_cents"], "note": s["note"],
				"by": s["settled_by_name"], "at": s["at"]}
		}
		out = append(out, M{"userId": i64(r["uid"]), "name": r["name"], "checks": i64(co["checks"]), "cashCents": i64(co["cashCollectedCents"]),
			"cashTipsCents": i64(co["cashTipsCents"]), "cardTipsCents": i64(co["cardTipsCents"]), "expectedCents": i64(co["dueToHouseCents"]), "settled": settled})
	}
	return out, nil
}

// frontlineDayQ is dayQ(q): a valid day or today, never in the future.
func (c *C) frontlineDayQ(d string, ok bool) (string, error) {
	today := opsToday(c)
	if !ok || !backbarValidDay(d) {
		d = today
	}
	if d > today {
		return "", bad("That date is in the future")
	}
	return d, nil
}

/* ---------- overtime pre-approval ---------- */

// frontlineWrapPunchGuard: an approved request for today lets the clock-in overtime guard (crew) through without a
// manager PIN.
func (a *App) frontlineWrapPunchGuard() {
	guard := a.G["punchGuard"]
	if guard == nil {
		return
	}
	a.G["punchGuard"] = func(c *C, args ...any) (any, error) {
		p := crewMap(args[0])
		user := crewUser(p["user"])
		action := str(p["action"])
		if user != nil && (action == "in" || action == "auto") && crewUser(p["approvedBy"]) == nil && !truthy(p["managerPin"]) {
			pre, err := c.One(`SELECT r.*, u.name decided_name FROM ot_requests r LEFT JOIN users u ON u.id = r.decided_by WHERE r.user_id = ? AND r.day = ? AND r.status = 'approved' ORDER BY r.id DESC LIMIT 1`,
				user.ID, opsToday(c))
			if err != nil {
				return nil, err
			}
			if pre != nil {
				res, gerr := guard(c, args...)
				if gerr == nil {
					return res, nil
				}
				var he *HTTPError
				if !errors.As(gerr, &he) || he.Extra == nil || he.Extra["needsManager"] != true || !truthy(he.Extra["overtime"]) {
					return nil, gerr
				}
				by := "a manager"
				if truthy(pre["decided_name"]) {
					by = str(pre["decided_name"])
				}
				if str(p["where"]) != "check" {
					if _, err := c.Run(`UPDATE ot_requests SET used_at = COALESCE(used_at, ?) WHERE id = ?`, store.Now(), pre["id"]); err != nil {
						return nil, err
					}
					ot := crewMap(he.Extra["overtime"])
					if err := c.AuditAs(user, "overtime.preapproved", fmt.Sprintf("%s: %s h, approved ahead by %s", user.Name, fmtJSNum(f64(ot["projected"])), by), str(p["ip"])); err != nil {
						return nil, err
					}
				}
				return M{"approvedBy": by, "preApproved": true}, nil
			}
		}
		return guard(c, args...)
	}
}

/* ---------- employee discount ---------- */

func (c *C) frontlineMonthStart() string {
	start, _ := opsDayBounds(opsToday(c)[:8]+"01", opsTZ(c))
	return start
}

func (c *C) frontlineUsedBy(uid int64) (int64, error) {
	v, err := c.Val(`SELECT COALESCE(SUM(cents),0)::bigint c FROM employee_discounts WHERE user_id = ? AND at >= ?`, uid, c.frontlineMonthStart())
	return i64(v), err
}

/* ---------- catering gear ---------- */

func frontlineGearSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(60), "qty", valid.Int().Min(1).Max(1000),
		"depositCents", valid.Int().Min(0).Max(1_000_000).Default(0), "active", valid.Bool().Default(true))
}

func (c *C) frontlineOutQty(gid any) (int64, error) {
	v, err := c.Val(`SELECT COALESCE(SUM(qty),0)::bigint n FROM cater_loans WHERE gear_id = ? AND returned_at IS NULL`, gid)
	return i64(v), err
}

func frontlineBool(b any) int64 {
	if b == true {
		return 1
	}
	return 0
}

func (a *App) registerFrontline(rt *router) {
	/* ================= walkouts ================= */
	rt.staff("POST /walkouts", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("orderId", valid.Int().Nullable().Optional(), "amountCents", valid.Int().Min(1).Max(10_000_000).Optional(),
			"serverId", valid.Int().Nullable().Optional(), "tableLabel", valid.String().Trim().Max(20).Default(""), "description", valid.String().Trim().Max(300).Default(""),
			"cameraRef", valid.String().Trim().Max(80).Default(""), "policeRef", valid.String().Trim().Max(40).Default("")))
		if err != nil {
			return err
		}
		var amount int64
		if b["amountCents"] != nil {
			amount = i64(b["amountCents"])
		}
		table, zone, server, when := str(b["tableLabel"]), "", b["serverId"], store.Now()
		var order store.Row
		if truthy(b["orderId"]) {
			o, err := c.One(`SELECT o.*, t.label t_label, t.zone t_zone FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?`, b["orderId"])
			if err != nil {
				return err
			}
			if o == nil {
				return notFound("Order not found")
			}
			if truthy(o["paid_at"]) || str(o["status"]) == "paid" {
				return conflict("That order is paid")
			}
			if str(o["status"]) == "void" {
				return conflict("That order is void")
			}
			dup, err := c.One(`SELECT 1 x FROM walkouts WHERE order_id = ?`, o["id"])
			if err != nil {
				return err
			}
			if dup != nil {
				return conflict("That walkout is already logged")
			}
			amount = i64(o["subtotal_cents"]) - i64(o["discount_cents"]) + i64(o["tax_cents"]) + i64(o["fee_cents"]) - i64(o["gift_cents"])
			if truthy(o["t_label"]) {
				table = str(o["t_label"])
			}
			zone = str(o["t_zone"])
			if o["created_by"] != nil {
				server = o["created_by"]
			}
			order = o
		} else if amount == 0 {
			return bad("Pick the order, or enter the amount")
		} else if table != "" {
			z, err := c.One(`SELECT zone FROM tables WHERE label = ? ORDER BY id LIMIT 1`, table)
			if err != nil {
				return err
			}
			if z != nil {
				zone = str(z["zone"])
			}
		}
		if truthy(server) {
			u, err := c.One(`SELECT 1 x FROM users WHERE id = ?`, server)
			if err != nil {
				return err
			}
			if u == nil {
				return bad("Pick a server")
			}
		}
		if order != nil {
			if _, err := c.Run(`UPDATE orders SET status = 'void' WHERE id = ?`, order["id"]); err != nil {
				return err
			}
			if _, err := c.Run(`INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, approved_by, at) VALUES (?,?,?,?,?,?,?,?)`,
				"void", order["id"], order["total_cents"], "other", "Walkout", c.U.ID, nil, when); err != nil {
				return err
			}
		}
		r, err := c.Run(`INSERT INTO walkouts (order_id, amount_cents, table_label, zone, server_id, happened_at, description, camera_ref, police_ref, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			b["orderId"], amount, table, zone, server, when, b["description"], b["cameraRef"], b["policeRef"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		what := table
		if what == "" {
			what = "no table"
		}
		if err := c.Audit("walkout.log", fmt.Sprintf("%s %s", what, backroomMoney(amount))); err != nil {
			return err
		}
		who := "A guest"
		if table != "" {
			who = "Table " + table
		}
		c.frontlineTellMgrs("walkout", fmt.Sprintf("%s left without paying %s.", who, backroomMoney(amount)), "/walkouts")
		c.Notify("orders")
		return c.JSON(M{"id": r.LastID, "amountCents": amount})
	})
	rt.staff("POST /walkouts/{id}/recovered", "manager", func(c *C) error {
		w, err := c.frontlineWalkout()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("cents", valid.Int().Min(0).Max(10_000_000)))
		if err != nil {
			return err
		}
		cents := i64(b["cents"])
		if cents > i64(w["amount_cents"]) {
			return bad("That is more than the walkout")
		}
		if _, err := c.Run(`UPDATE walkouts SET recovered_cents = ? WHERE id = ?`, cents, w["id"]); err != nil {
			return err
		}
		if err := c.Audit("walkout.recovered", fmt.Sprintf("#%d %s", i64(w["id"]), backroomMoney(cents))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})
	rt.staff("DELETE /walkouts/{id}", "manager", func(c *C) error {
		w, err := c.frontlineWalkout()
		if err != nil {
			return err
		}
		if truthy(w["order_id"]) {
			return conflict("This walkout closed an order. Keep it for the record.")
		}
		if _, err := c.Run(`DELETE FROM walkouts WHERE id = ?`, w["id"]); err != nil {
			return err
		}
		if err := c.Audit("walkout.delete", fmt.Sprintf("#%d", i64(w["id"]))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})
	rt.staff("GET /walkouts", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(90)
		list, err := c.All(`SELECT w.*, u.name server FROM walkouts w LEFT JOIN users u ON u.id = w.server_id WHERE w.happened_at >= ? AND w.happened_at < ? ORDER BY w.happened_at DESC, w.id DESC`, start, end)
		if err != nil {
			return err
		}
		tz := opsTZ(c)
		hours := map[int]int64{}
		var amt, rec int64
		for _, w := range list {
			hours[opsLocalHour(str(w["happened_at"]), tz)%24]++
			amt += i64(w["amount_cents"])
			rec += i64(w["recovered_cents"])
		}
		hrs := []int{}
		for h := range hours {
			hrs = append(hrs, h)
		}
		sort.Ints(hrs)
		byHour := []M{}
		for _, h := range hrs {
			byHour = append(byHour, M{"hour": h, "count": hours[h]})
		}
		walkouts := []store.Row{}
		walkouts = append(walkouts, list...)
		return c.JSON(M{"from": from, "to": to, "walkouts": walkouts, "totals": M{"count": len(list), "amountCents": amt, "recoveredCents": rec},
			"byServer": frontlineGroups(list, func(w store.Row) string {
				if truthy(w["server"]) {
					return str(w["server"])
				}
				return "Unknown"
			}),
			"byZone": frontlineGroups(list, func(w store.Row) string {
				if truthy(w["zone"]) {
					return str(w["zone"])
				}
				return "No section"
			}),
			"byHour": byHour})
	})

	/* ================= server cash-out ================= */
	rt.staff("GET /server-cashout", "manager", func(c *C) error {
		q, ok := sectionQDay(c, "day")
		day, err := c.frontlineDayQ(q, ok)
		if err != nil {
			return err
		}
		list, err := c.frontlineServerDay(day)
		if err != nil {
			return err
		}
		var cash, card, exp, over int64
		open := 0
		for _, s := range list {
			cash += i64(s["cashCents"])
			card += i64(s["cardTipsCents"])
			exp += i64(s["expectedCents"])
			if s["settled"] == nil {
				open++
			} else {
				over += i64(s["settled"].(M)["overShortCents"])
			}
		}
		return c.JSON(M{"day": day, "servers": list, "totals": M{"cashCents": cash, "cardTipsCents": card, "expectedCents": exp, "open": open, "overShortCents": over}})
	})
	rt.staff("POST /server-cashout/settle", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("userId", valid.Int(), "day", safetyDayField("Pick a valid date").Optional(), "countedCents", valid.Int().Min(-10_000_000).Max(10_000_000),
			"note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		day, err := c.frontlineDayQ(str(b["day"]), b["day"] != nil)
		if err != nil {
			return err
		}
		if err := c.assertOpen(day); err != nil { // round 62: closed months
			return err
		}
		list, err := c.frontlineServerDay(day)
		if err != nil {
			return err
		}
		uid := i64(b["userId"])
		var s M
		for _, x := range list {
			if i64(x["userId"]) == uid {
				s = x
				break
			}
		}
		if s == nil {
			return notFound("That server closed no checks that day")
		}
		if s["settled"] != nil {
			return conflict("That server is already cashed out for the day")
		}
		counted, expected := i64(b["countedCents"]), i64(s["expectedCents"])
		over := counted - expected
		note := str(b["note"])
		if over != 0 && note == "" {
			word := "short"
			if over > 0 {
				word = "over"
			}
			abs := over
			if abs < 0 {
				abs = -abs
			}
			return bad(fmt.Sprintf("The count is %s by %s. Add a note.", word, backroomMoney(abs)))
		}
		r, err := c.Run(`INSERT INTO server_settles (day, user_id, cash_cents, cash_tips_cents, card_tips_cents, expected_cents, counted_cents, over_short_cents, note, settled_by, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			day, uid, s["cashCents"], s["cashTipsCents"], s["cardTipsCents"], expected, counted, over, note, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("server.cashout", fmt.Sprintf("%s %s: %s vs %s", str(s["name"]), day, backroomMoney(counted), backroomMoney(expected))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.JSON(M{"id": r.LastID, "overShortCents": over})
	})
	rt.staff("DELETE /server-cashout/settle/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT * FROM server_settles WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if s == nil {
			return notFound("Not found")
		}
		if err := c.assertOpen(str(s["day"])); err != nil { // round 62: closed months
			return err
		}
		if _, err := c.Run(`DELETE FROM server_settles WHERE id = ?`, s["id"]); err != nil {
			return err
		}
		if err := c.Audit("server.cashout_undo", fmt.Sprintf("user %d %s", i64(s["user_id"]), str(s["day"]))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})

	/* ================= overtime pre-approval ================= */
	rt.staff("POST /me/ot-requests", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("day", safetyDayField("Pick a valid date"), "hours", valid.Number().Min(0.25).Max(16),
			"reason", valid.String().Trim().MinMsg(1, "Say why").Max(200)))
		if err != nil {
			return err
		}
		day, hours, reason := str(b["day"]), valid.ToFloat(b["hours"]), str(b["reason"])
		today := opsToday(c)
		if day < today {
			return bad("Pick today or a later day")
		}
		if day > addDays(today, 30) {
			return bad("Ask at most 30 days ahead")
		}
		dup, err := c.One(`SELECT 1 x FROM ot_requests WHERE user_id = ? AND day = ? AND status IN ('pending','approved')`, c.U.ID, day)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("You already asked for that day")
		}
		r, err := c.Run(`INSERT INTO ot_requests (user_id, day, hours, reason, at) VALUES (?,?,?,?,?)`, c.U.ID, day, hours, reason, store.Now())
		if err != nil {
			return err
		}
		h := fmtJSNum(hours)
		if err := c.Audit("overtime.request", fmt.Sprintf("%s +%sh", day, h)); err != nil {
			return err
		}
		c.frontlineTellMgrs("overtime request", fmt.Sprintf("%s asks to work %s extra hours on %s: %s", c.U.Name, h, day, reason), "/overtime-requests")
		c.Notify("shifts")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("GET /me/ot-requests", "staff", func(c *C) error {
		rows, err := c.All(`SELECT r.*, u.name decided_by_name FROM ot_requests r LEFT JOIN users u ON u.id = r.decided_by WHERE r.user_id = ? AND r.day >= ? ORDER BY r.day, r.id`,
			c.U.ID, addDays(opsToday(c), -14))
		if err != nil {
			return err
		}
		return c.JSON(append([]store.Row{}, rows...))
	})
	rt.staff("DELETE /me/ot-requests/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`UPDATE ot_requests SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status IN ('pending','approved') AND used_at IS NULL`, id, c.U.ID)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return conflict("Nothing to cancel")
		}
		c.Notify("shifts")
		return c.OK()
	})
	rt.staff("GET /ot-requests", "manager", func(c *C) error {
		rows, err := c.All(`SELECT r.*, u.name, d.name decided_by_name FROM ot_requests r JOIN users u ON u.id = r.user_id LEFT JOIN users d ON d.id = r.decided_by
      WHERE r.status = 'pending' OR r.day >= ? ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.day, r.id LIMIT 200`, addDays(opsToday(c), -14))
		if err != nil {
			return err
		}
		return c.JSON(M{"otGuard": c.S()["ot_guard"] == "1", "requests": append([]store.Row{}, rows...)})
	})
	rt.staff("POST /ot-requests/{id}/decide", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("approve", valid.Bool()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT r.*, u.name FROM ot_requests r JOIN users u ON u.id = r.user_id WHERE r.id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		if str(r["status"]) != "pending" {
			return conflict("Already decided")
		}
		if i64(r["user_id"]) == c.U.ID && c.U.Role != "owner" {
			return forbidden("Another manager has to decide your own request")
		}
		approve := b["approve"] == true
		status, action, word := "declined", "overtime.decline", "declined"
		if approve {
			status, action, word = "approved", "overtime.preapprove", "approved"
		}
		if _, err := c.Run(`UPDATE ot_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?`, status, c.U.ID, store.Now(), r["id"]); err != nil {
			return err
		}
		h := fmtJSNum(f64(r["hours"]))
		if err := c.Audit(action, fmt.Sprintf("%s %s +%sh", str(r["name"]), str(r["day"]), h)); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Overtime " + word,
			"body": fmt.Sprintf("%s %s your %s extra hours on %s.", c.U.Name, word, h, str(r["day"])), "tag": "team", "url": "/my-shifts"}, i64(r["user_id"]))
		c.Notify("shifts")
		return c.OK()
	})

	/* ================= employee discount ================= */
	rt.staff("POST /orders/{id}/employee-discount", "staff", func(c *C) error {
		s := c.S()
		pct := int64(sideworkNumOr(s["employee_discount_pct"], 0))
		capC := int64(sideworkNumOr(s["employee_discount_cap_cents"], 0))
		if pct == 0 {
			return conflict("The employee discount is off. Turn it on in Settings.")
		}
		b, err := c.Body(valid.Ordered("pin", valid.String().RegexMsg(`^\d{4,8}$`, "Enter the PIN of the person it is for")))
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
		if str(o["status"]) == "void" {
			return conflict("That order is void")
		}
		if truthy(o["paid_at"]) {
			return conflict("That order is paid")
		}
		dup, err := c.One(`SELECT 1 x FROM employee_discounts WHERE order_id = ?`, o["id"])
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("This order already has an employee discount")
		}
		if err := c.assertOpenOrder(o); err != nil { // round 62: closed months
			return err
		}
		who, _, err := auth.FindUserByPin(c.Ctx, c.Tx, str(b["pin"]))
		if err != nil {
			return err
		}
		if who == nil {
			return fail(401, "Wrong PIN")
		}
		subV, err := c.Val(`SELECT COALESCE(SUM(qty * price_cents),0)::bigint c FROM order_items WHERE order_id = ?`, o["id"])
		if err != nil {
			return err
		}
		sub := i64(subV)
		had := i64(o["discount_cents"])
		if had > sub {
			had = sub
		}
		room := sub - had
		if room <= 0 {
			return conflict("Nothing left to discount")
		}
		amount := roundJS(float64(room*pct) / 100)
		if capC != 0 {
			used, err := c.frontlineUsedBy(who.ID)
			if err != nil {
				return err
			}
			left := capC - used
			if left < 0 {
				left = 0
			}
			if left == 0 {
				return conflict(fmt.Sprintf("%s has used their %s employee discount for this month", who.Name, backroomMoney(capC)))
			}
			if left < amount {
				amount = left
			}
		}
		disc := had + amount
		var tax int64
		if !truthy(o["tax_exempt"]) {
			rate, _ := jsNumber(s["tax_rate"])
			tax = roundJS(float64(sub-disc) * rate / 100)
		}
		total := sub - disc + tax + i64(o["fee_cents"])
		if _, err := c.Run(`UPDATE orders SET subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ? WHERE id = ?`, sub, disc, tax, total, o["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO employee_discounts (order_id, user_id, cents, rung_by, at) VALUES (?,?,?,?,?)`, o["id"], who.ID, amount, c.U.ID, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("order.employee_discount", fmt.Sprintf("#%d %s %s", i64(o["number"]), who.Name, backroomMoney(amount))); err != nil {
			return err
		}
		c.Notify("orders")
		var leftC any
		if capC != 0 {
			used, err := c.frontlineUsedBy(who.ID)
			if err != nil {
				return err
			}
			l := capC - used
			if l < 0 {
				l = 0
			}
			leftC = l
		}
		return c.JSON(M{"ok": true, "name": who.Name, "discountCents": amount, "totalCents": total, "leftCents": leftC})
	})
	rt.staff("GET /employee-discounts", "manager", func(c *C) error {
		s := c.S()
		capC := int64(sideworkNumOr(s["employee_discount_cap_cents"], 0))
		rows, err := c.All(`SELECT d.user_id, u.name, COUNT(*) n, SUM(d.cents)::bigint c FROM employee_discounts d JOIN users u ON u.id = d.user_id WHERE d.at >= ? GROUP BY d.user_id, u.name ORDER BY c DESC, u.name COLLATE "C"`,
			c.frontlineMonthStart())
		if err != nil {
			return err
		}
		recent, err := c.All(`SELECT d.order_id, o.number, d.cents, d.at, u.name, r.name rung_by_name FROM employee_discounts d JOIN users u ON u.id = d.user_id LEFT JOIN users r ON r.id = d.rung_by
      LEFT JOIN orders o ON o.id = d.order_id ORDER BY d.at DESC, d.order_id DESC LIMIT 30`)
		if err != nil {
			return err
		}
		people := []M{}
		var tot int64
		for _, r := range rows {
			used := i64(r["c"])
			tot += used
			var left any
			if capC != 0 {
				l := capC - used
				if l < 0 {
					l = 0
				}
				left = l
			}
			people = append(people, M{"userId": i64(r["user_id"]), "name": r["name"], "orders": i64(r["n"]), "usedCents": used, "leftCents": left})
		}
		return c.JSON(M{"pct": int64(sideworkNumOr(s["employee_discount_pct"], 0)), "capCents": capC, "month": opsToday(c)[:7], "people": people, "totalCents": tot,
			"recent": append([]store.Row{}, recent...)})
	})

	/* ================= catering equipment loans ================= */
	rt.staff("GET /cater-gear", "manager", func(c *C) error {
		today := opsToday(c)
		grows, err := c.All(`SELECT * FROM cater_gear ORDER BY active DESC, name, id`)
		if err != nil {
			return err
		}
		gear := []M{}
		for _, g := range grows {
			out, err := c.frontlineOutQty(g["id"])
			if err != nil {
				return err
			}
			gear = append(gear, M{"id": g["id"], "name": g["name"], "qty": i64(g["qty"]), "depositCents": i64(g["deposit_cents"]), "active": truthy(g["active"]), "out": out,
				"available": i64(g["qty"]) - out})
		}
		since, _ := opsDayBounds(addDays(today, -30), opsTZ(c))
		lrows, err := c.All(`SELECT l.*, g.name gear FROM cater_loans l JOIN cater_gear g ON g.id = l.gear_id WHERE l.returned_at IS NULL OR l.returned_at >= ? ORDER BY l.returned_at IS NOT NULL, l.due_date, l.id`, since)
		if err != nil {
			return err
		}
		loans := []store.Row{}
		overdue := 0
		var held int64
		for _, l := range lrows {
			od := !truthy(l["returned_at"]) && str(l["due_date"]) < today
			l["overdue"] = od
			if od {
				overdue++
			}
			if !truthy(l["returned_at"]) {
				held += i64(l["deposit_cents"])
			}
			loans = append(loans, l)
		}
		return c.JSON(M{"gear": gear, "loans": loans, "overdue": overdue, "depositsHeldCents": held})
	})
	rt.staff("POST /cater-gear", "manager", func(c *C) error {
		b, err := c.Body(frontlineGearSchema())
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO cater_gear (name, qty, deposit_cents, active) VALUES (?,?,?,?)`, b["name"], i64(b["qty"]), i64(b["depositCents"]), frontlineBool(b["active"]))
		if err != nil {
			return err
		}
		if err := c.Audit("catergear.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("catering")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /cater-gear/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT * FROM cater_gear WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		b, err := c.Body(frontlineGearSchema())
		if err != nil {
			return err
		}
		out, err := c.frontlineOutQty(g["id"])
		if err != nil {
			return err
		}
		if i64(b["qty"]) < out {
			return conflict(fmt.Sprintf("%d are out on loan right now", out))
		}
		if _, err := c.Run(`UPDATE cater_gear SET name = ?, qty = ?, deposit_cents = ?, active = ? WHERE id = ?`, b["name"], i64(b["qty"]), i64(b["depositCents"]), frontlineBool(b["active"]), g["id"]); err != nil {
			return err
		}
		if err := c.Audit("catergear.edit", str(b["name"])); err != nil {
			return err
		}
		c.Notify("catering")
		return c.OK()
	})
	rt.staff("POST /cater-loans", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("gearId", valid.Int(), "qty", valid.Int().Min(1).Max(1000), "client", valid.String().Trim().MinMsg(1, "Who is borrowing it?").Max(80),
			"phone", valid.String().Trim().Max(20).Default(""), "dueDate", safetyDayField("Pick a valid return date"),
			"depositCents", valid.Int().Min(0).Max(10_000_000).Optional(), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT * FROM cater_gear WHERE id = ? AND active = 1`, i64(b["gearId"]))
		if err != nil {
			return err
		}
		if g == nil {
			return bad("Pick a piece of equipment")
		}
		if str(b["dueDate"]) < opsToday(c) {
			return bad("The return date has passed")
		}
		out, err := c.frontlineOutQty(g["id"])
		if err != nil {
			return err
		}
		qty := i64(b["qty"])
		avail := i64(g["qty"]) - out
		if qty > avail {
			return conflict(fmt.Sprintf("Only %d %s available", avail, str(g["name"])))
		}
		dep := i64(g["deposit_cents"]) * qty
		if b["depositCents"] != nil {
			dep = i64(b["depositCents"])
		}
		r, err := c.Run(`INSERT INTO cater_loans (gear_id, qty, client, phone, due_date, deposit_cents, out_at, out_by, note) VALUES (?,?,?,?,?,?,?,?,?)`,
			g["id"], qty, b["client"], b["phone"], b["dueDate"], dep, store.Now(), c.U.ID, b["note"])
		if err != nil {
			return err
		}
		if err := c.Audit("catergear.lend", fmt.Sprintf("%d %s to %s", qty, str(g["name"]), str(b["client"]))); err != nil {
			return err
		}
		c.Notify("catering")
		return c.JSON(M{"id": r.LastID, "depositCents": dep})
	})
	rt.staff("POST /cater-loans/{id}/return", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		l, err := c.One(`SELECT l.*, g.name gear FROM cater_loans l JOIN cater_gear g ON g.id = l.gear_id WHERE l.id = ?`, id)
		if err != nil {
			return err
		}
		if l == nil {
			return notFound("Not found")
		}
		if truthy(l["returned_at"]) {
			return conflict("Already returned")
		}
		b, err := c.Body(valid.Ordered("condition", valid.Enum("ok", "damaged", "missing"), "refundCents", valid.Int().Min(0).Max(10_000_000).Optional(),
			"note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		cond, note, dep := str(b["condition"]), str(b["note"]), i64(l["deposit_cents"])
		var refund int64
		if b["refundCents"] != nil {
			refund = i64(b["refundCents"])
		} else if cond == "ok" {
			refund = dep
		}
		if refund > dep {
			return bad("That is more than the deposit")
		}
		if cond != "ok" && note == "" {
			return bad("Say what was wrong")
		}
		if _, err := c.Run(`UPDATE cater_loans SET returned_at = ?, returned_by = ?, condition = ?, refund_cents = ?, note = CASE WHEN ? = '' THEN note ELSE ? END WHERE id = ?`,
			store.Now(), c.U.ID, cond, refund, note, note, l["id"]); err != nil {
			return err
		}
		if err := c.Audit("catergear.return", fmt.Sprintf("%d %s from %s: %s", i64(l["qty"]), str(l["gear"]), str(l["client"]), cond)); err != nil {
			return err
		}
		c.Notify("catering")
		return c.JSON(M{"ok": true, "refundCents": refund, "keptCents": dep - refund})
	})
}
