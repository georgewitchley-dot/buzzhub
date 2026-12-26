package server

// Port of invlatefee.js (round 63, lane A): late fees on unpaid invoices (club.go).
//   - Settings invoice_late_fee_days (0 = off, 1-90), invoice_late_fee_type (flat | percent), invoice_late_fee_value
//     (cents for flat, 0-100000; basis points for percent, at most 2500 = 25%), invoice_late_fee_max_count (1-3).
//   - Job "invoice late fees" (hourly, from 9:00): a fee once the invoice is that many days past due and each next one
//     that many days after the previous, up to the most allowed; with a payment plan one fee per late payment, added
//     to that payment (so the plan still adds up). Only sent/accepted/deposit_paid invoices with money owed and the
//     per-invoice switch invoices.late_fees on (PUT /invoices/{id}/late-fees). Table invoice_late_fees (migration
//     0089); clubInvoiceTotals adds them (lateFees, lateFeeCents). One email per fee (kind "invoice-late-fee") when the
//     reminder emails are on. Audited invoice.late_fee. POST /invoices/late-fee-check runs it now.
//   - DELETE /invoices/{id}/late-fees/{feeId} waives a fee (kept as waived; assertOpen on its day), audited
//     invoice.late_fee_waive.

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerInvLateFee) }

var invlatefeeIDRx = regexp.MustCompile(`^\d{1,15}$`)

// invlatefeeLines is lateFeeLines() (club.js): the fees not waived, oldest first.
func (c *C) invlatefeeLines(id any) ([]M, error) {
	rows, err := c.All(`SELECT id, cents, added_on, instalment_n FROM invoice_late_fees WHERE invoice_id = ? AND waived_at IS NULL ORDER BY id`, id)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, f := range rows {
		on := str(f["added_on"])
		on2 := on
		if t, err := time.Parse("2006-01-02", on); err == nil {
			on2 = fmt.Sprintf("%s %d", warrantyMon[t.Month()-1], t.Day())
		}
		pay := ""
		var n any
		if f["instalment_n"] != nil && i64(f["instalment_n"]) != 0 {
			n = i64(f["instalment_n"])
			pay = fmt.Sprintf(" on payment %d", i64(f["instalment_n"]))
		}
		out = append(out, M{"id": f["id"], "cents": i64(f["cents"]), "addedOn": on, "instalment": n, "text": fmt.Sprintf("Late fee%s (added %s)", pay, on2)})
	}
	return out, nil
}

// invlatefeeFor is lateFeeFor(): the fee on an unpaid amount (0 = none).
func invlatefeeFor(s map[string]string, unpaid int64) int64 {
	v := roundJS(f64(s["invoice_late_fee_value"]))
	if v < 0 {
		v = 0
	}
	if s["invoice_late_fee_type"] == "percent" {
		if v > 2500 {
			v = 2500
		}
		return roundJS(float64(unpaid) * float64(v) / 10000)
	}
	if v > 100000 {
		v = 100000
	}
	return v
}

func (c *C) invlatefeeEmail(s map[string]string, inv store.Row, plan bool, n, of int64, dueOn string, unpaid, cents, owedNow int64) bool {
	remind := int64(1)
	if inv["remind"] != nil {
		remind = i64(inv["remind"])
	}
	if s["invoice_reminders"] != "1" || remind != 1 || str(inv["email"]) == "" {
		return false
	}
	what := fmt.Sprintf("%s was due on %s and %s had not been paid, so a late fee of %s was added today.", str(inv["title"]), warrantyDay(dueOn), clubFmt(unpaid), clubFmt(cents))
	all := ""
	if plan {
		what = fmt.Sprintf("Payment %d of %d on %s was due on %s and %s of it had not been paid, so a late fee of %s was added to that payment today.", n, of, str(inv["title"]), warrantyDay(dueOn), clubFmt(unpaid), clubFmt(cents))
		all = " in all"
	}
	message := fmt.Sprintf("Hi %s,\n\n%s %s is now owed%s.\n\nYou can see the invoice and pay at the link below. If you have already paid, thank you, and please ignore this email. If something about the invoice is not right, just reply and let us know.",
		str(inv["customer_name"]), what, clubFmt(owedNow), all)
	link := strings.TrimSuffix(c.a.cfg.PublicURL, "/") + "/i/" + str(inv["token"]) + c.clubLocQ("?")
	ok, err := emailGuest(str(inv["email"]), emailMsg{Kind: "invoice-late-fee", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "A late fee was added to " + str(inv["title"]),
		Message: message, Link: link, Accent: s["accent"], Button: "View and pay"})
	return err == nil && ok
}

