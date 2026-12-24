package server

// Port of server/src/otweeks.js: overtime by person, week by week (GET /api/staff/overtime/weeks, managers and
// owners), and the extra sections of the weekly owner report (overtime, the void/refund/comp watch, menu mix and labor
// by location). See the Node file for the rules; payroll_week_start is read the way payroll reads it (0 counts as
// Monday, backNum).

import (
	"math"
	"sort"
	"strings"
)

func init() { modules = append(modules, (*App).registerOtWeeks) }

func otweeksPct(part, whole int64) any {
	if whole <= 0 {
		return nil
	}
	return math.Floor(float64(part*1000)/float64(whole)+0.5) / 10
}

// otweeksRange is overtimeRange(from, to): overtime per person between two local days (inclusive), with team totals.
func (c *C) otweeksRange(from, to string) (M, error) {
	p, err := c.backPayroll(from, to)
	if err != nil {
		return nil, err
	}
	rows, err := c.All(`SELECT user_id, SUM(hours) h FROM ot_requests WHERE status = 'approved' AND day BETWEEN ? AND ? GROUP BY user_id`, from, to)
	if err != nil {
		return nil, err
	}
	asked := map[int64]float64{}
	for _, r := range rows {
		asked[i64(r["user_id"])] = f64(r["h"])
	}
	var labor int64
	people := []M{}
	for _, x := range p["people"].([]M) {
		labor += i64(x["regularPayCents"]) + i64(x["overtimePayCents"]) + i64(x["premiumPayCents"])
		ot := f64(x["overtime"])
		if !(ot > 0) {
			continue
		}
		rate := i64(x["rateCents"])
		approved := backRound(asked[i64(x["userId"])], 2)
		covered := "not"
		if approved >= ot {
			covered = "fully"
		} else if approved > 0 {
			covered = "partly"
		}
		people = append(people, M{"userId": x["userId"], "name": x["name"], "role": x["role"], "rateCents": rate, "hours": backRound(f64(x["regular"])+ot, 2),
			"overtime": ot, "overtimeCostCents": i64(x["overtimePayCents"]), "extraCents": roundJS(ot * float64(rate) * 0.5), "approvedHours": approved, "covered": covered})
	}
	sort.SliceStable(people, func(i, j int) bool {
		a, b := people[i], people[j]
		if f64(a["overtime"]) != f64(b["overtime"]) {
			return f64(a["overtime"]) > f64(b["overtime"])
		}
		if str(a["name"]) != str(b["name"]) {
			return str(a["name"]) < str(b["name"])
		}
		return i64(a["userId"]) < i64(b["userId"])
	})
	otH := 0.0
	var cost, extra int64
	cov := map[string]int{"fully": 0, "partly": 0, "not": 0}
	for _, x := range people {
		otH = backRound(otH+f64(x["overtime"]), 2)
		cost += i64(x["overtimeCostCents"])
		extra += i64(x["extraCents"])
		cov[str(x["covered"])]++
	}
	team := M{"people": len(people), "overtime": otH, "overtimeCostCents": cost, "extraCents": extra, "laborCents": labor, "overtimePct": otweeksPct(cost, labor),
		"fully": cov["fully"], "partly": cov["partly"], "not": cov["not"]}
	return M{"from": from, "to": to, "overtimeAfter": p["overtimeAfter"], "people": people, "team": team}, nil
}

func (c *C) otweeksWeeks(n int) (M, error) {
	t := opsToday(c)
	startDow := int(backNum(c.S()["payroll_week_start"], 1))
	cur := addDays(t, -(((dow(t)-startDow)%7 + 7) % 7))
	weeks := []M{}
	for i := n - 1; i >= 0; i-- {
		start := addDays(cur, -7*i)
		end := addDays(start, 6)
		to := end
		if end >= t {
			to = t
		}
		r, err := c.otweeksRange(start, to)
		if err != nil {
			return nil, err
		}
		weeks = append(weeks, M{"start": start, "end": end, "to": to, "partial": end > t, "people": r["people"], "team": r["team"]})
	}
	all, err := c.otweeksRange(str(weeks[0]["start"]), t)
	if err != nil {
		return nil, err
	}
	for _, p := range all["people"].([]M) {
		by := []M{}
		for _, w := range weeks {
			row := M{"start": w["start"], "overtime": 0, "overtimeCostCents": 0, "covered": nil}
			for _, y := range w["people"].([]M) {
				if i64(y["userId"]) == i64(p["userId"]) {
					row["overtime"], row["overtimeCostCents"], row["covered"] = y["overtime"], y["overtimeCostCents"], y["covered"]
					break
				}
			}
			by = append(by, row)
		}
		p["byWeek"] = by
	}
	rev := []M{}
	for i := len(weeks) - 1; i >= 0; i-- {
		rev = append(rev, weeks[i])
	}
	return M{"weeks": n, "weekStartsOn": startDow, "overtimeAfter": all["overtimeAfter"], "from": weeks[0]["start"], "to": t,
		"period": M{"people": all["people"], "team": all["team"]}, "byWeek": rev}, nil
}

