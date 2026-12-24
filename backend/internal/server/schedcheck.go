package server

// Port of schedcheck.js (round 46): "Check the schedule". For one week of the schedule, each day and hour: how many
// people are scheduled, what the store usually sells then (average for that weekday and hour over the last 8 weeks),
// and sales per scheduled person compared with the typical sales per person across the whole week.

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

func init() { modules = append(modules, (*App).registerScheduleCheck) }

const schedcheckWeeks = 8

var schedcheckWD = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}
var schedcheckStampRE = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})`)

// schedcheckMinute is minuteOf(ws, stamp): minutes after the week starts, or false.
func schedcheckMinute(ws string, stamp any) (int, bool) {
	m := schedcheckStampRE.FindStringSubmatch(str(stamp))
	if m == nil || !backbarValidDay(m[1]) {
		return 0, false
	}
	h, _ := strconv.Atoi(m[2])
	mi, _ := strconv.Atoi(m[3])
	return deskDaysBetween(ws, m[1])*1440 + h*60 + mi, true
}

func (c *C) schedcheckBuild(weekStart string) (M, error) {
	tz := opsTZ(c)
	loc := loadTZ(tz)
	today := opsToday(c)
	start := weekStart
	if !backbarValidDay(start) {
		start = addDays(today, 7)
	}
	ws := c.shiftrulesWeekStart(start)

	// average sales for each weekday and hour over the 8 weeks before today
	from, to := addDays(today, -7*schedcheckWeeks), addDays(today, -1)
	var sums [7][24]int64
	rows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND localdate(paid_at) BETWEEN ? AND ?`, from, to)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		t := parseTS(strings.Replace(str(r["paid_at"]), "T", " ", 1)).In(loc)
		sums[int(t.Weekday())][t.Hour()] += i64(r["total_cents"])
	}
	var avg [7][24]int64
	for wd := 0; wd < 7; wd++ {
		for h := 0; h < 24; h++ {
			avg[wd][h] = int64(math.Floor(float64(sums[wd][h])/schedcheckWeeks + 0.5))
		}
	}

	// minutes each person is scheduled in each hour of the week; 30 minutes or more counts
	shifts, err := c.All(`SELECT user_id, start_local, end_local FROM schedule WHERE start_local >= ? AND start_local < ? ORDER BY id`, addDays(ws, -1)+" 00:00", addDays(ws, 7)+" 00:00")
	if err != nil {
		return nil, err
	}
	mins := map[int64]map[int]int{}
	order := []int64{}
	count := 0
	for _, s := range shifts {
		a, ok1 := schedcheckMinute(ws, s["start_local"])
		b, ok2 := schedcheckMinute(ws, s["end_local"])
		if !ok1 || !ok2 {
			continue
		}
		if b <= a {
			b += 1440
		}
		a, b = max(0, a), min(7*1440, b)
		if !(a < b) {
			continue
		}
		if str(s["start_local"]) >= ws+" 00:00" {
			count++
		}
		uid := i64(s["user_id"])
		per := mins[uid]
		if per == nil {
			per = map[int]int{}
			mins[uid] = per
			order = append(order, uid)
		}
		for k := a / 60; k*60 < b; k++ {
			per[k] += min(b, (k+1)*60) - max(a, k*60)
		}
	}
	people := make([]int64, 7*24)
	for _, uid := range order {
		for k, m := range mins[uid] {
			if m >= 30 {
				people[k]++
			}
		}
	}

	var sales, personHours, busiest int64
	for k := 0; k < 7*24; k++ {
		cents := avg[dow(addDays(ws, k/24))][k%24]
		if cents > busiest {
			busiest = cents
		}
		if people[k] > 0 {
			sales += cents
			personHours += people[k]
		}
	}
	var typical any
	typ := int64(0)
	if personHours > 0 {
		typ = int64(math.Floor(float64(sales)/float64(personHours) + 0.5))
		typical = typ
	}
	ceilDiv := func(a, b int64) int64 { return int64(math.Ceil(float64(a) / float64(b))) }

	days := []M{}
	few, many := 0, 0
	for i := 0; i < 7; i++ {
		date := addDays(ws, i)
		wd := dow(date)
		hours, flags := []M{}, []M{}
		for hr := 0; hr < 24; hr++ {
			n, cents := people[i*24+hr], avg[wd][hr]
			if n == 0 && cents == 0 {
				continue
			}
			var perPerson any
			if n > 0 {
				perPerson = int64(math.Floor(float64(cents)/float64(n) + 0.5))
			}
			var flag any
			change := int64(0)
			if typ > 0 && count > 0 {
				meaningful := cents > 0 && cents*10 >= busiest
				if meaningful && (n == 0 || cents*2 > typ*3*n) {
					flag = "few"
					change = max(1, ceilDiv(cents, typ)-n)
				} else if n >= 2 && cents*2 < typ*n {
					flag = "many"
					change = max(1, n-max(1, ceilDiv(cents, typ)))
				}
			}
			cell := M{"h": hr, "people": n, "cents": cents, "perPerson": perPerson, "flag": flag}
			hours = append(hours, cell)
			if flag != nil {
				label := "More people than sales"
				if flag == "few" {
					label = "Too few people"
					few++
				} else {
					many++
				}
				fl := M{"label": label, "change": change}
				for k, v := range cell {
					fl[k] = v
				}
				flags = append(flags, fl)
			}
		}
		who := map[int64]bool{}
		for _, s := range shifts {
			if strings.HasPrefix(str(s["start_local"]), date) {
				who[i64(s["user_id"])] = true
			}
		}
		days = append(days, M{"date": date, "wd": wd, "name": schedcheckWD[wd], "people": len(who), "hours": hours, "flags": flags})
	}
	labor, err := c.schedcheckLabor(ws, &avg)
	if err != nil {
		return nil, err
	}
	return M{"labor": labor, "weekStart": ws, "weekEnd": addDays(ws, 6), "thisWeek": c.shiftrulesWeekStart(today), "weeks": schedcheckWeeks, "from": from, "to": to,
		"shifts": count, "personHours": personHours, "typicalCents": typical, "busiestCents": busiest, "few": few, "many": many, "days": days}, nil
}