// invlatefeeSweep is lateFeeSweep(): adds the late fees that are due.
func (c *C) invlatefeeSweep() ([]M, error) {
	out := []M{}
	s := c.S()
	days := int64(f64(s["invoice_late_fee_days"]))
	if days <= 0 {
		return out, nil
	}
	most := int(f64(s["invoice_late_fee_max_count"]))
	if most < 1 {
		most = 1
	}
	if most > 3 {
		most = 3
	}
	today := c.ownerToday()
	invs, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND late_fees = 1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	for _, inv := range invs {
		fees, err := c.All(`SELECT * FROM invoice_late_fees WHERE invoice_id = ? ORDER BY id`, inv["id"])
		if err != nil {
			return nil, err
		}
		if len(fees) >= most {
			continue
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		if i64(t["dueCents"]) <= 0 {
			continue
		}
		rows, err := c.invplanRows(inv["id"])
		if err != nil {
			return nil, err
		}
		add := func(cents, unpaid int64, dueOn string, r store.Row) error {
			var itemID, n any
			if r != nil {
				itemID, n = r["id"], i64(r["n"])
			}
			res, err := c.Run(`INSERT INTO invoice_late_fees (invoice_id, plan_item_id, instalment_n, cents, added_on) VALUES (?,?,?,?,?)`, inv["id"], itemID, n, cents, today)
			if err != nil {
				return err
			}
			if r != nil {
				if _, err := c.Run(`UPDATE invoice_plan_items SET amount_cents = amount_cents + ? WHERE id = ?`, cents, r["id"]); err != nil {
					return err
				}
			}
			t2, err := c.clubInvoiceTotals(inv)
			if err != nil {
				return err
			}
			owedNow := i64(t2["dueCents"])
			emailed := c.invlatefeeEmail(s, inv, r != nil, i64(n), int64(len(rows)), dueOn, unpaid, cents, owedNow)
			if emailed {
				if _, err := c.Run(`UPDATE invoice_late_fees SET emailed = 1 WHERE id = ?`, res.LastID); err != nil {
					return err
				}
			}
			to, pay := "", ""
			if r != nil {
				to = fmt.Sprintf(" to payment %d", i64(n))
				pay = fmt.Sprintf(" (payment %d)", i64(n))
			}
			if err := c.AuditAs(nil, "invoice.late_fee", fmt.Sprintf("%s: late fee of %s added%s (%s now owed)", str(inv["title"]), clubFmt(cents), to, clubFmt(owedNow)), ""); err != nil {
				return err
			}
			out = append(out, M{"id": inv["id"], "title": inv["title"], "feeCents": cents, "instalment": n, "owedCents": owedNow, "emailed": emailed,
				"text": fmt.Sprintf("Late fee of %s added to %s%s for %s", clubFmt(cents), str(inv["title"]), pay, str(inv["customer_name"]))})
			return nil
		}
		if len(rows) > 0 {
			plan, _ := invplanPlan(inv, t, rows, today)
			count := len(fees)
			for i, r := range rows {
				if count >= most {
					break
				}
				p := plan[i]
				if p["status"] != "late" || invcreditDaysBetween(str(r["due_on"]), today) < days {
					continue
				}
				had := false
				for _, f := range fees {
					if f["plan_item_id"] != nil && i64(f["plan_item_id"]) == i64(r["id"]) {
						had = true
					}
				}
				if had {
					continue
				}
				unpaid := i64(p["amountCents"]) - i64(p["paidCents"])
				cents := invlatefeeFor(s, unpaid)
				if cents <= 0 {
					continue
				}
				if err := add(cents, unpaid, str(r["due_on"]), r); err != nil {
					return nil, err
				}
				count++
			}
			continue
		}
		due := str(inv["due_date"])
		if !invcreditDateRx.MatchString(due) {
			continue
		}
		from := due
		if len(fees) > 0 {
			from = str(fees[len(fees)-1]["added_on"])
		}
		if invcreditDaysBetween(from, today) < days {
			continue
		}
		owed := i64(t["dueCents"])
		cents := invlatefeeFor(s, owed)
		if cents <= 0 {
			continue
		}
		if err := add(cents, owed, due, nil); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (a *App) registerInvLateFee(rt *router) {
	rt.staff("POST /invoices/late-fee-check", "manager", func(c *C) error {
		added, err := c.invlatefeeSweep()
		if err != nil {
			return err
		}
		if len(added) > 0 {
			c.Notify("invoices")
		}
		days := int64(f64(c.S()["invoice_late_fee_days"]))
		return c.JSON(M{"on": days > 0, "days": days, "count": len(added), "added": added, "emailEnabled": emailEnabled()})
	})
	onSchema := valid.Ordered("on", valid.Bool())
	rt.staff("PUT /invoices/{id}/late-fees", "manager", func(c *C) error {
		b, err := c.Body(onSchema)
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
		if _, err := c.Run(`UPDATE invoices SET late_fees = ? WHERE id = ?`, v, inv["id"]); err != nil {
			return err
		}
		if err := c.Audit("invoice.late_fees", fmt.Sprintf("%s: late fees %s", str(inv["title"]), word)); err != nil {
			return err
		}
		c.Notify("invoices")
		return c.JSON(M{"ok": true, "lateFees": on})
	})
	rt.staff("DELETE /invoices/{id}/late-fees/{feeId}", "manager", func(c *C) error {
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
		fid := int64(0)
		if p := c.Param("feeId"); invlatefeeIDRx.MatchString(p) {
			fid, _ = strconv.ParseInt(p, 10, 64)
		}
		fee, err := c.One(`SELECT * FROM invoice_late_fees WHERE id = ? AND invoice_id = ? AND waived_at IS NULL`, fid, inv["id"])
		if err != nil {
			return err
		}
		if fee == nil {
			return notFound("This late fee is not on this invoice.")
		}
		switch str(inv["status"]) {
		case "cancelled":
			return conflict("This invoice is cancelled.")
		case "paid":
			return conflict("This invoice is paid in full.")
		}
		if err := c.assertOpen(str(fee["added_on"])); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE invoice_late_fees SET waived_at = datetime('now'), waived_by = ? WHERE id = ?`, c.U.ID, fee["id"]); err != nil {
			return err
		}
		cents := i64(fee["cents"])
		if fee["plan_item_id"] != nil {
			if _, err := c.Run(`UPDATE invoice_plan_items SET amount_cents = amount_cents - ? WHERE id = ? AND amount_cents > ?`, cents, fee["plan_item_id"], cents); err != nil {
				return err
			}
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return err
		}
		status := str(inv["status"])
		if i64(t["dueCents"]) <= 0 {
			status = "paid"
			if _, err := c.Run(`UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?`, inv["id"]); err != nil {
				return err
			}
		}
		if err := c.Audit("invoice.late_fee_waive", fmt.Sprintf("%s: late fee of %s from %s waived", str(inv["title"]), clubFmt(cents), warrantyDay(str(fee["added_on"])))); err != nil {
			return err
		}
		c.Notify("invoices")
		return c.JSON(M{"ok": true, "status": status, "lateFeeCents": t["lateFeeCents"], "dueCents": t["dueCents"]})
	})
	a.every("invoice late fees", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		added, err := c.invlatefeeSweep()
		if err == nil && len(added) > 0 {
			c.Notify("invoices")
		}
		return err
	})
}
