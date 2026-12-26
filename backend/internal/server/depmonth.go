package server

// Port of depmonth.js (round 63): the month view of bank deposits and marking a month reconciled. Bank deposit
// matching itself is house.go (GET /deposits).
//   - GET /deposits/month?month=YYYY-MM (owner; accountants read it): per source (cash, card, app) what was sold on the
//     month's business days (up to yesterday while the month runs), what was deposited for them, the expected fees,
//     the difference, the days with sales and no deposit for that source (uncovered), and a status.
//     A deposit whose sales days span two months is split by its share of covered days (Oct 30 to Nov 2 counts 2/4 in
//     each month); the shares are rounded so the parts always add up to the deposit.
//   - POST /deposits/month/reconcile {month, note?} (owner; the month must be over; audited deposit.reconcile);
//     DELETE /deposits/month/reconcile?month= undoes it (refused while the month is closed; deposit.unreconcile).
//   - Needs you dep-uncovered (depositsUncovered): card or app sales 5 to 30 days ago with no deposit covering that
//     day, once the business records deposits at all.

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerDepMonth) }

var depmonthSources = []string{"cash", "card", "app"}
var depmonthLabels = map[string]string{"cash": "Cash", "card": "Card", "app": "Payment apps"}

func depmonthShortDay(d string) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	return t.Format("Jan") + " " + strconv.Itoa(t.Day())
}

func depmonthPlural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

func depmonthEnd(m string) string {
	t, _ := time.Parse("2006-01", m)
	return t.AddDate(0, 1, -1).Format("2006-01-02")
}

func depmonthLast(c *C) string {
	t, _ := time.Parse("2006-01-02", opsToday(c))
	t = time.Date(t.Year(), t.Month(), 1, 12, 0, 0, 0, time.UTC)
	return t.AddDate(0, -1, 0).Format("2006-01")
}

func depmonthDaysIncl(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return int64(math.Round(tb.Sub(ta).Hours()/24)) + 1
}

type depmonthDay struct {
	date string
	by   map[string]int64
}

func (c *C) depmonthDaysBySource(from, to string) ([]depmonthDay, error) {
	days, err := c.houseDailyBooks(from, to)
	if err != nil {
		return nil, err
	}
	out := []depmonthDay{}
	for _, d := range days {
		by := map[string]int64{"cash": 0, "card": 0, "app": 0}
		for _, m := range d.Order {
			by[houseSrcOf(m)] += d.ByMethod[m]
		}
		out = append(out, depmonthDay{d.Date, by})
	}
	return out, nil
}

func depmonthCovers(deps []store.Row, src, day string) bool {
	for _, x := range deps {
		if str(x["source"]) == src && str(x["cover_from"]) <= day && str(x["cover_to"]) >= day {
			return true
		}
	}
	return false
}

// depmonthInUse: the business has recorded at least one bank deposit.
func (c *C) depmonthInUse() (bool, error) {
	r, err := c.One(`SELECT 1 x FROM bank_deposits LIMIT 1`)
	return r != nil, err
}

// depmonthUncovered: days with sales for a source and no deposit covering them.
func (c *C) depmonthUncovered(from, to string, sources []string) ([]M, error) {
	out := []M{}
	if to < from {
		return out, nil
	}
	deps, err := c.All(`SELECT source, cover_from, cover_to FROM bank_deposits WHERE cover_to >= ? AND cover_from <= ?`, from, to)
	if err != nil {
		return nil, err
	}
	days, err := c.depmonthDaysBySource(from, to)
	if err != nil {
		return nil, err
	}
	for _, d := range days {
		for _, s := range sources {
			if d.by[s] > 0 && !depmonthCovers(deps, s, d.date) {
				out = append(out, M{"date": d.date, "source": s, "cents": d.by[s]})
			}
		}
	}
	return out, nil
}

func (c *C) depmonthClosed(m string) (bool, error) {
	return c.monthcloseIsClosed(m)
}

