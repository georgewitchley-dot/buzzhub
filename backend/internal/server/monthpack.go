package server

// Port of monthpack.js (round 64): the accountant month pack. One click emails the accountant(s) a CLOSED month's
// reports as six CSV attachments (kind "accountant-month-pack", the one kind allowed 6 files: mailmime.go
// attachMaxFilesByKind; the 2 MB cap stays): sales tax (salestaxCSV), supplier bills dated in the month, bank deposits
// by month (depmonthView), the close checklist (closecheckItems), invoice payments and paid-outs of the month.
// GET /books/month-pack?month= (owner; accountants read it), POST /books/month-pack/send {month, to?} (owner; 409
// "Close <Month> first."), table month_packs (migrations/0096). Setting month_pack_auto: POST /books/close
// (monthclose.go) sends it after a successful close and answers pack: {sent, text}; a failure never fails the close.

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

func init() { modules = append(modules, (*App).registerMonthPack) }

const monthpackKind = "accountant-month-pack"

var (
	monthpackEmailRE = regexp.MustCompile(`^\S+@\S+\.\S+$`)
	monthpackCommaRE = regexp.MustCompile(`[,;]`)
	monthpackKinds   = map[string]string{"open-order": "Open order", "clocked-in": "Still clocked in", "cash-out": "Cash not checked out", "supplier-bill": "Open supplier bill",
		"recurring-bill": "Recurring bill not marked paid", "no-deposit": "Sales with no bank deposit", "invoice": "Unpaid invoice", "not-reconciled": "Deposits not reconciled"}
)

func monthpackQ(v any) string { return `"` + strings.ReplaceAll(str(v), `"`, `""`) + `"` }
func monthpackCSV(rows [][]string) string {
	out := make([]string, len(rows))
	for i, r := range rows {
		out[i] = strings.Join(r, ",")
	}
	return strings.Join(out, "\n")
}

// monthpackUSD: $1,234.56 (as Node's usd).
func monthpackUSD(c int64) string {
	neg := c < 0
	if neg {
		c = -c
	}
	s := dollars(c)
	i, d := s[:len(s)-3], s[len(s)-3:]
	for n := len(i) - 3; n > 0; n -= 3 {
		i = i[:n] + "," + i[n:]
	}
	if neg {
		return "-$" + i + d
	}
	return "$" + i + d
}

func (c *C) monthpackAuto() bool { return c.S()["month_pack_auto"] == "1" }

type monthpackFile struct {
	key, label, filename, content string
	rows                          int
}

