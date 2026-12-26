package server

// Port of pnl.js (round 64, lane B): profit and loss by month, cash basis, beside the month before.
// GET /books/pnl?month=YYYY-MM and GET /books/pnl.csv (managers, owners; accountants via both allowlist files).
// Sales: paid orders after discounts (no tax, tips or fees) - the sales part of refunds + invoice payments without
// their tax + catering hold payments less catering refunds. Cost of goods: food, drinks and supplies spending
// (monthbudgetSpendIn). Labor: payroll wages (regular, overtime, holiday pay). Other expenses: every other spending
// type except tips. Lines: gross profit, prime cost, other expenses, net profit; each with last month, change and
// % of sales. partial: true for the current month.

import (
	"math"
	"regexp"
	"strings"
)

func init() { modules = append(modules, (*App).registerPnl) }

var pnlMonthRe = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)
var pnlCogs = []string{"food", "drinks", "supplies"}

type pnlNums struct {
	orders, refunds, invoices, catering, labor int64
	spent                                      map[string]*monthbudgetSpend
	hours, overtime                            any
	noRate                                     []string
}

func (n *pnlNums) of(k string) int64 {
	if s := n.spent[k]; s != nil {
		return s.bills + s.paidOuts + s.recurring + s.petty
	}
	return 0
}

func pnlR1(x float64) float64 { return float64(roundJS(x*10)) / 10 }
func pnlPct(c, s int64) any {
	if s > 0 {
		return pnlR1(float64(c) / float64(s) * 100)
	}
	return nil
}

func (c *C) pnlMonth(m string) (*pnlNums, error) {
	a, z := m+"-01", salestaxLastDay(m)
	lo, hi := addDays(a, -1), addDays(z, 2)
	n := &pnlNums{}
	var err error
	if n.orders, err = c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders
    WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? AND localdate(paid_at) BETWEEN ? AND ?`, lo, hi, a, z); err != nil {
		return nil, err
	}
	rf, err := c.All(`SELECT r.amount_cents amt, o.subtotal_cents sub, o.discount_cents disc, o.total_cents total FROM refunds r LEFT JOIN orders o ON o.id = r.order_id
    WHERE r.at >= ? AND r.at < ? AND localdate(r.at) BETWEEN ? AND ? ORDER BY r.id`, lo, hi, a, z)
	if err != nil {
		return nil, err
	}
	for _, r := range rf {
		if total := f64(r["total"]); total > 0 {
			n.refunds += roundJS(f64(r["amt"]) * (f64(r["sub"]) - f64(r["disc"])) / total)
		}
	}
	pays, err := c.All(`SELECT invoice_id, amount_cents FROM invoice_payments WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ? ORDER BY id`, lo, hi, a, z)
	if err != nil {
		return nil, err
	}
	tot := map[int64]M{}
	for _, p := range pays {
		id := i64(p["invoice_id"])
		t, seen := tot[id]
		if !seen {
			inv, err := c.One(`SELECT * FROM invoices WHERE id = ?`, id)
			if err != nil {
				return nil, err
			}
			if inv != nil {
				if t, err = c.clubInvoiceTotals(inv); err != nil {
					return nil, err
				}
			}
			tot[id] = t
		}
		amt := i64(p["amount_cents"])
		if t != nil && i64(t["totalCents"]) > 0 {
			tc := i64(t["totalCents"])
			n.invoices += roundJS(float64(amt) * float64(tc-i64(t["taxCents"])) / float64(tc))
		} else {
			n.invoices += amt
		}
	}
	cp, err := c.N(`SELECT COALESCE(SUM(amount_cents),0) c FROM catering_hold_payments WHERE paid_on >= ? AND paid_on <= ?`, a, z)
	if err != nil {
		return nil, err
	}
	cr, err := c.N(`SELECT COALESCE(SUM(amount_cents),0) c FROM catering_hold_refunds WHERE refunded_on >= ? AND refunded_on <= ?`, a, z)
	if err != nil {
		return nil, err
	}
	n.catering = cp - cr
	if n.spent, err = c.monthbudgetSpendIn(m); err != nil {
		return nil, err
	}
	p, err := c.backPayroll(a, z)
	if err != nil {
		return nil, err
	}
	n.noRate = []string{}
	for _, x := range p["people"].([]M) {
		n.labor += i64(x["regularPayCents"]) + i64(x["overtimePayCents"]) + i64(x["premiumPayCents"])
		if !(i64(x["rateCents"]) > 0) && f64(x["regular"])+f64(x["overtime"]) > 0 {
			n.noRate = append(n.noRate, str(x["name"]))
		}
	}
	t := p["totals"].(M)
	n.hours, n.overtime = t["hours"], t["overtime"]
	return n, nil
}

// pnlView is pnlView(m, today).
func (c *C) pnlView(m, today string) (M, error) {
	pm := salestaxAddMonths(m, -1)
	cur, err := c.pnlMonth(m)
	if err != nil {
		return nil, err
	}
	prev, err := c.pnlMonth(pm)
	if err != nil {
		return nil, err
	}
	lines := []M{}
	add := func(key, label, group, kind string, a, b int64) {
		lines = append(lines, M{"key": key, "label": label, "group": group, "kind": kind, "cents": a, "prevCents": b})
	}
	sales := func(x *pnlNums) int64 { return x.orders - x.refunds + x.invoices + x.catering }
	cogs := func(x *pnlNums) int64 {
		var t int64
		for _, k := range pnlCogs {
			t += x.of(k)
		}
		return t
	}
	s0, s1 := sales(cur), sales(prev)
	g0, g1 := cogs(cur), cogs(prev)
	add("orders", "Sales (orders after discounts)", "sales", "income", cur.orders, prev.orders)
	add("refunds", "Refunds", "sales", "income", -cur.refunds, -prev.refunds)
	add("invoices", "Invoice payments (before tax)", "sales", "income", cur.invoices, prev.invoices)
	add("catering", "Catering payments (less refunds)", "sales", "income", cur.catering, prev.catering)
	add("sales", "Net sales", "sales", "total", s0, s1)
	for _, k := range pnlCogs {
		add("cogs-"+k, monthbudgetLabel(k), "cogs", "cost", cur.of(k), prev.of(k))
	}
	add("cogs", "Cost of goods", "cogs", "total", g0, g1)
	add("grossProfit", "Gross profit", "result", "total", s0-g0, s1-g1)
	add("labor", "Labor (wages with overtime)", "labor", "cost", cur.labor, prev.labor)
	add("primeCost", "Prime cost (cost of goods + labor)", "result", "total", g0+cur.labor, g1+prev.labor)
	var o0, o1 int64
	for _, k := range monthbudgetCats {
		if k == "food" || k == "drinks" || k == "supplies" || k == "tips" || (cur.of(k) == 0 && prev.of(k) == 0) {
			continue
		}
		add("other-"+k, monthbudgetLabel(k), "other", "cost", cur.of(k), prev.of(k))
		o0 += cur.of(k)
		o1 += prev.of(k)
	}
	add("otherTotal", "Other expenses", "other", "total", o0, o1)
	add("net", "Net profit", "result", "total", s0-g0-cur.labor-o0, s1-g1-prev.labor-o1)
	for _, l := range lines {
		a, b := i64(l["cents"]), i64(l["prevCents"])
		l["changeCents"] = a - b
		if b != 0 {
			l["changePct"] = pnlR1(float64(a-b) / math.Abs(float64(b)) * 100)
		} else {
			l["changePct"] = nil
		}
		l["pctOfSales"] = pnlPct(a, s0)
		l["prevPctOfSales"] = pnlPct(b, s1)
	}
	partial := m == today[:7]
	note := "Cash basis: sales are the money that came in during the month (paid orders after discounts, invoice and catering payments) less refunds, without tax and tips. Costs are supplier bills by bill date, paid-outs by the day taken, recurring bill payments by the day paid and petty cash spends by the day spent; labor is wages for the hours worked, overtime and holiday pay included, without tips."
	if partial {
		note += " " + monthbudgetName(m) + " is not over yet, so it counts up to today."
	}
	return M{"month": m, "label": monthbudgetName(m), "prevMonth": pm, "prevLabel": monthbudgetName(pm), "from": m + "-01", "to": salestaxLastDay(m), "today": today,
		"partial": partial, "basis": "cash", "business": c.S()["business_name"], "lines": lines, "salesCents": s0, "netCents": lines[len(lines)-1]["cents"],
		"primeCostPct": pnlPct(g0+cur.labor, s0), "hours": cur.hours, "overtimeHours": cur.overtime, "noRate": cur.noRate, "note": note}, nil
}

func pnlCell(v string) string {
	if v != "" && strings.ContainsAny(v[:1], "=+-@") {
		return "'" + v
	}
	if strings.ContainsAny(v, "\",\n") {
		return `"` + strings.ReplaceAll(v, `"`, `""`) + `"`
	}
	return v
}

