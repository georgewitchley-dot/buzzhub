package server

// Port of server/src/schedworked.js: scheduled vs worked hours per person for one pay week
// (GET /schedule-vs-worked, managers). Worked hours and pay come from payroll (backPayroll) so they match the payroll
// and labor screens; scheduled hours are priced the same way (overtime past the weekly line at time and a half).
// Missed shifts, shifts worked with nothing on the schedule, late clock-ins (more than 5 minutes) and early
// clock-outs (more than 15 minutes). A shift whose end is not after its start ends the next morning.

import (
	"math"
	"sort"
	"strings"
	"time"
)

func init() { modules = append(modules, (*App).registerSchedWorked) }

const (
	schedworkedLateMin  = 5
	schedworkedEarlyMin = 15
)

func schedworkedR1(x float64) float64 { return float64(roundJS(x*10)) / 10 }
func schedworkedR2(x float64) float64 { return float64(roundJS(x*100)) / 100 }

// schedworkedLocal is the local 'YYYY-MM-DD HH:MM' of a stored UTC 'YYYY-MM-DD HH:MM:SS'.
func schedworkedLocal(ts, tz string) string {
	t, err := time.Parse("2006-01-02 15:04:05", ts)
	if err != nil {
		if len(ts) >= 16 {
			return ts[:16]
		}
		return ts
	}
	return t.In(loadTZ(tz)).Format("2006-01-02 15:04")
}

func schedworkedMin(stamp string) int64 {
	t, err := time.Parse("2006-01-02 15:04", stamp)
	if err != nil {
		return 0
	}
	return t.Unix() / 60
}

// schedworkedSpan: a scheduled shift's local start and end; an end not after the start is the next morning.
func schedworkedSpan(startLocal, endLocal string) (string, string) {
	st := teamSlice(startLocal, 0, 16)
	day, sh, eh := teamSlice(st, 0, 10), teamSlice(st, 11, 16), teamSlice(endLocal, 11, 16)
	if eh <= sh {
		return st, addDays(day, 1) + " " + eh
	}
	return st, day + " " + eh
}

func schedworkedHours(h float64) string {
	v := schedworkedR1(h)
	if v == 1 {
		return fmtJSNum(v) + " hour"
	}
	return fmtJSNum(v) + " hours"
}

func schedworkedTimes(n int64) string {
	switch n {
	case 1:
		return "once"
	case 2:
		return "twice"
	}
	return fmtJSNum(float64(n)) + " times"
}

func schedworkedShifts(n int64) string {
	if n == 1 {
		return "1 shift"
	}
	return fmtJSNum(float64(n)) + " shifts"
}

func schedworkedLine(who string, diffHours float64, diffCents, missed, unscheduled, late, early int64) string {
	d := schedworkedR1(diffHours)
	money := ""
	if diffCents != 0 {
		dir := "less"
		if diffCents > 0 {
			dir = "more"
		}
		money = ", about $" + fmtJSNum(float64(roundJS(math.Abs(float64(diffCents))/100))) + " " + dir
	}
	var out string
	switch {
	case d > 0:
		out = who + " worked " + schedworkedHours(d) + " more than scheduled" + money + "."
	case d < 0:
		out = who + " worked " + schedworkedHours(-d) + " less than scheduled" + money + "."
	default:
		out = who + " worked about what was scheduled."
	}
	extra := []string{}
	if missed > 0 {
		extra = append(extra, "missed "+schedworkedShifts(missed))
	}
	if unscheduled > 0 {
		extra = append(extra, schedworkedShifts(unscheduled)+" not on the schedule")
	}
	if late > 0 {
		extra = append(extra, "late in "+schedworkedTimes(late))
	}
	if early > 0 {
		extra = append(extra, "left early "+schedworkedTimes(early))
	}
	if len(extra) > 0 {
		t := strings.Join(extra, ", ")
		out += " " + strings.ToUpper(t[:1]) + t[1:] + "."
	}
	return out
}

type schedworkedPerson struct {
	userID                                      int64
	name                                        string
	rate                                        int64
	schedMin                                    int64
	shifts, missed, unscheduled, late, earlyOut int64
}

