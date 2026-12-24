package server

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// Port of otheads.js: overtime heads-up. For everyone on the clock, when they will cross the weekly overtime line
// (ot_weekly_hours, weeks starting on payroll_week_start, hours counted the way the time clock counts them).
//   - With a scheduled shift today that ends later than now: if working to that end takes them over the line, when they
//     cross it, how many overtime hours that is and what those hours cost (time and a half of their hourly rate).
//   - With no scheduled end still ahead: only once they are within 1 hour of the line, with the cost of each hour.
//   - Already over the line: shown as "in overtime".
//   - An approved overtime request for today that covers all the overtime hours: no alert, not in Needs you.
// One phone alert per person per week (labor_alerts key and tag ot:<userId>:<week start>) while ot_alerts is on.
// Job "overtime heads-up" every 15 minutes; POST /overtime-heads-up/check runs it now.

func init() { modules = append(modules, (*App).registerOtHeads) }

const otheadsNearHours = 1.0

// otheadsClock12 is "7:30 pm" from "19:30".
func otheadsClock12(hm string) string {
	var h, m int
	fmt.Sscanf(hm, "%d:%d", &h, &m)
	h12 := h % 12
	if h12 == 0 {
		h12 = 12
	}
	ap := "pm"
	if h < 12 {
		ap = "am"
	}
	return fmt.Sprintf("%d:%02d %s", h12, m, ap)
}

func otheadsClockShort(hm string) string {
	return strings.Replace(otheadsClock12(hm), ":00 ", " ", 1)
}

func otheadsR1(x float64) string { return fmtJSNum(teamR(x, 10)) }

func otheadsAbout(c int64) string { return "$" + fmt.Sprint(roundJS(float64(c)/100)) }

