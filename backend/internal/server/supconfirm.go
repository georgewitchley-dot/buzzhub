package server

// Port of supconfirm.js (round 62): the supplier confirms an emailed order from a link (migrations/0087).
//   - The order email (POST /purchase-orders/{id}/send {email: true}, back.go) carries /supplier-order/<token>
//     (po_supplier_links, one row per order, made once) as its button "Confirm the order".
//   - GET /api/supplier-order/{token} (public): business name, order number, lines (item, qty, unit; no prices), notes,
//     the expected day and the earlier answer. 404 bad link, 410 once the order is received or cancelled.
//   - POST /api/supplier-order/{token}/confirm {date?, note?} (public): a date not in the past, a note up to 300
//     characters, 10 answers per order in an hour (429). A different date moves expected_on (audited po.expected by
//     "Supplier"); audited po.supplier_confirm; one push to managers and owners (tag stock-confirm-<id>).
//   - Order answers add supplierConfirm; Needs you po-unconfirmed-<id> (store/orders) 2 days after emailing.
//   - Round 63: po_supplier_links.reminded_on / reminded_at (migrations/0091): the one reminder to confirm (pofollow.go).

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerSupConfirm) }

const supconfirmPerHour = 10

var supconfirmTokRE = regexp.MustCompile(`^[A-Za-z0-9_-]{20,40}$`)

func (c *C) supconfirmRow(poID any) (store.Row, error) {
	return c.One(`SELECT * FROM po_supplier_links WHERE po_id = ?`, poID)
}

// supconfirmLink is supplierLink(): the supplier's link for an order (made the first time).
func (c *C) supconfirmLink(poID any) (string, error) {
	r, err := c.supconfirmRow(poID)
	if err != nil {
		return "", err
	}
	if r == nil {
		if _, err := c.Run(`INSERT INTO po_supplier_links (po_id, token) VALUES (?, ?)`, poID, caterholdToken(18)); err != nil {
			return "", err
		}
		if r, err = c.supconfirmRow(poID); err != nil {
			return "", err
		}
	}
	return c.PublicBase() + "/supplier-order/" + str(r["token"]) + c.caterholdLocQ(), nil
}

// supconfirmEmailed is supplierLinkEmailed(): the order email went out today.
func (c *C) supconfirmEmailed(poID any) error {
	_, err := c.Run(`UPDATE po_supplier_links SET emailed_on = ? WHERE po_id = ?`, c.ownerToday(), poID)
	return err
}

// supconfirmFields is supplierConfirmFields(): what every order answer adds.
func (c *C) supconfirmFields(po store.Row) (M, error) {
	r, err := c.supconfirmRow(po["id"])
	if err != nil {
		return nil, err
	}
	if r == nil {
		return M{"supplierConfirm": nil}, nil
	}
	confirmed := str(r["confirmed_at"]) != ""
	text := "Not confirmed yet"
	if confirmed {
		text = "Confirmed by supplier " + poexpectDay(str(r["confirmed_on"]))
		if d := str(r["confirmed_date"]); d != "" {
			text += ", delivering " + poexpectDay(d)
		}
		if i64(r["date_changed"]) != 0 {
			text += " (a new date)"
		}
	} else if str(r["emailed_on"]) != "" {
		text = "Waiting for the supplier to confirm"
	}
	// round 63: the reminder to confirm (pofollow.go)
	var reminderText any
	if d := str(r["reminded_on"]); d != "" {
		reminderText = "Reminder sent " + poexpectDay(d)
	}
	canRemind := str(po["status"]) == "sent" && !confirmed && str(r["reminded_on"]) != c.ownerToday()
	return M{"supplierConfirm": M{"path": "/supplier-order/" + str(r["token"]) + c.caterholdLocQ(), "emailedOn": orNil(r["emailed_on"]), "confirmed": confirmed,
		"confirmedOn": orNil(r["confirmed_on"]), "confirmedDate": orNil(r["confirmed_date"]), "note": orNil(r["supplier_note"]), "dateChanged": i64(r["date_changed"]) != 0,
		"text": text, "remindedOn": orNil(r["reminded_on"]), "reminderText": reminderText, "canRemind": canRemind}}, nil
}