type schedworkedRow struct {
	userID int64
	name   string
	rate   int64
	a, b   string
	inWeek bool
	closed bool
}

func (c *C) schedworkedReport(week string) (M, error) {
	s := c.S()
	tz := opsTZ(c)
	startDow := int(backNum(s["payroll_week_start"], 1)) // read exactly as payroll reads it
	otAt := backNum(s["ot_weekly_hours"], 40)
	today := opsToday(c)
	lastWs := addDays(backWeekStartOf(today, startDow), -7)
	ws := lastWs
	if backbarValidDay(week) {
		ws = backWeekStartOf(week, startDow)
	}
	we := addDays(ws, 6)
	now := localNow(tz).Stamp
	// from the day before: an overnight shift that started then still covers early punches on the first day
	srows, err := c.All(`SELECT s.id, s.user_id, s.start_local, s.end_local, u.name, u.hourly_cents FROM schedule s JOIN users u ON u.id = s.user_id WHERE substr(s.start_local,1,10) >= ? AND substr(s.start_local,1,10) <= ? ORDER BY s.start_local COLLATE "C", s.id`, addDays(ws, -1), we)
	if err != nil {
		return nil, err
	}
	sched := []schedworkedRow{}
	for _, r := range srows {
		a, b := schedworkedSpan(str(r["start_local"]), str(r["end_local"]))
		sched = append(sched, schedworkedRow{userID: i64(r["user_id"]), name: str(r["name"]), rate: i64(r["hourly_cents"]), a: a, b: b, inWeek: teamSlice(str(r["start_local"]), 0, 10) >= ws})
	}
	from, _ := backDayBounds(ws, tz)
	_, to := backDayBounds(we, tz)
	prows, err := c.All(`SELECT s.id, s.user_id, s.clock_in, s.clock_out, u.name, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in >= ? AND s.clock_in < ? ORDER BY s.clock_in, s.id`, from, to)
	if err != nil {
		return nil, err
	}
	punches := []schedworkedRow{}
	for _, p := range prows {
		b := now
		if p["clock_out"] != nil {
			b = schedworkedLocal(str(p["clock_out"]), tz)
		}
		punches = append(punches, schedworkedRow{userID: i64(p["user_id"]), name: str(p["name"]), rate: i64(p["hourly_cents"]), a: schedworkedLocal(str(p["clock_in"]), tz), b: b, closed: p["clock_out"] != nil})
	}
	pay, err := c.backPayroll(ws, we)
	if err != nil {
		return nil, err
	}
	payPeople := pay["people"].([]M)
	people := map[int64]*schedworkedPerson{}
	order := []int64{}
	person := func(uid int64, name string, rate int64) *schedworkedPerson {
		if p := people[uid]; p != nil {
			return p
		}
		p := &schedworkedPerson{userID: uid, name: name, rate: rate}
		people[uid] = p
		order = append(order, uid)
		return p
	}
	overlaps := func(r, p schedworkedRow) bool { return p.userID == r.userID && p.a < r.b && p.b > r.a }
	for _, r := range sched {
		if !r.inWeek {
			continue
		}
		p := person(r.userID, r.name, r.rate)
		p.schedMin += schedworkedMin(r.b) - schedworkedMin(r.a)
		p.shifts++
		hit := []schedworkedRow{}
		for _, x := range punches {
			if overlaps(r, x) {
				hit = append(hit, x)
			}
		}
		if len(hit) == 0 {
			if r.b <= now {
				p.missed++
			}
			continue
		}
		firstIn, lastOut, allClosed := hit[0].a, hit[0].b, true
		for _, x := range hit {
			if x.a < firstIn {
				firstIn = x.a
			}
			if x.b > lastOut {
				lastOut = x.b
			}
			if !x.closed {
				allClosed = false
			}
		}
		if schedworkedMin(firstIn)-schedworkedMin(r.a) > schedworkedLateMin {
			p.late++
		}
		if allClosed && schedworkedMin(r.b)-schedworkedMin(lastOut) > schedworkedEarlyMin {
			p.earlyOut++
		}
	}
	for _, x := range punches {
		matched := false
		for _, r := range sched {
			if overlaps(r, x) {
				matched = true
				break
			}
		}
		if !matched {
			person(x.userID, x.name, x.rate).unscheduled++
		}
	}
	payOf := map[int64]M{}
	for _, w := range payPeople {
		uid := i64(w["userId"])
		payOf[uid] = w
		person(uid, str(w["name"]), i64(w["rateCents"]))
	}
	list := []M{}
	var tSched, tWorked float64
	var tSchedC, tWorkedC, tShifts, tMissed, tUns, tLate, tEarly int64
	for _, uid := range order {
		p := people[uid]
		w := payOf[uid]
		schedH := schedworkedR2(float64(p.schedMin) / 60)
		reg := schedworkedR2(math.Min(schedH, otAt))
		ot := schedworkedR2(math.Max(0, schedH-otAt))
		schedC := roundJS(reg*float64(p.rate)) + roundJS(ot*float64(p.rate)*1.5)
		workedH, otH := 0.0, 0.0
		var workedC int64
		stillOn := false
		if w != nil {
			workedH = schedworkedR2(f64(w["regular"]) + f64(w["overtime"]))
			otH = f64(w["overtime"])
			workedC = i64(w["regularPayCents"]) + i64(w["overtimePayCents"])
			stillOn = truthy(w["openShift"])
		}
		diffH := schedworkedR2(workedH - schedH)
		diffC := workedC - schedC
		list = append(list, M{"userId": p.userID, "name": p.name, "rateCents": p.rate, "scheduledHours": schedH, "workedHours": workedH, "overtimeHours": otH, "diffHours": diffH,
			"scheduledCents": schedC, "workedCents": workedC, "diffCents": diffC, "shifts": p.shifts, "missed": p.missed, "unscheduled": p.unscheduled, "late": p.late, "earlyOut": p.earlyOut,
			"stillOn": stillOn, "line": schedworkedLine(p.name, diffH, diffC, p.missed, p.unscheduled, p.late, p.earlyOut)})
		tSched += schedH
		tWorked += workedH
		tSchedC += schedC
		tWorkedC += workedC
		tShifts += p.shifts
		tMissed += p.missed
		tUns += p.unscheduled
		tLate += p.late
		tEarly += p.earlyOut
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if i64(a["diffCents"]) != i64(b["diffCents"]) {
			return i64(a["diffCents"]) > i64(b["diffCents"])
		}
		if f64(a["diffHours"]) != f64(b["diffHours"]) {
			return f64(a["diffHours"]) > f64(b["diffHours"])
		}
		return backLocaleLess(str(a["name"]), str(b["name"]))
	})
	tSched, tWorked = schedworkedR2(tSched), schedworkedR2(tWorked)
	tDiffH := schedworkedR2(tWorked - tSched)
	tDiffC := tWorkedC - tSchedC
	when := "that week"
	if ws == lastWs {
		when = "last week"
	}
	summary := "Nothing was scheduled or worked " + when + "."
	if len(list) > 0 {
		summary = schedworkedLine("The team", tDiffH, tDiffC, tMissed, tUns, tLate, tEarly)
		summary = strings.Replace(summary, "than scheduled", "than scheduled "+when, 1)
		summary = strings.Replace(summary, "what was scheduled", "what was scheduled "+when, 1)
	}
	var next any
	if addDays(ws, 7) <= backWeekStartOf(today, startDow) {
		next = addDays(ws, 7)
	}
	return M{"weekStart": ws, "weekEnd": we, "lastWeek": ws == lastWs, "prevWeek": addDays(ws, -7), "nextWeek": next, "overtimeAfter": otAt, "currency": s["currency"],
		"lateAfterMinutes": schedworkedLateMin, "earlyByMinutes": schedworkedEarlyMin, "people": list,
		"totals": M{"scheduledHours": tSched, "workedHours": tWorked, "diffHours": tDiffH, "scheduledCents": tSchedC, "workedCents": tWorkedC, "diffCents": tDiffC,
			"shifts": tShifts, "missed": tMissed, "unscheduled": tUns, "late": tLate, "earlyOut": tEarly, "line": summary}}, nil
}

func (a *App) registerSchedWorked(rt *router) {
	rt.staff("GET /schedule-vs-worked", "manager", func(c *C) error {
		r, err := c.schedworkedReport(c.Q("week"))
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
}