// depmonthView is depMonthView(month): GET /deposits/month.
func (c *C) depmonthView(month string) (M, error) {
	today := opsToday(c)
	from, end := month+"-01", depmonthEnd(month)
	over := month < today[:7]
	to := end
	if !over {
		to = addDays(today, -1)
	}
	days := []depmonthDay{}
	var err error
	if to >= from {
		if days, err = c.depmonthDaysBySource(from, to); err != nil {
			return nil, err
		}
	}
	expected := map[string]int64{"cash": 0, "card": 0, "app": 0}
	for _, d := range days {
		for _, s := range depmonthSources {
			expected[s] += d.by[s]
		}
	}
	if to >= from {
		tips, err := c.N(`SELECT COALESCE(SUM(cents),0) c FROM tip_payouts WHERE method = 'cash' AND period_to BETWEEN ? AND ?`, from, to)
		if err != nil {
			return nil, err
		}
		expected["cash"] -= tips
	}
	s := c.S()
	feePct := map[string]float64{"cash": 0, "card": deskFeeRate(s, "card", 2.6), "app": deskFeeRate(s, "venmo", 1.9)}
	deps, err := c.All(`SELECT * FROM bank_deposits WHERE cover_to >= ? AND cover_from <= ? ORDER BY deposit_date, id`, from, end)
	if err != nil {
		return nil, err
	}
	deposited := map[string]int64{"cash": 0, "card": 0, "app": 0}
	depList := []M{}
	for _, x := range deps {
		cf, ct := str(x["cover_from"]), str(x["cover_to"])
		n := depmonthDaysIncl(cf, ct)
		var before int64
		if cf < from {
			before = depmonthDaysIncl(cf, addDays(from, -1))
		}
		a, b := cf, ct
		if a < from {
			a = from
		}
		if b > end {
			b = end
		}
		in := depmonthDaysIncl(a, b)
		amt := i64(x["amount_cents"])
		share := roundJS(float64(amt*(before+in))/float64(n)) - roundJS(float64(amt*before)/float64(n))
		deposited[str(x["source"])] += share
		depList = append(depList, M{"id": x["id"], "source": x["source"], "amountCents": amt, "depositDate": x["deposit_date"], "coverFrom": cf, "coverTo": ct,
			"reference": orNil(x["reference"]), "coveredDays": n, "daysInMonth": in, "monthCents": share, "split": in < n})
	}
	uncovered := []M{}
	for _, d := range days {
		for _, src := range depmonthSources {
			if d.by[src] > 0 && !depmonthCovers(deps, src, d.date) {
				uncovered = append(uncovered, M{"date": d.date, "source": src, "cents": d.by[src]})
			}
		}
	}
	sources := []M{}
	var tEx, tDep, tFee, tDiff, tUn int64
	off := []string{}
	for _, src := range depmonthSources {
		ex := expected[src]
		fees := roundJS(float64(ex) * feePct[src] / 100)
		df := deposited[src] - ex
		un := df + fees
		tol := roundJS(float64(ex) * 0.01)
		if tol < 500 {
			tol = 500
		}
		var uc int64
		ud := 0
		for _, u := range uncovered {
			if u["source"] == src {
				uc += i64(u["cents"])
				ud++
			}
		}
		matched := un <= tol && -un <= tol
		sources = append(sources, M{"source": src, "label": depmonthLabels[src], "expectedCents": ex, "depositedCents": deposited[src], "estFeesCents": fees,
			"diffCents": df, "unexplainedCents": un, "matched": matched, "uncoveredDays": ud, "uncoveredCents": uc})
		tEx, tDep, tFee, tDiff, tUn = tEx+ex, tDep+deposited[src], tFee+fees, tDiff+df, tUn+un
		if !matched {
			way := "over"
			if un < 0 {
				way = "short"
			}
			abs := un
			if abs < 0 {
				abs = -abs
			}
			off = append(off, fmt.Sprintf("%s %s %s", strings.ToLower(depmonthLabels[src]), deskFmt(abs), way))
		}
	}
	r, err := c.One(`SELECT * FROM deposit_reconciles WHERE month = ?`, month)
	if err != nil {
		return nil, err
	}
	var reconciled any
	if r != nil {
		by := orNil(r["by_name"])
		reconciled = M{"at": r["at"], "by": by, "note": str(r["note"]), "diffCents": i64(r["diff_cents"]), "unexplainedCents": i64(r["unexplained_cents"])}
	}
	uncDays := map[string]bool{}
	for _, u := range uncovered {
		uncDays[str(u["date"])] = true
	}
	var status, text string
	switch {
	case r != nil:
		by := str(r["by_name"])
		if by == "" {
			by = "someone"
		}
		status, text = "reconciled", "Reconciled by "+by
		if n := str(r["note"]); n != "" {
			text += ": " + n
		}
	case !over:
		status, text = "running", "The month is not over yet. You can reconcile it once it has ended."
	case len(uncDays) > 0:
		status, text = "uncovered", "Sales on "+depmonthPlural(len(uncDays), "day", "days")+" have no bank deposit yet."
	case len(off) > 0:
		status, text = "different", "Some deposits do not match what you sold, after fees: "+strings.Join(off, ", ")+"."
	default:
		status, text = "matched", "Everything matches. Mark the month reconciled when you have checked it."
	}
	closed, err := c.depmonthClosed(month)
	if err != nil {
		return nil, err
	}
	var toV any
	if to >= from {
		toV = to
	}
	return M{"month": month, "label": monthLabel(month), "from": from, "to": toV, "over": over, "closed": closed, "sources": sources,
		"totals":   M{"expectedCents": tEx, "depositedCents": tDep, "estFeesCents": tFee, "diffCents": tDiff, "unexplainedCents": tUn},
		"deposits": depList, "uncovered": uncovered, "status": status, "statusText": text, "reconciled": reconciled, "canReconcile": over && r == nil}, nil
}

