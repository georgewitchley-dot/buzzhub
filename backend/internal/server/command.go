package server

import (
	"fmt"
	"math"
	"strings"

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
		tv, err := c.Val(`SELECT localtoday() d`)
		if err != nil {
			return err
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
				return err
			}
		}
		m := sp[4]
		avg := int64(0)
		if n := i64(m["checks"]); n > 0 {
			avg = int64(math.Floor(float64(i64(m["cents"]))/float64(n) + 0.5))
		}
		byDayRows, err := c.All(`SELECT localdate(paid_at) d, SUM(total_cents)::bigint cents, COUNT(*)::bigint checks FROM orders WHERE `+paid+` AND localdate(paid_at) BETWEEN ? AND ? GROUP BY localdate(paid_at)`, addDays(today, -13), today)
		if err != nil {
			return err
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
			return err
		}
		channels := []M{}
		for _, r := range chRows {
			channels = append(channels, M{"source": r["source"], "cents": i64(r["cents"]), "checks": i64(r["checks"])})
		}
		topRows, err := c.All(`SELECT oi.name, SUM(oi.qty)::bigint qty FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at IS NOT NULL AND o.status <> 'void'
      AND localdate(o.paid_at) BETWEEN ? AND ? GROUP BY oi.name ORDER BY qty DESC, oi.name COLLATE "C" LIMIT 8`, addDays(today, -29), today)
		if err != nil {
			return err
		}
		top := []M{}
		for _, r := range topRows {
			top = append(top, M{"name": r["name"], "qty": i64(r["qty"])})
		}
		items, err := c.All(`SELECT id, name, category, price_cents, active, stock, low_stock FROM menu_items ORDER BY category COLLATE "C", sort, id`)
		if err != nil {
			return err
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
			return err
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
			return err
		}
		open, err := c.N(`SELECT COUNT(*) c FROM orders WHERE status IN ('open','sent','ready')`)
		if err != nil {
			return err
		}
		return c.JSON(M{
			"today": today,
			"sales": M{"today": sp[0], "yesterday": sp[1], "week": sp[2], "weekBefore": sp[3], "month": sp[4], "monthBefore": sp[5], "avgCheckCents": avg},
			"days":  days, "channels": channels, "top": top,
			"products": M{"total": len(items), "active": active, "off": len(offItems), "soldOut": len(soldOut), "low": len(low),
				"offItems": offItems, "soldOutItems": soldOut, "lowItems": low},
			"online":     M{"level": level, "manual": truthy(rush["manual"]), "until": until, "reason": str(rush["reason"]), "enabled": c.S()["online_enabled"] == "1"},
			"customers":  M{"total": i64(cust["total"]), "new30": i64(cust["new30"])},
			"openOrders": open,
		})
	})
}