// supconfirmUnconfirmed is poUnconfirmedList(): emailed orders not confirmed 2 or more days later, still sent.
func (c *C) supconfirmUnconfirmed() ([]M, error) {
	today := c.ownerToday()
	rows, err := c.All(`SELECT p.id, p.expected_on, k.emailed_on, k.reminded_on, s.name FROM po_supplier_links k JOIN purchase_orders p ON p.id = k.po_id LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status = 'sent' AND k.confirmed_at IS NULL AND k.emailed_on IS NOT NULL AND k.emailed_on <= ? ORDER BY k.emailed_on, p.id`, today)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, p := range rows {
		on := str(p["emailed_on"])
		if ownerDaysBetween(on, today) < 2 {
			continue
		}
		name := str(p["name"])
		who := name
		if who == "" {
			who = "The supplier"
		}
		detail := "It was emailed on " + poexpectDay(on)
		if e := str(p["expected_on"]); e != "" {
			detail += " for delivery on " + poexpectDay(e)
		}
		detail += "."
		if rd := str(p["reminded_on"]); rd != "" {
			detail += " Reminder sent " + poexpectDay(rd) + "."
		}
		out = append(out, M{"poId": p["id"], "supplier": orNil(name), "emailedOn": on,
			"title":  fmt.Sprintf("%s has not confirmed order #%d", who, i64(p["id"])),
			"detail": detail + " Call them to check it is coming."})
	}
	return out, nil
}

