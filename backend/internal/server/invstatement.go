package server

// Port of invstatement.js (round 64, lane A): account statements for invoice clients and unpaid invoice aging.
//   - A client is keyed by the invoice's email (trimmed, lower case), or "name:" + the name (trimmed, lower case,
//     spaces squeezed) when the invoice has no email. Drafts and cancelled invoices are left out.
//   - GET /invoices/statement?customer=&month= and GET /invoices/statement.csv (managers; accountants may read):
//     opening balance, dated lines (invoice sent, late fee, fee waived, credit note, payment) with a running balance,
//     closing balance, the open invoices with their public link, plain text lines.
//   - POST /invoices/statement/send {customer, month} (managers): emails it (kind "invoice-statement", CSV attached),
//     audited invoice.statement, kept in invoice_statement_sends (migration 0093).
//   - Setting invoice_statements_monthly; job "invoice statements" (hourly, on the 1st from 9:00) sends last month's
//     statement once per client; POST /invoices/statements-check runs it now.
//   - GET /invoices/aging (managers; accountants may read): what clients owe by how late (current, d1_30, d31_60,
//     d61_90, d90); plan payments by their own due date.

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerInvStatement) }

var (
	invstatementMonthRe = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)
	invstatementDateRe  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	invstatementNameRe  = regexp.MustCompile(`[^a-z0-9]+`)
	invstatementMonths  = []string{"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"}
	invstatementMethod  = map[string]string{"cash": "cash", "check": "check", "card": "card", "bank": "bank transfer", "other": "other"}
	invstatementRank    = map[string]int{"invoice": 0, "late-fee": 1, "late-fee-waived": 2, "credit": 3, "payment": 4}
	invstatementBuckets = [][2]string{{"current", "Not due yet"}, {"d1_30", "1–30 days late"}, {"d31_60", "31–60 days late"}, {"d61_90", "61–90 days late"}, {"d90", "Over 90 days late"}}
)

func invstatementFmt(c int64) string { return "$" + dollars(c) }
func invstatementBal(c int64) string {
	if c < 0 {
		return invstatementFmt(-c) + " in credit"
	}
	return invstatementFmt(c)
}
func invstatementMonthName(ym string) string {
	var m int
	fmt.Sscanf(ym[5:7], "%d", &m)
	return invstatementMonths[m-1] + " " + ym[:4]
}
func invstatementShortDay(d string) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	return fmt.Sprintf("%s %d", warrantyMon[t.Month()-1], t.Day())
}
func invstatementLastDay(ym string) string {
	t, _ := time.Parse("2006-01", ym)
	return t.AddDate(0, 1, -1).Format("2006-01-02")
}
func invstatementPrevMonth(ym string) string {
	t, _ := time.Parse("2006-01", ym)
	return t.AddDate(0, -1, 0).Format("2006-01")
}
func invstatementDays(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return int64(math.Round(tb.Sub(ta).Hours() / 24))
}

// invstatementKey is clientKey(): the email, else "name:" + the name.
func invstatementKey(inv store.Row) string {
	if e := strings.ToLower(strings.TrimSpace(str(inv["email"]))); e != "" {
		return e
	}
	return "name:" + strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(str(inv["customer_name"])))), " ")
}

type invstatementClient struct {
	key, name string
	email     any
	invoices  []store.Row
}

// invstatementClients is clients(): invoices (not drafts, not cancelled) by client, oldest invoice first.
func (c *C) invstatementClients() (map[string]*invstatementClient, []string, error) {
	rows, err := c.All(`SELECT * FROM invoices WHERE status NOT IN ('draft','cancelled') ORDER BY id`)
	if err != nil {
		return nil, nil, err
	}
	m := map[string]*invstatementClient{}
	keys := []string{}
	for _, inv := range rows {
		k := invstatementKey(inv)
		if m[k] == nil {
			m[k] = &invstatementClient{key: k}
			keys = append(keys, k)
		}
		m[k].invoices = append(m[k].invoices, inv)
	}
	for _, cl := range m {
		last := cl.invoices[len(cl.invoices)-1]
		cl.name = str(last["customer_name"])
		cl.email = nil
		if e := strings.TrimSpace(str(last["email"])); e != "" {
			cl.email = e
		}
	}
	sort.Strings(keys)
	return m, keys, nil
}