// otheadsList is overtimeHeadsUp(): everyone on the clock who will cross (or has crossed) the line, soonest first.
func (c *C) otheadsList() (M, error) {
	s := c.S()
	tz := c.teamTZ()
	loc := loadTZ(tz)
	today := c.teamToday()
	now := float64(time.Now().UnixMilli())
	ot := teamOr(s["ot_weekly_hours"], 40)
	startDow := 1
	if v, ok := s["payroll_week_start"]; ok {
		startDow = int(teamJSNumber(v))
	}
	weekStart := addDays(today, -(((dow(today)-startDow)%7 + 7) % 7))
	a0, _ := teamDayBounds(weekStart, tz)
	stamp := func(ms float64) string { return time.UnixMilli(int64(ms)).In(loc).Format("2006-01-02 15:04") }
	localMs := func(st string) float64 {
		if len(st) < 16 {
			return math.NaN()
		}
		b, _ := teamDayBounds(st[:10], tz)
		var h, m int
		fmt.Sscanf(st[11:16], "%d:%d", &h, &m)
		return teamMs(b) + float64(h*60+m)*60000
	}
	open, err := c.All(`SELECT DISTINCT s.user_id, u.name, u.role, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL ORDER BY s.user_id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, p := range open {
		uid := i64(p["user_id"])
		rows, err := c.All(`SELECT * FROM shifts WHERE user_id = ? AND (clock_out IS NULL OR clock_out >= ?) ORDER BY clock_in`, uid, a0)
		if err != nil {
			return nil, err
		}
		week := 0.0
		for _, x := range rows {
			ci := str(x["clock_in"])
			if ci < a0 {
				ci = a0
			}
			from := teamMs(ci)
			to := now
			if co := str(x["clock_out"]); co != "" {
				to = teamMs(co)
			}
			brk := f64(x["break_minutes"])
			if bs := str(x["break_started"]); bs != "" {
				brk += math.Max(0, (now-teamMs(bs))/60000)
			}
			week += math.Max(0, math.Max(0, to-from)/3600000-brk/60)
		}
		// Today's shifts and yesterday's: after midnight, a 6 pm to 2 am shift started yesterday. A shift whose end
		// is not after its start ends the next morning.
		srows, err := c.All(`SELECT start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ?`, uid, addDays(today, -1), today)
		if err != nil {
			return nil, err
		}
		lastEnd := ""
		for _, x := range srows {
			sl, el := str(x["start_local"]), str(x["end_local"])
			if el == "" {
				continue
			}
			if len(sl) >= 16 && len(el) >= 16 && el[11:16] <= sl[11:16] {
				el = addDays(sl[:10], 1) + " " + el[11:16]
			}
			if el > lastEnd {
				lastEnd = el
			}
		}
		hasEnd := lastEnd != ""
		endMs := math.NaN()
		if hasEnd {
			endMs = localMs(lastEnd)
		}
		ahead := hasEnd && endMs > now
		already := week >= ot
		rate := i64(p["hourly_cents"])
		basis := "near"
		var otHours any
		otH := 0.0
		if ahead {
			projected := week + (endMs-now)/3600000
			if !already && projected <= ot {
				continue
			}
			basis = "schedule"
			otH = teamR(projected-ot, 100)
			otHours = otH
		} else if !already && ot-week > otheadsNearHours {
			continue
		}
		crossMs := math.Floor((now+(ot-week)*3600000)/60000+0.5) * 60000
		cross := stamp(crossMs)
		pre, err := c.One(`SELECT r.hours, d.name decided_name FROM ot_requests r LEFT JOIN users d ON d.id = r.decided_by WHERE r.user_id = ? AND r.day = ? AND r.status = 'approved' ORDER BY r.id DESC LIMIT 1`, uid, today)
		if err != nil {
			return nil, err
		}
		var approvedHours, approvedBy any
		apH := 0.0
		if pre != nil {
			apH = f64(pre["hours"])
			approvedHours = apH
			if n := str(pre["decided_name"]); n != "" {
				approvedBy = n
			}
		}
		covered := pre != nil && (otHours == nil || apH >= otH-0.005)
		name := str(p["name"])
		first := strings.Split(name, " ")[0]
		var endHM any
		endS := ""
		if ahead {
			endS = stamp(endMs)[11:]
			endHM = endS
		}
		crossText := otheadsClock12(cross[11:])
		if cross[:10] > today {
			crossText += " tomorrow"
		}
		var payCents, perHour any
		pay := int64(0)
		if otHours != nil {
			pay = roundJS(otH * float64(rate) * 1.5)
			payCents = pay
		}
		hourCents := roundJS(float64(rate) * 1.5)
		if rate != 0 {
			perHour = hourCents
		}
		extra := ""
		if rate != 0 {
			extra = ", about " + otheadsAbout(pay) + " extra"
		}
		hoursText := func(h float64) string {
			w := "hours"
			if teamR(h, 10) == 1 {
				w = "hour"
			}
			return otheadsR1(h) + " " + w
		}
		otText := func(h float64) string {
			w := "hours"
			if teamR(h, 10) == 1 {
				w = "hour"
			}
			return otheadsR1(h) + " overtime " + w
		}
		var text string
		if already {
			text = fmt.Sprintf("%s is already in overtime: %s this week (overtime starts at %s).", first, hoursText(week), fmtJSNum(ot))
			if basis == "schedule" {
				text += fmt.Sprintf(" Working to their %s end makes it %s%s.", otheadsClockShort(endS), otText(otH), extra)
			} else if rate != 0 {
				text += " Each overtime hour costs about " + otheadsAbout(hourCents) + "."
			}
		} else if basis == "schedule" {
			text = fmt.Sprintf("%s will go into overtime at %s if they work to their %s end: %s%s.", first, crossText, otheadsClockShort(endS), otText(otH), extra)
		} else {
			why := " (no scheduled end today)"
			if hasEnd {
				why = " (their scheduled shift has ended)"
			}
			text = fmt.Sprintf("%s will go into overtime at %s if they keep working%s.", first, crossText, why)
			if rate != 0 {
				text += " Each overtime hour costs about " + otheadsAbout(hourCents) + "."
			}
		}
		if pre == nil {
			text += " Pre-approved: no."
		} else if covered {
			by := "a manager"
			if approvedBy != nil {
				by = approvedBy.(string)
			}
			text += " Pre-approved: yes, by " + by + "."
		} else {
			text += fmt.Sprintf(" Pre-approved: only %s of the %s hours.", otheadsR1(apH), otheadsR1(otH))
		}
		var crossAt, crossLabel any
		if !already {
			crossAt, crossLabel = cross, crossText
		}
		out = append(out, M{"userId": uid, "name": name, "role": p["role"], "weekHours": teamR(week, 100), "overtimeAt": ot, "already": already, "basis": basis,
			"scheduledEnd": endHM, "crossAt": crossAt, "crossLabel": crossLabel, "overtimeHours": otHours, "rateCents": rate, "overtimePayCents": payCents, "perHourCents": perHour,
			"preApproved": pre != nil, "approvedHours": approvedHours, "approvedBy": approvedBy, "covered": covered,
			"alertKey": fmt.Sprintf("ot:%d:%s", uid, weekStart), "text": text})
	}
	sort.SliceStable(out, func(i, j int) bool {
		x, y := out[i], out[j]
		if x["already"].(bool) != y["already"].(bool) {
			return x["already"].(bool)
		}
		cx, cy := str(x["crossAt"]), str(y["crossAt"])
		if cx != cy {
			return cx < cy
		}
		return i64(x["userId"]) < i64(y["userId"])
	})
	return M{"weekStart": weekStart, "overtimeAt": ot, "alertsOn": s["ot_alerts"] == "1", "people": out}, nil
}

// otheadsSweep is overtimeSweep(): one alert per person per week for anyone not already approved.
func (c *C) otheadsSweep() (int, error) {
	v, err := c.otheadsList()
	if err != nil {
		return 0, err
	}
	if !v["alertsOn"].(bool) {
		return 0, nil
	}
	biz := c.S()["business_name"]
	n := 0
	for _, p := range v["people"].([]M) {
		if p["covered"].(bool) {
			continue
		}
		key := str(p["alertKey"])
		r, err := c.Run(`INSERT OR IGNORE INTO labor_alerts (key) VALUES (?)`, key)
		if err != nil {
			return 0, err
		}
		if r.Changes == 0 {
			continue
		}
		n++
		if err := c.AuditAs(nil, "overtime.heads_up", str(p["text"]), ""); err != nil {
			return 0, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": biz + ": overtime coming up", "body": p["text"], "tag": fmt.Sprintf("ot:%d:%s", i64(p["userId"]), str(v["weekStart"])), "url": "/shifts"}, 0)
	}
	return n, nil
}

func (c *C) otheadsView() (M, error) {
	v, err := c.otheadsList()
	if err != nil {
		return nil, err
	}
	people := v["people"].([]M)
	sent := map[string]bool{}
	if len(people) > 0 {
		args := []any{}
		for _, p := range people {
			args = append(args, p["alertKey"])
		}
		rows, err := c.All(fmt.Sprintf(`SELECT key FROM labor_alerts WHERE key IN (%s)`, strings.TrimSuffix(strings.Repeat("?,", len(args)), ",")), args...)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			sent[str(r["key"])] = true
		}
	}
	list := []M{}
	for _, p := range people {
		q := M{}
		for k, x := range p {
			if k != "alertKey" {
				q[k] = x
			}
		}
		q["alerted"] = sent[str(p["alertKey"])]
		list = append(list, q)
	}
	v["people"] = list
	return v, nil
}

func (a *App) registerOtHeads(rt *router) {
	rt.staff("GET /overtime-heads-up", "manager", func(c *C) error {
		v, err := c.otheadsView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /overtime-heads-up/check", "manager", func(c *C) error {
		n, err := c.otheadsSweep()
		if err != nil {
			return err
		}
		if n > 0 {
			c.Notify("shifts")
		}
		v, err := c.otheadsView()
		if err != nil {
			return err
		}
		v["sent"] = n
		return c.JSON(v)
	})
	a.every("overtime heads-up", 15*time.Minute, func(c *C) error {
		n, err := c.otheadsSweep()
		if err == nil && n > 0 {
			c.Notify("shifts")
		}
		return err
	})
}
