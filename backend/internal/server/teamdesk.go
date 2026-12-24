package server

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of teamdesk.js (round 33): weekly timesheet sign-off on the clock-in screen, open shifts anyone can pick up,
// the staff handbook with sign-off per version, and a checklist for when someone leaves.
// (The tables are created by migrations/0013_round33.sql.)

func init() { modules = append(modules, (*App).registerTeamDesk) }

var teamdeskReasons = []string{"quit", "let_go", "seasonal", "moved", "school", "other"}

/* ---------- JS-like helpers ---------- */

// teamdeskR2 is r2(x) = Math.round(x * 100) / 100.
func teamdeskR2(x float64) float64 { return float64(roundJS(x*100)) / 100 }

// teamdeskHoursOf is hoursOf(s): worked hours of a closed shift, less its break.
func teamdeskHoursOf(s store.Row) float64 {
	return math.Max(0, float64(opsMs(str(s["clock_out"]))-opsMs(str(s["clock_in"])))/3600000-float64(i64(s["break_minutes"]))/60)
}

func (c *C) teamdeskWeekStartDow() int { return payWeekStartDow(c.S()) }

// teamdeskLastWeek is lastWeek(): the start of the payroll week before this one.
func (c *C) teamdeskLastWeek() string {
	return addDays(backWeekStartOf(opsToday(c), c.teamdeskWeekStartDow()), -7)
}

func (c *C) teamdeskTellManagers(title, body, url, tag string) {
	c.upkeepTellManagers(title, body, url, tag)
}

/* ---------- timesheet sign-off ---------- */

type teamdeskWeek struct {
	shifts    []M
	hours     float64
	stillOpen int
}

func (c *C) teamdeskWeekShifts(uid any, week string) (teamdeskWeek, error) {
	tz := opsTZ(c)
	a, _ := opsDayBounds(week, tz)
	_, z := opsDayBounds(addDays(week, 6), tz)
	rows, err := c.All(`SELECT * FROM shifts WHERE user_id = ? AND clock_in COLLATE "C" >= ? AND clock_in COLLATE "C" < ? ORDER BY clock_in COLLATE "C", id`, uid, a, z)
	if err != nil {
		return teamdeskWeek{}, err
	}
	w := teamdeskWeek{shifts: []M{}}
	total := 0.0
	for _, s := range rows {
		if !truthy(s["clock_out"]) {
			w.stillOpen++
			continue
		}
		h := teamdeskHoursOf(s)
		total += h
		w.shifts = append(w.shifts, M{"day": sideworkLocalDateOf(s["clock_in"], tz), "in": teamcareLocalHMOf(str(s["clock_in"]), tz), "out": teamcareLocalHMOf(str(s["clock_out"]), tz),
			"breakMinutes": i64(s["break_minutes"]), "hours": teamdeskR2(h)})
	}
	w.hours = teamdeskR2(total)
	return w, nil
}

var teamdeskDow = []string{"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"}
var teamdeskMon = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

// teamdeskDayLabel is dayLabel(d): 'Mon Dec 15'.
func teamdeskDayLabel(d string) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	return fmt.Sprintf("%s %s %d", teamdeskDow[t.Weekday()], teamdeskMon[t.Month()-1], t.Day())
}

// teamdeskOldWeekNote is oldWeekNote(uid, week, who): with Sunday pay weeks, a sign-off saved when 0 was still read as
// Monday has a Monday week (the day after this week's Sunday); a one-line note says why the week is asked again.
// who "" is the person themselves ("You signed"), else their name (the manager's view). Nil when it does not apply.
func (c *C) teamdeskOldWeekNote(uid any, week, who string) (any, error) {
	if c.teamdeskWeekStartDow() != 0 {
		return nil, nil
	}
	old := addDays(week, 1)
	r, err := c.One(`SELECT 1 x FROM timesheet_signoffs WHERE week = ? AND user_id = ?`, old, uid)
	if err != nil || r == nil {
		return nil, err
	}
	span := teamdeskDayLabel(old) + "–" + teamdeskDayLabel(addDays(old, 6))
	text := "Your pay week now starts on Sunday, so this week is counted Sunday to Saturday. You signed " + span + " before the change."
	if who != "" {
		text = "Pay weeks now start on Sunday, so this week is counted Sunday to Saturday. " + who + " signed " + span + " before the change."
	}
	return M{"week": old, "text": text}, nil
}

