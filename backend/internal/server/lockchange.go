package server

// Port of lockchange.js (round 44): lock change follow-up. When a key, fob or alarm code goes missing (a "Not
// anymore" at the key check-in, a manager marks it lost, or someone is turned off still holding it), a task opens to
// change the lock, reprogram the fob or change the alarm code. Managers mark each one done on the Keys tab; open ones
// older than a week show in the Command Center's "Needs you".

import (
	"fmt"
	"math"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerLockChanges) }

var lockchangeTask = map[string]string{"key": "Change the lock", "fob": "Reprogram the fob", "alarm_code": "Change the alarm code"}

const lockchangeLateDays = 7

func lockchangeTaskOf(kind string) string {
	if t, ok := lockchangeTask[kind]; ok {
		return t
	}
	return "Change the lock"
}

// lockchangeOpen is h.lockChangeOpen: a task for this loan if it was a key, fob or alarm code (once per loan).
func (c *C) lockchangeOpen(loanID any, reason string) (bool, error) {
	l, err := c.One(`SELECT l.id, l.gear_id, g.kind FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.id = ?`, loanID)
	if err != nil || l == nil {
		return false, err
	}
	if _, ok := lockchangeTask[str(l["kind"])]; !ok {
		return false, nil
	}
	r, err := c.Run(`INSERT OR IGNORE INTO lock_changes (loan_id, gear_id, reason) VALUES (?, ?, ?)`, l["id"], l["gear_id"], reason)
	if err != nil {
		return false, err
	}
	return r.Changes > 0, nil
}

// lockchangeForLeaver is h.lockChangesForLeaver: someone was turned off still holding keys, fobs or codes.
func (c *C) lockchangeForLeaver(userID any) error {
	rows, err := c.All(`SELECT l.id FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL AND g.active = 1 AND g.kind IN ('key', 'fob', 'alarm_code') ORDER BY l.id`, userID)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if _, err := c.lockchangeOpen(r["id"], "left"); err != nil {
			return err
		}
	}
	return nil
}

// lockchangeDrop is h.lockChangeDrop: the item turned out not to be missing ("They still have it").
func (c *C) lockchangeDrop(loanID any, byID any) error {
	_, err := c.Run(`UPDATE lock_changes SET status = 'skipped', done_at = datetime('now'), done_by = ?, note = 'They still have it' WHERE loan_id = ? AND status = 'open'`, byID, loanID)
	return err
}

// lockchangeLate is h.lockChangesLate: how many have been open longer than a week.
func (c *C) lockchangeLate() (int, error) {
	n, err := c.N(fmt.Sprintf(`SELECT COUNT(*) n FROM lock_changes WHERE status = 'open' AND opened_at <= datetime('now', '-%d days')`, lockchangeLateDays))
	return int(n), err
}

const lockchangeSelect = `SELECT c.*, g.name, g.kind, g.tag, u.name holder, d.name done_by_name FROM lock_changes c JOIN gear g ON g.id = c.gear_id
    LEFT JOIN gear_loans l ON l.id = c.loan_id LEFT JOIN users u ON u.id = l.user_id LEFT JOIN users d ON d.id = c.done_by`

func lockchangeView(r M) M {
	daysOpen := int64(math.Floor(keycheckHoursSince(str(r["opened_at"])) / 24))
	return M{"id": r["id"], "loanId": r["loan_id"], "gearId": r["gear_id"], "name": r["name"], "kind": r["kind"], "tag": orNil(r["tag"]), "task": lockchangeTaskOf(str(r["kind"])),
		"holder": orNil(r["holder"]), "reason": r["reason"], "openedAt": r["opened_at"], "daysOpen": daysOpen, "late": str(r["status"]) == "open" && daysOpen >= lockchangeLateDays,
		"status": r["status"], "doneOn": r["done_on"], "doneBy": orNil(r["done_by_name"]), "costCents": r["cost_cents"], "vendor": r["vendor"], "note": r["note"]}
}