/* ---------- weekly owner report extras ---------- */

var otweeksWatchKinds = []string{"void", "refund", "comp"}
var otweeksWatchWords = map[string]string{"void": "voids", "refund": "refunds", "comp": "comps"}

func (c *C) otweeksWatch(from, to string) (any, error) {
	_, people, err := c.watchStaff(from, to)
	if err != nil {
		return nil, err
	}
	list := []M{}
	for _, p := range people {
		flagged := []string{}
		var cents int64
		for _, k := range otweeksWatchKinds {
			m := p[k].(M)
			if f, _ := m["flag"].(bool); f {
				flagged = append(flagged, k)
			}
			cents += i64(m["cents"])
		}
		if len(flagged) == 0 {
			continue
		}
		list = append(list, M{"userId": p["userId"], "name": p["name"], "flagged": flagged, "void": i64(p["void"].(M)["count"]),
			"refund": i64(p["refund"].(M)["count"]), "comp": i64(p["comp"].(M)["count"]), "cents": cents})
	}
	if len(list) == 0 {
		return nil, nil
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		la, lb := len(a["flagged"].([]string)), len(b["flagged"].([]string))
		if la != lb {
			return la > lb
		}
		if i64(a["cents"]) != i64(b["cents"]) {
			return i64(a["cents"]) > i64(b["cents"])
		}
		if str(a["name"]) != str(b["name"]) {
			return str(a["name"]) < str(b["name"])
		}
		return i64(a["userId"]) < i64(b["userId"])
	})
	return M{"people": list}, nil
}

func (c *C) otweeksMenu(from, to string) (any, error) {
	m, err := c.menumixFor("week", M{"from": from, "to": to, "label": "That week"}, M{"from": addDays(from, -7), "to": addDays(from, -1), "label": "The week before"})
	if err != nil {
		return nil, err
	}
	pick := func(xs []M) []M {
		out := []M{}
		for i, x := range xs {
			if i >= 3 {
				break
			}
			out = append(out, M{"itemId": x["itemId"], "name": x["name"], "qty": x["qty"], "prevQty": x["prevQty"], "moneyShare": x["moneyShare"],
				"prevMoneyShare": x["prevMoneyShare"], "moneyPoints": x["moneyPoints"]})
		}
		return out
	}
	g, l := pick(m["gainers"].([]M)), pick(m["losers"].([]M))
	if len(g) == 0 && len(l) == 0 {
		return nil, nil
	}
	return M{"gainers": g, "losers": l}, nil
}

