package server

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of copyweek.js (round 43): copy last week's schedule into another week. POST /schedule/copy-week {from, to,
// dryRun?, notify?} (managers). Both days are read as the pay weeks they fall in (payWeekStartDow). Every shift in
// the source week goes to the same weekday and clock times in the target week; a shift that ends the next morning
// still ends the next morning. Local clock times are copied as text, so a daylight saving change between the weeks
// never moves a shift. Shifts are left out (with a plain reason) when the person no longer works here, has approved
// time off that day, is not available that day or only at other hours, or already has a shift starting then in the
// target week.
// Round 44: after a real copy each person gets ONE alert listing their new shifts (notify, default true; only while
// the target week is not over). The preview and the result both say who is told, and what the target week's schedule
// costs in wages after the copy (the schedule check's labor forecast) against the sales of the same week last year,
// or else the average week of the last 4 weeks.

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

// copyweekJoin: "Ann", "Ann and Pat", "Ann, Pat and Lee".
func copyweekJoin(a []string) string {
	if len(a) < 2 {
		return strings.Join(a, "")
	}
	return strings.Join(a[:len(a)-1], ", ") + " and " + a[len(a)-1]
}

var copyweekThousands = regexp.MustCompile(`^(-?\d+)(\d{3})`)

// copyweekDollars: "$4,120", whole dollars with thousands commas.
func copyweekDollars(cents int64) string {
	s := fmt.Sprintf("%d", roundJS(float64(cents)/100))
	for {
		n := copyweekThousands.ReplaceAllString(s, "$1,$2")
		if n == s {
			break
		}
		s = n
	}
	return "$" + s
}

// copyweekSales: sales after discounts (like the labor screen) for the local days from..to.
func (c *C) copyweekSales(from, to string) (int64, error) {
	tz := opsTZ(c)
	start, _ := backDayBounds(from, tz)
	_, end := backDayBounds(to, tz)
	return c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
}

