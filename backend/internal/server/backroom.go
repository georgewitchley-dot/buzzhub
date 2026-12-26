package server

import (
	"fmt"
	"sort"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of backroom.js (round 36): pest control log, driver cash check-out, monthly comp limits per manager, time-off
// blackout dates, and holiday / premium pay days that payroll applies on its own.
// (The tables are created by migrations/0016_round36.sql.)

func init() { modules = append(modules, (*App).registerBackroom) }

var (
	backroomPests = []string{"mice", "rats", "cockroaches", "flies", "ants", "stored product pests", "birds", "other"}
	backroomSev   = []string{"low", "medium", "high"}
)

// backroomMoney is money(c): "$12.34".
func backroomMoney(c int64) string { return fmt.Sprintf("$%.2f", float64(c)/100) }

// backroomDayDiff is Math.round((Date.parse(b) - Date.parse(a)) / 86400000) for two valid days.
func backroomDayDiff(a, b string) int64 {
	return roundJS(float64(opsMs(b+" 12:00:00")-opsMs(a+" 12:00:00")) / 86400000)
}

// backroomPremiumDaysIn is premiumDaysIn(from, to): premium days keyed by day (payroll reads this).
func (c *C) backroomPremiumDaysIn(from, to string) (map[string]store.Row, error) {
	rows, err := c.All(`SELECT * FROM premium_days WHERE day >= ? AND day <= ?`, from, to)
	if err != nil {
		return nil, err
	}
	out := map[string]store.Row{}
	for _, r := range rows {
		out[str(r["day"])] = r
	}
	return out, nil
}

/* ---------- pest log ---------- */

func (c *C) backroomPestStatus() (M, error) {
	today := opsToday(c)
	last, err := c.One(`SELECT * FROM pest_visits ORDER BY day DESC, id DESC LIMIT 1`)
	if err != nil {
		return nil, err
	}
	open, err := c.N(`SELECT COUNT(*) n FROM pest_sightings WHERE resolved_at IS NULL`)
	if err != nil {
		return nil, err
	}
	var lastVisit, nextDue, daysToNext any
	nd := ""
	if last != nil {
		lastVisit = orNil(last["day"])
		nd = str(last["next_due"])
	}
	if nd != "" {
		nextDue = nd
		daysToNext = backroomDayDiff(today, nd)
	}
	return M{"open": open, "lastVisit": lastVisit, "nextDue": nextDue, "overdue": nd != "" && nd < today, "daysToNext": daysToNext}, nil
}

func backroomVisitSchema() *valid.ObjectS {
	return valid.Ordered("day", safetyDayField("Pick a valid visit date"), "company", valid.String().Trim().MinMsg(1, "Name the company").Max(60),
		"technician", valid.String().Trim().Max(60).Default(""), "reportNo", valid.String().Trim().Max(40).Default(""),
		"findings", valid.String().Trim().Max(1000).Default(""), "treatments", valid.String().Trim().Max(1000).Default(""),
		"areas", valid.String().Trim().Max(200).Default(""), "nextDue", safetyDayField("Pick a valid next visit date").Nullable().Default(""))
}

// backroomNullDay reads a validated `dayField().nullable().default(null)` (the schema default is "" here).
func backroomNullDay(v any) string { return str(v) }

func (c *C) backroomVisitBody() (valid.M, error) {
	isNullOrStr := func(k string) bool {
		v, ok := zodRaw(c, k)
		if !ok || v == nil {
			return true
		}
		_, isS := v.(string)
		return isS
	}
	return zodBody(c, backroomVisitSchema(), func() bool {
		for _, k := range []string{"technician", "reportNo", "findings", "treatments", "areas"} {
			if !zodIsStr(c, k, true) {
				return false
			}
		}
		return zodIsStr(c, "day", false) && zodIsStr(c, "company", false) && isNullOrStr("nextDue")
	}, func(b valid.M) []string {
		var day, next string
		if b != nil {
			day, next = str(b["day"]), backroomNullDay(b["nextDue"])
		} else {
			day = zodRawStr(c, "day", "")
			next = zodRawStr(c, "nextDue", "")
		}
		if next == "" || next > day {
			return nil
		}
		return []string{"nextDue: The next visit must be after this one"}
	})
}

/* ---------- driver cash ---------- */

type backroomDriver struct {
	id                                              int64
	name                                            string
	orders, cashOrders, cashCents, cashTips, others int64
}

func (c *C) backroomDefaultFloat() int64 { return int64(sideworkNumOr(c.S()["driver_float_cents"], 0)) }

func (c *C) backroomCashDay(day string) ([]M, error) {
	start, end := opsDayBounds(day, opsTZ(c))
	rows, err := c.All(`SELECT o.driver_id, u.name, COUNT(*) orders, SUM(CASE WHEN o.payment_method = 'cash' THEN 1 ELSE 0 END) cash_orders,
        COALESCE(SUM(CASE WHEN o.payment_method = 'cash' THEN o.total_cents ELSE 0 END),0)::bigint cash_cents, COALESCE(SUM(CASE WHEN o.payment_method = 'cash' THEN o.tip_cents ELSE 0 END),0)::bigint cash_tips,
        COALESCE(SUM(CASE WHEN o.payment_method = 'cash' THEN 0 ELSE o.tip_cents END),0)::bigint other_tips
      FROM orders o JOIN users u ON u.id = o.driver_id WHERE o.fulfillment = 'delivery' AND o.delivered_at COLLATE "C" >= ? AND o.delivered_at COLLATE "C" < ? AND o.status <> 'void' GROUP BY o.driver_id, u.name`, start, end)
	if err != nil {
		return nil, err
	}
	floatRows, err := c.All(`SELECT user_id, cents FROM driver_floats WHERE day = ? ORDER BY user_id`, day)
	if err != nil {
		return nil, err
	}
	settleRows, err := c.All(`SELECT s.*, u.name settled_by_name FROM driver_settles s LEFT JOIN users u ON u.id = s.settled_by WHERE s.day = ? ORDER BY s.user_id`, day)
	if err != nil {
		return nil, err
	}
	floats := map[int64]int64{}
	for _, f := range floatRows {
		floats[i64(f["user_id"])] = i64(f["cents"])
	}
	settles := map[int64]store.Row{}
	for _, s := range settleRows {
		settles[i64(s["user_id"])] = s
	}
	def := c.backroomDefaultFloat()
	list := []backroomDriver{}
	seen := map[int64]bool{}
	for _, r := range rows {
		d := backroomDriver{id: i64(r["driver_id"]), name: str(r["name"]), orders: i64(r["orders"]), cashOrders: i64(r["cash_orders"]), cashCents: i64(r["cash_cents"]),
			cashTips: i64(r["cash_tips"]), others: i64(r["other_tips"])}
		seen[d.id] = true
		list = append(list, d)
	}
	extra := []int64{}
	for _, f := range floatRows {
		extra = append(extra, i64(f["user_id"]))
	}
	for _, s := range settleRows {
		extra = append(extra, i64(s["user_id"]))
	}
	for _, id := range extra {
		if seen[id] {
			continue
		}
		seen[id] = true
		u, err := c.One(`SELECT name FROM users WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		name := "?"
		if u != nil && truthy(u["name"]) {
			name = str(u["name"])
		}
		list = append(list, backroomDriver{id: id, name: name})
	}
	sort.SliceStable(list, func(i, j int) bool {
		if d := sectionCmp(list[i].name, list[j].name); d != 0 {
			return d < 0
		}
		return list[i].id < list[j].id
	})
	out := []M{}
	for _, r := range list {
		fl, ok := floats[r.id]
		if !ok {
			fl = def
		}
		expected := fl + r.cashCents - r.cashTips
		var settled any
		if s := settles[r.id]; s != nil {
			settled = M{"id": s["id"], "countedCents": i64(s["counted_cents"]), "expectedCents": i64(s["expected_cents"]), "overShortCents": i64(s["over_short_cents"]),
				"note": s["note"], "by": s["settled_by_name"], "at": s["at"]}
		}
		out = append(out, M{"userId": r.id, "name": r.name, "orders": r.orders, "cashOrders": r.cashOrders, "floatCents": fl, "cashCollectedCents": r.cashCents,
			"cashTipsCents": r.cashTips, "cardTipsCents": r.others, "owedCents": r.cashCents - r.cashTips, "expectedCents": expected, "settled": settled})
	}
	return out, nil
}

// backroomDayQ is dayQ(q): a valid day or today, never in the future.
func (c *C) backroomDayQ(d string) (string, error) {
	today := opsToday(c)
	if !backbarValidDay(d) {
		d = today
	}
	if d > today {
		return "", bad("That date is in the future")
	}
	return d, nil
}

/* ---------- comp limits ---------- */

func (c *C) backroomMonthStart() string {
	t := opsToday(c)
	s, _ := opsDayBounds(t[:8]+"01", opsTZ(c))
	return s
}

func (c *C) backroomDefaultLimit() int64 { return int64(sideworkNumOr(c.S()["comp_limit_cents"], 0)) }

func (c *C) backroomCustomLimit(uid int64) (store.Row, error) {
	return c.One(`SELECT cents FROM comp_limits WHERE user_id = ?`, uid)
}

func (c *C) backroomLimitOf(uid int64) (int64, error) {
	r, err := c.backroomCustomLimit(uid)
	if err != nil {
		return 0, err
	}
	if r != nil {
		return i64(r["cents"]), nil
	}
	return c.backroomDefaultLimit(), nil
}

func (c *C) backroomUsedBy(uid int64) (int64, error) {
	return c.N(`SELECT COALESCE(SUM(amount_cents),0)::bigint c FROM void_log WHERE kind = 'comp' AND COALESCE(approved_by, user_id) = ? AND at >= ?`, uid, c.backroomMonthStart())
}

// backroomCompCheck is h.compCheck(req, amount): called by the comp route before it saves. It errors (403, with
// needsApproval when the owner can OK it) when the comp would go over the allowance, or returns the owner who approved
// going over.
func (c *C) backroomCompCheck(approvedBy *auth.User, amount int64) (*auth.User, error) {
	charged := c.U
	if approvedBy != nil {
		r, err := c.One(`SELECT id, name, role FROM users WHERE id = ?`, approvedBy.ID)
		if err != nil {
			return nil, err
		}
		if r == nil {
			return nil, nil
		}
		charged = &auth.User{ID: i64(r["id"]), Name: str(r["name"]), Role: str(r["role"])}
	}
	if charged == nil || charged.Role == "owner" {
		return nil, nil
	}
	limit, err := c.backroomLimitOf(charged.ID)
	if err != nil || limit == 0 {
		return nil, err
	}
	used, err := c.backroomUsedBy(charged.ID)
	if err != nil {
		return nil, err
	}
	if used+amount <= limit {
		return nil, nil
	}
	left := limit - used
	if left < 0 {
		left = 0
	}
	if approvedBy != nil {
		return nil, forbidden(fmt.Sprintf("%s has %s of their %s comp allowance left this month. Ask the owner to approve this comp.", charged.Name, backroomMoney(left), backroomMoney(limit)))
	}
	ok, err := c.hasApproval("comp_over")
	if err != nil {
		return nil, err
	}
	if ok != nil && ok.Role == "owner" {
		return ok, nil
	}
	return nil, failX(403, fmt.Sprintf("You have %s of your %s comp allowance left this month. The owner needs to approve this comp.", backroomMoney(left), backroomMoney(limit)), M{"needsApproval": "comp_over"})
}

/* ---------- blackouts ---------- */

func backroomBlackSchema() *valid.ObjectS {
	return valid.Ordered("start", safetyDayField("Pick a valid first day"), "end", safetyDayField("Pick a valid last day"),
		"reason", valid.String().Trim().MinMsg(1, "Give a reason staff will see").Max(120), "mode", valid.Enum("block", "flag").Default("block"))
}

func (c *C) backroomBlackBody() (valid.M, error) {
	return zodBody(c, backroomBlackSchema(), func() bool {
		return zodIsStr(c, "start", false) && zodIsStr(c, "end", false) && zodIsStr(c, "reason", false) && zodIsEnum(c, "mode", true, "block", "flag")
	}, func(b valid.M) []string {
		start, end := zodRawStr(c, "start", ""), zodRawStr(c, "end", "")
		if b != nil {
			start, end = str(b["start"]), str(b["end"])
		}
		out := []string{}
		if !(end >= start) {
			out = append(out, "end: The last day is before the first day")
		}
		if backbarValidDay(start) && backbarValidDay(end) && !(end <= addDays(start, 60)) {
			out = append(out, "end: A blackout can be at most 61 days long")
		}
		return out
	})
}

// backroomUpcomingBlackouts is h.upcomingBlackouts (the lock screen shows them).
func (c *C) backroomUpcomingBlackouts() ([]M, error) {
	rows, err := c.All(`SELECT id, start_date, end_date, reason, mode FROM timeoff_blackouts WHERE end_date >= ? ORDER BY start_date, id LIMIT 20`, opsToday(c))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M(r))
	}
	return out, nil
}

// backroomBlackoutFor is h.blackoutFor(start, end): blackouts overlapping a time-off request, worst first.
func (c *C) backroomBlackoutFor(start, end string) ([]store.Row, error) {
	return c.All(`SELECT * FROM timeoff_blackouts WHERE start_date <= ? AND end_date >= ? ORDER BY CASE mode WHEN 'block' THEN 0 ELSE 1 END, start_date, id`, end, start)
}

/* ---------- premium days ---------- */

func backroomPremSchema() *valid.ObjectS {
	return valid.Ordered("day", safetyDayField("Pick a valid date"), "name", valid.String().Trim().MinMsg(1, "Name the day").Max(60), "kind", valid.Enum("multiplier", "bonus"),
		"multiplier", valid.Number().Min(1.1).Max(3).Default(1.5), "bonusCents", valid.Int().Min(0).Max(100000).Default(0))
}

func (c *C) backroomPremBody() (valid.M, error) {
	return zodBody(c, backroomPremSchema(), func() bool {
		return zodIsStr(c, "day", false) && zodIsStr(c, "name", false) && zodIsEnum(c, "kind", false, "multiplier", "bonus") && zodIsNum(c, "multiplier", false, true) && zodIsNum(c, "bonusCents", true, true)
	}, func(b valid.M) []string {
		kind := zodRawStr(c, "kind", "")
		bonus := 0.0
		if v, ok := zodRaw(c, "bonusCents"); ok {
			bonus, _ = v.(float64)
		}
		if b != nil {
			kind, bonus = str(b["kind"]), valid.ToFloat(b["bonusCents"])
		}
		if kind != "bonus" || bonus > 0 {
			return nil
		}
		return []string{"bonusCents: Give the bonus amount"}
	})
}

func (a *App) registerBackroom(rt *router) {
	a.G["upcomingBlackouts"] = func(c *C, args ...any) (any, error) { return c.backroomUpcomingBlackouts() }
	a.G["pestStatus"] = func(c *C, args ...any) (any, error) { return c.backroomPestStatus() }

	/* ================= pest control log ================= */
	rt.staff("POST /pest/sightings", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("area", valid.String().Trim().MinMsg(1, "Say where").Max(60), "pest", valid.Enum(backroomPests...),
			"severity", valid.Enum(backroomSev...).Default("low"), "note", valid.String().Trim().Max(300).Default(""), "day", safetyDayField("Pick a valid date").Optional()))
		if err != nil {
			return err
		}
		today := opsToday(c)
		day := str(b["day"])
		if day == "" {
			day = today
		}
		if day > today {
			return bad("That date is in the future")
		}
		area, pest, sev, note := str(b["area"]), str(b["pest"]), str(b["severity"]), str(b["note"])
		r, err := c.Run(`INSERT INTO pest_sightings (day, area, pest, severity, note, user_id, at) VALUES (?,?,?,?,?,?,?)`, day, area, pest, sev, note, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("pest.sighting", fmt.Sprintf("%s in %s (%s)", pest, area, sev)); err != nil {
			return err
		}
		if sev == "high" {
			body := fmt.Sprintf("%s saw %s in %s.", c.U.Name, pest, area)
			if note != "" {
				body += " " + note
			}
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.safetyBiz() + ": pest sighting", "body": body, "tag": fmt.Sprintf("pest-%d", r.LastID), "url": "/pest-log"}, 0)
		}
		c.Notify("pest")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /pest/sightings/{id}/resolve", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("resolution", valid.String().Trim().MinMsg(1, "Say what was done").Max(300)))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT * FROM pest_sightings WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if s == nil {
			return notFound("Not found")
		}
		if truthy(s["resolved_at"]) {
			return conflict("Already resolved")
		}
		if _, err := c.Run(`UPDATE pest_sightings SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?`, store.Now(), c.U.ID, b["resolution"], s["id"]); err != nil {
			return err
		}
		if err := c.Audit("pest.resolve", fmt.Sprintf("%s in %s", str(s["pest"]), str(s["area"]))); err != nil {
			return err
		}
		c.Notify("pest")
		return c.OK()
	})
	rt.staff("POST /pest/visits", "manager", func(c *C) error {
		b, err := c.backroomVisitBody()
		if err != nil {
			return err
		}
		day := str(b["day"])
		if day > opsToday(c) {
			return bad("That date is in the future")
		}
		r, err := c.Run(`INSERT INTO pest_visits (day, company, technician, report_no, findings, treatments, areas, next_due, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
			day, b["company"], b["technician"], b["reportNo"], b["findings"], b["treatments"], b["areas"], orNil(b["nextDue"]), c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("pest.visit", fmt.Sprintf("%s %s", str(b["company"]), day)); err != nil {
			return err
		}
		c.Notify("pest")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /pest/visits/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM pest_visits WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		if err := c.Audit("pest.visit_delete", "#"+c.Param("id")); err != nil {
			return err
		}
		c.Notify("pest")
		return c.OK()
	})
	rt.staff("GET /pest", "manager", func(c *C) error {
		since := addDays(opsToday(c), -89)
		sightings, err := c.All(`SELECT s.*, u.name user_name, r.name resolved_by_name FROM pest_sightings s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN users r ON r.id = s.resolved_by WHERE s.resolved_at IS NULL OR s.day >= ? ORDER BY s.day DESC, s.id DESC LIMIT 200`, since)
		if err != nil {
			return err
		}
		visits, err := c.All(`SELECT v.*, u.name created_by_name FROM pest_visits v LEFT JOIN users u ON u.id = v.created_by ORDER BY v.day DESC, v.id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		byArea, err := c.All(`SELECT area, COUNT(*) n, MAX(day) last FROM pest_sightings WHERE day >= ? GROUP BY area ORDER BY n DESC, area`, since)
		if err != nil {
			return err
		}
		byPest, err := c.All(`SELECT pest, COUNT(*) n FROM pest_sightings WHERE day >= ? GROUP BY pest ORDER BY n DESC, pest`, since)
		if err != nil {
			return err
		}
		status, err := c.backroomPestStatus()
		if err != nil {
			return err
		}
		return c.JSON(M{"pests": backroomPests, "status": status, "sightings": rowsOut(sightings), "visits": rowsOut(visits), "byArea": rowsOut(byArea), "byPest": rowsOut(byPest)})
	})
	rt.staff("GET /pest/report", "manager", func(c *C) error {
		to := opsToday(c)
		if d, ok := sectionQDay(c, "to"); ok {
			to = d
		}
		from := addDays(to, -364)
		if d, ok := sectionQDay(c, "from"); ok && d <= to {
			from = d
		}
		sightings, err := c.All(`SELECT s.day, s.area, s.pest, s.severity, s.note, s.resolution, s.resolved_at, u.name reported_by FROM pest_sightings s LEFT JOIN users u ON u.id = s.user_id WHERE s.day >= ? AND s.day <= ? ORDER BY s.day, s.id`, from, to)
		if err != nil {
			return err
		}
		visits, err := c.All(`SELECT day, company, technician, report_no, findings, treatments, areas, next_due FROM pest_visits WHERE day >= ? AND day <= ? ORDER BY day, id`, from, to)
		if err != nil {
			return err
		}
		status, err := c.backroomPestStatus()
		if err != nil {
			return err
		}
		return c.JSON(M{"business": c.safetyBiz(), "from": from, "to": to, "sightings": rowsOut(sightings), "visits": rowsOut(visits), "status": status})
	})

	/* ================= driver cash check-out ================= */
	rt.staff("GET /driver-cash", "manager", func(c *C) error {
		q, _ := sectionQDay(c, "day")
		day, err := c.backroomDayQ(q)
		if err != nil {
			return err
		}
		drivers, err := c.backroomCashDay(day)
		if err != nil {
			return err
		}
		var cash, expected, overShort int64
		open := 0
		for _, d := range drivers {
			cash += i64(d["cashCollectedCents"])
			expected += i64(d["expectedCents"])
			if s, ok := d["settled"].(M); ok {
				overShort += i64(s["overShortCents"])
			} else if i64(d["orders"]) > 0 {
				open++
			}
		}
		return c.JSON(M{"day": day, "defaultFloatCents": c.backroomDefaultFloat(), "drivers": drivers,
			"totals": M{"cashCents": cash, "expectedCents": expected, "overShortCents": overShort, "open": open}})
	})
	rt.staff("POST /driver-cash/float", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("userId", valid.Int(), "day", safetyDayField("Pick a valid date").Optional(), "cents", valid.Int().Min(0).Max(100000)))
		if err != nil {
			return err
		}
		day, err := c.backroomDayQ(str(b["day"]))
		if err != nil {
			return err
		}
		uid, cents := i64(b["userId"]), i64(b["cents"])
		d, err := c.One(`SELECT 1 x FROM users WHERE id = ? AND is_driver = 1`, uid)
		if err != nil {
			return err
		}
		if d == nil {
			return bad("Pick a driver")
		}
		s, err := c.One(`SELECT 1 x FROM driver_settles WHERE day = ? AND user_id = ?`, day, uid)
		if err != nil {
			return err
		}
		if s != nil {
			return conflict("That driver is already checked out for the day")
		}
		if _, err := c.Run(`INSERT INTO driver_floats (day, user_id, cents) VALUES (?,?,?) ON CONFLICT(day, user_id) DO UPDATE SET cents = excluded.cents`, day, uid, cents); err != nil {
			return err
		}
		if err := c.Audit("driver.float", fmt.Sprintf("user %d %s %s", uid, day, backroomMoney(cents))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})
	rt.staff("POST /driver-cash/settle", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("userId", valid.Int(), "day", safetyDayField("Pick a valid date").Optional(), "countedCents", valid.Int().Min(0).Max(10_000_000),
			"note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		day, err := c.backroomDayQ(str(b["day"]))
		if err != nil {
			return err
		}
		uid, counted, note := i64(b["userId"]), i64(b["countedCents"]), str(b["note"])
		if err := c.assertOpen(day); err != nil { // round 62: closed months
			return err
		}
		drivers, err := c.backroomCashDay(day)
		if err != nil {
			return err
		}
		var d M
		for _, x := range drivers {
			if i64(x["userId"]) == uid {
				d = x
				break
			}
		}
		if d == nil {
			return notFound("That driver has no deliveries that day")
		}
		if d["settled"] != nil {
			return conflict("That driver is already checked out for the day")
		}
		expected := i64(d["expectedCents"])
		over := counted - expected
		word := "short"
		if over > 0 {
			word = "over"
		}
		absOver := over
		if absOver < 0 {
			absOver = -absOver
		}
		if over != 0 && note == "" {
			return bad(fmt.Sprintf("The count is %s by %s. Add a note.", word, backroomMoney(absOver)))
		}
		r, err := c.Run(`INSERT INTO driver_settles (day, user_id, orders, float_cents, cash_cents, tips_cents, expected_cents, counted_cents, over_short_cents, note, settled_by, at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, day, uid, d["orders"], d["floatCents"], d["cashCollectedCents"], d["cashTipsCents"], expected, counted, over, note, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		name := str(d["name"])
		if err := c.Audit("driver.settle", fmt.Sprintf("%s %s: counted %s, expected %s", name, day, backroomMoney(counted), backroomMoney(expected))); err != nil {
			return err
		}
		if absOver >= 500 {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": fmt.Sprintf("%s: driver cash %s", c.safetyBiz(), word),
				"body": fmt.Sprintf("%s was %s %s on %s.", name, word, backroomMoney(absOver), day), "tag": fmt.Sprintf("drvcash-%d", r.LastID), "url": "/driver-cash"}, 0)
		}
		c.Notify("orders")
		return c.JSON(M{"id": r.LastID, "overShortCents": over})
	})
	rt.staff("DELETE /driver-cash/settle/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT * FROM driver_settles WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if s == nil {
			return notFound("Not found")
		}
		if err := c.assertOpen(str(s["day"])); err != nil { // round 62: closed months
			return err
		}
		if _, err := c.Run(`DELETE FROM driver_settles WHERE id = ?`, s["id"]); err != nil {
			return err
		}
		if err := c.Audit("driver.unsettle", fmt.Sprintf("user %d %s", i64(s["user_id"]), str(s["day"]))); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})

	/* ================= comp limits ================= */
	rt.staff("GET /comp-limits", "manager", func(c *C) error {
		users, err := c.All(`SELECT id, name, role FROM users WHERE active = 1 AND role = 'manager' ORDER BY name COLLATE "C", id`)
		if err != nil {
			return err
		}
		people := []M{}
		for _, u := range users {
			uid := i64(u["id"])
			if c.U.Role != "owner" && uid != c.U.ID {
				continue
			}
			lim, err := c.backroomLimitOf(uid)
			if err != nil {
				return err
			}
			used, err := c.backroomUsedBy(uid)
			if err != nil {
				return err
			}
			custom, err := c.backroomCustomLimit(uid)
			if err != nil {
				return err
			}
			var left, pct any
			if lim != 0 {
				l := lim - used
				if l < 0 {
					l = 0
				}
				left = l
				pct = roundJS(float64(used*100) / float64(lim))
			}
			people = append(people, M{"userId": uid, "name": u["name"], "limitCents": lim, "custom": custom != nil, "usedCents": used, "leftCents": left, "pct": pct})
		}
		return c.JSON(M{"defaultCents": c.backroomDefaultLimit(), "month": opsToday(c)[:7], "canEdit": c.U.Role == "owner", "people": people})
	})
	rt.staff("PUT /comp-limits/{userId}", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("cents", valid.Int().Min(0).Max(10_000_000).Nullable()))
		if err != nil {
			return err
		}
		var u store.Row
		if uid := ledgerUserParam(c); uid != 0 {
			if u, err = c.One(`SELECT id, name FROM users WHERE id = ? AND role = 'manager'`, uid); err != nil {
				return err
			}
		}
		if u == nil {
			return notFound("Pick a manager")
		}
		what := "default"
		if b["cents"] == nil {
			if _, err := c.Run(`DELETE FROM comp_limits WHERE user_id = ?`, u["id"]); err != nil {
				return err
			}
		} else {
			cents := i64(b["cents"])
			if _, err := c.Run(`INSERT INTO comp_limits (user_id, cents) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET cents = excluded.cents`, u["id"], cents); err != nil {
				return err
			}
			what = backroomMoney(cents)
		}
		if err := c.Audit("comp.limit", fmt.Sprintf("%s: %s", str(u["name"]), what)); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= time-off blackout dates ================= */
	rt.staff("GET /blackouts", "staff", func(c *C) error {
		list, err := c.backroomUpcomingBlackouts()
		if err != nil {
			return err
		}
		flagged := []store.Row{}
		if c.U.Role == "manager" || c.U.Role == "owner" {
			if flagged, err = c.All(`SELECT t.id, t.user_id, u.name, t.start_date, t.end_date, t.status, b.reason, b.start_date b_start, b.end_date b_end
      FROM time_off t JOIN users u ON u.id = t.user_id JOIN timeoff_blackouts b ON b.start_date <= t.end_date AND b.end_date >= t.start_date
      WHERE t.status = 'pending' AND t.end_date >= ? ORDER BY t.start_date, t.id, b.id`, opsToday(c)); err != nil {
				return err
			}
		}
		return c.JSON(M{"blackouts": list, "flagged": rowsOut(flagged)})
	})
	rt.staff("POST /blackouts", "manager", func(c *C) error {
		b, err := c.backroomBlackBody()
		if err != nil {
			return err
		}
		start, end, reason, mode := str(b["start"]), str(b["end"]), str(b["reason"]), str(b["mode"])
		if end < opsToday(c) {
			return bad("Those days have passed")
		}
		r, err := c.Run(`INSERT INTO timeoff_blackouts (start_date, end_date, reason, mode, created_by, at) VALUES (?,?,?,?,?,?)`, start, end, reason, mode, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("timeoff.blackout", fmt.Sprintf("%s..%s %s: %s", start, end, mode, reason)); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /blackouts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM timeoff_blackouts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		if err := c.Audit("timeoff.blackout_delete", "#"+c.Param("id")); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})

	/* ================= holiday and premium pay ================= */
	rt.staff("GET /premium-days", "manager", func(c *C) error {
		rows, err := c.All(`SELECT p.*, u.name created_by_name FROM premium_days p LEFT JOIN users u ON u.id = p.created_by WHERE p.day >= ? ORDER BY p.day, p.id`, addDays(opsToday(c), -60))
		if err != nil {
			return err
		}
		return c.JSON(rowsOut(rows))
	})
	rt.staff("POST /premium-days", "owner", func(c *C) error {
		b, err := c.backroomPremBody()
		if err != nil {
			return err
		}
		day, name, kind := str(b["day"]), str(b["name"]), str(b["kind"])
		dup, err := c.One(`SELECT 1 x FROM premium_days WHERE day = ?`, day)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("That day already has premium pay")
		}
		mult, bonus := 1.0, int64(0)
		if kind == "multiplier" {
			mult = valid.ToFloat(b["multiplier"])
		} else {
			bonus = i64(b["bonusCents"])
		}
		r, err := c.Run(`INSERT INTO premium_days (day, name, kind, multiplier, bonus_cents, created_by, at) VALUES (?,?,?,?,?,?,?)`, day, name, kind, mult, bonus, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("payroll.premium_day", day+" "+name); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /premium-days/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM premium_days WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		if err := c.Audit("payroll.premium_day_delete", "#"+c.Param("id")); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})
}

// rowsOut turns rows into a JSON array (never null).
func rowsOut(rows []store.Row) []M {
	out := make([]M, 0, len(rows))
	for _, r := range rows {
		out = append(out, M(r))
	}
	return out
}