func pnlPctCell(x any) string {
	if f, ok := x.(float64); ok {
		return fmtJSNum(f)
	}
	return ""
}

func pnlCSV(v M) string {
	rows := []string{strings.Join([]string{"Line", pnlCell(str(v["label"])), pnlCell(str(v["prevLabel"])), "Change", "Change %", "% of sales"}, ",")}
	for _, l := range v["lines"].([]M) {
		rows = append(rows, strings.Join([]string{pnlCell(str(l["label"])), dollars(i64(l["cents"])), dollars(i64(l["prevCents"])), dollars(i64(l["changeCents"])), pnlPctCell(l["changePct"]), pnlPctCell(l["pctOfSales"])}, ","))
	}
	return strings.Join(rows, "\n")
}

func (c *C) pnlMonthArg(today string) (string, error) {
	q := c.Q("month")
	if q == "" {
		return today[:7], nil
	}
	if !pnlMonthRe.MatchString(q) || q < "2000-01" {
		return "", bad("Pick a month like 2026-01")
	}
	if q > today[:7] {
		return "", bad("That month has not started yet.")
	}
	return q, nil
}

func (a *App) registerPnl(rt *router) {
	rt.staff("GET /books/pnl", "manager", func(c *C) error {
		today := opsToday(c)
		m, err := c.pnlMonthArg(today)
		if err != nil {
			return err
		}
		v, err := c.pnlView(m, today)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("GET /books/pnl.csv", "manager", func(c *C) error {
		today := opsToday(c)
		m, err := c.pnlMonthArg(today)
		if err != nil {
			return err
		}
		v, err := c.pnlView(m, today)
		if err != nil {
			return err
		}
		c.W.Header().Set("Content-Type", "text/csv; charset=utf-8")
		c.W.Header().Set("Content-Disposition", `attachment; filename="profit-and-loss-`+m+`.csv"`)
		_, err = c.W.Write([]byte(pnlCSV(v)))
		return err
	})
}