// monthpackFiles builds the six files and the totals for month YYYY-MM.
func (c *C) monthpackFiles(month string) ([]monthpackFile, M, error) {
	from, to := month+"-01", depmonthEnd(month)
	win := []any{addDays(from, -1), addDays(to, 2), from, to}
	yn := func(b bool) string {
		if b {
			return "Yes"
		}
		return "No"
	}

	tax, err := c.salestaxReport(month, month)
	if err != nil {
		return nil, nil, err
	}
	bills, err := c.All(`SELECT b.id, s.name supplier, b.number, b.bill_date, b.due_date, b.category, b.amount_cents, b.status,
    (SELECT COALESCE(SUM(p.amount_cents),0) FROM bill_payments p WHERE p.bill_id = b.id) paid
    FROM supplier_bills b LEFT JOIN suppliers s ON s.id = b.supplier_id WHERE b.status <> 'void' AND b.bill_date >= ? AND b.bill_date <= ? ORDER BY b.bill_date COLLATE "C", b.id`, from, to)
	if err != nil {
		return nil, nil, err
	}
	var bAmt, bPaid, bOwed int64
	billRows := [][]string{{"Supplier", "Bill number", "Bill date", "Due date", "Category", "Amount", "Paid", "Owed", "Status"}}
	for _, b := range bills {
		amt, paid := i64(b["amount_cents"]), i64(b["paid"])
		owed := amt - paid
		if owed < 0 {
			owed = 0
		}
		bAmt, bPaid, bOwed = bAmt+amt, bPaid+paid, bOwed+owed
		sup := str(b["supplier"])
		if sup == "" {
			sup = "?"
		}
		billRows = append(billRows, []string{monthpackQ(sup), monthpackQ(b["number"]), str(b["bill_date"]), str(b["due_date"]), str(b["category"]), dollars(amt), dollars(paid), dollars(owed), str(b["status"])})
	}
	billRows = append(billRows, []string{"Total", "", "", "", "", dollars(bAmt), dollars(bPaid), dollars(bOwed), ""})

	dep, err := c.depmonthView(month)
	if err != nil {
		return nil, nil, err
	}
	depRows := [][]string{{"Source", "Expected", "Deposited", "Estimated fees", "Difference", "Unexplained", "Matched", "Days without a deposit"}}
	for _, s := range dep["sources"].([]M) {
		depRows = append(depRows, []string{str(s["label"]), dollars(i64(s["expectedCents"])), dollars(i64(s["depositedCents"])), dollars(i64(s["estFeesCents"])), dollars(i64(s["diffCents"])),
			dollars(i64(s["unexplainedCents"])), yn(s["matched"] == true), itoa(i64(s["uncoveredDays"]))})
	}
	tot := dep["totals"].(M)
	depRows = append(depRows, []string{"Total", dollars(i64(tot["expectedCents"])), dollars(i64(tot["depositedCents"])), dollars(i64(tot["estFeesCents"])), dollars(i64(tot["diffCents"])), dollars(i64(tot["unexplainedCents"])), "", ""},
		[]string{}, []string{"Status", monthpackQ(dep["statusText"])}, []string{},
		[]string{"Deposit date", "Source", "Amount", "Covers from", "Covers to", "Counted in this month", "Reference"})
	deps := dep["deposits"].([]M)
	for _, x := range deps {
		depRows = append(depRows, []string{str(x["depositDate"]), str(x["source"]), dollars(i64(x["amountCents"])), str(x["coverFrom"]), str(x["coverTo"]), dollars(i64(x["monthCents"])), monthpackQ(x["reference"])})
	}

	items, err := c.closecheckItems(month)
	if err != nil {
		return nil, nil, err
	}
	chkText := monthpackCheckText(month, items)
	chkRows := [][]string{{"Type", "What", "Had to be finished before closing"}}
	for _, x := range items {
		k := monthpackKinds[str(x["kind"])]
		if k == "" {
			k = str(x["kind"])
		}
		chkRows = append(chkRows, []string{monthpackQ(k), monthpackQ(x["text"]), yn(x["blocking"] == true)})
	}
	if len(items) == 0 {
		chkRows = append(chkRows, []string{"All clear", monthpackQ(chkText), "No"})
	}

	pays, err := c.All(`SELECT p.id, localdate(p.at) AS day, p.invoice_id, i.customer_name, i.title, p.method, p.amount_cents, p.note FROM invoice_payments p
    LEFT JOIN invoices i ON i.id = p.invoice_id WHERE p.at COLLATE "C" >= ? AND p.at COLLATE "C" < ? AND localdate(p.at) BETWEEN ? AND ? ORDER BY p.at COLLATE "C", p.id`, win...)
	if err != nil {
		return nil, nil, err
	}
	var payTotal int64
	payRows := [][]string{{"Date", "Invoice", "Customer", "Title", "Method", "Amount", "Note"}}
	for _, p := range pays {
		payTotal += i64(p["amount_cents"])
		payRows = append(payRows, []string{str(p["day"]), itoa(i64(p["invoice_id"])), monthpackQ(p["customer_name"]), monthpackQ(p["title"]), str(p["method"]), dollars(i64(p["amount_cents"])), monthpackQ(p["note"])})
	}
	payRows = append(payRows, []string{"Total", "", "", "", "", dollars(payTotal), ""})

	outs, err := c.All(`SELECT m.id, localdate(m.at) AS day, m.amount_cents, m.reason, u.name by_name, i.category, i.vendor,
    (SELECT 1 FROM assets a WHERE a.key = 'paidout:' || m.id) has_receipt FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN paidout_info i ON i.move_id = m.id
    WHERE m.kind = 'out' AND m.at COLLATE "C" >= ? AND m.at COLLATE "C" < ? AND localdate(m.at) BETWEEN ? AND ? ORDER BY m.at COLLATE "C", m.id`, win...)
	if err != nil {
		return nil, nil, err
	}
	var outTotal int64
	outRows := [][]string{{"Date", "Amount", "Category", "Paid to", "Reason", "Taken out by", "Receipt"}}
	for _, m := range outs {
		outTotal += i64(m["amount_cents"])
		outRows = append(outRows, []string{str(m["day"]), dollars(i64(m["amount_cents"])), str(m["category"]), monthpackQ(m["vendor"]), monthpackQ(m["reason"]), monthpackQ(m["by_name"]), yn(m["has_receipt"] != nil)})
	}
	outRows = append(outRows, []string{"Total", dollars(outTotal), "", "", "", "", ""})

	taxTot := tax["totals"].(M)
	files := []monthpackFile{
		{"sales-tax", "Sales tax", "sales-tax-" + month + ".csv", salestaxCSV(tax), len(tax["months"].([]M))},
		{"supplier-bills", "Supplier bills", "supplier-bills-" + month + ".csv", monthpackCSV(billRows), len(bills)},
		{"bank-deposits", "Bank deposits", "bank-deposits-" + month + ".csv", monthpackCSV(depRows), len(deps)},
		{"close-checklist", "Close checklist", "close-checklist-" + month + ".csv", monthpackCSV(chkRows), len(items)},
		{"invoice-payments", "Invoice payments", "invoice-payments-" + month + ".csv", monthpackCSV(payRows), len(pays)},
		{"paid-outs", "Paid-outs", "paid-outs-" + month + ".csv", monthpackCSV(outRows), len(outs)},
	}
	totals := M{"taxCents": i64(taxTot["taxCents"]), "taxableCents": i64(taxTot["totalTaxableCents"]), "bills": len(bills), "billsCents": bAmt,
		"depositedCents": i64(tot["depositedCents"]), "expectedCents": i64(tot["expectedCents"]), "depositStatus": str(dep["statusText"]),
		"checklistItems": len(items), "checklistText": chkText, "invoicePayments": len(pays), "invoicePaymentsCents": payTotal,
		"paidOuts": len(outs), "paidOutsCents": outTotal}
	return files, totals, nil
}

