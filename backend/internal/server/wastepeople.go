package server

import (
	"fmt"
	"sort"
	"strconv"
)

// Port of wastePeople in wastewatch.js (lane C round 11): waste by person and by shift. GET /waste/people?days=7|30|90
// (managers and up; anything else means 30). For each person who logged waste in the period (today and the days before
// it, business time zone): cost, entries, share of all waste, top reasons and items, and the shifts (weekday and the
// menuplus dayparts) when most of it was logged. The fair measure is waste per hour worked (their waste over the hours
// they clocked in the same days, finished shifts that started in the period, minus breaks) against the team's (all
// waste logged by people over all hours everyone worked). Flagged only at twice the team's rate and at least 3 entries
// (the watchreports "stood out" rule). No clock-in hours: no per-hour figure, never flagged.

const wastePeopleMinEntries = 3

var wastePeopleDays = []int{7, 30, 90}

func wastePct1(a, b int64) float64 {
	if b <= 0 {
		return 0
	}
	return float64(roundJS(float64(a)*1000/float64(b))) / 10
}

// wasteHourDollars: waste per hour always shows cents ("$12.00", "$3.24").
func wasteHourDollars(c int64) string { return fmt.Sprintf("$%.2f", float64(c)/100) }

func wasteHours1(secs int64) float64 { return float64(roundJS(float64(secs)/360)) / 10 }

func wastePerHour(cents, secs int64) any {
	if secs <= 0 {
		return nil
	}
	return roundJS(float64(cents) * 3600 / float64(secs))
}

type wasteAgg struct {
	key   string
	cents int64
	count int64
	by    map[string]int64
	dow   int
	part  int
}

type wasteAggs struct {
	m     map[string]*wasteAgg
	order []*wasteAgg
}

func (w *wasteAggs) add(key string, cents int64) *wasteAgg {
	if w.m == nil {
		w.m = map[string]*wasteAgg{}
	}
	x := w.m[key]
	if x == nil {
		x = &wasteAgg{key: key, by: map[string]int64{}}
		w.m[key] = x
		w.order = append(w.order, x)
	}
	x.cents += cents
	x.count++
	return x
}

