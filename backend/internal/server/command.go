package server

import (
	"encoding/json"
	"fmt"
	"math"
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
		hours := make([]M, 24)
		var soFar, soFarUsual, usualDay int64
		var peak any
		peakUsual := int64(0)
		for h := 0; h < 24; h++ {
			usual := int64(0)
			if weeks > 0 {
				usual = int64(math.Floor(float64(sum[h])/float64(weeks) + 0.5))
			}
			hours[h] = M{"h": h, "cents": cents[h], "checks": checks[h], "usual": usual}
			if h <= hourNow {
				soFar += cents[h]
				soFarUsual += usual
			}
			usualDay += usual
			if usual > 0 && usual > peakUsual {
				peak, peakUsual = h, usual
			}
		}
		day, _ := time.Parse("2006-01-02", today)
		return c.JSON(M{"today": today, "weekday": day.Weekday().String(), "hourNow": hourNow, "weeks": weeks, "hours": hours,
			"soFar": M{"cents": soFar, "usual": soFarUsual}, "usualDay": usualDay, "peakHour": peak})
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
		b, err := c.Body(valid.Ordered("sections", valid.Array(valid.Ordered("id", valid.Enum(commandSections...), "hidden", valid.Bool().Default(false))).Min(1).Max(len(commandSections))))
		if err != nil {
			return err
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
				return fail(400, "Each section can be listed once")
			}
			seen[id] = true
			hidden := m["hidden"] == true
			if !hidden {
				allHidden = false
			}
			saved = append(saved, M{"id": id, "hidden": hidden})
		}
		if allHidden {
			return fail(400, "Keep at least one section showing")
		}
		js, _ := json.Marshal(saved)
		if _, err := c.Run(`INSERT INTO command_layouts (user_id, sections, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET sections = excluded.sections, updated_at = excluded.updated_at`,
			c.U.ID, string(js), store.Now()); err != nil {
			return err
		}
		out, err := c.commandLayout()
		if err != nil {
			return err
		}
		return c.JSON(out)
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
}

var commandSections = []string{"needs", "kpi", "hours", "autopilot", "chart", "best", "products", "close", "rules", "live", "locations"}

// commandShown is the standard layout; the other widgets start hidden.
var commandShown = map[string]bool{"needs": true, "kpi": true, "hours": true, "autopilot": true}

// commandLayout is layoutOf(): the saved order first (unknown or repeated ids dropped), then any section not saved yet.
func (c *C) commandLayout() (M, error) {
	r, err := c.One(`SELECT sections FROM command_layouts WHERE user_id = ?`, c.U.ID)
	if err != nil {
		return nil, err
	}
	var saved []struct {
		ID     any `json:"id"`
		Hidden any `json:"hidden"`
	}
	if r != nil {
		if json.Unmarshal([]byte(str(r["sections"])), &saved) != nil {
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
	return M{"sections": out, "custom": r != nil}, nil
}
