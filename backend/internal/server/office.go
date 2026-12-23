package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of office.js (round 25): licenses and permits with renewal alerts, service contacts, lost and
// found, keys and gear sign-out, menu price history, customer privacy requests (export / erase),
// opening hours and closed days, staff quizzes, and a guest watch list.

func init() { modules = append(modules, (*App).registerOffice) }

var (
	officeDayRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	officeHMRE    = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	officeEmailRE = regexp.MustCompile(`^\S+@\S+\.\S+$`)
	officeErased  = regexp.MustCompile(`^erased-\d+@erased\.invalid$`)
	officeNonDig  = regexp.MustCompile(`\D`)
	officeLeadInt = regexp.MustCompile(`^\s*([+-]?\d+)`)
)

var (
	officePermitKinds  = []string{"license", "permit", "insurance", "inspection", "lease", "other"}
	officeContactKinds = []string{"repair", "supplier", "utility", "landlord", "security", "tech", "other"}
	officeGearKinds    = []string{"key", "fob", "alarm_code", "device", "radio", "uniform", "tool", "other"}
)

// officeHoursOK checks the hours_week setting: [] or 7 entries, each null or {open, close} as HH:MM.
func officeHoursOK(v string) bool {
	var a []any
	if json.Unmarshal([]byte(v), &a) != nil || a == nil {
		return false
	}
	if len(a) == 0 {
		return true
	}
	if len(a) != 7 {
		return false
	}
	for _, d := range a {
		if d == nil {
			continue
		}
		m, ok := d.(map[string]any)
		if !ok || len(m) != 2 {
			return false
		}
		o, ok1 := m["open"].(string)
		cl, ok2 := m["close"].(string)
		if !ok1 || !ok2 || !officeHMRE.MatchString(o) || !officeHMRE.MatchString(cl) {
			return false
		}
	}
	return true
}

func officeWeek(s map[string]string) []any {
	var a []any
	if json.Unmarshal([]byte(s["hours_week"]), &a) != nil || len(a) != 7 {
		return []any{}
	}
	return a
}

func officeDayDiff(a, b string) int64 {
	x, _ := time.Parse("2006-01-02", a)
	y, _ := time.Parse("2006-01-02", b)
	return int64(roundJS(x.Sub(y).Hours() / 24))
}

// officeLocalDay is the business-local date of a UTC 'YYYY-MM-DD HH:MM:SS' stamp.
func officeLocalDay(c *C, sql string) string {
	tz := c.S()["timezone"]
	if tz == "" {
		tz = "America/New_York"
	}
	t, err := time.Parse("2006-01-02 15:04:05", sql)
	if err != nil {
		return ""
	}
	return t.In(loadTZ(tz)).Format("2006-01-02")
}

func officeHoursSince(sql string) float64 {
	t, err := time.Parse("2006-01-02 15:04:05", sql)
	if err != nil {
		return 0
	}
	h := float64(roundJS(float64(time.Since(t).Milliseconds())/360000)) / 10
	if h < 0 {
		return 0
	}
	return h
}

func officeDigits(p any) string {
	d := officeNonDig.ReplaceAllString(str(p), "")
	if len(d) > 10 {
		d = d[len(d)-10:]
	}
	return d
}

// officeParseInt is Number.parseInt(v, 10): ok=false for NaN.
func officeParseInt(v string) (int64, bool) {
	m := officeLeadInt.FindStringSubmatch(v)
	if m == nil {
		return 0, false
	}
	var n int64
	fmt.Sscan(m[1], &n)
	return n, true
}

func officeBlank(v any) any {
	if v == nil || v == "" {
		return nil
	}
	return v
}

func officeOpt(max int) *valid.StringS { return valid.String().Trim().Max(max).Optional() }

func officeFmt(cents int64) string { return fmt.Sprintf("$%.2f", float64(cents)/100) }

func officeToday(c *C) string { return localNow(c.S()["timezone"]).Date }

func officeIsMgr(c *C) bool { return c.U != nil && (c.U.Role == "manager" || c.U.Role == "owner") }

func officeNum(s map[string]string, k string, def int64) int64 {
	if n, ok := officeParseInt(s[k]); ok && n != 0 {
		return n
	}
	return def
}

func (c *C) officePermitView(p store.Row, today string) M {
	var left any
	status := "none"
	if e := str(p["expires_on"]); p["expires_on"] != nil && e != "" {
		l := officeDayDiff(e, today)
		left = l
		soon := officeNum(c.S(), "permit_alert_days", 30)
		switch {
		case l < 0:
			status = "expired"
		case l <= soon:
			status = "soon"
		default:
			status = "ok"
		}
	}
	return M{"id": p["id"], "name": p["name"], "kind": p["kind"], "number": p["number"], "issuer": p["issuer"], "expires_on": p["expires_on"], "cost_cents": p["cost_cents"], "notes": p["notes"], "days_left": left, "status": status}
}

