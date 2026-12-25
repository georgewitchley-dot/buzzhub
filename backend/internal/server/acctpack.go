package server

// Port of acctpack.js (round 59): the monthly accountant pack. Settings accountant_email (default '', owners change it)
// and accountant_pack ('0' / '1'). Job "accountant pack" (hourly from 7:00, acts on the 1st, up to the 7th when the
// server was off): ONE email to the accountant with the month that ended (sales after discounts, sales tax from the
// monthly report, refunds, tips, payroll from the payroll report, catering, invoice payments and credit notes), once per month
// (accountant_packs, migrations/0076; a failed send is tried again next hour, at most 3 times). The numbers are plain
// tables in the body with links to the CSV downloads (sign-in needed); round 60: the same three CSVs (summary, sales
// tax for the month, payroll by person) are attached too (mailmime.go), and the preview lists them (attachments).
// GET /accountant-pack?month= (owners; &format=csv), POST /accountant-pack {month?} (owners, audited
// accountant.pack_send), POST /accountant-pack/check {asOf?} (owners) runs the job now.

import (
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerAcctPack) }

const (
	acctpackLateDays = 7
	acctpackMaxTries = 3
)

var (
	acctpackMonthRE = regexp.MustCompile(`^(\d{4})-(0[1-9]|1[0-2])$`)
)

func acctpackPublic() string { return strings.TrimRight(os.Getenv("PUBLIC_URL"), "/") }

func (c *C) acctpackOn() bool      { return c.S()["accountant_pack"] == "1" }
func (c *C) acctpackEmail() string { return strings.TrimSpace(c.S()["accountant_email"]) }

