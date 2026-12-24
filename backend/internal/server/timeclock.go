package server

// Port of server/src/timeclock.js: the wall time clock (own device token), punches, breaks,
// time cards and "who's on now".

import (
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerTimeClock) }

// timeclockFirst is name.split(' ')[0].
func timeclockFirst(n string) string { return strings.Split(n, " ")[0] }

func timeclockHours(a, b string) float64 {
	end := float64(time.Now().UnixMilli())
	if b != "" {
		end = teamMs(b)
	}
	return math.Max(0, (end-teamMs(a))/3600000)
}
func timeclockBreakMin(s store.Row) float64 {
	m := f64(s["break_minutes"])
	if bs := str(s["break_started"]); bs != "" {
		m += timeclockHours(bs, "") * 60
	}
	return m
}
func timeclockWorked(s store.Row) float64 {
	return math.Max(0, timeclockHours(str(s["clock_in"]), str(s["clock_out"]))-timeclockBreakMin(s)/60)
}
func (c *C) timeclockLocalHM() string { return time.Now().In(loadTZ(c.teamTZ())).Format("15:04") }

func (c *C) timeclockOpenShift(uid int64) (store.Row, error) {
	return c.One(`SELECT * FROM shifts WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1`, uid)
}

// timeclockShift is the shift shiftNow() picks: the schedule row, its end as local 'YYYY-MM-DD HH:MM' and whether
// that end is the day after the shift's date.
type timeclockShift struct {
	row     store.Row
	endAt   string
	nextDay bool
}

// timeclockWallMin is wallMin(stamp): minutes on the wall clock of a local 'YYYY-MM-DD HH:MM'.
func timeclockWallMin(stamp string) (int64, bool) {
	t, err := time.Parse("2006-01-02 15:04", stamp)
	if err != nil {
		return 0, false
	}
	return t.Unix() / 60, true
}

// timeclockShiftNow is Node's shiftNow(uid, today, now): today's shifts plus yesterday's shifts that run past
// midnight (an end at or before the start is the next morning); the one covering now wins (the latest-starting one
// if two overlap), otherwise the nearest (closest start or end, the earlier start on a tie). Nil when none.
func (c *C) timeclockShiftNow(uid any, today, now string) (*timeclockShift, error) {
	rows, err := c.All(`SELECT start_local, end_local, role_note FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ? ORDER BY start_local, id`, uid, addDays(today, -1), today)
	if err != nil {
		return nil, err
	}
	n, _ := timeclockWallMin(now)
	var best *timeclockShift
	var bestCovers bool
	var bestDist, bestA int64
	for _, x := range rows {
		st, en := str(x["start_local"]), str(x["end_local"])
		if len(st) < 16 || len(en) < 16 {
			continue
		}
		day := st[:10]
		nextDay := en[11:16] <= st[11:16]
		if day < today && !nextDay {
			continue
		}
		endAt := en[:16]
		if nextDay {
			endAt = addDays(day, 1) + " " + en[11:16]
		}
		a, ok1 := timeclockWallMin(st[:16])
		b, ok2 := timeclockWallMin(endAt)
		if !ok1 || !ok2 {
			continue
		}
		covers := a <= n && n < b
		var dist int64
		if !covers {
			da, db := n-a, n-b
			if da < 0 {
				da = -da
			}
			if db < 0 {
				db = -db
			}
			dist = min(da, db)
		}
		if best == nil || (covers && !bestCovers) || (covers && bestCovers && a >= bestA) || (!covers && !bestCovers && dist < bestDist) {
			best = &timeclockShift{row: x, endAt: endAt, nextDay: nextDay}
			bestCovers, bestDist, bestA = covers, dist, a
		}
	}
	return best, nil
}

