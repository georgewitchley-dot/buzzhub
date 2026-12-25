package server

// Port of invcredit.js (round 61): unpaid invoice reminders and credit notes for the invoices in club.go.
//   - Reminders: setting invoice_reminders ('0'/'1'). Job "invoice reminders" (hourly, acts from 9:00 business time)
//     emails the client a polite reminder 3, 7 and 14 days after due_date while the invoice is sent, accepted or
//     deposit_paid with money owed and the client has an email; each step once (invoices.reminder_step, reminders_sent),
//     only the latest when several are due. invoices.remind turns it off per invoice (PUT /invoices/{id}/remind).
//     Kind "invoice-reminder", audited invoice.reminder. After the 14-day one, Needs you "inv-overdue-<id>".
//     POST /invoices/remind-check runs it now (managers).
//   - Credit notes (migrations/0082, invoice_credits): POST /invoices/{id}/credits {amountCents, reason}, numbered
//     CN-0001 per location, audited invoice.credit; clubInvoiceTotals takes them off what is owed (creditedCents).
//     GET /invoices/{id}/credits has what the printable credit note needs (managers and accountants).

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerInvCredit) }

var invcreditSteps = []int64{3, 7, 14}

var invcreditDateRx = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func invcreditOpen(st string) bool { return st == "sent" || st == "accepted" || st == "deposit_paid" }

func invcreditAddDays(d string, n int64) string {
	t, _ := time.Parse("2006-01-02", d)
	return t.AddDate(0, 0, int(n)).Format("2006-01-02")
}

func invcreditDaysBetween(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return int64(tb.Sub(ta).Hours() / 24)
}

func invcreditSent(v any) []int64 {
	var raw []any
	if err := json.Unmarshal([]byte(str(v)), &raw); err != nil || raw == nil {
		return []int64{}
	}
	out := []int64{}
	for _, x := range raw {
		out = append(out, int64(f64(x)))
	}
	return out
}

// invcreditList: the credits on one invoice, oldest first.
func (c *C) invcreditList(id any) ([]M, error) {
	rows, err := c.All(`SELECT c.id, c.number, c.amount_cents, c.reason, c.at, u.name by_name FROM invoice_credits c LEFT JOIN users u ON u.id = c.user_id WHERE c.invoice_id = ? ORDER BY c.id`, id)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"id": r["id"], "number": r["number"], "amountCents": r["amount_cents"], "reason": r["reason"], "by": orNil(r["by_name"]), "at": r["at"]})
	}
	return out, nil
}

// invcreditExtras: what the staff invoice list adds (clubInvoiceView): reminders and credits.
func (c *C) invcreditExtras(inv store.Row, t M) (M, error) {
	sent := invcreditSent(inv["reminders_sent"])
	step := i64(inv["reminder_step"])
	var next any
	remind := inv["remind"] == nil || i64(inv["remind"]) == 1
	on := c.S()["invoice_reminders"] == "1" && remind && invcreditOpen(str(inv["status"])) && truthy(inv["email"]) && i64(t["dueCents"]) > 0
	// round 62: with a payment plan (invplan.go) the reminders follow each payment's due date
	planSent, planNext, hasPlan, err := c.invplanReminderInfo(inv, t, on)
	if err != nil {
		return nil, err
	}
	if hasPlan {
		next = planNext
	} else if on && invcreditDateRx.MatchString(str(inv["due_date"])) {
		for _, s := range invcreditSteps {
			if s > step {
				next = invcreditAddDays(str(inv["due_date"]), s)
				break
			}
		}
	}
	var text any
	parts := []string{}
	for _, s := range sent {
		parts = append(parts, fmt.Sprintf("day %d", s))
	}
	parts = append(parts, planSent...)
	if len(parts) > 0 {
		text = "Reminders sent: " + strings.Join(parts, ", ")
	}
	credits, err := c.invcreditList(inv["id"])
	if err != nil {
		return nil, err
	}
	return M{"remindersSent": sent, "remindersText": text, "nextReminderOn": next, "credits": credits}, nil
}

