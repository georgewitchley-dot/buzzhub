package server

// Port of pocredit.js (round 62): ask the supplier for a credit when a delivery came short (migrations/0087).
//   - POST /purchase-orders/{id}/credit-request {note?} (managers): a received order with short lines
//     (COALESCE(received_qty, qty) < qty), once per order. Emails the supplier the missing lines, prices and total
//     (kind supplier-credit-request, through emailGuest) and keeps po_credit_requests (status open). 502 when the email
//     could not be sent (nothing kept). Audited po.credit_request.
//   - PUT /purchase-orders/{id}/credit-request {status: credited | declined, amountCents?, note?} (managers): credited
//     makes a supplier credit (supplier_credits, reason short, the missing items, this order; desk.go "Supplier
//     credits"), declined makes nothing. Audited po.credit_request.credited / .declined.
//   - Order answers add creditRequest and canAskCredit.

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerPoCredit) }

// Round 63: days between follow-ups to the supplier, and the most the hourly job sends (pofollow.go).
const (
	pocreditFollowupDays = 7
	pocreditFollowupMax  = 3
)

// pocreditShort is shortLines(): the short lines of an order.
func (c *C) pocreditShort(poID any) ([]M, error) {
	rows, err := c.All(`SELECT l.qty, COALESCE(l.received_qty, l.qty) got, l.cost_cents, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id`, poID)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, l := range rows {
		q, got := f64(l["qty"]), f64(l["got"])
		if !(got < q) {
			continue
		}
		missing := backRound(q-got, 2)
		out = append(out, M{"name": l["name"], "unit": l["unit"], "ordered": backRound(q, 2), "received": backRound(got, 2), "missing": missing,
			"priceCents": roundJS(f64(l["cost_cents"])), "cents": roundJS(missing * f64(l["cost_cents"]))})
	}
	return out, nil
}

func (c *C) pocreditRow(poID any) (store.Row, error) {
	return c.One(`SELECT * FROM po_credit_requests WHERE po_id = ?`, poID)
}

func pocreditView(r store.Row, today string) any {
	if r == nil {
		return nil
	}
	lines := []any{}
	if err := json.Unmarshal([]byte(str(r["lines"])), &lines); err != nil || lines == nil {
		lines = []any{}
	}
	on := func(k string) string {
		if d := str(r[k]); d != "" {
			return " on " + poexpectDay(d)
		}
		return ""
	}
	var text string
	switch str(r["status"]) {
	case "credited":
		text = "Credited " + backroomMoney(i64(r["credited_cents"])) + on("resolved_on")
	case "declined":
		text = "The supplier said no" + on("resolved_on")
	default:
		text = "Credit of " + backroomMoney(i64(r["total_cents"])) + " asked for" + on("sent_on")
	}
	// round 63: follow-ups (pofollow.go)
	n := i64(r["followups"])
	open := str(r["status"]) == "open"
	lastSent := str(r["last_followup_on"])
	if lastSent == "" {
		lastSent = str(r["sent_on"])
	}
	var followupText, nextOn any
	if n > 0 && str(r["last_followup_on"]) != "" {
		followupText = fmt.Sprintf("Follow-up %d sent %s", n, poexpectDay(str(r["last_followup_on"])))
	}
	if open && n < pocreditFollowupMax && lastSent != "" {
		nextOn = ownerAddDays(lastSent, pocreditFollowupDays)
	}
	return M{"id": r["id"], "status": r["status"], "totalCents": r["total_cents"], "lines": lines, "note": orNil(r["note"]), "sentOn": orNil(r["sent_on"]), "sentAt": r["sent_at"],
		"creditedCents": r["credited_cents"], "creditId": r["credit_id"], "resolvedNote": orNil(r["resolved_note"]), "resolvedOn": orNil(r["resolved_on"]), "text": text,
		"followups": n, "lastFollowupOn": orNil(r["last_followup_on"]), "followupText": followupText, "nextFollowupOn": nextOn, "canFollowUp": open && lastSent != today}
}

// pocreditFields is creditRequestFields(): what every order answer adds.
func (c *C) pocreditFields(po store.Row) (M, error) {
	r, err := c.pocreditRow(po["id"])
	if err != nil {
		return nil, err
	}
	can := false
	if r == nil && str(po["status"]) == "received" {
		lines, err := c.pocreditShort(po["id"])
		if err != nil {
			return nil, err
		}
		can = len(lines) > 0
	}
	return M{"creditRequest": pocreditView(r, c.ownerToday()), "canAskCredit": can}, nil
}