// teamdeskTimesheetFor is h.timesheetFor: last week's hours on the clock-in screen until the person confirms or
// questions them (nil when there is nothing to sign).
func (c *C) teamdeskTimesheetFor(uid int64) (M, error) {
	if c.S()["timesheet_signoff"] != "1" {
		return nil, nil
	}
	week := c.teamdeskLastWeek()
	r, err := c.One(`SELECT 1 x FROM timesheet_signoffs WHERE week = ? AND user_id = ?`, week, uid)
	if err != nil || r != nil {
		return nil, err
	}
	w, err := c.teamdeskWeekShifts(uid, week)
	if err != nil {
		return nil, err
	}
	if len(w.shifts) == 0 {
		return nil, nil
	}
	note, err := c.teamdeskOldWeekNote(uid, week, "")
	if err != nil {
		return nil, err
	}
	return M{"week": week, "to": addDays(week, 6), "shifts": w.shifts, "hours": w.hours, "stillOpen": w.stillOpen, "overlapsOldWeek": note}, nil
}

func teamdeskSignSchema() *valid.ObjectS {
	return valid.Ordered("ok", valid.Bool(), "note", valid.String().Trim().Max(300).Default("")).
		RefineAt("note", func(b valid.M) bool { return b["ok"] == true || str(b["note"]) != "" }, "Say what's wrong")
}

// teamdeskTimesheetSign is h.timesheetSign(user, body).
func (c *C) teamdeskTimesheetSign(user *auth.User) error {
	b, err := c.Body(teamdeskSignSchema())
	if err != nil {
		return err
	}
	t, err := c.teamdeskTimesheetFor(user.ID)
	if err != nil {
		return err
	}
	if t == nil {
		return conflict("Nothing to sign this week")
	}
	ok := 0
	if b["ok"] == true {
		ok = 1
	}
	if _, err := c.Run(`INSERT INTO timesheet_signoffs (week, user_id, ok, note, hours, at) VALUES (?,?,?,?,?,?)`, t["week"], user.ID, ok, b["note"], t["hours"], store.Now()); err != nil {
		return err
	}
	if ok == 0 {
		c.teamdeskTellManagers(fmt.Sprintf("%s: %s questioned their hours", c.safetyBiz(), user.Name), str(b["note"]), "/timesheets", fmt.Sprintf("ts-%s-%d", str(t["week"]), user.ID))
	}
	return nil
}

/* ---------- open shifts ---------- */

func teamdeskOpenSchema() *valid.ObjectS {
	return valid.Ordered("date", safetyDayField("Pick the day"), "start", valid.String().RegexMsg(teamcareHMRE, "Pick a start time"),
		"end", valid.String().RegexMsg(teamcareHMRE, "Pick an end time"), "position", valid.String().Trim().Max(40).Default(""),
		"note", valid.String().Trim().Max(120).Default(""), "count", valid.Int().Min(1).Max(10).Default(1))
}

// teamdeskOpenBody is parse(openSchema, req.body): the end-after-start refine runs unless a field issue aborts.
func (c *C) teamdeskOpenBody() (valid.M, error) {
	return zodBody(c, teamdeskOpenSchema(), func() bool {
		return zodIsStr(c, "date", false) && zodIsStr(c, "start", false) && zodIsStr(c, "end", false) && zodIsStr(c, "position", true) && zodIsStr(c, "note", true) &&
			zodIsNum(c, "count", true, true)
	}, func(b valid.M) []string {
		start, end := zodRawStr(c, "start", ""), zodRawStr(c, "end", "")
		if b != nil {
			start, end = str(b["start"]), str(b["end"])
		}
		if end > start {
			return nil
		}
		return []string{"end: End must be after start"}
	})
}

func teamdeskOpenView(o store.Row) M {
	return M{"id": o["id"], "day": o["day"], "start": o["start"], "end": o["end_time"], "position": o["position"], "note": o["note"], "status": o["status"],
		"claimedBy": orNil(o["claimed_name"]), "claimedAt": orNil(o["claimed_at"])}
}