// invcreditEmail: the reminder email.
func invcreditEmail(inv store.Row, owed, step int64) (string, string) {
	more := ""
	if step >= 14 {
		more = "\n\nIf something about the invoice is not right, just reply and let us know."
	}
	return fmt.Sprintf("Reminder: %s is past due", str(inv["title"])),
		fmt.Sprintf("Hi %s,\n\nThis is a friendly reminder that %s is still owed on %s. It was due on %s.\n\nYou can see the invoice and pay at the link below. If you have already paid, thank you, and please ignore this email.%s",
			str(inv["customer_name"]), clubFmt(owed), str(inv["title"]), warrantyDay(str(inv["due_date"])), more)
}

// invcreditSweep is invoiceReminderSweep(): emails each client whose invoice is due a reminder.
func (c *C) invcreditSweep() ([]M, error) {
	out := []M{}
	s := c.S()
	if s["invoice_reminders"] != "1" {
		return out, nil
	}
	today := c.ownerToday()
	rows, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND remind = 1 AND due_date IS NOT NULL AND email IS NOT NULL AND email <> '' AND reminder_step < ? AND NOT EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`, invcreditSteps[len(invcreditSteps)-1])
	if err != nil {
		return nil, err
	}
	for _, inv := range rows {
		due := str(inv["due_date"])
		if !invcreditDateRx.MatchString(due) {
			continue
		}
		late := invcreditDaysBetween(due, today)
		step := int64(0)
		for _, x := range invcreditSteps {
			if x <= late && x > i64(inv["reminder_step"]) {
				step = x
			}
		}
		if step == 0 {
			continue
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		owed := i64(t["dueCents"])
		if owed <= 0 {
			continue
		}
		subject, message := invcreditEmail(inv, owed, step)
		link := strings.TrimSuffix(c.a.cfg.PublicURL, "/") + "/i/" + str(inv["token"]) + c.clubLocQ("?")
		ok, sendErr := emailGuest(str(inv["email"]), emailMsg{Kind: "invoice-reminder", Slug: c.Slug(), BusinessName: s["business_name"], Subject: subject, Message: message,
			Link: link, Accent: s["accent"], Button: "View and pay"})
		if sendErr != nil || !ok {
			continue
		}
		sent := append(invcreditSent(inv["reminders_sent"]), step)
		js, _ := json.Marshal(sent)
		if _, err := c.Run(`UPDATE invoices SET reminder_step = ?, reminders_sent = ?, last_reminder_on = ? WHERE id = ?`, step, string(js), today, inv["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "invoice.reminder", fmt.Sprintf("%s: day %d reminder sent (%s owed)", str(inv["title"]), step, clubFmt(owed)), ""); err != nil {
			return nil, err
		}
		out = append(out, M{"id": inv["id"], "title": inv["title"], "step": step, "owedCents": owed, "text": fmt.Sprintf("Day %d reminder sent to %s for %s", step, str(inv["customer_name"]), str(inv["title"]))})
	}
	// round 62: invoices with a payment plan (invplan.go)
	more, err := c.invplanReminderSweep(today)
	if err != nil {
		return nil, err
	}
	return append(out, more...), nil
}

// invcreditOverdue is invoicesOverdue(): "Needs you" for invoices still owed after the last (14-day) reminder.
func (c *C) invcreditOverdue() ([]M, error) {
	rows, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND reminder_step >= ? AND NOT EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`, invcreditSteps[len(invcreditSteps)-1])
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, inv := range rows {
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		owed := i64(t["dueCents"])
		if owed <= 0 {
			continue
		}
		last := ""
		if truthy(inv["last_reminder_on"]) {
			last = " on " + warrantyDay(str(inv["last_reminder_on"]))
		}
		out = append(out, M{"id": inv["id"], "title": fmt.Sprintf("%s has not paid %s", str(inv["customer_name"]), str(inv["title"])),
			"detail": fmt.Sprintf("%s still owed. It was due on %s and the last reminder went out%s. Call them, record a payment or issue a credit on the Catering page.", clubFmt(owed), warrantyDay(str(inv["due_date"])), last)})
	}
	// round 62: a payment of a plan still owed after its 14-day reminder (invplan.go)
	more, err := c.invplanOverdue()
	if err != nil {
		return nil, err
	}
	out = append(out, more...)
	sort.SliceStable(out, func(i, j int) bool { return i64(out[i]["id"]) < i64(out[j]["id"]) })
	return out, nil
}