func (a *App) registerPoCredit(rt *router) {
	rt.staff("POST /purchase-orders/{id}/credit-request", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("note", valid.String().Max(5000).Nullable().Optional()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return notFound("Not found")
		}
		if str(po["status"]) != "received" {
			return conflict("Only a received order can ask for a credit.")
		}
		if r, err := c.pocreditRow(po["id"]); err != nil {
			return err
		} else if r != nil {
			return conflict("A credit was already asked for on this order.")
		}
		lines, err := c.pocreditShort(po["id"])
		if err != nil {
			return err
		}
		if len(lines) == 0 {
			return conflict("Nothing was short on this order.")
		}
		note := ""
		if s, ok := b["note"].(string); ok {
			note = strings.TrimSpace(s)
		}
		if caterreqLen(note) > 300 {
			return bad("Keep your note under 300 characters")
		}
		sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, po["supplier_id"])
		if err != nil {
			return err
		}
		if sup == nil || str(sup["email"]) == "" {
			return conflict("Add the supplier's email first.")
		}
		if !emailEnabled() {
			return conflict("Email is not set up.")
		}
		var total int64
		parts := []string{}
		for _, l := range lines {
			total += i64(l["cents"])
			parts = append(parts, fmt.Sprintf("%s: %s %s missing (ordered %s, received %s) at %s = %s", str(l["name"]), fmtJSNum(f64(l["missing"])), str(l["unit"]),
				fmtJSNum(f64(l["ordered"])), fmtJSNum(f64(l["received"])), backroomMoney(i64(l["priceCents"])), backroomMoney(i64(l["cents"]))))
		}
		s := c.S()
		pid := i64(po["id"])
		extra := ""
		if note != "" {
			extra = "\n\nNote: " + note
		}
		msg := fmt.Sprintf("Hello %s,\n\nOrder %d arrived short:\n%s\n\nTotal: %s%s\n\nPlease send us a credit for %s.\n\nThank you.", str(sup["name"]), pid, strings.Join(parts, "\n"),
			backroomMoney(total), extra, backroomMoney(total))
		ok, sendErr := emailGuest(str(sup["email"]), emailMsg{Kind: "supplier-credit-request", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("Credit for order %d", pid),
			Message: msg, Link: c.a.cfg.PublicURL, Accent: s["accent"], Button: s["business_name"]})
		if !ok || sendErr != nil {
			return fail(502, "The email could not be sent. Try again in a little while.")
		}
		js, _ := json.Marshal(lines)
		if _, err := c.Run(`INSERT INTO po_credit_requests (po_id, supplier_id, lines, total_cents, note, sent_on, sent_by) VALUES (?,?,?,?,?,?,?)`,
			pid, po["supplier_id"], string(js), total, orNilStr(note), c.ownerToday(), c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("po.credit_request", fmt.Sprintf("PO %d: asked %s for %s", pid, str(sup["name"]), backroomMoney(total))); err != nil {
			return err
		}
		c.Notify("purchasing")
		r, err := c.pocreditRow(pid)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "creditRequest": pocreditView(r, c.ownerToday())})
	})

	rt.staff("PUT /purchase-orders/{id}/credit-request", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("status", valid.Enum("credited", "declined"), "amountCents", valid.Int().Min(1).Max(10_000_000).Optional(),
			"note", valid.String().Max(5000).Nullable().Optional()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return notFound("Not found")
		}
		r, err := c.pocreditRow(po["id"])
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("No credit was asked for on this order.")
		}
		if str(r["status"]) != "open" {
			return conflict("This credit request is already settled.")
		}
		note := ""
		if s, ok := b["note"].(string); ok {
			note = strings.TrimSpace(s)
		}
		if caterreqLen(note) > 300 {
			return bad("Keep your note under 300 characters")
		}
		status := str(b["status"])
		pid := i64(po["id"])
		var amount, creditID any
		if status == "credited" {
			amt := i64(r["total_cents"])
			if v, ok := b["amountCents"]; ok && v != nil {
				amt = i64(v)
			}
			amount = amt
			lines := []map[string]any{}
			_ = json.Unmarshal([]byte(str(r["lines"])), &lines)
			if len(lines) > 40 {
				lines = lines[:40]
			}
			items := []M{}
			for _, l := range lines {
				name := str(l["name"])
				if caterreqLen(name) > 60 {
					name = pocreditCut(name, 60)
				}
				items = append(items, M{"name": name, "qty": l["missing"], "note": fmt.Sprintf("short on order %d", pid)})
			}
			js, _ := json.Marshal(items)
			res, err := c.Run(`INSERT INTO supplier_credits (supplier_id, po_id, amount_cents, reason, items, created_by) VALUES (?,?,?,?,?,?)`,
				po["supplier_id"], pid, amt, "short", string(js), c.U.ID)
			if err != nil {
				return err
			}
			creditID = res.LastID
		}
		if _, err := c.Run(`UPDATE po_credit_requests SET status = ?, credited_cents = ?, credit_id = ?, resolved_note = ?, resolved_by = ?, resolved_on = ?, resolved_at = datetime('now') WHERE id = ?`,
			status, amount, creditID, orNilStr(note), c.U.ID, c.ownerToday(), r["id"]); err != nil {
			return err
		}
		what := "the supplier said no"
		if status == "credited" {
			what = "credited " + backroomMoney(amount.(int64))
		}
		if err := c.Audit("po.credit_request."+status, fmt.Sprintf("PO %d: %s", pid, what)); err != nil {
			return err
		}
		c.Notify("purchasing")
		if creditID != nil {
			c.Notify("bills")
		}
		r2, err := c.pocreditRow(pid)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "creditId": creditID, "creditRequest": pocreditView(r2, c.ownerToday())})
	})
}

// pocreditCut: the first n characters as JS counts them (UTF-16 units).
func pocreditCut(s string, n int) string {
	u := []rune(s)
	out := []rune{}
	cnt := 0
	for _, r := range u {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if cnt+w > n {
			break
		}
		cnt += w
		out = append(out, r)
	}
	return string(out)
}
