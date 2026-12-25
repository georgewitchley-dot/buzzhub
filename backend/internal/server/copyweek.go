package server

import (
	"fmt"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of copyweek.js (round 43): copy last week's schedule into another week. POST /schedule/copy-week {from, to,
// dryRun?} (managers). Both days are read as the pay weeks they fall in (payWeekStartDow). Every shift in the source
// week goes to the same weekday and clock times in the target week; a shift that ends the next morning still ends the
// next morning. Local clock times are copied as text, so a daylight saving change between the weeks never moves a
// shift. Shifts are left out (with a plain reason) when the person no longer works here, has approved time off that
// day, is not available that day or only at other hours, or already has a shift starting then in the target week.

func init() { modules = append(modules, (*App).registerCopyWeek) }

// copyweekCount: "1 shift", "3 shifts".
func copyweekCount(n int) string {
	if n == 1 {
		return "1 shift"
	}
	return fmt.Sprintf("%d shifts", n)
}

func (c *C) copyweekStart(d string) string {
	return addDays(d, -(((dow(d)-payWeekStartDow(c.S()))%7 + 7) % 7))
}

// copyweekBlock is copyWeekBlock: why a person can't take a shift that day, or "".
func (c *C) copyweekBlock(userID any, date, start, end string) (string, error) {
	off, err := c.One(`SELECT reason FROM time_off WHERE user_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ? ORDER BY id LIMIT 1`, userID, date, date)
	if err != nil {
		return "", err
	}
	if off != nil {
		s := "Has approved time off"
		if r := str(off["reason"]); r != "" {
			s += " (" + r + ")"
		}
		return s, nil
	}
	av, err := c.One(`SELECT * FROM availability WHERE user_id = ? AND dow = ?`, userID, dow(date))
	if err != nil || av == nil {
		return "", err
	}
	day := peopleDays[i64(av["dow"])%7]
	if !truthy(av["available"]) {
		return "Not available on " + day + "s", nil
	}
	if st, en := str(av["start_time"]), str(av["end_time"]); st != "" && en != "" && (start < st || end > en || end <= start) {
		return fmt.Sprintf("Only available %s–%s on %ss", st, en, day), nil
	}
	return "", nil
}

func (a *App) registerCopyWeek(rt *router) {
	body := valid.Ordered(
		"from", valid.String().Refine(backbarValidDay, "Pick the week to copy"),
		"to", valid.String().Refine(backbarValidDay, "Pick the week to copy into"),
		"dryRun", valid.Bool().Optional(),
	)
	rt.staff("POST /schedule/copy-week", "manager", func(c *C) error {
		b, err := c.Body(body)
		if err != nil {
			return err
		}
		dry := b["dryRun"] == true
		fromWeek, toWeek := c.copyweekStart(str(b["from"])), c.copyweekStart(str(b["to"]))
		if fromWeek == toWeek {
			return bad("Pick a different week to copy into")
		}
		move := deskDaysBetween(fromWeek, toWeek)
		rows, err := c.All(`SELECT sc.*, u.name, u.active FROM schedule sc LEFT JOIN users u ON u.id = sc.user_id
      WHERE substr(sc.start_local, 1, 10) >= ? AND substr(sc.start_local, 1, 10) <= ? ORDER BY sc.start_local, sc.id`, fromWeek, addDays(fromWeek, 6))
		if err != nil {
			return err
		}
		have, err := c.All(`SELECT user_id, start_local FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ?`, toWeek, addDays(toWeek, 6))
		if err != nil {
			return err
		}
		taken := map[string]bool{}
		for _, r := range have {
			taken[fmt.Sprintf("%d|%s", i64(r["user_id"]), str(r["start_local"]))] = true
		}
		shifts, skipped := []M{}, []M{}
		for _, r := range rows {
			sl, el := str(r["start_local"]), str(r["end_local"])
			oldDay := schedcheckSub(sl, 0, 10)
			newDay := addDays(oldDay, move)
			start, end := schedcheckSub(sl, 11, 16), schedcheckSub(el, 11, 16)
			endDay := addDays(newDay, deskDaysBetween(oldDay, schedcheckSub(el, 0, 10))) // an overnight shift still ends the next morning
			startLocal, endLocal := newDay+" "+start, endDay+" "+end
			name := str(r["name"])
			if name == "" {
				name = "Someone"
			}
			tm := schedcheckRangeText(start, end)
			key := fmt.Sprintf("%d|%s", i64(r["user_id"]), startLocal)
			reason := ""
			switch {
			case r["name"] == nil || i64(r["active"]) != 1:
				reason = "No longer on the team"
			case taken[key]:
				reason = "Already has a shift starting then"
			default:
				if reason, err = c.copyweekBlock(r["user_id"], newDay, start, end); err != nil {
					return err
				}
			}
			if reason != "" {
				skipped = append(skipped, M{"name": name, "day": newDay, "time": tm, "reason": reason})
				continue
			}
			taken[key] = true
			shifts = append(shifts, M{"name": name, "day": newDay, "time": tm, "start": start, "end": end, "note": orNil(r["role_note"])})
			if !dry {
				if _, err := c.Run(`INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)`, r["user_id"], startLocal, endLocal, r["role_note"]); err != nil {
					return err
				}
			}
		}
		if !dry {
			_, fmd := schedcheckDayText(fromWeek)
			_, tmd := schedcheckDayText(toWeek)
			detail := fmt.Sprintf("Copied %s from the week of %s to the week of %s", copyweekCount(len(shifts)), fmd, tmd)
			if len(skipped) > 0 {
				detail += fmt.Sprintf(" (%d left out)", len(skipped))
			}
			if err := c.Audit("schedule.copy_week", detail); err != nil {
				return err
			}
			if len(shifts) > 0 {
				c.Notify("shifts")
			}
		}
		return c.JSON(M{"fromWeek": fromWeek, "toWeek": toWeek, "dryRun": dry, "copied": len(shifts), "shifts": shifts, "skipped": skipped})
	})
}