type invstatementLine struct {
	date, kind, invoice, text string
	invoiceID, charge, credit int64
	seq                       int64
}

func (c *C) invstatementLines(cl *invstatementClient) ([]invstatementLine, error) {
	out := []invstatementLine{}
	for _, inv := range cl.invoices {
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		id, title := i64(inv["id"]), str(inv["title"])
		sent, err := c.Val(`SELECT localdate(COALESCE(sent_at, created_at)) d FROM invoices WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		out = append(out, invstatementLine{date: str(sent), kind: "invoice", invoice: title, text: "Invoice: " + title, invoiceID: id, charge: i64(t["totalCents"]) - i64(t["lateFeeCents"]), seq: id})
		fees, err := c.All(`SELECT id, cents, added_on, instalment_n, localdate(waived_at) w FROM invoice_late_fees WHERE invoice_id = ? ORDER BY id`, id)
		if err != nil {
			return nil, err
		}
		for _, f := range fees {
			on := ""
			if f["instalment_n"] != nil && i64(f["instalment_n"]) != 0 {
				on = fmt.Sprintf(" (payment %d)", i64(f["instalment_n"]))
			}
			out = append(out, invstatementLine{date: str(f["added_on"]), kind: "late-fee", invoice: title, text: "Late fee on " + title + on, invoiceID: id, charge: i64(f["cents"]), seq: i64(f["id"])})
			if w := str(f["w"]); w != "" {
				out = append(out, invstatementLine{date: w, kind: "late-fee-waived", invoice: title, text: "Late fee on " + title + on + " waived", invoiceID: id, credit: i64(f["cents"]), seq: i64(f["id"])})
			}
		}
		crs, err := c.All(`SELECT id, number, amount_cents, reason, localdate(at) d FROM invoice_credits WHERE invoice_id = ? ORDER BY id`, id)
		if err != nil {
			return nil, err
		}
		for _, x := range crs {
			out = append(out, invstatementLine{date: str(x["d"]), kind: "credit", invoice: title, text: fmt.Sprintf("Credit note %s on %s: %s", str(x["number"]), title, str(x["reason"])), invoiceID: id, credit: i64(x["amount_cents"]), seq: i64(x["id"])})
		}
		pays, err := c.All(`SELECT id, amount_cents, method, note, payment_id, localdate(at) d FROM invoice_payments WHERE invoice_id = ? ORDER BY id`, id)
		if err != nil {
			return nil, err
		}
		for _, p := range pays {
			var text string
			if truthy(p["payment_id"]) {
				text = "Online payment on " + title
				switch str(p["note"]) {
				case "instalment":
					text += " (plan payment)"
				case "deposit":
					text += " (deposit)"
				}
			} else {
				m := str(p["method"])
				if l, ok := invstatementMethod[m]; ok {
					m = l
				}
				text = fmt.Sprintf("Payment on %s (%s)", title, m)
			}
			out = append(out, invstatementLine{date: str(p["d"]), kind: "payment", invoice: title, text: text, invoiceID: id, credit: i64(p["amount_cents"]), seq: i64(p["id"])})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.date != b.date {
			return a.date < b.date
		}
		if invstatementRank[a.kind] != invstatementRank[b.kind] {
			return invstatementRank[a.kind] < invstatementRank[b.kind]
		}
		if a.invoiceID != b.invoiceID {
			return a.invoiceID < b.invoiceID
		}
		return a.seq < b.seq
	})
	return out, nil
}

func (c *C) invstatementOpen(cl *invstatementClient, base string) ([]M, int64, error) {
	out := []M{}
	sum := int64(0)
	for _, inv := range cl.invoices {
		switch str(inv["status"]) {
		case "sent", "accepted", "deposit_paid":
		default:
			continue
		}
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, 0, err
		}
		due := i64(t["dueCents"])
		if due <= 0 {
			continue
		}
		sum += due
		out = append(out, M{"id": inv["id"], "title": inv["title"], "dueCents": due, "dueDate": orNil(inv["due_date"]), "link": base + "/i/" + str(inv["token"]) + c.clubLocQ("?")})
	}
	return out, sum, nil
}

// invstatementOf is statementOf(): one client's statement for a month.
func (c *C) invstatementOf(cl *invstatementClient, ym, base string) (M, error) {
	from, to := ym+"-01", invstatementLastDay(ym)
	all, err := c.invstatementLines(cl)
	if err != nil {
		return nil, err
	}
	balance := int64(0)
	for _, l := range all {
		if l.date < from {
			balance += l.charge - l.credit
		}
	}
	opening := balance
	charges, credits := int64(0), int64(0)
	lines := []M{}
	mn := invstatementMonthName(ym)
	text := []string{fmt.Sprintf("Statement for %s, %s", cl.name, mn), fmt.Sprintf("Balance at the start of %s: %s", mn, invstatementBal(opening))}
	inMonth := []invstatementLine{}
	for _, l := range all {
		if l.date >= from && l.date <= to {
			inMonth = append(inMonth, l)
		}
	}
	if len(inMonth) == 0 {
		text = append(text, fmt.Sprintf("Nothing new on this account in %s.", mn))
	}
	for _, l := range inMonth {
		balance += l.charge - l.credit
		charges += l.charge
		credits += l.credit
		lines = append(lines, M{"date": l.date, "kind": l.kind, "invoiceId": l.invoiceID, "invoice": l.invoice, "text": l.text, "chargeCents": l.charge, "creditCents": l.credit, "balanceCents": balance})
		what := invstatementFmt(l.charge) + " charged"
		if l.charge == 0 {
			word := "taken off"
			if l.kind == "payment" {
				word = "paid"
			}
			what = invstatementFmt(l.credit) + " " + word
		}
		text = append(text, fmt.Sprintf("%s: %s, %s. Balance %s", invstatementShortDay(l.date), l.text, what, invstatementBal(balance)))
	}
	text = append(text, fmt.Sprintf("Balance at the end of %s: %s", mn, invstatementBal(balance)))
	open, owed, err := c.invstatementOpen(cl, base)
	if err != nil {
		return nil, err
	}
	if len(open) == 0 {
		text = append(text, "No unpaid invoices right now.")
	}
	for _, o := range open {
		due := ""
		if d := str(o["dueDate"]); invstatementDateRe.MatchString(d) {
			due = " (due " + warrantyDay(d) + ")"
		}
		text = append(text, fmt.Sprintf("Still open: %s, %s owed%s", str(o["title"]), invstatementFmt(i64(o["dueCents"])), due))
	}
	ls, err := c.One(`SELECT email, auto, at FROM invoice_statement_sends WHERE customer_key = ? AND month = ? ORDER BY id DESC LIMIT 1`, cl.key, ym)
	if err != nil {
		return nil, err
	}
	var last any
	if ls != nil {
		last = M{"email": ls["email"], "auto": truthy(ls["auto"]), "at": ls["at"]}
	}
	return M{"customer": cl.key, "name": cl.name, "email": cl.email, "month": ym, "monthName": mn, "from": from, "to": to, "openingCents": opening, "chargesCents": charges,
		"creditsCents": credits, "closingCents": balance, "lines": lines, "openInvoices": open, "owedNowCents": owed, "text": text, "lastSent": last}, nil
}

func invstatementCSVText(v string) string {
	if v != "" && strings.ContainsAny(v[:1], "=+-@") {
		v = "'" + v
	}
	if strings.ContainsAny(v, "\",\n") {
		return `"` + strings.ReplaceAll(v, `"`, `""`) + `"`
	}
	return v
}

func invstatementCSVMoney(c int64) string {
	if c < 0 {
		return "-" + dollars(-c)
	}
	return dollars(c)
}

// invstatementCSV is statementCsv().
func invstatementCSV(st M) string {
	rows := []string{"Date,What,Invoice,Charged,Paid or taken off,Balance"}
	rows = append(rows, strings.Join([]string{str(st["from"]), invstatementCSVText("Balance at the start of the month"), "", "", "", invstatementCSVMoney(i64(st["openingCents"]))}, ","))
	for _, l := range st["lines"].([]M) {
		ch, cr := "", ""
		if v := i64(l["chargeCents"]); v != 0 {
			ch = invstatementCSVMoney(v)
		}
		if v := i64(l["creditCents"]); v != 0 {
			cr = invstatementCSVMoney(v)
		}
		rows = append(rows, strings.Join([]string{str(l["date"]), invstatementCSVText(str(l["text"])), invstatementCSVText(str(l["invoice"])), ch, cr, invstatementCSVMoney(i64(l["balanceCents"]))}, ","))
	}
	rows = append(rows, strings.Join([]string{str(st["to"]), invstatementCSVText("Balance at the end of the month"), "", invstatementCSVMoney(i64(st["chargesCents"])), invstatementCSVMoney(i64(st["creditsCents"])), invstatementCSVMoney(i64(st["closingCents"]))}, ","))
	return strings.Join(rows, "\n") + "\n"
}

func invstatementCSVName(st M) string {
	n := strings.Trim(invstatementNameRe.ReplaceAllString(strings.ToLower(str(st["name"])), "-"), "-")
	if len(n) > 40 {
		n = strings.TrimRight(n[:40], "-")
	}
	if n == "" {
		n = "client"
	}
	return "statement-" + n + "-" + str(st["month"]) + ".csv"
}

// invstatementPick is pick(): checks the month and the client.
func (c *C) invstatementPick(customer any, month any, hasMonth bool) (*invstatementClient, string, error) {
	today := opsToday(c)
	ym := today[:7]
	if hasMonth {
		v, ok := month.(string)
		if !ok || !invstatementMonthRe.MatchString(v) || v < "2000-01" {
			return nil, "", bad("Pick a month like 2026-01")
		}
		if v > ym {
			return nil, "", bad("That month hasn't started yet.")
		}
		ym = v
	}
	cs, ok := customer.(string)
	if !ok || strings.TrimSpace(cs) == "" || len([]rune(cs)) > 200 {
		return nil, "", bad("Pick a client.")
	}
	m, _, err := c.invstatementClients()
	if err != nil {
		return nil, "", err
	}
	cl := m[strings.ToLower(strings.TrimSpace(cs))]
	if cl == nil {
		return nil, "", notFound("There are no invoices for this client.")
	}
	return cl, ym, nil
}

func (c *C) invstatementQueryPick() (*invstatementClient, string, error) {
	q := c.R.URL.Query()
	var cust, month any
	if v, ok := q["customer"]; ok && len(v) > 0 {
		cust = v[0]
	}
	mv, has := q["month"]
	if has && len(mv) > 0 {
		month = mv[0]
	}
	return c.invstatementPick(cust, month, has)
}

// invstatementSend is sendStatement(): emails one statement.
func (c *C) invstatementSend(cl *invstatementClient, st M, base string) bool {
	s := c.S()
	mn := str(st["monthName"])
	open := st["openInvoices"].([]M)
	parts := []string{"Hi " + cl.name + ",", "Here is your statement for " + mn + ".",
		fmt.Sprintf("Balance at the start of the month: %s\nCharged in %s: %s\nPaid or taken off in %s: %s\nBalance at the end of the month: %s",
			invstatementBal(i64(st["openingCents"])), mn, invstatementFmt(i64(st["chargesCents"])), mn, invstatementFmt(i64(st["creditsCents"])), invstatementBal(i64(st["closingCents"])))}
	if len(open) > 0 {
		xs := []string{}
		for _, o := range open {
			due := ""
			if d := str(o["dueDate"]); invstatementDateRe.MatchString(d) {
				due = ", due " + warrantyDay(d)
			}
			xs = append(xs, fmt.Sprintf("%s: %s owed%s\n%s", str(o["title"]), invstatementFmt(i64(o["dueCents"])), due, str(o["link"])))
		}
		parts = append(parts, "Unpaid invoices:\n"+strings.Join(xs, "\n\n"))
	} else {
		parts = append(parts, "You have no unpaid invoices right now. Thank you!")
	}
	parts = append(parts, "Every line of the month is in the attached spreadsheet (CSV). If something is not right, just reply and let us know.")
	link := base + "/i/" + str(cl.invoices[len(cl.invoices)-1]["token"]) + c.clubLocQ("?")
	button := "View your invoice"
	if len(open) > 0 {
		link, button = str(open[0]["link"]), "View and pay"
	}
	ok, err := emailGuest(str(cl.email), emailMsg{Kind: "invoice-statement", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "Your statement for " + mn,
		Message: strings.Join(parts, "\n\n"), Link: link, Accent: s["accent"], Button: button,
		Attachments: []emailAttachment{{Filename: invstatementCSVName(st), ContentType: "text/csv", Content: []byte(invstatementCSV(st))}}})
	return err == nil && ok
}

// invstatementSweep is statementSweep(): last month's statements, once per client.
func (c *C) invstatementSweep() ([]M, error) {
	out := []M{}
	if c.S()["invoice_statements_monthly"] != "1" {
		return out, nil
	}
	ym := invstatementPrevMonth(opsToday(c)[:7])
	base := strings.TrimSuffix(c.a.cfg.PublicURL, "/")
	m, keys, err := c.invstatementClients()
	if err != nil {
		return nil, err
	}
	for _, k := range keys {
		cl := m[k]
		if cl.email == nil {
			continue
		}
		had, err := c.One(`SELECT 1 x FROM invoice_statement_sends WHERE customer_key = ? AND month = ? AND auto = 1`, k, ym)
		if err != nil {
			return nil, err
		}
		if had != nil {
			continue
		}
		st, err := c.invstatementOf(cl, ym, base)
		if err != nil {
			return nil, err
		}
		if len(st["lines"].([]M)) == 0 && i64(st["closingCents"]) == 0 {
			continue
		}
		if !c.invstatementSend(cl, st, base) {
			continue
		}
		if _, err := c.Run(`INSERT INTO invoice_statement_sends (customer_key, month, email, auto) VALUES (?,?,?,1)`, k, ym, cl.email); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "invoice.statement", fmt.Sprintf("%s: %s statement emailed (monthly)", cl.name, st["monthName"]), ""); err != nil {
			return nil, err
		}
		out = append(out, M{"customer": k, "name": cl.name, "month": ym, "closingCents": st["closingCents"], "text": fmt.Sprintf("%s statement sent to %s", st["monthName"], cl.name)})
	}
	return out, nil
}