func (c *C) officeHoursToday(today string) (M, error) {
	week := officeWeek(c.S())
	shut, err := c.One(`SELECT reason FROM closures WHERE day = ?`, today)
	if err != nil {
		return nil, err
	}
	var slot any
	has := len(week) == 7
	if has {
		slot = week[dow(today)]
	}
	out := M{"day": today, "closed": shut != nil || (has && slot == nil), "reason": nil, "open": nil, "close": nil}
	if shut != nil {
		out["reason"] = shut["reason"]
	}
	if m, ok := slot.(map[string]any); ok {
		out["open"], out["close"] = m["open"], m["close"]
	}
	return out, nil
}

func (c *C) officePermitAlerts() (int, error) {
	s := c.S()
	today := officeToday(c)
	soon := officeNum(s, "permit_alert_days", 30)
	rows, err := c.All(`SELECT * FROM permits WHERE active = 1 AND expires_on IS NOT NULL ORDER BY id`)
	if err != nil {
		return 0, err
	}
	sent := 0
	for _, p := range rows {
		exp := str(p["expires_on"])
		left := officeDayDiff(exp, today)
		if left > soon {
			continue
		}
		st := "soon"
		if left < 0 {
			st = "expired"
		} else if left <= 7 {
			st = "week"
		}
		stage := exp + ":" + st
		if p["alerted"] != nil && str(p["alerted"]) == stage {
			continue
		}
		if _, err := c.Run(`UPDATE permits SET alerted = ? WHERE id = ?`, stage, p["id"]); err != nil {
			return sent, err
		}
		sent++
		title := fmt.Sprintf("%s: %s is due for renewal", s["business_name"], str(p["name"]))
		body := ""
		if left < 0 {
			title = fmt.Sprintf("%s: %s has expired", s["business_name"], str(p["name"]))
			body = fmt.Sprintf("It expired on %s. Renew it as soon as you can.", exp)
		} else {
			plural := "s"
			if left == 1 {
				plural = ""
			}
			body = fmt.Sprintf("It expires on %s (%d day%s).", exp, left, plural)
			if cc := i64(p["cost_cents"]); cc != 0 {
				body += " Last cost " + officeFmt(cc) + "."
			}
		}
		c.alertOwners(title, body, fmt.Sprintf("permit-%d", i64(p["id"])))
	}
	return sent, nil
}

