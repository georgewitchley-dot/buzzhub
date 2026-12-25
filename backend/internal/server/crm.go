package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of crm.js: customer profiles, automatic offers, owner insights (daily summary + unusual
// activity alerts).

func init() { modules = append(modules, (*App).registerCrm) }

type crmFlow struct{ key, label, prefix string }

var crmFlows = []crmFlow{{"birthday", "Birthday", "BDAY"}, {"winback", "We miss you", "BACK"}, {"welcome", "First-visit thank you", "HELLO"}}

func crmTags(v any) []any {
	t, ok := jparse(v, []any{}).([]any)
	if !ok {
		return []any{}
	}
	return t
}

func crmLocalHour(tz string) int { return time.Now().In(loadTZ(tz)).Hour() }

func (c *C) crmToday() string { return localNow(c.S()["timezone"]).Date }

/* ---------- customer profile ---------- */

func (c *C) crmProfile(id any) (M, error) {
	cu, err := c.One(`SELECT * FROM customers WHERE id = ?`, id)
	if err != nil || cu == nil {
		return nil, err
	}
	orders, err := c.All(`SELECT DISTINCT o.* FROM orders o LEFT JOIN guests g ON g.id = o.guest_id
    WHERE o.status <> 'void' AND (g.customer_id = ? OR (o.contact_email IS NOT NULL AND LOWER(o.contact_email) = LOWER(?))) ORDER BY o.id DESC LIMIT 200`, cu["id"], cu["email"])
	if err != nil {
		return nil, err
	}
	fav := []store.Row{}
	if len(orders) > 0 {
		ph := strings.TrimSuffix(strings.Repeat("?,", len(orders)), ",")
		args := []any{}
		for _, o := range orders {
			args = append(args, o["id"])
		}
		if fav, err = c.All(`SELECT name, SUM(qty) n FROM order_items WHERE order_id IN (`+ph+`) GROUP BY name ORDER BY n DESC LIMIT 5`, args...); err != nil {
			return nil, err
		}
	}
	visits, err := c.All(`SELECT g.id, g.created_at, g.seated_at, g.party_size, t.label table_label, g.status FROM guests g LEFT JOIN tables t ON t.id = g.table_id WHERE g.customer_id = ? ORDER BY g.id DESC LIMIT 30`, id)
	if err != nil {
		return nil, err
	}
	bookings, err := c.All(`SELECT id, start_local, service_name, status, party_size, deposit_cents, deposit_status FROM bookings WHERE customer_id = ? ORDER BY start_local DESC LIMIT 20`, id)
	if err != nil {
		return nil, err
	}
	fb, err := c.All(`SELECT rating, comment, responded_at FROM feedback WHERE customer_id = ? AND rating IS NOT NULL ORDER BY id DESC LIMIT 10`, id)
	if err != nil {
		return nil, err
	}
	lastVisit, err := c.Val(`SELECT MAX(COALESCE(seated_at, created_at)) d FROM guests WHERE customer_id = ? AND status IN ('seated','done')`, id)
	if err != nil {
		return nil, err
	}
	rewards, err := c.All(`SELECT title, code, status FROM rewards WHERE customer_id = ? ORDER BY id DESC LIMIT 5`, id)
	if err != nil {
		return nil, err
	}
	offers, err := c.All(`SELECT flow, code, sent_at FROM auto_sends WHERE customer_id = ? ORDER BY id DESC LIMIT 10`, id)
	if err != nil {
		return nil, err
	}
	spent, paid := int64(0), int64(0)
	for _, o := range orders {
		if truthy(o["paid_at"]) {
			spent += i64(o["total_cents"])
			paid++
		}
	}
	avg := int64(0)
	if paid > 0 {
		avg = roundJS(float64(spent) / float64(paid))
	}
	usual := []M{}
	for _, f := range fav {
		usual = append(usual, M{"name": f["name"], "times": f["n"]})
	}
	recent := []M{}
	for i, o := range orders {
		if i >= 8 {
			break
		}
		recent = append(recent, M{"id": o["id"], "number": o["number"], "at": o["created_at"], "totalCents": o["total_cents"], "source": o["source"], "status": o["status"]})
	}
	var avgRating any
	if len(fb) > 0 {
		t := 0.0
		for _, f := range fb {
			t += f64(f["rating"])
		}
		avgRating = float64(roundJS(t/float64(len(fb))*10)) / 10
	}
	notes := cu["notes"]
	if !truthy(notes) {
		notes = ""
	}
	return M{"id": cu["id"], "name": cu["name"], "email": cu["email"], "phone": cu["phone"], "created_at": cu["created_at"], "birthday": cu["birthday"], "notes": notes,
		"tags": crmTags(cu["tags"]), "marketing": truthy(cu["marketing_opt_in"]), "visitsCount": i64(cu["visits"]), "lastVisit": lastVisit, "spentCents": spent,
		"orderCount": len(orders), "avgCents": avg, "usual": usual, "recentOrders": recent, "visits": visits, "bookings": bookings, "feedback": fb,
		"rewards": rewards, "offers": offers, "avgRating": avgRating}, nil
}

/* ---------- automatic offers ---------- */

func (a *App) crmUnsubSig(id any, slug string) string {
	m := hmac.New(sha256.New, a.sess.Secret)
	m.Write([]byte(fmt.Sprintf("unsub:%s:%s", slug, backJSStr(id))))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))[:22]
}

