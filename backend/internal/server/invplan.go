package server

// Port of invplan.js (round 62): payment plans and deposit reminders for the invoices in club.go.
//   - Payment plans (migrations/0085, invoice_plan_items, invoices.plan_base_cents): PUT /invoices/{id}/plan
//     {instalments: [{dueOn, amountCents}]} splits what is owed after payments and credits into 2-12 payments (dates
//     ascending, not before today, adding up exactly); money that came in after the plan was made is applied to the
//     payments in order. Replaceable while nothing past the first payment is paid, else 409; DELETE removes it.
//     Audited invoice.plan. With a plan the unpaid reminders (invcredit.go) go out 3, 7 and 14 days after each
//     payment's due date (invplanReminderSweep). The public page pays the next payment (part "instalment").
//   - Deposit reminders: setting invoice_deposit_reminder_days (0-60, 0 = off). Job "invoice deposit reminders"
//     (hourly, from 9:00) emails the client once (per event date) when the deposit is unpaid and the event is that many
//     days away or less. kind "invoice-deposit-reminder", audited invoice.deposit_reminder. POST
//     /invoices/deposit-remind-check runs it now (managers).
//   - Round 63 (lane A): planOutOfStep (null, or {planLeftCents, owedCents, diffCents, text}) on every answer with the
//     plan; POST /invoices/{id}/plan/rebuild spreads what is owed now over the unpaid payments (paid ones and the dates
//     kept; one new payment 14 days on when none is unpaid). Needs you "inv-plan-step-<id>".

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerInvPlan) }

var invplanOrdinals = []string{"first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth"}

func invplanOrdinal(n int64) string {
	if n >= 1 && int(n) <= len(invplanOrdinals) {
		return invplanOrdinals[n-1]
	}
	return fmt.Sprintf("number %d", n)
}

