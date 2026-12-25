package server

// Port of salestax.js (round 57): the monthly sales tax report, GET /reports/sales-tax?from=YYYY-MM&to=YYYY-MM (owners
// and managers; at most 24 months, default the last 12 up to this month; &format=csv). It extends the older owner-only
// /sales-tax report (desk.go) with catering, the rates in effect and a plain line per month, and counts orders in their
// own local month. Orders: paid, voids left out, after discounts (taxable = orders with tax on them). Refunds given that
// month are listed apart like the daily report (sales and tax are not reduced). Catering: events that took place that
// month (held, used or let go; on or before today) with sales tax added: the amount taxed (price, plus the service
// charge when catering_service_taxed is on) and the tax at the rate in effect on the event day (settings_history), so it
// agrees with the month's rate column (the invoice and hold pages keep today's rate). Rates: the tax_rate setting at the start of the month (from
// settings_history) and any rate it was changed to during the month.

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

func init() { modules = append(modules, (*App).registerSalesTaxReport) }

var salestaxMonthRE = regexp.MustCompile(`^(\d{4})-(0[1-9]|1[0-2])$`)

var salestaxKeys = []string{"orders", "taxableCents", "exemptCents", "orderTaxCents", "cateringEvents", "cateringTaxableCents", "cateringTaxCents", "totalTaxableCents", "taxCents", "refunds", "refundsCents"}

var salestaxMon = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

func salestaxIdx(m string) int {
	y, _ := strconv.Atoi(m[:4])
	mo, _ := strconv.Atoi(m[5:7])
	return y*12 + mo - 1
}

func salestaxAddMonths(m string, n int) string {
	k := salestaxIdx(m) + n
	return fmt.Sprintf("%d-%02d", k/12, k%12+1)
}

func salestaxLabel(m string) string {
	mo, _ := strconv.Atoi(m[5:7])
	return salestaxMon[mo-1] + " " + m[:4]
}

// salestaxRate is rateNum(): a rate setting value as a number, ok=false when blank or not a number.
func salestaxRate(v any) (float64, bool) {
	if v == nil {
		return 0, false
	}
	s := strings.TrimSpace(str(v))
	if s == "" {
		return 0, false
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, false
	}
	return f, true
}

func salestaxRateList(rs []float64) string {
	p := []string{}
	for _, r := range rs {
		p = append(p, fmtJSNum(r)+"%")
	}
	if len(p) == 1 {
		return p[0]
	}
	return strings.Join(p[:len(p)-1], ", ") + " and " + p[len(p)-1]
}

// salestaxMonths is taxMonths(): the from/to months asked for (default the last 12 up to this one), checked.
func salestaxMonths(f, t, today string) (string, string, error) {
	if (f != "" && !salestaxMonthRE.MatchString(f)) || (t != "" && !salestaxMonthRE.MatchString(t)) {
		return "", "", bad("Pick the months as YYYY-MM")
	}
	to := t
	if to == "" {
		to = today[:7]
	}
	from := f
	if from == "" {
		from = salestaxAddMonths(to, -11)
	}
	if from > to {
		return "", "", bad("Pick a start month on or before the end month")
	}
	if salestaxIdx(to)-salestaxIdx(from) > 23 {
		return "", "", bad("Pick at most 24 months")
	}
	return from, to, nil
}