func (c *C) crmMakeCode(prefix string, pct float64, days int) (string, error) {
	today := c.crmToday()
	for i := 0; i < 5; i++ {
		b := make([]byte, 3)
		_, _ = rand.Read(b)
		code := prefix + "-" + strings.ToUpper(hex.EncodeToString(b))
		err := c.Tx.Savepoint(c.Ctx, func() error {
			_, err := c.Run(`INSERT INTO promos (code, kind, value, min_cents, starts_on, ends_on, max_uses, note) VALUES (?, 'pct', ?, 0, ?, ?, 1, ?)`, code, pct, today, addDays(today, days), "Automatic "+strings.ToLower(prefix)+" offer")
			return err
		})
		if err == nil {
			return code, nil
		}
	}
	return "", errors.New("could not make code")
}

func (c *C) crmCandidates(flow string, s map[string]string) ([]store.Row, error) {
	switch flow {
	case "birthday":
		return c.All(`SELECT c.* FROM customers c WHERE c.marketing_opt_in = 1 AND c.birthday = ?
      AND NOT EXISTS (SELECT 1 FROM auto_sends a WHERE a.customer_id = c.id AND a.flow = 'birthday' AND a.sent_at > datetime('now','-300 days'))`, c.crmToday()[5:])
	case "winback":
		days := math.Max(14, backNum(s["auto_winback_days"], 45))
		d := "-" + fmtJSNum(days) + " days"
		return c.All(`SELECT c.* FROM customers c WHERE c.marketing_opt_in = 1 AND c.visits >= 1
      AND (SELECT MAX(COALESCE(g.seated_at, g.created_at)) FROM guests g WHERE g.customer_id = c.id AND g.status IN ('seated','done')) < datetime('now', ?)
      AND NOT EXISTS (SELECT 1 FROM auto_sends a WHERE a.customer_id = c.id AND a.flow = 'winback' AND a.sent_at > datetime('now', ?))`, d, d)
	case "welcome":
		return c.All(`SELECT c.* FROM customers c WHERE c.marketing_opt_in = 1 AND c.visits = 1
      AND (SELECT MAX(COALESCE(g.seated_at, g.created_at)) FROM guests g WHERE g.customer_id = c.id AND g.status IN ('seated','done')) > datetime('now','-3 days')
      AND NOT EXISTS (SELECT 1 FROM auto_sends a WHERE a.customer_id = c.id AND a.flow = 'welcome')`)
	}
	return []store.Row{}, nil
}

