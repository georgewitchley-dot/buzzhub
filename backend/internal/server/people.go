package server

// Port of server/src/people.js: availability, time off, shift swaps, server performance, two-way guest chat.

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerPeople) }

var peopleDays = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}

// peopleNice: "Mon, Nov 23 18:00" from 'YYYY-MM-DD HH:MM'.
func peopleNice(sl string) string {
	d, t, _ := strings.Cut(sl, " ")
	x, err := time.Parse("2006-01-02", d)
	if err != nil {
		return "Invalid Date " + t
	}
	return x.Format("Mon, Jan 2") + " " + t
}

// peopleShiftConflicts: time off, or outside availability (Node's shiftConflicts).
func (c *C) peopleShiftConflicts(userID any, date, start, end string) ([]string, error) {
	out := []string{}
	off, err := c.One(`SELECT * FROM time_off WHERE user_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ? LIMIT 1`, userID, date, date)
	if err != nil {
		return nil, err
	}
	if off != nil {
		s := "approved time off"
		if truthy(off["reason"]) {
			s += " (" + str(off["reason"]) + ")"
		}
		out = append(out, s)
	}
	pend, err := c.N(`SELECT COUNT(*) FROM time_off WHERE user_id = ? AND status = 'pending' AND start_date <= ? AND end_date >= ?`, userID, date, date)
	if err != nil {
		return nil, err
	}
	if pend > 0 {
		out = append(out, "a time-off request waiting for approval")
	}
	av, err := c.One(`SELECT * FROM availability WHERE user_id = ? AND dow = ?`, userID, dow(date))
	if err != nil {
		return nil, err
	}
	if av != nil {
		day := peopleDays[i64(av["dow"])%7]
		if !truthy(av["available"]) {
			out = append(out, "not available on "+day+"s")
		} else if st, en := str(av["start_time"]), str(av["end_time"]); st != "" && en != "" && (start < st || end > en || end <= start) {
			out = append(out, fmt.Sprintf("available %s–%s on %ss", st, en, day))
		}
	}
	return out, nil
}

var peopleChatRecent = struct {
	sync.Mutex
	m map[string][]time.Time
}{m: map[string][]time.Time{}}

func (c *C) peopleName(id any) (string, error) {
	v, err := c.Val(`SELECT name FROM users WHERE id = ?`, id)
	if err != nil {
		return "", err
	}
	if s := str(v); s != "" {
		return s, nil
	}
	return "Someone", nil
}

func (c *C) peopleTellManagers(title, body string) {
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": title, "body": body, "tag": "team", "url": "/shifts"}, 0)
}
func (c *C) peopleTellUser(uid int64, title, body string) {
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": title, "body": body, "tag": "team", "url": "/my-shifts"}, uid)
}

func (c *C) peopleThread(gid any) ([]store.Row, error) {
	rows, err := c.All(`SELECT m.id, m.sender, m.body, m.at, m.read_at, u.name staff_name FROM messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.guest_id = ? ORDER BY m.id DESC LIMIT 80`, gid)
	if err != nil {
		return nil, err
	}
	for i, j := 0, len(rows)-1; i < j; i, j = i+1, j-1 {
		rows[i], rows[j] = rows[j], rows[i]
	}
	return rows, nil
}

func (c *C) peopleQuick() []any {
	var q any
	if err := json.Unmarshal([]byte(c.S()["chat_quick"]), &q); err != nil {
		return []any{}
	}
	l, ok := q.([]any)
	if !ok {
		return []any{}
	}
	if len(l) > 8 {
		l = l[:8]
	}
	return l
}

