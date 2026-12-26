package server

// Port of cashplus.js (round 64, lane B): what the cash flow forecast (desk.go deskCashFlow, GET /cash-flow) adds:
// money in from invoices (plan payments on their due dates; without a plan the deposit the day before the event when
// that is earlier than the rest is due, the rest on the due date or the event day) and money out from recurring bills
// (autopay ones too, every due date up to the forecast's last day; past ones today, "(late)"). Late invoice money is
// not counted: it is listed in overdueInvoices. Invoices with no date are listed in invoicesNoDate.

import "sort"

// cashplusInvoices is invoiceInflows(today).
func (c *C) cashplusInvoices(today string) ([]M, error) {
	rows, err := c.All(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') ORDER BY id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, inv := range rows {
		t, err := c.clubInvoiceTotals(inv)
		if err != nil {
			return nil, err
		}
		due := i64(t["dueCents"])
		if due <= 0 {
			continue
		}
		name := "Invoice: " + str(inv["customer_name"]) + ", " + str(inv["title"])
		prows, err := c.invplanRows(inv["id"])
		if err != nil {
			return nil, err
		}
		plan, _ := invplanPlan(inv, t, prows, today)
		id := i64(inv["id"])
		if len(plan) > 0 {
			for _, p := range plan {
				left := i64(p["amountCents"]) - i64(p["paidCents"])
				if left > 0 {
					out = append(out, M{"date": str(p["dueOn"]), "label": name + ", payment " + fmtJSNum(float64(i64(p["n"]))), "cents": left, "invoiceId": id, "part": "payment", "n": i64(p["n"])})
				}
			}
			continue
		}
		var ev, dd any
		if s := str(inv["event_date"]); cashplusDay(s) {
			ev = s
		}
		dd = ev
		if s := str(inv["due_date"]); cashplusDay(s) {
			dd = s
		}
		dep := i64(t["depositDueCents"])
		if dep > 0 && ev != nil && addDays(ev.(string), -1) < str(dd) {
			out = append(out, M{"date": addDays(ev.(string), -1), "label": name + ", deposit", "cents": dep, "invoiceId": id, "part": "deposit"})
			if due-dep > 0 {
				out = append(out, M{"date": dd, "label": name + ", balance", "cents": due - dep, "invoiceId": id, "part": "balance"})
			}
		} else {
			out = append(out, M{"date": dd, "label": name, "cents": due, "invoiceId": id, "part": "all"})
		}
	}
	return out, nil
}

func cashplusDay(s string) bool {
	if len(s) != 10 || s[4] != '-' || s[7] != '-' {
		return false
	}
	for i, ch := range s {
		if i != 4 && i != 7 && (ch < '0' || ch > '9') {
			return false
		}
	}
	return true
}

// cashplusRecurring is recurringOutflows(today, end).
func (c *C) cashplusRecurring(today, end string) ([]M, error) {
	rows, err := c.All(`SELECT * FROM recurring_bills WHERE active = 1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, b := range rows {
		d := str(b["next_due"])
		for i := 0; i < 400 && d <= end; i++ {
			late := d < today
			on, label := d, str(b["name"])
			if late {
				on, label = today, label+" (late)"
			}
			out = append(out, M{"date": on, "label": label, "cents": -i64(b["amount_cents"]), "billId": i64(b["id"]), "autopay": truthy(b["autopay"]), "late": late, "dueOn": d})
			d = booksAdvance(b, d)
		}
	}
	return out, nil
}

// cashplusExtras is cashFlowExtras(today, end): the lines by day, the late invoice money and the undated invoices.
func (c *C) cashplusExtras(today, end string) (map[string][]M, []M, []M, error) {
	byDay := map[string][]M{}
	overdue, noDate := []M{}, []M{}
	inv, err := c.cashplusInvoices(today)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, x := range inv {
		l := M{"kind": "invoice", "label": x["label"], "cents": x["cents"], "invoiceId": x["invoiceId"], "part": x["part"], "n": x["n"], "dueOn": x["date"]}
		d, ok := x["date"].(string)
		switch {
		case !ok:
			noDate = append(noDate, M{"label": x["label"], "cents": x["cents"], "invoiceId": x["invoiceId"]})
		case d < today:
			overdue = append(overdue, M{"date": d, "label": x["label"], "cents": x["cents"], "invoiceId": x["invoiceId"]})
		case d <= end:
			byDay[d] = append(byDay[d], l)
		}
	}
	rec, err := c.cashplusRecurring(today, end)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, x := range rec {
		d := str(x["date"])
		byDay[d] = append(byDay[d], M{"kind": "recurring", "label": x["label"], "cents": x["cents"], "billId": x["billId"], "autopay": x["autopay"], "late": x["late"], "dueOn": x["dueOn"]})
	}
	for _, ls := range byDay {
		sort.SliceStable(ls, func(i, j int) bool { return ls[i]["kind"] == "invoice" && ls[j]["kind"] != "invoice" })
	}
	sort.SliceStable(overdue, func(i, j int) bool {
		a, b := str(overdue[i]["date"]), str(overdue[j]["date"])
		if a != b {
			return a < b
		}
		return i64(overdue[i]["invoiceId"]) < i64(overdue[j]["invoiceId"])
	})
	return byDay, overdue, noDate, nil
}