func (c *C) teamdeskClash(uid any, o store.Row) (bool, error) {
	// A shift whose end is not after its start ends the next morning, so look at the days either side too.
	span := func(d, st, en string) (string, string) {
		if en <= st {
			return d + " " + st, addDays(d, 1) + " " + en
		}
		return d + " " + st, d + " " + en
	}
	day := str(o["day"])
	a0, a1 := span(day, str(o["start"]), str(o["end_time"]))
	rows, err := c.All(`SELECT start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ?`, uid, addDays(day, -1), addDays(day, 1))
	if err != nil {
		return false, err
	}
	for _, r := range rows {
		sl, el := str(r["start_local"]), str(r["end_local"])
		b0, b1 := span(teamSlice(sl, 0, 10), teamSlice(sl, 11, 16), teamSlice(el, 11, 16))
		if b0 < a1 && b1 > a0 {
			return true, nil
		}
	}
	return false, nil
}

// teamdeskOpenShiftsFor is h.openShiftsFor: the open shifts in the next four weeks, with whether each clashes.
func (c *C) teamdeskOpenShiftsFor(uid int64) ([]M, error) {
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM open_shifts WHERE status = 'open' AND day >= ? AND day <= ? ORDER BY day, start, id`, today, addDays(today, 27))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, o := range rows {
		v := teamdeskOpenView(o)
		clash, err := c.teamdeskClash(uid, o)
		if err != nil {
			return nil, err
		}
		v["clash"] = clash
		out = append(out, v)
	}
	return out, nil
}

// teamdeskOpenShiftClaim is h.openShiftClaim(user, id).
func (c *C) teamdeskOpenShiftClaim(user *auth.User, id int64) (M, error) {
	o, err := c.One(`SELECT * FROM open_shifts WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if o == nil || str(o["status"]) == "cancelled" {
		return nil, notFound("Not found")
	}
	if str(o["status"]) != "open" {
		return nil, conflict("Someone already took that shift")
	}
	if str(o["day"]) < opsToday(c) {
		return nil, conflict("That shift has passed")
	}
	clash, err := c.teamdeskClash(user.ID, o)
	if err != nil {
		return nil, err
	}
	if clash {
		return nil, conflict("You're already on the schedule then")
	}
	day, start, end, pos := str(o["day"]), str(o["start"]), str(o["end_time"]), str(o["position"])
	r, err := c.Run(`INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)`, user.ID, day+" "+start, day+" "+end, orNil(pos))
	if err != nil {
		return nil, err
	}
	if _, err := c.Run(`UPDATE open_shifts SET status = 'claimed', claimed_by = ?, schedule_id = ?, claimed_at = ? WHERE id = ?`, user.ID, r.LastID, store.Now(), o["id"]); err != nil {
		return nil, err
	}
	warnings := []string{}
	if v, err := c.G("shiftConflicts", user.ID, day, start, end); err != nil {
		return nil, err
	} else {
		switch x := v.(type) {
		case []string:
			warnings = append(warnings, x...)
		case []any:
			for _, s := range x {
				warnings = append(warnings, str(s))
			}
		}
	}
	posPart, check := "", ""
	if pos != "" {
		posPart = " (" + pos + ")"
	}
	if len(warnings) > 0 {
		check = " Check: " + strings.Join(warnings, "; ") + "."
	}
	c.teamdeskTellManagers(c.safetyBiz()+": open shift taken", fmt.Sprintf("%s took %s %s–%s%s.%s", user.Name, day, start, end, posPart, check), "/open-shifts", fmt.Sprintf("open-%v", o["id"]))
	if err := c.AuditAs(user, "open_shift.claim", fmt.Sprintf("#%v %s %s-%s", o["id"], day, start, end), ""); err != nil {
		return nil, err
	}
	c.Notify("shifts")
	return M{"scheduleId": r.LastID, "warnings": warnings}, nil
}

/* ---------- staff handbook ---------- */

func teamdeskPolicySchema() *valid.ObjectS {
	return valid.Ordered("title", valid.String().Trim().MinMsg(1, "Give it a title").Max(80), "body", valid.String().Trim().MinMsg(10, "Write the policy").Max(20000))
}

