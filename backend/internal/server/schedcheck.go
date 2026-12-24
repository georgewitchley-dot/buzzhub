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
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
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
	shifts, err := c.All(`SELECT id, user_id, start_local, end_local FROM schedule WHERE start_local >= ? AND start_local < ? ORDER BY id`, addDays(ws, -1)+" 00:00", addDays(ws, 7)+" 00:00")
	if err != nil {
		return nil, err
	}
	mins := map[int64]map[int]int{}
	order := []int64{}
	count := 0
	cutShifts := []schedcheckShift{}
	for _, s := range shifts {
		a, ok1 := schedcheckMinute(ws, s["start_local"])
		b, ok2 := schedcheckMinute(ws, s["end_local"])
		if !ok1 || !ok2 {
			continue
		}
		if b <= a {
			b += 1440
		}
		cutShifts = append(cutShifts, schedcheckShift{id: i64(s["id"]), userID: i64(s["user_id"]), a: a, b: b})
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
	labor, err := c.schedcheckLabor(ws, &avg, schedcheckStaffing{shifts: cutShifts, typical: typ, busiest: busiest, count: count})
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

// schedcheckRow is one scheduled shift of the week for the labor forecast: a, b are minutes after the week starts, i the day.
type schedcheckRow struct {
	id, userID, rate int64
	name             string
	a, b, i          int
}

// schedcheckSpan is a shift's start and end (minutes after the week starts), as changed by a suggested cut.
type schedcheckSpan struct{ a, b int }

type schedcheckDayAcc struct{ minutes, cents int64 }

type schedcheckNoRate struct {
	id      int64
	name    string
	minutes int64
}

type schedcheckPriced struct {
	days         [7]schedcheckDayAcc
	otMinutes    int64
	premiumCents int64
	noRate       []*schedcheckNoRate
}

// schedcheckPrice is priceShifts(rows, ws, prem, otAt, mods): shifts priced the way payroll pays them.
func schedcheckPrice(rows []schedcheckRow, ws string, prem map[string]store.Row, otAt float64, mods map[int64]schedcheckSpan) schedcheckPriced {
	var out schedcheckPriced
	weekMin := map[int64]int64{}
	noRate := map[int64]*schedcheckNoRate{}
	bonusSeen := map[string]bool{}
	otLine := otAt * 60
	for _, r := range rows {
		t := schedcheckSpan{r.a, r.b}
		if x, ok := mods[r.id]; ok {
			t = x
		}
		m := int64(t.b - t.a)
		day := addDays(ws, r.i)
		before := weekMin[r.userID]
		weekMin[r.userID] = before + m
		ot := int64(math.Max(0, float64(before+m)-otLine) - math.Max(0, float64(before)-otLine))
		out.otMinutes += ot
		var cents int64
		if r.rate > 0 {
			rate := r.rate
			cents = roundJS(float64((m-ot)*rate*2+ot*rate*3) / 120)
			if pd, ok := prem[day]; ok {
				if str(pd["kind"]) == "bonus" {
					k := fmt.Sprintf("%d|%s", r.userID, day)
					if !bonusSeen[k] {
						bonusSeen[k] = true
						cents += i64(pd["bonus_cents"])
						out.premiumCents += i64(pd["bonus_cents"])
					}
				} else {
					p := roundJS(float64(m) * float64(rate) * (f64(pd["multiplier"]) - 1) / 60)
					cents += p
					out.premiumCents += p
				}
			}
		} else {
			x := noRate[r.userID]
			if x == nil {
				x = &schedcheckNoRate{id: r.userID, name: r.name}
				noRate[r.userID] = x
				out.noRate = append(out.noRate, x)
			}
			x.minutes += m
		}
		out.days[r.i].minutes += m
		out.days[r.i].cents += cents
	}
	return out
}

// schedcheckStaffing is what laborCuts needs from the schedule check: every shift touching the week and the flag lines.
type schedcheckStaffing struct {
	shifts           []schedcheckShift
	typical, busiest int64
	count            int
}

type schedcheckShift struct {
	id, userID int64
	a, b       int
}

// schedcheckLabor is laborForecast(ws, avg, staffing): scheduled hours x pay rate (overtime past the weekly line at time and a
// half, premium days on top) against the usual sales for each day; people with no pay rate count in hours only. Days over
// the labor target get suggested cuts.
func (c *C) schedcheckLabor(ws string, avg *[7][24]int64, st schedcheckStaffing) (M, error) {
	s := c.S()
	target := backNum(s["labor_target_pct"], 25)
	otAt := backNum(s["ot_weekly_hours"], 40)
	prem, err := c.backroomPremiumDaysIn(ws, addDays(ws, 6))
	if err != nil {
		return nil, err
	}
	dbRows, err := c.All(`SELECT s.id, s.user_id, s.start_local, s.end_local, u.name, u.hourly_cents FROM schedule s JOIN users u ON u.id = s.user_id WHERE s.start_local >= ? AND s.start_local < ? ORDER BY s.start_local, s.id`,
		ws+" 00:00", addDays(ws, 7)+" 00:00")
	if err != nil {
		return nil, err
	}
	rows := []schedcheckRow{}
	for _, r := range dbRows {
		a, ok1 := schedcheckMinute(ws, r["start_local"])
		b, ok2 := schedcheckMinute(ws, r["end_local"])
		if !ok1 || !ok2 {
			continue
		}
		if b <= a {
			b += 1440
		}
		i := int(math.Floor(float64(a) / 1440))
		if i < 0 || i > 6 {
			continue
		}
		rows = append(rows, schedcheckRow{id: i64(r["id"]), userID: i64(r["user_id"]), rate: i64(r["hourly_cents"]), name: str(r["name"]), a: a, b: b, i: i})
	}
	priced := schedcheckPrice(rows, ws, prem, otAt, nil)
	var minutes, cents, sales int64
	out := []M{}
	for i := 0; i < 7; i++ {
		date := addDays(ws, i)
		wd := dow(date)
		var salesCents int64
		for _, v := range avg[wd] {
			salesCents += v
		}
		d := priced.days[i]
		minutes += d.minutes
		cents += d.cents
		sales += salesCents
		pct := schedcheckPct(d.cents, salesCents)
		out = append(out, M{"date": date, "wd": wd, "name": schedcheckWD[wd], "hours": schedcheckR2(float64(d.minutes) / 60), "laborCents": d.cents,
			"salesCents": salesCents, "pct": pct, "over": schedcheckOver(pct, target), "cuts": []M{}, "afterPct": pct, "stillOverCents": int64(0)})
	}
	schedcheckCuts(ws, avg, out, rows, func(mods map[int64]schedcheckSpan) [7]schedcheckDayAcc {
		return schedcheckPrice(rows, ws, prem, otAt, mods).days
	}, target, st)
	nr := []M{}
	for _, x := range priced.noRate {
		nr = append(nr, M{"userId": x.id, "name": x.name, "hours": schedcheckR2(float64(x.minutes) / 60)})
	}
	pct := schedcheckPct(cents, sales)
	return M{"targetPct": target, "overtimeAfter": otAt, "days": out,
		"week": M{"hours": schedcheckR2(float64(minutes) / 60), "laborCents": cents, "salesCents": sales, "pct": pct, "over": schedcheckOver(pct, target),
			"overtimeHours": schedcheckR2(float64(priced.otMinutes) / 60), "premiumCents": priced.premiumCents},
		"noRate": nr}, nil
}

// schedcheckClock12 is clock12(min): "8:30 pm", "10 pm", "12 am".
func schedcheckClock12(min int) string {
	m := ((min % 1440) + 1440) % 1440
	h, mm := m/60, m%60
	n := h % 12
	if n == 0 {
		n = 12
	}
	ap := "pm"
	if h < 12 {
		ap = "am"
	}
	if mm != 0 {
		return fmt.Sprintf("%d:%02d %s", n, mm, ap)
	}
	return fmt.Sprintf("%d %s", n, ap)
}

// schedcheckStamp is stampOf(ws, min): 'YYYY-MM-DD HH:MM'.
func schedcheckStamp(ws string, min int) string {
	return fmt.Sprintf("%s %02d:%02d", addDays(ws, int(math.Floor(float64(min)/1440))), (min%1440)/60, min%60)
}

const schedcheckCutStep = 30
const schedcheckCutMinShift = 180

// schedcheckCuts is laborCuts: "Cut here" suggestions for each day over the labor target. Shifts are shortened 30
// minutes at a time (end earlier or start later), hours with more people than sales first, then the lowest usual sales
// per person, never leaving an hour with too few people and never under 3 hours, until the day is at the target.
func schedcheckCuts(ws string, avg *[7][24]int64, days []M, rows []schedcheckRow, dayCosts func(map[int64]schedcheckSpan) [7]schedcheckDayAcc, target float64, st schedcheckStaffing) {
	if !(st.typical > 0) || !(st.count > 0) {
		return
	}
	typical, busiest := st.typical, st.busiest
	centsAt := func(k int) int64 { return avg[dow(addDays(ws, k/24))][k%24] }
	flagAt := func(k int, n int64) string {
		cents := centsAt(k)
		if cents > 0 && cents*10 >= busiest && (n == 0 || cents*2 > typical*3*n) {
			return "few"
		}
		if n >= 2 && cents*2 < typical*n {
			return "many"
		}
		return ""
	}
	peopleOf := func(mods map[int64]schedcheckSpan) []int64 {
		mins := map[int64]map[int]int{}
		for _, s := range st.shifts {
			t := schedcheckSpan{s.a, s.b}
			if x, ok := mods[s.id]; ok {
				t = x
			}
			a, b := max(0, t.a), min(7*1440, t.b)
			if !(a < b) {
				continue
			}
			per := mins[s.userID]
			if per == nil {
				per = map[int]int{}
				mins[s.userID] = per
			}
			for k := a / 60; k*60 < b; k++ {
				per[k] += min(b, (k+1)*60) - max(a, k*60)
			}
		}
		people := make([]int64, 7*24)
		for _, per := range mins {
			for k, m := range per {
				if m >= 30 {
					people[k]++
				}
			}
		}
		return people
	}
	copyMods := func(m map[int64]schedcheckSpan) map[int64]schedcheckSpan {
		out := make(map[int64]schedcheckSpan, len(m)+1)
		for k, v := range m {
			out[k] = v
		}
		return out
	}
	over := func(cost, sales int64) bool { return schedcheckOver(schedcheckPct(cost, sales), target) }
	mods := map[int64]schedcheckSpan{}
	for i, day := range days {
		if !day["over"].(bool) {
			continue
		}
		sales := day["salesCents"].(int64)
		base := copyMods(mods)
		cost := dayCosts(mods)[i].cents
		order := []int64{}
		for over(cost, sales) {
			people := peopleOf(mods)
			type cand struct {
				id    int64
				next  schedcheckSpan
				idx   int
				many  int
				per   float64
				saves int64
			}
			var best *cand
			for idx, r := range rows {
				if r.i != i || !(r.rate > 0) {
					continue
				}
				t := schedcheckSpan{r.a, r.b}
				if x, ok := mods[r.id]; ok {
					t = x
				}
				if t.b-t.a-schedcheckCutStep < schedcheckCutMinShift {
					continue
				}
				for _, side := range []string{"end", "start"} {
					next := schedcheckSpan{t.a, t.b - schedcheckCutStep}
					slot := t.b - schedcheckCutStep
					if side == "start" {
						next = schedcheckSpan{t.a + schedcheckCutStep, t.b}
						slot = t.a
					}
					trial := copyMods(mods)
					trial[r.id] = next
					after := peopleOf(trial)
					safe := true
					for k := 0; k < 7*24; k++ {
						if after[k] != people[k] && flagAt(k, after[k]) == "few" {
							safe = false
							break
						}
					}
					if !safe {
						continue
					}
					k := int(math.Floor(float64(slot) / 60))
					n := int64(0)
					if k < 7*24 {
						n = people[k]
					}
					many := 1
					if k < 7*24 && flagAt(k, n) == "many" {
						many = 0
					}
					cd := cand{id: r.id, next: next, idx: idx, many: many, per: float64(centsAt(k)) / float64(max(1, n)), saves: cost - dayCosts(trial)[i].cents}
					if best == nil || cd.many < best.many || (cd.many == best.many && (cd.per < best.per || (cd.per == best.per && (cd.saves > best.saves || (cd.saves == best.saves && cd.idx < best.idx))))) {
						c := cd
						best = &c
					}
				}
			}
			if best == nil {
				break
			}
			mods[best.id] = best.next
			seen := false
			for _, id := range order {
				if id == best.id {
					seen = true
				}
			}
			if !seen {
				order = append(order, best.id)
			}
			cost = dayCosts(mods)[i].cents
		}
		step := copyMods(base)
		before := dayCosts(step)[i].cents
		cuts := []M{}
		name := str(day["name"])
		for _, id := range order {
			var r schedcheckRow
			for _, x := range rows {
				if x.id == id {
					r = x
					break
				}
			}
			t := mods[id]
			step[id] = t
			now := dayCosts(step)[i].cents
			pct := schedcheckPct(now, sales)
			was := schedcheckSpan{r.a, r.b}
			if x, ok := base[id]; ok {
				was = x
			}
			first := strings.SplitN(r.name, " ", 2)[0]
			var what string
			switch {
			case t.a == was.a:
				what = fmt.Sprintf("Cut %s's %s shift to end at %s instead of %s", first, name, schedcheckClock12(t.b), schedcheckClock12(was.b))
			case t.b == was.b:
				what = fmt.Sprintf("Start %s's %s shift at %s instead of %s", first, name, schedcheckClock12(t.a), schedcheckClock12(was.a))
			default:
				what = fmt.Sprintf("Cut %s's %s shift to %s–%s instead of %s–%s", first, name, schedcheckClock12(t.a), schedcheckClock12(t.b), schedcheckClock12(was.a), schedcheckClock12(was.b))
			}
			cuts = append(cuts, M{"scheduleId": id, "userId": r.userID, "name": r.name, "start": schedcheckStamp(ws, was.a), "end": schedcheckStamp(ws, was.b),
				"newStart": schedcheckStamp(ws, t.a), "newEnd": schedcheckStamp(ws, t.b), "minutes": (t.a - was.a) + (was.b - t.b), "savesCents": before - now, "pct": pct,
				"text": fmt.Sprintf("%s: saves $%s, labor %s%%", what, dollars(before-now), schedcheckPctText(pct))})
			before = now
		}
		day["cuts"] = cuts
		afterPct := schedcheckPct(cost, sales)
		day["afterPct"] = afterPct
		still := int64(0)
		if schedcheckOver(afterPct, target) {
			still = max(0, roundJS(float64(cost)-float64(sales)*target/100))
		}
		day["stillOverCents"] = still
	}
}

// schedcheckPctText is `${pct}` for a labor % (null when there are no sales).
func schedcheckPctText(p any) string {
	if f, ok := p.(float64); ok {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	return "null"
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
	w, _, err := c.schedcheckWarningsFull(weekStart)
	return w, err
}

// schedcheckWarningsFull is scheduleWarningsFull(ws): the same warnings, plus (when the week's labor is over target)
// the suggested cuts for each day over target.
func (c *C) schedcheckWarningsFull(weekStart string) ([]string, []M, error) {
	chk, err := c.schedcheckBuild(weekStart)
	if err != nil {
		return nil, nil, err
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
	cuts := []M{}
	if w["over"].(bool) {
		for _, d := range labor["days"].([]M) {
			list, _ := d["cuts"].([]M)
			for _, x := range list {
				cuts = append(cuts, M{"day": d["date"], "dayName": d["name"], "scheduleId": x["scheduleId"], "name": x["name"], "newStart": x["newStart"], "newEnd": x["newEnd"],
					"savesCents": x["savesCents"], "text": x["text"]})
			}
		}
	}
	return out, cuts, nil
}

var schedcheckMonths = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

// schedcheckRangeText is shiftRangeText(start, end): "4–10 pm", "4–8:30 pm", "11 am–1 pm" for two 'HH:MM' times.
func schedcheckRangeText(start, end string) string {
	p := func(hm string) (string, string) {
		h, m := 0, 0
		if len(hm) >= 5 {
			h, _ = strconv.Atoi(hm[0:2])
			m, _ = strconv.Atoi(hm[3:5])
		}
		n := h % 12
		if n == 0 {
			n = 12
		}
		t := strconv.Itoa(n)
		if m != 0 {
			t += fmt.Sprintf(":%02d", m)
		}
		if h%24 < 12 {
			return t, "am"
		}
		return t, "pm"
	}
	at, aap := p(start)
	bt, bap := p(end)
	// An end not after the start is the next morning: "6 pm–2 am (next day)".
	nd := ""
	if schedcheckSub(end, 0, 5) <= schedcheckSub(start, 0, 5) {
		nd = " (next day)"
	}
	if aap == bap && nd == "" {
		return fmt.Sprintf("%s–%s %s", at, bt, bap)
	}
	return fmt.Sprintf("%s %s–%s %s", at, aap, bt, bap) + nd
}

// schedcheckDayText is shiftDayText(d): ('Monday', 'Dec 28').
func schedcheckDayText(d string) (string, string) {
	if len(d) < 10 {
		return "", ""
	}
	mo, _ := strconv.Atoi(d[5:7])
	dd, _ := strconv.Atoi(d[8:10])
	mon := ""
	if mo >= 1 && mo <= 12 {
		mon = schedcheckMonths[mo-1]
	}
	t, _ := time.Parse("2006-01-02", d[:10])
	return t.Weekday().String(), fmt.Sprintf("%s %d", mon, dd)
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

// schedcheckSub is JS s.slice(a, b) for ASCII stamps.
func schedcheckSub(s string, a, b int) string {
	if a > len(s) {
		return ""
	}
	if b > len(s) {
		b = len(s)
	}
	return s[a:b]
}