// copyweekCost is copyWeekCost: the target week's scheduled wages (as the schedule stands now) against the sales of the
// same week last year, or else the average week of the 4 full weeks before this one, with one plain sentence.
func (c *C) copyweekCost(toWeek string, dry bool) (M, error) {
	chk, err := c.schedcheckBuild(toWeek)
	if err != nil {
		return nil, err
	}
	labor := chk["labor"].(M)
	week := labor["week"].(M)
	laborCents := i64(week["laborCents"])
	target := f64(labor["targetPct"])
	noRate := []string{}
	for _, x := range labor["noRate"].([]M) {
		noRate = append(noRate, str(x["name"]))
	}
	sales, err := c.copyweekSales(addDays(toWeek, -364), addDays(toWeek, -358))
	if err != nil {
		return nil, err
	}
	var basis any
	if sales > 0 {
		basis = "lastYear"
	} else {
		thisWeek := c.copyweekStart(opsToday(c))
		sum, err := c.copyweekSales(addDays(thisWeek, -28), addDays(thisWeek, -1))
		if err != nil {
			return nil, err
		}
		sales = roundJS(float64(sum) / 4)
		if sales > 0 {
			basis = "recent"
		}
	}
	var pct any
	over := false
	if basis == nil {
		sales = 0
	} else {
		p := roundJS(float64(laborCents*100) / float64(sales))
		pct = p
		over = float64(p) > target
	}
	paid := laborCents > 0 || len(noRate) > 0
	var text string
	if !paid {
		text = "This week has no paid hours on the schedule"
		if dry {
			text += " after the copy"
		}
		text += "."
	} else {
		verb := "will cost"
		if dry {
			verb = "would cost"
		}
		text = fmt.Sprintf("This week %s about %s in wages", verb, copyweekDollars(laborCents))
		if pct != nil {
			of := "usual sales (the last 4 weeks)"
			if basis == "lastYear" {
				of = "sales in the same week last year"
			}
			text += fmt.Sprintf(", about %d%% of %s; your target is %v%%.", pct, of, target)
		} else {
			text += ". There are no sales from the same week last year or the last 4 weeks to compare with."
		}
		if len(noRate) > 0 {
			has := "have"
			if len(noRate) == 1 {
				has = "has"
			}
			text += fmt.Sprintf(" %s %s no pay rate, so the real cost is higher.", copyweekJoin(noRate), has)
		}
	}
	return M{"laborCents": laborCents, "hours": week["hours"], "salesCents": sales, "basis": basis, "pct": pct, "targetPct": target, "over": over,
		"noRate": noRate, "text": text}, nil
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

// copyweekUndo rolls a preview's added shifts back once its cost is known.
var copyweekUndo = errors.New("copy week preview")

// copyweekPerson is one person's new shifts, for their single alert.
type copyweekPerson struct {
	uid   int64
	name  string
	items []string
}

func (a *App) registerCopyWeek(rt *router) {
	body := valid.Ordered(
		"from", valid.String().Refine(backbarValidDay, "Pick the week to copy"),
		"to", valid.String().Refine(backbarValidDay, "Pick the week to copy into"),
		"dryRun", valid.Bool().Optional(),
		"notify", valid.Bool().Optional(),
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
		people := []*copyweekPerson{}
		byUser := map[int64]*copyweekPerson{}
		var cost M
		// A preview adds the shifts as well (so the cost is the week after the copy), then undoes all of it.
		err = c.Tx.Savepoint(c.Ctx, func() error {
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
				uid := i64(r["user_id"])
				p := byUser[uid]
				if p == nil {
					p = &copyweekPerson{uid: uid, name: name}
					byUser[uid] = p
					people = append(people, p)
				}
				p.items = append(p.items, peopleDays[dow(newDay)][:3]+" "+tm)
				if _, err := c.Run(`INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)`, r["user_id"], startLocal, endLocal, r["role_note"]); err != nil {
					return err
				}
			}
			if cost, err = c.copyweekCost(toWeek, dry); err != nil {
				return err
			}
			if dry {
				return copyweekUndo
			}
			return nil
		})
		if err != nil && !errors.Is(err, copyweekUndo) {
			return err
		}
		// One alert per person listing all their new shifts, while the target week is not over yet.
		_, tmd := schedcheckDayText(toWeek)
		notify := b["notify"] != false && addDays(toWeek, 6) >= opsToday(c)
		tell, out, firsts := []M{}, []M{}, []string{}
		if notify {
			for _, p := range people {
				t := fmt.Sprintf("Your shifts for the week of %s: %s", tmd, strings.Join(p.items, ", "))
				tell = append(tell, M{"uid": p.uid, "text": t})
				out = append(out, M{"name": p.name, "text": t})
				firsts = append(firsts, strings.SplitN(p.name, " ", 2)[0])
			}
		}
		var tellText any
		if len(shifts) > 0 && len(tell) == 0 {
			if b["notify"] == false {
				tellText = "Nobody gets an alert."
			} else {
				tellText = "That week is over, so nobody gets an alert."
			}
		} else if len(tell) > 0 {
			verb, whose := "each get", "their own"
			if !dry {
				verb = "each got"
			}
			if len(tell) == 1 {
				verb, whose = "gets", "their"
				if !dry {
					verb = "got"
				}
			}
			tellText = fmt.Sprintf("%s %s one alert listing %s new shifts.", copyweekJoin(firsts), verb, whose)
		}
		if !dry {
			_, fmd := schedcheckDayText(fromWeek)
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
			for _, x := range tell {
				c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "New shifts on the schedule", "body": x["text"], "tag": "schedule", "url": "/my-shifts"}, i64(x["uid"]))
			}
		}
		return c.JSON(M{"fromWeek": fromWeek, "toWeek": toWeek, "dryRun": dry, "copied": len(shifts), "shifts": shifts, "skipped": skipped,
			"notify": notify, "tell": out, "tellText": tellText, "cost": cost})
	})
}