func (c *C) teamdeskPolicy(id any) (store.Row, error) {
	p, err := c.One(`SELECT * FROM policies WHERE id = ? AND active = 1`, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, notFound("Not found")
	}
	return p, nil
}

func (c *C) teamdeskUnsignedFor(uid int64) ([]M, error) {
	rows, err := c.All(`SELECT p.id, p.title, p.body, p.version FROM policies p WHERE p.active = 1 AND NOT EXISTS (SELECT 1 FROM policy_signs s WHERE s.policy_id = p.id AND s.user_id = ? AND s.version = p.version) ORDER BY p.id`, uid)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"id": r["id"], "title": r["title"], "body": r["body"], "version": r["version"]})
	}
	return out, nil
}

func (c *C) teamdeskPolicySign(user *auth.User, id any) error {
	p, err := c.teamdeskPolicy(id)
	if err != nil {
		return err
	}
	_, err = c.Run(`INSERT INTO policy_signs (policy_id, user_id, version, at) VALUES (?,?,?,?) ON CONFLICT(policy_id, user_id) DO UPDATE SET version = excluded.version, at = excluded.at`,
		p["id"], user.ID, p["version"], store.Now())
	return err
}

func (c *C) teamdeskPolicyView(p store.Row, team []store.Row) (M, error) {
	signs, err := c.All(`SELECT user_id, at FROM policy_signs WHERE policy_id = ? AND version = ?`, p["id"], p["version"])
	if err != nil {
		return nil, err
	}
	signed := map[int64]bool{}
	for _, s := range signs {
		signed[i64(s["user_id"])] = true
	}
	n, missing := 0, []any{}
	for _, u := range team {
		if signed[i64(u["id"])] {
			n++
		} else {
			missing = append(missing, u["name"])
		}
	}
	return M{"id": p["id"], "title": p["title"], "version": p["version"], "updatedAt": p["updated_at"], "signed": n, "team": len(team), "missing": missing}, nil
}

/* ---------- when someone leaves ---------- */