func (c *C) wastePeople() (M, error) {
	days := 30
	if f, ok := huddleJSNumber(c.Q("days")); ok {
		for _, d := range wastePeopleDays {
			if f == float64(d) {
				days = d
			}
		}
	}
	tz := opsTZ(c)
	today := opsToday(c)
	from := addDays(today, -(days - 1))
	since, _ := opsDayBounds(from, tz)
	rows, err := c.All(`SELECT w.user_id, w.name, w.reason, w.cost_cents, w.at, u.name user_name, u.role FROM waste_log w LEFT JOIN users u ON u.id = w.user_id WHERE w.at >= ? ORDER BY w.id`, since)
	if err != nil {
		return nil, err
	}
	shifts, err := c.All(`SELECT user_id, clock_in, clock_out, break_minutes FROM shifts WHERE clock_in >= ? AND clock_out IS NOT NULL ORDER BY id`, since)
	if err != nil {
		return nil, err
	}
	secsBy := map[int64]int64{}
	var teamSecs int64
	for _, s := range shifts {
		secs := roundJS(float64(opsMs(str(s["clock_out"]))-opsMs(str(s["clock_in"])))/1000) - roundJS(f64(s["break_minutes"])*60)
		if secs < 0 {
			secs = 0
		}
		teamSecs += secs
		secsBy[i64(s["user_id"])] += secs
	}
	type person struct {
		id                     int64
		name                   string
		role                   any
		cents, count           int64
		reasons, items, shifts wasteAggs
	}
	var total, count int64
	var unCents, unCount int64
	people := map[int64]*person{}
	order := []*person{}
	for _, r := range rows {
		cents := i64(r["cost_cents"])
		total += cents
		count++
		if r["user_id"] == nil {
			unCents += cents
			unCount++
			continue
		}
		uid := i64(r["user_id"])
		p := people[uid]
		if p == nil {
			name := "Unknown"
			if s := str(r["user_name"]); s != "" {
				name = s
			}
			var role any
			if s := str(r["role"]); s != "" {
				role = s
			}
			p = &person{id: uid, name: name, role: role}
			people[uid] = p
			order = append(order, p)
		}
		p.cents += cents
		p.count++
		reason, name, at := str(r["reason"]), str(r["name"]), str(r["at"])
		p.reasons.add(reason, cents)
		p.items.add(name, cents).by[reason] += cents
		day := str(sideworkLocalDateOf(at, tz))
		dw := dow(day)
		_, pi := menuplusDaypart(opsLocalHour(at, tz) % 24)
		x := p.shifts.add(strconv.Itoa(dw)+"-"+strconv.Itoa(pi), cents)
		x.dow, x.part = dw, pi
	}
	var teamCents int64
	for _, p := range order {
		teamCents += p.cents
	}
	teamRate := wastePerHour(teamCents, teamSecs)
	byCents := func(l []*wasteAgg, tie func(a, b *wasteAgg) bool) {
		sort.SliceStable(l, func(i, j int) bool {
			if l[i].cents != l[j].cents {
				return l[i].cents > l[j].cents
			}
			if l[i].count != l[j].count {
				return l[i].count > l[j].count
			}
			return tie(l[i], l[j])
		})
	}
	top3 := func(l []*wasteAgg) []*wasteAgg {
		if len(l) > 3 {
			return l[:3]
		}
		return l
	}
	list := []M{}
	flagged := 0
	for _, p := range order {
		secs := secsBy[p.id]
		reasons := append([]*wasteAgg{}, p.reasons.order...)
		byCents(reasons, func(a, b *wasteAgg) bool { return a.key < b.key })
		outR := []M{}
		for _, x := range top3(reasons) {
			outR = append(outR, M{"reason": x.key, "cents": x.cents, "count": x.count})
		}
		items := append([]*wasteAgg{}, p.items.order...)
		byCents(items, func(a, b *wasteAgg) bool { return a.key < b.key })
		outI := []M{}
		for _, x := range top3(items) {
			best, bestC, first := "", int64(0), true
			for k, v := range x.by {
				if first || v > bestC || (v == bestC && k < best) {
					best, bestC, first = k, v, false
				}
			}
			outI = append(outI, M{"name": x.key, "cents": x.cents, "count": x.count, "reason": best})
		}
		sh := append([]*wasteAgg{}, p.shifts.order...)
		byCents(sh, func(a, b *wasteAgg) bool {
			if a.dow != b.dow {
				return a.dow < b.dow
			}
			return a.part < b.part
		})
		outS := []M{}
		for _, x := range top3(sh) {
			dp := menuplusDayparts[x.part].name
			outS = append(outS, M{"weekday": menuplusDOW[x.dow], "daypart": dp, "label": menuplusDOW[x.dow] + " " + dp, "cents": x.cents, "count": x.count})
		}
		rate := wastePerHour(p.cents, secs)
		flag := p.count >= wastePeopleMinEntries && secs > 0 && teamSecs > 0 && teamCents > 0 &&
			float64(p.cents)/float64(secs) >= 2*(float64(teamCents)/float64(teamSecs))
		entries := "entries"
		if p.count == 1 {
			entries = "entry"
		}
		text := fmt.Sprintf("%s logged %s of waste in the last %d days (%d %s, %s%% of all waste)", p.name, wasteDollars(p.cents), days, p.count, entries, wasteNumText(wastePct1(p.cents, total)))
		if len(outI) > 0 {
			text += fmt.Sprintf(", mostly %s (%s)", str(outI[0]["name"]), str(outI[0]["reason"]))
		}
		text += ". Most of it was logged on " + str(outS[0]["label"]) + " shifts."
		var hours any
		if secs > 0 {
			hours = wasteHours1(secs)
			text += fmt.Sprintf(" That is %s for every hour worked (%s hours).", wasteHourDollars(rate.(int64)), wasteNumText(wasteHours1(secs)))
		} else {
			text += " No clock-in hours in these days, so there is no per-hour figure."
		}
		var flagText any
		if flag {
			flagged++
			flagText = fmt.Sprintf("Worth a friendly check-in: %s per hour worked is at least twice the team's %s, over %d entries. It often points to a training need (storage, prep amounts, handling), not carelessness.",
				wasteHourDollars(rate.(int64)), wasteHourDollars(teamRate.(int64)), p.count)
		}
		list = append(list, M{"userId": p.id, "name": p.name, "role": p.role, "totalCents": p.cents, "count": p.count, "sharePct": wastePct1(p.cents, total), "hours": hours,
			"centsPerHour": rate, "topReasons": outR, "topItems": outI, "shifts": outS, "flag": flag, "text": text, "flagText": flagText})
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if i64(a["totalCents"]) != i64(b["totalCents"]) {
			return i64(a["totalCents"]) > i64(b["totalCents"])
		}
		if str(a["name"]) != str(b["name"]) {
			return str(a["name"]) < str(b["name"])
		}
		return i64(a["userId"]) < i64(b["userId"])
	})
	return M{"days": days, "from": from, "to": today,
		"team":       M{"totalCents": total, "count": count, "peopleCents": teamCents, "people": len(list), "hours": wasteHours1(teamSecs), "centsPerHour": teamRate, "flagged": flagged},
		"unassigned": M{"cents": unCents, "count": unCount}, "people": list,
		"measure": "Waste per hour worked is the waste someone logged divided by the hours they clocked in these days. People who work more hours handle more food and will log more, so this is fairer than the plain total. Someone is only marked when their waste per hour is at least twice the team's and they logged at least 3 times.",
		"note":    "Logging waste is a good habit: an honest log is how you find what to fix. Use this to spot where a little training or a change in prep or storage would help, not to blame anyone.",
	}, nil
}
