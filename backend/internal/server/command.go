package server

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of command.js (round 41): Command Center sign-in. Owners and managers can sign in from anywhere at /command
// with their own email and password. The PIN lock screen stays the way in at the store. Two-step codes and device
// approval (authGate in guard.go) apply the same way as after a PIN.
// (The columns are added by migrations/0021_command.sql.)

func init() { modules = append(modules, (*App).registerCommand) }

// commandPw is what bcrypt sees: bcryptjs uses at most the first 72 bytes, and Go's bcrypt refuses longer input.
func commandPw(pw string) string {
	if len(pw) > 72 {
		return pw[:72]
	}
	return pw
}

// commandLen is JavaScript's string.length.
func commandLen(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func (a *App) registerCommand(rt *router) {
	rt.pub("POST /api/auth/password", func(c *C) error {
		ip := c.IP()
		if wait := a.lockout.Blocked(ip); wait > 0 {
			return failX(429, fmt.Sprintf("Too many tries. Try again in %ds.", wait), M{"lockedFor": wait})
		}
		if c.S()["command_login"] == "0" {
			return forbidden("Signing in from outside the store is turned off. Ask the owner.")
		}
		b, err := c.Body(valid.Object(map[string]valid.Schema{"email": valid.String().Trim().Max(200), "password": valid.String().Max(200)}))
		if err != nil {
			return err
		}
		pw := str(b["password"])
		user, err := c.One(`SELECT * FROM users WHERE login_email = ? AND active = 1`, strings.ToLower(str(b["email"])))
		if err != nil {
			return err
		}
		ok := false
		if user != nil && truthy(user["pw_hash"]) {
			ok = auth.CheckPassword(commandPw(pw), str(user["pw_hash"]))
		} else {
			// Compared against when no account matches, so a wrong email takes as long as a wrong password.
			auth.BurnCompare(commandPw(pw))
		}
		if user == nil || !ok || auth.RoleRank[str(user["role"])] < auth.RoleRank["manager"] {
			remaining, locked := a.lockout.Fail(ip)
			who := ""
			if user != nil {
				who = " for " + str(user["name"])
			}
			if err := c.AuditAs(nil, "auth.fail", fmt.Sprintf("Command Center sign-in%s (%d left)", who, remaining), ip); err != nil {
				return err
			}
			msg := "Wrong email or password"
			if locked > 0 {
				msg = fmt.Sprintf("Too many tries. Locked for %ds.", locked)
			}
			// Commit the audit entry, then answer 401.
			return &committedError{HTTPError{Status: 401, Msg: msg, Extra: M{"remaining": remaining, "lockedFor": locked}}}
		}
		if ok, err := c.authGate(user, ""); !ok || err != nil {
			return err
		}
		a.lockout.Clear(ip)
		uid := i64(user["id"])
		if _, err := c.Run(`UPDATE users SET last_login_at = ? WHERE id = ?`, store.Now(), uid); err != nil {
			return err
		}
		if err := a.sess.Issue(c.W, c.Slug(), uid, i64(user["session_version"])); err != nil {
			return err
		}
		u := &auth.User{ID: uid, Name: str(user["name"]), Role: str(user["role"])}
		if err := c.AuditAs(u, "auth.login", "Command Center (email and password)", ip); err != nil {
			return err
		}
		return c.JSON(M{"user": u})
	}, a.authLim())

	rt.staff("GET /me/login", "manager", func(c *C) error {
		u, err := c.Get(`SELECT login_email, pw_hash, pw_set_at FROM users WHERE id = ?`, c.U.ID)
		if err != nil {
			return err
		}
		var setAt any
		if truthy(u["pw_set_at"]) {
			setAt = u["pw_set_at"]
		}
		return c.JSON(M{"email": str(u["login_email"]), "hasPassword": truthy(u["pw_hash"]), "setAt": setAt, "enabled": c.S()["command_login"] != "0"})
	})

	rt.staff("PUT /me/login", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{
			"email":    valid.String().Trim().Lower().Email("Enter a valid email").Max(200),
			"password": valid.String().Max(200).Default(""),
			"pin":      valid.String().Max(8),
		}))
		if err != nil {
			return err
		}
		if wait := a.lockout.Blocked(c.IP()); wait > 0 {
			return failX(429, fmt.Sprintf("Too many tries. Try again in %ds.", wait), M{"lockedFor": wait})
		}
		email, pw := str(b["email"]), str(b["password"])
		u, err := c.Get(`SELECT * FROM users WHERE id = ?`, c.U.ID)
		if err != nil {
			return err
		}
		if !auth.CheckPassword(str(b["pin"]), str(u["pin_hash"])) {
			a.lockout.Fail(c.IP())
			return fail(401, "Your PIN is not right")
		}
		if pw == "" && !truthy(u["pw_hash"]) {
			return bad("Choose a password")
		}
		if pw != "" && commandLen(pw) < 10 {
			return bad("Use at least 10 characters for the password")
		}
		if pw != "" && strings.ToLower(pw) == email {
			return bad("The password cannot be your email")
		}
		taken, err := c.One(`SELECT id FROM users WHERE login_email = ? AND id <> ?`, email, u["id"])
		if err != nil {
			return err
		}
		if taken != nil {
			return conflict("Someone else already uses that email")
		}
		if pw != "" {
			hash, err := auth.HashPassword(commandPw(pw))
			if err != nil {
				return err
			}
			if _, err := c.Run(`UPDATE users SET login_email = ?, pw_hash = ?, pw_set_at = ? WHERE id = ?`, email, hash, store.Now(), u["id"]); err != nil {
				return err
			}
		} else if _, err := c.Run(`UPDATE users SET login_email = ? WHERE id = ?`, email, u["id"]); err != nil {
			return err
		}
		detail, what := "changed email", "changed their Command Center email"
		if pw != "" {
			detail, what = "set email and password", "set a Command Center password"
		}
		if err := c.Audit("security.command_login", detail); err != nil {
			return err
		}
		c.alertOwners(c.S()["business_name"]+": Command Center sign-in", fmt.Sprintf("%s %s.", str(u["name"]), what), "")
		c.Notify("security")
		return c.OK()
	})

	rt.staff("DELETE /me/login", "manager", func(c *C) error {
		if _, err := c.Run(`UPDATE users SET login_email = NULL, pw_hash = NULL, pw_set_at = NULL WHERE id = ?`, c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("security.command_login", "removed"); err != nil {
			return err
		}
		c.Notify("security")
		return c.OK()
	})

	rt.staff("GET /command-logins", "owner", func(c *C) error {
		rows, err := c.All(`SELECT id, name, role, login_email, pw_set_at, last_login_at FROM users WHERE active = 1 AND role IN ('owner','manager')
      ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, name COLLATE "C", id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, u := range rows {
			var setAt, last any
			if truthy(u["pw_set_at"]) {
				setAt = u["pw_set_at"]
			}
			if truthy(u["last_login_at"]) {
				last = u["last_login_at"]
			}
			out = append(out, M{"userId": u["id"], "name": u["name"], "role": u["role"], "email": str(u["login_email"]), "hasPassword": truthy(u["pw_set_at"]),
				"setAt": setAt, "lastLoginAt": last})
		}
		return c.JSON(out)
	})

	rt.staff("POST /command-logins/enabled", "owner", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"on": valid.Bool()}))
		if err != nil {
			return err
		}
		on := b["on"] == true
		v, detail := "0", "turned off"
		if on {
			v, detail = "1", "turned on"
		}
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"command_login": v}); err != nil {
			return err
		}
		c.Refresh()
		if err := c.Audit("security.command_login", detail); err != nil {
			return err
		}
		c.Notify("security")
		return c.OK()
	})

	rt.staff("DELETE /users/{id}/login", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE users SET login_email = NULL, pw_hash = NULL, pw_set_at = NULL, session_version = session_version + 1 WHERE id = ?`, u["id"]); err != nil {
			return err
		}
		if err := c.Audit("security.command_login", "removed for "+str(u["name"])); err != nil {
			return err
		}
		c.Notify("security")
		return c.OK()
	})
	/* ---------- the Command Center overview ---------- */
	// Sales against the period before, what is on the menu and what is off or sold out, online ordering, best sellers
	// and customers, in one call for the phone.
	rt.staff("GET /command/overview", "manager", func(c *C) error {
		o, err := c.commandOverview()
		if err != nil {
			return err
		}
		return c.JSON(o)
	})

	a.registerCommandMore(rt)
}

