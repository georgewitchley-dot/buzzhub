package server

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of wastewatch.js: waste watch. Waste logged in the last 7 days (today and the 6 days before, business time
// zone) against sales over the same days, the numbers the Waste log page shows by default. Over Settings'
// waste_alert_pct (default 3, 0 = off, owner only), owners and managers get one phone alert per payroll week
// (waste_alerts), naming the total, the percentage and the two items that cost the most with each one's main reason.
// While over the line it also shows in Needs you. Job "waste watch" every hour; POST /waste/watch/check runs it now.

func init() { modules = append(modules, (*App).registerWasteWatch) }

const wasteWatchDays = 7

// wasteDollars is "$310" from 31000 cents; under $10 with cents ("$4.50").
func wasteDollars(c int64) string {
	if c >= 1000 {
		return fmt.Sprintf("$%d", roundJS(float64(c)/100))
	}
	return fmt.Sprintf("$%.2f", float64(c)/100)
}

func wasteNumText(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

func (c *C) wasteWatch() (M, error) {
	s := c.S()
	today := opsToday(c)
	line := 0.0
	if f, ok := huddleJSNumber(s["waste_alert_pct"]); ok && !math.IsNaN(f) && !math.IsInf(f, 0) && f > 0 {
		line = f
	}
	wsDow := 1
	if f, ok := huddleJSNumber(s["payroll_week_start"]); ok && f == math.Trunc(f) && f >= 0 && f <= 6 {
		wsDow = int(f)
	}
	weekStart := addDays(today, -((dow(today) - wsDow + 7) % 7))
	from := addDays(today, -(wasteWatchDays - 1))
	since, _ := opsDayBounds(from, opsTZ(c))
	rows, err := c.All(`SELECT name, reason, cost_cents FROM waste_log WHERE at >= ? ORDER BY id`, since)
	if err != nil {
		return nil, err
	}
	sales, err := c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND status <> 'void'`, since)
	if err != nil {
		return nil, err
	}
	type item struct {
		name    string
		cents   int64
		reasons map[string]int64
	}
	items := map[string]*item{}
	order := []*item{}
	var total int64
	for _, r := range rows {
		cents := i64(r["cost_cents"])
		total += cents
		n := str(r["name"])
		x := items[n]
		if x == nil {
			x = &item{name: n, reasons: map[string]int64{}}
			items[n] = x
			order = append(order, x)
		}
		x.cents += cents
		x.reasons[str(r["reason"])] += cents
	}
	pos := []*item{}
	for _, x := range order {
		if x.cents > 0 {
			pos = append(pos, x)
		}
	}
	sort.SliceStable(pos, func(i, j int) bool {
		if pos[i].cents != pos[j].cents {
			return pos[i].cents > pos[j].cents
		}
		return pos[i].name < pos[j].name
	})
	if len(pos) > 2 {
		pos = pos[:2]
	}
	top := []M{}
	named := []string{}
	for _, x := range pos {
		best, bestC := "", int64(0)
		first := true
		for k, v := range x.reasons {
			if first || v > bestC || (v == bestC && k < best) {
				best, bestC, first = k, v, false
			}
		}
		top = append(top, M{"name": x.name, "cents": x.cents, "reason": best})
		named = append(named, fmt.Sprintf("%s (%s, %s)", x.name, wasteDollars(x.cents), best))
	}
	var pct any
	pctF := 0.0
	if sales > 0 {
		pctF = float64(roundJS(float64(total)/float64(sales)*1000)) / 10
		pct = plusNum(pctF)
	}
	over := line > 0 && sales > 0 && total > 0 && float64(total)/float64(sales)*100 > line
	var text any
	if over {
		t := fmt.Sprintf("Waste is at %s%% of sales in the last %d days (%s)", wasteNumText(pctF), wasteWatchDays, wasteDollars(total))
		if len(named) > 0 {
			t += ": mostly " + strings.Join(named, " and ")
		}
		text = t + "."
	}
	sent, err := c.One(`SELECT at FROM waste_alerts WHERE week = ?`, weekStart)
	if err != nil {
		return nil, err
	}
	var at any
	if sent != nil {
		at = sent["at"]
	}
	return M{"alertPct": plusNum(line), "on": line > 0, "days": wasteWatchDays, "from": from, "to": today, "weekStart": weekStart, "totalCents": total, "salesCents": sales,
		"pct": pct, "over": over, "top": top, "text": text, "alertedThisWeek": sent != nil, "alertedAt": at}, nil
}

// wasteSweep sends one phone alert per payroll week to owners and managers while waste is over the line.
func (c *C) wasteSweep() (int, error) {
	v, err := c.wasteWatch()
	if err != nil {
		return 0, err
	}
	if !v["over"].(bool) {
		return 0, nil
	}
	r, err := c.Run(`INSERT OR IGNORE INTO waste_alerts (week, pct, total_cents, text, at) VALUES (?,?,?,?,?)`, v["weekStart"], v["pct"], v["totalCents"], v["text"], store.Now())
	if err != nil {
		return 0, err
	}
	if r.Changes == 0 {
		return 0, nil
	}
	if err := c.AuditAs(nil, "waste.alert", str(v["text"]), ""); err != nil {
		return 0, err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": waste is running high", "body": v["text"], "tag": "waste-" + str(v["weekStart"]), "url": "/waste"}, 0)
	return 1, nil
}

func (a *App) registerWasteWatch(rt *router) {
	rt.staff("GET /waste/watch", "manager", func(c *C) error {
		v, err := c.wasteWatch()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("GET /waste/people", "manager", func(c *C) error {
		v, err := c.wastePeople()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /waste/watch/check", "manager", func(c *C) error {
		n, err := c.wasteSweep()
		if err != nil {
			return err
		}
		if n > 0 {
			c.Notify("waste")
		}
		v, err := c.wasteWatch()
		if err != nil {
			return err
		}
		v["sent"] = n
		return c.JSON(v)
	})
	a.every("waste watch", time.Hour, func(c *C) error {
		n, err := c.wasteSweep()
		if err == nil && n > 0 {
			c.Notify("waste")
		}
		return err
	})
}