func peoplePlural(n int64, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

/* ===== availability, time off and swaps as functions (Node's h.peopleAct), shared with the lock-screen time card ===== */

// peopleAvailabilityDays is parse(z.object({ days: availabilityDays }), body).days.
func peopleAvailabilityDays(raw any) ([]any, error) {
	hm := func() *valid.StringS { return valid.String().Regex(`^(\d{2}:\d{2})?$`) }
	el := valid.Ordered("dow", valid.Int().Min(0).Max(6), "available", valid.Bool(), "start", hm(), "end", hm())
	b, verr := valid.Obj(valid.Object(map[string]valid.Schema{"days": valid.Array(el)}), raw)
	lenMsg := ""
	if rm, ok := raw.(map[string]any); ok {
		if arr, ok := rm["days"].([]any); ok && len(arr) != 7 {
			if len(arr) < 7 {
				lenMsg = "days: Too small: expected array to have exactly 7 items"
			} else {
				lenMsg = "days: Too big: expected array to have exactly 7 items"
			}
		}
	}
	if verr != nil || lenMsg != "" {
		msg := lenMsg
		if verr != nil {
			msg = verr.Error()
			if lenMsg != "" {
				msg += "; " + lenMsg
			}
		}
		return nil, bad(msg)
	}
	return b["days"].([]any), nil
}

// peopleTimeOffSchema is timeOffSchema.
func peopleTimeOffSchema() *valid.ObjectS {
	ymd := func() *valid.StringS { return valid.String().Regex(`^\d{4}-\d{2}-\d{2}$`) }
	return valid.Ordered("start", ymd(), "end", ymd(), "reason", valid.String().Trim().Max(120).Optional())
}

// peopleSwapOfferSchema is swapOfferSchema.
func peopleSwapOfferSchema() *valid.ObjectS {
	return valid.Ordered("scheduleId", valid.Int(), "toUser", valid.Int().Nullable().Optional(), "note", valid.String().Trim().Max(120).Optional())
}

func (c *C) peopleActAvailability(u *auth.User, days []any, ip string) error {
	for _, d := range days {
		m := d.(valid.M)
		if _, err := c.Run(`INSERT INTO availability (user_id, dow, available, start_time, end_time) VALUES (?,?,?,?,?) ON CONFLICT(user_id, dow) DO UPDATE SET available = excluded.available, start_time = excluded.start_time, end_time = excluded.end_time`,
			u.ID, m["dow"], m["available"], orNil(m["start"]), orNil(m["end"])); err != nil {
			return err
		}
	}
	if err := c.AuditAs(u, "availability.set", "", ip); err != nil {
		return err
	}
	c.Notify("shifts")
	return nil
}

func (c *C) peopleActTimeOff(u *auth.User, b valid.M, ip string) error {
	start, end := str(b["start"]), str(b["end"])
	if end < start {
		return bad("The last day is before the first day")
	}
	if start < c.teamToday() {
		return bad("Pick days from today on")
	}
	bl, err := c.backroomBlackoutFor(start, end)
	if err != nil {
		return err
	}
	if len(bl) > 0 && str(bl[0]["mode"]) == "block" {
		b0 := bl[0]
		when := "on " + str(b0["start_date"])
		if str(b0["start_date"]) != str(b0["end_date"]) {
			when = str(b0["start_date"]) + " to " + str(b0["end_date"])
		}
		return conflict(fmt.Sprintf("Time off isn't available %s: %s", when, str(b0["reason"])))
	}
	if _, err := c.Run(`INSERT INTO time_off (user_id, start_date, end_date, reason) VALUES (?,?,?,?)`, u.ID, start, end, orNil(b["reason"])); err != nil {
		return err
	}
	clash, err := c.N(`SELECT COUNT(*) n FROM schedule WHERE user_id = ? AND substr(start_local,1,10) BETWEEN ? AND ?`, u.ID, start, end)
	if err != nil {
		return err
	}
	msg := u.Name + " asked for " + start
	if end != start {
		msg += " to " + end
	}
	msg += " off"
	if clash > 0 {
		msg += fmt.Sprintf(" (they're scheduled for %d shift%s)", clash, peoplePlural(clash, "", "s"))
	}
	if len(bl) > 0 {
		msg += ". Note: this is during a blackout (" + str(bl[0]["reason"]) + ")"
	}
	c.peopleTellManagers(c.S()["business_name"]+": time off request", msg+".")
	if err := c.AuditAs(u, "timeoff.request", start+".."+end, ip); err != nil {
		return err
	}
	c.Notify("shifts")
	return nil
}

func (c *C) peopleActCancelTimeOff(u *auth.User, id int64) error {
	if _, err := c.Run(`UPDATE time_off SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status IN ('pending','approved')`, id, u.ID); err != nil {
		return err
	}
	c.Notify("shifts")
	return nil
}

func (c *C) peopleActOfferSwap(u *auth.User, b valid.M, ip string) error {
	sh, err := c.One(`SELECT * FROM schedule WHERE id = ? AND user_id = ?`, b["scheduleId"], u.ID)
	if err != nil {
		return err
	}
	if sh == nil {
		return forbidden("That is not your shift")
	}
	sl := str(sh["start_local"])
	if teamSlice(sl, 0, 10) < c.teamToday() {
		return bad("That shift has passed")
	}
	if n, err := c.N(`SELECT COUNT(*) FROM shift_swaps WHERE schedule_id = ? AND status IN ('open','claimed')`, sh["id"]); err != nil {
		return err
	} else if n > 0 {
		return conflict("You already offered this shift")
	}
	if _, err := c.Run(`INSERT INTO shift_swaps (schedule_id, from_user, to_user, note) VALUES (?,?,?,?)`, sh["id"], u.ID, orNil(b["toUser"]), orNil(b["note"])); err != nil {
		return err
	}
	nextDay := ""
	if teamSlice(str(sh["end_local"]), 11, 16) <= teamSlice(sl, 11, 16) { // ends the next morning
		nextDay = " (next day)"
	}
	msg := fmt.Sprintf("%s wants someone to take %s–%s%s.", u.Name, peopleNice(sl), teamSlice(str(sh["end_local"]), 11, 99), nextDay)
	if truthy(b["toUser"]) {
		c.peopleTellUser(i64(b["toUser"]), "Can you take a shift?", msg)
	} else {
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager"}, M{"title": "Shift up for grabs", "body": msg, "tag": "swap", "url": "/my-shifts"}, 0)
	}
	if err := c.AuditAs(u, "swap.offer", peopleNice(sl), ip); err != nil {
		return err
	}
	c.Notify("shifts")
	return nil
}

func (c *C) peopleActClaimSwap(u *auth.User, id int64, ip string) error {
	w, err := c.One(`SELECT w.*, s.start_local, s.end_local FROM shift_swaps w JOIN schedule s ON s.id = w.schedule_id WHERE w.id = ? AND w.status = 'open'`, id)
	if err != nil {
		return err
	}
	if w == nil || i64(w["from_user"]) == u.ID || (truthy(w["to_user"]) && i64(w["to_user"]) != u.ID) {
		return conflict("This shift is no longer open")
	}
	sl, el := str(w["start_local"]), str(w["end_local"])
	issues, err := c.peopleShiftConflicts(u.ID, teamSlice(sl, 0, 10), teamSlice(sl, 11, 99), teamSlice(el, 11, 99))
	if err != nil {
		return err
	}
	if _, err := c.Run(`UPDATE shift_swaps SET status = 'claimed', claimed_by = ? WHERE id = ?`, u.ID, w["id"]); err != nil {
		return err
	}
	from, err := c.peopleName(w["from_user"])
	if err != nil {
		return err
	}
	note := ""
	if len(issues) > 0 {
		note = " Note: " + strings.Join(issues, ", ") + "."
	}
	c.peopleTellManagers(c.S()["business_name"]+": approve a shift swap", fmt.Sprintf("%s will take %s's %s shift.%s", u.Name, from, peopleNice(sl), note))
	if err := c.AuditAs(u, "swap.claim", peopleNice(sl), ip); err != nil {
		return err
	}
	c.Notify("shifts")
	return nil
}

func (c *C) peopleActCancelSwap(u *auth.User, id int64) error {
	if _, err := c.Run(`UPDATE shift_swaps SET status = 'cancelled' WHERE id = ? AND from_user = ? AND status IN ('open','claimed')`, id, u.ID); err != nil {
		return err
	}
	c.Notify("shifts")
	return nil
}

// peopleOpenSwapsFor is act.openSwapsFor(uid): shifts others offered that this person may pick up.
func (c *C) peopleOpenSwapsFor(uid int64) ([]store.Row, error) {
	return c.All(`SELECT w.id, w.note, s.start_local, s.end_local, s.role_note, u.name from_name FROM shift_swaps w JOIN schedule s ON s.id = w.schedule_id JOIN users u ON u.id = w.from_user WHERE w.status = 'open' AND w.from_user <> ? AND (w.to_user IS NULL OR w.to_user = ?) AND substr(s.start_local,1,10) >= ? ORDER BY s.start_local LIMIT 20`, uid, uid, c.teamToday())
}

// peopleAvailabilityOf is act.availabilityOf(uid): the seven weekdays, available all day unless set.
func (c *C) peopleAvailabilityOf(uid int64) ([]M, error) {
	avail, err := c.All(`SELECT * FROM availability WHERE user_id = ?`, uid)
	if err != nil {
		return nil, err
	}
	days := []M{}
	for i, d := range peopleDays {
		m := M{"dow": i, "day": d, "available": true, "start": "", "end": ""}
		for _, x := range avail {
			if i64(x["dow"]) == int64(i) {
				m["available"], m["start"], m["end"] = truthy(x["available"]), str(x["start_time"]), str(x["end_time"])
				break
			}
		}
		days = append(days, m)
	}
	return days, nil
}

func (a *App) registerPeople(rt *router) {
	a.G["shiftConflicts"] = func(c *C, args ...any) (any, error) {
		return c.peopleShiftConflicts(args[0], str(args[1]), str(args[2]), str(args[3]))
	}

	/* ===== my schedule ===== */
	rt.staff("GET /me/schedule", "staff", func(c *C) error {
		today, uid := c.teamToday(), c.U.ID
		shifts, err := c.All(`SELECT s.*, (SELECT status FROM shift_swaps w WHERE w.schedule_id = s.id AND w.status IN ('open','claimed') LIMIT 1) swap_status FROM schedule s WHERE s.user_id = ? AND substr(s.start_local,1,10) >= ? ORDER BY s.start_local LIMIT 60`, uid, today)
		if err != nil {
			return err
		}
		openSwaps, err := c.All(`SELECT w.id, w.note, w.status, s.start_local, s.end_local, s.role_note, u.name from_name FROM shift_swaps w JOIN schedule s ON s.id = w.schedule_id JOIN users u ON u.id = w.from_user WHERE w.status = 'open' AND w.from_user <> ? AND (w.to_user IS NULL OR w.to_user = ?) AND substr(s.start_local,1,10) >= ? ORDER BY s.start_local`, uid, uid, today)
		if err != nil {
			return err
		}
		timeOff, err := c.All(`SELECT * FROM time_off WHERE user_id = ? AND end_date >= ? ORDER BY start_date`, uid, addDays(today, -30))
		if err != nil {
			return err
		}
		team, err := c.All(`SELECT id, name FROM users WHERE active = 1 AND id <> ? ORDER BY name`, uid)
		if err != nil {
			return err
		}
		days, err := c.peopleAvailabilityOf(uid)
		if err != nil {
			return err
		}
		return c.JSON(M{"shifts": shifts, "openSwaps": openSwaps, "timeOff": timeOff, "availability": days, "team": team})
	})
	rt.staff("PUT /me/availability", "staff", func(c *C) error {
		days, err := peopleAvailabilityDays(c.Raw())
		if err != nil {
			return err
		}
		if err := c.peopleActAvailability(c.U, days, c.IP()); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /me/time-off", "staff", func(c *C) error {
		b, err := c.Body(peopleTimeOffSchema())
		if err != nil {
			return err
		}
		if err := c.peopleActTimeOff(c.U, b, c.IP()); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /me/time-off/{id}/cancel", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := c.peopleActCancelTimeOff(c.U, id); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /me/swaps", "staff", func(c *C) error {
		b, err := c.Body(peopleSwapOfferSchema())
		if err != nil {
			return err
		}
		if err := c.peopleActOfferSwap(c.U, b, c.IP()); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /swaps/{id}/claim", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := c.peopleActClaimSwap(c.U, id, c.IP()); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /swaps/{id}/cancel", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := c.peopleActCancelSwap(c.U, id); err != nil {
			return err
		}
		return c.OK()
	})

	/* ===== manager: approve requests ===== */
	rt.staff("GET /team/requests", "manager", func(c *C) error {
		timeOff, err := c.All(`SELECT t.*, u.name, (SELECT COUNT(*) FROM schedule s WHERE s.user_id = t.user_id AND substr(s.start_local,1,10) BETWEEN t.start_date AND t.end_date) shifts FROM time_off t JOIN users u ON u.id = t.user_id WHERE t.status = 'pending' ORDER BY t.start_date`)
		if err != nil {
			return err
		}
		swaps, err := c.All(`SELECT w.*, s.start_local, s.end_local, f.name from_name, c.name claimed_name FROM shift_swaps w JOIN schedule s ON s.id = w.schedule_id JOIN users f ON f.id = w.from_user LEFT JOIN users c ON c.id = w.claimed_by WHERE w.status IN ('open','claimed') ORDER BY s.start_local`)
		if err != nil {
			return err
		}
		for _, w := range swaps {
			w["issues"] = []string{}
			if truthy(w["claimed_by"]) {
				sl, el := str(w["start_local"]), str(w["end_local"])
				is, err := c.peopleShiftConflicts(w["claimed_by"], teamSlice(sl, 0, 10), teamSlice(sl, 11, 99), teamSlice(el, 11, 99))
				if err != nil {
					return err
				}
				w["issues"] = is
			}
		}
		upcoming, err := c.All(`SELECT t.start_date, t.end_date, u.name FROM time_off t JOIN users u ON u.id = t.user_id WHERE t.status = 'approved' AND t.end_date >= ? ORDER BY t.start_date LIMIT 30`, c.teamToday())
		if err != nil {
			return err
		}
		avail, err := c.All(`SELECT a.*, u.name FROM availability a JOIN users u ON u.id = a.user_id WHERE u.active = 1`)
		if err != nil {
			return err
		}
		return c.JSON(M{"timeOff": timeOff, "swaps": swaps, "upcomingOff": upcoming, "availability": avail})
	})
	rt.staff("POST /time-off/{id}/decide", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"approve": valid.Bool()}))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.One(`SELECT * FROM time_off WHERE id = ? AND status = 'pending'`, id)
		if err != nil {
			return err
		}
		if t == nil {
			return conflict("Already decided")
		}
		approve := b["approve"].(bool)
		st := "denied"
		if approve {
			st = "approved"
		}
		if _, err := c.Run(`UPDATE time_off SET status = ?, decided_by = ? WHERE id = ?`, st, c.U.ID, t["id"]); err != nil {
			return err
		}
		sd, ed := str(t["start_date"]), str(t["end_date"])
		body := sd
		if ed != sd {
			body += " to " + ed
		}
		title := "Time off not approved"
		if approve {
			title, body = "Time off approved", body+" is approved."
		} else {
			body += ": talk to " + c.U.Name + "."
		}
		c.peopleTellUser(i64(t["user_id"]), title, body)
		who, err := c.peopleName(t["user_id"])
		if err != nil {
			return err
		}
		act := "timeoff.deny"
		if approve {
			act = "timeoff.approve"
		}
		if err := c.Audit(act, fmt.Sprintf("%s %s..%s", who, sd, ed)); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})
	rt.staff("POST /swaps/{id}/decide", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"approve": valid.Bool()}))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.One(`SELECT w.*, s.start_local FROM shift_swaps w JOIN schedule s ON s.id = w.schedule_id WHERE w.id = ? AND w.status = 'claimed'`, id)
		if err != nil {
			return err
		}
		if w == nil {
			return conflict("Nobody has taken this shift yet")
		}
		approve := b["approve"].(bool)
		st := "denied"
		if approve {
			st = "approved"
		}
		if _, err := c.Run(`UPDATE shift_swaps SET status = ?, decided_by = ? WHERE id = ?`, st, c.U.ID, w["id"]); err != nil {
			return err
		}
		if approve {
			if _, err := c.Run(`UPDATE schedule SET user_id = ? WHERE id = ?`, w["claimed_by"], w["schedule_id"]); err != nil {
				return err
			}
		}
		when := peopleNice(str(w["start_local"]))
		from, err := c.peopleName(w["from_user"])
		if err != nil {
			return err
		}
		claimer, err := c.peopleName(w["claimed_by"])
		if err != nil {
			return err
		}
		if approve {
			c.peopleTellUser(i64(w["from_user"]), "Shift swap approved", fmt.Sprintf("%s is taking your %s shift.", claimer, when))
			c.peopleTellUser(i64(w["claimed_by"]), "Shift swap approved", fmt.Sprintf("You're now on for %s.", when))
		} else {
			c.peopleTellUser(i64(w["from_user"]), "Shift swap not approved", fmt.Sprintf("You're still on for %s.", when))
			c.peopleTellUser(i64(w["claimed_by"]), "Shift swap not approved", fmt.Sprintf("The %s shift stays with %s.", when, from))
		}
		act := "swap.deny"
		if approve {
			act = "swap.approve"
		}
		if err := c.Audit(act, fmt.Sprintf("%s %s → %s", when, from, claimer)); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})

	/* ===== server performance ===== */
	rt.staff("GET /performance", "manager", func(c *C) error {
		to := c.Q("to")
		if !teamDateRE.MatchString(to) {
			to = c.teamToday()
		}
		from := c.Q("from")
		if !teamDateRE.MatchString(from) {
			from = addDays(to, -13)
		}
		a0, _ := teamDayBounds(from, c.teamTZ())
		_, z2 := teamDayBounds(to, c.teamTZ())
		rows, err := c.All(`SELECT u.id, u.name, u.role,
        COUNT(o.id) orders, COALESCE(SUM(CASE WHEN o.status <> 'void' AND o.paid_at IS NOT NULL THEN o.subtotal_cents - o.discount_cents END),0) sales,
        COALESCE(SUM(CASE WHEN o.status <> 'void' THEN o.tip_cents END),0) tips, SUM(CASE WHEN o.status = 'void' THEN 1 ELSE 0 END) voids,
        COALESCE(SUM(CASE WHEN o.status <> 'void' THEN o.discount_cents END),0) discounts,
        AVG(CASE WHEN o.table_id IS NOT NULL AND o.paid_at IS NOT NULL AND o.status <> 'void' THEN (julianday(o.paid_at) - julianday(o.created_at)) * 1440 END) turn,
        SUM(CASE WHEN o.table_id IS NOT NULL THEN 1 ELSE 0 END) table_orders
      FROM users u JOIN orders o ON o.created_by = u.id AND o.created_at >= ? AND o.created_at < ? GROUP BY u.id ORDER BY sales DESC, u.id`, a0, z2)
		if err != nil {
			return err
		}
		byUID := func(q string) (map[int64]store.Row, error) {
			rs, err := c.All(q, a0, z2)
			if err != nil {
				return nil, err
			}
			m := map[int64]store.Row{}
			for _, r := range rs {
				m[i64(r["uid"])] = r
			}
			return m, nil
		}
		items, err := byUID(`SELECT o.created_by uid, SUM(oi.qty) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= ? AND o.created_at < ? AND o.status <> 'void' GROUP BY o.created_by`)
		if err != nil {
			return err
		}
		ratings, err := byUID(`SELECT o.created_by uid, AVG(f.rating) r, COUNT(*) n FROM feedback f JOIN orders o ON o.guest_id = f.guest_id WHERE f.rating IS NOT NULL AND f.responded_at >= ? AND f.responded_at < ? GROUP BY o.created_by`)
		if err != nil {
			return err
		}
		paid, err := byUID(`SELECT created_by uid, COUNT(*) n FROM orders WHERE created_at >= ? AND created_at < ? AND status <> 'void' AND paid_at IS NOT NULL GROUP BY created_by`)
		if err != nil {
			return err
		}
		shifts, err := c.All(`SELECT user_id, clock_in, clock_out, break_minutes FROM shifts WHERE clock_in >= ? AND clock_in < ?`, a0, z2)
		if err != nil {
			return err
		}
		hours := map[int64]float64{}
		nowS := time.Now().UTC().Format("2006-01-02T15:04:05")
		for _, s := range shifts {
			out := str(s["clock_out"])
			if out == "" {
				out = nowS
			}
			hours[i64(s["user_id"])] += math.Max(0, (teamMs(out)-teamMs(str(s["clock_in"])))/3600000-f64(s["break_minutes"])/60)
		}
		people := []M{}
		for _, r := range rows {
			id := i64(r["id"])
			n := float64(0)
			if p := paid[id]; p != nil {
				n = f64(p["n"])
			}
			hr := hours[id]
			sales := f64(r["sales"])
			tips := f64(r["tips"])
			p := M{"userId": id, "name": r["name"], "role": r["role"], "orders": r["orders"], "salesCents": r["sales"], "avgCheckCents": 0, "tipsCents": r["tips"], "tipPct": 0,
				"itemsPerCheck": 0, "voids": r["voids"], "discountCents": r["discounts"], "turnMinutes": nil, "hours": teamR(hr, 10), "salesPerHourCents": nil, "rating": nil, "ratings": 0}
			if n > 0 {
				p["avgCheckCents"] = roundJS(sales / n)
				it := 0.0
				if x := items[id]; x != nil {
					it = f64(x["n"])
				}
				p["itemsPerCheck"] = teamR(it/n, 10)
			}
			if sales != 0 {
				p["tipPct"] = float64(roundJS(tips/sales*1000)) / 10
			}
			if truthy(r["turn"]) {
				p["turnMinutes"] = roundJS(f64(r["turn"]))
			}
			if hr != 0 {
				p["salesPerHourCents"] = roundJS(sales / hr)
			}
			if rt := ratings[id]; rt != nil {
				p["rating"] = teamR(f64(rt["r"]), 10)
				p["ratings"] = rt["n"]
			}
			people = append(people, p)
		}
		return c.JSON(M{"from": from, "to": to, "people": people})
	})

	/* ===== two-way chat ===== */
	guestOf := func(c *C) (store.Row, error) {
		g, err := c.guestFromPath()
		if err != nil {
			return nil, err
		}
		if g == nil {
			return nil, notFound("Not found")
		}
		return g, nil
	}
	rt.pub("GET /api/g/{token}/messages", func(c *C) error {
		g, err := guestOf(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE messages SET read_at = datetime('now') WHERE guest_id = ? AND sender = 'staff' AND read_at IS NULL`, g["id"]); err != nil {
			return err
		}
		th, err := c.peopleThread(g["id"])
		if err != nil {
			return err
		}
		out := []M{}
		for _, m := range th {
			from := "You"
			if str(m["sender"]) == "staff" {
				from = "Team"
				if s := str(m["staff_name"]); s != "" {
					from = strings.Split(s, " ")[0]
				}
			}
			out = append(out, M{"id": m["id"], "sender": m["sender"], "body": m["body"], "at": m["at"], "read_at": m["read_at"], "from": from})
		}
		return c.JSON(M{"enabled": c.S()["chat_enabled"] == "1", "messages": out})
	}, a.publicLim())
	rt.pub("POST /api/g/{token}/messages", func(c *C) error {
		g, err := guestOf(c)
		if err != nil {
			return err
		}
		if c.S()["chat_enabled"] != "1" {
			return forbidden("Messaging is turned off")
		}
		switch str(g["status"]) {
		case "done", "removed", "no_show":
			if cl := str(g["closed_at"]); cl != "" && float64(nowMs())-teamMs(cl) > 3*3600000 {
				return forbidden("This conversation has closed")
			}
		}
		b, err := c.Body(valid.Object(map[string]valid.Schema{"body": valid.String().Trim().Min(1).Max(500)}))
		if err != nil {
			return err
		}
		k := c.Slug() + ":" + fmt.Sprint(g["id"])
		peopleChatRecent.Lock()
		var list []time.Time
		for _, t := range peopleChatRecent.m[k] {
			if time.Since(t) < 10*time.Minute {
				list = append(list, t)
			}
		}
		if len(list) >= 15 {
			peopleChatRecent.m[k] = list
			peopleChatRecent.Unlock()
			return fail(http.StatusTooManyRequests, "Please wait a moment before sending more")
		}
		peopleChatRecent.m[k] = append(list, time.Now())
		peopleChatRecent.Unlock()
		body := str(b["body"])
		if _, err := c.Run(`INSERT INTO messages (guest_id, sender, body) VALUES (?, 'guest', ?)`, g["id"], body); err != nil {
			return err
		}
		short := []rune(body)
		if len(short) > 120 {
			short = short[:120]
		}
		c.Emit("staff", "chat:new", M{"guestId": g["id"], "name": g["name"], "body": string(short)})
		c.Notify("chat")
		return c.OK()
	}, a.publicLim())
	rt.staff("GET /chats", "staff", func(c *C) error {
		rows, err := c.All(`SELECT g.id guest_id, g.name, g.status, g.kind, g.party_size, t.label table_label,
        (SELECT body FROM messages m WHERE m.guest_id = g.id ORDER BY m.id DESC LIMIT 1) last, (SELECT sender FROM messages m WHERE m.guest_id = g.id ORDER BY m.id DESC LIMIT 1) last_sender,
        (SELECT at FROM messages m WHERE m.guest_id = g.id ORDER BY m.id DESC LIMIT 1) last_at,
        (SELECT COUNT(*) FROM messages m WHERE m.guest_id = g.id AND m.sender = 'guest' AND m.read_at IS NULL) unread
      FROM guests g LEFT JOIN tables t ON t.id = g.table_id WHERE EXISTS (SELECT 1 FROM messages m WHERE m.guest_id = g.id AND m.at > datetime('now','-1 day')) ORDER BY last_at DESC LIMIT 50`)
		if err != nil {
			return err
		}
		var unread int64
		for _, r := range rows {
			unread += i64(r["unread"])
		}
		return c.JSON(M{"chats": rows, "unread": unread, "quick": c.peopleQuick()})
	})
	rt.staff("GET /guests/{id}/messages", "staff", func(c *C) error {
		gid, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT id, name, status, kind, token FROM guests WHERE id = ?`, gid)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE messages SET read_at = datetime('now') WHERE guest_id = ? AND sender = 'guest' AND read_at IS NULL`, gid); err != nil {
			return err
		}
		c.Notify("chat")
		th, err := c.peopleThread(gid)
		if err != nil {
			return err
		}
		return c.JSON(M{"guest": M{"id": g["id"], "name": g["name"], "status": g["status"], "kind": g["kind"]}, "messages": th, "quick": c.peopleQuick()})
	})
	rt.staff("POST /guests/{id}/messages", "staff", func(c *C) error {
		gid, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT * FROM guests WHERE id = ?`, gid)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Object(map[string]valid.Schema{"body": valid.String().Trim().Min(1).Max(500)}))
		if err != nil {
			return err
		}
		body := str(b["body"])
		if _, err := c.Run(`INSERT INTO messages (guest_id, sender, user_id, body) VALUES (?, 'staff', ?, ?)`, gid, c.U.ID, body); err != nil {
			return err
		}
		c.Emit(fmt.Sprintf("guest:%d", gid), "chat", M{"from": strings.Split(c.U.Name, " ")[0], "body": body})
		short := []rune(body)
		if len(short) > 140 {
			short = short[:140]
		}
		a.pushToGuest(c.Ctx, c.Tx, gid, M{"title": c.S()["business_name"] + ": new message", "body": string(short), "tag": "chat", "url": "/b/" + str(g["token"]) + "?chat=1"})
		if err := c.Audit("chat.send", "to "+str(g["name"])); err != nil {
			return err
		}
		c.Notify("chat")
		if err := c.pushGuest(gid); err != nil {
			return err
		}
		return c.OK()
	})
}
