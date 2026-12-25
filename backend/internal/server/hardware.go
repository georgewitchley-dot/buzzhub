package server

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Printer lights, bag stickers, no-sale drawer, barcode scan lookup, bump bar keys and the
// end-of-day print (hardware.js).

func init() { modules = append(modules, (*App).registerHardware) }

var hardwareDefaultKeyOrder = []string{"next", "prev", "bump", "recall", "allday", "select"}
var hardwareDefaultKeys = map[string]any{"next": "ArrowRight", "prev": "ArrowLeft", "bump": "Enter", "recall": "r", "allday": "a", "select": "1-9"}

// hardwareOrderedJSON is JSON.stringify for an object whose keys come in this order (absent keys are left out).
func hardwareOrderedJSON(keys []string, m map[string]any) string {
	var b strings.Builder
	b.WriteString("{")
	n := 0
	for _, k := range keys {
		v, ok := m[k]
		if !ok {
			continue
		}
		if n > 0 {
			b.WriteString(",")
		}
		n++
		kj, _ := json.Marshal(k)
		vj, _ := json.Marshal(v)
		b.Write(kj)
		b.WriteString(":")
		b.Write(vj)
	}
	b.WriteString("}")
	return b.String()
}

func hardwareTZName(c *C) string {
	if tz := c.S()["timezone"]; tz != "" {
		return tz
	}
	return "America/New_York"
}

func (c *C) hardwareToday() string { return localNow(hardwareTZName(c)).Date }

// hardwareDayBounds is ops.js dayBounds: the UTC start/end of a local day.
func hardwareDayBounds(date, tz string) (string, string) {
	d, _ := time.Parse("2006-01-02", date)
	_, off := time.Date(d.Year(), d.Month(), d.Day(), 12, 0, 0, 0, time.UTC).In(loadTZ(tz)).Zone()
	start := d.Add(-time.Duration(off) * time.Second)
	f := "2006-01-02 15:04:05"
	return start.Format(f), start.Add(24 * time.Hour).Format(f)
}

// hardwareBooks is reach.js dailyBooks(date, date)[0]; byMethodKeys keeps JS insertion order.
type hardwareBooks struct {
	orders, gross, discount, net, tax, delivery, tips, giftSold, refunds int64
	byMethod                                                             map[string]int64
	byMethodKeys                                                         []string
}

func (c *C) hardwareDailyBooks(date string) (*hardwareBooks, error) {
	start, end := hardwareDayBounds(date, hardwareTZName(c))
	o, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents),0) sub, COALESCE(SUM(discount_cents),0) disc, COALESCE(SUM(tax_cents),0) tax, COALESCE(SUM(fee_cents),0) fee,
      COALESCE(SUM(tip_cents),0) tip, COALESCE(SUM(gift_cents),0) gift FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
	if err != nil {
		return nil, err
	}
	d := &hardwareBooks{byMethod: map[string]int64{}}
	add := func(k string, v int64) {
		if _, ok := d.byMethod[k]; !ok {
			d.byMethodKeys = append(d.byMethodKeys, k)
		}
		d.byMethod[k] += v
	}
	rows, err := c.All(`SELECT payment_method m, subtotal_cents - discount_cents + tax_cents + COALESCE(fee_cents,0) + tip_cents - COALESCE(gift_cents,0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void' ORDER BY id`, start, end)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		m := str(r["m"])
		if m == "" {
			m = "other"
		}
		k := strings.Split(m, "+")[0]
		if k == "" {
			k = "other"
		}
		add(k, i64(r["c"]))
	}
	extra, err := c.All(`SELECT kind, method, COALESCE(provider,'') provider, amount_cents + tip_cents c FROM payments WHERE status = 'paid' AND kind IN ('giftcard','membership','invoice','deposit') AND paid_at >= ? AND paid_at < ? ORDER BY id`, start, end)
	if err != nil {
		return nil, err
	}
	if d.giftSold, err = c.N(`SELECT COALESCE(SUM(delta_cents),0) c FROM gift_txns WHERE delta_cents > 0 AND at >= ? AND at < ?`, start, end); err != nil {
		return nil, err
	}
	for _, x := range extra {
		if str(x["kind"]) == "giftcard" {
			continue
		}
		k := str(x["method"])
		if p := str(x["provider"]); strings.HasPrefix(p, "manual:") {
			k = p[7:]
		} else if k == "" {
			k = "card"
		}
		add(k, i64(x["c"]))
	}
	gs, err := c.All(`SELECT method, SUM(delta_cents) c FROM gift_txns WHERE delta_cents > 0 AND order_id IS NULL AND at >= ? AND at < ? GROUP BY method ORDER BY MIN(id)`, start, end)
	if err != nil {
		return nil, err
	}
	for _, g := range gs {
		k := str(g["method"])
		if k == "" {
			k = "card"
		}
		add(k, i64(g["c"]))
	}
	if d.refunds, err = c.N(`SELECT COALESCE(SUM(amount_cents),0) c FROM refunds WHERE at >= ? AND at < ?`, start, end); err != nil {
		return nil, err
	}
	d.orders, d.gross, d.discount, d.tax, d.delivery, d.tips = i64(o["n"]), i64(o["sub"]), i64(o["disc"]), i64(o["tax"]), i64(o["fee"]), i64(o["tip"])
	d.net = d.gross - d.discount
	return d, nil
}

