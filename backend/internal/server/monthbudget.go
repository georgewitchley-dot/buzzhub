package server

// Port of monthbudget.js (round 63, migrations/0090): monthly dollar budgets per spending type (monthly_budgets, the
// same every month). Spending types are every category of supplier bills, paid-outs and recurring bills
// (monthbudgetCats order). Spent in a month = supplier bills not void by bill date + paid-outs by the local day they
// were taken (no category counts as "other") + recurring bill payments by the day paid + petty cash spends by the day
// spent (round 64, pettycash.go; pettyCents).
// GET /budgets/monthly?month=YYYY-MM (managers, owners, accountants), PUT /budgets/monthly (owner, audited
// budget.monthly). Job "monthly budget alerts" (key monthly-budget): one push to the owners per type at 80% and again
// at 100% this month (tag budget:month:<YYYY-MM>:<type>:<80|100>, kept in budget_alerts). Needs you
// budget-over-<type> (soon, store/suppliers) while a type is at or over its budget this month. POST
// /budgets/monthly/check (owner) runs the alerts now ({sent}).

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerMonthBudget) }

var monthbudgetCats = []string{"food", "drinks", "supplies", "equipment", "repairs", "rent", "utilities", "services", "delivery", "tips", "loan", "lease",
	"insurance", "subscription", "tax", "other"}

const monthbudgetMax = 100000000

var monthbudgetMonthRe = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

func monthbudgetLabel(k string) string { return strings.ToUpper(k[:1]) + k[1:] }
func monthbudgetMoney(c int64) string  { return "$" + dollars(c) }
func monthbudgetIs(k string) bool {
	for _, x := range monthbudgetCats {
		if x == k {
			return true
		}
	}
	return false
}
func monthbudgetCat(c any) string {
	if s := str(c); monthbudgetIs(s) {
		return s
	}
	return "other"
}
func monthbudgetDim(ym string) int {
	t, _ := time.Parse("2006-01", ym)
	return t.AddDate(0, 1, -1).Day()
}
func monthbudgetName(ym string) string {
	t, _ := time.Parse("2006-01", ym)
	return fmt.Sprintf("%s %s", t.Month().String(), ym[:4])
}

type monthbudgetSpend struct{ bills, paidOuts, recurring, petty int64 }

// monthbudgetSpendIn: the month's spending per type.
func (c *C) monthbudgetSpendIn(ym string) (map[string]*monthbudgetSpend, error) {
	first, last := ym+"-01", fmt.Sprintf("%s-%02d", ym, monthbudgetDim(ym))
	out := map[string]*monthbudgetSpend{}
	add := func(cat any, part int, cents int64) {
		k := monthbudgetCat(cat)
		if out[k] == nil {
			out[k] = &monthbudgetSpend{}
		}
		switch part {
		case 0:
			out[k].bills += cents
		case 1:
			out[k].paidOuts += cents
		case 2:
			out[k].recurring += cents
		default:
			out[k].petty += cents
		}
	}
	rows, err := c.All(`SELECT category, SUM(amount_cents) c FROM supplier_bills WHERE status <> 'void' AND bill_date >= ? AND bill_date <= ? GROUP BY category`, first, last)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		add(r["category"], 0, i64(r["c"]))
	}
	tz := opsTZ(c)
	start, _ := opsDayBounds(first, tz)
	_, end := opsDayBounds(last, tz)
	rows, err = c.All(`SELECT p.category, SUM(m.amount_cents) c FROM cash_moves m LEFT JOIN paidout_info p ON p.move_id = m.id WHERE m.kind = 'out' AND m.at COLLATE "C" >= ? AND m.at COLLATE "C" < ? GROUP BY p.category`, start, end)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		add(r["category"], 1, i64(r["c"]))
	}
	rows, err = c.All(`SELECT b.category, SUM(p.amount_cents) c FROM recurring_paid p LEFT JOIN recurring_bills b ON b.id = p.bill_id WHERE p.paid_on >= ? AND p.paid_on <= ? GROUP BY b.category`, first, last)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		add(r["category"], 2, i64(r["c"]))
	}
	rows, err = c.All(`SELECT category, SUM(amount_cents) c FROM petty_cash WHERE kind = 'spend' AND day >= ? AND day <= ? GROUP BY category`, first, last)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		add(r["category"], 3, i64(r["c"]))
	}
	return out, nil
}