func (a *App) registerLockChanges(rt *router) {
	a.G["lockChangeOpen"] = func(c *C, args ...any) (any, error) { return c.lockchangeOpen(args[0], str(args[1])) }
	a.G["lockChangesLate"] = func(c *C, args ...any) (any, error) { return c.lockchangeLate() }

	rt.staff("GET /office/lock-changes", "manager", func(c *C) error {
		orows, err := c.All(lockchangeSelect + ` WHERE c.status = 'open' ORDER BY c.id`)
		if err != nil {
			return err
		}
		drows, err := c.All(lockchangeSelect + ` WHERE c.status <> 'open' AND c.done_at >= datetime('now', '-365 days') ORDER BY c.done_at DESC, c.id DESC LIMIT 20`)
		if err != nil {
			return err
		}
		open, done := []M{}, []M{}
		late := 0
		for _, r := range orows {
			v := lockchangeView(M(r))
			if v["late"] == true {
				late++
			}
			open = append(open, v)
		}
		for _, r := range drows {
			done = append(done, lockchangeView(M(r)))
		}
		return c.JSON(M{"open": open, "done": done, "lateDays": lockchangeLateDays, "counts": M{"open": len(open), "late": late}})
	})
	openOne := func(c *C) (M, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		r, err := c.One(lockchangeSelect+` WHERE c.id = ?`, id)
		if err != nil {
			return nil, err
		}
		if r == nil {
			return nil, notFound("Not found")
		}
		if str(r["status"]) != "open" {
			return nil, conflict("This one is already closed")
		}
		return M(r), nil
	}
	rt.staff("POST /office/lock-changes/{id}/done", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("doneOn", valid.String().RegexMsg(`^\d{4}-\d{2}-\d{2}$`, "Pick a date").Optional(), "costCents", valid.Int().Min(0).Max(10_000_000).Optional(),
			"vendor", valid.String().Trim().Max(80).Optional(), "note", valid.String().Trim().Max(300).Optional()))
		if err != nil {
			return err
		}
		r, err := openOne(c)
		if err != nil {
			return err
		}
		today := officeToday(c)
		doneOn := str(b["doneOn"])
		if doneOn != "" && doneOn > today {
			return bad("The date can't be in the future")
		}
		if doneOn == "" {
			doneOn = today
		}
		var cost any
		if b["costCents"] != nil {
			cost = i64(b["costCents"])
		}
		if _, err := c.Run(`UPDATE lock_changes SET status = 'done', done_on = ?, done_by = ?, done_at = datetime('now'), cost_cents = ?, vendor = ?, note = ? WHERE id = ?`,
			doneOn, c.U.ID, cost, orNil(b["vendor"]), orNil(b["note"]), r["id"]); err != nil {
			return err
		}
		extra := ""
		if b["costCents"] != nil && i64(b["costCents"]) > 0 {
			extra = fmt.Sprintf(" (%s)", watchMoney(i64(b["costCents"])))
		}
		if err := c.Audit("lock.done", fmt.Sprintf("%s: %s%s", lockchangeTaskOf(str(r["kind"])), str(r["name"]), extra)); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("POST /office/lock-changes/{id}/skip", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("note", valid.String().Trim().Max(300).Optional()))
		if err != nil {
			return err
		}
		r, err := openOne(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE lock_changes SET status = 'skipped', done_by = ?, done_at = datetime('now'), note = ? WHERE id = ?`, c.U.ID, orNil(b["note"]), r["id"]); err != nil {
			return err
		}
		if err := c.Audit("lock.skip", fmt.Sprintf("%s: %s", lockchangeTaskOf(str(r["kind"])), str(r["name"]))); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})

	// A manager marks something that is signed out as lost (same as the holder answering "Not anymore").
	rt.staff("POST /office/gear/loans/{id}/lost", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		l, err := c.One(`SELECT l.*, g.name, g.kind, u.name user_name FROM gear_loans l JOIN gear g ON g.id = l.gear_id LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?`, id)
		if err != nil {
			return err
		}
		if l == nil {
			return notFound("Not found")
		}
		if l["back_at"] != nil {
			return conflict("It is not signed out")
		}
		if l["gone_at"] != nil {
			return conflict("It is already marked as lost")
		}
		if _, err := c.Run(`UPDATE gear_loans SET gone_at = datetime('now'), check_pending = 0 WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		who := str(l["user_name"])
		if who == "" {
			who = "someone"
		}
		if err := c.Audit("gear.lost", fmt.Sprintf("%s (%s)", str(l["name"]), who)); err != nil {
			return err
		}
		opened, err := c.lockchangeOpen(l["id"], "lost")
		if err != nil {
			return err
		}
		c.Notify("office")
		return c.JSON(M{"ok": true, "lockChange": opened})
	})
}