func (c *C) crmSendFlow(f crmFlow, cu store.Row, s map[string]string, base string) (int64, error) {
	pct := math.Max(1, math.Min(100, backNum(s["auto_"+f.key+"_pct"], 10)))
	code, err := c.crmMakeCode(f.prefix, pct, 14)
	if err != nil {
		return 0, err
	}
	first := strings.Split(str(cu["name"]), " ")[0]
	p := fmtJSNum(pct)
	msg := map[string]string{
		"birthday": fmt.Sprintf("Happy birthday, %s! Here's %s%% off to celebrate. Code %s, good for 14 days.", first, p, code),
		"winback":  fmt.Sprintf("We miss you, %s. Come back for %s%% off. Code %s, good for 14 days.", first, p, code),
		"welcome":  fmt.Sprintf("Thanks for your first visit, %s! Here's %s%% off next time. Code %s, good for 14 days.", first, p, code),
	}[f.key]
	slug := c.Slug()
	l := ""
	if slug != "main" {
		l = "l=" + slug + "&"
	}
	url := "/order?" + l + "promo=" + code
	reached := int64(0)
	if r := c.a.pushToCustomer(c.Ctx, c.Tx, i64(cu["id"]), M{"title": s["business_name"] + ": " + strings.ToLower(f.label) + " treat", "body": msg, "tag": "auto-" + f.key, "url": url}); r.Sent > 0 {
		reached = 1
	}
	if emailEnabled() && base != "" {
		ok, _ := emailGuest(str(cu["email"]), emailMsg{Kind: "offer", Slug: c.Slug(), BusinessName: s["business_name"], Subject: f.label, Message: msg, Link: base + url, Accent: s["accent"], Button: "Use my offer",
			Unsubscribe: fmt.Sprintf("%s/api/unsub/%s/%s/%s?l=%s", base, slug, backJSStr(cu["id"]), c.a.crmUnsubSig(cu["id"], slug), slug)})
		if ok {
			reached = 1
		}
	}
	_, err = c.Run(`INSERT INTO auto_sends (customer_id, flow, code, reached) VALUES (?, ?, ?, ?)`, cu["id"], f.key, code, reached)
	return reached, err
}