func (c *C) monthbudgetSet() (map[string]int64, error) {
	rows, err := c.All(`SELECT category, amount_cents FROM monthly_budgets`)
	if err != nil {
		return nil, err
	}
	out := map[string]int64{}
	for _, r := range rows {
		if k := str(r["category"]); monthbudgetIs(k) {
			out[k] = i64(r["amount_cents"])
		}
	}
	return out, nil
}

type monthbudgetRow struct {
	key, label, status string
	budget             *int64
	spent, projected   int64
	pct                float64
	out                M
}

// monthbudgetView is monthView(ym, today).
func (c *C) monthbudgetView(ym, today string) (M, []monthbudgetRow, error) {
	cur := today[:7]
	days := monthbudgetDim(ym)
	gone := 0
	if ym == cur {
		var d int
		fmt.Sscanf(today[8:10], "%d", &d)
		gone = d
	} else if ym < cur {
		gone = days
	}
	bud, err := c.monthbudgetSet()
	if err != nil {
		return nil, nil, err
	}
	sp, err := c.monthbudgetSpendIn(ym)
	if err != nil {
		return nil, nil, err
	}
	rows := []monthbudgetRow{}
	cats := []M{}
	var budget, bSpent, allSpent, allProj int64
	withB := 0
	for _, k := range monthbudgetCats {
		b, hasB := bud[k]
		s := sp[k]
		if !hasB && s == nil {
			continue
		}
		if s == nil {
			s = &monthbudgetSpend{}
		}
		spent := s.bills + s.paidOuts + s.recurring + s.petty
		projected := spent
		if ym == cur {
			projected = roundJS(float64(spent*int64(days)) / float64(gone))
		}
		x := monthbudgetRow{key: k, label: monthbudgetLabel(k), spent: spent, projected: projected, status: "none"}
		var budgetV, pctV, leftV any
		if hasB {
			bb := b
			x.budget = &bb
			x.pct = ledgerR1(float64(spent) / float64(b) * 100)
			budgetV, pctV, leftV = b, x.pct, b-spent
			switch {
			case spent >= b:
				x.status = "over"
			case spent*100 >= b*80:
				x.status = "near"
			default:
				x.status = "ok"
			}
			withB++
			budget += b
			bSpent += spent
		}
		allSpent += spent
		allProj += projected
		x.out = M{"key": k, "label": x.label, "budgetCents": budgetV, "spentCents": spent, "billsCents": s.bills, "paidOutsCents": s.paidOuts, "recurringCents": s.recurring, "pettyCents": s.petty,
			"pct": pctV, "leftCents": leftV, "projectedCents": projected, "projectedOver": hasB && projected > b, "status": x.status}
		rows = append(rows, x)
		cats = append(cats, x.out)
	}
	var tPct, tLeft any
	if budget != 0 {
		tPct = ledgerR1(float64(bSpent) / float64(budget) * 100)
	}
	if withB > 0 {
		tLeft = budget - bSpent
	}
	all := []M{}
	for _, k := range monthbudgetCats {
		var v any
		if b, ok := bud[k]; ok {
			v = b
		}
		all = append(all, M{"key": k, "label": monthbudgetLabel(k), "budgetCents": v})
	}
	return M{"month": ym, "monthName": monthbudgetName(ym), "current": ym == cur, "today": today, "daysInMonth": days, "daysGone": gone, "categories": cats,
		"totals":        M{"budgetCents": budget, "spentCents": allSpent, "budgetedSpentCents": bSpent, "pct": tPct, "leftCents": tLeft, "projectedCents": allProj},
		"allCategories": all}, rows, nil
}

// monthbudgetOver is budgetsOver(): the Needs you items for types at or over their budget this month.
func (c *C) monthbudgetOver() ([]M, error) {
	today := opsToday(c)
	_, rows, err := c.monthbudgetView(today[:7], today)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, x := range rows {
		if x.status != "over" {
			continue
		}
		out = append(out, M{"key": x.key, "label": x.label, "pct": x.pct,
			"title":  fmt.Sprintf("%s spending is at %s%% of this month's budget", x.label, fmtJSNum(x.pct)),
			"detail": fmt.Sprintf("%s spent of the %s budget for %s. See Supplier bills, Monthly budgets.", monthbudgetMoney(x.spent), monthbudgetMoney(*x.budget), monthbudgetName(today[:7]))})
	}
	return out, nil
}

