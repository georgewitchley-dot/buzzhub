package server

// Port of taxfiling.js (round 58): the sales tax filing reminder. Settings sales_tax_filing ('off' default | 'monthly' |
// 'quarterly' | 'yearly') and sales_tax_due_day (default 20: the 20th of the month after the period ends; 1-28).
// Periods are named by key: monthly "2026-10", quarterly "2026-Q4", yearly "2026"; a period's tax is the total of the
// monthly sales tax report (salestax.go) for its months. Job "sales tax reminder": for the period that ended most
// recently, owners get a push 5 days before the due date and on the due date (up to 3 days late), each once per period
// (sales_tax_filings, migrations/0073), not once it is filed; tag salestax-<period>. Needs you: that period from 5 days
// before its due date, and any period owners were reminded about, until it is marked filed. GET
// /reports/sales-tax/periods, POST /reports/sales-tax/filed {period} (owners, audited salestax.filed), POST
// /reports/sales-tax/remind-check (owners) runs the reminder now.

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerTaxFiling) }

var (
	taxfilingMonthRE   = regexp.MustCompile(`^(\d{4})-(0[1-9]|1[0-2])$`)
	taxfilingQuarterRE = regexp.MustCompile(`^(\d{4})-Q([1-4])$`)
	taxfilingYearRE    = regexp.MustCompile(`^(\d{4})$`)
	taxfilingStep      = map[string]int{"monthly": 1, "quarterly": 3, "yearly": 12}
	taxfilingRecent    = map[string]int{"monthly": 6, "quarterly": 4, "yearly": 3}
)

const (
	taxfilingEarly = 5 // days before the due date the first reminder goes out (and the Needs you item starts)
	taxfilingLate  = 3 // the due-day reminder still goes out this many days late
)

type taxPeriod struct{ period, mode, from, to, label string }

// taxfilingUSD: $1,234.56
func taxfilingUSD(c int64) string {
	neg := c < 0
	if neg {
		c = -c
	}
	i := strconv.FormatInt(c/100, 10)
	var b strings.Builder
	for k, ch := range i {
		if k > 0 && (len(i)-k)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(ch)
	}
	s := fmt.Sprintf("$%s.%02d", b.String(), c%100)
	if neg {
		return "-" + s
	}
	return s
}

func taxfilingDayLabel(d string) string {
	m, _ := strconv.Atoi(d[5:7])
	day, _ := strconv.Atoi(d[8:10])
	return fmt.Sprintf("%s %d", salestaxMon[m-1], day)
}

func taxfilingDaysBetween(a, b string) int {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return int(tb.Sub(ta).Hours() / 24)
}

func salestaxLastDay(m string) string { return addDays(salestaxAddMonths(m, 1)+"-01", -1) }

func (c *C) taxfilingMode() string {
	v := c.S()["sales_tax_filing"]
	if _, ok := taxfilingStep[v]; ok {
		return v
	}
	return "off"
}

func (c *C) taxfilingDueDay() int {
	n := ownerNum(c.S()["sales_tax_due_day"])
	if n != n || n < 1 || n > 28 || n != float64(int(n)) {
		return 20
	}
	return int(n)
}

func taxfilingPeriodOf(mode, m string) string {
	switch mode {
	case "monthly":
		return m
	case "quarterly":
		mo, _ := strconv.Atoi(m[5:7])
		return fmt.Sprintf("%s-Q%d", m[:4], (mo+2)/3)
	}
	return m[:4]
}

// taxfilingInfo reads a period key back; ok=false when it isn't one.
func taxfilingInfo(k string) (taxPeriod, bool) {
	if r := taxfilingMonthRE.FindStringSubmatch(k); r != nil {
		mo, _ := strconv.Atoi(r[2])
		return taxPeriod{k, "monthly", k, k, salestaxMon[mo-1] + " " + r[1]}, true
	}
	if r := taxfilingQuarterRE.FindStringSubmatch(k); r != nil {
		q, _ := strconv.Atoi(r[2])
		return taxPeriod{k, "quarterly", fmt.Sprintf("%s-%02d", r[1], q*3-2), fmt.Sprintf("%s-%02d", r[1], q*3), salestaxMon[q*3-3] + "–" + salestaxMon[q*3-1] + " " + r[1]}, true
	}
	if r := taxfilingYearRE.FindStringSubmatch(k); r != nil {
		return taxPeriod{k, "yearly", r[1] + "-01", r[1] + "-12", r[1]}, true
	}
	return taxPeriod{}, false
}

func taxfilingDueOn(p taxPeriod, day int) string {
	return fmt.Sprintf("%s-%02d", salestaxAddMonths(p.to, 1), day)
}

func (c *C) taxfilingLastEnded(mode, today string) taxPeriod {
	p, _ := taxfilingInfo(taxfilingPeriodOf(mode, salestaxAddMonths(today[:7], -taxfilingStep[mode])))
	return p
}