func (a *App) registerInvCredit(rt *router) {
	rt.staff("POST /invoices/remind-check", "manager", func(c *C) error {
		sent, err := c.invcreditSweep()
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("invoices")
		}
		return c.JSON(M{"on": c.S()["invoice_reminders"] == "1", "count": len(sent), "sent": sent, "emailEnabled": emailEnabled()})
	})
	remindSchema := valid.Ordered("on", valid.Bool())
	rt.staff("PUT /invoices/{id}/remind", "manager", func(c *C) error {
		b, err := c.Body(remindSchema)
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
		if inv == nil {
			return notFound("Not found")
		}
		on := b["on"] == true
		v, word := 0, "off"
		if on {
			v, word = 1, "on"
		}
		if _, err := c.Run(`UPDATE invoices SET remind = ? WHERE id = ?`, v, inv["id"]); err != nil {
			return err
		}
		if err := c.Audit("invoice.remind", fmt.Sprintf("%s: reminders %s", str(inv["title"]), word)); err != nil {
			return err
		}
		c.Notify("invoices")
		return c.JSON(M{"ok": true, "remind": on})
	})
	rt.staff("GET /invoices/{id}/credits", "manager", func(c *C) error {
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
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		credits, err := c.invcreditList(inv["id"])
		if err != nil {
			return err
		}
		s := c.S()
		var logo any
		if s["logo_version"] != "0" {
			logo = fmt.Sprintf("/api/public/logo?l=%s&v=%s", c.Slug(), s["logo_version"])
		}
		left := i64(t["totalCents"]) - i64(t["paidCents"]) - i64(t["creditedCents"])
		if left < 0 {
			left = 0
		}
		return c.JSON(M{
			"invoice": M{"id": inv["id"], "title": inv["title"], "customerName": inv["customer_name"], "email": orNil(inv["email"]), "eventDate": orNil(inv["event_date"]), "dueDate": orNil(inv["due_date"]),
				"status": inv["status"], "totalCents": t["totalCents"], "paidCents": t["paidCents"], "creditedCents": t["creditedCents"], "dueCents": t["dueCents"]},
			"credits":   credits,
			"leftCents": left,
			"business":  M{"name": s["business_name"], "address": s["business_address"], "phone": s["business_phone"], "logo": logo},
			"currency":  s["currency"],
		})
	})
	creditSchema := valid.Ordered("amountCents", valid.Int().Min(1).Max(100000000), "reason", valid.String().Trim().MinMsg(1, "Say what the credit is for").Max(200))
	rt.staff("POST /invoices/{id}/credits", "manager", func(c *C) error {
		b, err := c.Body(creditSchema)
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
		if inv == nil {
			return notFound("Not found")
		}
		switch str(inv["status"]) {
		case "draft":
			return conflict("Send the invoice before you credit it. A draft can still be changed.")
		case "cancelled":
			return conflict("This invoice is cancelled.")
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		left := i64(t["totalCents"]) - i64(t["paidCents"]) - i64(t["creditedCents"])
		if left <= 0 {
			return conflict("Nothing is left to credit on this invoice.")
		}
		amt := i64(b["amountCents"])
		if amt > left {
			return bad(fmt.Sprintf("You can credit at most %s on this invoice.", clubFmt(left)))
		}
		seq, err := c.N(`SELECT COALESCE(MAX(seq),0) + 1 n FROM invoice_credits`)
		if err != nil {
			return err
		}
		number := fmt.Sprintf("CN-%04d", seq)
		reason := str(b["reason"])
		r, err := c.Run(`INSERT INTO invoice_credits (invoice_id, seq, number, amount_cents, reason, user_id) VALUES (?,?,?,?,?,?)`, inv["id"], seq, number, amt, reason, c.U.ID)
		if err != nil {
			return err
		}
		t2, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		status := str(inv["status"])
		if i64(t2["dueCents"]) <= 0 && status != "paid" {
			status = "paid"
			if _, err := c.Run(`UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?`, inv["id"]); err != nil {
				return err
			}
		}
		if err := c.Audit("invoice.credit", fmt.Sprintf("%s: %s for %s (%s)", str(inv["title"]), number, clubFmt(amt), reason)); err != nil {
			return err
		}
		c.Notify("invoices")
		return c.JSON(M{"ok": true, "id": r.LastID, "number": number, "status": status, "creditedCents": t2["creditedCents"], "dueCents": t2["dueCents"]})
	})
	a.every("invoice reminders", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		sent, err := c.invcreditSweep()
		if err == nil && len(sent) > 0 {
			c.Notify("invoices")
		}
		return err
	})
}
