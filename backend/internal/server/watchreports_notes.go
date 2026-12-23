package server

import (
	"fmt"
	"strconv"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of the round 45 notes in watchreports.js: a manager's private note on one person's month ("talked with them on
// the 3rd about comps"). Managers and owners add, see and delete their own (owners delete any); nobody ever sees the
// notes about themselves. The audit says who and which month, never the note itself.

func init() { modules = append(modules, (*App).registerWatchNotes) }

func watchNoteMonthLabel(month string) string {
	m, _ := strconv.Atoi(month[5:7])
	return fmt.Sprintf("%s %s", watchMonthNames[m-1], month[:4])
}

const watchNoteSQL = `SELECT n.*, a.name by_name, cb.name closed_by_name FROM staff_watch_notes n LEFT JOIN users a ON a.id = n.created_by LEFT JOIN users cb ON cb.id = n.follow_up_closed_by`

// watchNoteFollowUpStatus: nil (no date), "waiting" (date still ahead), "due" (today or past, still open), "done", "dismissed".
func watchNoteFollowUpStatus(n M, today string) any {
	on := str(n["follow_up_on"])
	if on == "" {
		return nil
	}
	if cl := str(n["follow_up_closed"]); cl != "" {
		return cl
	}
	if on <= today {
		return "due"
	}
	return "waiting"
}

func (c *C) watchNoteView(n M) M {
	mine := n["created_by"] != nil && i64(n["created_by"]) == c.U.ID
	return M{"id": n["id"], "month": n["month"], "text": n["text"], "talkedOn": orNil(n["talked_on"]), "by": orNil(n["by_name"]), "at": n["created_at"],
		"mine": mine, "canDelete": mine || c.U.Role == "owner",
		"followUpOn": orNil(n["follow_up_on"]), "followUpStatus": watchNoteFollowUpStatus(n, opsToday(c)), "followUpSent": str(n["follow_up_sent_at"]) != "",
		"followUpClosedAt": orNil(n["follow_up_closed_at"]), "followUpClosedBy": orNil(n["closed_by_name"])}
}

// watchNoteCounts is how many notes each month of one person has, as the asker may see them (none about themselves).
func (c *C) watchNoteCounts(uid int64) (map[string]int64, error) {
	rows, err := c.All(`SELECT month, COUNT(*) n FROM staff_watch_notes WHERE user_id = ? AND user_id <> ? GROUP BY month`, uid, c.U.ID)
	if err != nil {
		return nil, err
	}
	out := map[string]int64{}
	for _, r := range rows {
		out[str(r["month"])] = i64(r["n"])
	}
	return out, nil
}

func (a *App) registerWatchNotes(rt *router) {
	rt.staff("GET /watch-reports/staff/{id}/notes", "manager", func(c *C) error {
		uid, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ?`, uid)
		if err != nil {
			return err
		}
		notes := []M{}
		if uid != c.U.ID {
			rows, err := c.All(watchNoteSQL+` WHERE n.user_id = ? ORDER BY n.month DESC, n.id DESC LIMIT 500`, uid)
			if err != nil {
				return err
			}
			for _, n := range rows {
				notes = append(notes, c.watchNoteView(n))
			}
		}
		name := "Unknown"
		if u != nil {
			name = str(u["name"])
		}
		return c.JSON(M{"userId": uid, "name": name, "canAdd": u != nil && uid != c.U.ID, "notes": notes})
	})

	rt.staff("POST /watch-reports/staff/{id}/notes", "manager", func(c *C) error {
		uid, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ?`, uid)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		if uid == c.U.ID {
			return bad("You can't add a note about yourself")
		}
		b, err := c.Body(valid.Ordered("month", valid.String().RegexMsg(`^\d{4}-(0[1-9]|1[0-2])$`, "Pick a month"),
			"text", valid.String().Trim().MinMsg(1, "Write a note").Max(1000),
			"talkedOn", safetyDayField("Pick a valid date").Nullable().Optional(),
			"followUpOn", safetyDayField("Pick a valid follow-up date").Nullable().Optional()))
		if err != nil {
			return err
		}
		tv, err := c.Val(`SELECT localtoday() d`)
		if err != nil {
			return err
		}
		t := str(tv)
		month, text, talked, follow := str(b["month"]), str(b["text"]), str(b["talkedOn"]), str(b["followUpOn"])
		if month > t[:7] {
			return bad("That month has not started yet")
		}
		if talked != "" && talked > t {
			return bad("That date is in the future")
		}
		if follow != "" && (follow <= t || follow > addDays(t, 365)) {
			return bad("Pick a follow-up date from tomorrow up to a year from now")
		}
		r, err := c.Run(`INSERT INTO staff_watch_notes (user_id, month, text, talked_on, created_by, follow_up_on) VALUES (?, ?, ?, ?, ?, ?)`, uid, month, text, orNil(talked), c.U.ID, orNil(follow))
		if err != nil {
			return err
		}
		detail := fmt.Sprintf("about %s, %s", str(u["name"]), watchNoteMonthLabel(month))
		if follow != "" {
			detail += ", follow up on " + follow
		}
		if err := c.Audit("watch.note", detail); err != nil {
			return err
		}
		c.Notify("watchreports")
		n, err := c.Get(watchNoteSQL+` WHERE n.id = ?`, r.LastID)
		if err != nil {
			return err
		}
		return c.JSON(c.watchNoteView(n))
	})

	rt.staff("DELETE /watch-reports/notes/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		n, err := c.One(`SELECT n.*, u.name about FROM staff_watch_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?`, id)
		if err != nil {
			return err
		}
		if n == nil || i64(n["user_id"]) == c.U.ID {
			return notFound("Not found")
		}
		if (n["created_by"] == nil || i64(n["created_by"]) != c.U.ID) && c.U.Role != "owner" {
			return forbidden("Only the person who wrote this note or an owner can delete it")
		}
		if _, err := c.Run(`DELETE FROM staff_watch_notes WHERE id = ?`, n["id"]); err != nil {
			return err
		}
		about := "Unknown"
		if n["about"] != nil {
			about = str(n["about"])
		}
		if err := c.Audit("watch.note_delete", fmt.Sprintf("about %s, %s", about, watchNoteMonthLabel(str(n["month"])))); err != nil {
			return err
		}
		c.Notify("watchreports")
		return c.OK()
	})
	// Mark a note's follow-up done, or dismiss it. The writer or an owner, like deleting.
	rt.staff("POST /watch-reports/notes/{id}/follow-up", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		n, err := c.One(`SELECT n.*, u.name about FROM staff_watch_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?`, id)
		if err != nil {
			return err
		}
		if n == nil || i64(n["user_id"]) == c.U.ID {
			return notFound("Not found")
		}
		if (n["created_by"] == nil || i64(n["created_by"]) != c.U.ID) && c.U.Role != "owner" {
			return forbidden("Only the person who wrote this note or an owner can change its follow-up")
		}
		b, err := c.Body(valid.Ordered("action", valid.String().Max(20).Default("")))
		if err != nil {
			return err
		}
		action := str(b["action"])
		if action != "done" && action != "dismiss" {
			return bad("Pick done or dismiss")
		}
		if str(n["follow_up_on"]) == "" {
			return conflict("This note has no follow-up date")
		}
		if str(n["follow_up_closed"]) != "" {
			return conflict("This follow-up is already closed")
		}
		closed := "dismissed"
		if action == "done" {
			closed = "done"
		}
		if _, err := c.Run(`UPDATE staff_watch_notes SET follow_up_closed = ?, follow_up_closed_at = ?, follow_up_closed_by = ? WHERE id = ?`, closed, store.Now(), c.U.ID, n["id"]); err != nil {
			return err
		}
		about := "Unknown"
		if n["about"] != nil {
			about = str(n["about"])
		}
		if err := c.Audit("watch.note_follow_up", fmt.Sprintf("%s: about %s, %s", closed, about, watchNoteMonthLabel(str(n["month"])))); err != nil {
			return err
		}
		c.Notify("watchreports")
		v, err := c.Get(watchNoteSQL+` WHERE n.id = ?`, n["id"])
		if err != nil {
			return err
		}
		return c.JSON(c.watchNoteView(v))
	})

	rt.staff("POST /watch-reports/follow-ups/check", "manager", func(c *C) error {
		sent, err := c.watchNoteFollowUpSweep()
		if err != nil {
			return err
		}
		if sent > 0 {
			c.Notify("watchreports")
		}
		open, err := c.N(`SELECT COUNT(*) n FROM staff_watch_notes WHERE follow_up_on IS NOT NULL AND follow_up_on <= ? AND follow_up_closed IS NULL AND user_id <> ?`, opsToday(c), c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(M{"sent": sent, "open": open})
	})
	a.every("staff note follow-ups", time.Hour, func(c *C) error {
		sent, err := c.watchNoteFollowUpSweep()
		if sent > 0 {
			c.Notify("watchreports")
		}
		return err
	})

	// A person's manager notes from the last 12 months, newest first, for the pay review screen (read-only there).
	// Nothing when someone looks at their own pay.
	rt.staff("GET /watch-reports/staff/{id}/recent-notes", "manager", func(c *C) error {
		uid, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ?`, uid)
		if err != nil {
			return err
		}
		t := opsToday(c)
		y, _ := strconv.Atoi(t[:4])
		m, _ := strconv.Atoi(t[5:7])
		idx := y*12 + (m - 1) - 11
		since := fmt.Sprintf("%d-%02d", idx/12, idx%12+1)
		notes := []M{}
		if u != nil && uid != c.U.ID {
			rows, err := c.All(watchNoteSQL+` WHERE n.user_id = ? AND n.month >= ? ORDER BY n.month DESC, n.id DESC LIMIT 100`, uid, since)
			if err != nil {
				return err
			}
			for _, n := range rows {
				notes = append(notes, M{"id": n["id"], "month": n["month"], "text": n["text"], "talkedOn": orNil(n["talked_on"]), "by": orNil(n["by_name"]), "at": n["created_at"],
					"followUpOn": orNil(n["follow_up_on"]), "followUpStatus": watchNoteFollowUpStatus(n, t)})
			}
		}
		name := "Unknown"
		if u != nil {
			name = str(u["name"])
		}
		return c.JSON(M{"userId": uid, "name": name, "since": since, "self": uid == c.U.ID, "notes": notes})
	})
}

// watchNoteFollowUpSweep is followUpSweep(): on the follow-up day, remind the note's writer (or the owners, if the
// writer no longer manages here). The push names the person and the note's month, never the note itself, and never
// goes to the person the note is about.
func (c *C) watchNoteFollowUpSweep() (int, error) {
	t := opsToday(c)
	biz := c.S()["business_name"]
	due, err := c.All(`SELECT n.id, n.user_id, n.month, n.created_by, u.name about, w.name writer, w.active writer_active, w.role writer_role FROM staff_watch_notes n
      LEFT JOIN users u ON u.id = n.user_id LEFT JOIN users w ON w.id = n.created_by
      WHERE n.follow_up_on IS NOT NULL AND n.follow_up_on <= ? AND n.follow_up_sent_at IS NULL AND n.follow_up_closed IS NULL ORDER BY n.follow_up_on, n.id`, t)
	if err != nil {
		return 0, err
	}
	sent := 0
	for _, n := range due {
		if _, err := c.Run(`UPDATE staff_watch_notes SET follow_up_sent_at = ? WHERE id = ?`, store.Now(), n["id"]); err != nil {
			return sent, err
		}
		sent++
		who := "someone"
		if s, ok := binderShortName(n["about"]).(string); ok {
			who = s
		}
		month := str(n["month"])
		from := watchNoteMonthLabel(month)
		if month[:4] == t[:4] {
			mi, _ := strconv.Atoi(month[5:7])
			from = watchMonthNames[mi-1]
		}
		role := str(n["writer_role"])
		writerOk := n["writer_active"] != nil && i64(n["writer_active"]) == 1 && (role == "manager" || role == "owner") && n["created_by"] != nil && i64(n["created_by"]) != i64(n["user_id"])
		payload := func(by string) M {
			return M{"title": biz + ": follow-up today", "body": fmt.Sprintf("Check in on %s: %s planned to follow up today (note from %s).", who, by, from),
				"tag": fmt.Sprintf("watch-note-%d", i64(n["id"])), "url": "/watch-reports"}
		}
		if writerOk {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, payload("you"), i64(n["created_by"]))
			continue
		}
		by := "a manager"
		if s, ok := binderShortName(n["writer"]).(string); ok {
			by = s
		}
		owners, err := c.All(`SELECT id FROM users WHERE role = 'owner' AND active = 1 AND id <> ? ORDER BY id`, n["user_id"])
		if err != nil {
			return sent, err
		}
		for _, o := range owners {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, payload(by), i64(o["id"]))
		}
	}
	return sent, nil
}