func (c *C) otweeksLocations(from, to string) (any, error) {
	krows, err := c.All(`SELECT DISTINCT hub_key FROM users WHERE role = 'owner' AND active = 1 AND hub_key IS NOT NULL AND hub_key <> ''`)
	if err != nil {
		return nil, err
	}
	if len(krows) == 0 {
		return nil, nil
	}
	keys := []any{}
	marks := []string{}
	for _, r := range krows {
		keys = append(keys, str(r["hub_key"]))
		marks = append(marks, "?")
	}
	here := c.Slug()
	slugs, err := c.a.locationsAllSlugs(c.Ctx, c.Tx)
	if err != nil {
		return nil, err
	}
	list := []M{}
	for _, slug := range slugs {
		err := c.locationsIn(slug, func(lc *C) error {
			users, err := lc.All(`SELECT role FROM users WHERE active = 1 AND hub_key IN (`+strings.Join(marks, ",")+`)`, keys...)
			if err != nil {
				return err
			}
			ok := false
			for _, u := range users {
				if r := str(u["role"]); r == "manager" || r == "owner" {
					ok = true
				}
			}
			if !ok {
				return nil
			}
			s := lc.S()
			target := backNum(s["labor_target_pct"], 25)
			p, err := lc.loclaborPeriod(from, to, target)
			if err != nil {
				return err
			}
			list = append(list, M{"slug": slug, "name": s["business_name"], "current": slug == here, "targetPct": target, "salesCents": p["salesCents"],
				"laborCents": p["laborCents"], "pct": p["pct"], "overBy": p["overBy"], "over": p["over"]})
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	if len(list) < 2 {
		return nil, nil
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a["current"] != b["current"] {
			return a["current"] == true
		}
		if str(a["name"]) != str(b["name"]) {
			return str(a["name"]) < str(b["name"])
		}
		return str(a["slug"]) < str(b["slug"])
	})
	return list, nil
}

// otweeksReportExtras is reportExtras(from, to): the extra sections of the weekly owner report, each nil when there
// is nothing to say.
func (c *C) otweeksReportExtras(from, to string) (M, error) {
	ot, err := c.otweeksRange(from, to)
	if err != nil {
		return nil, err
	}
	out := M{"overtime": nil}
	if ot["team"].(M)["people"].(int) > 0 {
		out["overtime"] = ot
	}
	if out["watch"], err = c.otweeksWatch(from, to); err != nil {
		return nil, err
	}
	if out["menuMix"], err = c.otweeksMenu(from, to); err != nil {
		return nil, err
	}
	if out["locations"], err = c.otweeksLocations(from, to); err != nil {
		return nil, err
	}
	return out, nil
}

var otweeksCover = map[string]string{"fully": "approved ahead", "partly": "partly approved ahead", "not": "not approved ahead"}

func otweeksPlural(n float64, one, many string) string {
	if n == 1 {
		return fmtJSNum(n) + " " + one
	}
	return fmtJSNum(n) + " " + many
}

func otweeksPoints(d float64) string {
	a := math.Abs(d)
	sign := "-"
	if d > 0 {
		sign = "+"
	}
	if a == 1 {
		return sign + fmtJSNum(a) + " point"
	}
	return sign + fmtJSNum(a) + " points"
}

// otweeksText is extrasText(r): the lines the extras add to the report text.
func otweeksText(r M) []string {
	lines := []string{}
	if ot, ok := r["overtime"].(M); ok {
		t := ot["team"].(M)
		line := "Overtime: " + otweeksPlural(f64(t["overtime"]), "hour", "hours") + " for " + otweeksPlural(float64(t["people"].(int)), "person", "people") +
			", " + ownerFmt(t["overtimeCostCents"]) + " at time and a half"
		if t["overtimePct"] != nil {
			line += " (" + fmtJSNum(f64(t["overtimePct"])) + "% of labor cost)"
		}
		ps := []string{}
		for _, p := range ot["people"].([]M) {
			ps = append(ps, str(p["name"])+" "+fmtJSNum(f64(p["overtime"]))+" h, "+otweeksCover[str(p["covered"])])
		}
		lines = append(lines, line+". "+strings.Join(ps, "; ")+".")
	}
	if w, ok := r["watch"].(M); ok {
		people := w["people"].([]M)
		ps := []string{}
		for _, p := range people {
			ws := []string{}
			for _, k := range p["flagged"].([]string) {
				ws = append(ws, otweeksWatchWords[k])
			}
			ps = append(ps, str(p["name"])+": "+strings.Join(ws, ", "))
		}
		lines = append(lines, "Voids, refunds and comps: "+otweeksPlural(float64(len(people)), "person", "people")+" stood out ("+strings.Join(ps, "; ")+"). See Staff watch.")
	}
	if m, ok := r["menuMix"].(M); ok {
		part := func(label string, l []M) string {
			if len(l) == 0 {
				return ""
			}
			xs := []string{}
			for _, x := range l {
				xs = append(xs, str(x["name"])+" "+otweeksPoints(f64(x["moneyPoints"])))
			}
			return label + " " + strings.Join(xs, ", ")
		}
		parts := []string{}
		for _, s := range []string{part("up:", m["gainers"].([]M)), part("down:", m["losers"].([]M))} {
			if s != "" {
				parts = append(parts, s)
			}
		}
		lines = append(lines, "Menu mix vs the week before (share of sales): "+strings.Join(parts, "; ")+".")
	}
	if locs, ok := r["locations"].([]M); ok {
		ls := []string{}
		for _, l := range locs {
			name := str(l["name"])
			switch {
			case l["pct"] == nil:
				ls = append(ls, name+" no sales")
			case f64(l["overBy"]) > 0:
				ls = append(ls, name+" "+fmtJSNum(f64(l["pct"]))+"% ("+otweeksPlural(f64(l["overBy"]), "point", "points")+" over its "+fmtJSNum(f64(l["targetPct"]))+"% target)")
			default:
				ls = append(ls, name+" "+fmtJSNum(f64(l["pct"]))+"% (target "+fmtJSNum(f64(l["targetPct"]))+"%)")
			}
		}
		lines = append(lines, "Labor by location: "+strings.Join(ls, ", ")+".")
	}
	return lines
}

func (a *App) registerOtWeeks(rt *router) {
	// Overtime by person, week by week (?weeks=1..12, default 4).
	rt.staff("GET /overtime/weeks", "manager", func(c *C) error {
		v, err := c.otweeksWeeks(watchQInt(c, "weeks", 4, 1, 12))
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
