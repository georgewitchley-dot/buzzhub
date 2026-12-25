package server

import (
	"fmt"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of the round 48 PUT /schedule/:id in shiftrules.js: change a scheduled shift (times, day, person, note). The same
// checks as adding one: end after start, an active team member, and the same warnings (time off, availability, under-18
// rules, rest between shifts). When the week is already posted (and still tracked) the change is logged right away,
// with any predictability pay it owes, and the people on the shift get an alert.

func init() { modules = append(modules, (*App).registerSchedEdit) }

const schededitStamp = `^(\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}$`

// schededitTracked: the week is posted and still compared by the change sweep.
func (c *C) schededitTracked(ws string) (bool, error) {
	if ws < addDays(opsToday(c), -7) {
		return false, nil
	}
	r, err := c.One(`SELECT 1 x FROM schedule_posts WHERE week_start = ?`, ws)
	return r != nil, err
}

func (c *C) schededitName(id any) (string, error) {
	n, err := c.crewpathName(id)
	if err != nil {
		return "", err
	}
	if s := str(n); n != nil && s != "" {
		return s, nil
	}
	return "someone", nil
}

func (a *App) registerSchedEdit(rt *router) {
	schema := valid.Ordered(
		"start", valid.String().RegexMsg(schededitStamp, "Pick a start time"),
		"end", valid.String().RegexMsg(schededitStamp, "Pick an end time"),
		"date", valid.String().Refine(backbarValidDay, "Pick a day").Optional(),
		"userId", valid.Int().Optional(),
		"note", valid.String().Trim().Max(40).Nullable().Optional(),
		"role_note", valid.String().Trim().Max(40).Nullable().Optional())
	rt.staff("PUT /schedule/{id}", "manager", func(c *C) error {
		b, err := c.Body(schema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT * FROM schedule WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if s == nil {
			return notFound("That shift is not on the schedule any more")
		}
		oldStart, oldEnd := str(s["start_local"]), str(s["end_local"])
		oldDay := schedcheckSub(oldStart, 0, 10)
		bs, be := str(b["start"]), str(b["end"])
		day := oldDay
		if len(bs) > 5 {
			day = bs[:10]
		} else if d := str(b["date"]); d != "" {
			day = d
		}
		if !backbarValidDay(day) {
			return bad("Pick a day")
		}
		start, end := bs, be
		if len(bs) <= 5 {
			start = day + " " + bs
		}
		if len(be) <= 5 {
			end = day + " " + be
		}
		if end <= start {
			return bad("End must be after start")
		}
		if end[:10] != day && !(end[:10] == addDays(day, 1) && end[11:] <= start[11:]) {
			return bad("A shift can end the next morning at the latest")
		}
		oldUID := i64(s["user_id"])
		uid := oldUID
		if v, ok := b["userId"]; ok && v != nil {
			uid = i64(v)
		}
		if uid != oldUID {
			u, err := c.One(`SELECT 1 x FROM users WHERE id = ? AND active = 1`, uid)
			if err != nil {
				return err
			}
			if u == nil {
				return notFound("Unknown team member")
			}
		}
		note := s["role_note"]
		noteIn, has := b["role_note"]
		if !has {
			noteIn, has = b["note"]
		}
		if has {
			if str(noteIn) == "" {
				note = nil
			} else {
				note = str(noteIn)
			}
		}
		if _, err := c.Run(`UPDATE schedule SET user_id = ?, start_local = ?, end_local = ?, role_note = ? WHERE id = ?`, uid, start, end, note, s["id"]); err != nil {
			return err
		}
		wasWd, wasMd := schedcheckDayText(oldDay)
		nowWd, nowMd := schedcheckDayText(day)
		before := schedcheckRangeText(schedcheckSub(oldStart, 11, 16), schedcheckSub(oldEnd, 11, 16))
		after := schedcheckRangeText(start[11:16], end[11:16])
		who, err := c.schededitName(oldUID)
		if err != nil {
			return err
		}
		toWho, err := c.schededitName(uid)
		if err != nil {
			return err
		}
		timesChanged := start != oldStart || end != oldEnd
		moved := uid != oldUID
		when := "(" + wasMd + ")"
		if day != oldDay {
			when = "(" + wasMd + " to " + nowMd + ")"
		}
		detail := ""
		switch {
		case timesChanged:
			to := after
			if day != oldDay {
				to = nowWd + " " + after
			}
			gave := ""
			if moved {
				gave = " and gave it to " + toWho
			}
			detail = fmt.Sprintf("Changed %s's %s shift from %s to %s%s %s", who, wasWd, before, to, gave, when)
		case moved:
			detail = fmt.Sprintf("Gave %s's %s %s shift to %s %s", who, wasWd, before, toWho, when)
		case str(note) != str(s["role_note"]):
			detail = fmt.Sprintf("Changed the note on %s's %s %s shift %s", who, wasWd, before, when)
		}
		if detail != "" {
			if err := c.Audit("schedule.edit", detail); err != nil {
				return err
			}
		}
		warnings := []any{}
		if v, err := c.G("shiftConflicts", uid, day, start[11:], end[11:]); err != nil {
			return err
		} else {
			switch x := v.(type) {
			case []string:
				for _, w := range x {
					warnings = append(warnings, w)
				}
			case []any:
				warnings = append(warnings, x...)
			}
		}
		posted := false
		if timesChanged || moved {
			p1, err := c.schededitTracked(c.shiftrulesWeekStart(oldDay))
			if err != nil {
				return err
			}
			p2, err := c.schededitTracked(c.shiftrulesWeekStart(day))
			if err != nil {
				return err
			}
			posted = p1 || p2
		}
		premium := int64(0)
		var notice any
		if posted {
			last, err := c.One(`SELECT COALESCE(MAX(id), 0) m FROM schedule_changes`)
			if err != nil {
				return err
			}
			if _, err := c.shiftrulesDetect(); err != nil {
				return err
			}
			sum, err := c.One(`SELECT COALESCE(SUM(premium_cents), 0) c FROM schedule_changes WHERE id > ? AND schedule_id = ?`, i64(last["m"]), s["id"])
			if err != nil {
				return err
			}
			premium = i64(sum["c"])
			first := func(n string) string { return strings.SplitN(n, " ", 2)[0] }
			today := opsToday(c)
			tell := []string{}
			if oldDay >= today || day >= today {
				roles := []string{"staff", "manager", "owner"}
				msg := func(body string) M {
					return M{"title": "Your schedule changed", "tag": "schedule", "url": "/my-shifts", "body": body}
				}
				if moved {
					c.a.pushToUsers(c.Ctx, c.Tx, roles, msg(fmt.Sprintf("Your %s %s shift (%s) is no longer yours.", wasWd, before, wasMd)), oldUID)
					c.a.pushToUsers(c.Ctx, c.Tx, roles, msg(fmt.Sprintf("You have a new shift: %s %s (%s).", nowWd, after, nowMd)), uid)
					tell = append(tell, first(who), first(toWho))
				} else if timesChanged {
					moveTxt := ""
					if day != oldDay {
						moveTxt = fmt.Sprintf("%s (%s) ", nowWd, nowMd)
					}
					c.a.pushToUsers(c.Ctx, c.Tx, roles, msg(fmt.Sprintf("Your %s shift (%s) is now %s%s. It was %s.", wasWd, wasMd, moveTxt, after, before)), uid)
					tell = append(tell, first(who))
				}
			}
			n := "This week was already posted, so the change is logged"
			if len(tell) > 0 {
				verb := "gets"
				if len(tell) > 1 {
					verb = "get"
				}
				n += fmt.Sprintf(" and %s %s an alert", strings.Join(tell, " and "), verb)
			}
			n += "."
			if premium > 0 {
				n += fmt.Sprintf(" It is inside the notice window, so $%s predictability pay is owed unless you waive it on the Fair schedule page.", dollars(premium))
			}
			notice = n
		}
		c.Notify("shifts")
		return c.JSON(M{"ok": true, "warnings": warnings, "posted": posted, "premiumCents": premium, "notice": notice})
	})
}

// schededitLogRemovals is logScheduleRemovals() in shiftrules.js (round 58): logs shifts just taken off the schedule
// (already deleted; each row has id and start_local). When any of them is in a posted week still tracked, the change
// check runs at once and the premium owed for these shifts is added up. Used by a single delete and by undoing a copy.
// Sends no alerts.
func (c *C) schededitLogRemovals(gone []store.Row) (bool, int64, error) {
	hit := []store.Row{}
	for _, g := range gone {
		ok, err := c.schededitTracked(c.shiftrulesWeekStart(schedcheckSub(str(g["start_local"]), 0, 10)))
		if err != nil {
			return false, 0, err
		}
		if ok {
			hit = append(hit, g)
		}
	}
	if len(hit) == 0 {
		return false, 0, nil
	}
	last, err := c.One(`SELECT COALESCE(MAX(id), 0) m FROM schedule_changes`)
	if err != nil {
		return false, 0, err
	}
	if _, err := c.shiftrulesDetect(); err != nil {
		return false, 0, err
	}
	var premium int64
	for _, g := range hit {
		sum, err := c.One(`SELECT COALESCE(SUM(premium_cents), 0) c FROM schedule_changes WHERE id > ? AND schedule_id = ?`, i64(last["m"]), g["id"])
		if err != nil {
			return false, 0, err
		}
		premium += i64(sum["c"])
	}
	return true, premium, nil
}

// schededitRemoved is h.scheduleRemoved in shiftrules.js (round 49): a shift taken off a posted week (DELETE
// /schedule/:id in ops.go) is handled like an edit. The removal is logged right away with any predictability pay it
// owes, and the person gets an alert if the shift is today or later. It fills posted, premiumCents and notice in out.
func (c *C) schededitRemoved(gone store.Row, out M) error {
	sl, el := str(gone["start_local"]), str(gone["end_local"])
	day := schedcheckSub(sl, 0, 10)
	posted, premium, err := c.schededitLogRemovals([]store.Row{gone})
	if err != nil || !posted {
		return err
	}
	wd, md := schedcheckDayText(day)
	rng := schedcheckRangeText(schedcheckSub(sl, 11, 16), schedcheckSub(el, 11, 16))
	tell := ""
	if name := str(gone["name"]); day >= opsToday(c) && name != "" {
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Your schedule changed", "tag": "schedule", "url": "/my-shifts",
			"body": fmt.Sprintf("Your %s %s shift (%s) was taken off the schedule.", wd, rng, md)}, i64(gone["user_id"]))
		tell = strings.SplitN(name, " ", 2)[0]
	}
	n := "This week was already posted, so removing the shift is logged"
	if tell != "" {
		n += " and " + tell + " gets an alert"
	}
	n += "."
	if premium > 0 {
		n += fmt.Sprintf(" It is inside the notice window, so $%s predictability pay is owed unless you waive it on the Fair schedule page.", dollars(premium))
	}
	out["posted"], out["premiumCents"], out["notice"] = true, premium, n
	return nil
}