func (c *C) officePriceSweep() (int, error) {
	seenRows, err := c.All(`SELECT item_id, cents FROM price_seen`)
	if err != nil {
		return 0, err
	}
	seen := map[int64]int64{}
	for _, r := range seenRows {
		seen[i64(r["item_id"])] = i64(r["cents"])
	}
	items, err := c.All(`SELECT id, name, price_cents FROM menu_items ORDER BY id`)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, m := range items {
		id, cents := i64(m["id"]), i64(m["price_cents"])
		old, ok := seen[id]
		if !ok {
			if _, err := c.Run(`INSERT OR IGNORE INTO price_seen (item_id, cents) VALUES (?,?)`, id, cents); err != nil {
				return n, err
			}
			continue
		}
		if old == cents {
			continue
		}
		if _, err := c.Run(`INSERT INTO price_changes (item_id, name, old_cents, new_cents) VALUES (?,?,?,?)`, id, m["name"], old, cents); err != nil {
			return n, err
		}
		if _, err := c.Run(`UPDATE price_seen SET cents = ? WHERE item_id = ?`, cents, id); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

func (c *C) officeWatchCheck(name, phone, email string) ([]store.Row, error) {
	n := strings.ToLower(strings.TrimSpace(name))
	p := officeDigits(phone)
	e := strings.ToLower(strings.TrimSpace(email))
	if n == "" && len(p) < 7 && e == "" {
		return []store.Row{}, nil
	}
	pp := ""
	if len(p) >= 7 {
		pp = p
	}
	return c.All(`SELECT id, name, level, reason FROM watch_list WHERE active = 1 AND ((? <> '' AND lower(name) = ?) OR (? <> '' AND phone = ?) OR (? <> '' AND email = ?)) ORDER BY CASE level WHEN 'ban' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, id`, n, n, pp, p, e, e)
}

func (a *App) registerOffice(rt *router) {
	a.every("permit alerts", time.Hour, func(c *C) error { _, err := c.officePermitAlerts(); return err })
	a.every("price sweep", 10*time.Minute, func(c *C) error { _, err := c.officePriceSweep(); return err })

	/* ===== 1. licenses and permits ===== */
	permitSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "kind", valid.Enum(officePermitKinds...).Default("license"), "number", officeOpt(60), "issuer", officeOpt(80),
			"expiresOn", valid.String().RegexMsg(officeDayRE.String(), "Pick the expiry date").Nullable().Optional(), "costCents", valid.Int().Min(0).Max(10_000_000).Default(0), "notes", officeOpt(500))
	}
	permitArgs := func(b valid.M) []any {
		return []any{b["name"], b["kind"], officeBlank(b["number"]), officeBlank(b["issuer"]), officeBlank(b["expiresOn"]), b["costCents"], officeBlank(b["notes"])}
	}
	rt.staff("GET /office/permits", "manager", func(c *C) error {
		today := officeToday(c)
		rows, err := c.All(`SELECT * FROM permits WHERE active = 1 ORDER BY expires_on IS NULL, expires_on, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, p := range rows {
			out = append(out, c.officePermitView(p, today))
		}
		return c.JSON(out)
	})
	rt.staff("POST /office/permits", "manager", func(c *C) error {
		b, err := c.Body(permitSchema())
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO permits (name, kind, number, issuer, expires_on, cost_cents, notes) VALUES (?,?,?,?,?,?,?)`, permitArgs(b)...)
		if err != nil {
			return err
		}
		if err := c.Audit("permit.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /office/permits/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(permitSchema())
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM permits WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		args := append(permitArgs(b), officeBlank(b["expiresOn"]), id)
		if _, err := c.Run(`UPDATE permits SET name=?, kind=?, number=?, issuer=?, expires_on=?, cost_cents=?, notes=?, alerted = CASE WHEN expires_on = ? THEN alerted ELSE NULL END WHERE id=?`, args...); err != nil {
			return err
		}
		if err := c.Audit("permit.update", str(b["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("DELETE /office/permits/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM permits WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE permits SET active = 0 WHERE id = ?`, id); err != nil {
			return err
		}
		if err := c.Audit("permit.remove", str(p["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})

	/* ===== 2. service contacts ===== */
	contactSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "company", officeOpt(80), "category", valid.Enum(officeContactKinds...).Default("other"), "phone", officeOpt(30),
			"email", valid.String().Trim().Max(120).Refine(func(v string) bool { return v == "" || officeEmailRE.MatchString(v) }, "Email looks wrong").Optional(), "notes", officeOpt(500), "emergency", valid.Bool().Default(false))
	}
	contactArgs := func(b valid.M) []any {
		em := 0
		if truthy(b["emergency"]) {
			em = 1
		}
		return []any{b["name"], officeBlank(b["company"]), b["category"], officeBlank(b["phone"]), officeBlank(b["email"]), officeBlank(b["notes"]), em}
	}
	rt.staff("GET /office/contacts", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM office_contacts ORDER BY emergency DESC, category, name, id`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /office/contacts", "manager", func(c *C) error {
		b, err := c.Body(contactSchema())
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO office_contacts (name, company, category, phone, email, notes, emergency) VALUES (?,?,?,?,?,?,?)`, contactArgs(b)...)
		if err != nil {
			return err
		}
		if err := c.Audit("contact.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /office/contacts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(contactSchema())
		if err != nil {
			return err
		}
		x, err := c.One(`SELECT 1 FROM office_contacts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE office_contacts SET name=?, company=?, category=?, phone=?, email=?, notes=?, emergency=? WHERE id=?`, append(contactArgs(b), id)...); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("DELETE /office/contacts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.One(`SELECT * FROM office_contacts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`DELETE FROM office_contacts WHERE id = ?`, id); err != nil {
			return err
		}
		if err := c.Audit("contact.remove", str(x["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})

	/* ===== 3. lost and found ===== */
	rt.staff("GET /office/lost", "staff", func(c *C) error {
		status := c.Q("status")
		switch status {
		case "held", "claimed", "disposed", "all":
		default:
			status = "held"
		}
		keep := officeNum(c.S(), "lost_keep_days", 30)
		today := officeToday(c)
		q := `SELECT l.*, u.name found_by_name, c.name closed_by_name FROM lost_items l LEFT JOIN users u ON u.id = l.found_by LEFT JOIN users c ON c.id = l.closed_by `
		var rows []store.Row
		var err error
		if status == "all" {
			rows, err = c.All(q + `ORDER BY l.id DESC LIMIT 300`)
		} else {
			rows, err = c.All(q+`WHERE l.status = ? ORDER BY l.id DESC LIMIT 300`, status)
		}
		if err != nil {
			return err
		}
		for _, l := range rows {
			days := officeDayDiff(today, officeLocalDay(c, str(l["found_at"])))
			l["days_held"] = days
			l["overdue"] = str(l["status"]) == "held" && days >= keep
		}
		return c.JSON(rows)
	})
	rt.staff("POST /office/lost", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("description", valid.String().Trim().Min(1).Max(200), "foundWhere", officeOpt(80), "notes", officeOpt(300)))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO lost_items (description, found_where, notes, found_by) VALUES (?,?,?,?)`, b["description"], officeBlank(b["foundWhere"]), officeBlank(b["notes"]), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("lost.add", str(b["description"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"id": r.LastID})
	})
	heldItem := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		l, err := c.One(`SELECT * FROM lost_items WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		if l == nil {
			return nil, notFound("Not found")
		}
		if str(l["status"]) != "held" {
			return nil, conflict("This item is already closed")
		}
		return l, nil
	}
	rt.staff("POST /office/lost/{id}/claim", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "contact", officeOpt(80)))
		if err != nil {
			return err
		}
		l, err := heldItem(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE lost_items SET status = 'claimed', claimed_name = ?, claimed_contact = ?, closed_how = 'returned', closed_by = ?, closed_at = datetime('now') WHERE id = ?`, b["name"], officeBlank(b["contact"]), c.U.ID, l["id"]); err != nil {
			return err
		}
		if err := c.Audit("lost.claim", fmt.Sprintf("%s → %s", str(l["description"]), str(b["name"]))); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("POST /office/lost/{id}/dispose", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("how", valid.Enum("donated", "discarded", "kept")))
		if err != nil {
			return err
		}
		l, err := heldItem(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE lost_items SET status = 'disposed', closed_how = ?, closed_by = ?, closed_at = datetime('now') WHERE id = ?`, b["how"], c.U.ID, l["id"]); err != nil {
			return err
		}
		if err := c.Audit("lost.dispose", fmt.Sprintf("%s (%s)", str(l["description"]), str(b["how"]))); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})

	/* ===== 4. keys and gear ===== */
	rt.staff("GET /office/gear", "staff", func(c *C) error {
		rows, err := c.All(`SELECT g.*, l.id loan_id, l.user_id, l.out_at, u.name user_name FROM gear g LEFT JOIN gear_loans l ON l.gear_id = g.id AND l.back_at IS NULL LEFT JOIN users u ON u.id = l.user_id WHERE g.active = 1 ORDER BY g.kind, g.name, g.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, g := range rows {
			var o any
			if g["loan_id"] != nil {
				o = M{"loanId": g["loan_id"], "userId": g["user_id"], "userName": g["user_name"], "outAt": g["out_at"], "hours": officeHoursSince(str(g["out_at"])), "mine": i64(g["user_id"]) == c.U.ID}
			}
			out = append(out, M{"id": g["id"], "name": g["name"], "kind": g["kind"], "tag": g["tag"], "notes": g["notes"], "out": o})
		}
		return c.JSON(out)
	})
	rt.staff("POST /office/gear", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "kind", valid.Enum(officeGearKinds...).Default("key"), "tag", officeOpt(30), "notes", officeOpt(200)))
		if err != nil {
			return err
		}
		if str(b["kind"]) == "alarm_code" && (alarmDigitsRx.MatchString(str(b["name"])) || alarmDigitsRx.MatchString(str(b["tag"])) || alarmDigitsRx.MatchString(str(b["notes"]))) {
			return bad(noAlarmCode)
		}
		r, err := c.Run(`INSERT INTO gear (name, kind, tag, notes) VALUES (?,?,?,?)`, b["name"], b["kind"], officeBlank(b["tag"]), officeBlank(b["notes"]))
		if err != nil {
			return err
		}
		if err := c.Audit("gear.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"id": r.LastID})
	})
	gearItem := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		g, err := c.One(`SELECT * FROM gear WHERE id = ? AND active = 1`, id)
		if err != nil {
			return nil, err
		}
		if g == nil {
			return nil, notFound("Not found")
		}
		return g, nil
	}
	openLoan := func(c *C, id any) (store.Row, error) {
		return c.One(`SELECT l.*, u.name user_name FROM gear_loans l LEFT JOIN users u ON u.id = l.user_id WHERE l.gear_id = ? AND l.back_at IS NULL`, id)
	}
	rt.staff("DELETE /office/gear/{id}", "manager", func(c *C) error {
		g, err := gearItem(c)
		if err != nil {
			return err
		}
		l, err := openLoan(c, g["id"])
		if err != nil {
			return err
		}
		if l != nil {
			return conflict("Check it back in first")
		}
		if _, err := c.Run(`UPDATE gear SET active = 0 WHERE id = ?`, g["id"]); err != nil {
			return err
		}
		if err := c.Audit("gear.remove", str(g["name"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("POST /office/gear/{id}/out", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("userId", valid.Int().Min(1)))
		if err != nil {
			return err
		}
		g, err := gearItem(c)
		if err != nil {
			return err
		}
		l, err := openLoan(c, g["id"])
		if err != nil {
			return err
		}
		if l != nil {
			who := str(l["user_name"])
			if l["user_name"] == nil || who == "" {
				who = "someone"
			}
			return conflict("Already signed out to " + who)
		}
		u, err := c.One(`SELECT * FROM users WHERE id = ? AND active = 1`, b["userId"])
		if err != nil {
			return err
		}
		if u == nil {
			return bad("Pick someone on the team")
		}
		if _, err := c.Run(`INSERT INTO gear_loans (gear_id, user_id, out_by) VALUES (?,?,?)`, g["id"], u["id"], c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("gear.out", fmt.Sprintf("%s → %s", str(g["name"]), str(u["name"]))); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("POST /office/gear/{id}/back", "staff", func(c *C) error {
		g, err := gearItem(c)
		if err != nil {
			return err
		}
		l, err := openLoan(c, g["id"])
		if err != nil {
			return err
		}
		if l == nil {
			return conflict("It is not signed out")
		}
		if _, err := c.Run(`UPDATE gear_loans SET back_at = datetime('now'), back_by = ? WHERE id = ?`, c.U.ID, l["id"]); err != nil {
			return err
		}
		who := str(l["user_name"])
		if l["user_name"] == nil || who == "" {
			who = "someone"
		}
		if err := c.Audit("gear.back", fmt.Sprintf("%s from %s", str(g["name"]), who)); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("GET /office/gear/{id}/history", "manager", func(c *C) error {
		g, err := gearItem(c)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT l.id, l.out_at, l.back_at, u.name user_name, o.name out_by_name, b.name back_by_name FROM gear_loans l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN users o ON o.id = l.out_by LEFT JOIN users b ON b.id = l.back_by WHERE l.gear_id = ? ORDER BY l.id DESC LIMIT 50`, g["id"])
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	a.registerGearCollect(rt)
	rt.staff("GET /office/gear/mine", "staff", func(c *C) error {
		rows, err := c.All(`SELECT g.id, g.name, g.kind, g.tag FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL ORDER BY g.name`, c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== 5. menu price history ===== */
	rt.staff("GET /office/prices", "manager", func(c *C) error {
		if _, err := c.officePriceSweep(); err != nil {
			return err
		}
		days := int64(90)
		if n, ok := officeParseInt(c.Q("days")); ok && n != 0 {
			days = n
		}
		days = min(730, max(1, days))
		rows, err := c.All(`SELECT * FROM price_changes WHERE at >= datetime('now', ?) ORDER BY id DESC LIMIT 300`, fmt.Sprintf("-%d days", days))
		if err != nil {
			return err
		}
		items := map[int64]bool{}
		ups, downs := 0, 0
		for _, r := range rows {
			o, n := i64(r["old_cents"]), i64(r["new_cents"])
			if o != 0 {
				r["pct"] = float64(roundJS(float64(n-o)/float64(o)*1000)) / 10
			} else {
				r["pct"] = nil
			}
			items[i64(r["item_id"])] = true
			if n > o {
				ups++
			} else if n < o {
				downs++
			}
		}
		return c.JSON(M{"days": days, "changes": rows, "items": len(items), "ups": ups, "downs": downs})
	})
	rt.staff("GET /office/prices/{id}", "manager", func(c *C) error {
		if _, err := c.officePriceSweep(); err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.One(`SELECT id, name, price_cents FROM menu_items WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if m == nil {
			return notFound("Not found")
		}
		ch, err := c.All(`SELECT * FROM price_changes WHERE item_id = ? ORDER BY id DESC LIMIT 100`, id)
		if err != nil {
			return err
		}
		return c.JSON(M{"item": m, "changes": ch})
	})

	/* ===== 6. customer privacy requests ===== */
	custLabel := func(cu store.Row) string { return fmt.Sprintf("#%d", i64(cu["id"])) }
	rt.staff("GET /office/privacy", "owner", func(c *C) error {
		rows, err := c.All(`SELECT p.*, u.name by_name FROM privacy_requests p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 200`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("GET /office/privacy/search", "owner", func(c *C) error {
		q := []rune(strings.TrimSpace(c.Q("q")))
		if len(q) > 60 {
			q = q[:60]
		}
		qs := string(q)
		if len(q) < 2 {
			return c.JSON([]any{})
		}
		like := "%" + qs + "%"
		rows, err := c.All(`SELECT id, name, email, phone, created_at FROM customers WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? ORDER BY id LIMIT 20`, like, like, like)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	customer := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		cu, err := c.One(`SELECT * FROM customers WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		if cu == nil {
			return nil, notFound("Not found")
		}
		return cu, nil
	}
	rt.staff("GET /office/privacy/{id}/export", "owner", func(c *C) error {
		cu, err := customer(c)
		if err != nil {
			return err
		}
		profile := M{}
		for k, v := range cu {
			if k != "pw_hash" && k != "session_version" && k != "card_token" {
				profile[k] = v
			}
		}
		id := cu["id"]
		data := M{"exportedAt": time.Now().UTC().Format("2006-01-02 15:04:05"), "business": c.S()["business_name"], "customer": profile}
		for _, part := range []struct{ k, q string }{
			{"bookings", `SELECT id, start_local, party_size, service_name, status, notes, created_at FROM bookings WHERE customer_id = ? ORDER BY id`},
			{"orders", `SELECT id, number, created_at, status, total_cents, tip_cents, paid_at FROM orders WHERE customer_id = ? ORDER BY id`},
			{"feedback", `SELECT id, rating, comment, responded_at FROM feedback WHERE customer_id = ? ORDER BY id`},
			{"memberships", `SELECT id, plan_id, status, started_at, current_until FROM memberships WHERE customer_id = ? ORDER BY id`},
			{"rewards", `SELECT id, title, status, created_at, redeemed_at FROM rewards WHERE customer_id = ? ORDER BY id`},
		} {
			rows, err := c.All(part.q, id)
			if err != nil {
				return err
			}
			data[part.k] = rows
		}
		note := []rune(strings.TrimSpace(c.Q("note")))
		if len(note) > 200 {
			note = note[:200]
		}
		if _, err := c.Run(`INSERT INTO privacy_requests (customer_id, label, kind, note, user_id) VALUES (?,?,'export',?,?)`, id, custLabel(cu), officeBlank(string(note)), c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("privacy.export", custLabel(cu)); err != nil {
			return err
		}
		return c.JSON(data)
	})
	rt.staff("POST /office/privacy/{id}/erase", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("confirm", valid.String().Refine(func(v string) bool { return v == "ERASE" }, "Type ERASE to confirm"), "note", officeOpt(200)))
		if err != nil {
			return err
		}
		cu, err := customer(c)
		if err != nil {
			return err
		}
		if officeErased.MatchString(str(cu["email"])) {
			return conflict("This customer was already erased")
		}
		id := cu["id"]
		buf := make([]byte, 24)
		_, _ = rand.Read(buf)
		if _, err := c.Run(`UPDATE customers SET name = 'Erased customer', email = ?, phone = NULL, pw_hash = ?, session_version = session_version + 1, birthday = NULL, notes = NULL, tags = '[]', marketing_opt_in = 0, card_token = NULL WHERE id = ?`,
			fmt.Sprintf("erased-%d@erased.invalid", i64(id)), hex.EncodeToString(buf), id); err != nil {
			return err
		}
		for _, q := range []string{`UPDATE bookings SET notes = NULL WHERE customer_id = ?`, `UPDATE feedback SET comment = NULL WHERE customer_id = ?`, `DELETE FROM push_subs WHERE customer_id = ?`} {
			if _, err := c.Run(q, id); err != nil {
				return err
			}
		}
		if _, err := c.Run(`INSERT INTO privacy_requests (customer_id, label, kind, note, user_id) VALUES (?,?,'erase',?,?)`, id, custLabel(cu), officeBlank(b["note"]), c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("privacy.erase", custLabel(cu)); err != nil {
			return err
		}
		c.Notify("customers")
		return c.OK()
	})

	/* ===== 7. opening hours and closed days ===== */
	rt.pub("GET /api/public/hours", func(c *C) error {
		today := officeToday(c)
		t, err := c.officeHoursToday(today)
		if err != nil {
			return err
		}
		cl, err := c.All(`SELECT day, reason FROM closures WHERE day >= ? AND day <= ? ORDER BY day`, today, addDays(today, 60))
		if err != nil {
			return err
		}
		return c.JSON(M{"week": officeWeek(c.S()), "today": t, "closures": cl})
	}, a.publicLim())
	rt.staff("GET /office/closures", "staff", func(c *C) error {
		today := officeToday(c)
		t, err := c.officeHoursToday(today)
		if err != nil {
			return err
		}
		cl, err := c.All(`SELECT * FROM closures WHERE day >= ? ORDER BY day`, addDays(today, -30))
		if err != nil {
			return err
		}
		return c.JSON(M{"today": t, "closures": cl})
	})
	rt.staff("POST /office/closures", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("day", valid.String().RegexMsg(officeDayRE.String(), "Pick a day"), "reason", valid.String().Trim().Min(1).Max(80)))
		if err != nil {
			return err
		}
		if str(b["day"]) < officeToday(c) {
			return bad("Pick today or a day ahead")
		}
		if _, err := c.Run(`INSERT INTO closures (day, reason) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET reason = excluded.reason`, b["day"], b["reason"]); err != nil {
			return err
		}
		if err := c.Audit("closure.add", str(b["day"])+" "+str(b["reason"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("DELETE /office/closures/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.One(`SELECT * FROM closures WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`DELETE FROM closures WHERE id = ?`, id); err != nil {
			return err
		}
		if err := c.Audit("closure.remove", str(x["day"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})

	/* ===== 8. staff quizzes ===== */
	questionsOf := func(c *C, id any) ([]M, error) {
		rows, err := c.All(`SELECT id, q, choices, answer FROM quiz_questions WHERE quiz_id = ? ORDER BY sort, id`, id)
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, r := range rows {
			var ch any
			_ = json.Unmarshal([]byte(str(r["choices"])), &ch)
			out = append(out, M{"id": r["id"], "q": r["q"], "choices": ch, "answer": r["answer"]})
		}
		return out, nil
	}
	rt.staff("GET /office/quizzes", "staff", func(c *C) error {
		rows, err := c.All(`SELECT q.*, (SELECT COUNT(*) FROM quiz_questions x WHERE x.quiz_id = q.id) questions FROM quizzes q WHERE q.active = 1 ORDER BY q.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, q := range rows {
			me, err := c.Get(`SELECT MAX(score_pct) best, MAX(passed) passed, COUNT(*) n FROM quiz_attempts WHERE quiz_id = ? AND user_id = ?`, q["id"], c.U.ID)
			if err != nil {
				return err
			}
			team, err := c.N(`SELECT COUNT(DISTINCT user_id) n FROM quiz_attempts WHERE quiz_id = ? AND passed = 1`, q["id"])
			if err != nil {
				return err
			}
			var best any
			if i64(me["n"]) != 0 {
				best = me["best"]
			}
			out = append(out, M{"id": q["id"], "title": q["title"], "pass_pct": q["pass_pct"], "questions": q["questions"], "myBest": best, "passed": truthy(me["passed"]), "teamPassed": team})
		}
		return c.JSON(out)
	})
	quizItem := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		q, err := c.One(`SELECT * FROM quizzes WHERE id = ? AND active = 1`, id)
		if err != nil {
			return nil, err
		}
		if q == nil {
			return nil, notFound("Not found")
		}
		return q, nil
	}
	rt.staff("GET /office/quizzes/{id}", "staff", func(c *C) error {
		q, err := quizItem(c)
		if err != nil {
			return err
		}
		qs, err := questionsOf(c, q["id"])
		if err != nil {
			return err
		}
		if !officeIsMgr(c) {
			for _, x := range qs {
				delete(x, "answer")
			}
		}
		return c.JSON(M{"id": q["id"], "title": q["title"], "pass_pct": q["pass_pct"], "questions": qs})
	})
	quizSchema := func() *valid.ObjectS {
		return valid.Ordered("title", valid.String().Trim().Min(1).Max(80), "passPct", valid.Int().Min(10).Max(100).Default(80),
			"questions", valid.Array(valid.Ordered("q", valid.String().Trim().Min(1).Max(300), "choices", valid.Array(valid.String().Trim().Min(1).Max(120)).Min(2).Max(6), "answer", valid.Int().Min(0))).Min(1).Max(40))
	}
	checkAnswers := func(b valid.M) error {
		for i, x := range b["questions"].([]any) {
			m := x.(valid.M)
			if i64(m["answer"]) >= int64(len(m["choices"].([]any))) {
				return bad(fmt.Sprintf("Question %d: pick the right answer", i+1))
			}
		}
		return nil
	}
	saveQuestions := func(c *C, id any, b valid.M) error {
		if _, err := c.Run(`DELETE FROM quiz_questions WHERE quiz_id = ?`, id); err != nil {
			return err
		}
		for i, x := range b["questions"].([]any) {
			m := x.(valid.M)
			ch, _ := json.Marshal(m["choices"])
			if _, err := c.Run(`INSERT INTO quiz_questions (quiz_id, q, choices, answer, sort) VALUES (?,?,?,?,?)`, id, m["q"], string(ch), m["answer"], i); err != nil {
				return err
			}
		}
		return nil
	}
	rt.staff("POST /office/quizzes", "manager", func(c *C) error {
		b, err := c.Body(quizSchema())
		if err != nil {
			return err
		}
		if err := checkAnswers(b); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO quizzes (title, pass_pct) VALUES (?,?)`, b["title"], b["passPct"])
		if err != nil {
			return err
		}
		if err := saveQuestions(c, r.LastID, b); err != nil {
			return err
		}
		if err := c.Audit("quiz.add", str(b["title"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /office/quizzes/{id}", "manager", func(c *C) error {
		b, err := c.Body(quizSchema())
		if err != nil {
			return err
		}
		q, err := quizItem(c)
		if err != nil {
			return err
		}
		if err := checkAnswers(b); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE quizzes SET title = ?, pass_pct = ? WHERE id = ?`, b["title"], b["passPct"], q["id"]); err != nil {
			return err
		}
		if err := saveQuestions(c, q["id"], b); err != nil {
			return err
		}
		if err := c.Audit("quiz.update", str(b["title"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("DELETE /office/quizzes/{id}", "manager", func(c *C) error {
		q, err := quizItem(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE quizzes SET active = 0 WHERE id = ?`, q["id"]); err != nil {
			return err
		}
		if err := c.Audit("quiz.remove", str(q["title"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("POST /office/quizzes/{id}/attempt", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("answers", valid.Array(valid.Int().Min(0)).Max(40)))
		if err != nil {
			return err
		}
		q, err := quizItem(c)
		if err != nil {
			return err
		}
		qs, err := questionsOf(c, q["id"])
		if err != nil {
			return err
		}
		ans := b["answers"].([]any)
		if len(ans) != len(qs) {
			return bad("Answer every question")
		}
		correct := []bool{}
		right := 0
		for i, x := range qs {
			ok := i64(ans[i]) == i64(x["answer"])
			correct = append(correct, ok)
			if ok {
				right++
			}
		}
		score := roundJS(float64(right) / float64(len(qs)) * 100)
		passed := score >= i64(q["pass_pct"])
		p := 0
		if passed {
			p = 1
		}
		if _, err := c.Run(`INSERT INTO quiz_attempts (quiz_id, user_id, score_pct, passed) VALUES (?,?,?,?)`, q["id"], c.U.ID, score, p); err != nil {
			return err
		}
		if err := c.Audit("quiz.attempt", fmt.Sprintf("%s: %d%%", str(q["title"]), score)); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"scorePct": score, "passed": passed, "right": right, "total": len(qs), "correct": correct})
	})
	rt.staff("GET /office/quizzes/{id}/results", "manager", func(c *C) error {
		q, err := quizItem(c)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT u.id user_id, u.name, MAX(a.score_pct) best, COUNT(a.id) attempts, MAX(a.passed) passed, MAX(a.at) last_at FROM users u LEFT JOIN quiz_attempts a ON a.user_id = u.id AND a.quiz_id = ? WHERE u.active = 1 GROUP BY u.id, u.name ORDER BY u.name, u.id`, q["id"])
		if err != nil {
			return err
		}
		for _, r := range rows {
			if i64(r["attempts"]) == 0 {
				r["best"] = nil
			}
			r["passed"] = truthy(r["passed"])
		}
		return c.JSON(M{"id": q["id"], "title": q["title"], "pass_pct": q["pass_pct"], "people": rows})
	})

	/* ===== 9. guest watch list ===== */
	rt.staff("GET /office/watch", "manager", func(c *C) error {
		rows, err := c.All(`SELECT w.*, u.name by_name FROM watch_list w LEFT JOIN users u ON u.id = w.user_id WHERE w.active = 1 ORDER BY w.id DESC`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /office/watch", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", officeOpt(60), "phone", officeOpt(30), "email", officeOpt(120), "level", valid.Enum("note", "warn", "ban").Default("warn"), "reason", valid.String().Trim().Min(1).Max(300)))
		if err != nil {
			return err
		}
		ph := officeDigits(b["phone"])
		if str(b["name"]) == "" && ph == "" && str(b["email"]) == "" {
			return bad("Add a name, phone or email")
		}
		var em any
		if e := str(b["email"]); e != "" {
			em = strings.ToLower(e)
		}
		r, err := c.Run(`INSERT INTO watch_list (name, phone, email, level, reason, user_id) VALUES (?,?,?,?,?,?)`, officeBlank(b["name"]), officeBlank(ph), em, b["level"], b["reason"], c.U.ID)
		if err != nil {
			return err
		}
		label := str(b["name"])
		if label == "" {
			label = str(b["email"])
		}
		if label == "" {
			label = str(b["phone"])
		}
		if err := c.Audit("watch.add", str(b["level"])+": "+label); err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /office/watch/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.One(`SELECT * FROM watch_list WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if w == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE watch_list SET active = 0 WHERE id = ?`, id); err != nil {
			return err
		}
		label := str(w["name"])
		if label == "" {
			label = str(w["email"])
		}
		if label == "" {
			label = str(w["phone"])
		}
		if err := c.Audit("watch.remove", label); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("GET /office/watch/check", "staff", func(c *C) error {
		rows, err := c.officeWatchCheck(c.Q("name"), c.Q("phone"), c.Q("email"))
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== summary for the back office page ===== */
	rt.staff("GET /office/summary", "staff", func(c *C) error {
		today := officeToday(c)
		s := c.S()
		soon := officeNum(s, "permit_alert_days", 30)
		keep := officeNum(s, "lost_keep_days", 30)
		ps, err := c.All(`SELECT expires_on FROM permits WHERE active = 1 AND expires_on IS NOT NULL`)
		if err != nil {
			return err
		}
		pSoon, pExp := 0, 0
		for _, p := range ps {
			d := officeDayDiff(str(p["expires_on"]), today)
			if d < 0 {
				pExp++
			} else if d <= soon {
				pSoon++
			}
		}
		lost, err := c.All(`SELECT found_at FROM lost_items WHERE status = 'held'`)
		if err != nil {
			return err
		}
		over := 0
		for _, l := range lost {
			if officeDayDiff(today, officeLocalDay(c, str(l["found_at"]))) >= keep {
				over++
			}
		}
		gearOut, err := c.N(`SELECT COUNT(*) n FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.back_at IS NULL AND g.active = 1`)
		if err != nil {
			return err
		}
		mine, err := c.N(`SELECT COUNT(*) n FROM gear_loans WHERE user_id = ? AND back_at IS NULL`, c.U.ID)
		if err != nil {
			return err
		}
		todo, err := c.N(`SELECT COUNT(*) n FROM quizzes q WHERE q.active = 1 AND NOT EXISTS (SELECT 1 FROM quiz_attempts a WHERE a.quiz_id = q.id AND a.user_id = ? AND a.passed = 1)`, c.U.ID)
		if err != nil {
			return err
		}
		t, err := c.officeHoursToday(today)
		if err != nil {
			return err
		}
		return c.JSON(M{"permitsSoon": pSoon, "permitsExpired": pExp, "lostHeld": len(lost), "lostOverdue": over, "gearOut": gearOut, "myGear": mine, "quizzesToDo": todo, "today": t})
	})
}