// invstatementAging is invoiceAging(): what clients owe now, by how late it is.
func (c *C) invstatementAging() (M, error) {
	today := opsToday(c)
	invs, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') ORDER BY id`)
	if err != nil {
		return nil, err
	}
	newBuckets := func() M {
		b := M{}
		for _, x := range invstatementBuckets {
			b[x[0]] = int64(0)
		}
		return b
	}
	totals := newBuckets()
	bucketOf := func(days int64) string {
		switch {
		case days <= 0:
			return "current"
		case days <= 30:
			return "d1_30"
		case days <= 60:
			return "d31_60"
		case days <= 90:
			return "d61_90"
		}
		return "d90"
	}
	type part struct {
		cents int64
		dueOn string
	}
	byKey := map[string]M{}
	order := []string{}
	for _, inv := range invs {
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		owed := i64(t["dueCents"])
		if owed <= 0 {
			continue
		}
		due := ""
		if d := str(inv["due_date"]); invstatementDateRe.MatchString(d) {
			due = d
		}
		rows, err := c.invplanRows(inv["id"])
		if err != nil {
			return nil, err
		}
		parts := []part{}
		left := owed
		if len(rows) > 0 {
			plan, _ := invplanPlan(inv, t, rows, today)
			for _, p := range plan {
				u := i64(p["amountCents"]) - i64(p["paidCents"])
				if left < u {
					u = left
				}
				if u > 0 {
					parts = append(parts, part{u, str(p["dueOn"])})
					left -= u
				}
			}
		}
		if left > 0 {
			parts = append(parts, part{left, due})
		}
		k := invstatementKey(inv)
		email := any(nil)
		if e := strings.TrimSpace(str(inv["email"])); e != "" {
			email = e
		}
		cl := byKey[k]
		if cl == nil {
			cl = M{"customer": k, "owedCents": int64(0), "overdueCents": int64(0), "buckets": newBuckets(), "oldestDueOn": nil, "daysLate": int64(0), "invoices": []M{}}
			byKey[k] = cl
			order = append(order, k)
		}
		cl["name"], cl["email"] = str(inv["customer_name"]), email
		bk := cl["buckets"].(M)
		invLate := int64(0)
		invOldest := ""
		for _, p := range parts {
			days := int64(0)
			if p.dueOn != "" {
				days = invstatementDays(p.dueOn, today)
			}
			b := bucketOf(days)
			bk[b] = i64(bk[b]) + p.cents
			totals[b] = i64(totals[b]) + p.cents
			if days > 0 {
				cl["overdueCents"] = i64(cl["overdueCents"]) + p.cents
			}
			if days > invLate {
				invLate = days
			}
			if p.dueOn != "" && (invOldest == "" || p.dueOn < invOldest) {
				invOldest = p.dueOn
			}
		}
		cl["owedCents"] = i64(cl["owedCents"]) + owed
		if invLate > i64(cl["daysLate"]) {
			cl["daysLate"] = invLate
		}
		if invOldest != "" && (cl["oldestDueOn"] == nil || invOldest < str(cl["oldestDueOn"])) {
			cl["oldestDueOn"] = invOldest
		}
		var dueAny, oldAny any
		if due != "" {
			dueAny = due
		}
		if invOldest != "" {
			oldAny = invOldest
		}
		cl["invoices"] = append(cl["invoices"].([]M), M{"id": inv["id"], "title": inv["title"], "owedCents": owed, "dueDate": dueAny, "oldestDueOn": oldAny, "daysLate": invLate, "plan": len(rows) > 0})
	}
	list := []M{}
	for _, k := range order {
		list = append(list, byKey[k])
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if i64(a["daysLate"]) != i64(b["daysLate"]) {
			return i64(a["daysLate"]) > i64(b["daysLate"])
		}
		if i64(a["owedCents"]) != i64(b["owedCents"]) {
			return i64(a["owedCents"]) > i64(b["owedCents"])
		}
		an, bn := strings.ToLower(str(a["name"])), strings.ToLower(str(b["name"]))
		if an != bn {
			return an < bn
		}
		return str(a["customer"]) < str(b["customer"])
	})
	owedAll, overdueAll := int64(0), int64(0)
	for _, cl := range list {
		owedAll += i64(cl["owedCents"])
		overdueAll += i64(cl["overdueCents"])
		if d := i64(cl["daysLate"]); d > 0 {
			s := "s"
			if d == 1 {
				s = ""
			}
			cl["text"] = fmt.Sprintf("%s owes %s, %s of it past due (the oldest %d day%s late)", str(cl["name"]), invstatementFmt(i64(cl["owedCents"])), invstatementFmt(i64(cl["overdueCents"])), d, s)
		} else {
			cl["text"] = fmt.Sprintf("%s owes %s, none of it past due yet", str(cl["name"]), invstatementFmt(i64(cl["owedCents"])))
		}
	}
	buckets := []M{}
	for _, x := range invstatementBuckets {
		buckets = append(buckets, M{"key": x[0], "label": x[1], "cents": totals[x[0]]})
	}
	n := len(list)
	text := "No client owes anything right now."
	if n > 0 {
		s := "s"
		if n == 1 {
			s = ""
		}
		tail := "none of it past due yet"
		if overdueAll > 0 {
			tail = invstatementFmt(overdueAll) + " of it past due"
		}
		text = fmt.Sprintf("%s is owed by %d client%s, %s.", invstatementFmt(owedAll), n, s, tail)
	}
	return M{"today": today, "buckets": buckets, "totals": totals, "owedCents": owedAll, "overdueCents": overdueAll, "clientCount": n, "clients": list, "text": text}, nil
}

