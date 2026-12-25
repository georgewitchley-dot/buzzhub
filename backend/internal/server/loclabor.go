package server

// Port of server/src/loclabor.js: labor % by location, side by side (GET /locations/labor, owners).
// For each location the owner manages: today, this week so far and last week (sales after discounts, labor priced
// like payroll), against that location's labor target, plus the schedule's forecast for the days left this week.

import (
	"fmt"
	"math"
	"sort"
)

func init() { modules = append(modules, (*App).registerLocLabor) }

func loclaborR1(x float64) float64 { return float64(roundJS(x*10)) / 10 }

// loclaborPeriod is period(from, to, target) for the current location.
func (c *C) loclaborPeriod(from, to string, target float64) (M, error) {
	tz := opsTZ(c)
	start, _ := backDayBounds(from, tz)
	_, end := backDayBounds(to, tz)
	sales, err := c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
	if err != nil {
		return nil, err
	}
	p, err := c.backPayroll(from, to)
	if err != nil {
		return nil, err
	}
	var labor int64
	noRate := []string{}
	for _, x := range p["people"].([]M) {
		labor += i64(x["regularPayCents"]) + i64(x["overtimePayCents"]) + i64(x["premiumPayCents"])
		if !(i64(x["rateCents"]) > 0) && f64(x["regular"])+f64(x["overtime"]) > 0 {
			noRate = append(noRate, str(x["name"]))
		}
	}
	pct := schedcheckPct(labor, sales)
	var overBy any
	if pv, ok := pct.(float64); ok {
		overBy = loclaborR1(pv - target)
	}
	t := p["totals"].(M)
	return M{"from": from, "to": to, "salesCents": sales, "laborCents": labor, "hours": t["hours"], "overtimeHours": t["overtime"], "pct": pct,
		"overBy": overBy, "over": schedcheckOver(pct, target), "noRate": noRate}, nil
}

func loclaborPts(n float64) string {
	if n == 1 {
		return "1 point"
	}
	return fmtJSNum(n) + " points"
}

func loclaborWeekLine(name string, w M) string {
	pct, ok := w["pct"].(float64)
	if !ok {
		if i64(w["laborCents"]) > 0 {
			return name + " has labor this week but no sales yet."
		}
		return name + " has no sales or labor yet this week."
	}
	over := w["overBy"].(float64)
	switch {
	case over > 0:
		return fmt.Sprintf("%s is at %s%% labor this week, %s over its target.", name, fmtJSNum(pct), loclaborPts(over))
	case over < 0:
		return fmt.Sprintf("%s is at %s%% labor this week, %s under its target.", name, fmtJSNum(pct), loclaborPts(-over))
	}
	return fmt.Sprintf("%s is at %s%% labor this week, right on its target.", name, fmtJSNum(pct))
}

// loclaborTargetSuggest is laborTargetSuggest(): a suggested labor target for the current location from its last 12
// full pay weeks: the median labor % of the weeks with sales (whole percent), the range, how many weeks were over / met
// the current target, a stretch target and one plain paragraph. Needs 4 weeks with sales.
func (c *C) loclaborTargetSuggest() (M, error) {
	s := c.S()
	target := backNum(s["labor_target_pct"], 25)
	today := opsToday(c)
	ws := addDays(today, -(((dow(today)-payWeekStartDow(s))%7 + 7) % 7))
	weeks := []M{}
	pcts := []float64{}
	for k := 12; k >= 1; k-- {
		from := addDays(ws, -7*k)
		p, err := c.loclaborPeriod(from, addDays(from, 6), target)
		if err != nil {
			return nil, err
		}
		weeks = append(weeks, M{"from": p["from"], "to": p["to"], "salesCents": p["salesCents"], "laborCents": p["laborCents"], "pct": p["pct"]})
		if v, ok := p["pct"].(float64); ok {
			pcts = append(pcts, v)
		}
	}
	n := len(pcts)
	out := M{"targetPct": target, "weeks": weeks, "weeksWithSales": n, "lowPct": nil, "highPct": nil, "suggestedPct": nil, "stretchPct": nil, "overWeeks": 0, "metWeeks": 0, "text": ""}
	if n < 4 {
		if n == 0 {
			out["text"] = "There are no sales in the last 12 weeks yet, so there is nothing to suggest a labor target from."
		} else {
			out["text"] = fmt.Sprintf("Only %d of the last 12 weeks had sales. After 4 weeks with sales, this suggests a labor target.", n)
		}
		return out, nil
	}
	sorted := append([]float64(nil), pcts...)
	sort.Float64s(sorted)
	median := sorted[(n-1)/2]
	if n%2 == 0 {
		median = (sorted[n/2-1] + sorted[n/2]) / 2
	}
	clamp := func(x int64) int64 { return max(5, min(80, x)) }
	usual := clamp(roundJS(median))
	low, high := roundJS(sorted[0]), roundJS(sorted[n-1])
	stretch := clamp(max(low, usual-2))
	var stretchOut any
	if stretch < usual {
		stretchOut = stretch
	}
	over, met := 0, 0
	for _, x := range pcts {
		if x > target {
			over++
		} else {
			met++
		}
	}
	out["lowPct"], out["highPct"], out["suggestedPct"], out["stretchPct"], out["overWeeks"], out["metWeeks"] = low, high, usual, stretchOut, over, met
	span := "Your last 12 weeks"
	if n != 12 {
		span = fmt.Sprintf("The %d of your last 12 weeks with sales", n)
	}
	ran := fmt.Sprintf("%s ran at %d–%d%% labor, usually %d%%.", span, low, high, usual)
	if low == high {
		ran = fmt.Sprintf("%s ran at %d%% labor.", span, low)
	}
	tgt := fmtJSNum(target)
	met1 := fmt.Sprintf("Your target is %s%%, which you met in %d of %d weeks.", tgt, met, n)
	var advice string
	switch {
	case float64(usual) == target:
		advice = "That target fits how you really run."
	case float64(usual) > target:
		advice = fmt.Sprintf("A target of %d%% would be realistic", usual)
		if stretchOut != nil {
			advice += fmt.Sprintf("; %d%% would be a stretch", stretch)
		}
		advice += "."
	default:
		advice = fmt.Sprintf("You usually beat it, so a target of %d%% would match how you really run.", usual)
	}
	out["text"] = ran + " " + met1 + " " + advice
	return out, nil
}