// monthpackCheckText: the close checklist's one-line text (as GET /books/close-check).
func monthpackCheckText(month string, items []M) string {
	blocking := 0
	for _, x := range items {
		if x["blocking"] == true {
			blocking++
		}
	}
	label := monthLabel(month)
	if blocking > 0 {
		return label + " has " + depmonthPlural(blocking, "thing", "things") + " still open to finish before you close it."
	}
	if len(items) > 0 {
		return "Nothing stops you closing " + label + ". " + depmonthPlural(len(items), "thing", "things") + " to look at."
	}
	return "Nothing is still open in " + label + "."
}

// monthpackRecipients: active accountants with a sign-in email, else the monthly summary's accountant email.
func (c *C) monthpackRecipients() ([]M, error) {
	rows, err := c.All(`SELECT name, login_email FROM users WHERE role = 'accountant' AND active = 1 AND login_email IS NOT NULL AND login_email <> '' ORDER BY name COLLATE "C", id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"name": r["name"], "email": r["login_email"], "from": "accountant"})
	}
	if len(out) > 0 {
		return out, nil
	}
	if e := strings.TrimSpace(c.S()["accountant_email"]); e != "" {
		out = append(out, M{"name": "Your accountant", "email": e, "from": "setting"})
	}
	return out, nil
}

func monthpackEmails(rs []M) []string {
	out := []string{}
	for _, r := range rs {
		out = append(out, str(r["email"]))
	}
	return out
}

func (c *C) monthpackRow(month string) (map[string]any, error) {
	r, err := c.One(`SELECT * FROM month_packs WHERE month = ?`, month)
	return r, err
}

func monthpackSentView(r map[string]any) any {
	if r == nil || r["sent_at"] == nil {
		return nil
	}
	to := []string{}
	if s := str(r["sent_to"]); s != "" {
		to = strings.Split(s, ",")
	}
	return M{"at": r["sent_at"], "to": to, "by": r["by_name"], "auto": i64(r["auto"]) == 1, "times": i64(r["times"])}
}

func (c *C) monthpackView(month string) (M, error) {
	files, totals, err := c.monthpackFiles(month)
	if err != nil {
		return nil, err
	}
	closed, err := c.monthcloseIsClosed(month)
	if err != nil {
		return nil, err
	}
	to, err := c.monthpackRecipients()
	if err != nil {
		return nil, err
	}
	r, err := c.monthpackRow(month)
	if err != nil {
		return nil, err
	}
	sent := monthpackSentView(r)
	label := monthLabel(month)
	var text string
	switch {
	case !closed:
		text = "Close " + label + " first. The pack goes out once the month is closed."
	case len(to) == 0:
		text = "Add an email address for your accountant first."
	case sent != nil:
		text = "Sent to " + strings.Join(sent.(M)["to"].([]string), ", ") + "."
	default:
		text = "Ready to send to " + strings.Join(monthpackEmails(to), ", ") + "."
	}
	fl := []M{}
	for _, f := range files {
		fl = append(fl, M{"key": f.key, "label": f.label, "filename": f.filename, "rows": f.rows, "sizeBytes": len(f.content)})
	}
	var lastErr any
	if r != nil {
		lastErr = r["last_error"]
	}
	return M{"month": month, "label": label, "closed": closed, "files": fl, "totals": totals, "recipients": to, "emailEnabled": emailEnabled(), "auto": c.monthpackAuto(),
		"sent": sent, "lastError": lastErr, "canSend": closed && len(to) > 0 && emailEnabled(), "text": text}, nil
}

func monthpackText(label, business string, files []monthpackFile, t M) string {
	pl := func(k, one, many string) string { return depmonthPlural(int(i64(t[k])), one, many) }
	x := []string{"Hello,", "",
		"Here are the books for " + label + " from " + business + ". The month is closed in BuzzHub.", "",
		"Sales tax collected: " + monthpackUSD(i64(t["taxCents"])) + " on " + monthpackUSD(i64(t["taxableCents"])) + " of taxable sales",
		"Supplier bills dated in the month: " + pl("bills", "bill", "bills") + ", " + monthpackUSD(i64(t["billsCents"])),
		"Bank deposits counted in the month: " + monthpackUSD(i64(t["depositedCents"])) + " (sales expected " + monthpackUSD(i64(t["expectedCents"])) + "). " + str(t["depositStatus"]),
		"Invoice payments received: " + pl("invoicePayments", "payment", "payments") + ", " + monthpackUSD(i64(t["invoicePaymentsCents"])),
		"Paid-outs from the cash drawer: " + pl("paidOuts", "paid-out", "paid-outs") + ", " + monthpackUSD(i64(t["paidOutsCents"])),
		"Close checklist: " + str(t["checklistText"]), "",
		fmt.Sprintf("Attached as %d spreadsheets (CSV):", len(files))}
	for _, f := range files {
		x = append(x, "  "+f.label+": "+f.filename)
	}
	return strings.Join(x, "\n")
}

type monthpackFail struct{ to, err string }

// monthpackSend emails the pack of a closed month to each address and records it.
func (c *C) monthpackSend(month string, to []string, auto bool) ([]string, []monthpackFail, error) {
	s := c.S()
	label := monthLabel(month)
	files, totals, err := c.monthpackFiles(month)
	if err != nil {
		return nil, nil, err
	}
	att := []emailAttachment{}
	for _, f := range files {
		att = append(att, emailAttachment{Filename: f.filename, ContentType: "text/csv", Content: []byte(f.content)})
	}
	msg := monthpackText(label, s["business_name"], files, totals)
	sent, failed := []string{}, []monthpackFail{}
	for _, addr := range to {
		ok, sendErr := emailGuest(addr, emailMsg{Kind: monthpackKind, Slug: c.Slug(), BusinessName: s["business_name"], Subject: "Books for " + label, Message: msg,
			Link: acctpackPublic(), Accent: s["accent"], Button: "Open BuzzHub", Mono: true, Attachments: att})
		switch {
		case sendErr != nil:
			failed = append(failed, monthpackFail{addr, sendErr.Error()})
		case !ok:
			failed = append(failed, monthpackFail{addr, "Email is not set up."})
		default:
			sent = append(sent, addr)
		}
	}
	var lastErr any
	if len(failed) > 0 {
		lastErr = failed[0].to + ": " + failed[0].err
	}
	if len(sent) > 0 {
		var byID, byName any
		if c.U != nil {
			byID, byName = c.U.ID, c.U.Name
		}
		autoN := int64(0)
		if auto {
			autoN = 1
		}
		if _, err := c.Run(`INSERT INTO month_packs (month, sent_at, sent_to, by_id, by_name, auto, times, last_error) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT (month) DO UPDATE SET sent_at = excluded.sent_at, sent_to = excluded.sent_to, by_id = excluded.by_id, by_name = excluded.by_name, auto = excluded.auto,
      times = month_packs.times + 1, last_error = excluded.last_error`, month, time.Now().UTC().Format("2006-01-02 15:04:05"), strings.Join(sent, ","), byID, byName, autoN, lastErr); err != nil {
			return nil, nil, err
		}
	} else if _, err := c.Run(`INSERT INTO month_packs (month, last_error) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET last_error = excluded.last_error`, month, lastErr); err != nil {
		return nil, nil, err
	}
	how := ""
	if auto {
		how = " (sent when the month was closed)"
	}
	if len(sent) > 0 {
		if err := c.Audit("books.month_pack", label+" month pack emailed to "+strings.Join(sent, ", ")+how); err != nil {
			return nil, nil, err
		}
	}
	for _, f := range failed {
		if err := c.Audit("books.month_pack", label+" month pack to "+f.to+" could not be sent ("+f.err+")"+how); err != nil {
			return nil, nil, err
		}
	}
	return sent, failed, nil
}

func monthpackSentText(start string, sent []string, failed []monthpackFail) string {
	t := start + " to " + strings.Join(sent, ", ") + "."
	if len(failed) > 0 {
		x := []string{}
		for _, f := range failed {
			x = append(x, f.to+" ("+f.err+")")
		}
		t += " Not sent to " + strings.Join(x, ", ") + "."
	}
	return t
}

// monthpackOnClose: after a successful POST /books/close, with month_pack_auto on (nil when off). Never fails the
// close: a database error is returned (the request fails as any other), a send failure is only the text.
func (c *C) monthpackOnClose(month string) (M, error) {
	if !c.monthpackAuto() {
		return nil, nil
	}
	rs, err := c.monthpackRecipients()
	if err != nil {
		return nil, err
	}
	if len(rs) == 0 {
		return M{"sent": false, "text": "Pack not sent: Add an email address for your accountant first."}, nil
	}
	if !emailEnabled() {
		return M{"sent": false, "text": "Pack not sent: Email is not set up."}, nil
	}
	sent, failed, err := c.monthpackSend(month, monthpackEmails(rs), true)
	if err != nil {
		return nil, err
	}
	if len(sent) == 0 {
		return M{"sent": false, "text": "Pack not sent: " + failed[0].err}, nil
	}
	return M{"sent": true, "text": monthpackSentText("Pack sent", sent, failed)}, nil
}

func (a *App) registerMonthPack(rt *router) {
	rt.staff("GET /books/month-pack", "owner", func(c *C) error {
		m := c.Q("month")
		if m == "" {
			m = depmonthLast(c)
		} else if !monthcloseRx.MatchString(m) {
			return bad("Pick a month")
		} else if m > opsToday(c)[:7] {
			return bad("That month has not started yet.")
		}
		v, err := c.monthpackView(m)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	// checked by hand (not zod) so both servers give the same plain messages
	rt.staff("POST /books/month-pack/send", "owner", func(c *C) error {
		b, _ := c.Raw().(map[string]any)
		m, ok := b["month"].(string)
		if !ok || !monthcloseRx.MatchString(m) {
			return bad("Pick a month")
		}
		var to []string
		if v, has := b["to"]; has && v != nil && v != "" {
			t := ""
			if s, ok := v.(string); ok {
				t = strings.TrimSpace(s)
			}
			if t == "" || len([]rune(t)) > 200 || !monthpackEmailRE.MatchString(t) || monthpackCommaRE.MatchString(t) {
				return bad("Enter one email address")
			}
			to = []string{t}
		}
		closed, err := c.monthcloseIsClosed(m)
		if err != nil {
			return err
		}
		if !closed {
			return conflict("Close " + monthLabel(m) + " first.")
		}
		if to == nil {
			rs, err := c.monthpackRecipients()
			if err != nil {
				return err
			}
			to = monthpackEmails(rs)
		}
		if len(to) == 0 {
			return conflict("Add an email address for your accountant first.")
		}
		if !emailEnabled() {
			return fail(503, "Email is not set up. Add SMTP settings in Railway.")
		}
		sent, failed, err := c.monthpackSend(m, to, false)
		if err != nil {
			return err
		}
		c.Notify("books")
		if len(sent) == 0 {
			return &committedError{HTTPError{Status: 502, Msg: fmt.Sprintf("The email could not be sent (%s). It is listed in Sent emails, where you can try again.", failed[0].err)}}
		}
		v, err := c.monthpackView(m)
		if err != nil {
			return err
		}
		fl := []M{}
		for _, f := range failed {
			fl = append(fl, M{"to": f.to, "error": f.err})
		}
		v["ok"], v["sentTo"], v["failed"], v["text"] = true, sent, fl, monthpackSentText("Sent", sent, failed)
		return c.JSON(v)
	})
}