func (c *C) teamdeskLeaver(id any) (store.Row, error) {
	l, err := c.One(`SELECT * FROM leavers WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if l == nil {
		return nil, notFound("Not found")
	}
	return l, nil
}

func (c *C) teamdeskLeaverView(l store.Row) (M, error) {
	u, err := c.One(`SELECT id, name, role, active FROM users WHERE id = ?`, l["user_id"])
	if err != nil {
		return nil, err
	}
	gear, err := c.All(`SELECT g.id, g.name, g.kind, g.tag FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL ORDER BY g.name COLLATE "C"`, l["user_id"])
	if err != nil {
		return nil, err
	}
	lastDay := str(l["last_day"])
	future, err := c.All(`SELECT id, start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) COLLATE "C" > ? ORDER BY start_local COLLATE "C", id`, l["user_id"], lastDay)
	if err != nil {
		return nil, err
	}
	open, err := c.N(`SELECT COUNT(*) c FROM shifts WHERE user_id = ? AND clock_out IS NULL`, l["user_id"])
	if err != nil {
		return nil, err
	}
	shiftsDetail := ""
	if len(future) > 0 {
		pl := "s"
		if len(future) == 1 {
			pl = ""
		}
		shiftsDetail = fmt.Sprintf("%d shift%s after %s", len(future), pl, lastDay)
	}
	clockDetail := ""
	if open > 0 {
		clockDetail = "Still clocked in"
	}
	names := []string{}
	for _, g := range gear {
		names = append(names, str(g["name"]))
	}
	dayOf := func(v any) string {
		if !truthy(v) {
			return ""
		}
		return teamcareSlice(str(v), 0, 10)
	}
	steps := []M{
		{"key": "shifts", "label": "Take them off future shifts", "done": len(future) == 0, "detail": shiftsDetail},
		{"key": "clock", "label": "Clocked out", "done": open == 0, "detail": clockDetail},
		{"key": "gear", "label": "Keys, uniforms and gear back", "done": len(gear) == 0, "detail": strings.Join(names, ", ")},
		{"key": "final_pay", "label": "Final pay done", "done": truthy(l["final_pay_at"]), "detail": dayOf(l["final_pay_at"])},
		{"key": "interview", "label": "Exit conversation", "done": truthy(l["interview_at"]), "detail": dayOf(l["interview_at"])},
		{"key": "access", "label": "PIN turned off", "done": u == nil || !truthy(u["active"]), "detail": ""},
	}
	left := 0
	for _, s := range steps {
		if s["done"] != true {
			left++
		}
	}
	var name, role any = "Unknown", nil
	if u != nil {
		name, role = u["name"], u["role"]
	}
	return M{"id": l["id"], "userId": l["user_id"], "name": name, "role": role, "lastDay": l["last_day"], "reason": l["reason"], "rehire": l["rehire"], "exitNotes": l["exit_notes"],
		"createdAt": l["created_at"], "closedAt": orNil(l["closed_at"]), "steps": steps, "left": left}, nil
}

// teamdeskLeaverSchema is leaverSchema (plus extra fields from .extend, which go after its own keys).
func teamdeskLeaverSchema(extra ...any) *valid.ObjectS {
	pairs := []any{"reason", valid.Enum(teamdeskReasons...).Default("quit"), "rehire", valid.Enum("yes", "no", "maybe").Default("maybe"),
		"exitNotes", valid.String().Trim().Max(2000).Default("")}
	return valid.Ordered(append(pairs, extra...)...)
}

func (a *App) registerTeamDesk(rt *router) {
	a.G["timesheetFor"] = func(c *C, args ...any) (any, error) {
		t, err := c.teamdeskTimesheetFor(i64(args[0]))
		if err != nil || t == nil {
			return nil, err
		}
		return t, nil
	}
	a.G["timesheetSign"] = func(c *C, args ...any) (any, error) { return nil, c.teamdeskTimesheetSign(args[0].(*auth.User)) }
	a.G["openShiftsFor"] = func(c *C, args ...any) (any, error) { return c.teamdeskOpenShiftsFor(i64(args[0])) }
	a.G["openShiftClaim"] = func(c *C, args ...any) (any, error) {
		return c.teamdeskOpenShiftClaim(args[0].(*auth.User), i64(args[1]))
	}
	a.G["policiesFor"] = func(c *C, args ...any) (any, error) { return c.teamdeskUnsignedFor(i64(args[0])) }
	a.G["policySign"] = func(c *C, args ...any) (any, error) { return nil, c.teamdeskPolicySign(args[0].(*auth.User), args[1]) }

	/* ================= timesheet sign-off ================= */
	rt.staff("GET /timesheets", "manager", func(c *C) error {
		week := c.teamdeskLastWeek()
		if w, ok := safetyQ(c, "week"); ok && backbarValidDay(w) {
			week = backWeekStartOf(w, c.teamdeskWeekStartDow())
		}
		tz := opsTZ(c)
		a, _ := opsDayBounds(week, tz)
		_, z := opsDayBounds(addDays(week, 6), tz)
		people, err := c.All(`SELECT DISTINCT u.id, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in COLLATE "C" >= ? AND s.clock_in COLLATE "C" < ? AND s.clock_out IS NOT NULL`, a, z)
		if err != nil {
			return err
		}
		sort.SliceStable(people, func(i, j int) bool {
			if x := upkeepCmp(str(people[i]["name"]), str(people[j]["name"])); x != 0 {
				return x < 0
			}
			return i64(people[i]["id"]) < i64(people[j]["id"])
		})
		list := []M{}
		counts := map[string]int{}
		for _, p := range people {
			w, err := c.teamdeskWeekShifts(p["id"], week)
			if err != nil {
				return err
			}
			s, err := c.One(`SELECT t.*, r.name resolver FROM timesheet_signoffs t LEFT JOIN users r ON r.id = t.resolved_by WHERE t.week = ? AND t.user_id = ?`, week, p["id"])
			if err != nil {
				return err
			}
			status := "waiting"
			var note, resolveNote string
			var signedAt, signedHours, resolvedBy any
			changed := false
			if s != nil {
				switch {
				case truthy(s["ok"]):
					status = "signed"
				case truthy(s["resolved_at"]):
					status = "resolved"
				default:
					status = "questioned"
				}
				note, resolveNote = str(s["note"]), str(s["resolve_note"])
				signedAt, signedHours, resolvedBy = orNil(s["at"]), s["hours"], orNil(s["resolver"])
				changed = teamdeskR2(f64(s["hours"])) != w.hours
			}
			var oldNote any
			if s == nil {
				if oldNote, err = c.teamdeskOldWeekNote(p["id"], week, str(p["name"])); err != nil {
					return err
				}
			}
			counts[status]++
			list = append(list, M{"userId": p["id"], "name": p["name"], "hours": w.hours, "shifts": w.shifts, "stillOpen": w.stillOpen, "status": status, "note": note,
				"signedAt": signedAt, "signedHours": signedHours, "changed": changed, "resolvedBy": resolvedBy, "resolveNote": resolveNote, "overlapsOldWeek": oldNote})
		}
		return c.JSON(M{"week": week, "to": addDays(week, 6), "on": c.S()["timesheet_signoff"] == "1",
			"counts": M{"signed": counts["signed"], "questioned": counts["questioned"], "resolved": counts["resolved"], "waiting": counts["waiting"]}, "list": list})
	})
	rt.staff("POST /timesheets/{week}/{userId}/resolve", "manager", func(c *C) error {
		week := c.Param("week")
		n, ok := huddleJSNumber(c.Param("userId"))
		var s store.Row
		if backbarValidDay(week) && ok && n == math.Trunc(n) && !math.IsInf(n, 0) {
			var err error
			s, err = c.One(`SELECT * FROM timesheet_signoffs WHERE week = ? AND user_id = ?`, week, int64(n))
			if err != nil {
				return err
			}
		}
		if s == nil || truthy(s["ok"]) {
			return notFound("Not found")
		}
		if truthy(s["resolved_at"]) {
			return conflict("Already sorted out")
		}
		b, err := c.Body(valid.Ordered("note", valid.String().Trim().Max(300).Default("")))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE timesheet_signoffs SET resolved_by = ?, resolved_at = ?, resolve_note = ? WHERE week = ? AND user_id = ?`, c.U.ID, store.Now(), b["note"], week, int64(n)); err != nil {
			return err
		}
		if err := c.Audit("timesheet.resolve", fmt.Sprintf("user %s week %s", fmtJSNum(n), week)); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= open shifts ================= */
	rt.staff("GET /open-shifts", "staff", func(c *C) error {
		today := opsToday(c)
		if c.U.Role == "staff" {
			list, err := c.teamdeskOpenShiftsFor(c.U.ID)
			if err != nil {
				return err
			}
			return c.JSON(M{"today": today, "list": list})
		}
		rows, err := c.All(`SELECT o.*, u.name claimed_name FROM open_shifts o LEFT JOIN users u ON u.id = o.claimed_by WHERE o.day >= ? ORDER BY o.day, o.start, o.id`, addDays(today, -7))
		if err != nil {
			return err
		}
		list := []M{}
		for _, o := range rows {
			list = append(list, teamdeskOpenView(o))
		}
		return c.JSON(M{"today": today, "list": list})
	})
	rt.staff("POST /open-shifts", "manager", func(c *C) error {
		b, err := c.teamdeskOpenBody()
		if err != nil {
			return err
		}
		date, start, end, pos := str(b["date"]), str(b["start"]), str(b["end"]), str(b["position"])
		if date < opsToday(c) {
			return bad("That day has passed")
		}
		count := i64(b["count"])
		ids := []int64{}
		for i := int64(0); i < count; i++ {
			r, err := c.Run(`INSERT INTO open_shifts (day, start, end_time, position, note, created_by, created_at) VALUES (?,?,?,?,?,?,?)`, date, start, end, pos, b["note"], c.U.ID, store.Now())
			if err != nil {
				return err
			}
			ids = append(ids, r.LastID)
		}
		posPart := ""
		if pos != "" {
			posPart = ", " + pos
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff"}, M{"title": c.safetyBiz() + ": shift up for grabs", "body": fmt.Sprintf("%s %s–%s%s. Take it from the clock-in screen.", date, start, end, posPart),
			"tag": fmt.Sprintf("open-%d", ids[0]), "url": "/open-shifts"}, 0)
		if err := c.Audit("open_shift.add", fmt.Sprintf("%s %s-%s x%d", date, start, end, count)); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"ids": ids})
	})
	rt.staff("DELETE /open-shifts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM open_shifts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if o == nil || str(o["status"]) == "cancelled" {
			return notFound("Not found")
		}
		if str(o["status"]) != "open" {
			return conflict("Someone already took it. Change the schedule instead.")
		}
		if _, err := c.Run(`UPDATE open_shifts SET status = 'cancelled' WHERE id = ?`, o["id"]); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})
	rt.staff("POST /open-shifts/{id}/claim", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.teamdeskOpenShiftClaim(c.U, id)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "scheduleId": r["scheduleId"], "warnings": r["warnings"]})
	})

	/* ================= staff handbook ================= */
	rt.staff("GET /policies", "staff", func(c *C) error {
		team, err := c.All(`SELECT id, name FROM users WHERE active = 1 ORDER BY name COLLATE "C", id`)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT * FROM policies WHERE active = 1 ORDER BY id`)
		if err != nil {
			return err
		}
		unsigned, err := c.teamdeskUnsignedFor(c.U.ID)
		if err != nil {
			return err
		}
		mine := map[int64]bool{}
		for _, p := range unsigned {
			mine[i64(p["id"])] = true
		}
		list := []M{}
		for _, p := range rows {
			if c.U.Role == "staff" {
				list = append(list, M{"id": p["id"], "title": p["title"], "version": p["version"], "updatedAt": p["updated_at"], "needsSign": mine[i64(p["id"])]})
				continue
			}
			v, err := c.teamdeskPolicyView(p, team)
			if err != nil {
				return err
			}
			v["needsSign"] = mine[i64(p["id"])]
			list = append(list, v)
		}
		return c.JSON(M{"list": list})
	})
	rt.staff("GET /policies/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.teamdeskPolicy(id)
		if err != nil {
			return err
		}
		mine, err := c.One(`SELECT version, at FROM policy_signs WHERE policy_id = ? AND user_id = ?`, p["id"], c.U.ID)
		if err != nil {
			return err
		}
		var my any
		if mine != nil {
			my = M{"version": mine["version"], "at": mine["at"], "current": i64(mine["version"]) == i64(p["version"])}
		}
		return c.JSON(M{"id": p["id"], "title": p["title"], "body": p["body"], "version": p["version"], "updatedAt": p["updated_at"], "mySign": my})
	})
	rt.staff("POST /policies", "manager", func(c *C) error {
		b, err := c.Body(teamdeskPolicySchema())
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO policies (title, body, updated_at) VALUES (?,?,?)`, b["title"], b["body"], store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("policy.add", str(b["title"])); err != nil {
			return err
		}
		c.Notify("policies")
		return c.JSON(M{"id": r.LastID})
	})
	// Changing the wording makes a new version that everyone signs again; a new title alone does not.
	rt.staff("PUT /policies/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.teamdeskPolicy(id)
		if err != nil {
			return err
		}
		b, err := c.Body(teamdeskPolicySchema())
		if err != nil {
			return err
		}
		bump := str(b["body"]) != str(p["body"])
		version := i64(p["version"])
		updated := p["updated_at"]
		suffix := ""
		if bump {
			version++
			updated = store.Now()
			suffix = fmt.Sprintf(" v%d", version)
		}
		if _, err := c.Run(`UPDATE policies SET title = ?, body = ?, version = ?, updated_at = ? WHERE id = ?`, b["title"], b["body"], version, updated, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("policy.edit", str(b["title"])+suffix); err != nil {
			return err
		}
		c.Notify("policies")
		return c.JSON(M{"ok": true, "version": version})
	})
	rt.staff("DELETE /policies/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.teamdeskPolicy(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE policies SET active = 0 WHERE id = ?`, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("policy.remove", str(p["title"])); err != nil {
			return err
		}
		c.Notify("policies")
		return c.OK()
	})
	rt.staff("POST /policies/{id}/sign", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := c.teamdeskPolicySign(c.U, id); err != nil {
			return err
		}
		c.Notify("policies")
		return c.OK()
	})

	/* ================= when someone leaves ================= */
	rt.staff("GET /leavers", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM leavers WHERE closed_at IS NULL OR closed_at >= ? ORDER BY last_day DESC, id DESC`, addDays(opsToday(c), -90)+" 00:00:00")
		if err != nil {
			return err
		}
		list := []M{}
		for _, l := range rows {
			v, err := c.teamdeskLeaverView(l)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		return c.JSON(M{"list": list})
	})
	rt.staff("POST /leavers", "manager", func(c *C) error {
		b, err := c.Body(teamdeskLeaverSchema("userId", valid.Int().Positive(), "lastDay", safetyDayField("Pick their last day")))
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT * FROM users WHERE id = ?`, b["userId"])
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Unknown team member")
		}
		if i64(u["id"]) == c.U.ID {
			return bad("You can't start this for yourself")
		}
		if str(u["role"]) == "owner" && c.U.Role != "owner" {
			return forbidden("Not allowed")
		}
		dup, err := c.One(`SELECT 1 x FROM leavers WHERE user_id = ? AND closed_at IS NULL`, u["id"])
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("Already on the list")
		}
		r, err := c.Run(`INSERT INTO leavers (user_id, last_day, reason, rehire, exit_notes, created_by, created_at) VALUES (?,?,?,?,?,?,?)`, u["id"], b["lastDay"], b["reason"], b["rehire"], b["exitNotes"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("leaver.add", fmt.Sprintf("%s last day %s", str(u["name"]), str(b["lastDay"]))); err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID})
	})
	leaverOf := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		return c.teamdeskLeaver(id)
	}
	rt.staff("PUT /leavers/{id}", "manager", func(c *C) error {
		l, err := leaverOf(c)
		if err != nil {
			return err
		}
		b, err := c.Body(teamdeskLeaverSchema("lastDay", safetyDayField("Pick their last day")))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE leavers SET last_day = ?, reason = ?, rehire = ?, exit_notes = ? WHERE id = ?`, b["lastDay"], b["reason"], b["rehire"], b["exitNotes"], l["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /leavers/{id}/step", "manager", func(c *C) error {
		l, err := leaverOf(c)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("step", valid.Enum("final_pay", "interview"), "done", valid.Bool().Default(true)))
		if err != nil {
			return err
		}
		if truthy(l["closed_at"]) {
			return conflict("This checklist is closed")
		}
		col := "interview_at"
		if str(b["step"]) == "final_pay" {
			col = "final_pay_at"
		}
		var at any
		if b["done"] == true {
			at = store.Now()
		}
		if _, err := c.Run(`UPDATE leavers SET `+col+` = ? WHERE id = ?`, at, l["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /leavers/{id}/clear-shifts", "manager", func(c *C) error {
		l, err := leaverOf(c)
		if err != nil {
			return err
		}
		if truthy(l["closed_at"]) {
			return conflict("This checklist is closed")
		}
		rows, err := c.All(`SELECT id FROM schedule WHERE user_id = ? AND substr(start_local,1,10) COLLATE "C" > ?`, l["user_id"], l["last_day"])
		if err != nil {
			return err
		}
		for _, r := range rows {
			if _, err := c.Run(`DELETE FROM schedule WHERE id = ?`, r["id"]); err != nil {
				return err
			}
		}
		if err := c.Audit("leaver.clear_shifts", fmt.Sprintf("user %v: %d", l["user_id"], len(rows))); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"ok": true, "removed": len(rows)})
	})
	rt.staff("POST /leavers/{id}/close", "manager", func(c *C) error {
		l, err := leaverOf(c)
		if err != nil {
			return err
		}
		if truthy(l["closed_at"]) {
			return conflict("Already closed")
		}
		v, err := c.teamdeskLeaverView(l)
		if err != nil {
			return err
		}
		if v["left"].(int) > 0 {
			todo := []string{}
			for _, s := range v["steps"].([]M) {
				if s["done"] != true {
					todo = append(todo, strings.ToLower(str(s["label"])))
				}
			}
			return conflict("Still to do: " + strings.Join(todo, ", "))
		}
		if _, err := c.Run(`UPDATE leavers SET closed_at = ? WHERE id = ?`, store.Now(), l["id"]); err != nil {
			return err
		}
		if err := c.Audit("leaver.close", str(v["name"])); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /leavers/{id}", "manager", func(c *C) error {
		l, err := leaverOf(c)
		if err != nil {
			return err
		}
		if truthy(l["closed_at"]) {
			return conflict("Already closed")
		}
		if _, err := c.Run(`DELETE FROM leavers WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		return c.OK()
	})
}