// commandOverview is overviewData(): the numbers for the signed-in location.
func (c *C) commandOverview() (M, error) {
	tv, err := c.Val(`SELECT localtoday() d`)
	if err != nil {
		return nil, err
	}
	today := str(tv)
	const paid = `paid_at IS NOT NULL AND status <> 'void'`
	span := func(from, to string) (M, error) {
		r, err := c.Get(`SELECT COALESCE(SUM(total_cents),0)::bigint cents, COUNT(*)::bigint checks FROM orders WHERE `+paid+` AND localdate(paid_at) BETWEEN ? AND ?`, from, to)
		if err != nil {
			return nil, err
		}
		return M{"cents": i64(r["cents"]), "checks": i64(r["checks"])}, nil
	}
	ranges := [][2]int{{0, 0}, {-1, -1}, {-6, 0}, {-13, -7}, {-29, 0}, {-59, -30}}
	sp := make([]M, len(ranges))
	for k, rg := range ranges {
		if sp[k], err = span(addDays(today, rg[0]), addDays(today, rg[1])); err != nil {
			return nil, err
		}
	}
	m := sp[4]
	avg := int64(0)
	if n := i64(m["checks"]); n > 0 {
		avg = int64(math.Floor(float64(i64(m["cents"]))/float64(n) + 0.5))
	}
	byDayRows, err := c.All(`SELECT localdate(paid_at) d, SUM(total_cents)::bigint cents, COUNT(*)::bigint checks FROM orders WHERE `+paid+` AND localdate(paid_at) BETWEEN ? AND ? GROUP BY localdate(paid_at)`, addDays(today, -13), today)
	if err != nil {
		return nil, err
	}
	byDay := map[string]store.Row{}
	for _, r := range byDayRows {
		byDay[str(r["d"])] = r
	}
	days := []M{}
	for k := 0; k < 14; k++ {
		d := addDays(today, k-13)
		day := M{"d": d, "cents": int64(0), "checks": int64(0)}
		if r := byDay[d]; r != nil {
			day["cents"], day["checks"] = i64(r["cents"]), i64(r["checks"])
		}
		days = append(days, day)
	}
	chRows, err := c.All(`SELECT source, cents, checks FROM (SELECT COALESCE(source,'staff') source, SUM(total_cents)::bigint cents, COUNT(*)::bigint checks FROM orders
      WHERE `+paid+` AND localdate(paid_at) BETWEEN ? AND ? GROUP BY 1) x ORDER BY cents DESC, source COLLATE "C"`, addDays(today, -29), today)
	if err != nil {
		return nil, err
	}
	channels := []M{}
	for _, r := range chRows {
		channels = append(channels, M{"source": r["source"], "cents": i64(r["cents"]), "checks": i64(r["checks"])})
	}
	topRows, err := c.All(`SELECT oi.name, SUM(oi.qty)::bigint qty FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at IS NOT NULL AND o.status <> 'void'
      AND localdate(o.paid_at) BETWEEN ? AND ? GROUP BY oi.name ORDER BY qty DESC, oi.name COLLATE "C" LIMIT 8`, addDays(today, -29), today)
	if err != nil {
		return nil, err
	}
	top := []M{}
	for _, r := range topRows {
		top = append(top, M{"name": r["name"], "qty": i64(r["qty"])})
	}
	items, err := c.All(`SELECT id, name, category, price_cents, active, stock, low_stock FROM menu_items ORDER BY category COLLATE "C", sort, id`)
	if err != nil {
		return nil, err
	}
	pick := func(x store.Row) M {
		return M{"id": x["id"], "name": x["name"], "category": x["category"], "priceCents": x["price_cents"], "stock": x["stock"]}
	}
	offItems, soldOut, low := []M{}, []M{}, []M{}
	active := 0
	for _, x := range items {
		if !truthy(x["active"]) {
			offItems = append(offItems, pick(x))
			continue
		}
		active++
		if x["stock"] == nil {
			continue
		}
		st := i64(x["stock"])
		if st <= 0 {
			soldOut = append(soldOut, pick(x))
		} else if st <= i64(x["low_stock"]) {
			low = append(low, pick(x))
		}
	}
	rush, err := c.lineRushState()
	if err != nil {
		return nil, err
	}
	level := str(rush["level"])
	if level == "" {
		level = "normal"
	}
	var until any
	if truthy(rush["until"]) {
		until = rush["until"]
	}
	cust, err := c.Get(`SELECT COUNT(*)::bigint total, COALESCE(SUM(CASE WHEN localdate(created_at) >= ? THEN 1 ELSE 0 END),0)::bigint new30 FROM customers`, addDays(today, -29))
	if err != nil {
		return nil, err
	}
	open, err := c.N(`SELECT COUNT(*) c FROM orders WHERE status IN ('open','sent','ready')`)
	if err != nil {
		return nil, err
	}
	cl, err := c.commandLastClose()
	if err != nil {
		return nil, err
	}
	pr, err := c.commandPriceRules()
	if err != nil {
		return nil, err
	}
	return M{
		"today": today,
		"sales": M{"today": sp[0], "yesterday": sp[1], "week": sp[2], "weekBefore": sp[3], "month": sp[4], "monthBefore": sp[5], "avgCheckCents": avg},
		"days":  days, "channels": channels, "top": top,
		"products": M{"total": len(items), "active": active, "off": len(offItems), "soldOut": len(soldOut), "low": len(low),
			"offItems": offItems, "soldOutItems": soldOut, "lowItems": low},
		"online":     M{"level": level, "manual": truthy(rush["manual"]), "until": until, "reason": str(rush["reason"]), "enabled": c.S()["online_enabled"] == "1"},
		"customers":  M{"total": i64(cust["total"]), "new30": i64(cust["new30"])},
		"openOrders": open,
		"close":      cl, "priceRules": pr,
	}, nil
}

