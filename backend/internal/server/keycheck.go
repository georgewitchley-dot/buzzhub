package server

// Port of keycheck.js (round 43): key check-in every 3 months. Everyone holding keys, fobs, alarm codes or other
// signed-out gear is asked to confirm they still have each one. "Not anymore" flags the item for managers right
// away; anyone who hasn't answered after 7 days is listed for managers, who get one reminder per round.

import (
	"fmt"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerKeyCheck) }

const (
	keycheckEveryDays = 90
	keycheckLateDays  = 7
	// open loans that can be asked: still out, not already waiting for an answer, not flagged, active gear and person
	keycheckAskable = `FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.back_at IS NULL AND l.gone_at IS NULL AND l.check_pending = 0 AND g.active = 1 AND u.active = 1`
)

func keycheckHoursSince(sql string) float64 {
	t, err := time.Parse("2006-01-02 15:04:05", sql)
	if err != nil {
		return 0
	}
	return max(0, float64(time.Since(t).Milliseconds())/3600000)
}

func keycheckFirst(name string) string { return strings.Split(name, " ")[0] }

func keycheckPlural(n int, word string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func (c *C) keycheckTell(title, body, tag string) { c.upkeepTellManagers(title, body, "/office", tag) }

// keycheckOpenRound asks everyone about everything they hold. Returns how many items were asked about.
func (c *C) keycheckOpenRound(by *auth.User, ip string) (int, error) {
	rows, err := c.All(`SELECT l.id ` + keycheckAskable + ` ORDER BY l.id`)
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	var byID any
	if by != nil {
		byID = by.ID
	}
	r, err := c.Run(`INSERT INTO gear_check_rounds (opened_at, opened_by, asked) VALUES (datetime('now'), ?, ?)`, byID, len(rows))
	if err != nil {
		return 0, err
	}
	rid := r.LastID
	for _, x := range rows {
		if _, err := c.Run(`UPDATE gear_loans SET check_round = ?, check_asked_at = datetime('now'), check_pending = 1 WHERE id = ?`, rid, x["id"]); err != nil {
			return 0, err
		}
	}
	if err := c.AuditAs(by, "gear.checkin_round", keycheckPlural(len(rows), "item"), ip); err != nil {
		return 0, err
	}
	c.Notify("office")
	return len(rows), nil
}

// keycheckRoundBase: the next round opens 90 days after the last one (or after the oldest item still out).
func (c *C) keycheckRoundBase() (string, error) {
	last, err := c.One(`SELECT opened_at FROM gear_check_rounds ORDER BY id DESC LIMIT 1`)
	if err != nil {
		return "", err
	}
	if last != nil {
		return str(last["opened_at"]), nil
	}
	m, err := c.One(`SELECT MIN(l.out_at) m ` + keycheckAskable)
	if err != nil || m == nil || m["m"] == nil {
		return "", err
	}
	return str(m["m"]), nil
}

// keycheckSweep is h.gearCheckSweep.
func (c *C) keycheckSweep() (int, error) {
	if c.S()["gear_checkin"] == "0" {
		return 0, nil
	}
	n := 0
	base, err := c.keycheckRoundBase()
	if err != nil {
		return 0, err
	}
	if base != "" && keycheckHoursSince(base) >= keycheckEveryDays*24 {
		k, err := c.keycheckOpenRound(nil, "")
		if err != nil {
			return 0, err
		}
		n += k
	}
	r, err := c.One(`SELECT * FROM gear_check_rounds ORDER BY id DESC LIMIT 1`)
	if err != nil {
		return 0, err
	}
	if r != nil && r["reminded_at"] == nil && keycheckHoursSince(str(r["opened_at"])) >= keycheckLateDays*24 {
		if _, err := c.Run(`UPDATE gear_check_rounds SET reminded_at = datetime('now') WHERE id = ?`, r["id"]); err != nil {
			return 0, err
		}
		late, err := c.All(`SELECT g.name, u.name user_name FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.check_round = ? AND l.check_pending = 1 AND l.back_at IS NULL ORDER BY l.user_id, g.id`, r["id"])
		if err != nil {
			return 0, err
		}
		if len(late) > 0 {
			n++
			names := []string{}
			for _, x := range late {
				names = append(names, fmt.Sprintf("%s (%s)", keycheckFirst(str(x["user_name"])), str(x["name"])))
			}
			c.keycheckTell(fmt.Sprintf("%s: %s not confirmed", c.S()["business_name"], keycheckPlural(len(late), "key")),
				fmt.Sprintf("No answer after a week: %s. Ask them in person.", strings.Join(names, ", ")), "gearcheck-late")
		}
	}
	return n, nil
}

// keycheckFor is h.gearCheckFor: what this person is being asked to confirm right now.
func (c *C) keycheckFor(uid int64) ([]M, error) {
	rows, err := c.All(`SELECT l.id, g.name, g.kind, g.tag, l.check_asked_at FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.check_pending = 1 AND l.back_at IS NULL AND g.active = 1 ORDER BY g.id`, uid)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"loanId": r["id"], "name": r["name"], "kind": r["kind"], "tag": r["tag"], "askedAt": r["check_asked_at"]})
	}
	return out, nil
}