func schedcheckR2(x float64) float64 { return float64(roundJS(x*100)) / 100 }

func schedcheckPct(cents, sales int64) any {
	if sales <= 0 {
		return nil
	}
	return float64(roundJS(float64(cents)/float64(sales)*1000)) / 10
}

func schedcheckOver(pct any, target float64) bool {
	p, ok := pct.(float64)
	return ok && p > target
}

// schedcheckLabor is laborForecast(ws, avg): scheduled hours x pay rate (overtime past the weekly line at time and a
// half, premium days on top) against the usual sales for each day; people with no pay rate count in hours only.
func (c *C) schedcheckLabor(ws string, avg *[7][24]int64) (M, error) {
	s := c.S()
	target := backNum(s["labor_target_pct"], 25)
	otAt := backNum(s["ot_weekly_hours"], 40)
	prem, err := c.backroomPremiumDaysIn(ws, addDays(ws, 6))
	if err != nil {
		return nil, err
	}
	rows, err := c.All(`SELECT s.id, s.user_id, s.start_local, s.end_local, u.name, u.hourly_cents FROM schedule s JOIN users u ON u.id = s.user_id WHERE s.start_local >= ? AND s.start_local < ? ORDER BY s.start_local, s.id`,
		ws+" 00:00", addDays(ws, 7)+" 00:00")
	if err != nil {
		return nil, err
	}
	type dayAcc struct{ minutes, cents int64 }
	type noRateAcc struct {
		id      int64
		name    string
		minutes int64
	}
	var days [7]dayAcc
	weekMin := map[int64]int64{}
	noRate := map[int64]*noRateAcc{}
	noRateOrder := []int64{}
	bonusSeen := map[string]bool{}
	var otMinutes, premiumCents int64
	otLine := otAt * 60
	for _, r := range rows {
		a, ok1 := schedcheckMinute(ws, r["start_local"])
		b, ok2 := schedcheckMinute(ws, r["end_local"])
		if !ok1 || !ok2 {
			continue
		}
		if b <= a {
			b += 1440
		}
		m := int64(b - a)
		i := int(math.Floor(float64(a) / 1440))
		if i < 0 || i > 6 {
			continue
		}
		day := addDays(ws, i)
		rate := i64(r["hourly_cents"])
		uid := i64(r["user_id"])
		before := weekMin[uid]
		weekMin[uid] = before + m
		ot := int64(math.Max(0, float64(before+m)-otLine) - math.Max(0, float64(before)-otLine))
		otMinutes += ot
		var cents int64
		if rate > 0 {
			cents = roundJS(float64((m-ot)*rate*2+ot*rate*3) / 120)
			if pd, ok := prem[day]; ok {
				if str(pd["kind"]) == "bonus" {
					k := fmt.Sprintf("%d|%s", uid, day)
					if !bonusSeen[k] {
						bonusSeen[k] = true
						cents += i64(pd["bonus_cents"])
						premiumCents += i64(pd["bonus_cents"])
					}
				} else {
					p := roundJS(float64(m) * float64(rate) * (f64(pd["multiplier"]) - 1) / 60)
					cents += p
					premiumCents += p
				}
			}
		} else {
			x := noRate[uid]
			if x == nil {
				x = &noRateAcc{id: uid, name: str(r["name"])}
				noRate[uid] = x
				noRateOrder = append(noRateOrder, uid)
			}
			x.minutes += m
		}
		days[i].minutes += m
		days[i].cents += cents
	}
	var minutes, cents, sales int64
	out := []M{}
	for i := 0; i < 7; i++ {
		date := addDays(ws, i)
		wd := dow(date)
		var salesCents int64
		for _, v := range avg[wd] {
			salesCents += v
		}
		minutes += days[i].minutes
		cents += days[i].cents
		sales += salesCents
		pct := schedcheckPct(days[i].cents, salesCents)
		out = append(out, M{"date": date, "wd": wd, "name": schedcheckWD[wd], "hours": schedcheckR2(float64(days[i].minutes) / 60), "laborCents": days[i].cents,
			"salesCents": salesCents, "pct": pct, "over": schedcheckOver(pct, target)})
	}
	nr := []M{}
	for _, uid := range noRateOrder {
		x := noRate[uid]
		nr = append(nr, M{"userId": x.id, "name": x.name, "hours": schedcheckR2(float64(x.minutes) / 60)})
	}
	pct := schedcheckPct(cents, sales)
	return M{"targetPct": target, "overtimeAfter": otAt, "days": out,
		"week": M{"hours": schedcheckR2(float64(minutes) / 60), "laborCents": cents, "salesCents": sales, "pct": pct, "over": schedcheckOver(pct, target),
			"overtimeHours": schedcheckR2(float64(otMinutes) / 60), "premiumCents": premiumCents},
		"noRate": nr}, nil
}