// depositsUncovered is G.depositsUncovered: card or app sales 5 to 30 days ago with no deposit (nil when none).
func (c *C) depositsUncovered() (M, error) {
	inUse, err := c.depmonthInUse()
	if err != nil || !inUse {
		return nil, err
	}
	today := opsToday(c)
	list, err := c.depmonthUncovered(addDays(today, -30), addDays(today, -5), []string{"card", "app"})
	if err != nil || len(list) == 0 {
		return nil, err
	}
	seen := map[string]bool{}
	dates := []string{}
	var cents int64
	hasCard, hasApp := false, false
	for _, u := range list {
		d := str(u["date"])
		if !seen[d] {
			seen[d] = true
			dates = append(dates, d)
		}
		cents += i64(u["cents"])
		if u["source"] == "card" {
			hasCard = true
		} else {
			hasApp = true
		}
	}
	sort.Strings(dates)
	what := "App"
	if hasCard && hasApp {
		what = "Card and app"
	} else if hasCard {
		what = "Card"
	}
	when := fmt.Sprintf("%s: %s.", depmonthShortDay(dates[0]), deskFmt(cents))
	if len(dates) > 1 {
		when = fmt.Sprintf("%s to %s: %s in all.", depmonthShortDay(dates[0]), depmonthShortDay(dates[len(dates)-1]), deskFmt(cents))
	}
	return M{"title": what + " sales on " + depmonthPlural(len(dates), "day", "days") + " have no bank deposit",
		"detail": when + " Record the deposits on the Bank deposits page, or import the payouts.", "days": len(dates), "cents": cents}, nil
}

func (a *App) registerDepMonth(rt *router) {
	rt.staff("GET /deposits/month", "owner", func(c *C) error {
		m := c.Q("month")
		if m == "" {
			m = depmonthLast(c)
		} else if !monthcloseRx.MatchString(m) {
			return bad("Pick a month")
		} else if m > opsToday(c)[:7] {
			return bad("That month has not started yet.")
		}
		v, err := c.depmonthView(m)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /deposits/month/reconcile", "owner", func(c *C) error {
		b, _ := c.Raw().(map[string]any)
		m, ok := b["month"].(string)
		if !ok || !monthcloseRx.MatchString(m) {
			return bad("Pick a month")
		}
		if m >= opsToday(c)[:7] {
			return bad("You can only reconcile a month that has ended.")
		}
		note := ""
		if n, has := b["note"]; has && n != nil {
			s, ok := n.(string)
			if !ok {
				return bad("Write the note as text")
			}
			note = caterdietTrim(s)
		}
		if len(utf16.Encode([]rune(note))) > 200 {
			return bad("Keep the note to 200 characters or fewer")
		}
		r, err := c.One(`SELECT month FROM deposit_reconciles WHERE month = ?`, m)
		if err != nil {
			return err
		}
		if r != nil {
			return conflict(monthLabel(m) + " is already reconciled.")
		}
		v, err := c.depmonthView(m)
		if err != nil {
			return err
		}
		tot := v["totals"].(M)
		if _, err := c.Run(`INSERT INTO deposit_reconciles (month, by_id, by_name, note, diff_cents, unexplained_cents) VALUES (?,?,?,?,?,?)`,
			m, c.U.ID, c.U.Name, note, tot["diffCents"], tot["unexplainedCents"]); err != nil {
			return err
		}
		u := i64(tot["unexplainedCents"])
		how := "everything matched"
		if u != 0 {
			way, abs := "over", u
			if u < 0 {
				way, abs = "short", -u
			}
			how = deskFmt(abs) + " " + way + " after fees"
		}
		detail := monthLabel(m) + ": " + how
		if unc := v["uncovered"].([]M); len(unc) > 0 {
			ds := map[string]bool{}
			for _, x := range unc {
				ds[str(x["date"])] = true
			}
			detail += ", " + depmonthPlural(len(ds), "day", "days") + " without a deposit"
		}
		if err := c.Audit("deposit.reconcile", detail); err != nil {
			return err
		}
		c.Notify("cash")
		v, err = c.depmonthView(m)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("DELETE /deposits/month/reconcile", "owner", func(c *C) error {
		m := c.Q("month")
		if !monthcloseRx.MatchString(m) {
			return bad("Pick a month")
		}
		r, err := c.One(`SELECT month FROM deposit_reconciles WHERE month = ?`, m)
		if err != nil {
			return err
		}
		if r == nil {
			return conflict(monthLabel(m) + " is not reconciled.")
		}
		if err := c.assertOpen(m + "-01"); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM deposit_reconciles WHERE month = ?`, m); err != nil {
			return err
		}
		if err := c.Audit("deposit.unreconcile", monthLabel(m)); err != nil {
			return err
		}
		c.Notify("cash")
		v, err := c.depmonthView(m)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