func acctpackNum(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

func acctpackRates(rs []float64, sep string) string {
	out := []string{}
	for _, r := range rs {
		out = append(out, acctpackNum(r)+"%")
	}
	return strings.Join(out, sep)
}

func acctpackMoney(c int64) string { return dollars(c) }

// acctpackPack is the pack for month YYYY-MM.
func (c *C) acctpackPack(month string) (M, error) {
	s := c.S()
	today := opsToday(c)
	a := month + "-01"
	z := salestaxLastDay(month)
	o, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents),0) gross, COALESCE(SUM(discount_cents),0) disc, COALESCE(SUM(tip_cents),0) tips FROM orders
    WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? AND localdate(paid_at) BETWEEN ? AND ?`, addDays(a, -1), addDays(z, 2), a, z)
	if err != nil {
		return nil, err
	}
	st, err := c.salestaxReport(month, month)
	if err != nil {
		return nil, err
	}
	t := st["totals"].(M)
	p, err := c.backPayroll(a, z)
	if err != nil {
		return nil, err
	}
	people := p["people"].([]M)
	var wages int64
	for _, x := range people {
		wages += i64(x["regularPayCents"]) + i64(x["overtimePayCents"]) + i64(x["premiumPayCents"])
	}
	pt := p["totals"].(M)
	ev, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(price_cents),0) c FROM catering_holds WHERE status IN ('held','used','expired') AND price_cents IS NOT NULL AND event_date >= ? AND event_date <= ?`, a, z)
	if err != nil {
		return nil, err
	}
	cp, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM catering_hold_payments WHERE paid_on >= ? AND paid_on <= ?`, a, z)
	if err != nil {
		return nil, err
	}
	cr, err := c.N(`SELECT COALESCE(SUM(amount_cents),0) FROM catering_hold_refunds WHERE refunded_on >= ? AND refunded_on <= ?`, a, z)
	if err != nil {
		return nil, err
	}
	ip, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM invoice_payments WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ?`, addDays(a, -1), addDays(z, 2), a, z)
	if err != nil {
		return nil, err
	}
	ic, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM invoice_credits WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ?`, addDays(a, -1), addDays(z, 2), a, z)
	if err != nil {
		return nil, err
	}
	rates, _ := t["rates"].([]float64)
	if rates == nil {
		rates = []float64{}
	}
	label := salestaxLabel(month)
	pack := M{"month": month, "label": label, "from": a, "to": z, "ended": z < today, "business": s["business_name"],
		"sales":    M{"orders": i64(o["n"]), "grossCents": i64(o["gross"]), "discountCents": i64(o["disc"]), "netCents": i64(o["gross"]) - i64(o["disc"]), "tipsCents": i64(o["tips"])},
		"tax":      M{"taxableCents": t["totalTaxableCents"], "orderTaxCents": t["orderTaxCents"], "cateringTaxCents": t["cateringTaxCents"], "taxCents": t["taxCents"], "rates": rates},
		"refunds":  M{"count": t["refunds"], "cents": t["refundsCents"]},
		"payroll":  M{"people": len(people), "hours": pt["hours"], "overtimeHours": pt["overtime"], "wagesCents": wages, "tipsPaidCents": pt["tipsCents"], "totalCents": pt["grossCents"]},
		"catering": M{"events": i64(ev["n"]), "eventsCents": i64(ev["c"]), "payments": i64(cp["n"]), "paymentsCents": i64(cp["c"]), "refundsCents": cr, "incomeCents": i64(cp["c"]) - cr},
		"invoices": M{"payments": i64(ip["n"]), "cents": i64(ip["c"]), "credits": i64(ic["n"]), "creditsCents": i64(ic["c"])},
		"downloads": []M{
			{"label": "This summary", "path": "/api/staff/accountant-pack?month=" + month + "&format=csv"},
			{"label": "Sales tax by month", "path": "/api/staff/reports/sales-tax?from=" + month + "&to=" + month + "&format=csv"},
			{"label": "Payroll by person", "path": "/api/staff/payroll?from=" + a + "&to=" + z + "&format=csv"},
		},
		"subject": "Monthly summary for " + label,
		"note":    "The numbers are in the email as plain tables, and attached as three spreadsheets (CSV): this summary, sales tax for the month and payroll by person. The download links in the email need a sign-in to BuzzHub.",
	}
	files := acctpackFiles(pack, salestaxCSV(st), backPayrollCSV(p))
	list := []M{}
	for _, f := range files {
		list = append(list, M{"filename": f.Filename, "contentType": f.ContentType, "size": len(f.Content)})
	}
	pack["attachments"] = list
	pack["files"] = files
	pack["text"] = acctpackText(pack, acctpackPublic())
	return pack, nil
}

// acctpackFiles are the three CSV files attached to the email.
func acctpackFiles(p M, taxCSV, payCSV string) []emailAttachment {
	return []emailAttachment{
		{Filename: "accountant-summary-" + str(p["month"]) + ".csv", ContentType: "text/csv", Content: []byte(acctpackCSV(p))},
		{Filename: "sales-tax-" + str(p["month"]) + ".csv", ContentType: "text/csv", Content: []byte(taxCSV)},
		{Filename: "payroll-" + str(p["from"]) + "-to-" + str(p["to"]) + ".csv", ContentType: "text/csv", Content: []byte(payCSV)},
	}
}

func acctpackLine(name string, value any) string {
	v := ""
	switch x := value.(type) {
	case string:
		v = x
	case float64:
		v = acctpackNum(x)
	default:
		v = fmt.Sprint(x)
	}
	return fmt.Sprintf("  %-36s%14s", name, v)
}

func acctpackText(p M, base string) string {
	u := taxfilingUSD
	sa, tx, rf, pr, ca, iv := p["sales"].(M), p["tax"].(M), p["refunds"].(M), p["payroll"].(M), p["catering"].(M), p["invoices"].(M)
	rates := tx["rates"].([]float64)
	rateName := "Tax rates"
	if len(rates) == 1 {
		rateName = "Tax rate"
	}
	x := []string{"Hello,", "", fmt.Sprintf("Here is the monthly summary for %s from %s.", p["label"], p["business"]), ""}
	x = append(x, "SALES (paid orders, voids left out)", acctpackLine("Orders", sa["orders"]), acctpackLine("Sales before discounts", u(i64(sa["grossCents"]))),
		acctpackLine("Discounts", u(i64(sa["discountCents"]))), acctpackLine("Sales after discounts", u(i64(sa["netCents"]))), acctpackLine("Tips on orders", u(i64(sa["tipsCents"]))), "")
	x = append(x, "SALES TAX", acctpackLine("Taxable sales", u(i64(tx["taxableCents"]))), acctpackLine("Tax on orders", u(i64(tx["orderTaxCents"]))),
		acctpackLine("Tax on catering", u(i64(tx["cateringTaxCents"]))), acctpackLine("Total tax collected", u(i64(tx["taxCents"]))), acctpackLine(rateName, acctpackRates(rates, ", ")), "")
	x = append(x, "REFUNDS (not taken off sales or tax)", acctpackLine("Refunds given", rf["count"]), acctpackLine("Amount refunded", u(i64(rf["cents"]))), "")
	x = append(x, "PAYROLL (from the time clock)", acctpackLine("People paid", pr["people"]), acctpackLine("Hours worked", pr["hours"]), acctpackLine("Overtime hours", pr["overtimeHours"]),
		acctpackLine("Wages (regular, overtime, holiday)", u(i64(pr["wagesCents"]))), acctpackLine("Tips paid out", u(i64(pr["tipsPaidCents"]))), acctpackLine("Total", u(i64(pr["totalCents"]))), "")
	x = append(x, "CATERING", acctpackLine("Events held", ca["events"]), acctpackLine("Value of events held", u(i64(ca["eventsCents"]))), acctpackLine("Payments received", u(i64(ca["paymentsCents"]))),
		acctpackLine("Refunded", u(i64(ca["refundsCents"]))), acctpackLine("Catering income", u(i64(ca["incomeCents"]))), "")
	x = append(x, "INVOICES", acctpackLine("Payments received", iv["payments"]), acctpackLine("Amount received", u(i64(iv["cents"]))),
		acctpackLine("Credit notes issued", iv["credits"]), acctpackLine("Amount credited", u(i64(iv["creditsCents"]))), "")
	names := []string{}
	for _, a := range p["attachments"].([]M) {
		names = append(names, str(a["filename"]))
	}
	x = append(x, fmt.Sprintf("Attached as spreadsheets (CSV): %s.", strings.Join(names, ", ")), "")
	x = append(x, "The same spreadsheets to download from BuzzHub. Sign in to BuzzHub first:")
	for _, d := range p["downloads"].([]M) {
		x = append(x, fmt.Sprintf("  %s: %s%s", d["label"], base, d["path"]))
	}
	return strings.Join(x, "\n")
}

func acctpackCSV(p M) string {
	sa, tx, rf, pr, ca, iv := p["sales"].(M), p["tax"].(M), p["refunds"].(M), p["payroll"].(M), p["catering"].(M), p["invoices"].(M)
	m := func(v any) string { return acctpackMoney(i64(v)) }
	n := func(v any) string {
		if f, ok := v.(float64); ok {
			return acctpackNum(f)
		}
		return fmt.Sprint(v)
	}
	rows := [][]string{{"Section", "Item", "Value"},
		{"Sales", "Orders", n(sa["orders"])}, {"Sales", "Sales before discounts", m(sa["grossCents"])}, {"Sales", "Discounts", m(sa["discountCents"])},
		{"Sales", "Sales after discounts", m(sa["netCents"])}, {"Sales", "Tips on orders", m(sa["tipsCents"])},
		{"Sales tax", "Taxable sales", m(tx["taxableCents"])}, {"Sales tax", "Tax on orders", m(tx["orderTaxCents"])}, {"Sales tax", "Tax on catering", m(tx["cateringTaxCents"])},
		{"Sales tax", "Total tax collected", m(tx["taxCents"])}, {"Sales tax", "Tax rate", acctpackRates(tx["rates"].([]float64), " / ")},
		{"Refunds", "Refunds given", n(rf["count"])}, {"Refunds", "Amount refunded", m(rf["cents"])},
		{"Payroll", "People paid", n(pr["people"])}, {"Payroll", "Hours worked", n(pr["hours"])}, {"Payroll", "Overtime hours", n(pr["overtimeHours"])},
		{"Payroll", "Wages", m(pr["wagesCents"])}, {"Payroll", "Tips paid out", m(pr["tipsPaidCents"])}, {"Payroll", "Total", m(pr["totalCents"])},
		{"Catering", "Events held", n(ca["events"])}, {"Catering", "Value of events held", m(ca["eventsCents"])}, {"Catering", "Payments received", m(ca["paymentsCents"])},
		{"Catering", "Refunded", m(ca["refundsCents"])}, {"Catering", "Catering income", m(ca["incomeCents"])},
		{"Invoices", "Payments received", n(iv["payments"])}, {"Invoices", "Amount received", m(iv["cents"])},
		{"Invoices", "Credit notes issued", n(iv["credits"])}, {"Invoices", "Amount credited", m(iv["creditsCents"])}}
	out := []string{}
	for _, r := range rows {
		out = append(out, strings.Join(r, ","))
	}
	return strings.Join(out, "\n")
}

func (c *C) acctpackSentView(month string) (any, error) {
	r, err := c.One(`SELECT a.*, u.name by_name FROM accountant_packs a LEFT JOIN users u ON u.id = a.by_id WHERE a.month = ?`, month)
	if err != nil || r == nil {
		return nil, err
	}
	return M{"status": r["status"], "at": r["at"], "to": r["to_addr"], "attempts": i64(r["attempts"]), "auto": i64(r["auto"]) == 1, "by": r["by_name"], "error": r["error"]}, nil
}

type acctpackResult struct {
	ok        bool
	errText   string
	to, label string
}

// acctpackSend emails the pack for month to the accountant and records it (by nil: the monthly job).
func (c *C) acctpackSend(month string, auto bool) (acctpackResult, error) {
	s := c.S()
	to := c.acctpackEmail()
	p, err := c.acctpackPack(month)
	if err != nil {
		return acctpackResult{}, err
	}
	res := acctpackResult{to: to, label: str(p["label"])}
	ok, sendErr := emailGuest(to, emailMsg{Kind: "accountant-pack", Slug: c.Slug(), BusinessName: s["business_name"], Subject: str(p["subject"]), Message: str(p["text"]),
		Link: acctpackPublic(), Accent: s["accent"], Button: "Open BuzzHub", Mono: true, Attachments: p["files"].([]emailAttachment)})
	if sendErr != nil {
		res.errText = sendErr.Error()
	} else if !ok {
		res.errText = "Email is not set up."
	}
	res.ok = res.errText == ""
	status, autoN, errV := "sent", int64(0), any(nil)
	if !res.ok {
		status, errV = "failed", res.errText
	}
	var by any
	if auto {
		autoN = 1
	} else if c.U != nil {
		by = c.U.ID
	}
	_, err = c.Run(`INSERT INTO accountant_packs (month, status, at, to_addr, attempts, auto, by_id, error) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT (month) DO UPDATE SET status = excluded.status, at = excluded.at, to_addr = excluded.to_addr, attempts = accountant_packs.attempts + 1, auto = excluded.auto,
    by_id = excluded.by_id, error = excluded.error`, month, status, time.Now().UTC().Format("2006-01-02 15:04:05"), to, autoN, by, errV)
	return res, err
}

// acctpackSweep is the monthly job: on the 1st (up to the 7th), the month that ended, once.
func (c *C) acctpackSweep(today string) ([]M, error) {
	out := []M{}
	if !c.acctpackOn() || c.acctpackEmail() == "" || !emailEnabled() {
		return out, nil
	}
	if atoiSafe(today[8:10]) > acctpackLateDays {
		return out, nil
	}
	month := salestaxAddMonths(today[:7], -1)
	r, err := c.One(`SELECT status, attempts FROM accountant_packs WHERE month = ?`, month)
	if err != nil {
		return nil, err
	}
	if r != nil && (str(r["status"]) == "sent" || i64(r["attempts"]) >= acctpackMaxTries) {
		return out, nil
	}
	x, err := c.acctpackSend(month, true)
	if err != nil {
		return nil, err
	}
	detail := fmt.Sprintf("%s summary emailed to %s", x.label, x.to)
	var errV any
	status := "sent"
	if !x.ok {
		detail = fmt.Sprintf("%s summary to %s could not be sent (%s)", x.label, x.to, x.errText)
		errV, status = x.errText, "failed"
	}
	if err := c.AuditAs(nil, "accountant.pack", detail, ""); err != nil {
		return nil, err
	}
	return append(out, M{"month": month, "label": x.label, "to": x.to, "status": status, "error": errV}), nil
}

// acctpackMonthArg: the month asked for (default the month that ended), checked.
func acctpackMonthArg(v, today string) (string, error) {
	if v == "" {
		return salestaxAddMonths(today[:7], -1), nil
	}
	if !acctpackMonthRE.MatchString(v) {
		return "", bad("Pick the month as YYYY-MM")
	}
	if v > today[:7] {
		return "", bad("That month hasn't started yet.")
	}
	return v, nil
}

func (a *App) registerAcctPack(rt *router) {
	rt.staff("GET /accountant-pack", "owner", func(c *C) error {
		today := opsToday(c)
		month, err := acctpackMonthArg(c.Q("month"), today)
		if err != nil {
			return err
		}
		p, err := c.acctpackPack(month)
		if err != nil {
			return err
		}
		if c.Q("format") == "csv" {
			c.W.Header().Set("Content-Type", "text/csv; charset=utf-8")
			c.W.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="accountant-summary-%s.csv"`, month))
			_, _ = c.W.Write([]byte(acctpackCSV(p)))
			return nil
		}
		sent, err := c.acctpackSentView(month)
		if err != nil {
			return err
		}
		delete(p, "files")
		p["on"], p["accountantEmail"], p["emailEnabled"], p["sent"] = c.acctpackOn(), c.acctpackEmail(), emailEnabled(), sent
		return c.JSON(p)
	})
	sendBody := valid.Object(map[string]valid.Schema{"month": valid.String().Max(7).Optional()})
	rt.staff("POST /accountant-pack", "owner", func(c *C) error {
		b, err := c.Body(sendBody)
		if err != nil {
			return err
		}
		today := opsToday(c)
		month, err := acctpackMonthArg(str(b["month"]), today)
		if err != nil {
			return err
		}
		to := c.acctpackEmail()
		if to == "" {
			return conflict("Add your accountant's email address first.")
		}
		if !emailEnabled() {
			return fail(503, "Email is not set up. Add SMTP settings in Railway.")
		}
		x, err := c.acctpackSend(month, false)
		if err != nil {
			return err
		}
		detail := fmt.Sprintf("%s summary emailed to %s", x.label, to)
		if !x.ok {
			detail = fmt.Sprintf("%s summary to %s could not be sent (%s)", x.label, to, x.errText)
		}
		if err := c.Audit("accountant.pack_send", detail); err != nil {
			return err
		}
		if !x.ok {
			return &committedError{HTTPError{Status: 502, Msg: fmt.Sprintf("The email could not be sent (%s). It is listed in Sent emails, where you can try again.", x.errText)}}
		}
		sent, err := c.acctpackSentView(month)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "month": month, "to": to, "sent": sent})
	})
	checkBody := valid.Object(map[string]valid.Schema{"asOf": valid.String().RegexMsg(`^\d{4}-\d{2}-\d{2}$`, "Pick a day as YYYY-MM-DD").Optional()})
	rt.staff("POST /accountant-pack/check", "owner", func(c *C) error {
		b, err := c.Body(checkBody)
		if err != nil {
			return err
		}
		today := opsToday(c)
		asOf := str(b["asOf"])
		if asOf != "" && asOf > today {
			return bad("Pick today or a day before it")
		}
		if asOf == "" {
			asOf = today
		}
		sent, err := c.acctpackSweep(asOf)
		if err != nil {
			return err
		}
		return c.JSON(M{"on": c.acctpackOn(), "to": c.acctpackEmail(), "emailEnabled": emailEnabled(), "sent": sent})
	})
	a.every("accountant pack", time.Hour, func(c *C) error {
		if c.ownerHM() < "07:00" {
			return nil
		}
		_, err := c.acctpackSweep(opsToday(c))
		return err
	})
}