// monthbudgetAlerts is monthBudgetAlerts(): one push per type and level (80%, 100%) per month.
func (c *C) monthbudgetAlerts() (int, error) {
	today := opsToday(c)
	ym := today[:7]
	_, rows, err := c.monthbudgetView(ym, today)
	if err != nil {
		return 0, err
	}
	sent := 0
	biz := c.S()["business_name"]
	for _, x := range rows {
		if x.status != "near" && x.status != "over" {
			continue
		}
		key := func(lvl int) string { return fmt.Sprintf("budget:month:%s:%s:%d", ym, x.key, lvl) }
		ins := func(lvl int) (bool, error) {
			r, err := c.Run(`INSERT INTO budget_alerts (key, at) VALUES (?,?) ON CONFLICT DO NOTHING`, key(lvl), store.Now())
			if err != nil {
				return false, err
			}
			return r.Changes > 0, nil
		}
		new80, err := ins(80)
		if err != nil {
			return 0, err
		}
		new100 := false
		if x.status == "over" {
			if new100, err = ins(100); err != nil {
				return 0, err
			}
		}
		lvl := 0
		if new100 {
			lvl = 100
		} else if x.status == "near" && new80 {
			lvl = 80
		}
		if lvl == 0 {
			continue
		}
		sent++
		title := fmt.Sprintf("%s: %s spending is at %s%% of this month's budget", biz, x.label, fmtJSNum(x.pct))
		if lvl == 100 {
			title = fmt.Sprintf("%s: %s spending is over this month's budget", biz, x.label)
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": title,
			"body": fmt.Sprintf("%s spent of the %s budget for %s.", monthbudgetMoney(x.spent), monthbudgetMoney(*x.budget), monthbudgetName(ym)), "tag": fmt.Sprintf("budget:month:%s:%s:%d", ym, x.key, lvl), "url": "/supplier-bills"}, 0)
	}
	return sent, nil
}

func (a *App) registerMonthBudget(rt *router) {
	rt.staff("GET /budgets/monthly", "manager", func(c *C) error {
		today := opsToday(c)
		ym := today[:7]
		if q, ok := c.R.URL.Query()["month"]; ok {
			v := ""
			if len(q) > 0 {
				v = q[0]
			}
			if len(q) != 1 || !monthbudgetMonthRe.MatchString(v) || v < "2000-01" || v > "2100-12" {
				return bad("Pick a month like 2026-01")
			}
			ym = v
		}
		v, _, err := c.monthbudgetView(ym, today)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("PUT /budgets/monthly", "owner", func(c *C) error {
		b, ok := c.Raw().(map[string]any)
		if !ok || len(b) == 0 {
			return bad("Nothing to change")
		}
		unknown := []string{}
		for k := range b {
			if !monthbudgetIs(k) {
				unknown = append(unknown, k)
			}
		}
		if len(unknown) > 0 {
			sort.Strings(unknown)
			return bad("There is no spending type called " + unknown[0])
		}
		ch := []string{}
		for _, k := range monthbudgetCats {
			if _, ok := b[k]; ok {
				ch = append(ch, k)
			}
		}
		for _, k := range ch {
			v := b[k]
			if v == nil {
				continue
			}
			f, isNum := v.(float64)
			if !isNum || f != math.Trunc(f) || f < 1 || f > monthbudgetMax {
				return bad(fmt.Sprintf("Give %s an amount from $0.01 to $1,000,000, or leave it empty to remove it", monthbudgetLabel(k)))
			}
		}
		parts := []string{}
		for _, k := range ch {
			if b[k] == nil {
				if _, err := c.Run(`DELETE FROM monthly_budgets WHERE category = ?`, k); err != nil {
					return err
				}
				parts = append(parts, monthbudgetLabel(k)+" removed")
				continue
			}
			n := int64(b[k].(float64))
			if _, err := c.Run(`INSERT INTO monthly_budgets (category, amount_cents, updated_by, updated_at) VALUES (?,?,?,?) ON CONFLICT(category) DO UPDATE SET amount_cents = excluded.amount_cents, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
				k, n, c.U.ID, store.Now()); err != nil {
				return err
			}
			parts = append(parts, monthbudgetLabel(k)+" "+monthbudgetMoney(n))
		}
		if err := c.Audit("budget.monthly", strings.Join(parts, ", ")); err != nil {
			return err
		}
		c.Notify("bills")
		today := opsToday(c)
		v, _, err := c.monthbudgetView(today[:7], today)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	// run the alerts now (this location), like the hourly job does
	rt.staff("POST /budgets/monthly/check", "owner", func(c *C) error {
		n, err := c.monthbudgetAlerts()
		if err != nil {
			return err
		}
		return c.JSON(M{"sent": n})
	})
	a.every("monthly budget alerts", time.Hour, func(c *C) error { _, err := c.monthbudgetAlerts(); return err })
}