// timeclockWhosOn is Node's whosOn(): everyone on the clock now.
func (c *C) timeclockWhosOn() ([]M, error) {
	today := c.teamToday()
	start, _ := teamDayBounds(today, c.teamTZ())
	now := time.Now().In(loadTZ(c.teamTZ())).Format("2006-01-02 15:04")
	rows, err := c.All(`SELECT s.*, u.name, u.role, u.tip_role FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL ORDER BY s.clock_in`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, s := range rows {
		sched, err := c.timeclockShiftNow(s["user_id"], today, now)
		if err != nil {
			return nil, err
		}
		pos := str(s["tip_role"])
		var end, endAt any
		nextDay := false
		if sched != nil {
			if rn := str(sched.row["role_note"]); rn != "" {
				pos = rn
			}
			end, endAt, nextDay = sched.endAt[11:], sched.endAt, sched.nextDay
		}
		out = append(out, M{"userId": s["user_id"], "name": s["name"], "role": s["role"], "position": pos, "since": s["clock_in"], "onBreak": truthy(s["break_started"]), "breakSince": s["break_started"],
			"hours": teamR(timeclockWorked(s), 100), "scheduledEnd": end, "nextDay": nextDay, "scheduledEndAt": endAt, "overnight": str(s["clock_in"]) < start})
	}
	return out, nil
}

// timeclockCard is Node's timeCard(uid).
func (c *C) timeclockCard(uid int64) (M, error) {
	s := c.S()
	tz := c.teamTZ()
	today := c.teamToday()
	wsd := payWeekStartDow(s)
	weekStart := addDays(today, -(((dow(today)-wsd)%7 + 7) % 7))
	a0, _ := teamDayBounds(weekStart, tz)
	t0, _ := teamDayBounds(today, tz)
	rows, err := c.All(`SELECT * FROM shifts WHERE user_id = ? AND (clock_out IS NULL OR clock_out >= ?) ORDER BY clock_in`, uid, a0)
	if err != nil {
		return nil, err
	}
	var todayH, weekH float64
	for _, x := range rows {
		ci, co := str(x["clock_in"]), str(x["clock_out"])
		if co == "" || co >= t0 {
			st := ci
			if st < t0 {
				st = t0
			}
			todayH += math.Max(0, timeclockHours(st, co)-timeclockBreakMin(x)/60)
		}
		st := ci
		if st < a0 {
			st = a0
		}
		weekH += math.Max(0, timeclockHours(st, co)-timeclockBreakMin(x)/60)
	}
	sched, err := c.All(`SELECT start_local, end_local, role_note FROM schedule WHERE user_id = ? AND substr(start_local,1,10) = ? ORDER BY start_local`, uid, today)
	if err != nil {
		return nil, err
	}
	// last night's shift that runs past midnight and is still going: shown first, marked lastNight
	night, err := c.All(`SELECT start_local, end_local, role_note FROM schedule WHERE user_id = ? AND substr(start_local,1,10) = ? ORDER BY start_local, id`, uid, addDays(today, -1))
	if err != nil {
		return nil, err
	}
	nowMin, _ := timeclockWallMin(time.Now().In(loadTZ(tz)).Format("2006-01-02 15:04"))
	schedOut := []M{}
	for _, x := range night {
		st, en := str(x["start_local"]), str(x["end_local"])
		if len(st) < 16 || len(en) < 16 || !(en[11:16] <= st[11:16]) {
			continue
		}
		if e, ok := timeclockWallMin(today + " " + en[11:16]); !ok || e <= nowMin {
			continue
		}
		schedOut = append(schedOut, M{"start": st[11:], "end": en[11:], "nextDay": true, "position": str(x["role_note"]), "lastNight": true})
	}
	for _, x := range sched {
		schedOut = append(schedOut, M{"start": teamSlice(str(x["start_local"]), 11, 99), "end": teamSlice(str(x["end_local"]), 11, 99), "nextDay": timeclockEndsNextDay(x), "position": str(x["role_note"]), "lastNight": false})
	}
	next, err := c.One(`SELECT start_local, end_local, role_note FROM schedule WHERE user_id = ? AND start_local > ? ORDER BY start_local LIMIT 1`, uid, today+" "+c.timeclockLocalHM())
	if err != nil {
		return nil, err
	}
	var nextOut any
	if next != nil {
		nextOut = M{"start": next["start_local"], "end": teamSlice(str(next["end_local"]), 11, 99), "nextDay": timeclockEndsNextDay(next), "position": str(next["role_note"])}
	}
	cur, err := c.timeclockOpenShift(uid)
	if err != nil {
		return nil, err
	}
	ot := teamOr(s["ot_weekly_hours"], 40)
	recentRows, err := c.All(`SELECT clock_in, clock_out, break_minutes FROM shifts WHERE user_id = ? AND clock_out IS NOT NULL ORDER BY id DESC LIMIT 5`, uid)
	if err != nil {
		return nil, err
	}
	recent := []M{}
	for _, x := range recentRows {
		recent = append(recent, M{"in": x["clock_in"], "out": x["clock_out"], "hours": teamR(timeclockWorked(x), 100)})
	}
	card := M{"todayHours": teamR(todayH, 100), "weekHours": teamR(weekH, 100), "weekStart": weekStart, "overtimeAt": ot, "overtimeHours": teamR(math.Max(0, weekH-ot), 100),
		"scheduledToday": schedOut, "next": nextOut, "clockedIn": cur != nil, "since": nil, "onBreak": false, "breakMinutes": 0, "recent": recent}
	if cur != nil {
		card["since"], card["onBreak"], card["breakMinutes"] = cur["clock_in"], truthy(cur["break_started"]), roundJS(timeclockBreakMin(cur))
	}
	return card, nil
}

// timeclockPunch is Node's punch(user, action, ip, source).
func (c *C) timeclockPunch(u *auth.User, action, ip, source string) (M, error) {
	cur, err := c.timeclockOpenShift(u.ID)
	if err != nil {
		return nil, err
	}
	t := store.Now()
	if action == "auto" {
		action = "in"
		if cur != nil {
			action = "out"
		}
	}
	if action == "in" {
		if cur != nil {
			return nil, conflict(timeclockFirst(u.Name) + " is already clocked in")
		}
		if _, err := c.Run(`INSERT INTO shifts (user_id, clock_in, source) VALUES (?, ?, ?)`, u.ID, t, source); err != nil {
			return nil, err
		}
		// the shift being clocked into: today's, or last night's that runs past midnight (the one covering now, else the nearest)
		now := time.Now().In(loadTZ(c.teamTZ())).Format("2006-01-02 15:04")
		sched, err := c.timeclockShiftNow(u.ID, c.teamToday(), now)
		if err != nil {
			return nil, err
		}
		late := 0
		var shiftStart any
		if sched != nil {
			st := str(sched.row["start_local"])[:16]
			a, _ := timeclockWallMin(st)
			n, _ := timeclockWallMin(now)
			late = int(n - a)
			shiftStart = st
		}
		detail := source
		if late > 5 {
			detail += fmt.Sprintf(", %d min late", late)
		}
		if err := c.AuditAs(u, "shift.in", detail, ip); err != nil {
			return nil, err
		}
		lm, early := 0, 0
		if late > 5 {
			lm = late
		}
		if late < -15 {
			early = -late
		}
		return M{"action": "in", "lateMinutes": lm, "early": early, "shiftStart": shiftStart}, nil
	}
	if cur == nil {
		return nil, conflict(timeclockFirst(u.Name) + " is not clocked in")
	}
	switch action {
	case "break_start":
		if truthy(cur["break_started"]) {
			return nil, conflict("Already on break")
		}
		if _, err := c.Run(`UPDATE shifts SET break_started = ? WHERE id = ?`, t, cur["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(u, "shift.break", "start", ip); err != nil {
			return nil, err
		}
		return M{"action": "break_start"}, nil
	case "break_end":
		if !truthy(cur["break_started"]) {
			return nil, conflict("Not on break")
		}
		mins := roundJS(timeclockHours(str(cur["break_started"]), "") * 60)
		if _, err := c.Run(`UPDATE shifts SET break_minutes = break_minutes + ?, break_started = NULL WHERE id = ?`, mins, cur["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(u, "shift.break", fmt.Sprintf("end, %d min", mins), ip); err != nil {
			return nil, err
		}
		return M{"action": "break_end", "breakMinutes": mins}, nil
	case "out":
		var extra int64
		if bs := str(cur["break_started"]); bs != "" {
			extra = roundJS(timeclockHours(bs, "") * 60)
		}
		if _, err := c.Run(`UPDATE shifts SET clock_out = ?, break_minutes = break_minutes + ?, break_started = NULL WHERE id = ?`, t, extra, cur["id"]); err != nil {
			return nil, err
		}
		done, err := c.Get(`SELECT * FROM shifts WHERE id = ?`, cur["id"])
		if err != nil {
			return nil, err
		}
		h := teamR(timeclockWorked(done), 100)
		if err := c.AuditAs(u, "shift.out", fmtJSNum(h)+" h", ip); err != nil {
			return nil, err
		}
		return M{"action": "out", "hours": h}, nil
	}
	return nil, bad("Unknown action")
}

func (c *C) timeclockAuth() error {
	cl, ok := c.a.sess.VerifyDevice("clock", c.R.Header.Get("X-Clock"))
	if ok {
		v := c.S()["clock_version"]
		if v == "" {
			v = "1"
		}
		if str(cl["loc"]) == c.Slug() && timeclockClaimStr(cl["v"]) == v {
			return nil
		}
	}
	return fail(http.StatusUnauthorized, "This time clock is signed out. A manager needs to set it up again.")
}

func timeclockClaimStr(v any) string {
	if f, ok := v.(float64); ok {
		return fmtJSNum(f)
	}
	return str(v)
}

// timeclockNotes is h.handoffFor?.(uid) || [].
func (c *C) timeclockNotes(uid int64) (any, error) {
	v, err := c.G("handoffFor", uid)
	if err != nil || truthy(v) {
		return v, err
	}
	return []any{}, nil
}

// timeclockLockExtras is Node's lockExtras(user): the next two weeks of shifts, open time off, gear held and quizzes to do.
func (c *C) timeclockLockExtras(uid int64) (M, error) {
	today := c.teamToday()
	rows, err := c.All(`SELECT s.id, s.start_local, s.end_local, s.role_note, (SELECT w.status FROM shift_swaps w WHERE w.schedule_id = s.id AND w.status IN ('open','claimed') LIMIT 1) swap, (SELECT w.id FROM shift_swaps w WHERE w.schedule_id = s.id AND w.status IN ('open','claimed') LIMIT 1) swap_id FROM schedule s WHERE s.user_id = ? AND substr(s.start_local,1,10) >= ? AND substr(s.start_local,1,10) <= ? ORDER BY s.start_local LIMIT 30`, uid, today, addDays(today, 13))
	if err != nil {
		return nil, err
	}
	upcoming := []M{}
	for _, x := range rows {
		st := str(x["start_local"])
		upcoming = append(upcoming, M{"id": x["id"], "day": teamSlice(st, 0, 10), "start": teamSlice(st, 11, 99), "end": teamSlice(str(x["end_local"]), 11, 99), "nextDay": timeclockEndsNextDay(x), "position": str(x["role_note"]),
			"swap": orNil(x["swap"]), "swapId": orNil(x["swap_id"])})
	}
	timeOff, err := c.All(`SELECT id, start_date, end_date, reason, status FROM time_off WHERE user_id = ? AND end_date >= ? AND status IN ('pending','approved') ORDER BY start_date LIMIT 10`, uid, today)
	if err != nil {
		return nil, err
	}
	gear, err := c.All(`SELECT g.id, g.name, g.kind, g.tag FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL ORDER BY g.name`, uid)
	if err != nil {
		return nil, err
	}
	quizzes, err := c.All(`SELECT q.id, q.title FROM quizzes q WHERE q.active = 1 AND NOT EXISTS (SELECT 1 FROM quiz_attempts a WHERE a.quiz_id = q.id AND a.user_id = ? AND a.passed = 1) ORDER BY q.id`, uid)
	if err != nil {
		return nil, err
	}
	u, err := c.One(`SELECT hourly_cents FROM users WHERE id = ?`, uid)
	if err != nil {
		return nil, err
	}
	var hourly int64
	if u != nil {
		hourly = i64(u["hourly_cents"])
	}
	swaps, err := c.peopleOpenSwapsFor(uid)
	if err != nil {
		return nil, err
	}
	openSwaps := []M{}
	for _, w := range swaps {
		st := str(w["start_local"])
		openSwaps = append(openSwaps, M{"id": w["id"], "day": teamSlice(st, 0, 10), "start": teamSlice(st, 11, 99), "end": teamSlice(str(w["end_local"]), 11, 99), "nextDay": timeclockEndsNextDay(w), "position": str(w["role_note"]),
			"from": timeclockFirst(str(w["from_name"])), "note": str(w["note"])})
	}
	avail, err := c.peopleAvailabilityOf(uid)
	if err != nil {
		return nil, err
	}
	lineup, err := c.G("lineupFor", today)
	if err != nil {
		return nil, err
	}
	sidework, err := c.G("sideworkFor", uid)
	if err != nil {
		return nil, err
	}
	if sidework == nil {
		sidework = []M{}
	}
	survey, err := c.G("surveyFor", uid)
	if err != nil {
		return nil, err
	}
	timesheet, err := c.G("timesheetFor", uid)
	if err != nil {
		return nil, err
	}
	openShifts, err := c.G("openShiftsFor", uid)
	if err != nil {
		return nil, err
	}
	if openShifts == nil {
		openShifts = []M{}
	}
	policies, err := c.G("policiesFor", uid)
	if err != nil {
		return nil, err
	}
	if policies == nil {
		policies = []M{}
	}
	pto, err := c.G("ptoFor", uid)
	if err != nil {
		return nil, err
	}
	gearCheck, err := c.G("gearCheckFor", uid)
	if err != nil {
		return nil, err
	}
	if gearCheck == nil {
		gearCheck = []M{}
	}
	blackouts, err := c.backroomUpcomingBlackouts()
	if err != nil {
		return nil, err
	}
	return M{"upcoming": upcoming, "timeOff": timeOff, "gear": gear, "gearCheck": gearCheck, "quizzes": quizzes, "hourlyCents": hourly, "openSwaps": openSwaps, "availability": avail, "lineup": lineup, "sidework": sidework,
		"survey": survey, "timesheet": timesheet, "openShifts": openShifts, "policies": policies, "pto": pto, "blackouts": blackouts}, nil
}

func (a *App) registerTimeClock(rt *router) {
	a.G["whosOn"] = func(c *C, args ...any) (any, error) { return c.timeclockWhosOn() }
	a.G["timeCard"] = func(c *C, args ...any) (any, error) { return c.timeclockCard(i64(args[0])) }
	a.G["punch"] = func(c *C, args ...any) (any, error) {
		src := "clock"
		if len(args) > 3 {
			src = str(args[3])
		}
		return c.timeclockPunch(args[0].(*auth.User), str(args[1]), str(args[2]), src)
	}

	rt.staff("POST /timeclock/start", "manager", func(c *C) error {
		v := c.S()["clock_version"]
		if v == "" {
			v = "1"
		}
		now := time.Now()
		tok, err := a.sess.SignDevice("clock", jwt.MapClaims{"kind": "clock", "loc": c.Slug(), "v": v, "iat": now.Unix(), "exp": now.Add(365 * 24 * time.Hour).Unix()})
		if err != nil {
			return err
		}
		if err := c.Audit("clock.device", "started"); err != nil {
			return err
		}
		return c.JSON(M{"token": tok, "loc": c.Slug()})
	})
	rt.staff("POST /timeclock/signout-all", "manager", func(c *C) error {
		v := c.S()["clock_version"]
		if v == "" {
			v = "1"
		}
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"clock_version": fmtJSNum(teamJSNumber(v) + 1)}); err != nil {
			return err
		}
		c.Refresh()
		if err := c.Audit("clock.device", "all signed out"); err != nil {
			return err
		}
		return c.OK()
	})

	rt.pub("GET /api/clock", func(c *C) error {
		if err := c.timeclockAuth(); err != nil {
			return err
		}
		s := c.S()
		on, err := c.timeclockWhosOn()
		if err != nil {
			return err
		}
		list := []M{}
		for _, p := range on {
			list = append(list, M{"name": timeclockFirst(str(p["name"])), "position": p["position"], "since": p["since"], "onBreak": p["onBreak"], "breakSince": p["breakSince"]})
		}
		var brk any = 0
		if s["break_after_hours"] != "" {
			brk = num(s["break_after_hours"])
		}
		return c.JSON(M{"business": M{"name": s["business_name"], "accent": s["accent"], "logo": c.logoURL()}, "tz": c.teamTZ(), "message": s["clock_message"], "on": list,
			"breakReminderHours": brk, "declareTips": s["declare_tips"] == "1", "pulse": s["shift_pulse"] != "0", "punchPhoto": s["punch_photo"] == "1", "handoff": s["handoff_notes"] != "0", "otGuard": s["ot_guard"] == "1"})
	})

	pin := func() *valid.StringS { return valid.String().Regex(`^\d{4,8}$`) }
	rt.pub("POST /api/clock/punch", func(c *C) error {
		if err := c.timeclockAuth(); err != nil {
			return err
		}
		ip := c.IP()
		if wait := a.lockout.Blocked(ip); wait > 0 {
			return fail(http.StatusTooManyRequests, fmt.Sprintf("Too many wrong PINs. Try again in %ds.", wait))
		}
		b, err := c.Body(valid.Ordered(
			"pin", valid.String().RegexMsg(`^\d{4,8}$`, "Enter your PIN"),
			"action", valid.Enum("check", "in", "out", "break_start", "break_end", "note", "pulse").Default("check"),
			"managerPin", pin().Optional(),
			"photo", valid.String().Max(130000).Optional(),
			"note", valid.String().Max(600).Optional(),
			"tipsCents", valid.Int().Min(0).Max(1_000_000).Optional(),
			"rating", valid.Int().Min(1).Max(4).Optional(),
		))
		if err != nil {
			return err
		}
		user, _, err := auth.FindUserByPin(c.Ctx, c.Tx, str(b["pin"]))
		if err != nil {
			return err
		}
		if user == nil {
			_, locked := a.lockout.Fail(ip)
			if err := c.AuditAs(nil, "auth.fail", "bad PIN at time clock screen", ip); err != nil {
				return err
			}
			msg := "Wrong PIN"
			if locked > 0 {
				msg = fmt.Sprintf("Too many wrong PINs. Locked for %ds.", locked)
			}
			return &committedError{HTTPError{Status: http.StatusUnauthorized, Msg: msg}}
		}
		a.lockout.Clear(ip)
		first := timeclockFirst(user.Name)
		action := str(b["action"])
		switch action {
		case "note":
			if _, err := c.G("addHandoff", user, str(b["note"]), ip); err != nil {
				return err
			}
			return c.JSON(M{"ok": true, "firstName": first})
		case "pulse":
			if truthy(b["rating"]) {
				if _, err := c.G("addPulse", user, b["rating"], b["note"]); err != nil {
					return err
				}
			}
			return c.JSON(M{"ok": true, "firstName": first})
		}
		var result M
		var approval any
		if action == "in" {
			if approval, err = c.G("punchGuard", M{"user": user, "action": "in", "managerPin": b["managerPin"], "ip": ip, "where": "time clock"}); err != nil {
				return err
			}
		}
		if action != "check" {
			if result, err = c.timeclockPunch(user, action, ip, "clock"); err != nil {
				return err
			}
			if _, err := c.G("afterPunch", M{"user": user, "result": result, "photo": b["photo"]}); err != nil {
				return err
			}
			if result["action"] == "out" {
				if _, has := b["tipsCents"]; has {
					if _, err := c.G("declareTips", user.ID, b["tipsCents"]); err != nil {
						return err
					}
				}
			}
			c.Notify("shifts")
		}
		card, err := c.timeclockCard(user.ID)
		if err != nil {
			return err
		}
		var otWarn any
		if action == "check" && card["clockedIn"] == false {
			if _, err := c.G("punchGuard", M{"user": user, "action": "in", "ip": ip, "where": "check"}); err != nil {
				var he *HTTPError
				if errors.As(err, &he) && he.Extra != nil && he.Extra["needsManager"] == true {
					otWarn = he.Msg
				}
			}
		}
		var tipout any
		notes := any([]any{})
		if result != nil && result["action"] == "out" {
			if tipout, err = c.G("shiftTipout", user.ID); err != nil {
				return err
			}
			if !truthy(tipout) {
				tipout = nil
			}
		}
		if result != nil && result["action"] == "in" {
			if notes, err = c.timeclockNotes(user.ID); err != nil {
				return err
			}
		}
		choices := []string{"in"}
		if card["clockedIn"] == true {
			choices = []string{"out", "break_start"}
			if card["onBreak"] == true {
				choices = []string{"break_end", "out"}
			}
		}
		var res any
		if result != nil {
			res = result
		}
		return c.JSON(M{"name": user.Name, "firstName": first, "result": res, "card": card, "approval": approval, "otWarn": otWarn, "tipout": tipout, "notes": notes, "choices": choices})
	})

	// Lock screen: your PIN opens your own time card (hours, schedule, time off, gear, quizzes) with punch buttons.
	// Nothing is signed in; every call carries the PIN again, so closing the panel is all it takes to leave.
	rt.pub("POST /api/auth/timecard", func(c *C) error {
		ip := c.IP()
		if wait := a.lockout.Blocked(ip); wait > 0 {
			return fail(http.StatusTooManyRequests, fmt.Sprintf("Too many wrong PINs. Try again in %ds.", wait))
		}
		b, err := c.Body(valid.Ordered(
			"pin", valid.String().RegexMsg(`^\d{4,8}$`, "Enter your PIN"),
			"action", valid.Enum("check", "in", "out", "break_start", "break_end").Default("check"),
			"managerPin", pin().Optional(),
			"tipsCents", valid.Int().Min(0).Max(1_000_000).Optional(),
		))
		if err != nil {
			return err
		}
		user, _, err := auth.FindUserByPin(c.Ctx, c.Tx, str(b["pin"]))
		if err != nil {
			return err
		}
		if user == nil {
			_, locked := a.lockout.Fail(ip)
			if err := c.AuditAs(nil, "auth.fail", "bad PIN at lock screen time card", ip); err != nil {
				return err
			}
			msg := "Wrong PIN"
			if locked > 0 {
				msg = fmt.Sprintf("Too many wrong PINs. Locked for %ds.", locked)
			}
			return &committedError{HTTPError{Status: http.StatusUnauthorized, Msg: msg}}
		}
		a.lockout.Clear(ip)
		action := str(b["action"])
		var result M
		var approval any
		if action == "in" {
			if approval, err = c.G("punchGuard", M{"user": user, "action": "in", "managerPin": b["managerPin"], "ip": ip, "where": "lock screen"}); err != nil {
				return err
			}
		}
		if action != "check" {
			if result, err = c.timeclockPunch(user, action, ip, "lock"); err != nil {
				return err
			}
			if result["action"] == "out" {
				if _, has := b["tipsCents"]; has {
					if _, err := c.G("declareTips", user.ID, b["tipsCents"]); err != nil {
						return err
					}
				}
			}
			if result["action"] == "in" {
				if _, err := c.G("lineupRead", user.ID); err != nil {
					return err
				}
			}
			c.Notify("shifts")
		}
		card, err := c.timeclockCard(user.ID)
		if err != nil {
			return err
		}
		var otWarn any
		if action == "check" && card["clockedIn"] == false {
			if _, err := c.G("punchGuard", M{"user": user, "action": "in", "ip": ip, "where": "check"}); err != nil {
				var he *HTTPError
				if errors.As(err, &he) && he.Extra != nil && he.Extra["needsManager"] == true {
					otWarn = he.Msg
				}
			}
		}
		extra, err := c.timeclockLockExtras(user.ID)
		if err != nil {
			return err
		}
		notes := any([]any{})
		if result != nil && result["action"] == "in" {
			if notes, err = c.timeclockNotes(user.ID); err != nil {
				return err
			}
		}
		choices := []string{"in"}
		if card["clockedIn"] == true {
			choices = []string{"out", "break_start"}
			if card["onBreak"] == true {
				choices = []string{"break_end", "out"}
			}
		}
		var res any
		if result != nil {
			res = result
		}
		return c.JSON(M{"name": user.Name, "firstName": timeclockFirst(user.Name), "role": user.Role, "result": res, "card": card, "approval": approval, "otWarn": otWarn, "extra": extra, "notes": notes, "choices": choices})
	})

	// Lock screen: ask for time off, set availability, and give away or pick up shifts, with the PIN instead of a session.
	rt.pub("POST /api/auth/timecard/request", func(c *C) error {
		ip := c.IP()
		if wait := a.lockout.Blocked(ip); wait > 0 {
			return fail(http.StatusTooManyRequests, fmt.Sprintf("Too many wrong PINs. Try again in %ds.", wait))
		}
		b, err := c.Body(valid.Ordered(
			"pin", valid.String().RegexMsg(`^\d{4,8}$`, "Enter your PIN"),
			"kind", valid.Enum("time_off", "cancel_time_off", "availability", "swap_offer", "swap_claim", "swap_cancel", "lineup_read", "sidework_done", "survey", "timesheet", "open_claim", "policy_sign", "gear_check"),
		))
		if err != nil {
			return err
		}
		user, _, err := auth.FindUserByPin(c.Ctx, c.Tx, str(b["pin"]))
		if err != nil {
			return err
		}
		if user == nil {
			_, locked := a.lockout.Fail(ip)
			if err := c.AuditAs(nil, "auth.fail", "bad PIN at lock screen time card", ip); err != nil {
				return err
			}
			msg := "Wrong PIN"
			if locked > 0 {
				msg = fmt.Sprintf("Too many wrong PINs. Locked for %ds.", locked)
			}
			return &committedError{HTTPError{Status: http.StatusUnauthorized, Msg: msg}}
		}
		a.lockout.Clear(ip)
		idOf := func() (int64, error) {
			m, err := c.Body(valid.Ordered("id", valid.Int().Positive()))
			if err != nil {
				return 0, err
			}
			return i64(m["id"]), nil
		}
		var aerr error
		switch str(b["kind"]) {
		case "time_off":
			m, err := c.Body(peopleTimeOffSchema())
			if err != nil {
				return err
			}
			aerr = c.peopleActTimeOff(user, m, ip)
		case "cancel_time_off":
			id, err := idOf()
			if err != nil {
				return err
			}
			aerr = c.peopleActCancelTimeOff(user, id)
		case "availability":
			days, err := peopleAvailabilityDays(c.Raw())
			if err != nil {
				return err
			}
			aerr = c.peopleActAvailability(user, days, ip)
		case "swap_offer":
			m, err := c.Body(peopleSwapOfferSchema())
			if err != nil {
				return err
			}
			aerr = c.peopleActOfferSwap(user, m, ip)
		case "swap_claim":
			id, err := idOf()
			if err != nil {
				return err
			}
			aerr = c.peopleActClaimSwap(user, id, ip)
		case "swap_cancel":
			id, err := idOf()
			if err != nil {
				return err
			}
			aerr = c.peopleActCancelSwap(user, id)
		case "sidework_done":
			id, err := idOf()
			if err != nil {
				return err
			}
			m, err := c.Body(valid.Ordered("done", valid.Bool().Default(true)))
			if err != nil {
				return err
			}
			_, aerr = c.G("sideworkDone", user, id, m["done"])
		case "survey":
			_, aerr = c.G("surveyAnswer", user)
		case "timesheet":
			_, aerr = c.G("timesheetSign", user)
		case "open_claim":
			id, err := idOf()
			if err != nil {
				return err
			}
			_, aerr = c.G("openShiftClaim", user, id)
		case "policy_sign":
			id, err := idOf()
			if err != nil {
				return err
			}
			_, aerr = c.G("policySign", user, id)
		case "gear_check":
			m, err := c.Body(valid.Ordered("id", valid.Int().Positive(), "have", valid.Bool()))
			if err != nil {
				return err
			}
			_, aerr = c.G("gearCheckAnswer", user, i64(m["id"]), m["have"].(bool), ip)
		default:
			_, aerr = c.G("lineupRead", user.ID)
		}
		if aerr != nil {
			return aerr
		}
		return c.OK()
	})

	rt.staff("GET /whos-on", "staff", func(c *C) error {
		list, err := c.timeclockWhosOn()
		if err != nil {
			return err
		}
		isMgr := c.U.Role == "manager" || c.U.Role == "owner"
		out := []M{}
		brk := 0
		for _, p := range list {
			if p["onBreak"] == true {
				brk++
			}
			if isMgr {
				out = append(out, p)
			} else {
				out = append(out, M{"name": p["name"], "position": p["position"], "since": p["since"], "onBreak": p["onBreak"]})
			}
		}
		return c.JSON(M{"on": out, "count": len(list), "onBreak": brk})
	})
	rt.staff("GET /me/timecard", "staff", func(c *C) error {
		card, err := c.timeclockCard(c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(card)
	})
	actions := func() *valid.EnumS { return valid.Enum("in", "out", "break_start", "break_end") }
	rt.staff("POST /me/punch", "staff", func(c *C) error {
		if c.S()["app_punch"] != "1" {
			return forbidden("Clock in at the time clock or the lock screen with your PIN.")
		}
		b, err := c.Body(valid.Ordered(
			"action", actions(),
			"lat", valid.Number().Min(-90).Max(90).Optional(),
			"lng", valid.Number().Min(-180).Max(180).Optional(),
			"acc", valid.Number().Min(0).Max(100000).Optional(),
			"tipsCents", valid.Int().Min(0).Max(1_000_000).Optional(),
		))
		if err != nil {
			return err
		}
		if _, err := c.G("phonePunchCheck", b); err != nil {
			return err
		}
		action := str(b["action"])
		if action == "in" {
			if _, err := c.G("punchGuard", M{"user": c.U, "action": "in", "ip": c.IP(), "where": "phone"}); err != nil {
				return err
			}
		}
		r, err := c.timeclockPunch(c.U, action, c.IP(), "app")
		if err != nil {
			return err
		}
		if r["action"] == "out" {
			if _, has := b["tipsCents"]; has {
				if _, err := c.G("declareTips", c.U.ID, b["tipsCents"]); err != nil {
					return err
				}
			}
		}
		c.Notify("shifts")
		card, err := c.timeclockCard(c.U.ID)
		if err != nil {
			return err
		}
		notes := any([]any{})
		if action == "in" {
			if notes, err = c.timeclockNotes(c.U.ID); err != nil {
				return err
			}
		}
		return c.JSON(M{"result": r, "card": card, "notes": notes})
	})
	rt.staff("POST /users/{id}/punch", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"action": actions()}))
		if err != nil {
			return err
		}
		idf := teamJSNumber(c.Param("id"))
		if math.IsNaN(idf) || idf != math.Trunc(idf) {
			return notFound("Not found")
		}
		row, err := c.One(`SELECT * FROM users WHERE id = ? AND active = 1`, int64(idf))
		if err != nil {
			return err
		}
		if row == nil {
			return notFound("Not found")
		}
		u := &auth.User{ID: i64(row["id"]), Name: str(row["name"]), Role: str(row["role"])}
		action := str(b["action"])
		if action == "in" {
			if _, err := c.G("punchGuard", M{"user": u, "action": "in", "approvedBy": c.U, "ip": c.IP(), "where": "manager"}); err != nil {
				return err
			}
		}
		r, err := c.timeclockPunch(u, action, c.IP(), "manager:"+c.U.Name)
		if err != nil {
			return err
		}
		if err := c.Audit("shift.manager_punch", u.Name+" "+action); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"result": r})
	})
}

// timeclockEndsNextDay: a shift whose end is not after its start ends the next morning (a 6 pm to 2 am close).
func timeclockEndsNextDay(x store.Row) bool {
	return teamSlice(str(x["end_local"]), 11, 16) <= teamSlice(str(x["start_local"]), 11, 16)
}
