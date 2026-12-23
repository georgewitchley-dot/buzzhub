package server

// Port of schedcheck.js (round 46): "Check the schedule". For one week of the schedule, each day and hour: how many
// people are scheduled, what the store usually sells then (average for that weekday and hour over the last 8 weeks),
// and sales per scheduled person compared with the typical sales per person across the whole week.

import (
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
	return M{"weekStart": ws, "weekEnd": addDays(ws, 6), "thisWeek": c.shiftrulesWeekStart(today), "weeks": schedcheckWeeks, "from": from, "to": to,
		"shifts": count, "personHours": personHours, "typicalCents": typical, "busiestCents": busiest, "few": few, "many": many, "days": days}, nil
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
