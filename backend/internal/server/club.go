package server

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of club.js: memberships, catering quotes and invoices, wallet cards (web, Google
// Wallet, Apple Wallet).

func init() { modules = append(modules, (*App).registerClub) }

func clubFmt(c int64) string { return "$" + dollars(c) }

func clubTok() string {
	b := make([]byte, 15)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func clubAddPeriod(date, period string) string {
	t, _ := time.Parse("2006-01-02", date)
	if period == "year" {
		return t.AddDate(1, 0, 0).Format("2006-01-02")
	}
	return t.AddDate(0, 1, 0).Format("2006-01-02")
}

var clubTokRE = regexp.MustCompile(`^[A-Za-z0-9_-]{16,30}$`)
var clubScanRE = regexp.MustCompile(`^BH-C-([A-Za-z0-9_-]{16,30})$`)

func (c *C) clubLocQ(sep string) string {
	if c.Slug() == "main" {
		return ""
	}
	return sep + "l=" + c.Slug()
}

/* ---------------- memberships ---------------- */

func (c *C) clubActiveMembership(customerID any) (M, error) {
	if !truthy(customerID) {
		return nil, nil
	}
	m, err := c.One(`SELECT m.*, p.name plan_name, p.discount_pct, p.perk_name, p.perk_qty, p.period, p.price_cents FROM memberships m JOIN membership_plans p ON p.id = m.plan_id WHERE m.customer_id = ? AND m.status IN ('active','past_due') ORDER BY m.id DESC LIMIT 1`, customerID)
	if err != nil || m == nil {
		return nil, err
	}
	m["perksLeft"] = int64(math.Max(0, float64(i64(m["perk_qty"])-i64(m["perks_used"]))))
	m["good"] = str(m["status"]) == "active" && m["current_until"] != nil && str(m["current_until"]) >= localNow(c.S()["timezone"]).Date
	return m, nil
}

func (c *C) clubActivate(m store.Row) error {
	plan, err := c.Get(`SELECT * FROM membership_plans WHERE id = ?`, m["plan_id"])
	if err != nil {
		return err
	}
	today := localNow(c.S()["timezone"]).Date
	from := today
	if str(m["status"]) == "active" && truthy(m["current_until"]) && str(m["current_until"]) >= today {
		from = str(m["current_until"])
	}
	_, err = c.Run(`UPDATE memberships SET status = 'active', current_until = ?, perks_used = 0, renewal_payment_id = NULL, started_at = COALESCE(started_at, ?) WHERE id = ?`, clubAddPeriod(from, str(plan["period"])), today, m["id"])
	return err
}

/* ---------------- invoices ---------------- */

func (c *C) clubInvoiceTotals(inv store.Row) (M, error) {
	lines, _ := jparse(inv["lines"], []any{}).([]any)
	if lines == nil {
		lines = []any{}
	}
	sub := int64(0)
	for _, x := range lines {
		l, _ := x.(map[string]any)
		sub += roundJS(f64(l["qty"]) * f64(l["cents"]))
	}
	tax := roundJS(float64(sub) * f64(inv["tax_rate"]) / 100)
	fee := i64(inv["fee_cents"])
	base := sub + tax + fee
	// round 63: late fees (invlatefee.go) are added to what is owed; the deposit stays on the invoice before them
	lateFees, err := c.invlatefeeLines(inv["id"])
	if err != nil {
		return nil, err
	}
	late := int64(0)
	for _, f := range lateFees {
		late += i64(f["cents"])
	}
	total := base + late
	paid, err := c.Val(`SELECT COALESCE(SUM(amount_cents),0) c FROM invoice_payments WHERE invoice_id = ?`, inv["id"])
	if err != nil {
		return nil, err
	}
	p := i64(paid)
	dep := roundJS(float64(base) * f64(inv["deposit_pct"]) / 100)
	// round 61: credit notes (invcredit.go) lower what is owed; without credits nothing changes
	cr, err := c.N(`SELECT COALESCE(SUM(amount_cents),0) c FROM invoice_credits WHERE invoice_id = ?`, inv["id"])
	if err != nil {
		return nil, err
	}
	mx := func(a int64) int64 {
		if a < 0 {
			return 0
		}
		return a
	}
	depDue := dep - p
	if total-p-cr < depDue {
		depDue = total - p - cr
	}
	return M{"lines": lines, "subtotalCents": sub, "taxCents": tax, "feeCents": fee, "lateFeeCents": late, "lateFees": lateFees, "totalCents": total, "depositCents": dep, "paidCents": p, "creditedCents": cr, "dueCents": mx(total - p - cr), "depositDueCents": mx(depDue)}, nil
}

func (c *C) clubRecordInvoicePayment(inv store.Row, cents int64, method string, note, paymentID, userID any) (string, error) {
	if _, err := c.Run(`INSERT INTO invoice_payments (invoice_id, amount_cents, method, note, payment_id, user_id) VALUES (?,?,?,?,?,?)`, inv["id"], cents, method, orNil(note), orNil(paymentID), orNil(userID)); err != nil {
		return "", err
	}
	t, err := c.clubInvoiceTotals(inv)
	if err != nil {
		return "", err
	}
	status := str(inv["status"])
	switch {
	case i64(t["dueCents"]) <= 0:
		status = "paid"
	case i64(t["paidCents"]) >= i64(t["depositCents"]) && i64(t["depositCents"]) > 0:
		status = "deposit_paid"
	case status == "draft":
		status = "sent"
	}
	_, err = c.Run(`UPDATE invoices SET status = ?, paid_at = CASE WHEN ? = 'paid' THEN datetime('now') ELSE paid_at END WHERE id = ?`, status, status, inv["id"])
	return status, err
}

func (c *C) clubInvoiceView(inv store.Row, base string) (M, error) {
	t, err := c.clubInvoiceTotals(inv)
	if err != nil {
		return nil, err
	}
	out := M{}
	for k, v := range inv {
		out[k] = v
	}
	for k, v := range t {
		out[k] = v
	}
	out["cancelledText"] = clubCancelledText(inv)
	if base != "" {
		out["link"] = base + "/i/" + str(inv["token"]) + c.clubLocQ("?")
	}
	if out["payments"], err = c.All(`SELECT amount_cents, method, note, at FROM invoice_payments WHERE invoice_id = ? ORDER BY id`, inv["id"]); err != nil {
		return nil, err
	}
	if base != "" {
		// round 61: reminders and credits (invcredit.go)
		x, err := c.invcreditExtras(inv, t)
		if err != nil {
			return nil, err
		}
		for k, v := range x {
			out[k] = v
		}
		// round 62: the payment plan and the deposit reminder (invplan.go)
		if x, err = c.invplanExtras(inv, t); err != nil {
			return nil, err
		}
		for k, v := range x {
			out[k] = v
		}
	}
	return out, nil
}

// clubCancelledText (round 64): "Cancelled Mar 3: $200.00 kept, $300.00 to refund" on a cancelled invoice (catercancel.go).
func clubPolicyText(c *C, inv store.Row) any {
	if f64(inv["deposit_pct"]) > 0 {
		return catercancelText(c.catercancelRules())
	}
	return nil
}

func clubCancelledText(inv store.Row) any {
	if !truthy(inv["cancelled_on"]) {
		return nil
	}
	return catercancelCancelled(str(inv["cancelled_on"]), i64(inv["cancel_kept_cents"]), i64(inv["cancel_refund_cents"]), -1)
}

/* ---------------- wallet ---------------- */

func (c *C) clubCustomerCardToken(id any) (string, error) {
	r, err := c.One(`SELECT card_token FROM customers WHERE id = ?`, id)
	if err != nil {
		return "", err
	}
	if r != nil && truthy(r["card_token"]) {
		return str(r["card_token"]), nil
	}
	t := clubTok()
	_, err = c.Run(`UPDATE customers SET card_token = ? WHERE id = ?`, t, id)
	return t, err
}

func (c *C) clubGiftWalletToken(id any) (string, error) {
	r, err := c.One(`SELECT wallet_token FROM gift_cards WHERE id = ?`, id)
	if err != nil {
		return "", err
	}
	if r != nil && truthy(r["wallet_token"]) {
		return str(r["wallet_token"]), nil
	}
	t := clubTok()
	_, err = c.Run(`UPDATE gift_cards SET wallet_token = ? WHERE id = ?`, t, id)
	return t, err
}

func (c *C) clubFindByScan(value any) (store.Row, error) {
	v := strings.TrimSpace(backJSStr(value))
	if m := clubScanRE.FindStringSubmatch(v); m != nil {
		return c.One(`SELECT * FROM customers WHERE card_token = ?`, m[1])
	}
	return nil, nil
}

type clubCard struct {
	Kind, Token, Title, Name, QR, Accent string
	Fields                               []M
}

func (k *clubCard) m() M {
	return M{"kind": k.Kind, "token": k.Token, "title": k.Title, "name": k.Name, "qr": k.QR, "accent": k.Accent, "fields": k.Fields}
}

func (c *C) clubWalletCard(t string) (*clubCard, error) {
	if !clubTokRE.MatchString(t) {
		return nil, nil
	}
	s := c.S()
	cu, err := c.One(`SELECT * FROM customers WHERE card_token = ?`, t)
	if err != nil {
		return nil, err
	}
	if cu != nil {
		m, err := c.clubActiveMembership(cu["id"])
		if err != nil {
			return nil, err
		}
		reward, err := c.One(`SELECT title, code FROM rewards WHERE customer_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1`, cu["id"])
		if err != nil {
			return nil, err
		}
		every := backNum(s["loyalty_every"], 0)
		fields := []M{}
		if m != nil {
			renew := " (renew)"
			if m["good"] == true {
				renew = ""
			}
			fields = append(fields, M{"label": "Membership", "value": str(m["plan_name"]) + renew})
			if truthy(m["perk_qty"]) {
				label := str(m["perk_name"])
				if label == "" {
					label = "Perks"
				}
				fields = append(fields, M{"label": label, "value": fmt.Sprintf("%d of %d left", i64(m["perksLeft"]), i64(m["perk_qty"]))})
			}
		}
		if s["loyalty_enabled"] == "1" && every != 0 {
			fields = append(fields, M{"label": "Visits", "value": fmt.Sprintf("%s of %s to your next reward", fmtJSNum(math.Mod(f64(cu["visits"]), every)), fmtJSNum(every))})
		}
		if reward != nil {
			fields = append(fields, M{"label": "Reward ready", "value": reward["title"]})
		}
		return &clubCard{"member", t, s["business_name"], str(cu["name"]), "BH-C-" + t, s["accent"], fields}, nil
	}
	g, err := c.One(`SELECT * FROM gift_cards WHERE wallet_token = ?`, t)
	if err != nil || g == nil {
		return nil, err
	}
	name := str(g["name"])
	if name == "" {
		name = "Gift card"
	}
	return &clubCard{"gift", t, s["business_name"] + " gift card", name, str(g["code"]), s["accent"],
		[]M{{"label": "Balance", "value": clubFmt(i64(g["balance_cents"]))}, {"label": "Card", "value": g["code"]}}}, nil
}

type clubGoogleSA struct {
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
}

func clubGoogle() (string, *clubGoogleSA) {
	issuer, raw := os.Getenv("GOOGLE_WALLET_ISSUER_ID"), os.Getenv("GOOGLE_WALLET_SERVICE_ACCOUNT")
	if issuer == "" || raw == "" {
		return "", nil
	}
	var sa clubGoogleSA
	if json.Unmarshal([]byte(raw), &sa) != nil || sa.ClientEmail == "" || sa.PrivateKey == "" {
		return "", nil
	}
	return issuer, &sa
}

func clubAppleOn() bool {
	for _, k := range []string{"APPLE_PASS_TYPE_ID", "APPLE_TEAM_ID", "APPLE_PASS_CERT", "APPLE_PASS_KEY", "APPLE_WWDR_CERT"} {
		if os.Getenv(k) == "" {
			return false
		}
	}
	return true
}

func clubWalletStatus() M {
	_, sa := clubGoogle()
	return M{"google": sa != nil, "apple": clubAppleOn()}
}

func clubCut(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

func (c *C) clubGoogleSaveURL(card *clubCard, base string) any {
	issuer, sa := clubGoogle()
	if sa == nil {
		return nil
	}
	slug := c.Slug()
	classID := issuer + ".buzzhub_" + regexp.MustCompile(`[^a-z0-9_]`).ReplaceAllString(slug, "_")
	objectID := regexp.MustCompile(`[^A-Za-z0-9._-]`).ReplaceAllString(issuer+"."+slug+"_"+card.Token, "_")
	mods := []M{}
	for i, f := range card.Fields {
		mods = append(mods, M{"id": fmt.Sprintf("f%d", i), "header": f["label"], "body": f["value"]})
	}
	key, err := jwt.ParseRSAPrivateKeyFromPEM([]byte(sa.PrivateKey))
	if err != nil {
		return nil
	}
	claims := jwt.MapClaims{"iss": sa.ClientEmail, "aud": "google", "typ": "savetowallet", "origins": []string{base}, "iat": time.Now().Unix(),
		"payload": M{"genericClasses": []M{{"id": classID}}, "genericObjects": []M{{
			"id": objectID, "classId": classID, "state": "ACTIVE", "hexBackgroundColor": card.Accent,
			"cardTitle":       M{"defaultValue": M{"language": "en", "value": clubCut(card.Title, 60)}},
			"header":          M{"defaultValue": M{"language": "en", "value": clubCut(card.Name, 60)}},
			"barcode":         M{"type": "QR_CODE", "value": card.QR},
			"textModulesData": mods,
			"linksModuleData": M{"uris": []M{{"uri": base + "/w/" + card.Token, "description": "Open my card"}}},
		}}}}
	tok, err := jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(key)
	if err != nil {
		return nil
	}
	return "https://pay.google.com/gp/v/save/" + tok
}

func (c *C) clubStartPay(pid int64, opts M) (string, error) {
	v, err := c.G("startPay", pid, opts)
	return str(v), err
}

func (c *C) clubPayOn() (bool, error) {
	v, err := c.G("onlinePayEnabled")
	return truthy(v), err
}

func (c *C) clubRenewals() error {
	s := c.S()
	today := localNow(s["timezone"]).Date
	rows, err := c.All(`SELECT m.*, p.name plan_name, p.price_cents, p.period, c.email, c.name cname FROM memberships m JOIN membership_plans p ON p.id = m.plan_id JOIN customers c ON c.id = m.customer_id WHERE m.status IN ('active','past_due') AND m.current_until <= ?`, addDays(today, 3))
	if err != nil {
		return err
	}
	for _, m := range rows {
		until := str(m["current_until"])
		if truthy(m["cancel_at_end"]) {
			if until < today {
				if _, err := c.Run(`UPDATE memberships SET status = 'cancelled' WHERE id = ?`, m["id"]); err != nil {
					return err
				}
			}
			continue
		}
		if until < today && str(m["status"]) == "active" {
			if _, err := c.Run(`UPDATE memberships SET status = 'past_due' WHERE id = ?`, m["id"]); err != nil {
				return err
			}
		}
		on, err := c.clubPayOn()
		if err != nil {
			return err
		}
		if truthy(m["renewal_payment_id"]) || !on {
			continue
		}
		price := i64(m["price_cents"])
		plan := str(m["plan_name"])
		r, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('membership', ?, 'card', ?, ?)`, price, plan+" renewal", reachJSON(reachObj{{"membershipId", m["id"]}, {"renew", true}}))
		if err != nil {
			return err
		}
		base := strings.TrimRight(c.a.cfg.PublicURL, "/")
		url, err := c.clubStartPay(r.LastID, M{"base": base, "lines": []M{{"name": s["business_name"] + ": " + plan + " renewal", "cents": price}}, "successUrl": base + "/account", "cancelUrl": base + "/account", "email": m["email"], "descr": plan + " renewal"})
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE memberships SET renewal_payment_id = ? WHERE id = ?`, r.LastID, m["id"]); err != nil {
			return err
		}
		msg := fmt.Sprintf("Your %s membership renews on %s. Tap to renew for %s.", plan, until, clubFmt(price))
		c.a.pushToCustomer(c.Ctx, c.Tx, i64(m["customer_id"]), M{"title": s["business_name"] + ": time to renew", "body": msg, "tag": "renew", "url": strings.Replace(url, base, "", 1)})
		if emailEnabled() && truthy(m["email"]) {
			_, _ = emailGuest(str(m["email"]), emailMsg{Kind: "membership-renewal", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "Renew your " + plan + " membership", Message: msg, Link: url, Accent: s["accent"], Button: "Renew now"})
		}
	}
	return nil
}

func clubDateField() valid.Schema {
	return valid.String().Regex(`^\d{4}-\d{2}-\d{2}$`).Optional().Or(valid.Literal(""))
}

func (a *App) registerClub(rt *router) {
	a.G["activeMembership"] = func(c *C, args ...any) (any, error) {
		m, err := c.clubActiveMembership(args[0])
		if m == nil {
			return nil, err
		}
		return m, err
	}
	a.G["findByScan"] = func(c *C, args ...any) (any, error) {
		r, err := c.clubFindByScan(args[0])
		if r == nil {
			return nil, err
		}
		return r, err
	}
	// member pricing at the register: their plan's percent off
	a.G["memberDiscount"] = func(c *C, args ...any) (any, error) {
		m, err := c.clubActiveMembership(args[0])
		if err != nil || m == nil || m["good"] != true || f64(m["discount_pct"]) <= 0 {
			return nil, err
		}
		return M{"cents": roundJS(f64(args[1]) * f64(m["discount_pct"]) / 100), "pct": m["discount_pct"], "plan": m["plan_name"]}, nil
	}
	a.G["invoiceTotals"] = func(c *C, args ...any) (any, error) { return c.clubInvoiceTotals(args[0].(store.Row)) }
	a.G["walletStatus"] = func(c *C, args ...any) (any, error) { return clubWalletStatus(), nil }
	a.G["giftWalletLink"] = func(c *C, args ...any) (any, error) {
		t, err := c.clubGiftWalletToken(args[0])
		return str(args[1]) + "/w/" + t + c.clubLocQ("?"), err
	}
	// payment hooks (commerce.js h.payHooks[kind]); called with the paid payments row
	a.G["payHooks.membership"] = func(c *C, args ...any) (any, error) {
		p := args[0].(store.Row)
		meta, _ := jparse(p["meta"], M{}).(map[string]any)
		m, err := c.One(`SELECT * FROM memberships WHERE id = ?`, meta["membershipId"])
		if err != nil || m == nil {
			return nil, err
		}
		if err := c.clubActivate(m); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "member.paid", fmt.Sprintf("membership %s %s", backJSStr(m["id"]), clubFmt(i64(p["amount_cents"]))), ""); err != nil {
			return nil, err
		}
		c.Notify("members")
		return nil, nil
	}
	a.G["payHooks.invoice"] = func(c *C, args ...any) (any, error) {
		p := args[0].(store.Row)
		meta, _ := jparse(p["meta"], M{}).(map[string]any)
		inv, err := c.One(`SELECT * FROM invoices WHERE id = ?`, meta["invoiceId"])
		if err != nil || inv == nil {
			return nil, err
		}
		method := str(p["method"])
		if method == "" {
			method = str(p["provider"])
		}
		if method == "" {
			method = "online"
		}
		st, err := c.clubRecordInvoicePayment(inv, i64(p["amount_cents"]), method, meta["part"], p["id"], nil)
		if err != nil {
			return nil, err
		}
		amt := clubFmt(i64(p["amount_cents"]))
		if err := c.AuditAs(nil, "invoice.paid", fmt.Sprintf("%s: %s (%s)", str(inv["title"]), amt, st), ""); err != nil {
			return nil, err
		}
		c.Notify("invoices")
		c.alertOwners(c.S()["business_name"]+": invoice payment", fmt.Sprintf(`%s paid %s on "%s".`, str(inv["customer_name"]), amt, str(inv["title"])), "invoice")
		return nil, nil
	}

	/* ===== plans + members (staff) ===== */
	planFields := []any{"name", valid.String().Trim().Min(1).Max(50), "description", valid.String().Trim().Max(200).Optional(), "priceCents", valid.Int().Min(100).Max(1000000),
		"period", valid.Enum("month", "year"), "discountPct", valid.Number().Min(0).Max(50).Default(0), "perkName", valid.String().Trim().Max(40).Optional(),
		"perkQty", valid.Int().Min(0).Max(100).Default(0)}
	planSchema := valid.Ordered(planFields...)
	planEdit := valid.Ordered(append(append([]any{}, planFields...), "active", valid.Bool().Optional())...)
	rt.staff("GET /memberships", "manager", func(c *C) error {
		plans, err := c.All(`SELECT p.*, (SELECT COUNT(*) FROM memberships m WHERE m.plan_id = p.id AND m.status = 'active') members FROM membership_plans p ORDER BY p.active DESC, p.price_cents`)
		if err != nil {
			return err
		}
		members, err := c.All(`SELECT m.*, c.name, c.email, p.name plan_name, p.price_cents, p.period, p.perk_qty, p.perk_name FROM memberships m JOIN customers c ON c.id = m.customer_id JOIN membership_plans p ON p.id = m.plan_id WHERE m.status <> 'pending' OR m.created_at > datetime('now','-1 day') ORDER BY m.status, c.name LIMIT 500`)
		if err != nil {
			return err
		}
		monthly := int64(0)
		for _, m := range members {
			if str(m["status"]) != "active" {
				continue
			}
			if str(m["period"]) == "year" {
				monthly += roundJS(f64(m["price_cents"]) / 12)
			} else {
				monthly += i64(m["price_cents"])
			}
		}
		return c.JSON(M{"plans": plans, "members": members, "monthlyCents": monthly})
	})
	rt.staff("POST /membership-plans", "manager", func(c *C) error {
		b, err := c.Body(planSchema)
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO membership_plans (name, description, price_cents, period, discount_pct, perk_name, perk_qty) VALUES (?,?,?,?,?,?,?)`, b["name"], orNil(b["description"]), b["priceCents"], b["period"], b["discountPct"], orNil(b["perkName"]), b["perkQty"])
		if err != nil {
			return err
		}
		if err := c.Audit("plan.create", fmt.Sprintf("%s %s/%s", str(b["name"]), clubFmt(i64(b["priceCents"])), str(b["period"]))); err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /membership-plans/{id}", "manager", func(c *C) error {
		b, err := c.Body(planEdit)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		var active any
		if v, ok := b["active"]; ok {
			active = v
		}
		if _, err := c.Run(`UPDATE membership_plans SET name=?, description=?, price_cents=?, period=?, discount_pct=?, perk_name=?, perk_qty=?, active=COALESCE(?, active) WHERE id=?`,
			b["name"], orNil(b["description"]), b["priceCents"], b["period"], b["discountPct"], orNil(b["perkName"]), b["perkQty"], active, id); err != nil {
			return err
		}
		if err := c.Audit("plan.edit", str(b["name"])); err != nil {
			return err
		}
		return c.OK()
	})
	// sell at the counter for cash or card on your own terminal
	sellSchema := valid.Ordered("customerId", valid.Int(), "planId", valid.Int(), "method", valid.Enum("cash", "card", "other"))
	rt.staff("POST /memberships", "staff", func(c *C) error {
		b, err := c.Body(sellSchema)
		if err != nil {
			return err
		}
		plan, err := c.One(`SELECT * FROM membership_plans WHERE id = ? AND active = 1`, b["planId"])
		if err != nil {
			return err
		}
		if plan == nil {
			return bad("Pick a plan")
		}
		if cu, err := c.One(`SELECT 1 FROM customers WHERE id = ?`, b["customerId"]); err != nil {
			return err
		} else if cu == nil {
			return notFound("Customer not found")
		}
		m, err := c.One(`SELECT * FROM memberships WHERE customer_id = ? AND status IN ('active','past_due','pending') ORDER BY id DESC LIMIT 1`, b["customerId"])
		if err != nil {
			return err
		}
		if m == nil || i64(m["plan_id"]) != i64(plan["id"]) {
			if m != nil {
				if _, err := c.Run(`UPDATE memberships SET status = 'cancelled' WHERE id = ?`, m["id"]); err != nil {
					return err
				}
			}
			r, err := c.Run(`INSERT INTO memberships (customer_id, plan_id) VALUES (?, ?)`, b["customerId"], plan["id"])
			if err != nil {
				return err
			}
			if m, err = c.Get(`SELECT * FROM memberships WHERE id = ?`, r.LastID); err != nil {
				return err
			}
		}
		if err := c.clubActivate(m); err != nil {
			return err
		}
		label := str(plan["name"]) + " membership"
		if _, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, status, label, meta, user_id, paid_at) VALUES ('membership', ?, ?, 'paid', ?, ?, ?, datetime('now'))`, plan["price_cents"], b["method"], label, reachJSON(reachObj{{"membershipId", m["id"]}}), c.U.ID); err != nil {
			return err
		}
		if b["method"] == "cash" {
			cs, err := c.One(`SELECT id FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1`)
			if err != nil {
				return err
			}
			if cs != nil {
				if _, err := c.Run(`INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id) VALUES (?, 'in', ?, ?, ?)`, cs["id"], plan["price_cents"], label, c.U.ID); err != nil {
					return err
				}
			}
		}
		if err := c.Audit("member.sell", fmt.Sprintf("%s to customer %d (%s)", str(plan["name"]), i64(b["customerId"]), str(b["method"]))); err != nil {
			return err
		}
		c.Notify("members")
		am, err := c.clubActiveMembership(b["customerId"])
		if err != nil {
			return err
		}
		if am == nil {
			return c.JSON(nil)
		}
		return c.JSON(am)
	})
	rt.staff("POST /memberships/{id}/perk", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.One(`SELECT m.*, p.perk_qty, p.perk_name FROM memberships m JOIN membership_plans p ON p.id = m.plan_id WHERE m.id = ? AND m.status = 'active'`, id)
		if err != nil {
			return err
		}
		if m == nil {
			return conflict("This membership is not active")
		}
		if i64(m["perks_used"]) >= i64(m["perk_qty"]) {
			n := str(m["perk_name"])
			if n == "" {
				n = "perks"
			}
			return conflict("No " + n + " left this period")
		}
		if _, err := c.Run(`UPDATE memberships SET perks_used = perks_used + 1 WHERE id = ?`, m["id"]); err != nil {
			return err
		}
		if err := c.Audit("member.perk", fmt.Sprintf("%s for membership %s", backJSStr(m["perk_name"]), backJSStr(m["id"]))); err != nil {
			return err
		}
		return c.JSON(M{"left": i64(m["perk_qty"]) - i64(m["perks_used"]) - 1})
	})
	rt.staff("POST /memberships/{id}/cancel", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE memberships SET status = 'cancelled' WHERE id = ?`, id); err != nil {
			return err
		}
		if err := c.Audit("member.cancel", "membership "+c.Param("id")); err != nil {
			return err
		}
		return c.OK()
	})
	// find a customer at the register: name, email, phone, or a scanned wallet card
	nonDigit := regexp.MustCompile(`\D`)
	rt.staff("GET /customer-search", "staff", func(c *C) error {
		q := clubCut(strings.TrimSpace(c.Q("q")), 60)
		if len([]rune(q)) < 2 {
			return c.JSON([]any{})
		}
		scanned, err := c.clubFindByScan(q)
		if err != nil {
			return err
		}
		rows := []store.Row{}
		if scanned != nil {
			rows = append(rows, scanned)
		} else {
			d := nonDigit.ReplaceAllString(q, "")
			if d == "" {
				d = "~"
			}
			if rows, err = c.All(`SELECT * FROM customers WHERE name LIKE ? OR email LIKE ? OR REPLACE(REPLACE(REPLACE(phone,'-',''),' ',''),'(','') LIKE ? ORDER BY visits DESC, id LIMIT 8`, "%"+q+"%", "%"+q+"%", "%"+d+"%"); err != nil {
				return err
			}
		}
		out := []M{}
		for _, cu := range rows {
			m, err := c.clubActiveMembership(cu["id"])
			if err != nil {
				return err
			}
			var member any
			if m != nil {
				member = M{"id": m["id"], "plan": m["plan_name"], "good": m["good"], "discountPct": m["discount_pct"], "perkName": m["perk_name"], "perksLeft": m["perksLeft"], "until": m["current_until"]}
			}
			out = append(out, M{"id": cu["id"], "name": cu["name"], "email": cu["email"], "phone": cu["phone"], "visits": i64(cu["visits"]), "tags": crmTags(cu["tags"]), "member": member})
		}
		return c.JSON(out)
	})

	/* ===== memberships (customers) ===== */
	rt.pub("GET /api/c/plans", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		plans, err := c.All(`SELECT id, name, description, price_cents, period, discount_pct, perk_name, perk_qty FROM membership_plans WHERE active = 1 ORDER BY price_cents`)
		if err != nil {
			return err
		}
		var mem any
		m, err := c.clubActiveMembership(cu.ID)
		if err != nil {
			return err
		}
		if m != nil {
			mem = m
		} else {
			p, err := c.One(`SELECT m.*, p.name plan_name FROM memberships m JOIN membership_plans p ON p.id = m.plan_id WHERE m.customer_id = ? AND m.status = 'pending' ORDER BY m.id DESC LIMIT 1`, cu.ID)
			if err != nil {
				return err
			}
			if p != nil {
				mem = p
			}
		}
		on, err := c.clubPayOn()
		if err != nil {
			return err
		}
		return c.JSON(M{"plans": plans, "membership": mem, "payOnline": on, "currency": c.S()["currency"]})
	})
	joinSchema := valid.Ordered("planId", valid.Int())
	rt.pub("POST /api/c/memberships", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		b, err := c.Body(joinSchema)
		if err != nil {
			return err
		}
		plan, err := c.One(`SELECT * FROM membership_plans WHERE id = ? AND active = 1`, b["planId"])
		if err != nil {
			return err
		}
		if plan == nil {
			return bad("That plan is not available")
		}
		if on, err := c.clubPayOn(); err != nil {
			return err
		} else if !on {
			return fail(503, "Online payments are not set up yet. Join at the counter.")
		}
		cur, err := c.clubActiveMembership(cu.ID)
		if err != nil {
			return err
		}
		if cur != nil && cur["good"] == true {
			return conflict("You already have a membership")
		}
		if _, err := c.Run(`UPDATE memberships SET status = 'cancelled' WHERE customer_id = ? AND status = 'pending'`, cu.ID); err != nil {
			return err
		}
		mr, err := c.Run(`INSERT INTO memberships (customer_id, plan_id) VALUES (?, ?)`, cu.ID, plan["id"])
		if err != nil {
			return err
		}
		name := str(plan["name"])
		pr, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('membership', ?, 'card', ?, ?)`, plan["price_cents"], name+" membership", reachJSON(reachObj{{"membershipId", mr.LastID}}))
		if err != nil {
			return err
		}
		base := c.PublicBase()
		l := c.clubLocQ("?")
		url, err := c.clubStartPay(pr.LastID, M{"base": base, "lines": []M{{"name": fmt.Sprintf("%s: %s (1 %s)", c.S()["business_name"], name, str(plan["period"])), "cents": plan["price_cents"]}},
			"successUrl": base + "/account" + l, "cancelUrl": base + "/account" + l, "email": cu.Email, "descr": name + " membership"})
		if err != nil {
			return err
		}
		return c.JSON(M{"url": url})
	})
	rt.pub("POST /api/c/memberships/cancel", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		m, err := c.clubActiveMembership(cu.ID)
		if err != nil {
			return err
		}
		if m == nil {
			return notFound("No membership to cancel")
		}
		if _, err := c.Run(`UPDATE memberships SET cancel_at_end = 1 WHERE id = ?`, m["id"]); err != nil {
			return err
		}
		if err := c.AuditAs(nil, "member.cancel_end", cu.Name, c.IP()); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "until": m["current_until"]})
	})
	// renewals: 3 days before the end, send a pay link; lapse after the end date
	a.every("renewals", time.Hour, func(c *C) error { return c.clubRenewals() })

	/* ===== catering quotes and invoices ===== */
	invSchema := valid.Ordered(
		"title", valid.String().Trim().Min(1).Max(80), "customerName", valid.String().Trim().Min(1).Max(80),
		"email", valid.String().Trim().Email().Max(120).Optional().Or(valid.Literal("")), "phone", valid.String().Trim().Max(30).Optional(),
		"eventDate", clubDateField(), "eventNotes", valid.String().Trim().Max(500).Optional(), "dueDate", clubDateField(),
		"lines", valid.Array(valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "qty", valid.Number().Min(0.01).Max(10000), "cents", valid.Int().Min(0).Max(10000000))).Min(1).Max(60),
		"taxRate", valid.Number().Min(0).Max(30), "depositPct", valid.Number().Min(0).Max(100), "feeCents", valid.Int().Min(0).Max(1000000).Default(0))
	invArgs := func(b valid.M) []any {
		return []any{b["title"], b["customerName"], orNil(b["email"]), orNil(b["phone"]), orNil(b["eventDate"]), orNil(b["eventNotes"]), reachJSON(b["lines"]), b["taxRate"], b["depositPct"], b["feeCents"], orNil(b["dueDate"])}
	}
	rt.staff("GET /invoices", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM invoices ORDER BY id DESC LIMIT 200`)
		if err != nil {
			return err
		}
		list := []M{}
		for _, i := range rows {
			v, err := c.clubInvoiceView(i, c.PublicBase())
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		on, err := c.clubPayOn()
		if err != nil {
			return err
		}
		return c.JSON(M{"invoices": list, "emailEnabled": emailEnabled(), "payOnline": on})
	})
	rt.staff("POST /invoices", "manager", func(c *C) error {
		b, err := c.Body(invSchema)
		if err != nil {
			return err
		}
		args := append([]any{clubTok()}, invArgs(b)...)
		r, err := c.Run(`INSERT INTO invoices (token, title, customer_name, email, phone, event_date, event_notes, lines, tax_rate, deposit_pct, fee_cents, due_date, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, append(args, c.U.ID)...)
		if err != nil {
			return err
		}
		if err := c.Audit("invoice.create", str(b["title"])); err != nil {
			return err
		}
		inv, err := c.Get(`SELECT * FROM invoices WHERE id = ?`, r.LastID)
		if err != nil {
			return err
		}
		v, err := c.clubInvoiceView(inv, c.PublicBase())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("PUT /invoices/{id}", "manager", func(c *C) error {
		b, err := c.Body(invSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		inv, err := c.One(`SELECT * FROM invoices WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if inv == nil || str(inv["status"]) == "paid" || str(inv["status"]) == "cancelled" {
			return conflict("This invoice is closed")
		}
		if _, err := c.Run(`UPDATE invoices SET title=?, customer_name=?, email=?, phone=?, event_date=?, event_notes=?, lines=?, tax_rate=?, deposit_pct=?, fee_cents=?, due_date=? WHERE id=?`, append(invArgs(b), inv["id"])...); err != nil {
			return err
		}
		if err := c.Audit("invoice.edit", str(b["title"])); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /invoices/{id}/send", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		inv, err := c.One(`SELECT * FROM invoices WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if inv == nil {
			return notFound("Not found")
		}
		v, err := c.clubInvoiceView(inv, c.PublicBase())
		if err != nil {
			return err
		}
		s := c.S()
		emailed := false
		if truthy(inv["email"]) && emailEnabled() {
			kind := "Invoice"
			if str(inv["status"]) == "draft" {
				kind = "Quote"
			}
			dep := ""
			if d := i64(v["depositCents"]); d != 0 {
				dep = ", with a " + clubFmt(d) + " deposit to confirm"
			}
			emailed, _ = emailGuest(str(inv["email"]), emailMsg{Kind: "invoice", Slug: c.Slug(), BusinessName: s["business_name"], Subject: kind + ": " + str(inv["title"]),
				Message: fmt.Sprintf("Hi %s,\n\nHere is your %s for %s%s. Review it and pay securely at the link below.", str(inv["customer_name"]), str(inv["title"]), clubFmt(i64(v["totalCents"])), dep),
				Link:    str(v["link"]), Accent: s["accent"], Button: "View and pay"})
		}
		if _, err := c.Run(`UPDATE invoices SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END, sent_at = datetime('now') WHERE id = ?`, inv["id"]); err != nil {
			return err
		}
		suffix := ""
		if emailed {
			suffix = " (emailed)"
		}
		if err := c.Audit("invoice.send", str(inv["title"])+suffix); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "emailed": emailed, "link": v["link"]})
	})
	paySchema := valid.Ordered("cents", valid.Int().Min(1).Max(100000000), "method", valid.Enum("cash", "check", "card", "bank", "other"), "note", valid.String().Trim().Max(80).Optional())
	rt.staff("POST /invoices/{id}/payment", "manager", func(c *C) error {
		b, err := c.Body(paySchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		inv, err := c.One(`SELECT * FROM invoices WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if inv == nil || str(inv["status"]) == "cancelled" {
			return conflict("This invoice is closed")
		}
		st, err := c.clubRecordInvoicePayment(inv, i64(b["cents"]), str(b["method"]), b["note"], nil, c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("invoice.payment", fmt.Sprintf("%s: %s %s", str(inv["title"]), clubFmt(i64(b["cents"])), str(b["method"]))); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "status": st})
	})
	rt.staff("POST /invoices/{id}/cancel", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		// round 64: an open invoice also gets what the cancellation policy keeps and refunds (catercancel.go)
		inv, err := c.One(`SELECT * FROM invoices WHERE id = ?`, id)
		if err != nil {
			return err
		}
		var cancel any
		detail := "#" + c.Param("id")
		if inv != nil && str(inv["status"]) != "paid" && str(inv["status"]) != "cancelled" {
			t, err := c.clubInvoiceTotals(inv)
			if err != nil {
				return err
			}
			rules := c.catercancelRules()
			today := opsToday(c)
			var days int64
			if ev := str(inv["event_date"]); ev != "" {
				days = catercancelDaysUntil(today, ev)
			}
			sp := catercancelSplit(i64(t["paidCents"]), i64(t["depositCents"]), days, rules)
			if _, err := c.Run(`UPDATE invoices SET cancelled_on = ?, cancel_kept_cents = ?, cancel_refund_cents = ? WHERE id = ?`, today, sp.kept, sp.refund, inv["id"]); err != nil {
				return err
			}
			cx := sp.out(rules)
			cx["text"] = catercancelCancelled(today, sp.kept, sp.refund, -1)
			cancel = cx
			if sp.paid > 0 {
				detail += fmt.Sprintf(": %s kept, %s to refund", watchMoney(sp.kept), watchMoney(sp.refund))
			}
		}
		if _, err := c.Run(`UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status <> 'paid'`, id); err != nil {
			return err
		}
		if err := c.Audit("invoice.cancel", detail); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "cancel": cancel})
	})

	invByToken := func(c *C) (store.Row, error) {
		t := c.Param("token")
		if !clubTokRE.MatchString(t) {
			return nil, nil
		}
		return c.One(`SELECT * FROM invoices WHERE token = ? AND status <> 'draft'`, t)
	}
	rt.pub("GET /api/i/{token}", func(c *C) error {
		inv, err := invByToken(c)
		if err != nil {
			return err
		}
		if inv == nil {
			return notFound("This quote link is not valid.")
		}
		s := c.S()
		v, err := c.clubInvoiceView(inv, "")
		if err != nil {
			return err
		}
		var logo any
		if s["logo_version"] != "0" {
			logo = fmt.Sprintf("/api/public/logo?l=%s&v=%s", c.Slug(), s["logo_version"])
		}
		on, err := c.clubPayOn()
		if err != nil {
			return err
		}
		pl, err := c.invplanPublic(inv, v)
		if err != nil {
			return err
		}
		pubFees := []M{}
		for _, f := range v["lateFees"].([]M) {
			pubFees = append(pubFees, M{"cents": f["cents"], "addedOn": f["addedOn"], "instalment": f["instalment"], "text": f["text"]})
		}
		return c.JSON(M{"plan": pl["plan"], "nextInstalment": pl["nextInstalment"], "nextPaymentText": pl["nextPaymentText"], "planOutOfStep": pl["planOutOfStep"], "lateFeeCents": v["lateFeeCents"], "lateFees": pubFees, "title": inv["title"], "customerName": inv["customer_name"], "eventDate": inv["event_date"], "eventNotes": inv["event_notes"], "dueDate": inv["due_date"],
			"status": inv["status"], "acceptedName": inv["accepted_name"], "acceptedAt": inv["accepted_at"], "lines": v["lines"], "subtotalCents": v["subtotalCents"], "taxCents": v["taxCents"],
			"taxRate": inv["tax_rate"], "feeCents": v["feeCents"], "totalCents": v["totalCents"], "depositCents": v["depositCents"], "depositPct": inv["deposit_pct"], "paidCents": v["paidCents"],
			"creditedCents": v["creditedCents"], "dueCents": v["dueCents"], "depositDueCents": v["depositDueCents"], "business": M{"name": s["business_name"], "accent": s["accent"], "logo": logo, "address": s["business_address"]},
			"currency": s["currency"], "payOnline": on, "cancelPolicyText": clubPolicyText(c, inv), "cancelledText": clubCancelledText(inv)})
	}, a.publicLim())
	acceptSchema := valid.Ordered("name", valid.String().Trim().Min(2).Max(80))
	rt.pub("POST /api/i/{token}/accept", func(c *C) error {
		inv, err := invByToken(c)
		if err != nil {
			return err
		}
		if inv == nil || str(inv["status"]) == "cancelled" {
			return conflict("This quote is no longer open")
		}
		b, err := c.Body(acceptSchema)
		if err != nil {
			return err
		}
		name := str(b["name"])
		if !truthy(inv["accepted_at"]) {
			if _, err := c.Run(`UPDATE invoices SET accepted_name = ?, accepted_at = datetime('now'), status = CASE WHEN status = 'sent' THEN 'accepted' ELSE status END WHERE id = ?`, name, inv["id"]); err != nil {
				return err
			}
		}
		if err := c.AuditAs(nil, "invoice.accept", fmt.Sprintf("%s by %s", str(inv["title"]), name), c.IP()); err != nil {
			return err
		}
		c.Notify("invoices")
		c.alertOwners(c.S()["business_name"]+": quote accepted", fmt.Sprintf(`%s accepted "%s".`, name, str(inv["title"])), "invoice")
		return c.OK()
	}, a.publicLim())
	partSchema := valid.Ordered("part", valid.Enum("deposit", "balance", "instalment"))
	rt.pub("POST /api/i/{token}/pay", func(c *C) error {
		inv, err := invByToken(c)
		if err != nil {
			return err
		}
		if inv == nil || str(inv["status"]) == "cancelled" || str(inv["status"]) == "paid" {
			return conflict("Nothing to pay on this invoice")
		}
		if on, err := c.clubPayOn(); err != nil {
			return err
		} else if !on {
			return fail(503, "Online payment is not set up. Contact us to pay.")
		}
		b, err := c.Body(partSchema)
		if err != nil {
			return err
		}
		part := str(b["part"])
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		cents := i64(t["dueCents"])
		what := "balance"
		if part == "deposit" {
			cents, what = i64(t["depositDueCents"]), "deposit"
		}
		// round 62: the next payment of a payment plan (invplan.go); paying the full balance stays possible
		if part == "instalment" {
			_, nx, err := c.invplanFor(inv, t)
			if err != nil {
				return err
			}
			m, ok := nx.(M)
			if !ok {
				return conflict("This invoice has no payment plan.")
			}
			if left := i64(m["leftCents"]); left < cents {
				cents = left
			}
			what = fmt.Sprintf("payment %d of %d", i64(m["n"]), i64(m["of"]))
		}
		if cents <= 0 {
			return conflict("Nothing left to pay")
		}
		title := str(inv["title"])
		r, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('invoice', ?, 'card', ?, ?)`, cents, title+" "+part, reachJSON(reachObj{{"invoiceId", inv["id"]}, {"part", part}}))
		if err != nil {
			return err
		}
		base := c.PublicBase()
		back := base + "/i/" + str(inv["token"]) + c.clubLocQ("?")
		url, err := c.clubStartPay(r.LastID, M{"base": base, "lines": []M{{"name": fmt.Sprintf("%s (%s)", title, what), "cents": cents}}, "successUrl": back, "cancelUrl": back, "email": inv["email"], "descr": title + " " + part})
		if err != nil {
			return err
		}
		return c.JSON(M{"url": url})
	}, a.publicLim())

	/* ===== wallet cards ===== */
	rt.pub("GET /api/c/wallet", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		t, err := c.clubCustomerCardToken(cu.ID)
		if err != nil {
			return err
		}
		out := M{"token": t, "url": "/w/" + t + c.clubLocQ("?")}
		for k, v := range clubWalletStatus() {
			out[k] = v
		}
		return c.JSON(out)
	})
	rt.staff("GET /giftcards/{id}/wallet", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.clubGiftWalletToken(id)
		if err != nil {
			return err
		}
		return c.JSON(M{"url": c.PublicBase() + "/w/" + t + c.clubLocQ("?")})
	})
	rt.pub("GET /api/w/{token}", func(c *C) error {
		card, err := c.clubWalletCard(c.Param("token"))
		if err != nil {
			return err
		}
		if card == nil {
			return notFound("This card link is not valid.")
		}
		s := c.S()
		svg, err := qrSVG(card.QR, 1, "", "", false)
		if err != nil {
			return err
		}
		out := card.m()
		out["svg"], out["google"], out["apple"] = svg, c.clubGoogleSaveURL(card, c.PublicBase()), clubAppleOn()
		out["logo"] = nil
		if s["logo_version"] != "0" {
			out["logo"] = fmt.Sprintf("/api/public/logo?l=%s&v=%s", c.Slug(), s["logo_version"])
		}
		return c.JSON(out)
	}, a.publicLim())
	rt.pub("GET /api/w/{token}/pass.pkpass", func(c *C) error {
		card, err := c.clubWalletCard(c.Param("token"))
		if err != nil {
			return err
		}
		if card == nil {
			c.W.WriteHeader(404)
			return nil
		}
		if !clubAppleOn() {
			return notFound("Apple Wallet is not set up")
		}
		buf, err := c.clubApplePass(card, c.PublicBase(), filepath.Join(c.a.cfg.StaticDir, "icon-192.png"))
		if err != nil {
			return err
		}
		c.W.Header().Set("Content-Type", "application/vnd.apple.pkpass")
		c.W.Header().Set("Content-Disposition", `attachment; filename="card.pkpass"`)
		c.W.WriteHeader(200)
		_, _ = c.W.Write(buf)
		return nil
	}, a.publicLim())
	rt.staff("GET /wallet/status", "manager", func(c *C) error { return c.JSON(clubWalletStatus()) })
}