func (a *App) registerInvStatement(rt *router) {
	rt.staff("GET /invoices/aging", "manager", func(c *C) error {
		v, err := c.invstatementAging()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("GET /invoices/statement", "manager", func(c *C) error {
		cl, ym, err := c.invstatementQueryPick()
		if err != nil {
			return err
		}
		st, err := c.invstatementOf(cl, ym, c.PublicBase())
		if err != nil {
			return err
		}
		st["emailEnabled"] = emailEnabled()
		return c.JSON(st)
	})
	rt.staff("GET /invoices/statement.csv", "manager", func(c *C) error {
		cl, ym, err := c.invstatementQueryPick()
		if err != nil {
			return err
		}
		st, err := c.invstatementOf(cl, ym, c.PublicBase())
		if err != nil {
			return err
		}
		c.W.Header().Set("Content-Type", "text/csv; charset=utf-8")
		c.W.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, invstatementCSVName(st)))
		_, _ = c.W.Write([]byte(invstatementCSV(st)))
		return nil
	})
	rt.staff("POST /invoices/statement/send", "manager", func(c *C) error {
		b, _ := c.Raw().(map[string]any)
		if b == nil {
			b = map[string]any{}
		}
		month, has := b["month"]
		if month == nil {
			has = false
		}
		cl, ym, err := c.invstatementPick(b["customer"], month, has)
		if err != nil {
			return err
		}
		if cl.email == nil {
			return bad("This client has no email address. Add one to their invoice first.")
		}
		if !emailEnabled() {
			return bad("Email isn't set up, so this can't be sent. Download the CSV and send it yourself.")
		}
		base := c.PublicBase()
		st, err := c.invstatementOf(cl, ym, base)
		if err != nil {
			return err
		}
		if !c.invstatementSend(cl, st, base) {
			return fail(502, "The statement could not be emailed. Try again in a minute.")
		}
		if _, err := c.Run(`INSERT INTO invoice_statement_sends (customer_key, month, email, auto, user_id) VALUES (?,?,?,0,?)`, cl.key, ym, cl.email, c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("invoice.statement", fmt.Sprintf("%s: %s statement emailed", cl.name, st["monthName"])); err != nil {
			return err
		}
		c.Notify("invoices")
		return c.JSON(M{"ok": true, "emailed": true, "to": cl.email, "month": ym})
	})
	rt.staff("POST /invoices/statements-check", "manager", func(c *C) error {
		sent, err := c.invstatementSweep()
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("invoices")
		}
		return c.JSON(M{"on": c.S()["invoice_statements_monthly"] == "1", "month": invstatementPrevMonth(opsToday(c)[:7]), "count": len(sent), "sent": sent, "emailEnabled": emailEnabled()})
	})
	a.every("invoice statements", time.Hour, func(c *C) error {
		if opsToday(c)[8:10] != "01" || c.ownerHM() < "09:00" {
			return nil
		}
		sent, err := c.invstatementSweep()
		if err == nil && len(sent) > 0 {
			c.Notify("invoices")
		}
		return err
	})
}