func (c *C) hardwareEodLines(date string) ([]M, error) {
	d, err := c.hardwareDailyBooks(date)
	if err != nil {
		return nil, err
	}
	s := c.S()
	start, end := hardwareDayBounds(date, hardwareTZName(c))
	voids, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents),0) c FROM orders WHERE status = 'void' AND created_at >= ? AND created_at < ?`, start, end)
	if err != nil {
		return nil, err
	}
	top, err := c.All(`SELECT oi.name, SUM(oi.qty) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND oi.price_cents > 0 GROUP BY oi.name ORDER BY n DESC LIMIT 5`, start, end)
	if err != nil {
		return nil, err
	}
	hv, err := c.Val(`SELECT COALESCE(SUM((julianday(COALESCE(clock_out, datetime('now'))) - julianday(clock_in)) * 24 - COALESCE(break_minutes,0) / 60.0),0) h FROM shifts WHERE clock_in < ? AND COALESCE(clock_out, datetime('now')) > ?`, end, start)
	if err != nil {
		return nil, err
	}
	hours := f64(hv)
	m := printMoney
	lines := []M{{"text": s["business_name"], "big": true, "center": true}, {"text": "End of day  " + date, "bold": true, "center": true}, {"text": ""},
		{"text": "Orders", "right": itoa(d.orders)}, {"text": "Gross sales", "right": m(d.gross)}, {"text": "Discounts", "right": "-" + m(d.discount)}, {"text": "Net sales", "right": m(d.net), "bold": true},
		{"text": "Tax", "right": m(d.tax)}}
	if d.delivery != 0 {
		lines = append(lines, M{"text": "Delivery fees", "right": m(d.delivery)})
	}
	lines = append(lines, M{"text": "Tips", "right": m(d.tips)})
	if d.refunds != 0 {
		lines = append(lines, M{"text": "Refunds", "right": "-" + m(d.refunds)})
	}
	if i64(voids["n"]) != 0 {
		lines = append(lines, M{"text": fmt.Sprintf("Voids (%d)", i64(voids["n"])), "right": m(i64(voids["c"]))})
	}
	lines = append(lines, M{"text": ""}, M{"text": "Taken by", "bold": true})
	for _, k := range d.byMethodKeys {
		lines = append(lines, M{"text": "  " + k, "right": m(d.byMethod[k])})
	}
	if d.giftSold != 0 {
		lines = append(lines, M{"text": "Gift cards sold", "right": m(d.giftSold)})
	}
	lines = append(lines, M{"text": ""}, M{"text": "Hours worked", "right": strconv.FormatFloat(hours, 'f', 1, 64)})
	if d.net != 0 && hours != 0 {
		lines = append(lines, M{"text": "Sales per hour worked", "right": m(roundJS(float64(d.net) / hours))})
	}
	if len(top) > 0 {
		lines = append(lines, M{"text": ""}, M{"text": "Best sellers", "bold": true})
		for _, t := range top {
			lines = append(lines, M{"text": "  " + str(t["name"]), "right": itoa(i64(t["n"]))})
		}
	}
	lines = append(lines, M{"text": ""}, M{"text": "Printed " + printStamp(c, time.Now()), "center": true})
	return lines, nil
}

func (c *C) hardwareStickerLines(orderID int64) ([]M, error) {
	o, err := c.One(`SELECT * FROM orders WHERE id = ?`, orderID)
	if err != nil || o == nil {
		return nil, err
	}
	items, err := c.All(`SELECT qty, name, mods FROM order_items WHERE order_id = ? AND price_cents >= 0 ORDER BY id`, o["id"])
	if err != nil {
		return nil, err
	}
	name := str(o["customer_name"])
	if name == "" {
		name = fmt.Sprintf("Order %v", o["number"])
	}
	shelf := ""
	if truthy(o["shelf"]) {
		shelf = fmt.Sprintf("  ·  Shelf %v", o["shelf"])
	}
	kind := "PICKUP"
	switch str(o["fulfillment"]) {
	case "delivery":
		kind = "DELIVERY"
	case "curbside":
		kind = "CURBSIDE"
	}
	lines := []M{{"text": name, "big": true, "center": true}, {"text": fmt.Sprintf("#%v%s", o["number"], shelf), "bold": true, "center": true}, {"text": kind, "invert": true, "center": true}}
	for _, i := range items {
		lines = append(lines, M{"text": fmt.Sprintf("%v %s", i["qty"], str(i["name"]))})
		src := i["mods"]
		if !truthy(src) {
			src = "[]"
		}
		ms := []string{}
		if l, ok := jparse(src, []any{}).([]any); ok {
			for _, x := range l {
				if n := printModName(x); n != "" {
					ms = append(ms, n)
				}
			}
		}
		if len(ms) > 0 {
			lines = append(lines, M{"text": "   " + strings.Join(ms, ", ")})
		}
	}
	if truthy(o["allergy_note"]) {
		lines = append(lines, M{"text": "ALLERGY: " + str(o["allergy_note"]), "bold": true})
	}
	lines = append(lines, M{"text": "Bagged " + printClock(c, time.Now()), "center": true})
	return lines, nil
}

func (c *C) hardwarePrintSticker(orderID int64, by string) (int, error) {
	lines, err := c.hardwareStickerLines(orderID)
	if err != nil || lines == nil {
		return 0, err
	}
	num, _ := c.Val(`SELECT number FROM orders WHERE id = ?`, orderID)
	if by == "" {
		by = "Packing"
	}
	return c.printEnqueue(M{"kind": "sticker", "title": fmt.Sprintf("Bag sticker #%v", num), "lines": lines}, by)
}

func (c *C) hardwareBumpKeys() M {
	out := M{}
	for k, v := range hardwareDefaultKeys {
		out[k] = v
	}
	src := c.S()["bumpbar_keys"]
	if src == "" {
		src = "{}"
	}
	if m, ok := jparse(src, M{}).(map[string]any); ok {
		for k, v := range m {
			out[k] = v
		}
	}
	return out
}

var hardwareGiftRE = regexp.MustCompile(`\D`)

func (a *App) registerHardware(rt *router) {
	a.G["stickerLines"] = func(c *C, args ...any) (any, error) {
		l, err := c.hardwareStickerLines(i64(args[0]))
		if l == nil {
			return nil, err
		}
		return l, err
	}
	a.G["printSticker"] = func(c *C, args ...any) (any, error) {
		by := ""
		if len(args) > 1 {
			by = str(args[1])
		}
		return c.hardwarePrintSticker(i64(args[0]), by)
	}
	a.G["bumpKeys"] = func(c *C, args ...any) (any, error) { return c.hardwareBumpKeys(), nil }
	a.G["eodLines"] = func(c *C, args ...any) (any, error) { return c.hardwareEodLines(str(args[0])) }

	/* ===== 1. printer lights ===== */
	rt.pub("GET /api/print/status", func(c *C) error {
		if t := c.R.Header.Get("X-Kds"); t != "" {
			if p, ok := c.a.sess.VerifyDevice("kds", t); !ok || locClaim(p) != c.Slug() {
				return fail(401, "This screen is signed out.")
			}
		} else {
			var u *auth.User
			if tok := cookie(c.R, auth.SessionCookie); tok != "" {
				u, _ = c.a.sess.StaffFromToken(c.Ctx, c.Tx, tok)
			}
			if u == nil {
				return fail(401, "Sign in first")
			}
		}
		kinds := []string{}
		for _, k := range strings.Split(c.Q("kinds"), ",") {
			if k != "" {
				kinds = append(kinds, k)
			}
		}
		area := c.Q("area")
		rows, err := c.All(`SELECT p.*, a.last_seen FROM printers p LEFT JOIN print_agents a ON a.id = p.agent_id WHERE p.active = 1 ORDER BY p.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, p := range rows {
			j := printJobsOf(p["jobs"])
			anyKind, otherKind := false, false
			for _, k := range kinds {
				if printHas(j, k) {
					anyKind = true
					if k != "ticket" {
						otherKind = true
					}
				}
			}
			pa := str(p["area"])
			if !((len(kinds) == 0 || anyKind) && (area == "" || !printHas(j, "ticket") || otherKind || pa == "" || pa == "All areas" || pa == area)) {
				continue
			}
			online := printSeenWithin(p["last_seen"], 90_000)
			var failed store.Row
			if p["last_ok"] == nil {
				failed, err = c.One(`SELECT error FROM print_jobs WHERE printer_id = ? AND status = 'failed' AND created_at > datetime('now','-30 minutes') ORDER BY id DESC LIMIT 1`, p["id"])
			} else {
				failed, err = c.One(`SELECT error FROM print_jobs WHERE printer_id = ? AND status = 'failed' AND created_at > datetime('now','-30 minutes') AND created_at > ? ORDER BY id DESC LIMIT 1`, p["id"], p["last_ok"])
			}
			if err != nil {
				return err
			}
			waiting, err := c.N(`SELECT COUNT(*) n FROM print_jobs WHERE printer_id = ? AND status IN ('queued','sent') AND created_at < datetime('now','-1 minute')`, p["id"])
			if err != nil {
				return err
			}
			state := "ok"
			if !online {
				state = "offline"
			} else if failed != nil {
				state = "error"
			} else if waiting > 0 {
				state = "stuck"
			}
			var e any
			if failed != nil && truthy(failed["error"]) {
				e = failed["error"]
			} else if waiting > 0 {
				e = fmt.Sprintf("%d waiting", waiting)
			}
			out = append(out, M{"id": p["id"], "name": p["name"], "state": state, "error": e})
		}
		return c.JSON(out)
	})

	/* ===== 4. to-go bag stickers ===== */
	rt.staff("POST /orders/{id}/print-sticker", "staff", func(c *C) error {
		n, err := c.hardwarePrintSticker(c.printNumParam("id"), c.U.Name)
		if err != nil {
			return err
		}
		return c.JSON(M{"queued": n})
	})

	/* ===== 6. no-sale drawer open ===== */
	rt.staff("POST /drawer/no-sale", "staff", func(c *C) error {
		by, err := c.managerOr("nosale")
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("reason", valid.String().Trim().Max(80).Optional()))
		if err != nil {
			return err
		}
		reason := str(b["reason"])
		ps, err := c.All(`SELECT * FROM printers WHERE active = 1 AND drawer = 1 ORDER BY id`)
		if err != nil {
			return err
		}
		if len(ps) == 0 {
			return conflict(`No printer is set to open a cash drawer. Tick "Open the cash drawer" on a printer in Devices.`)
		}
		who := c.U.Name + approvedNote(by, ", approved by %s")
		for _, p := range ps {
			lines := []M{{"text": "NO SALE", "big": true, "center": true}, {"text": who, "center": true}, {"text": printStamp(c, time.Now()), "center": true}}
			if reason != "" {
				lines = append(lines, M{"text": reason, "center": true})
			}
			if _, err := c.printEnqueue(M{"kind": "receipt", "printerId": p["id"], "title": "No sale", "drawer": true, "lines": lines}, c.U.Name); err != nil {
				return err
			}
		}
		r := reason
		if r == "" {
			r = "no reason"
		}
		if err := c.Audit("drawer.no_sale", r+approvedNote(by, " (approved by %s)")); err != nil {
			return err
		}
		detail := "No-sale drawer open by " + c.U.Name
		if reason != "" {
			detail += ": " + reason
		}
		c.Emit("owners", "security", M{"type": "printer", "detail": detail})
		return c.JSON(M{"ok": true, "drawers": len(ps)})
	})
	rt.staff("GET /drawer/no-sales", "manager", func(c *C) error {
		rows, err := c.All(`SELECT ts, user_name, detail FROM audit WHERE action = 'drawer.no_sale' AND ts > datetime('now','-30 days') ORDER BY id DESC LIMIT 100`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== 7. barcode scans ===== */
	rt.staff("GET /scan", "staff", func(c *C) error {
		code := strings.TrimSpace(c.Q("code"))
		if r := []rune(code); len(r) > 80 {
			code = string(r[:80])
		}
		if code == "" {
			return c.JSON(M{"type": "none"})
		}
		if m := regexp.MustCompile(`^BH-C-([A-Za-z0-9_-]{16,30})$`).FindStringSubmatch(code); m != nil {
			cu, err := c.One(`SELECT * FROM customers WHERE card_token = ?`, m[1])
			if err != nil {
				return err
			}
			if cu != nil {
				return c.JSON(M{"type": "customer", "id": cu["id"], "name": cu["name"]})
			}
		}
		digits := hardwareGiftRE.ReplaceAllString(code, "")
		if len(digits) >= 12 && len(digits) <= 20 {
			parts := []string{}
			for i := 0; i < len(digits); i += 4 {
				e := i + 4
				if e > len(digits) {
					e = len(digits)
				}
				parts = append(parts, digits[i:e])
			}
			g, err := c.One(`SELECT code, balance_cents, status FROM gift_cards WHERE code = ?`, strings.Join(parts, "-"))
			if err != nil {
				return err
			}
			if g != nil {
				return c.JSON(M{"type": "gift", "code": g["code"], "balanceCents": g["balance_cents"], "status": g["status"]})
			}
		}
		ing, err := c.One(`SELECT id, name, stock, unit FROM ingredients WHERE barcode = ?`, code)
		if err != nil {
			return err
		}
		if ing != nil {
			ing["type"] = "ingredient"
			return c.JSON(ing)
		}
		t, err := c.One(`SELECT code FROM tickets WHERE code = ?`, strings.ToUpper(code))
		if err != nil {
			return err
		}
		if t != nil {
			return c.JSON(M{"type": "ticket", "code": strings.ToUpper(code)})
		}
		return c.JSON(M{"type": "none", "code": code})
	})

	/* ===== 8. bump bar keys ===== */
	rt.staff("PUT /bumpbar-keys", "manager", func(c *C) error {
		k := func() valid.Schema { return valid.String().Max(20) }
		b, err := c.Body(valid.Ordered("next", k(), "prev", k(), "bump", k(), "recall", k(), "allday", k(), "select", valid.Enum("1-9", "off")))
		if err != nil {
			return err
		}
		j := hardwareOrderedJSON(hardwareDefaultKeyOrder, b)
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"bumpbar_keys": j}); err != nil {
			return err
		}
		c.Refresh()
		if err := c.Audit("bumpbar.keys", j); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})

	/* ===== 9. end-of-day print ===== */
	rt.staff("POST /eod/print", "manager", func(c *C) error {
		date := ""
		if m, ok := c.Raw().(map[string]any); ok && m["date"] != nil {
			date = fmt.Sprint(m["date"])
		}
		if !regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`).MatchString(date) {
			date = c.hardwareToday()
		}
		lines, err := c.hardwareEodLines(date)
		if err != nil {
			return err
		}
		n, err := c.printEnqueue(M{"kind": "report", "title": "End of day " + date, "lines": lines}, c.U.Name)
		if err != nil {
			return err
		}
		return c.JSON(M{"queued": n, "lines": lines})
	})
	a.every("hardware.eod", 5*time.Minute, func(c *C) error {
		s := c.S()
		if s["eod_print"] != "1" {
			return nil
		}
		hour := time.Now().In(loadTZ(hardwareTZName(c))).Hour()
		want := 23.0
		if v, err := strconv.ParseFloat(s["eod_print_hour"], 64); err == nil && s["eod_print_hour"] != "" {
			want = v
		}
		today := c.hardwareToday()
		if float64(hour) < want || s["eod_printed"] == today {
			return nil
		}
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"eod_printed": today}); err != nil {
			return err
		}
		c.Refresh()
		lines, err := c.hardwareEodLines(today)
		if err != nil {
			return err
		}
		n, err := c.printEnqueue(M{"kind": "report", "title": "End of day " + today, "lines": lines}, "Auto")
		if err != nil {
			return err
		}
		pl := "s"
		if n == 1 {
			pl = ""
		}
		return c.AuditAs(nil, "eod.print", fmt.Sprintf("%s: %d printer%s", today, n, pl), "")
	})
}