/* ---------- last close and price rules ---------- */

// commandLastClose is lastClose(): the closing checklists of the latest day that has any, the last drawer closed,
// and temperatures out of range in the last 24 hours.
func (c *C) commandLastClose() (M, error) {
	last, err := c.One(`SELECT r.day FROM checklist_runs r JOIN checklist_templates t ON t.id = r.template_id WHERE t.kind = 'close' ORDER BY r.day COLLATE "C" DESC LIMIT 1`)
	if err != nil {
		return nil, err
	}
	checklists := []M{}
	var day any
	if last != nil {
		day = last["day"]
		rows, err := c.All(`SELECT t.name, t.items, r.done, r.completed_at, u.name by_name FROM checklist_runs r JOIN checklist_templates t ON t.id = r.template_id
      LEFT JOIN users u ON u.id = r.completed_by WHERE t.kind = 'close' AND r.day = ? ORDER BY t.sort, t.id`, last["day"])
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			var items []any
			var done any
			_ = json.Unmarshal([]byte(str(r["items"])), &items)
			_ = json.Unmarshal([]byte(str(r["done"])), &done)
			n := 0
			for i := range items {
				var v any
				switch d := done.(type) {
				case map[string]any:
					v = d[strconv.Itoa(i)]
				case []any:
					if i < len(d) {
						v = d[i]
					}
				}
				if truthy(v) {
					n++
				}
			}
			var at, by any
			if truthy(r["completed_at"]) {
				at = r["completed_at"]
			}
			if truthy(r["by_name"]) {
				by = r["by_name"]
			}
			checklists = append(checklists, M{"name": r["name"], "done": n, "total": len(items), "completedAt": at, "by": by})
		}
	}
	cs, err := c.One(`SELECT c.closed_at, c.counted_cents, c.expected_cents, u.name by_name FROM cash_sessions c LEFT JOIN users u ON u.id = c.closed_by
    WHERE c.closed_at IS NOT NULL ORDER BY c.closed_at COLLATE "C" DESC, c.id DESC LIMIT 1`)
	if err != nil {
		return nil, err
	}
	var drawer any
	if cs != nil {
		var by any
		if truthy(cs["by_name"]) {
			by = cs["by_name"]
		}
		counted, expected := i64(cs["counted_cents"]), i64(cs["expected_cents"])
		drawer = M{"closedAt": cs["closed_at"], "by": by, "countedCents": counted, "expectedCents": expected, "diffCents": counted - expected}
	}
	temps, err := c.N(`SELECT COUNT(*) c FROM temp_logs WHERE ok = 0 AND at >= datetime('now', '-24 hours')`)
	if err != nil {
		return nil, err
	}
	return M{"day": day, "checklists": checklists, "drawer": drawer, "tempsOut24h": temps}, nil
}