func (c *C) taxfilingTax(p taxPeriod) (int64, error) {
	r, err := c.salestaxReport(p.from, p.to)
	if err != nil {
		return 0, err
	}
	return r["totals"].(M)["taxCents"].(int64), nil
}

func taxfilingDueText(p taxPeriod, due string, cents int64, today string) string {
	when := "is due " + taxfilingDayLabel(due)
	if today > due {
		when = "was due " + taxfilingDayLabel(due)
	} else if today == due {
		when = "is due today (" + taxfilingDayLabel(due) + ")"
	}
	return fmt.Sprintf("Sales tax for %s %s: %s collected.", p.label, when, taxfilingUSD(cents))
}

// taxfilingView is periodView(): one period as the periods list shows it.
func (c *C) taxfilingView(p taxPeriod, today string, day int) (M, error) {
	r, err := c.One(`SELECT * FROM sales_tax_filings WHERE period = ?`, p.period)
	if err != nil {
		return nil, err
	}
	due := taxfilingDueOn(p, day)
	to := salestaxLastDay(p.to)
	ended := to < today
	filed := r != nil && r["filed_at"] != nil
	var cents int64
	if filed && r["filed_tax_cents"] != nil {
		cents = i64(r["filed_tax_cents"])
	} else if cents, err = c.taxfilingTax(p); err != nil {
		return nil, err
	}
	status := "ready"
	switch {
	case filed:
		status = "filed"
	case !ended:
		status = "open"
	case today > due:
		status = "late"
	case today >= addDays(due, -taxfilingEarly):
		status = "due"
	}
	text := taxfilingDueText(p, due, cents, today)
	if filed {
		text = fmt.Sprintf("Sales tax for %s: %s collected. Marked as filed.", p.label, taxfilingUSD(cents))
	} else if !ended {
		text = fmt.Sprintf("Sales tax for %s so far: %s. It will be due %s.", p.label, taxfilingUSD(cents), taxfilingDayLabel(due))
	}
	var by, filedAt any
	early, dueAt := false, false
	if r != nil {
		filedAt = r["filed_at"]
		early, dueAt = r["early_at"] != nil, r["due_at"] != nil
		if r["filed_by"] != nil {
			if u, err := c.One(`SELECT name FROM users WHERE id = ?`, r["filed_by"]); err != nil {
				return nil, err
			} else if u != nil {
				by = u["name"]
			}
		}
	}
	return M{"period": p.period, "label": p.label, "from": p.from + "-01", "to": to, "dueOn": due, "dueLabel": taxfilingDayLabel(due), "daysLeft": taxfilingDaysBetween(today, due),
		"ended": ended, "taxCents": cents, "filed": filed, "filedAt": filedAt, "filedBy": by, "remindedEarly": early, "remindedDue": dueAt, "status": status, "text": text}, nil
}

func (c *C) taxfilingPeriods() (M, error) {
	mode, day, today := c.taxfilingMode(), c.taxfilingDueDay(), opsToday(c)
	if mode == "off" {
		return M{"filing": mode, "dueDay": day, "periods": []M{}, "next": nil, "text": "Filing reminders are off."}, nil
	}
	periods := []M{}
	m := today[:7]
	for i := 0; i < taxfilingRecent[mode]; i++ {
		p, _ := taxfilingInfo(taxfilingPeriodOf(mode, m))
		v, err := c.taxfilingView(p, today, day)
		if err != nil {
			return nil, err
		}
		periods = append(periods, v)
		m = salestaxAddMonths(m, -taxfilingStep[mode])
	}
	next := periods[0]
	if periods[1]["filed"] != true {
		next = periods[1]
	}
	return M{"filing": mode, "dueDay": day, "periods": periods, "next": next, "text": next["text"]}, nil
}

// taxfilingSweep is salesTaxRemindSweep(): reminds owners about the period that ended most recently.
func (c *C) taxfilingSweep() ([]M, error) {
	out := []M{}
	mode := c.taxfilingMode()
	if mode == "off" {
		return out, nil
	}
	today := opsToday(c)
	p := c.taxfilingLastEnded(mode, today)
	due := taxfilingDueOn(p, c.taxfilingDueDay())
	r, err := c.One(`SELECT * FROM sales_tax_filings WHERE period = ?`, p.period)
	if err != nil {
		return nil, err
	}
	if r != nil && r["filed_at"] != nil {
		return out, nil
	}
	which := ""
	if today >= addDays(due, -taxfilingEarly) && today < due {
		which = "early"
	} else if today >= due && today <= addDays(due, taxfilingLate) {
		which = "due"
	}
	if which == "" || (r != nil && r[which+"_at"] != nil) {
		return out, nil
	}
	cents, err := c.taxfilingTax(p)
	if err != nil {
		return nil, err
	}
	text := taxfilingDueText(p, due, cents, today)
	if _, err := c.Run(`INSERT INTO sales_tax_filings (period, `+which+`_at) VALUES (?, datetime('now')) ON CONFLICT (period) DO UPDATE SET `+which+`_at = excluded.`+which+`_at`, p.period); err != nil {
		return nil, err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": c.S()["business_name"] + ": sales tax due", "body": text + " Mark it as filed on the Sales tax page once it is done.",
		"tag": "salestax-" + p.period, "url": "/sales-tax"}, 0)
	return append(out, M{"period": p.period, "label": p.label, "reminder": which, "dueOn": due, "taxCents": cents, "text": text}), nil
}