func (c *C) salestaxReport(from, to string) (M, error) {
	s := c.S()
	today := opsToday(c)
	a := from + "-01"
	z := addDays(salestaxAddMonths(to, 1)+"-01", -1)
	months := []M{}
	by := map[string]M{}
	for m := from; m <= to; m = salestaxAddMonths(m, 1) {
		x := M{"month": m, "label": salestaxLabel(m)}
		for _, k := range salestaxKeys {
			x[k] = int64(0)
		}
		months = append(months, x)
		by[m] = x
	}
	add := func(x M, k string, v int64) { x[k] = x[k].(int64) + v }
	rows, err := c.All(`SELECT localdate(paid_at) d, COUNT(*) n, COALESCE(SUM(CASE WHEN tax_cents > 0 THEN subtotal_cents - discount_cents ELSE 0 END),0) taxable,
    COALESCE(SUM(CASE WHEN tax_cents = 0 THEN subtotal_cents - discount_cents ELSE 0 END),0) exempt, COALESCE(SUM(tax_cents),0) tax FROM orders
    WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? AND localdate(paid_at) BETWEEN ? AND ? GROUP BY localdate(paid_at)`, addDays(a, -1), addDays(z, 2), a, z)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		d := str(r["d"])
		if len(d) < 7 || by[d[:7]] == nil {
			continue
		}
		x := by[d[:7]]
		add(x, "orders", i64(r["n"]))
		add(x, "taxableCents", i64(r["taxable"]))
		add(x, "exemptCents", i64(r["exempt"]))
		add(x, "orderTaxCents", i64(r["tax"]))
	}
	rows, err = c.All(`SELECT localdate(at) d, COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM refunds WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ?
    GROUP BY localdate(at)`, addDays(a, -1), addDays(z, 2), a, z)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		d := str(r["d"])
		if len(d) < 7 || by[d[:7]] == nil {
			continue
		}
		add(by[d[:7]], "refunds", i64(r["n"]))
		add(by[d[:7]], "refundsCents", i64(r["c"]))
	}
	changes, err := c.All(`SELECT localdate(at) d, old_value, new_value FROM settings_history WHERE key = 'tax_rate' ORDER BY id`)
	if err != nil {
		return nil, err
	}
	current, ok := salestaxRate(s["tax_rate"])
	if !ok {
		current = 0
	}
	rateAt := func(day string) float64 {
		var r any
		found := false
		for _, ch := range changes {
			if str(ch["d"]) < day {
				r, found = ch["new_value"], true
			}
		}
		if !found {
			if len(changes) > 0 {
				r = changes[0]["old_value"]
			} else {
				r = s["tax_rate"]
			}
		}
		if f, ok := salestaxRate(r); ok {
			return f
		}
		return current
	}
	holds, err := c.All(`SELECT * FROM catering_holds WHERE status IN ('held','used','expired') AND add_tax = 1 AND price_cents IS NOT NULL
    AND event_date >= ? AND event_date <= ? AND event_date <= ? ORDER BY event_date, id`, a, z, today)
	if err != nil {
		return nil, err
	}
	for _, h := range holds {
		x := by[str(h["event_date"])[:7]]
		if x == nil {
			continue
		}
		price := i64(h["price_cents"])
		tax := c.caterholdTaxOnAt(h, price, rateAt(str(h["event_date"]))) // the rate in effect on the event day
		if tax == 0 {
			continue
		}
		base := price
		if c.caterholdServiceTaxed() {
			base += caterholdPctOn(h["service_pct"], price)
		}
		add(x, "cateringEvents", 1)
		add(x, "cateringTaxableCents", base)
		add(x, "cateringTaxCents", tax)
	}
	has := func(rs []float64, v float64) bool {
		for _, r := range rs {
			if r == v {
				return true
			}
		}
		return false
	}
	all := []float64{}
	for _, x := range months {
		m := str(x["month"])
		rs := []float64{rateAt(m + "-01")}
		for _, ch := range changes {
			if d := str(ch["d"]); len(d) >= 7 && d[:7] == m {
				if n, ok := salestaxRate(ch["new_value"]); ok && !has(rs, n) {
					rs = append(rs, n)
				}
			}
		}
		x["totalTaxableCents"] = x["taxableCents"].(int64) + x["cateringTaxableCents"].(int64)
		x["taxCents"] = x["orderTaxCents"].(int64) + x["cateringTaxCents"].(int64)
		x["rates"] = rs
		for _, r := range rs {
			if !has(all, r) {
				all = append(all, r)
			}
		}
		text := fmt.Sprintf("%s: taxable sales %s, tax %s (orders %s, catering %s) at %s.", x["label"], watchMoney(x["totalTaxableCents"].(int64)), watchMoney(x["taxCents"].(int64)),
			watchMoney(x["orderTaxCents"].(int64)), watchMoney(x["cateringTaxCents"].(int64)), salestaxRateList(rs))
		if rc := x["refundsCents"].(int64); rc != 0 {
			text += fmt.Sprintf(" Refunds given: %s.", watchMoney(rc))
		}
		x["text"] = text
	}
	totals := M{}
	for _, k := range salestaxKeys {
		var n int64
		for _, x := range months {
			n += x[k].(int64)
		}
		totals[k] = n
	}
	totals["rates"] = all
	span := salestaxLabel(from) + " to " + salestaxLabel(to)
	if from == to {
		span = salestaxLabel(from)
	}
	return M{"from": from, "to": to, "rate": current, "serviceTaxed": s["catering_service_taxed"] == "1", "months": months, "totals": totals,
		"text": fmt.Sprintf("%s: taxable sales %s, tax collected %s (orders %s, catering %s).", span, watchMoney(totals["totalTaxableCents"].(int64)), watchMoney(totals["taxCents"].(int64)),
			watchMoney(totals["orderTaxCents"].(int64)), watchMoney(totals["cateringTaxCents"].(int64))),
		"note": "Paid orders after discounts, voids left out. Refunds are listed apart, as on the daily report; sales and tax are not reduced by them. Catering events count in the month of the event when sales tax is added to them, at the tax rate in effect on the event day."}, nil
}

func salestaxCSV(r M) string {
	m := func(v any) string { return dollars(v.(int64)) }
	row := func(name string, x M) string {
		rs := []string{}
		for _, v := range x["rates"].([]float64) {
			rs = append(rs, fmtJSNum(v)+"%")
		}
		return strings.Join([]string{name, itoa(x["orders"].(int64)), m(x["taxableCents"]), m(x["exemptCents"]), m(x["orderTaxCents"]), itoa(x["cateringEvents"].(int64)),
			m(x["cateringTaxableCents"]), m(x["cateringTaxCents"]), m(x["totalTaxableCents"]), m(x["taxCents"]), strings.Join(rs, " / "), itoa(x["refunds"].(int64)), m(x["refundsCents"])}, ",")
	}
	lines := []string{"Month,Orders,Taxable order sales,Non-taxable order sales,Tax on orders,Catering events,Taxable catering,Tax on catering,Taxable sales,Total tax,Tax rate,Refunds,Refunded"}
	for _, x := range r["months"].([]M) {
		lines = append(lines, row(str(x["month"]), x))
	}
	lines = append(lines, row("Total", r["totals"].(M)))
	return strings.Join(lines, "\n")
}

func (a *App) registerSalesTaxReport(rt *router) {
	rt.staff("GET /reports/sales-tax", "manager", func(c *C) error {
		from, to, err := salestaxMonths(c.Q("from"), c.Q("to"), opsToday(c))
		if err != nil {
			return err
		}
		r, err := c.salestaxReport(from, to)
		if err != nil {
			return err
		}
		if c.Q("format") == "csv" {
			c.W.Header().Set("Content-Type", "text/csv; charset=utf-8")
			c.W.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="sales-tax-%s-to-%s.csv"`, from, to))
			_, _ = c.W.Write([]byte(salestaxCSV(r)))
			return nil
		}
		return c.JSON(r)
	})
}