// commandPriceRules is priceRulesNow(): which price rules are switched on, and which are running right now.
func (c *C) commandPriceRules() ([]M, error) {
	active, err := c.plusActiveRules()
	if err != nil {
		return nil, err
	}
	live := map[int64]bool{}
	for _, r := range active {
		live[i64(r["id"])] = true
	}
	rows, err := c.All(`SELECT id, name, start_time, end_time, kind, value, active FROM price_rules ORDER BY active DESC, start_time COLLATE "C", id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"id": r["id"], "name": r["name"], "start": r["start_time"], "end": r["end_time"], "kind": r["kind"], "value": r["value"],
			"on": truthy(r["active"]), "live": live[i64(r["id"])]})
	}
	return out, nil
}

func (a *App) registerCommandMore(rt *router) {
	rt.staff("POST /command/price-rules/{id}/active", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"on": valid.Bool()}))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT id, name FROM price_rules WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		on := b["on"] == true
		v, word := 0, "off"
		if on {
			v, word = 1, "on"
		}
		if _, err := c.Run(`UPDATE price_rules SET active = ? WHERE id = ?`, v, r["id"]); err != nil {
			return err
		}
		if err := c.Audit("pricing.rule", str(r["name"])+" "+word); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	// Sales by the hour: today against a normal day (the same weekday over the last four weeks).
	rt.staff("GET /command/hours", "manager", func(c *C) error {
		loc := loadTZ(opsTZ(c))
		nowT := time.Now().In(loc)
		today := nowT.Format("2006-01-02")
		hourNow := nowT.Hour()
		hourOf := func(ts any) int { return parseTS(strings.Replace(str(ts), "T", " ", 1)).In(loc).Hour() }
		cents, checks, sum := make([]int64, 24), make([]int64, 24), make([]int64, 24)
		rows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, today)
		if err != nil {
			return err
		}
		for _, r := range rows {
			h := hourOf(r["paid_at"])
			cents[h] += i64(r["total_cents"])
			checks[h]++
		}
		weeks := int64(0)
		for k := 1; k <= 4; k++ {
			rows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, addDays(today, -7*k))
			if err != nil {
				return err
			}
			if len(rows) == 0 {
				continue
			}
			weeks++
			for _, r := range rows {
				sum[hourOf(r["paid_at"])] += i64(r["total_cents"])
			}
		}
		onClock, err := c.commandStaffByHour(today, loc)
		if err != nil {
			return err
		}
		hours := make([]M, 24)
		var soFar, soFarUsual, usualDay int64
		var peak any
		peakUsual := int64(0)
		for h := 0; h < 24; h++ {
			usual := int64(0)
			if weeks > 0 {
				usual = int64(math.Floor(float64(sum[h])/float64(weeks) + 0.5))
			}
			hours[h] = M{"h": h, "cents": cents[h], "checks": checks[h], "usual": usual, "staff": len(onClock[h])}
			if h <= hourNow {
				soFar += cents[h]
				soFarUsual += usual
			}
			usualDay += usual
			if usual > 0 && usual > peakUsual {
				peak, peakUsual = h, usual
			}
		}
		// The same weekday a year ago (52 weeks back), hour by hour.
		lyDay := addDays(today, -364)
		lyRows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, lyDay)
		if err != nil {
			return err
		}
		ly := make([]int64, 24)
		for _, r := range lyRows {
			ly[hourOf(r["paid_at"])] += i64(r["total_cents"])
		}
		var lyTotal, lySoFar int64
		for h := 0; h < 24; h++ {
			hours[h]["lastYear"] = ly[h]
			lyTotal += ly[h]
			if h <= hourNow {
				lySoFar += ly[h]
			}
		}
		var lastYear any
		if len(lyRows) > 0 {
			lastYear = M{"day": lyDay, "cents": lyTotal, "soFar": lySoFar, "checks": len(lyRows)}
		}
		// The owner's sales goal for today (a goal set for this date, else the weekday's), spread over the hours the way a normal day sells.
		goalDay, err := c.commandGoalDate(today)
		if err != nil {
			return err
		}
		soFarGoal := int64(0)
		for h := 0; h < 24; h++ {
			g := int64(0)
			if goalDay > 0 && usualDay > 0 {
				g = int64(math.Floor(float64(goalDay)*float64(i64(hours[h]["usual"]))/float64(usualDay) + 0.5))
			}
			hours[h]["goal"] = g
			if h <= hourNow {
				soFarGoal += g
			}
		}
		return c.JSON(M{"today": today, "weekday": commandWeekdays[commandWdOf(today)], "hourNow": hourNow, "weeks": weeks, "hours": hours,
			"soFar": M{"cents": soFar, "usual": soFarUsual, "goal": soFarGoal}, "usualDay": usualDay, "peakHour": peak, "goalDay": goalDay, "lastYear": lastYear})
	})

	// Sales goal per weekday (owner); Sunday is 0.
	rt.staff("GET /command/goals", "manager", func(c *C) error {
		out, err := c.commandGoals()
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	rt.staff("PUT /command/goals", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("goals", valid.Array(valid.Ordered("wd", valid.Int().Min(0).Max(6), "cents", valid.Int().Min(0).Max(100_000_000))).Min(1).Max(7)))
		if err != nil {
			return err
		}
		list, _ := b["goals"].([]any)
		seen := map[int64]bool{}
		type goal struct{ wd, cents int64 }
		goals := []goal{}
		for _, x := range list {
			m, _ := x.(M)
			if m == nil {
				if mm, ok := x.(map[string]any); ok {
					m = M(mm)
				}
			}
			wd := i64(m["wd"])
			if seen[wd] {
				return fail(400, "Each day can be listed once")
			}
			seen[wd] = true
			goals = append(goals, goal{wd, i64(m["cents"])})
		}
		for _, g := range goals {
			if g.cents > 0 {
				if _, err := c.Run(`INSERT INTO command_goals (wd, cents) VALUES (?, ?) ON CONFLICT (wd) DO UPDATE SET cents = excluded.cents`, g.wd, g.cents); err != nil {
					return err
				}
			} else if _, err := c.Run(`DELETE FROM command_goals WHERE wd = ?`, g.wd); err != nil {
				return err
			}
		}
		if err := c.Audit("command.goals", "Changed the daily sales goals"); err != nil {
			return err
		}
		out, err := c.commandGoals()
		if err != nil {
			return err
		}
		return c.JSON(out)
	})

	commandDayGoalView := func(c *C) error {
		out, err := c.commandGoals()
		if err != nil {
			return err
		}
		return c.JSON(out)
	}
	rt.staff("PUT /command/goals/day", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("day", valid.String(), "cents", valid.Int().Min(0).Max(100_000_000), "note", valid.String().Trim().Max(80).Optional()))
		if err != nil {
			return err
		}
		day, cents, note := str(b["day"]), i64(b["cents"]), str(b["note"])
		if !commandIsDay(day) {
			return fail(400, "Pick a date")
		}
		today := c.commandToday()
		if day < today {
			return fail(409, "Pick today or a later day")
		}
		if day > addDays(today, 366) {
			return fail(409, "Pick a day within the next year")
		}
		if _, err := c.Run(`INSERT INTO command_goal_days (day, cents, note) VALUES (?, ?, ?) ON CONFLICT (day) DO UPDATE SET cents = excluded.cents, note = excluded.note`, day, cents, note); err != nil {
			return err
		}
		what := "no goal"
		if cents > 0 {
			what = commandUSD(cents)
		}
		detail := "Set the sales goal for " + day + " to " + what
		if note != "" {
			detail += " (" + note + ")"
		}
		if err := c.Audit("command.goal_day", detail); err != nil {
			return err
		}
		return commandDayGoalView(c)
	})
	rt.staff("DELETE /command/goals/day/{day}", "owner", func(c *C) error {
		day := c.Param("day")
		if !commandIsDay(day) {
			return fail(400, "Pick a date")
		}
		r, err := c.Run(`DELETE FROM command_goal_days WHERE day = ?`, day)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return fail(404, "No goal is set for that day")
		}
		if err := c.Audit("command.goal_day", "Removed the sales goal for "+day+"; the weekday goal applies again"); err != nil {
			return err
		}
		return commandDayGoalView(c)
	})

	// A week (Monday to Sunday) against the same days a year ago (52 weeks back); ago=0 is this week.
	rt.staff("GET /command/week-vs-last-year", "manager", func(c *C) error {
		ago := 0
		if raw := c.Q("ago"); commandHourRE.MatchString(raw) {
			v, _ := strconv.Atoi(raw)
			ago = min(52, v)
		}
		today := c.commandToday()
		monday := addDays(today, -((commandWdOf(today)+6)%7)-7*ago)
		days := []M{}
		var cents, checks, lyCents, lyChecks int64
		for i := 0; i < 7; i++ {
			day := addDays(monday, i)
			ly := addDays(day, -364)
			future := day > today
			var ac, an int64
			if !future {
				var err error
				if ac, an, err = c.commandSalesOn(day); err != nil {
					return err
				}
			}
			bc, bn, err := c.commandSalesOn(ly)
			if err != nil {
				return err
			}
			days = append(days, M{"day": day, "weekday": commandWeekdays[commandWdOf(day)], "cents": ac, "checks": an, "lastYearDay": ly, "lastYearCents": bc, "lastYearChecks": bn, "future": future, "today": day == today})
			if !future {
				cents, checks, lyCents, lyChecks = cents+ac, checks+an, lyCents+bc, lyChecks+bn
			}
		}
		var pct any
		if lyCents > 0 {
			pct = math.Floor(float64((cents-lyCents)*1000)/float64(lyCents)+0.5) / 10
		}
		return c.JSON(M{"ago": ago, "weekStart": monday, "days": days, "totals": M{"cents": cents, "checks": checks, "lastYearCents": lyCents, "lastYearChecks": lyChecks, "changePct": pct}})
	})

	// Goal results: the last days against their goals, and one push a day about yesterday.
	a.G["goalResultSweep"] = func(c *C, args ...any) (any, error) { return c.commandGoalSweep() }
	a.every("goal results", time.Hour, func(c *C) error { _, err := c.commandGoalSweep(); return err })
	goalView := func(c *C) (M, error) {
		n := 7
		if raw := c.Q("days"); commandHourRE.MatchString(raw) {
			if v, _ := strconv.Atoi(raw); v >= 1 {
				n = min(28, v)
			}
		}
		out, err := c.commandGoalResults(n)
		if err != nil {
			return nil, err
		}
		last, err := c.One(`SELECT day, text, at FROM command_goal_results ORDER BY day DESC LIMIT 1`)
		if err != nil {
			return nil, err
		}
		if last != nil {
			out["lastPush"] = M{"day": last["day"], "text": last["text"], "at": last["at"]}
		} else {
			out["lastPush"] = nil
		}
		return out, nil
	}
	// Suggested goals: each weekday's average sales over the last N weeks, plus a percentage, rounded to whole dollars.
	rt.staff("GET /command/goals/suggest", "manager", func(c *C) error {
		weeks, pct := 8, 5
		if raw := c.Q("weeks"); commandHourRE.MatchString(raw) {
			if v, _ := strconv.Atoi(raw); v >= 1 {
				weeks = min(26, v)
			}
		}
		if raw := c.Q("pct"); commandPctRE.MatchString(raw) {
			v, _ := strconv.Atoi(raw)
			pct = max(-50, min(50, v))
		}
		today := c.commandToday()
		// from=lastyear: the same weeks a year ago (52 weeks back, from today on), counting only days that had sales then.
		lastYear := c.Q("from") == "lastyear"
		first := addDays(today, -weeks*7)
		if lastYear {
			first = addDays(today, -364)
		}
		last := addDays(first, weeks*7-1)
		goals := []M{}
		for wd, name := range commandWeekdays {
			var sum, n int64
			for k := 0; k < weeks*7; k++ {
				d := addDays(first, k)
				if commandWdOf(d) != wd {
					continue
				}
				s, checks, err := c.commandSalesOn(d)
				if err != nil {
					return err
				}
				if lastYear && checks == 0 {
					continue
				}
				sum += s
				n++
			}
			var avg, cents int64
			if n > 0 {
				avg = int64(math.Floor(float64(sum)/float64(n) + 0.5))
			}
			if avg > 0 {
				cents = int64(math.Floor(float64(avg*int64(100+pct))/10000+0.5)) * 100
			}
			now, err := c.commandGoal(wd)
			if err != nil {
				return err
			}
			goals = append(goals, M{"wd": wd, "name": name, "avgCents": avg, "cents": cents, "nowCents": now, "days": n})
		}
		from := "recent"
		if lastYear {
			from = "lastyear"
		}
		return c.JSON(M{"weeks": weeks, "pct": pct, "from": from, "firstDay": first, "lastDay": last, "goals": goals})
	})
	rt.staff("GET /command/goals/results", "manager", func(c *C) error {
		v, err := goalView(c)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /command/goals/results/check", "manager", func(c *C) error {
		sent, err := c.commandGoalSweep()
		if err != nil {
			return err
		}
		v, err := goalView(c)
		if err != nil {
			return err
		}
		v["sent"] = sent
		return c.JSON(v)
	})

	// When the store sells: average sales and people on the clock by weekday and hour.
	rt.staff("GET /command/heatmap", "manager", func(c *C) error {
		weeks := 8
		if raw := c.Q("weeks"); commandHourRE.MatchString(raw) {
			if n, _ := strconv.Atoi(raw); n >= 1 {
				weeks = min(26, n)
			}
		}
		loc := loadTZ(opsTZ(c))
		today := time.Now().In(loc).Format("2006-01-02")
		to, from := addDays(today, -1), addDays(today, -7*weeks)
		var sums, staffSum [7][24]int64
		var days [7]int64
		wdOf := func(d string) int { t, _ := time.Parse("2006-01-02", d); return int(t.Weekday()) }
		for d := from; d <= to; d = addDays(d, 1) {
			wd := wdOf(d)
			days[wd]++
			clock, err := c.commandStaffByHour(d, loc)
			if err != nil {
				return err
			}
			for h := 0; h < 24; h++ {
				staffSum[wd][h] += int64(len(clock[h]))
			}
		}
		rows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) BETWEEN ? AND ?`, from, to)
		if err != nil {
			return err
		}
		for _, r := range rows {
			t := parseTS(strings.Replace(str(r["paid_at"]), "T", " ", 1)).In(loc)
			sums[int(t.Weekday())][t.Hour()] += i64(r["total_cents"])
		}
		cells := []M{}
		max := int64(0)
		for wd := 0; wd < 7; wd++ {
			for h := 0; h < 24; h++ {
				n := days[wd]
				var cents int64
				staffAvg := 0.0
				if n > 0 {
					cents = int64(math.Floor(float64(sums[wd][h])/float64(n) + 0.5))
					staffAvg = math.Round(float64(staffSum[wd][h]*10)/float64(n)) / 10
				}
				if cents > max {
					max = cents
				}
				if cents > 0 || staffAvg > 0 {
					var per any
					if staffAvg > 0 {
						per = int64(math.Floor(float64(cents)/staffAvg + 0.5))
					}
					cells = append(cells, M{"wd": wd, "h": h, "cents": cents, "staff": staffAvg, "perPerson": per})
				}
			}
		}
		dayList := []M{}
		for wd, name := range commandWeekdays {
			dayList = append(dayList, M{"wd": wd, "name": name, "count": days[wd]})
		}
		return c.JSON(M{"weeks": weeks, "from": from, "to": to, "days": dayList, "cells": cells, "max": max})
	})

	// One hour of today: the checks paid in it and who was on the clock.
	rt.staff("GET /command/hours/{hour}", "manager", func(c *C) error {
		raw := c.Param("hour")
		if !commandHourRE.MatchString(raw) {
			return fail(400, "Pick an hour from 0 to 23")
		}
		hr, _ := strconv.Atoi(raw)
		if hr > 23 {
			return fail(400, "Pick an hour from 0 to 23")
		}
		loc := loadTZ(opsTZ(c))
		today := time.Now().In(loc).Format("2006-01-02")
		rows, err := c.All(`SELECT id, number, paid_at, total_cents, tip_cents, COALESCE(source,'staff') source, customer_name,
				(SELECT COALESCE(SUM(qty),0) FROM order_items WHERE order_id = orders.id) items,
				(SELECT name FROM users WHERE id = orders.created_by) taken_by
			FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ? ORDER BY paid_at, id`, today)
		if err != nil {
			return err
		}
		orders := []M{}
		total := int64(0)
		for _, o := range rows {
			if parseTS(strings.Replace(str(o["paid_at"]), "T", " ", 1)).In(loc).Hour() != hr {
				continue
			}
			var customer, takenBy any
			if s := str(o["customer_name"]); s != "" {
				customer = s
			}
			if s := str(o["taken_by"]); s != "" {
				takenBy = s
			}
			total += i64(o["total_cents"])
			orders = append(orders, M{"id": o["id"], "number": o["number"], "paidAt": o["paid_at"], "clock": parseTS(strings.Replace(str(o["paid_at"]), "T", " ", 1)).In(loc).Format("15:04"), "cents": o["total_cents"], "tipCents": o["tip_cents"],
				"source": o["source"], "customer": customer, "items": i64(o["items"]), "takenBy": takenBy})
		}
		onClock, err := c.commandStaffByHour(today, loc)
		if err != nil {
			return err
		}
		namesOf := func(ids map[int64]bool) ([]string, error) {
			people := []string{}
			if len(ids) == 0 {
				return people, nil
			}
			args := []any{}
			marks := []string{}
			for id := range ids {
				args = append(args, id)
				marks = append(marks, "?")
			}
			us, err := c.All(`SELECT name FROM users WHERE id IN (`+strings.Join(marks, ",")+`) ORDER BY name, id`, args...)
			if err != nil {
				return nil, err
			}
			for _, u := range us {
				people = append(people, str(u["name"]))
			}
			return people, nil
		}
		people, err := namesOf(onClock[hr])
		if err != nil {
			return err
		}
		// The same hour a week ago, to compare.
		week := addDays(today, -7)
		before, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ? ORDER BY paid_at, id`, week)
		if err != nil {
			return err
		}
		var wCents, wChecks int64
		for _, o := range before {
			if parseTS(strings.Replace(str(o["paid_at"]), "T", " ", 1)).In(loc).Hour() == hr {
				wCents += i64(o["total_cents"])
				wChecks++
			}
		}
		weekClock, err := c.commandStaffByHour(week, loc)
		if err != nil {
			return err
		}
		weekPeople, err := namesOf(weekClock[hr])
		if err != nil {
			return err
		}
		return c.JSON(M{"today": today, "h": hr, "cents": total, "checks": len(orders), "orders": orders, "staff": people,
			"lastWeek": M{"day": week, "cents": wCents, "checks": wChecks, "staff": weekPeople}})
	})

	// Each person's Today page in the Command Center: which widgets show, and in what order.
	rt.staff("GET /command/layout", "manager", func(c *C) error {
		out, err := c.commandLayout()
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	rt.staff("PUT /command/layout", "manager", func(c *C) error {
		js, err := commandSectionsBody(c)
		if err != nil {
			return err
		}
		return c.commandSaveLayout(c.U.ID, js)
	})
	rt.staff("DELETE /command/layout", "manager", func(c *C) error {
		if _, err := c.Run(`DELETE FROM command_layouts WHERE user_id = ?`, c.U.ID); err != nil {
			return err
		}
		out, err := c.commandLayout()
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	// The owner can set a standard layout for the team (kept as user 0); a person's own layout wins over it.
	rt.staff("PUT /command/layout/standard", "owner", func(c *C) error {
		js, err := commandSectionsBody(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO command_layouts (user_id, sections, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET sections = excluded.sections, updated_at = excluded.updated_at`,
			commandTeam, js, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("command.layout", "Set the standard Command Center layout"); err != nil {
			return err
		}
		out, err := c.commandLayout()
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	rt.staff("DELETE /command/layout/standard", "owner", func(c *C) error {
		if _, err := c.Run(`DELETE FROM command_layouts WHERE user_id = ?`, commandTeam); err != nil {
			return err
		}
		if err := c.Audit("command.layout", "Cleared the standard Command Center layout"); err != nil {
			return err
		}
		out, err := c.commandLayout()
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
}

// commandTeam is the command_layouts row that holds the owner's standard layout for the team.
const commandTeam = 0

var commandHourRE = regexp.MustCompile(`^\d{1,2}$`)

// commandSectionsBody checks a layout body the way sectionsBody() does and returns it as stored JSON.
func commandSectionsBody(c *C) (string, error) {
	b, err := c.Body(valid.Ordered("sections", valid.Array(valid.Ordered("id", valid.Enum(commandSections...), "hidden", valid.Bool().Default(false))).Min(1).Max(len(commandSections))))
	if err != nil {
		return "", err
	}
	list, _ := b["sections"].([]any)
	seen := map[string]bool{}
	saved := []M{}
	allHidden := true
	for _, x := range list {
		m, _ := x.(M)
		if m == nil {
			if mm, ok := x.(map[string]any); ok {
				m = M(mm)
			}
		}
		id := str(m["id"])
		if seen[id] {
			return "", fail(400, "Each section can be listed once")
		}
		seen[id] = true
		hidden := m["hidden"] == true
		if !hidden {
			allHidden = false
		}
		saved = append(saved, M{"id": id, "hidden": hidden})
	}
	if allHidden {
		return "", fail(400, "Keep at least one section showing")
	}
	js, _ := json.Marshal(saved)
	return string(js), nil
}

func (c *C) commandSaveLayout(userID any, js string) error {
	if _, err := c.Run(`INSERT INTO command_layouts (user_id, sections, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET sections = excluded.sections, updated_at = excluded.updated_at`,
		userID, js, store.Now()); err != nil {
		return err
	}
	out, err := c.commandLayout()
	if err != nil {
		return err
	}
	return c.JSON(out)
}

// commandStaffByHour is staffByHour(): each shift walked in five-minute steps from clock-in to clock-out (or now);
// each step on today marks its hour. Shifts left open count back 36 hours at most.
func (c *C) commandStaffByHour(today string, loc *time.Location) ([]map[int64]bool, error) {
	out := make([]map[int64]bool, 24)
	for i := range out {
		out[i] = map[int64]bool{}
	}
	rows, err := c.All(`SELECT user_id, clock_in, clock_out FROM shifts WHERE (clock_out IS NULL OR clock_out >= ?) AND clock_in < ? ORDER BY id`, addDays(today, -1)+" 00:00:00", addDays(today, 2)+" 00:00:00")
	if err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	ms := func(ts any) int64 { return parseTS(strings.Replace(str(ts), "T", " ", 1)).UnixMilli() }
	lo := ms(addDays(today, -1) + " 00:00:00")
	for _, s := range rows {
		end := now
		closed := s["clock_out"] != nil && str(s["clock_out"]) != ""
		if closed {
			end = min(ms(s["clock_out"]), now)
		}
		// A closed shift is walked from the day before at the earliest; one left open counts back 36 hours at most.
		start := max(ms(s["clock_in"]), now-36*3600*1000)
		if closed {
			start = max(ms(s["clock_in"]), lo)
		}
		uid := i64(s["user_id"])
		for t := start; t < end; t += 5 * 60 * 1000 {
			d := time.UnixMilli(t).In(loc)
			if d.Format("2006-01-02") == today {
				out[d.Hour()][uid] = true
			}
		}
	}
	return out, nil
}

var commandSections = []string{"needs", "kpi", "hours", "autopilot", "inspect", "chart", "best", "products", "close", "rules", "live", "locations"}

// commandShown is the standard layout; the other widgets start hidden.
var commandShown = map[string]bool{"needs": true, "kpi": true, "hours": true, "autopilot": true, "inspect": true}

// commandLayout is layoutOf(): the saved order first (unknown or repeated ids dropped), then any section not saved yet.
func (c *C) commandLayout() (M, error) {
	r, err := c.One(`SELECT sections FROM command_layouts WHERE user_id = ?`, c.U.ID)
	if err != nil {
		return nil, err
	}
	t, err := c.One(`SELECT sections FROM command_layouts WHERE user_id = ?`, commandTeam)
	if err != nil {
		return nil, err
	}
	use := r
	if use == nil {
		use = t
	}
	var saved []struct {
		ID     any `json:"id"`
		Hidden any `json:"hidden"`
	}
	if use != nil {
		if json.Unmarshal([]byte(str(use["sections"])), &saved) != nil {
			saved = nil
		}
	}
	known := map[string]bool{}
	for _, id := range commandSections {
		known[id] = true
	}
	seen := map[string]bool{}
	out := []M{}
	for _, x := range saved {
		id, ok := x.ID.(string)
		if !ok || !known[id] || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, M{"id": id, "hidden": truthy(x.Hidden)})
	}
	for _, id := range commandSections {
		if !seen[id] {
			out = append(out, M{"id": id, "hidden": !commandShown[id]})
		}
	}
	return M{"sections": out, "custom": r != nil, "teamStandard": t != nil}, nil
}

var commandPctRE = regexp.MustCompile(`^-?\d{1,2}$`)

var commandWeekdays = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}

func (c *C) commandGoal(wd int) (int64, error) {
	r, err := c.One(`SELECT cents FROM command_goals WHERE wd = ?`, wd)
	if err != nil || r == nil {
		return 0, err
	}
	return i64(r["cents"]), nil
}

func (c *C) commandGoals() (M, error) {
	out := []M{}
	for wd, name := range commandWeekdays {
		g, err := c.commandGoal(wd)
		if err != nil {
			return nil, err
		}
		out = append(out, M{"wd": wd, "name": name, "cents": g})
	}
	rows, err := c.All(`SELECT day, cents, note FROM command_goal_days WHERE day >= ? ORDER BY day`, addDays(c.commandToday(), -30))
	if err != nil {
		return nil, err
	}
	days := []M{}
	for _, r := range rows {
		day := str(r["day"])
		usual, err := c.commandGoal(commandWdOf(day))
		if err != nil {
			return nil, err
		}
		days = append(days, M{"day": day, "weekday": commandWeekdays[commandWdOf(day)], "cents": i64(r["cents"]), "note": str(r["note"]), "usualCents": usual})
	}
	return M{"goals": out, "days": days}, nil
}

var commandDayRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func commandIsDay(d string) bool {
	if !commandDayRE.MatchString(d) {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

// commandGoalDayRow is the goal set for one date, if any.
func (c *C) commandGoalDayRow(day string) (M, error) {
	return c.One(`SELECT cents, note FROM command_goal_days WHERE day = ?`, day)
}

// commandGoalDate is the goal for a date: a goal set for that date wins over the weekday's goal (0 there: no goal).
func (c *C) commandGoalDate(day string) (int64, error) {
	r, err := c.commandGoalDayRow(day)
	if err != nil {
		return 0, err
	}
	if r != nil {
		return i64(r["cents"]), nil
	}
	return c.commandGoal(commandWdOf(day))
}

func commandWdOf(day string) int { t, _ := time.Parse("2006-01-02", day); return int(t.Weekday()) }

func commandUSD(c int64) string {
	if c < 0 {
		c = -c
	}
	return "$" + dollars(c)
}

func (c *C) commandSalesOn(day string) (int64, int64, error) {
	r, err := c.One(`SELECT COALESCE(SUM(total_cents), 0) c, COUNT(*) n FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, day)
	if err != nil || r == nil {
		return 0, 0, err
	}
	return i64(r["c"]), i64(r["n"]), nil
}

func (c *C) commandKeptGoals() (map[string]int64, error) {
	rows, err := c.All(`SELECT day, goal_cents FROM command_goal_results`)
	if err != nil {
		return nil, err
	}
	kept := map[string]int64{}
	for _, r := range rows {
		kept[str(r["day"])] = i64(r["goal_cents"])
	}
	return kept, nil
}

func (c *C) commandGoalOn(day string, kept map[string]int64) (int64, error) {
	if g, ok := kept[day]; ok {
		return g, nil
	}
	return c.commandGoalDate(day)
}

// commandGoalStreak is the days in a row the goal was hit, counting back from yesterday (up to a year); days without a
// goal are skipped.
func (c *C) commandGoalStreak(today string, kept map[string]int64) (int, error) {
	streak := 0
	for k := 1; k <= 366; k++ {
		day := addDays(today, -k)
		goal, err := c.commandGoalOn(day, kept)
		if err != nil {
			return 0, err
		}
		if goal <= 0 {
			continue
		}
		sales, _, err := c.commandSalesOn(day)
		if err != nil {
			return 0, err
		}
		if sales < goal {
			break
		}
		streak++
	}
	return streak, nil
}

func (c *C) commandToday() string { return time.Now().In(loadTZ(opsTZ(c))).Format("2006-01-02") }

func (c *C) commandGoalResults(n int) (M, error) {
	today := c.commandToday()
	kept, err := c.commandKeptGoals()
	if err != nil {
		return nil, err
	}
	days := []M{}
	hitDays, goalDays := 0, 0
	for k := n - 1; k >= 0; k-- {
		day := addDays(today, -k)
		goal, err := c.commandGoalOn(day, kept)
		if err != nil {
			return nil, err
		}
		sales, checks, err := c.commandSalesOn(day)
		if err != nil {
			return nil, err
		}
		var hit any
		if goal > 0 {
			hit = sales >= goal
			if day != today {
				goalDays++
				if sales >= goal {
					hitDays++
				}
			}
		}
		ly, _, err := c.commandSalesOn(addDays(day, -364))
		if err != nil {
			return nil, err
		}
		note := ""
		if r, err := c.commandGoalDayRow(day); err != nil {
			return nil, err
		} else if r != nil {
			note = str(r["note"])
		}
		days = append(days, M{"day": day, "weekday": commandWeekdays[commandWdOf(day)], "note": note, "goalCents": goal, "salesCents": sales, "checks": checks, "today": day == today, "hit": hit, "lastYearCents": ly})
	}
	streak, err := c.commandGoalStreak(today, kept)
	if err != nil {
		return nil, err
	}
	return M{"days": days, "streak": streak, "hitDays": hitDays, "goalDays": goalDays}, nil
}

// commandLastYearText is " Last year: $X (up 12%)." for the same weekday 52 weeks back, or "" without sales then.
func commandLastYearText(sales, ly int64) string {
	if ly <= 0 {
		return ""
	}
	diff := sales - ly
	if diff < 0 {
		diff = -diff
	}
	pc := int64(math.Floor(float64(diff*100)/float64(ly) + 0.5))
	if pc == 0 {
		return " Last year: " + commandUSD(ly) + ", the same."
	}
	dir := "up"
	if sales < ly {
		dir = "down"
	}
	return fmt.Sprintf(" Last year: %s (%s %d%%).", commandUSD(ly), dir, pc)
}

func commandGoalText(day string, goal, sales, ly int64, streak int) string {
	name := commandWeekdays[commandWdOf(day)]
	if sales >= goal {
		s := fmt.Sprintf("%s: %s, goal %s. Goal hit by %s", name, commandUSD(sales), commandUSD(goal), commandUSD(sales-goal))
		if streak > 1 {
			s += fmt.Sprintf(", %d days in a row", streak)
		}
		return s + "." + commandLastYearText(sales, ly)
	}
	pc := int64(math.Floor(float64(sales*100)/float64(goal) + 0.5))
	return fmt.Sprintf("%s: %s, goal %s. Missed by %s (%d%% of the goal).", name, commandUSD(sales), commandUSD(goal), commandUSD(goal-sales), pc) + commandLastYearText(sales, ly)
}

// commandGoalSweep pushes owners and managers once about yesterday against its goal; it answers 1 when it sent.
func (c *C) commandGoalSweep() (int, error) {
	today := c.commandToday()
	day := addDays(today, -1)
	goal, err := c.commandGoalDate(day)
	if err != nil || goal <= 0 {
		return 0, err
	}
	if r, err := c.One(`SELECT 1 x FROM command_goal_results WHERE day = ?`, day); err != nil || r != nil {
		return 0, err
	}
	sales, _, err := c.commandSalesOn(day)
	if err != nil {
		return 0, err
	}
	kept, err := c.commandKeptGoals()
	if err != nil {
		return 0, err
	}
	streak, err := c.commandGoalStreak(today, kept)
	if err != nil {
		return 0, err
	}
	ly, _, err := c.commandSalesOn(addDays(day, -364))
	if err != nil {
		return 0, err
	}
	text := commandGoalText(day, goal, sales, ly, streak)
	r, err := c.Run(`INSERT OR IGNORE INTO command_goal_results (day, goal_cents, sales_cents, text, at) VALUES (?, ?, ?, ?, ?)`, day, goal, sales, text, store.Now())
	if err != nil || r.Changes == 0 {
		return 0, err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner", "manager"}, M{"title": c.S()["business_name"] + ": yesterday's sales goal", "body": text,
		"tag": "goal-" + day, "url": "/command/#sales/when"}, 0)
	return 1, nil
}