func invplanRealDate(d string) bool {
	if !invcreditDateRx.MatchString(d) {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

func invplanShortDay(d string) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	return fmt.Sprintf("%s %d", warrantyMon[t.Month()-1], t.Day())
}

func (c *C) invplanRows(id any) ([]store.Row, error) {
	return c.All(`SELECT * FROM invoice_plan_items WHERE invoice_id = ? ORDER BY n`, id)
}

// invplanPlan is invoicePlan(): the plan with what is paid on each payment, and the next payment (nil when none).
func invplanPlan(inv store.Row, t M, rows []store.Row, today string) ([]M, any) {
	left := i64(t["paidCents"]) + i64(t["creditedCents"]) - i64(inv["plan_base_cents"])
	if left < 0 {
		left = 0
	}
	dueGiven := false
	plan := []M{}
	for _, r := range rows {
		amt := i64(r["amount_cents"])
		paid := amt
		if left < paid {
			paid = left
		}
		left -= paid
		status := "upcoming"
		switch {
		case paid >= amt:
			status = "paid"
		case str(r["due_on"]) < today:
			status = "late"
		case !dueGiven:
			status, dueGiven = "due", true
		}
		plan = append(plan, M{"n": i64(r["n"]), "dueOn": str(r["due_on"]), "amountCents": amt, "paidCents": paid, "status": status})
	}
	var next any
	for _, p := range plan {
		if p["status"] != "paid" {
			next = M{"n": p["n"], "of": len(plan), "dueOn": p["dueOn"], "amountCents": p["amountCents"], "leftCents": i64(p["amountCents"]) - i64(p["paidCents"]), "late": p["status"] == "late"}
			break
		}
	}
	return plan, next
}

func (c *C) invplanFor(inv store.Row, t M) ([]M, any, error) {
	rows, err := c.invplanRows(inv["id"])
	if err != nil {
		return nil, nil, err
	}
	plan, next := invplanPlan(inv, t, rows, c.ownerToday())
	return plan, next, nil
}

// invplanNextText is nextPaymentText().
func invplanNextText(nx any) any {
	m, ok := nx.(M)
	if !ok {
		return nil
	}
	if m["late"] == true {
		return fmt.Sprintf("Payment of %s was due on %s", clubFmt(i64(m["leftCents"])), warrantyDay(str(m["dueOn"])))
	}
	return fmt.Sprintf("Next payment %s on %s", clubFmt(i64(m["leftCents"])), warrantyDay(str(m["dueOn"])))
}

// invplanOutOfStep is planOutOfStep(): nil when the unpaid part of the plan adds up to what is owed.
func invplanOutOfStep(inv store.Row, t M, plan []M) any {
	owed := i64(t["dueCents"])
	if len(plan) == 0 || !invcreditOpen(str(inv["status"])) || owed <= 0 {
		return nil
	}
	left := int64(0)
	for _, p := range plan {
		left += i64(p["amountCents"]) - i64(p["paidCents"])
	}
	if left == owed {
		return nil
	}
	return M{"planLeftCents": left, "owedCents": owed, "diffCents": owed - left, "text": fmt.Sprintf("The payment plan adds up to %s but %s is now owed.", clubFmt(left), clubFmt(owed))}
}

// invplanPublic: what the client's invoice page adds.
func (c *C) invplanPublic(inv store.Row, t M) (M, error) {
	plan, next, err := c.invplanFor(inv, t)
	if err != nil {
		return nil, err
	}
	return M{"plan": plan, "nextInstalment": next, "nextPaymentText": invplanNextText(next), "planOutOfStep": invplanOutOfStep(inv, t, plan)}, nil
}

// invplanStepList is plansOutOfStep(): "Needs you" for open invoices whose plan no longer adds up.
func (c *C) invplanStepList() ([]M, error) {
	invs, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, inv := range invs {
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		plan, _, err := c.invplanFor(inv, t)
		if err != nil {
			return nil, err
		}
		x, ok := invplanOutOfStep(inv, t, plan).(M)
		if !ok {
			continue
		}
		out = append(out, M{"id": inv["id"], "title": fmt.Sprintf("The payment plan for %s no longer adds up", str(inv["title"])),
			"detail": str(x["text"]) + " Open the invoice on the Catering page and choose Fix the plan."})
	}
	return out, nil
}

// invplanExtras is invoicePlanExtras(): what the staff invoice list adds.
func (c *C) invplanExtras(inv store.Row, t M) (M, error) {
	out, err := c.invplanPublic(inv, t)
	if err != nil {
		return nil, err
	}
	var depOn, depText any
	if truthy(inv["deposit_reminder_on"]) && inv["deposit_reminder_event"] != nil && str(inv["deposit_reminder_event"]) == str(inv["event_date"]) && inv["event_date"] != nil {
		depOn = str(inv["deposit_reminder_on"])
		depText = "Deposit reminder sent " + invplanShortDay(str(inv["deposit_reminder_on"]))
	}
	out["depositReminderOn"] = depOn
	out["depositReminderText"] = depText
	return out, nil
}

// invplanReminderInfo is planReminderInfo(): the plan reminders sent and the next one (ok=false without a plan).
func (c *C) invplanReminderInfo(inv store.Row, t M, can bool) ([]string, any, bool, error) {
	rows, err := c.invplanRows(inv["id"])
	if err != nil || len(rows) == 0 {
		return nil, nil, false, err
	}
	plan, _ := invplanPlan(inv, t, rows, c.ownerToday())
	sent := []string{}
	next := ""
	for i, r := range rows {
		for _, s := range invcreditSent(r["reminders_sent"]) {
			sent = append(sent, fmt.Sprintf("payment %d day %d", i64(r["n"]), s))
		}
		if can && plan[i]["status"] != "paid" {
			for _, s := range invcreditSteps {
				if s > i64(r["reminder_step"]) {
					d := invcreditAddDays(str(r["due_on"]), s)
					if next == "" || d < next {
						next = d
					}
					break
				}
			}
		}
	}
	if next == "" {
		return sent, nil, true, nil
	}
	return sent, next, true, nil
}

// invplanReminderSweep is planReminderSweep(): 3, 7 and 14 days after each payment's due date, each once.
func (c *C) invplanReminderSweep(today string) ([]M, error) {
	out := []M{}
	s := c.S()
	invs, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND remind = 1 AND email IS NOT NULL AND email <> '' AND EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`)
	if err != nil {
		return nil, err
	}
	for _, inv := range invs {
		rows, err := c.invplanRows(inv["id"])
		if err != nil {
			return nil, err
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		plan, _ := invplanPlan(inv, t, rows, today)
		for i, r := range rows {
			p := plan[i]
			if p["status"] == "paid" {
				continue
			}
			late := invcreditDaysBetween(str(r["due_on"]), today)
			step := int64(0)
			for _, x := range invcreditSteps {
				if x <= late && x > i64(r["reminder_step"]) {
					step = x
				}
			}
			if step == 0 {
				continue
			}
			n := i64(r["n"])
			left := i64(p["amountCents"]) - i64(p["paidCents"])
			more := ""
			if step >= 14 {
				more = "\n\nIf something about the invoice is not right, just reply and let us know."
			}
			subject := fmt.Sprintf("Reminder: payment %d of %d for %s is past due", n, len(rows), str(inv["title"]))
			message := fmt.Sprintf("Hi %s,\n\nThis is a friendly reminder that the %s payment on %s, %s, was due on %s. In all, %s is still owed.\n\nYou can see the invoice and your payment plan, and pay, at the link below. If you have already paid, thank you, and please ignore this email.%s",
				str(inv["customer_name"]), invplanOrdinal(n), str(inv["title"]), clubFmt(left), warrantyDay(str(r["due_on"])), clubFmt(i64(t["dueCents"])), more)
			link := strings.TrimSuffix(c.a.cfg.PublicURL, "/") + "/i/" + str(inv["token"]) + c.clubLocQ("?")
			ok, sendErr := emailGuest(str(inv["email"]), emailMsg{Kind: "invoice-reminder", Slug: c.Slug(), BusinessName: s["business_name"], Subject: subject, Message: message,
				Link: link, Accent: s["accent"], Button: "View and pay"})
			if sendErr != nil || !ok {
				continue
			}
			sent := append(invcreditSent(r["reminders_sent"]), step)
			js, _ := json.Marshal(sent)
			if _, err := c.Run(`UPDATE invoice_plan_items SET reminder_step = ?, reminders_sent = ?, last_reminder_on = ? WHERE id = ?`, step, string(js), today, r["id"]); err != nil {
				return nil, err
			}
			if err := c.AuditAs(nil, "invoice.reminder", fmt.Sprintf("%s: payment %d day %d reminder sent (%s owed)", str(inv["title"]), n, step, clubFmt(left)), ""); err != nil {
				return nil, err
			}
			out = append(out, M{"id": inv["id"], "title": inv["title"], "step": step, "instalment": n, "owedCents": left,
				"text": fmt.Sprintf("Day %d reminder sent to %s for payment %d of %s", step, str(inv["customer_name"]), n, str(inv["title"]))})
		}
	}
	return out, nil
}

// invplanOverdue is planOverdue(): "Needs you" for plan invoices with a payment owed after its 14-day reminder.
func (c *C) invplanOverdue() ([]M, error) {
	last := invcreditSteps[len(invcreditSteps)-1]
	invs, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id AND p.reminder_step >= ?) ORDER BY id`, last)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, inv := range invs {
		rows, err := c.invplanRows(inv["id"])
		if err != nil {
			return nil, err
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		if i64(t["dueCents"]) <= 0 {
			continue
		}
		plan, _ := invplanPlan(inv, t, rows, c.ownerToday())
		for i, r := range rows {
			if i64(r["reminder_step"]) < last || plan[i]["status"] == "paid" {
				continue
			}
			lr := ""
			if truthy(r["last_reminder_on"]) {
				lr = " on " + warrantyDay(str(r["last_reminder_on"]))
			}
			out = append(out, M{"id": inv["id"], "title": fmt.Sprintf("%s has not paid %s", str(inv["customer_name"]), str(inv["title"])),
				"detail": fmt.Sprintf("Payment %d of %d (%s) was due on %s and the last reminder went out%s. %s is still owed in all. Call them, record a payment or issue a credit on the Catering page.",
					i64(r["n"]), len(rows), clubFmt(i64(plan[i]["amountCents"])-i64(plan[i]["paidCents"])), warrantyDay(str(r["due_on"])), lr, clubFmt(i64(t["dueCents"])))})
			break
		}
	}
	return out, nil
}

// invplanDepositSweep is depositReminderSweep().
func (c *C) invplanDepositSweep() ([]M, error) {
	out := []M{}
	s := c.S()
	days := int64(f64(s["invoice_deposit_reminder_days"]))
	if days <= 0 {
		return out, nil
	}
	today := c.ownerToday()
	rows, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND remind = 1 AND event_date IS NOT NULL AND email IS NOT NULL AND email <> '' AND deposit_pct > 0 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	for _, inv := range rows {
		ev := str(inv["event_date"])
		if !invplanRealDate(ev) {
			continue
		}
		if truthy(inv["deposit_reminder_on"]) && inv["deposit_reminder_event"] != nil && str(inv["deposit_reminder_event"]) == ev {
			continue
		}
		until := invcreditDaysBetween(today, ev)
		if until < 0 || until > days {
			continue
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		dep := i64(t["depositDueCents"])
		if dep <= 0 {
			continue
		}
		when := fmt.Sprintf("in %d days", until)
		if until == 0 {
			when = "today"
		} else if until == 1 {
			when = "tomorrow"
		}
		subject := "Reminder: your deposit for " + str(inv["title"])
		message := fmt.Sprintf("Hi %s,\n\n%s is %s, on %s. The deposit of %s to confirm it has not come in yet.\n\nYou can see the invoice and pay the deposit at the link below. If you have already paid, thank you, and please ignore this email.",
			str(inv["customer_name"]), str(inv["title"]), when, warrantyDay(ev), clubFmt(dep))
		link := strings.TrimSuffix(c.a.cfg.PublicURL, "/") + "/i/" + str(inv["token"]) + c.clubLocQ("?")
		ok, sendErr := emailGuest(str(inv["email"]), emailMsg{Kind: "invoice-deposit-reminder", Slug: c.Slug(), BusinessName: s["business_name"], Subject: subject, Message: message,
			Link: link, Accent: s["accent"], Button: "View and pay"})
		if sendErr != nil || !ok {
			continue
		}
		if _, err := c.Run(`UPDATE invoices SET deposit_reminder_on = ?, deposit_reminder_event = ? WHERE id = ?`, today, ev, inv["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "invoice.deposit_reminder", fmt.Sprintf("%s: deposit reminder sent (%s due, event %s)", str(inv["title"]), clubFmt(dep), warrantyDay(ev)), ""); err != nil {
			return nil, err
		}
		out = append(out, M{"id": inv["id"], "title": inv["title"], "depositDueCents": dep, "eventDate": ev, "text": fmt.Sprintf("Deposit reminder sent to %s for %s", str(inv["customer_name"]), str(inv["title"]))})
	}
	return out, nil
}

func (a *App) registerInvPlan(rt *router) {
	planSchema := valid.Ordered("instalments", valid.Array(valid.Ordered("dueOn", valid.String().Max(20), "amountCents", valid.Int().Min(-100000000).Max(100000000))).Max(50))
	rt.staff("PUT /invoices/{id}/plan", "manager", func(c *C) error {
		b, err := c.Body(planSchema)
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
			return conflict("Send the invoice before you set up a payment plan. A draft can still be changed.")
		case "cancelled":
			return conflict("This invoice is cancelled.")
		case "paid":
			return conflict("This invoice is paid in full.")
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		rows, err := c.invplanRows(inv["id"])
		if err != nil {
			return err
		}
		if len(rows) > 0 {
			plan, _ := invplanPlan(inv, t, rows, c.ownerToday())
			for _, p := range plan {
				if i64(p["n"]) > 1 && i64(p["paidCents"]) > 0 {
					return conflict("Money has come in past the first payment, so this plan can no longer be changed.")
				}
			}
		}
		xs, _ := b["instalments"].([]any)
		if len(xs) < 2 || len(xs) > 12 {
			return bad("A payment plan has 2 to 12 payments.")
		}
		today := c.ownerToday()
		prev := ""
		sum := int64(0)
		type item struct {
			due string
			amt int64
		}
		items := []item{}
		for i, x := range xs {
			m, _ := x.(map[string]any)
			due, amt := str(m["dueOn"]), i64(m["amountCents"])
			if !invplanRealDate(due) {
				return bad(fmt.Sprintf("Payment %d: pick a real date.", i+1))
			}
			if due < today {
				return bad(fmt.Sprintf("Payment %d: the date is in the past.", i+1))
			}
			if prev != "" && due <= prev {
				return bad(fmt.Sprintf("Payment %d must be due after payment %d.", i+1, i))
			}
			if amt <= 0 {
				return bad(fmt.Sprintf("Payment %d: the amount must be more than zero.", i+1))
			}
			prev = due
			sum += amt
			items = append(items, item{due, amt})
		}
		owed := i64(t["dueCents"])
		if owed <= 0 {
			return conflict("Nothing is owed on this invoice.")
		}
		if sum != owed {
			return bad(fmt.Sprintf("The payments add up to %s, but %s is owed. They must add up to exactly what is owed.", clubFmt(sum), clubFmt(owed)))
		}
		if _, err := c.Run(`DELETE FROM invoice_plan_items WHERE invoice_id = ?`, inv["id"]); err != nil {
			return err
		}
		for i, it := range items {
			if _, err := c.Run(`INSERT INTO invoice_plan_items (invoice_id, n, due_on, amount_cents) VALUES (?,?,?,?)`, inv["id"], i+1, it.due, it.amt); err != nil {
				return err
			}
		}
		if _, err := c.Run(`UPDATE invoices SET plan_base_cents = ? WHERE id = ?`, i64(t["paidCents"])+i64(t["creditedCents"]), inv["id"]); err != nil {
			return err
		}
		word := "payment plan set"
		if len(rows) > 0 {
			word = "payment plan changed"
		}
		if err := c.Audit("invoice.plan", fmt.Sprintf("%s: %s, %d payments of %s in all, last on %s", str(inv["title"]), word, len(items), clubFmt(sum), warrantyDay(prev))); err != nil {
			return err
		}
		c.Notify("invoices")
		fresh, err := c.Get(`SELECT * FROM invoices WHERE id = ?`, inv["id"])
		if err != nil {
			return err
		}
		t2, err := c.clubInvoiceTotals(fresh)
		if err != nil {
			return err
		}
		p, err := c.invplanPublic(fresh, t2)
		if err != nil {
			return err
		}
		p["ok"] = true
		return c.JSON(p)
	})
	rt.staff("DELETE /invoices/{id}/plan", "manager", func(c *C) error {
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
		n, err := c.N(`SELECT COUNT(*) FROM invoice_plan_items WHERE invoice_id = ?`, inv["id"])
		if err != nil {
			return err
		}
		if n == 0 {
			return notFound("This invoice has no payment plan.")
		}
		if _, err := c.Run(`DELETE FROM invoice_plan_items WHERE invoice_id = ?`, inv["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE invoices SET plan_base_cents = 0 WHERE id = ?`, inv["id"]); err != nil {
			return err
		}
		if err := c.Audit("invoice.plan", str(inv["title"])+": payment plan removed"); err != nil {
			return err
		}
		c.Notify("invoices")
		return c.OK()
	})
	rt.staff("POST /invoices/{id}/plan/rebuild", "manager", func(c *C) error {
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
		rows, err := c.invplanRows(inv["id"])
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return notFound("This invoice has no payment plan.")
		}
		switch str(inv["status"]) {
		case "cancelled":
			return conflict("This invoice is cancelled.")
		case "paid":
			return conflict("This invoice is paid in full.")
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		today := c.ownerToday()
		plan, _ := invplanPlan(inv, t, rows, today)
		if invplanOutOfStep(inv, t, plan) == nil {
			return conflict("The payment plan already adds up to what is owed.")
		}
		owed := i64(t["dueCents"])
		unpaid := []int{}
		for i, p := range plan {
			if p["status"] != "paid" {
				unpaid = append(unpaid, i)
			}
		}
		left := int64(0)
		if len(unpaid) == 0 {
			money := i64(t["paidCents"]) + i64(t["creditedCents"]) - i64(inv["plan_base_cents"])
			if money < 0 {
				money = 0
			}
			for _, p := range plan {
				money -= i64(p["paidCents"])
			}
			if money < 0 {
				money = 0
			}
			last := rows[len(rows)-1]
			due := invcreditAddDays(str(last["due_on"]), 14)
			if due < today {
				due = invcreditAddDays(today, 14)
			}
			if _, err := c.Run(`INSERT INTO invoice_plan_items (invoice_id, n, due_on, amount_cents) VALUES (?,?,?,?)`, inv["id"], i64(last["n"])+1, due, money+owed); err != nil {
				return err
			}
			left = 1
		} else {
			k := int64(len(unpaid))
			if owed < k {
				k = owed
			}
			each := owed / k
			for j, i := range unpaid {
				if int64(j) >= k {
					if _, err := c.Run(`DELETE FROM invoice_plan_items WHERE id = ?`, rows[i]["id"]); err != nil {
						return err
					}
					continue
				}
				share := each
				if int64(j) == k-1 {
					share = owed - each*(k-1)
				}
				if _, err := c.Run(`UPDATE invoice_plan_items SET amount_cents = ? WHERE id = ?`, i64(plan[i]["paidCents"])+share, rows[i]["id"]); err != nil {
					return err
				}
			}
			left = k
		}
		word := "payments"
		if left == 1 {
			word = "payment"
		}
		if err := c.Audit("invoice.plan", fmt.Sprintf("%s: payment plan rebuilt, %s over %d %s", str(inv["title"]), clubFmt(owed), left, word)); err != nil {
			return err
		}
		c.Notify("invoices")
		fresh, err := c.Get(`SELECT * FROM invoices WHERE id = ?`, inv["id"])
		if err != nil {
			return err
		}
		t2, err := c.clubInvoiceTotals(fresh)
		if err != nil {
			return err
		}
		p, err := c.invplanPublic(fresh, t2)
		if err != nil {
			return err
		}
		p["ok"] = true
		return c.JSON(p)
	})
	rt.staff("POST /invoices/deposit-remind-check", "manager", func(c *C) error {
		sent, err := c.invplanDepositSweep()
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("invoices")
		}
		days := int64(f64(c.S()["invoice_deposit_reminder_days"]))
		return c.JSON(M{"on": days > 0, "days": days, "count": len(sent), "sent": sent, "emailEnabled": emailEnabled()})
	})
	a.every("invoice deposit reminders", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		sent, err := c.invplanDepositSweep()
		if err == nil && len(sent) > 0 {
			c.Notify("invoices")
		}
		return err
	})
}
