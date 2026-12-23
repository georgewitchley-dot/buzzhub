package server

import (
	"fmt"
	"strconv"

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

const watchNoteSQL = `SELECT n.*, a.name by_name FROM staff_watch_notes n LEFT JOIN users a ON a.id = n.created_by`

func (c *C) watchNoteView(n M) M {
	mine := n["created_by"] != nil && i64(n["created_by"]) == c.U.ID
	return M{"id": n["id"], "month": n["month"], "text": n["text"], "talkedOn": orNil(n["talked_on"]), "by": orNil(n["by_name"]), "at": n["created_at"],
		"mine": mine, "canDelete": mine || c.U.Role == "owner"}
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
			"talkedOn", safetyDayField("Pick a valid date").Nullable().Optional()))
		if err != nil {
			return err
		}
		tv, err := c.Val(`SELECT localtoday() d`)
		if err != nil {
			return err
		}
		t := str(tv)
		month, text, talked := str(b["month"]), str(b["text"]), str(b["talkedOn"])
		if month > t[:7] {
			return bad("That month has not started yet")
		}
		if talked != "" && talked > t {
			return bad("That date is in the future")
		}
		r, err := c.Run(`INSERT INTO staff_watch_notes (user_id, month, text, talked_on, created_by) VALUES (?, ?, ?, ?, ?)`, uid, month, text, orNil(talked), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("watch.note", fmt.Sprintf("about %s, %s", str(u["name"]), watchNoteMonthLabel(month))); err != nil {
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
}