func (a *App) registerSupConfirm(rt *router) {
	find := func(c *C) (store.Row, store.Row, error) {
		t := c.Param("token")
		var k, po store.Row
		var err error
		if supconfirmTokRE.MatchString(t) {
			if k, err = c.One(`SELECT * FROM po_supplier_links WHERE token = ?`, t); err != nil {
				return nil, nil, err
			}
			if k != nil {
				if po, err = c.One(`SELECT * FROM purchase_orders WHERE id = ?`, k["po_id"]); err != nil {
					return nil, nil, err
				}
			}
		}
		if po == nil {
			return nil, nil, notFound("This order link is not valid. Ask us for a new one.")
		}
		switch str(po["status"]) {
		case "received":
			return nil, nil, fail(410, "This order was already delivered. Thank you!")
		case "cancelled":
			return nil, nil, fail(410, "This order was cancelled. Contact us if you have questions.")
		}
		return k, po, nil
	}
	publicView := func(c *C, k, po store.Row) (M, error) {
		s := c.S()
		sup, err := c.One(`SELECT name FROM suppliers WHERE id = ?`, po["supplier_id"])
		if err != nil {
			return nil, err
		}
		var supName any
		if sup != nil {
			supName = orNil(sup["name"])
		}
		rows, err := c.All(`SELECT l.qty, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id`, po["id"])
		if err != nil {
			return nil, err
		}
		lines := []M{}
		for _, l := range rows {
			lines = append(lines, M{"item": l["name"], "qty": backRound(f64(l["qty"]), 2), "unit": l["unit"]})
		}
		var expDay, confirmed any
		if e := str(po["expected_on"]); e != "" {
			expDay = poexpectDeliverBy(e)
		}
		if str(k["confirmed_at"]) != "" {
			var day any
			if d := str(k["confirmed_date"]); d != "" {
				day = poexpectDeliverBy(d)
			}
			confirmed = M{"on": k["confirmed_on"], "date": orNil(k["confirmed_date"]), "day": day, "note": orNil(k["supplier_note"]), "changed": i64(k["date_changed"]) != 0}
		}
		return M{"business": M{"name": s["business_name"], "accent": s["accent"]}, "number": po["id"], "supplier": supName, "notes": orNil(po["notes"]),
			"lines": lines, "expectedOn": orNil(po["expected_on"]), "expectedDay": expDay, "today": c.ownerToday(), "confirmed": confirmed}, nil
	}

	rt.pub("GET /api/supplier-order/{token}", func(c *C) error {
		k, po, err := find(c)
		if err != nil {
			return err
		}
		v, err := publicView(c, k, po)
		if err != nil {
			return err
		}
		c.W.Header().Set("Cache-Control", "no-store")
		return c.JSON(v)
	}, a.publicLim())

	rt.pub("POST /api/supplier-order/{token}/confirm", func(c *C) error {
		k, po, err := find(c)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("date", valid.String().Nullable().Optional(), "note", valid.String().Max(5000).Nullable().Optional()))
		if err != nil {
			return err
		}
		since := time.Now().Add(-time.Hour).UTC().Format("2006-01-02 15:04:05")
		n, err := c.N(`SELECT COUNT(*) n FROM po_supplier_replies WHERE po_id = ? AND at >= ?`, po["id"], since)
		if err != nil {
			return err
		}
		if n >= supconfirmPerHour {
			return fail(429, "You have answered a lot in the last hour. Wait a little, or call us.")
		}
		today := c.ownerToday()
		date := ""
		if d, ok := b["date"].(string); ok && d != "" {
			if !poexpectValidDay(d) {
				return bad("Pick a real delivery date")
			}
			if d < today {
				return bad("Pick a delivery date that is not in the past")
			}
			date = d
		}
		note := ""
		if s, ok := b["note"].(string); ok {
			note = strings.TrimSpace(s)
		}
		if caterreqLen(note) > 300 {
			return bad("Keep your note under 300 characters")
		}
		exp := str(po["expected_on"])
		changed := date != "" && date != exp
		final := exp
		if date != "" {
			final = date
		}
		var ip any
		if s := c.IP(); s != "" {
			ip = s
		}
		if changed {
			if _, err := c.Run(`UPDATE purchase_orders SET expected_on = ?, late_warned_at = NULL WHERE id = ?`, date, po["id"]); err != nil {
				return err
			}
		}
		dc := 0
		if changed || i64(k["date_changed"]) != 0 {
			dc = 1
		}
		if _, err := c.Run(`UPDATE po_supplier_links SET confirmed_at = datetime('now'), confirmed_on = ?, confirmed_date = ?, supplier_note = ?, date_changed = ? WHERE po_id = ?`,
			today, orNilStr(final), orNilStr(note), dc, po["id"]); err != nil {
			return err
		}
		ch := 0
		if changed {
			ch = 1
		}
		if _, err := c.Run(`INSERT INTO po_supplier_replies (po_id, date, note, changed, ip) VALUES (?,?,?,?,?)`, po["id"], orNilStr(date), orNilStr(note), ch, ip); err != nil {
			return err
		}
		who := &supconfirmWho
		id := i64(po["id"])
		if changed {
			if err := c.Tx.Audit(c.Ctx, nil, who, "po.expected", fmt.Sprintf("PO %d: expected %s (the supplier changed the date)", id, poexpectDay(date)), str(ip)); err != nil {
				return err
			}
		}
		detail := fmt.Sprintf("PO %d: confirmed by the supplier", id)
		if final != "" {
			detail += ", delivering " + poexpectDay(final)
		}
		if note != "" {
			detail += ": " + caterreqShort(note, 200)
		}
		if err := c.Tx.Audit(c.Ctx, nil, who, "po.supplier_confirm", detail, str(ip)); err != nil {
			return err
		}
		c.Notify("purchasing")
		supName := "The supplier"
		if sup, err := c.One(`SELECT name FROM suppliers WHERE id = ?`, po["supplier_id"]); err != nil {
			return err
		} else if sup != nil && str(sup["name"]) != "" {
			supName = str(sup["name"])
		}
		body := fmt.Sprintf("%s confirmed order #%d", supName, id)
		if final != "" {
			body += ", delivering " + poexpectDeliverBy(final)
		}
		if changed {
			body += " (a new date)"
		}
		body += "."
		if note != "" {
			body += fmt.Sprintf(" Note: \"%s\"", caterreqShort(note, 140))
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": fmt.Sprintf("%s: order #%d confirmed", c.S()["business_name"], id), "body": body,
			"tag": fmt.Sprintf("stock-confirm-%d", id), "url": "/purchasing"}, 0)
		k2, err := c.supconfirmRow(po["id"])
		if err != nil {
			return err
		}
		po2, err := c.Get(`SELECT * FROM purchase_orders WHERE id = ?`, po["id"])
		if err != nil {
			return err
		}
		v, err := publicView(c, k2, po2)
		if err != nil {
			return err
		}
		out := M{"ok": true, "text": "Thank you! The order is confirmed."}
		if changed {
			out["text"] = "Thank you! We have your new delivery date."
		}
		for kk, x := range v {
			out[kk] = x
		}
		return c.JSON(out)
	}, a.publicLim())
}

// the audit's "who" for what the supplier did from their link
var supconfirmWho = "Supplier"
