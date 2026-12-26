package server

// Port of monthclose.js (round 62): close a finished month.
//   - Table month_closes (migrations/0088): one row per close; the month is closed while reopened_at is NULL.
//   - POST /books/close {month: "YYYY-MM", force?} (owner; the month must be over; audited books.close). Round 63:
//     while the close checklist (closecheck.go) has blocking items it answers 409 unless force is true.
//   - POST /books/reopen {month, reason} (owner; reason required; audited books.reopen "November 2026: reason").
//   - GET /books/closed (managers and accountants): the closed months with who closed them and when, and the last
//     reopens.
//   - monthClosedFor(day) / assertOpen(day): every write that would change money already counted in a closed month
//     calls assertOpen with the business day it belongs to and is refused with 409 "November 2026 is closed. The
//     owner can reopen it in Books." (assertOpenAt for a UTC timestamp, assertOpenOrder for an order's business day,
//     assertOpenRange for a span of days). The guarded routes are listed in HANDOFF.md.

import (
	"fmt"
	"regexp"
	"time"
	"unicode/utf16"
)

func init() { modules = append(modules, (*App).registerMonthClose) }

var monthcloseRx = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

// monthLabel: "2026-11" → "November 2026".
func monthLabel(m string) string {
	t, err := time.Parse("2006-01", m)
	if err != nil {
		return m
	}
	return t.Format("January 2006")
}

func monthcloseMsg(m string) string {
	return monthLabel(m) + " is closed. The owner can reopen it in Books."
}

func (c *C) monthcloseIsClosed(m string) (bool, error) {
	n, err := c.N(`SELECT COUNT(*) FROM month_closes WHERE month = ? AND reopened_at IS NULL`, m)
	return n > 0, err
}

// monthClosedFor: the refusal message when the business day (YYYY-MM-DD) is in a closed month, else "".
func (c *C) monthClosedFor(day string) (string, error) {
	if len(day) < 7 || !monthcloseRx.MatchString(day[:7]) {
		return "", nil
	}
	closed, err := c.monthcloseIsClosed(day[:7])
	if err != nil || !closed {
		return "", err
	}
	return monthcloseMsg(day[:7]), nil
}

// assertOpen: 409 when the business day is in a closed month.
func (c *C) assertOpen(day string) error {
	msg, err := c.monthClosedFor(day)
	if err != nil {
		return err
	}
	if msg != "" {
		return conflict(msg)
	}
	return nil
}

// assertOpenAt: the same for a UTC "YYYY-MM-DD HH:MM:SS" timestamp (its business day in the location's time zone).
func (c *C) assertOpenAt(ts any) error {
	if ts == nil || str(ts) == "" {
		return nil
	}
	d, err := c.Val(`SELECT localdate(?) d`, str(ts))
	if err != nil {
		return err
	}
	return c.assertOpen(str(d))
}

// assertOpenOrder: an order's business day is the day it was created.
func (c *C) assertOpenOrder(o map[string]any) error {
	if o == nil {
		return nil
	}
	return c.assertOpenAt(o["created_at"])
}

// assertOpenRange: 409 when any month from `from` to `to` (YYYY-MM-DD) is closed (the earliest one is named).
func (c *C) assertOpenRange(from, to string) error {
	if len(from) < 7 || len(to) < 7 {
		return nil
	}
	r, err := c.One(`SELECT month FROM month_closes WHERE reopened_at IS NULL AND month >= ? AND month <= ? ORDER BY month LIMIT 1`, from[:7], to[:7])
	if err != nil {
		return err
	}
	if r != nil {
		return conflict(monthcloseMsg(str(r["month"])))
	}
	return nil
}

func monthcloseView(r map[string]any) M {
	v := M{"month": str(r["month"]), "label": monthLabel(str(r["month"])), "closedAt": r["closed_at"], "closedBy": orNil(r["closed_by_name"])}
	if r["reopened_at"] != nil {
		v["reopenedAt"] = r["reopened_at"]
		v["reopenedBy"] = orNil(r["reopened_by_name"])
		v["reason"] = str(r["reason"])
	}
	return v
}