// taxfilingDue is salesTaxDue(): Needs you items, from 5 days before the due date until marked filed.
func (c *C) taxfilingDue() ([]M, error) {
	out := []M{}
	mode := c.taxfilingMode()
	if mode == "off" {
		return out, nil
	}
	today := opsToday(c)
	rows, err := c.All(`SELECT period FROM sales_tax_filings WHERE filed_at IS NULL AND (early_at IS NOT NULL OR due_at IS NOT NULL) ORDER BY period`)
	if err != nil {
		return nil, err
	}
	keys := []string{}
	for _, r := range rows {
		keys = append(keys, str(r["period"]))
	}
	day := c.taxfilingDueDay()
	p := c.taxfilingLastEnded(mode, today)
	in := false
	for _, k := range keys {
		in = in || k == p.period
	}
	if !in && today >= addDays(taxfilingDueOn(p, day), -taxfilingEarly) {
		r, err := c.One(`SELECT filed_at FROM sales_tax_filings WHERE period = ?`, p.period)
		if err != nil {
			return nil, err
		}
		if r == nil || r["filed_at"] == nil {
			keys = append(keys, p.period)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		x, ok := taxfilingInfo(k)
		if !ok {
			continue
		}
		due := taxfilingDueOn(x, day)
		title := fmt.Sprintf("Sales tax for %s is due %s", x.label, taxfilingDayLabel(due))
		if today > due {
			title = fmt.Sprintf("Sales tax for %s was due %s", x.label, taxfilingDayLabel(due))
		} else if today == due {
			title = fmt.Sprintf("Sales tax for %s is due today", x.label)
		}
		cents, err := c.taxfilingTax(x)
		if err != nil {
			return nil, err
		}
		out = append(out, M{"period": k, "label": x.label, "dueOn": due, "late": today > due, "title": title,
			"text": taxfilingUSD(cents) + " collected. File it, then mark it as filed on the Sales tax page."})
	}
	return out, nil
}

func (a *App) registerTaxFiling(rt *router) {
	rt.staff("GET /reports/sales-tax/periods", "manager", func(c *C) error {
		r, err := c.taxfilingPeriods()
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	filedBody := valid.Object(map[string]valid.Schema{"period": valid.String().Max(10)})
	rt.staff("POST /reports/sales-tax/filed", "owner", func(c *C) error {
		b, err := c.Body(filedBody)
		if err != nil {
			return err
		}
		p, ok := taxfilingInfo(str(b["period"]))
		if !ok {
			return bad("Pick a filing period, like 2026-10, 2026-Q4 or 2026")
		}
		today := opsToday(c)
		if salestaxLastDay(p.to) >= today {
			return conflict(p.label + " isn't over yet, so it can't be filed.")
		}
		r, err := c.One(`SELECT filed_at FROM sales_tax_filings WHERE period = ?`, p.period)
		if err != nil {
			return err
		}
		if r != nil && r["filed_at"] != nil {
			return conflict("Sales tax for " + p.label + " is already marked as filed.")
		}
		cents, err := c.taxfilingTax(p)
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO sales_tax_filings (period, filed_at, filed_by, filed_tax_cents) VALUES (?, datetime('now'), ?, ?)
      ON CONFLICT (period) DO UPDATE SET filed_at = excluded.filed_at, filed_by = excluded.filed_by, filed_tax_cents = excluded.filed_tax_cents`, p.period, c.U.ID, cents); err != nil {
			return err
		}
		if err := c.Audit("salestax.filed", fmt.Sprintf("%s: marked as filed, %s collected", p.label, taxfilingUSD(cents))); err != nil {
			return err
		}
		v, err := c.taxfilingView(p, today, c.taxfilingDueDay())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /reports/sales-tax/remind-check", "owner", func(c *C) error {
		list, err := c.taxfilingSweep()
		if err != nil {
			return err
		}
		return c.JSON(M{"filing": c.taxfilingMode(), "dueDay": c.taxfilingDueDay(), "reminded": list})
	})
	a.every("sales tax reminder", time.Hour, func(c *C) error {
		_, err := c.taxfilingSweep()
		return err
	})
}