// keycheckAnswer is h.gearCheckAnswer: yes, I still have it; or not anymore (flags it for managers).
func (c *C) keycheckAnswer(user *auth.User, loanID int64, have bool, ip string) error {
	l, err := c.One(`SELECT l.*, g.name, g.kind FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.id = ? AND l.user_id = ?`, loanID, user.ID)
	if err != nil {
		return err
	}
	if l == nil {
		return notFound("Not found")
	}
	if l["back_at"] != nil || i64(l["check_pending"]) == 0 {
		return conflict("You already answered this one")
	}
	name, kind := str(l["name"]), str(l["kind"])
	if have {
		if _, err := c.Run(`UPDATE gear_loans SET check_pending = 0, confirmed_at = datetime('now') WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		if err := c.AuditAs(user, "gear.checkin_yes", name, ip); err != nil {
			return err
		}
	} else {
		if _, err := c.Run(`UPDATE gear_loans SET check_pending = 0, gone_at = datetime('now') WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		if err := c.AuditAs(user, "gear.checkin_gone", name, ip); err != nil {
			return err
		}
		// change the lock, reprogram the fob or change the code
		if _, err := c.lockchangeOpen(l["id"], "gone"); err != nil {
			return err
		}
		what := name
		if kind == "alarm_code" {
			what = "the code for " + name
		}
		extra := ""
		switch kind {
		case "key":
			extra = ", or change the lock"
		case "alarm_code":
			extra = " and delete their code at the panel"
		}
		c.keycheckTell(fmt.Sprintf("%s: %s no longer has %s", c.S()["business_name"], user.Name, what),
			fmt.Sprintf("%s says they don't have %s anymore. Find out where it went%s.", keycheckFirst(user.Name), what, extra), fmt.Sprintf("gearcheck-%v", l["id"]))
	}
	c.Notify("office")
	return nil
}

func (a *App) registerKeyCheck(rt *router) {
	a.every("gear check-in", time.Hour, func(c *C) error { _, err := c.keycheckSweep(); return err })
	a.G["gearCheckSweep"] = func(c *C, args ...any) (any, error) { return c.keycheckSweep() }
	a.G["gearCheckFor"] = func(c *C, args ...any) (any, error) { return c.keycheckFor(i64(args[0])) }
	a.G["gearCheckAnswer"] = func(c *C, args ...any) (any, error) {
		return nil, c.keycheckAnswer(args[0].(*auth.User), i64(args[1]), args[2].(bool), str(args[3]))
	}

	rt.staff("GET /office/gear/checkin/mine", "staff", func(c *C) error {
		list, err := c.keycheckFor(c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(list)
	})
	rt.staff("POST /office/gear/loans/{id}/answer", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("have", valid.Bool()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := c.keycheckAnswer(c.U, id, b["have"].(bool), c.IP()); err != nil {
			return err
		}
		return c.OK()
	})

	rt.staff("GET /office/gear/checkin", "manager", func(c *C) error {
		on := c.S()["gear_checkin"] != "0"
		today := officeToday(c)
		last, err := c.One(`SELECT r.*, u.name by_name FROM gear_check_rounds r LEFT JOIN users u ON u.id = r.opened_by ORDER BY r.id DESC LIMIT 1`)
		if err != nil {
			return err
		}
		base, err := c.keycheckRoundBase()
		if err != nil {
			return err
		}
		var nextRound any
		if on && base != "" {
			nr := addDays(officeLocalDay(c, base), keycheckEveryDays)
			if nr < today {
				nr = today
			}
			nextRound = nr
		}
		rows, err := c.All(`SELECT l.id, l.gear_id, l.user_id, l.out_at, l.check_asked_at, l.check_pending, l.confirmed_at, l.gone_at, g.name, g.kind, g.tag, u.name user_name, u.active user_active
      FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.back_at IS NULL AND g.active = 1 ORDER BY l.user_id, g.id`)
		if err != nil {
			return err
		}
		items := []M{}
		counts := M{"waiting": 0, "late": 0, "gone": 0, "confirmed": 0, "notAsked": 0}
		for _, r := range rows {
			pending := i64(r["check_pending"]) != 0
			waited := 0.0
			if pending {
				waited = keycheckHoursSince(str(r["check_asked_at"]))
			}
			state := "not_asked"
			switch {
			case r["gone_at"] != nil:
				state = "gone"
			case pending && waited >= keycheckLateDays*24:
				state = "late"
			case pending:
				state = "waiting"
			case r["confirmed_at"] != nil:
				state = "confirmed"
			}
			key := state
			if state == "not_asked" {
				key = "notAsked"
			}
			counts[key] = counts[key].(int) + 1
			var daysWaiting any
			if pending {
				daysWaiting = int64(waited / 24)
			}
			items = append(items, M{"loanId": r["id"], "gearId": r["gear_id"], "name": r["name"], "kind": r["kind"], "tag": r["tag"], "userId": r["user_id"], "userName": r["user_name"],
				"userActive": i64(r["user_active"]) == 1, "outAt": r["out_at"], "askedAt": r["check_asked_at"], "confirmedAt": r["confirmed_at"], "goneAt": r["gone_at"], "state": state, "daysWaiting": daysWaiting})
		}
		var lastRound any
		if last != nil {
			lastRound = M{"openedAt": last["opened_at"], "asked": last["asked"], "by": orNil(last["by_name"]), "reminded": last["reminded_at"] != nil}
		}
		return c.JSON(M{"on": on, "everyDays": keycheckEveryDays, "lateDays": keycheckLateDays, "nextRound": nextRound, "lastRound": lastRound, "items": items, "counts": counts})
	})
	rt.staff("POST /office/gear/checkin", "manager", func(c *C) error {
		n, err := c.keycheckOpenRound(c.U, c.IP())
		if err != nil {
			return err
		}
		if n == 0 {
			return conflict("Nothing to ask about right now: no one has anything signed out that is not already waiting for an answer")
		}
		return c.JSON(M{"asked": n})
	})
	rt.staff("POST /office/gear/loans/{id}/clear", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		l, err := c.One(`SELECT l.*, g.name, u.name user_name FROM gear_loans l JOIN gear g ON g.id = l.gear_id LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?`, id)
		if err != nil {
			return err
		}
		if l == nil {
			return notFound("Not found")
		}
		if l["gone_at"] == nil || l["back_at"] != nil {
			return conflict("This one is not flagged")
		}
		if _, err := c.Run(`UPDATE gear_loans SET gone_at = NULL, confirmed_at = datetime('now') WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		if err := c.lockchangeDrop(l["id"], c.U.ID); err != nil {
			return err
		}
		who := str(l["user_name"])
		if who == "" {
			who = "someone"
		}
		if err := c.Audit("gear.checkin_clear", fmt.Sprintf("%s still with %s", str(l["name"]), who)); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
}
