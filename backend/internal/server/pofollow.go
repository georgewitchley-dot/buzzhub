package server

// Port of pofollow.js (round 63): chasing suppliers by email (migrations/0091).
//   - Reminder to confirm an emailed order (supconfirm.go links): setting supplier_confirm_reminder. Job "supplier
//     order confirm reminders" (hourly, from 9:00): emailed 2 or more days ago, still sent, not confirmed, supplier
//     has an email: ONE reminder (kind supplier-order-reminder) with the same confirm link and the delivery date.
//     Kept in po_supplier_links.reminded_on / reminded_at; audited po.confirm_reminder.
//     POST /purchase-orders/{id}/confirm-reminder (managers) sends one now.
//   - Credit request follow-ups (pocredit.go): setting supplier_credit_followup. Job "supplier credit follow-ups"
//     (hourly, from 9:00): open requests 7 days after the request or the last follow-up, at most 3 (kind
//     supplier-credit-followup). Kept in po_credit_requests.followups / last_followup_on; audited po.credit_followup.
//     Needs you po-credit-stale-<id> 7 days after the 3rd. POST /purchase-orders/{id}/credit-request/followup (managers).
//   - No sends while email is not set up. POST /purchase-orders/confirm-remind-check and /credit-followup-check run
//     the sweeps now (managers).

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerPoFollow) }

const pofollowConfirmDays = 2

func (c *C) pofollowEnvBase() string { return strings.TrimRight(c.a.cfg.PublicURL, "/") }

// pofollowAudit: by the signed-in manager, or by the system in a job.
func (c *C) pofollowAudit(byUser bool, action, detail string) error {
	if byUser {
		return c.Audit(action, detail)
	}
	return c.AuditAs(nil, action, detail, "")
}

// pofollowSendConfirm emails the reminder for one order (k: its po_supplier_links row). True when it went out.
func (c *C) pofollowSendConfirm(po, k, sup store.Row, base string, byUser bool) (bool, error) {
	s := c.S()
	rows, err := c.All(`SELECT l.qty, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id`, po["id"])
	if err != nil {
		return false, err
	}
	parts := []string{}
	for _, l := range rows {
		parts = append(parts, fmt.Sprintf("%s %s %s", fmtJSNum(backRound(f64(l["qty"]), 2)), str(l["unit"]), str(l["name"])))
	}
	pid := i64(po["id"])
	deliver := ""
	if e := str(po["expected_on"]); e != "" {
		deliver = "\n\nPlease deliver by " + poexpectDeliverBy(e) + "."
	}
	msg := fmt.Sprintf("Hello %s,\n\nWe emailed you order %d on %s and have not had your confirmation yet.\n\nThe order:\n%s%s\n\nPlease confirm the order, or tell us a different delivery date, with the link below.\n\nThank you.",
		str(sup["name"]), pid, poexpectDay(str(k["emailed_on"])), strings.Join(parts, "\n"), deliver)
	link := base + "/supplier-order/" + str(k["token"]) + c.caterholdLocQ()
	ok, sendErr := emailGuest(str(sup["email"]), emailMsg{Kind: "supplier-order-reminder", Slug: c.Slug(), BusinessName: s["business_name"],
		Subject: fmt.Sprintf("Reminder: order %d from %s", pid, s["business_name"]), Message: msg, Link: link, Accent: s["accent"], Button: "Confirm the order"})
	if !ok || sendErr != nil {
		return false, nil
	}
	if _, err := c.Run(`UPDATE po_supplier_links SET reminded_on = ?, reminded_at = datetime('now') WHERE po_id = ?`, c.ownerToday(), pid); err != nil {
		return false, err
	}
	if err := c.pofollowAudit(byUser, "po.confirm_reminder", fmt.Sprintf("PO %d: reminder to confirm sent to %s", pid, str(sup["name"]))); err != nil {
		return false, err
	}
	return true, nil
}