func (c *C) loclaborLocation(slug, name, here string) (M, error) {
	s := c.S()
	target := backNum(s["labor_target_pct"], 25)
	today := opsToday(c)
	sc, err := c.schedcheckBuild(today)
	if err != nil {
		return nil, err
	}
	ws := str(sc["thisWeek"])
	week, err := c.loclaborPeriod(ws, today, target)
	if err != nil {
		return nil, err
	}
	td, err := c.loclaborPeriod(today, today, target)
	if err != nil {
		return nil, err
	}
	last, err := c.loclaborPeriod(addDays(ws, -7), addDays(ws, -1), target)
	if err != nil {
		return nil, err
	}
	out := M{"slug": slug, "name": name, "current": slug == here, "currency": s["currency"], "targetPct": target, "weekStart": ws,
		"today": td, "week": week, "lastWeek": last}
	var laborCents, salesCents int64
	var hours float64
	n := 0
	for _, d := range sc["labor"].(M)["days"].([]M) {
		if str(d["date"]) <= today {
			continue
		}
		n++
		laborCents += i64(d["laborCents"])
		salesCents += i64(d["salesCents"])
		hours += f64(d["hours"])
	}
	var rest, projected, forecast any
	if n > 0 {
		rest = M{"days": n, "hours": schedcheckR2(hours), "laborCents": laborCents, "salesCents": salesCents, "pct": schedcheckPct(laborCents, salesCents)}
		projected = schedcheckPct(i64(week["laborCents"])+laborCents, i64(week["salesCents"])+salesCents)
		if p, ok := projected.(float64); ok {
			forecast = fmt.Sprintf("If the schedule holds, %s ends the week near %s%% labor (target %s%%).", name, fmtJSNum(p), fmtJSNum(target))
		}
	}
	out["rest"] = rest
	out["projectedPct"] = projected
	out["line"] = loclaborWeekLine(name, week)
	out["forecast"] = forecast
	sg, err := c.loclaborTargetSuggest()
	if err != nil {
		return nil, err
	}
	out["suggest"] = M{"suggestedPct": sg["suggestedPct"], "stretchPct": sg["stretchPct"], "lowPct": sg["lowPct"], "highPct": sg["highPct"], "overWeeks": sg["overWeeks"],
		"metWeeks": sg["metWeeks"], "weeksWithSales": sg["weeksWithSales"], "text": sg["text"]}
	return out, nil
}

func (a *App) registerLocLabor(rt *router) {
	rt.staff("GET /labor-target/suggest", "owner", func(c *C) error {
		sg, err := c.loclaborTargetSuggest()
		if err != nil {
			return err
		}
		return c.JSON(sg)
	})
	rt.staff("GET /locations/labor", "owner", func(c *C) error {
		here := c.Slug()
		key, err := c.locationsHubKey(c.U.ID)
		if err != nil {
			return err
		}
		mine, err := c.locationsMy(key)
		if err != nil {
			return err
		}
		list := []M{}
		for _, l := range mine {
			if err := c.locationsIn(l.slug, func(lc *C) error {
				row, err := lc.loclaborLocation(l.slug, l.name, here)
				if err != nil {
					return err
				}
				list = append(list, row)
				return nil
			}); err != nil {
				return err
			}
		}
		rank := func(l M) float64 {
			if v, ok := l["week"].(M)["overBy"].(float64); ok {
				return v
			}
			return math.Inf(-1)
		}
		sort.SliceStable(list, func(i, j int) bool { return rank(list[i]) > rank(list[j]) })
		withSales, over := 0, 0
		for _, l := range list {
			w := l["week"].(M)
			if w["pct"] != nil {
				withSales++
			}
			if w["over"] == true {
				over++
			}
		}
		summary := "Every location is at or under its labor target this week."
		if withSales == 0 {
			summary = "No sales yet this week at any location."
		} else if over == 1 {
			summary = fmt.Sprintf("1 of %d locations is over its labor target this week.", len(list))
		} else if over > 1 {
			summary = fmt.Sprintf("%d of %d locations are over their labor target this week.", over, len(list))
		}
		return c.JSON(M{"current": here, "summary": summary, "over": over, "locations": list})
	})
}