// schedcheckHourRange is hourRange(h1, h2): "6–8 pm", "11 am–1 pm".
func schedcheckHourRange(h1, h2 int) string {
	p := func(h int) (int, string) {
		n := h % 12
		if n == 0 {
			n = 12
		}
		if h%24 < 12 {
			return n, "am"
		}
		return n, "pm"
	}
	an, aap := p(h1)
	bn, bap := p(h2)
	if aap == bap {
		return fmt.Sprintf("%d–%d %s", an, bn, bap)
	}
	return fmt.Sprintf("%d %s–%d %s", an, aap, bn, bap)
}

// schedcheckWarnings is scheduleWarnings(ws): runs of hours with too few people, and a labor forecast over target.
func (c *C) schedcheckWarnings(weekStart string) ([]string, error) {
	chk, err := c.schedcheckBuild(weekStart)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, d := range chk["days"].([]M) {
		name := str(d["name"])
		start, prev := -1, -1
		for _, f := range d["flags"].([]M) {
			if f["flag"] != "few" {
				continue
			}
			h := f["h"].(int)
			if start >= 0 && h == prev+1 {
				prev = h
				continue
			}
			if start >= 0 {
				out = append(out, fmt.Sprintf("%s %s: too few people", name, schedcheckHourRange(start, prev+1)))
			}
			start, prev = h, h
		}
		if start >= 0 {
			out = append(out, fmt.Sprintf("%s %s: too few people", name, schedcheckHourRange(start, prev+1)))
		}
	}
	labor := chk["labor"].(M)
	w := labor["week"].(M)
	if w["over"].(bool) {
		out = append(out, fmt.Sprintf("Labor forecast %s%% vs target %s%%", strconv.FormatFloat(w["pct"].(float64), 'f', -1, 64), strconv.FormatFloat(labor["targetPct"].(float64), 'f', -1, 64)))
	}
	return out, nil
}

func (a *App) registerScheduleCheck(rt *router) {
	rt.staff("GET /schedule-check", "manager", func(c *C) error {
		out, err := c.schedcheckBuild(c.Q("weekStart"))
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
}
