package server

import (
	"fmt"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of the round 47 pest visit reminders in backroom.js: managers and owners get a push once 7 days before the
// next pest control visit is due, once when it becomes overdue, then at most once a week while it stays overdue.
// pest_visit_reminders remembers what was sent, once per due date and stage.

func init() { modules = append(modules, (*App).registerPestRemind) }

const pestremindSoonDays = 7

// pestremindStage is pestStage(status): "soon", "overdue-1", "overdue-2", ... or "" when nothing is due.
func pestremindStage(st M) string {
	nd, _ := st["nextDue"].(string)
	if nd == "" {
		return ""
	}
	d := i64(st["daysToNext"])
	if d > pestremindSoonDays {
		return ""
	}
	if d >= 0 {
		return "soon"
	}
	return fmt.Sprintf("overdue-%d", (-d-1)/7+1)
}

func pestremindDays(n int64) string {
	if n == 1 {
		return "1 day"
	}
	return fmt.Sprintf("%d days", n)
}

// pestremindSweep is h.pestReminderSweep: 1 when a reminder went out, else 0.
func (c *C) pestremindSweep() (int, error) {
	st, err := c.backroomPestStatus()
	if err != nil {
		return 0, err
	}
	stage := pestremindStage(st)
	if stage == "" {
		return 0, nil
	}
	nd := str(st["nextDue"])
	r, err := c.Run(`INSERT OR IGNORE INTO pest_visit_reminders (due, stage, at) VALUES (?,?,?)`, nd, stage, store.Now())
	if err != nil || r.Changes == 0 {
		return 0, err
	}
	last, err := c.One(`SELECT company FROM pest_visits ORDER BY day DESC, id DESC LIMIT 1`)
	if err != nil {
		return 0, err
	}
	company := ""
	if last != nil {
		company = str(last["company"])
	}
	biz := c.safetyBiz()
	n := i64(st["daysToNext"])
	if n < 0 {
		n = -n
	}
	var title, body string
	if stage == "soon" {
		when := "today"
		if n != 0 {
			when = "in " + pestremindDays(n)
		}
		with := ""
		if company != "" {
			with = " with " + company
		}
		title = biz + ": pest control visit coming up"
		body = fmt.Sprintf("The next pest control visit is due %s (%s). Check it is booked%s.", when, nd, with)
	} else {
		title = biz + ": pest control visit overdue"
		body = fmt.Sprintf("The pest control visit was due on %s, %s ago. Book it, then log the visit in the Pest control log.", nd, pestremindDays(n))
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": title, "body": body, "tag": "pest-due", "url": "/pest-log"}, 0)
	return 1, nil
}

func (a *App) registerPestRemind(rt *router) {
	rt.staff("POST /pest/reminders/check", "manager", func(c *C) error {
		sent, err := c.pestremindSweep()
		if err != nil {
			return err
		}
		st, err := c.backroomPestStatus()
		if err != nil {
			return err
		}
		stage := pestremindStage(st)
		reminders := []M{}
		if nd := str(st["nextDue"]); nd != "" {
			rows, err := c.All(`SELECT stage, at FROM pest_visit_reminders WHERE due = ? ORDER BY at, stage`, nd)
			if err != nil {
				return err
			}
			reminders = rowsOut(rows)
		}
		var stageOut any
		if stage != "" {
			stageOut = stage
		}
		return c.JSON(M{"sent": sent, "stage": stageOut, "status": st, "reminders": reminders})
	})
	a.every("pest visit reminders", time.Hour, func(c *C) error {
		_, err := c.pestremindSweep()
		return err
	})
}