// pofollowConfirmSweep is confirmReminderSweep().
func (c *C) pofollowConfirmSweep(base string) ([]M, error) {
	out := []M{}
	if c.S()["supplier_confirm_reminder"] == "0" || !emailEnabled() {
		return out, nil
	}
	today := c.ownerToday()
	rows, err := c.All(`SELECT p.id FROM po_supplier_links k JOIN purchase_orders p ON p.id = k.po_id JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status = 'sent' AND k.confirmed_at IS NULL AND k.emailed_on IS NOT NULL AND k.emailed_on <= ? AND k.reminded_on IS NULL AND s.email IS NOT NULL AND s.email <> ''
    ORDER BY p.id`, today)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		k, err := c.One(`SELECT * FROM po_supplier_links WHERE po_id = ?`, row["id"])
		if err != nil {
			return nil, err
		}
		if ownerDaysBetween(str(k["emailed_on"]), today) < pofollowConfirmDays {
			continue
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ?`, row["id"])
		if err != nil {
			return nil, err
		}
		sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, po["supplier_id"])
		if err != nil {
			return nil, err
		}
		ok, err := c.pofollowSendConfirm(po, k, sup, base, false)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		out = append(out, M{"poId": po["id"], "supplier": sup["name"], "text": fmt.Sprintf("Reminder sent to %s about order #%d", str(sup["name"]), i64(po["id"]))})
	}
	return out, nil
}

// pofollowCreditLines: the stored lines as the request email wrote them.
func pofollowCreditLines(r store.Row) string {
	lines := []map[string]any{}
	_ = json.Unmarshal([]byte(str(r["lines"])), &lines)
	parts := []string{}
	for _, l := range lines {
		parts = append(parts, fmt.Sprintf("%s: %s %s missing (ordered %s, received %s) at %s = %s", str(l["name"]), fmtJSNum(f64(l["missing"])), str(l["unit"]),
			fmtJSNum(f64(l["ordered"])), fmtJSNum(f64(l["received"])), backroomMoney(roundJS(f64(l["priceCents"]))), backroomMoney(roundJS(f64(l["cents"])))))
	}
	return strings.Join(parts, "\n")
}

// pofollowSendCredit emails one follow-up. Returns its number (0 when it did not go out).
func (c *C) pofollowSendCredit(r, sup store.Row, byUser bool) (int64, error) {
	s := c.S()
	today := c.ownerToday()
	n := i64(r["followups"]) + 1
	sent := str(r["sent_on"])
	var days int64
	on := "an earlier day"
	if sent != "" {
		days = ownerDaysBetween(sent, today)
		on = poexpectDay(sent)
	}
	plural := "s"
	if days == 1 {
		plural = ""
	}
	pid := i64(r["po_id"])
	total := backroomMoney(i64(r["total_cents"]))
	msg := fmt.Sprintf("Hello %s,\n\nWe asked you for a credit for order %d on %s. It has been open for %d day%s and we have not heard back yet.\n\nWhat was missing:\n%s\n\nTotal: %s\n\nPlease send us a credit for %s, or tell us if something is wrong. This is follow-up %d.\n\nThank you.",
		str(sup["name"]), pid, on, days, plural, pofollowCreditLines(r), total, total, n)
	ok, sendErr := emailGuest(str(sup["email"]), emailMsg{Kind: "supplier-credit-followup", Slug: c.Slug(), BusinessName: s["business_name"],
		Subject: fmt.Sprintf("Reminder: credit for order %d", pid), Message: msg, Link: c.a.cfg.PublicURL, Accent: s["accent"], Button: s["business_name"]})
	if !ok || sendErr != nil {
		return 0, nil
	}
	if _, err := c.Run(`UPDATE po_credit_requests SET followups = ?, last_followup_on = ? WHERE id = ?`, n, today, r["id"]); err != nil {
		return 0, err
	}
	if err := c.pofollowAudit(byUser, "po.credit_followup", fmt.Sprintf("PO %d: follow-up %d sent to %s", pid, n, str(sup["name"]))); err != nil {
		return 0, err
	}
	return n, nil
}

// pofollowCreditSweep is creditFollowupSweep().
func (c *C) pofollowCreditSweep() ([]M, error) {
	out := []M{}
	if c.S()["supplier_credit_followup"] == "0" || !emailEnabled() {
		return out, nil
	}
	today := c.ownerToday()
	rows, err := c.All(`SELECT r.* FROM po_credit_requests r JOIN suppliers s ON s.id = r.supplier_id
    WHERE r.status = 'open' AND r.followups < ? AND s.email IS NOT NULL AND s.email <> '' ORDER BY r.po_id`, pocreditFollowupMax)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		last := str(r["last_followup_on"])
		if last == "" {
			last = str(r["sent_on"])
		}
		if last == "" || ownerDaysBetween(last, today) < pocreditFollowupDays {
			continue
		}
		sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, r["supplier_id"])
		if err != nil {
			return nil, err
		}
		n, err := c.pofollowSendCredit(r, sup, false)
		if err != nil {
			return nil, err
		}
		if n == 0 {
			continue
		}
		out = append(out, M{"poId": r["po_id"], "supplier": sup["name"], "n": n,
			"text": fmt.Sprintf("Follow-up %d sent to %s about the credit for order #%d", n, str(sup["name"]), i64(r["po_id"]))})
	}
	return out, nil
}

// pofollowCreditStale is creditStaleList(): Needs you once the last follow-up is 7 or more days old.
func (c *C) pofollowCreditStale() ([]M, error) {
	today := c.ownerToday()
	rows, err := c.All(`SELECT r.*, s.name sup_name FROM po_credit_requests r LEFT JOIN suppliers s ON s.id = r.supplier_id
    WHERE r.status = 'open' AND r.followups >= ? AND r.last_followup_on IS NOT NULL AND r.last_followup_on <= ? ORDER BY r.last_followup_on, r.po_id`, pocreditFollowupMax, today)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		last := str(r["last_followup_on"])
		if ownerDaysBetween(last, today) < pocreditFollowupDays {
			continue
		}
		who := str(r["sup_name"])
		if who == "" {
			who = "The supplier"
		}
		asked := ""
		if sent := str(r["sent_on"]); sent != "" {
			asked = fmt.Sprintf(" on %s (%d days ago)", poexpectDay(sent), ownerDaysBetween(sent, today))
		}
		out = append(out, M{"poId": r["po_id"],
			"title": fmt.Sprintf("%s has not answered the credit for order #%d", who, i64(r["po_id"])),
			"detail": fmt.Sprintf("You asked for %s%s and %d follow-ups went out, the last on %s. Call them, then mark it credited or declined on the Purchasing page.",
				backroomMoney(i64(r["total_cents"])), asked, i64(r["followups"]), poexpectDay(last))})
	}
	return out, nil
}

func (a *App) registerPoFollow(rt *router) {
	rt.staff("POST /purchase-orders/confirm-remind-check", "manager", func(c *C) error {
		sent, err := c.pofollowConfirmSweep(c.PublicBase())
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("purchasing")
		}
		return c.JSON(M{"on": c.S()["supplier_confirm_reminder"] != "0", "count": len(sent), "sent": sent, "emailEnabled": emailEnabled()})
	})
	rt.staff("POST /purchase-orders/credit-followup-check", "manager", func(c *C) error {
		sent, err := c.pofollowCreditSweep()
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("purchasing")
		}
		return c.JSON(M{"on": c.S()["supplier_credit_followup"] != "0", "count": len(sent), "sent": sent, "emailEnabled": emailEnabled()})
	})

	rt.staff("POST /purchase-orders/{id}/confirm-reminder", "manager", func(c *C) error {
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
		switch str(po["status"]) {
		case "cancelled":
			return conflict("This order was cancelled.")
		case "received":
			return conflict("This order was already received.")
		}
		k, err := c.supconfirmRow(po["id"])
		if err != nil {
			return err
		}
		if str(po["status"]) != "sent" || k == nil || str(k["emailed_on"]) == "" {
			return conflict("This order was not emailed to the supplier, so there is nothing to remind them about.")
		}
		if str(k["confirmed_at"]) != "" {
			return conflict("The supplier already confirmed this order.")
		}
		if str(k["reminded_on"]) == c.ownerToday() {
			return conflict("A reminder already went out today.")
		}
		sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, po["supplier_id"])
		if err != nil {
			return err
		}
		if sup == nil || str(sup["email"]) == "" {
			return bad("Add the supplier's email first.")
		}
		if !emailEnabled() {
			return conflict("Email is not set up.")
		}
		ok, err := c.pofollowSendConfirm(po, k, sup, c.PublicBase(), true)
		if err != nil {
			return err
		}
		if !ok {
			return fail(502, "The email could not be sent. Try again in a little while.")
		}
		c.Notify("purchasing")
		f, err := c.supconfirmFields(po)
		if err != nil {
			return err
		}
		f["ok"] = true
		return c.JSON(f)
	})

	rt.staff("POST /purchase-orders/{id}/credit-request/followup", "manager", func(c *C) error {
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
		last := str(r["last_followup_on"])
		if last == "" {
			last = str(r["sent_on"])
		}
		if last == c.ownerToday() {
			return conflict("The supplier was already emailed about this credit today.")
		}
		sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, r["supplier_id"])
		if err != nil {
			return err
		}
		if sup == nil || str(sup["email"]) == "" {
			return conflict("Add the supplier's email first.")
		}
		if !emailEnabled() {
			return conflict("Email is not set up.")
		}
		n, err := c.pofollowSendCredit(r, sup, true)
		if err != nil {
			return err
		}
		if n == 0 {
			return fail(502, "The email could not be sent. Try again in a little while.")
		}
		c.Notify("purchasing")
		r2, err := c.pocreditRow(po["id"])
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "creditRequest": pocreditView(r2, c.ownerToday())})
	})

	a.every("supplier order confirm reminders", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		sent, err := c.pofollowConfirmSweep(c.pofollowEnvBase())
		if err == nil && len(sent) > 0 {
			c.Notify("purchasing")
		}
		return err
	})
	a.every("supplier credit follow-ups", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		sent, err := c.pofollowCreditSweep()
		if err == nil && len(sent) > 0 {
			c.Notify("purchasing")
		}
		return err
	})
}