func (c *C) monthcloseList() (M, error) {
	this, err := time.Parse("2006-01-02", opsToday(c))
	if err != nil {
		return nil, err
	}
	last := this.AddDate(0, -1, 0).Format("2006-01")
	months, err := c.All(`SELECT * FROM month_closes WHERE reopened_at IS NULL ORDER BY month DESC`)
	if err != nil {
		return nil, err
	}
	reopened, err := c.All(`SELECT * FROM month_closes WHERE reopened_at IS NOT NULL ORDER BY reopened_at DESC, id DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	lastClosed, err := c.monthcloseIsClosed(last)
	if err != nil {
		return nil, err
	}
	mv, rv := []M{}, []M{}
	for _, r := range months {
		mv = append(mv, monthcloseView(r))
	}
	for _, r := range reopened {
		rv = append(rv, monthcloseView(r))
	}
	return M{"months": mv, "reopened": rv, "lastMonth": last, "lastMonthLabel": monthLabel(last), "lastMonthClosed": lastClosed}, nil
}

// monthcloseMonthOf: the body's month, checked by hand as in Node.
func (c *C) monthcloseMonthOf() (string, error) {
	b, _ := c.Raw().(map[string]any)
	m, ok := b["month"].(string)
	if !ok || !monthcloseRx.MatchString(m) {
		return "", bad("Pick a month")
	}
	return m, nil
}

func (a *App) registerMonthClose(rt *router) {
	rt.staff("GET /books/closed", "manager", func(c *C) error {
		v, err := c.monthcloseList()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /books/close", "owner", func(c *C) error {
		month, err := c.monthcloseMonthOf()
		if err != nil {
			return err
		}
		if month >= opsToday(c)[:7] {
			return bad("You can only close a month that has ended.")
		}
		closed, err := c.monthcloseIsClosed(month)
		if err != nil {
			return err
		}
		if closed {
			return conflict(fmt.Sprintf("%s is already closed.", monthLabel(month)))
		}
		// round 63: blocking items from the close checklist (closecheck.go) need force: true
		open, err := c.closecheckBlocking(month)
		if err != nil {
			return err
		}
		things := "1 thing"
		if open != 1 {
			things = fmt.Sprintf("%d things", open)
		}
		if b, _ := c.Raw().(map[string]any); open > 0 && b["force"] != true {
			return conflict(fmt.Sprintf("%s has %s still open. Close it anyway with force.", monthLabel(month), things))
		}
		if _, err := c.Run(`INSERT INTO month_closes (month, closed_by, closed_by_name) VALUES (?, ?, ?)`, month, c.U.ID, c.U.Name); err != nil {
			return err
		}
		detail := monthLabel(month)
		if open > 0 {
			detail += " (closed with " + things + " still open)"
		}
		if err := c.Audit("books.close", detail); err != nil {
			return err
		}
		c.Notify("books")
		// round 64: with month_pack_auto on, the accountant month pack (monthpack.go) goes out now; a failed send
		// never fails the close
		pack, err := c.monthpackOnClose(month)
		if err != nil {
			return err
		}
		v, err := c.monthcloseList()
		if err != nil {
			return err
		}
		if pack != nil {
			v["pack"] = pack
		}
		return c.JSON(v)
	})
	rt.staff("POST /books/reopen", "owner", func(c *C) error {
		month, err := c.monthcloseMonthOf()
		if err != nil {
			return err
		}
		b, _ := c.Raw().(map[string]any)
		reason := ""
		if s, ok := b["reason"].(string); ok {
			reason = caterdietTrim(s)
		}
		if reason == "" {
			return bad("Say why you are reopening it")
		}
		if len(utf16.Encode([]rune(reason))) > 200 {
			return bad("Keep the reason to 200 characters or fewer")
		}
		r, err := c.One(`SELECT id FROM month_closes WHERE month = ? AND reopened_at IS NULL`, month)
		if err != nil {
			return err
		}
		if r == nil {
			return conflict(fmt.Sprintf("%s is not closed.", monthLabel(month)))
		}
		if _, err := c.Run(`UPDATE month_closes SET reopened_by = ?, reopened_by_name = ?, reopened_at = datetime('now'), reason = ? WHERE id = ?`, c.U.ID, c.U.Name, reason, r["id"]); err != nil {
			return err
		}
		if err := c.Audit("books.reopen", monthLabel(month)+": "+reason); err != nil {
			return err
		}
		c.Notify("books")
		v, err := c.monthcloseList()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
