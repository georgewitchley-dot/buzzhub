package server

// Quiet hours (part of pushchoices.js): each manager or owner can pick quiet hours (business time, default 23:00 to
// 07:00, may cross midnight). During them their alerts are not sent but kept (push_held, one per tag, the newest),
// except safety and security, which always come through. When quiet hours end (the "push quiet hours" job, every 15
// minutes, or when they change their quiet hours) they get one summary push, and the alerts stay in their "Held
// overnight" list until they clear it.

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

var quietHM = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

const quietHeldKeep = 50

type quietHours struct {
	On    bool   `json:"on"`
	Start string `json:"start"`
	End   string `json:"end"`
}

// quietAt: is HH:MM inside quiet hours from start to end (end not included; may cross midnight)?
func quietAt(start, end, hm string) bool {
	if start < end {
		return hm >= start && hm < end
	}
	return hm >= start || hm < end
}

func quietLocalHM(ctx context.Context, tx *store.Tx) string {
	tz := "America/New_York"
	if s, err := tx.Settings(ctx); err == nil && s["timezone"] != "" {
		tz = s["timezone"]
	}
	return localNow(tz).Stamp[11:16]
}

func quietOf(ctx context.Context, tx *store.Tx, uid int64) (quietHours, error) {
	rows, err := tx.All(ctx, `SELECT enabled, start_hm, end_hm FROM push_quiet WHERE user_id = ?`, uid)
	if err != nil {
		return quietHours{}, err
	}
	if len(rows) == 0 {
		return quietHours{false, "23:00", "07:00"}, nil
	}
	return quietHours{i64(rows[0]["enabled"]) == 1, str(rows[0]["start_hm"]), str(rows[0]["end_hm"])}, nil
}

func quietNow(ctx context.Context, tx *store.Tx, q quietHours) bool {
	return q.On && quietAt(q.Start, q.End, quietLocalHM(ctx, tx))
}

// quietHold is holdForQuiet: the managers and owners in their quiet hours who would get this alert keep it for later
// instead (one per tag, the newest). Returns the extra WHERE part for pushToUsers that leaves them out.
func quietHold(ctx context.Context, tx *store.Tx, roles []string, payload map[string]any, onlyUser int64) (string, []any) {
	tag := ""
	if t, ok := payload["tag"].(string); ok {
		tag = t
	}
	kind := pushKindOf(tag)
	if pushKindAlways(kind) {
		return "", nil
	}
	args := []any{}
	for _, r := range roles {
		args = append(args, r)
	}
	q := `SELECT u.id, q.start_hm, q.end_hm FROM push_quiet q JOIN users u ON u.id = q.user_id
    WHERE q.enabled = 1 AND u.active = 1 AND u.role IN ('manager','owner') AND u.role IN (` + strings.TrimSuffix(strings.Repeat("?,", len(roles)), ",") + `)`
	if onlyUser > 0 {
		q += ` AND u.id = ?`
		args = append(args, onlyUser)
	}
	q += ` AND NOT EXISTS (SELECT 1 FROM push_choices_off o WHERE o.user_id = u.id AND o.kind = ?) ORDER BY u.id`
	args = append(args, kind)
	rows, err := tx.All(ctx, q, args...)
	if err != nil || len(rows) == 0 {
		return "", nil
	}
	hm := quietLocalHM(ctx, tx)
	text := func(k string) string { s, _ := payload[k].(string); return s }
	at := backNowTs()
	held := []any{}
	for _, r := range rows {
		if !quietAt(str(r["start_hm"]), str(r["end_hm"]), hm) {
			continue
		}
		id := i64(r["id"])
		if tag != "" {
			if _, err := tx.Run(ctx, `DELETE FROM push_held WHERE user_id = ? AND tag = ?`, id, tag); err != nil {
				return "", nil
			}
		}
		if _, err := tx.Run(ctx, `INSERT INTO push_held (user_id, kind, title, body, tag, url, created_at) VALUES (?,?,?,?,?,?,?)`,
			id, kind, text("title"), text("body"), tag, text("url"), at); err != nil {
			return "", nil
		}
		if _, err := tx.Run(ctx, `DELETE FROM push_held WHERE user_id = ? AND id NOT IN (SELECT id FROM push_held WHERE user_id = ? ORDER BY id DESC LIMIT ?)`, id, id, quietHeldKeep); err != nil {
			return "", nil
		}
		held = append(held, id)
	}
	if len(held) == 0 {
		return "", nil
	}
	return ` AND u.id NOT IN (` + strings.TrimSuffix(strings.Repeat("?,", len(held)), ",") + `)`, held
}

func quietKindLabel(kind string) string {
	if k, ok := pushKindByKey[kind]; ok {
		return k.Label
	}
	return "Everything else"
}

// quietSummary is heldSummary: the one push sent when quiet hours end.
func quietSummary(items []store.Row) M {
	n := len(items)
	labels := []string{}
	seen := map[string]bool{}
	urls := map[string]bool{}
	for _, it := range items {
		l := quietKindLabel(str(it["kind"]))
		if !seen[l] {
			seen[l] = true
			labels = append(labels, l)
		}
		urls[str(it["url"])] = true
	}
	shown := strings.Join(labels[:min(3, len(labels))], ", ")
	if len(labels) > 3 {
		shown += fmt.Sprintf(" and %d more", len(labels)-3)
	}
	count := "1 alert"
	if n != 1 {
		count = fmt.Sprintf("%d alerts", n)
	}
	url := "/command/"
	if len(urls) == 1 && str(items[0]["url"]) != "" {
		url = str(items[0]["url"])
	}
	return M{"title": "While you were off: " + count, "body": shown + ". See them under Security, Notifications.", "tag": "quiet-summary", "url": url}
}