func (c *C) crmRunFlows(base string) (M, error) {
	s := c.S()
	out := M{}
	for _, f := range crmFlows {
		if s["auto_"+f.key] != "1" {
			continue
		}
		list, err := c.crmCandidates(f.key, s)
		if err != nil {
			return nil, err
		}
		if len(list) > 200 {
			list = list[:200]
		}
		n := int64(0)
		for _, cu := range list {
			r, err := c.crmSendFlow(f, cu, s, base)
			if err != nil {
				return nil, err
			}
			n += r
		}
		out[f.key] = M{"candidates": len(list), "reached": n}
		if len(list) > 0 {
			if err := c.AuditAs(nil, "auto.offer", fmt.Sprintf("%s: %d sent, %d reached", f.label, len(list), n), ""); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

/* ---------- insights ---------- */

func (c *C) crmDaySummary(day string) (M, error) {
	tz := c.S()["timezone"]
	start, end := backDayBounds(day, tz)
	ls, le := backDayBounds(addDays(day, -7), tz)
	sales := func(a, b string) (store.Row, error) {
		return c.Get(`SELECT COUNT(*) n, COALESCE(SUM(total_cents - tip_cents),0) c, COALESCE(SUM(tip_cents),0) tips FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, a, b)
	}
	t, err := sales(start, end)
	if err != nil {
		return nil, err
	}
	p, err := sales(ls, le)
	if err != nil {
		return nil, err
	}
	top, err := c.All(`SELECT oi.name, SUM(oi.qty) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' GROUP BY oi.name ORDER BY n DESC LIMIT 3`, start, end)
	if err != nil {
		return nil, err
	}
	shifts, err := c.All(`SELECT s.clock_in, s.clock_out, s.break_minutes, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in < ? AND COALESCE(s.clock_out, datetime('now')) > ?`, end, start)
	if err != nil {
		return nil, err
	}
	labor, hours := int64(0), 0.0
	for _, s := range shifts {
		out := str(s["clock_out"])
		if out == "" {
			out = backNowTs()
		}
		a := math.Max(backMs(str(s["clock_in"])), backMs(start))
		b := math.Min(backMs(out), backMs(end))
		hr := math.Max(0, (b-a)/3600000-f64(s["break_minutes"])/60)
		hours += hr
		labor += roundJS(hr * f64(s["hourly_cents"]))
	}
	voids, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(total_cents),0) c FROM orders WHERE status = 'void' AND created_at >= ? AND created_at < ?`, start, end)
	if err != nil {
		return nil, err
	}
	refunds, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM refunds WHERE at >= ? AND at < ?`, start, end)
	if err != nil {
		return nil, err
	}
	fb, err := c.Get(`SELECT COUNT(*) n, AVG(rating) avg FROM feedback WHERE responded_at >= ? AND responded_at < ? AND rating IS NOT NULL`, start, end)
	if err != nil {
		return nil, err
	}
	guests, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(party_size),0) p FROM guests WHERE created_at >= ? AND created_at < ? AND kind <> 'order'`, start, end)
	if err != nil {
		return nil, err
	}
	kitchen, err := c.Val(`SELECT AVG((julianday(ready_at) - julianday(sent_at)) * 1440) m FROM orders WHERE sent_at >= ? AND sent_at < ? AND ready_at IS NOT NULL`, start, end)
	if err != nil {
		return nil, err
	}
	tc, tn, pc := i64(t["c"]), i64(t["n"]), i64(p["c"])
	avg := int64(0)
	if tn > 0 {
		avg = roundJS(float64(tc) / float64(tn))
	}
	var change, laborPct, rating, km any
	if pc != 0 {
		change = roundJS(float64(tc-pc) / float64(pc) * 100)
	}
	if tc != 0 {
		laborPct = float64(roundJS(float64(labor)/float64(tc)*1000)) / 10
	}
	if f64(fb["avg"]) != 0 {
		rating = float64(roundJS(f64(fb["avg"])*10)) / 10
	}
	if f64(kitchen) != 0 {
		km = float64(roundJS(f64(kitchen)*10)) / 10
	}
	tops := []M{}
	for _, x := range top {
		tops = append(tops, M{"name": x["name"], "qty": x["n"]})
	}
	return M{"day": day, "salesCents": tc, "orders": tn, "tipsCents": i64(t["tips"]), "avgCents": avg, "lastWeekCents": pc, "changePct": change,
		"laborCents": labor, "laborHours": float64(roundJS(hours*10)) / 10, "laborPct": laborPct, "top": tops, "voids": i64(voids["n"]), "voidCents": i64(voids["c"]),
		"refunds": i64(refunds["n"]), "refundCents": i64(refunds["c"]), "rating": rating, "ratings": i64(fb["n"]), "guests": i64(guests["n"]), "covers": i64(guests["p"]),
		"kitchenMinutes": km}, nil
}

func crmSummaryText(d M, s map[string]string) string {
	parts := []string{fmt.Sprintf("$%s from %d orders", dollars(i64(d["salesCents"])), i64(d["orders"]))}
	if d["changePct"] != nil {
		ch := i64(d["changePct"])
		dir := "up"
		if ch < 0 {
			dir, ch = "down", -ch
		}
		parts = append(parts, fmt.Sprintf("%s %d%% on last week", dir, ch))
	}
	if d["laborPct"] != nil && i64(d["laborCents"]) != 0 {
		parts = append(parts, "labor "+fmtJSNum(f64(d["laborPct"]))+"%")
	}
	if top, _ := d["top"].([]M); len(top) > 0 {
		parts = append(parts, "top seller "+str(top[0]["name"]))
	}
	if d["rating"] != nil {
		parts = append(parts, "rated "+fmtJSNum(f64(d["rating"]))+"★")
	}
	if v := i64(d["voids"]); v != 0 {
		pl := "s"
		if v == 1 {
			pl = ""
		}
		parts = append(parts, fmt.Sprintf("%d void%s", v, pl))
	}
	return s["business_name"] + " today: " + strings.Join(parts, ", ") + "."
}

func (c *C) crmRaise(kind, key, title, body string) error {
	r, err := c.Run(`INSERT OR IGNORE INTO insight_alerts (kind, key, title, body) VALUES (?, ?, ?, ?)`, kind, key, title, body)
	if err != nil || r.Changes == 0 {
		return err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner", "manager"}, M{"title": title, "body": body, "tag": "insight-" + kind, "url": "/insights"}, 0)
	return nil
}

func (c *C) crmCheckAnomalies() error {
	s := c.S()
	if s["insights_alerts"] != "1" {
		return nil
	}
	today := c.crmToday()
	start, end := backDayBounds(today, s["timezone"])
	vLimit := math.Max(1, backNum(s["insights_void_limit"], 3))
	vs, err := c.All(`SELECT u.id, u.name, COUNT(*) n, SUM(o.total_cents) c FROM orders o JOIN users u ON u.id = o.created_by WHERE o.status = 'void' AND o.created_at >= ? AND o.created_at < ? GROUP BY u.id, u.name HAVING COUNT(*) >= ?`, start, end, vLimit)
	if err != nil {
		return err
	}
	for _, v := range vs {
		if err := c.crmRaise("voids", fmt.Sprintf("voids:%s:%s", today, backJSStr(v["id"])), s["business_name"]+": lots of voids", fmt.Sprintf("%s has voided %d orders today ($%s).", str(v["name"]), i64(v["n"]), dollars(i64(v["c"])))); err != nil {
			return err
		}
	}
	rLimit := math.Max(100, backNum(s["insights_refund_cents"], 10000))
	rf, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM refunds WHERE at >= ? AND at < ?`, start, end)
	if err != nil {
		return err
	}
	if f64(rf["c"]) >= rLimit {
		if err := c.crmRaise("refunds", "refunds:"+today, s["business_name"]+": refunds are high", fmt.Sprintf("%d refunds today totalling $%s.", i64(rf["n"]), dollars(i64(rf["c"])))); err != nil {
			return err
		}
	}
	late := math.Max(1, backNum(s["kds_late_minutes"], 12))
	slow, err := c.N(`SELECT COUNT(*) n FROM orders WHERE status IN ('sent','open') AND sent_at IS NOT NULL AND sent_at < datetime('now', ?)`, "-"+fmtJSNum(late)+" minutes")
	if err != nil {
		return err
	}
	if slow >= 3 {
		if err := c.crmRaise("slow", fmt.Sprintf("slow:%s:%d", today, crmLocalHour(s["timezone"])), s["business_name"]+": kitchen running behind", fmt.Sprintf("%d tickets are over %s minutes right now.", slow, fmtJSNum(late))); err != nil {
			return err
		}
	}
	disc, err := c.Get(`SELECT COALESCE(SUM(discount_cents),0) d, COALESCE(SUM(subtotal_cents),0) s FROM orders WHERE created_at >= ? AND created_at < ? AND status <> 'void'`, start, end)
	if err != nil {
		return err
	}
	if d, sub := f64(disc["d"]), f64(disc["s"]); sub > 20000 && d/sub > 0.15 {
		if err := c.crmRaise("discounts", "discounts:"+today, s["business_name"]+": discounts are high", fmt.Sprintf("%d%% of today's sales were discounted ($%s).", roundJS(d/sub*100), dollars(int64(d)))); err != nil {
			return err
		}
	}
	return nil
}

func (c *C) crmMaybeDailySummary() error {
	s := c.S()
	if s["insights_summary"] != "1" {
		return nil
	}
	today := c.crmToday()
	hour := math.Max(0, math.Min(23, backNum(s["insights_hour"], 22)))
	if float64(crmLocalHour(s["timezone"])) < hour {
		return nil
	}
	if r, err := c.One(`SELECT 1 FROM insights WHERE day = ? AND sent_at IS NOT NULL`, today); err != nil || r != nil {
		return err
	}
	d, err := c.crmDaySummary(today)
	if err != nil {
		return err
	}
	if _, err := c.Run(`INSERT INTO insights (day, data, sent_at) VALUES (?, ?, datetime('now')) ON CONFLICT(day) DO UPDATE SET data = excluded.data, sent_at = excluded.sent_at`, today, reachJSON(d)); err != nil {
		return err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": s["business_name"] + ": today's summary", "body": crmSummaryText(d, s), "tag": "summary", "url": "/insights"}, 0)
	return nil
}

const crmBirthdayRE = `^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`

func (a *App) registerCrm(rt *router) {
	a.G["customerProfile"] = func(c *C, args ...any) (any, error) { return c.crmProfile(args[0]) }
	a.G["runFlows"] = func(c *C, args ...any) (any, error) {
		base := strings.TrimRight(c.a.cfg.PublicURL, "/")
		if len(args) > 0 {
			base = str(args[0])
		}
		return c.crmRunFlows(base)
	}
	a.G["daySummary"] = func(c *C, args ...any) (any, error) {
		day := c.crmToday()
		if len(args) > 0 && str(args[0]) != "" {
			day = str(args[0])
		}
		return c.crmDaySummary(day)
	}

	rt.staff("GET /customers/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.crmProfile(id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		return c.JSON(p)
	})
	rt.staff("GET /customers/{id}/card", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		cu, err := c.One(`SELECT id, name, visits, tags, notes, birthday FROM customers WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if cu == nil {
			return notFound("Not found")
		}
		p, err := c.crmProfile(cu["id"])
		if err != nil {
			return err
		}
		usual := p["usual"].([]M)
		if len(usual) > 3 {
			usual = usual[:3]
		}
		notes := cu["notes"]
		if !truthy(notes) {
			notes = ""
		}
		return c.JSON(M{"id": cu["id"], "name": cu["name"], "visits": i64(cu["visits"]), "tags": crmTags(cu["tags"]), "notes": notes, "usual": usual,
			"birthdayToday": cu["birthday"] != nil && str(cu["birthday"]) == c.crmToday()[5:]})
	})
	editSchema := valid.Ordered("notes", valid.String().Trim().Max(500).Optional(), "tags", valid.Array(valid.String().Trim().Min(1).Max(24)).Max(12).Optional(),
		"birthday", valid.String().Regex(crmBirthdayRE).Nullable().Optional())
	rt.staff("PUT /customers/{id}", "staff", func(c *C) error {
		b, err := c.Body(editSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if v, ok := b["notes"]; ok {
			if _, err := c.Run(`UPDATE customers SET notes = ? WHERE id = ?`, orNil(v), id); err != nil {
				return err
			}
		}
		if v, ok := b["tags"]; ok {
			seen := map[string]bool{}
			tags := []any{}
			for _, t := range v.([]any) {
				if !seen[str(t)] {
					seen[str(t)] = true
					tags = append(tags, t)
				}
			}
			if _, err := c.Run(`UPDATE customers SET tags = ? WHERE id = ?`, reachJSON(tags), id); err != nil {
				return err
			}
		}
		if v, ok := b["birthday"]; ok {
			if _, err := c.Run(`UPDATE customers SET birthday = ? WHERE id = ?`, v, id); err != nil {
				return err
			}
		}
		if err := c.Audit("customer.edit", fmt.Sprintf("#%d", id)); err != nil {
			return err
		}
		return c.OK()
	})
	rt.pub("GET /api/c/profile", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		v, err := c.Val(`SELECT birthday FROM customers WHERE id = ?`, cu.ID)
		if err != nil && !store.IsNoRows(err) {
			return err
		}
		return c.JSON(M{"birthday": orNil(v)})
	})
	profSchema := valid.Ordered("birthday", valid.String().RegexMsg(crmBirthdayRE, "Pick a month and day").Nullable())
	rt.pub("PUT /api/c/profile", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		b, err := c.Body(profSchema)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE customers SET birthday = ? WHERE id = ?`, b["birthday"], cu.ID); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "birthday": b["birthday"]})
	})

	rt.staff("GET /autooffers", "manager", func(c *C) error {
		s := c.S()
		flows := []M{}
		for _, f := range crmFlows {
			st, err := c.Get(`SELECT COUNT(*) n, SUM(reached) r FROM auto_sends WHERE flow = ?`, f.key)
			if err != nil {
				return err
			}
			used, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(o.total_cents),0) c FROM orders o JOIN auto_sends a ON a.code = o.promo_code COLLATE NOCASE WHERE a.flow = ? AND o.status <> 'void'`, f.key)
			if err != nil {
				return err
			}
			cands, err := c.crmCandidates(f.key, s)
			if err != nil {
				return err
			}
			flows = append(flows, M{"key": f.key, "label": f.label, "on": s["auto_"+f.key] == "1", "pct": backNum(s["auto_"+f.key+"_pct"], 10), "waiting": len(cands),
				"sent": i64(st["n"]), "reached": i64(st["r"]), "used": i64(used["n"]), "salesCents": i64(used["c"])})
		}
		recent, err := c.All(`SELECT a.flow, a.code, a.sent_at, a.reached, c.name FROM auto_sends a JOIN customers c ON c.id = a.customer_id ORDER BY a.id DESC LIMIT 30`)
		if err != nil {
			return err
		}
		return c.JSON(M{"flows": flows, "winbackDays": backNum(s["auto_winback_days"], 45), "recent": recent})
	})
	rt.staff("POST /autooffers/run", "manager", func(c *C) error {
		r, err := c.crmRunFlows(c.PublicBase())
		if err != nil {
			return err
		}
		if err := c.Audit("auto.run", crmJSONOrdered(r)); err != nil {
			return err
		}
		return c.JSON(r)
	})

	rt.staff("GET /insights", "manager", func(c *C) error {
		s := c.S()
		rows, err := c.All(`SELECT day, data FROM insights ORDER BY day DESC LIMIT 14`)
		if err != nil {
			return err
		}
		history := []M{}
		have := map[string]bool{}
		for _, r := range rows {
			if m, ok := jparse(r["data"], nil).(map[string]any); ok {
				history = append(history, m)
				have[str(m["day"])] = true
			}
		}
		today := c.crmToday()
		for i := 1; i <= 7; i++ {
			d := addDays(today, -i)
			if have[d] {
				continue
			}
			x, err := c.crmDaySummary(d)
			if err != nil {
				return err
			}
			history = append(history, x)
		}
		sort.SliceStable(history, func(i, j int) bool { return str(history[i]["day"]) > str(history[j]["day"]) })
		if len(history) > 14 {
			history = history[:14]
		}
		td, err := c.crmDaySummary(today)
		if err != nil {
			return err
		}
		alerts, err := c.All(`SELECT * FROM insight_alerts ORDER BY id DESC LIMIT 30`)
		if err != nil {
			return err
		}
		return c.JSON(M{"today": td, "history": history, "alerts": alerts, "settings": M{"summary": s["insights_summary"] == "1", "hour": backNum(s["insights_hour"], 22), "alerts": s["insights_alerts"] == "1"}})
	})
	rt.staff("GET /insights/fees", "manager", func(c *C) error {
		s := c.S()
		rates, ok := jparse(s["fee_rates"], M{}).(map[string]any)
		if !ok {
			rates = M{}
		}
		rows, err := c.All(`SELECT payment_method m, source, total_cents c FROM orders WHERE paid_at > datetime('now','-30 days') AND status <> 'void' AND paid_at IS NOT NULL`)
		if err != nil {
			return err
		}
		by := map[string]M{}
		order := []string{}
		for _, r := range rows {
			m := str(r["m"])
			if m == "" {
				m = "other"
			}
			k := strings.Split(m, "+")[0]
			if src := str(r["source"]); k == "card" && (src == "online" || src == "guest" || src == "table") {
				k = "online"
			}
			if !truthy(rates[k]) {
				if k == "split" {
					k = "card"
				} else {
					k = "other"
				}
			}
			b := by[k]
			if b == nil {
				b = M{"method": k, "count": int64(0), "cents": int64(0), "feeCents": int64(0)}
				by[k] = b
				order = append(order, k)
			}
			pct, fixed := 0.0, 0.0
			if pair, ok := rates[k].([]any); ok && len(pair) >= 2 {
				pct, fixed = f64(pair[0]), f64(pair[1])
			}
			b["count"] = i64(b["count"]) + 1
			b["cents"] = i64(b["cents"]) + i64(r["c"])
			b["feeCents"] = i64(b["feeCents"]) + roundJS(f64(r["c"])*pct/100+fixed)
		}
		list := []M{}
		for _, k := range order {
			list = append(list, by[k])
		}
		sort.SliceStable(list, func(i, j int) bool { return i64(list[i]["feeCents"]) > i64(list[j]["feeCents"]) })
		fees, sales, cardFees := int64(0), int64(0), int64(0)
		for _, x := range list {
			fees += i64(x["feeCents"])
			sales += i64(x["cents"])
			switch x["method"] {
			case "card", "online", "paypal", "paypalme", "cashapp":
				cardFees += i64(x["feeCents"])
			}
		}
		eff := any(int64(0))
		if sales != 0 {
			eff = float64(roundJS(float64(fees)/float64(sales)*1000)) / 10
		}
		return c.JSON(M{"days": 30, "salesCents": sales, "feeCents": fees, "effectivePct": eff, "methods": list, "rates": rates,
			"ideas": M{"tenPctToZelleCents": roundJS(float64(cardFees) * 0.1), "cashDiscountOn": backNum(s["cash_discount_pct"], 0) > 0, "zelleOn": s["pay_handles_enabled"] == "1" && s["pay_zelle"] != ""}})
	})
	rt.staff("POST /insights/send", "owner", func(c *C) error {
		s := c.S()
		d, err := c.crmDaySummary(c.crmToday())
		if err != nil {
			return err
		}
		text := crmSummaryText(d, s)
		r := c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": s["business_name"] + ": today so far", "body": text, "tag": "summary", "url": "/insights"}, 0)
		return c.JSON(M{"sent": r.Sent, "text": text})
	})

	// jobs: automatic offers once a day after 10am local; summaries and checks every 10 minutes
	a.every("crm job", 10*time.Minute, func(c *C) error {
		if err := c.crmCheckAnomalies(); err != nil {
			return err
		}
		if err := c.crmMaybeDailySummary(); err != nil {
			return err
		}
		s := c.S()
		today := c.crmToday()
		if crmLocalHour(s["timezone"]) >= 10 && s["auto_last_run"] != today && (s["auto_birthday"] == "1" || s["auto_winback"] == "1" || s["auto_welcome"] == "1") {
			if err := c.Tx.SetSettings(c.Ctx, map[string]string{"auto_last_run": today}); err != nil {
				return err
			}
			c.Refresh()
			_, err := c.crmRunFlows(strings.TrimRight(c.a.cfg.PublicURL, "/"))
			return err
		}
		return nil
	})
}

// crmJSONOrdered is JSON.stringify of runFlows' result, keeping the flow order.
func crmJSONOrdered(r M) string {
	o := reachObj{}
	for _, f := range crmFlows {
		if v, ok := r[f.key].(M); ok {
			o = append(o, reachKV{f.key, reachObj{{"candidates", v["candidates"]}, {"reached", v["reached"]}}})
		}
	}
	return reachJSON(o)
}