// quietRelease is releaseHeld: one person's held alerts as one summary push, unless they are still in quiet hours.
func (c *C) quietRelease(uid int64) (int, error) {
	u, err := c.One(`SELECT role, active FROM users WHERE id = ?`, uid)
	if err != nil {
		return 0, err
	}
	if u != nil && i64(u["active"]) == 1 && (str(u["role"]) == "manager" || str(u["role"]) == "owner") {
		q, err := quietOf(c.Ctx, c.Tx, uid)
		if err != nil {
			return 0, err
		}
		if quietNow(c.Ctx, c.Tx, q) {
			return 0, nil
		}
	}
	items, err := c.All(`SELECT kind, url FROM push_held WHERE user_id = ? AND sent_at IS NULL ORDER BY id DESC`, uid)
	if err != nil || len(items) == 0 {
		return 0, err
	}
	if _, err := c.Run(`UPDATE push_held SET sent_at = ? WHERE user_id = ? AND sent_at IS NULL`, backNowTs(), uid); err != nil {
		return 0, err
	}
	subs, err := c.All(`SELECT p.* FROM push_subs p JOIN users u ON u.id = p.user_id WHERE u.active = 1 AND u.id = ?`, uid)
	if err != nil {
		return 0, err
	}
	if len(subs) > 0 {
		c.a.sendPush(c.Ctx, c.Tx, subs, quietSummary(items))
	}
	return len(items), nil
}

// quietReleaseDue is releaseDue: summaries for everyone whose quiet hours ended; sent alerts leave the list after 3 days.
func (c *C) quietReleaseDue() error {
	rows, err := c.All(`SELECT DISTINCT user_id FROM push_held WHERE sent_at IS NULL ORDER BY user_id`)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if _, err := c.quietRelease(i64(r["user_id"])); err != nil {
			return err
		}
	}
	_, err = c.Run(`DELETE FROM push_held WHERE sent_at IS NOT NULL AND sent_at < datetime('now','-3 days')`)
	return err
}

// quietView adds quiet hours and the held list to the push choices answer.
func (c *C) quietView(v M, uid int64) error {
	q, err := quietOf(c.Ctx, c.Tx, uid)
	if err != nil {
		return err
	}
	rows, err := c.All(`SELECT kind, title, body, url, created_at, sent_at FROM push_held WHERE user_id = ? ORDER BY id DESC LIMIT ?`, uid, quietHeldKeep)
	if err != nil {
		return err
	}
	held := []M{}
	for _, r := range rows {
		held = append(held, M{"kind": str(r["kind"]), "label": quietKindLabel(str(r["kind"])), "title": str(r["title"]), "body": str(r["body"]),
			"url": str(r["url"]), "at": str(r["created_at"]), "sent": r["sent_at"] != nil})
	}
	v["quietHours"] = q
	v["quietNow"] = quietNow(c.Ctx, c.Tx, q)
	v["held"] = held
	return nil
}

// quietParse checks body.quietHours (when sent) and returns the new quiet hours and the current ones.
func (c *C) quietParse(body map[string]any) (*quietHours, quietHours, error) {
	raw, has := body["quietHours"]
	if !has {
		return nil, quietHours{}, nil
	}
	q, ok := raw.(map[string]any)
	on, okOn := q["on"].(bool)
	if !ok || !okOn {
		return nil, quietHours{}, bad("Say whether quiet hours are on or off")
	}
	for _, f := range []string{"start", "end"} {
		if v, present := q[f]; present {
			s, isStr := v.(string)
			if !isStr || !quietHM.MatchString(s) {
				return nil, quietHours{}, bad("Use a time like 23:00")
			}
		}
	}
	cur, err := quietOf(c.Ctx, c.Tx, c.U.ID)
	if err != nil {
		return nil, cur, err
	}
	next := quietHours{On: on, Start: cur.Start, End: cur.End}
	if s, ok := q["start"].(string); ok {
		next.Start = s
	}
	if s, ok := q["end"].(string); ok {
		next.End = s
	}
	if next.Start == next.End {
		return nil, cur, bad("Quiet hours need different start and end times")
	}
	return &next, cur, nil
}

// quietSave stores changed quiet hours (with an audit entry) and sends held alerts if quiet hours are now over.
func (c *C) quietSave(next *quietHours, cur quietHours) error {
	if *next != cur {
		if _, err := c.Run(`INSERT INTO push_quiet (user_id, enabled, start_hm, end_hm, at) VALUES (?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, start_hm = excluded.start_hm, end_hm = excluded.end_hm, at = excluded.at`,
			c.U.ID, map[bool]int{true: 1, false: 0}[next.On], next.Start, next.End, backNowTs()); err != nil {
			return err
		}
		detail := "Quiet hours off"
		if next.On {
			detail = "Quiet hours " + next.Start + " to " + next.End
		}
		if err := c.Audit("push.quiet", detail); err != nil {
			return err
		}
	}
	_, err := c.quietRelease(c.U.ID)
	return err
}

func (a *App) registerQuietHours(rt *router) {
	a.every("push quiet hours", 15*time.Minute, func(c *C) error { return c.quietReleaseDue() })

	// Clear my "Held overnight" list (nothing is sent).
	rt.staff("DELETE /me/push-held", "manager", func(c *C) error {
		r, err := c.Run(`DELETE FROM push_held WHERE user_id = ?`, c.U.ID)
		if err != nil {
			return err
		}
		if n := r.Changes; n > 0 {
			detail := "Cleared 1 held alert"
			if n != 1 {
				detail = fmt.Sprintf("Cleared %d held alerts", n)
			}
			if err := c.Audit("push.held.clear", detail); err != nil {
				return err
			}
		}
		v, err := c.pushChoicesView(c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}

func init() { modules = append(modules, (*App).registerQuietHours) }
