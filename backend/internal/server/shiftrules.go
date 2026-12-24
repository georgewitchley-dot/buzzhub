package server

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of shiftrules.js (round 40): fair workweek scheduling (post the week, then every later change is logged with the
// predictability pay it owes), pay rate history and raise reviews, the hours each person wants per week, and the
// responsible alcohol service log.
// (The tables are created by migrations/0020_round40.sql.)

func init() { modules = append(modules, (*App).registerShiftRules) }

var shiftrulesKinds = []string{"cutoff", "refused", "fake_id", "ride", "other"}

// shiftrulesShift is one schedule row as the posted snapshot stores it ({ id, userId, start, end }).
type shiftrulesShift struct {
	ID     int64  `json:"id"`
	UserID int64  `json:"userId"`
	Start  string `json:"start"`
	End    string `json:"end"`
}

// shiftrulesDow is new Date(`${d}T12:00:00Z`).getUTCDay().
func shiftrulesDow(d string) int {
	t, _ := time.Parse("2006-01-02", d)
	return int(t.Weekday())
}

// shiftrulesWeekStart is weekStartOf(d): the first day of the payroll week holding d.
func (c *C) shiftrulesWeekStart(d string) string {
	start := 1
	if f, ok := huddleJSNumber(c.S()["payroll_week_start"]); ok && f == math.Trunc(f) && f >= 0 && f <= 6 {
		start = int(f)
	}
	return addDays(d, -((shiftrulesDow(d) - start + 7) % 7))
}

// shiftrulesHours is hoursOf(start, end) for two 'YYYY-MM-DD HH:MM' stamps.
func shiftrulesHours(start, end string) float64 {
	return math.Max(0, float64(opsMs(end+":00")-opsMs(start+":00"))/3600000)
}

func (c *C) shiftrulesWeekRows(ws string) ([]shiftrulesShift, error) {
	rows, err := c.All(`SELECT id, user_id, start_local, end_local FROM schedule WHERE start_local COLLATE "C" >= ? AND start_local COLLATE "C" < ? ORDER BY id`,
		ws+" 00:00", addDays(ws, 7)+" 00:00")
	if err != nil {
		return nil, err
	}
	out := []shiftrulesShift{}
	for _, r := range rows {
		out = append(out, shiftrulesShift{ID: i64(r["id"]), UserID: i64(r["user_id"]), Start: str(r["start_local"]), End: str(r["end_local"])})
	}
	return out, nil
}

func shiftrulesText(s shiftrulesShift) string {
	sub := func(x string, a, b int) string {
		if len(x) < b {
			if len(x) < a {
				return ""
			}
			return x[a:]
		}
		return x[a:b]
	}
	return sub(s.Start, 5, 10) + " " + sub(s.Start, 11, 16) + "-" + sub(s.End, 11, 16)
}

// shiftrulesNameStr is `${nameOf(id)}` (null prints as "null").
func (c *C) shiftrulesNameStr(id any) (string, error) {
	n, err := c.crewpathName(id)
	if err != nil {
		return "", err
	}
	if n == nil {
		return "null", nil
	}
	return str(n), nil
}

// shiftrulesDetect is detectScheduleChanges(): compares each posted week (not yet over) with the schedule as it is now
// and logs what changed since the last look.
func (c *C) shiftrulesDetect() (int, error) {
	notice := c.checkaddsSetting("fair_notice_days")
	premium := c.checkaddsSetting("fair_premium_cents")
	today := opsToday(c)
	n := 0
	posts, err := c.All(`SELECT * FROM schedule_posts WHERE week_start >= ? ORDER BY id`, addDays(today, -7))
	if err != nil {
		return 0, err
	}
	type change struct {
		r     shiftrulesShift
		kind  string
		b, a  string
		delta float64
	}
	for _, p := range posts {
		before := []shiftrulesShift{}
		_ = json.Unmarshal([]byte(str(p["baseline"])), &before)
		now, err := c.shiftrulesWeekRows(str(p["week_start"]))
		if err != nil {
			return 0, err
		}
		was := map[int64]bool{}
		for _, r := range before {
			was[r.ID] = true
		}
		is := map[int64]shiftrulesShift{}
		for _, r := range now {
			is[r.ID] = r
		}
		changes := []change{}
		for _, r := range before {
			cur, ok := is[r.ID]
			switch {
			case !ok:
				changes = append(changes, change{r, "removed", shiftrulesText(r), "", -shiftrulesHours(r.Start, r.End)})
			case cur.UserID != r.UserID:
				changes = append(changes, change{r, "removed", shiftrulesText(r), "", -shiftrulesHours(r.Start, r.End)})
				changes = append(changes, change{cur, "added", "", shiftrulesText(cur), shiftrulesHours(cur.Start, cur.End)})
			case cur.Start != r.Start || cur.End != r.End:
				changes = append(changes, change{cur, "changed", shiftrulesText(r), shiftrulesText(cur), shiftrulesHours(cur.Start, cur.End) - shiftrulesHours(r.Start, r.End)})
			}
		}
		for _, cur := range now {
			if !was[cur.ID] {
				changes = append(changes, change{cur, "added", "", shiftrulesText(cur), shiftrulesHours(cur.Start, cur.End)})
			}
		}
		if len(changes) == 0 {
			continue
		}
		at := store.Now()
		for _, x := range changes {
			day := x.r.Start
			if len(day) > 10 {
				day = day[:10]
			}
			late := notice > 0 && backroomDayDiff(today, day) < notice
			lv, prem := int64(0), int64(0)
			if late {
				lv, prem = 1, premium
			}
			if _, err := c.Run(`INSERT INTO schedule_changes (post_id, schedule_id, user_id, kind, shift_day, before_text, after_text, hours_delta, late, premium_cents, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
				p["id"], x.r.ID, x.r.UserID, x.kind, day, x.b, x.a, round2(x.delta), lv, prem, at); err != nil {
				return 0, err
			}
			n++
		}
		if _, err := c.Run(`UPDATE schedule_posts SET baseline = ? WHERE id = ?`, crewpathJSON(now), p["id"]); err != nil {
			return 0, err
		}
	}
	return n, nil
}

func (c *C) shiftrulesPostView(p store.Row, notice int64) (M, error) {
	if p == nil {
		return nil, nil
	}
	var deadline any
	late := false
	if notice != 0 {
		dl := addDays(str(p["week_start"]), -int(notice))
		deadline = dl
		late = str(p["posted_on"]) > dl
	}
	by, err := c.crewpathName(p["posted_by"])
	if err != nil {
		return nil, err
	}
	snap := []any{}
	_ = json.Unmarshal([]byte(str(p["snapshot"])), &snap)
	return M{"id": p["id"], "weekStart": p["week_start"], "postedOn": p["posted_on"], "postedBy": by, "at": p["at"], "deadline": deadline, "late": late,
		"shifts": len(snap)}, nil
}

func (c *C) shiftrulesChangeView(r store.Row) (M, error) {
	name, err := c.crewpathName(r["user_id"])
	if err != nil {
		return nil, err
	}
	if name == nil {
		name = "?"
	}
	waived := truthy(r["waived_by"])
	prem := i64(r["premium_cents"])
	if waived {
		prem = 0
	}
	note := ""
	if truthy(r["waived_note"]) {
		note = str(r["waived_note"])
	}
	return M{"id": r["id"], "userId": r["user_id"], "name": name, "kind": r["kind"], "day": r["shift_day"], "before": r["before_text"], "after": r["after_text"],
		"hoursDelta": f64(r["hours_delta"]), "late": truthy(r["late"]), "premiumCents": prem, "waived": waived, "waivedNote": note, "at": r["at"]}, nil
}

func (c *C) shiftrulesChangeViews(q string, args ...any) ([]M, error) {
	rows, err := c.All(q, args...)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		v, err := c.shiftrulesChangeView(r)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

// shiftrulesSay parses { note: z.string({ error: msg }).trim().min(1, msg).max(max) }: every problem with the note reads
// "note: <msg>".
func (c *C) shiftrulesSay(msg string, max int) (string, error) {
	raw := c.Raw()
	if _, ok := raw.(map[string]any); !ok && raw != nil {
		_, err := c.Body(valid.Ordered("note", valid.String()))
		if err != nil {
			return "", err
		}
	}
	b, err := valid.Obj(valid.Ordered("note", valid.String().Trim().Min(1).Max(max)), raw)
	if err != nil {
		return "", bad("note: " + msg)
	}
	return str(b["note"]), nil
}

/* ---------- pay rate history: the wage and hire hooks ---------- */

func (c *C) shiftrulesLogRate(uid int64, kind string, oldC any, newC int64, reason string, byID any) error {
	_, err := c.Run(`INSERT INTO pay_rates (user_id, kind, old_cents, new_cents, reason, by_id, at) VALUES (?,?,?,?,?,?,?)`, uid, kind, oldC, newC, reason, byID, store.Now())
	return err
}

// shiftrulesWageHook is the wageHooks entry: (userId, oldCents, newCents, user, reason).
func (c *C) shiftrulesWageHook(uid, oldC, newC int64, reason string) error {
	if oldC == newC {
		return nil
	}
	var by any
	if c.U != nil && c.U.ID != 0 {
		by = c.U.ID
	}
	return c.shiftrulesLogRate(uid, "change", oldC, newC, reason, by)
}

// shiftrulesHireHook is the hireHooks entry: the starting rate of a new hire.
func (c *C) shiftrulesHireHook(uid int64) error {
	u, err := c.One(`SELECT hourly_cents FROM users WHERE id = ?`, uid)
	if err != nil {
		return err
	}
	var cents int64
	if u != nil {
		cents = i64(u["hourly_cents"])
	}
	return c.shiftrulesLogRate(uid, "hired", nil, cents, "Hired", nil)
}

func (c *C) shiftrulesRateView(r store.Row) (M, error) {
	by, err := c.crewpathName(r["by_id"])
	if err != nil {
		return nil, err
	}
	return M{"id": r["id"], "kind": r["kind"], "oldCents": r["old_cents"], "newCents": r["new_cents"], "reason": r["reason"], "by": by, "at": r["at"]}, nil
}

/* ---------- hours wanted ---------- */

func shiftrulesWantSchema() *valid.ObjectS {
	return valid.Ordered("minHours", valid.Int().Min(0).Max(80), "maxHours", valid.Int().MinMsg(1, "Want at least 1 hour").Max(80),
		"note", valid.String().Trim().Max(120).Default("")).
		RefineAt("maxHours", func(b valid.M) bool { return i64(b["maxHours"]) >= i64(b["minHours"]) }, "The most has to be at least the least")
}

func (c *C) shiftrulesSaveWant(uid int64, b valid.M) error {
	_, err := c.Run(`INSERT INTO hours_wanted (user_id, min_hours, max_hours, note, at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET min_hours = excluded.min_hours, max_hours = excluded.max_hours, note = excluded.note, at = excluded.at`,
		uid, b["minHours"], b["maxHours"], b["note"], store.Now())
	return err
}

func (c *C) shiftrulesWantOf(uid int64) (M, error) {
	w, err := c.One(`SELECT * FROM hours_wanted WHERE user_id = ?`, uid)
	if err != nil || w == nil {
		return nil, err
	}
	return M{"minHours": w["min_hours"], "maxHours": w["max_hours"], "note": w["note"], "at": w["at"]}, nil
}

/* ---------- alcohol service log ---------- */

func (c *C) shiftrulesIncView(i store.Row) (M, error) {
	by, err := c.crewpathName(i["user_id"])
	if err != nil {
		return nil, err
	}
	signedBy, err := c.crewpathName(i["signed_by"])
	if err != nil {
		return nil, err
	}
	return M{"id": i["id"], "kind": i["kind"], "place": i["place"], "guest": i["guest"], "note": i["note"], "userId": i["user_id"], "by": by, "at": i["at"],
		"signedBy": signedBy, "signedAt": i["signed_at"]}, nil
}

func (c *C) shiftrulesIncident() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	i, err := c.One(`SELECT * FROM service_incidents WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if i == nil {
		return nil, notFound("Not found")
	}
	return i, nil
}

// shiftrulesQNumber is Number(req.query[name]) (absent or repeated: NaN, reported as ok=false).
func shiftrulesQNumber(c *C, name string) (float64, bool) {
	v := c.R.URL.Query()[name]
	if len(v) != 1 {
		return 0, false
	}
	return huddleJSNumber(v[0])
}

/* ---------- registration ---------- */

func (a *App) registerShiftRules(rt *router) {
	/* ================= fair workweek ================= */
	rt.staff("GET /fair-schedule", "manager", func(c *C) error {
		if _, err := c.shiftrulesDetect(); err != nil {
			return err
		}
		notice := c.checkaddsSetting("fair_notice_days")
		d, ok := sectionQDay(c, "weekStart")
		if !ok {
			d = opsToday(c)
		}
		ws := c.shiftrulesWeekStart(d)
		p, err := c.One(`SELECT * FROM schedule_posts WHERE week_start = ?`, ws)
		if err != nil {
			return err
		}
		changes := []M{}
		if p != nil {
			if changes, err = c.shiftrulesChangeViews(`SELECT * FROM schedule_changes WHERE post_id = ? ORDER BY id DESC`, p["id"]); err != nil {
				return err
			}
		}
		people := []M{}
		by := map[int64]M{}
		var late, owed int64
		for _, ch := range changes {
			uid := i64(ch["userId"])
			g := by[uid]
			if g == nil {
				g = M{"userId": ch["userId"], "name": ch["name"], "changes": int64(0), "owedCents": int64(0), "hoursDelta": 0.0}
				by[uid] = g
				people = append(people, g)
			}
			g["changes"] = g["changes"].(int64) + 1
			g["owedCents"] = g["owedCents"].(int64) + ch["premiumCents"].(int64)
			g["hoursDelta"] = round2(g["hoursDelta"].(float64) + ch["hoursDelta"].(float64))
			if ch["late"] == true {
				late++
			}
			owed += ch["premiumCents"].(int64)
		}
		sort.SliceStable(people, func(i, j int) bool {
			a, b := people[i]["owedCents"].(int64), people[j]["owedCents"].(int64)
			if a != b {
				return a > b
			}
			return sectionCmp(str(people[i]["name"]), str(people[j]["name"])) < 0
		})
		recentRows, err := c.All(`SELECT * FROM schedule_posts ORDER BY week_start DESC LIMIT 8`)
		if err != nil {
			return err
		}
		recent := []M{}
		for _, x := range recentRows {
			v, err := c.shiftrulesPostView(x, notice)
			if err != nil {
				return err
			}
			n, err := c.N(`SELECT COUNT(*) c FROM schedule_changes WHERE post_id = ?`, x["id"])
			if err != nil {
				return err
			}
			o, err := c.N(`SELECT COALESCE(SUM(premium_cents),0)::bigint c FROM schedule_changes WHERE post_id = ? AND waived_by IS NULL`, x["id"])
			if err != nil {
				return err
			}
			v["changes"] = n
			v["owedCents"] = o
			recent = append(recent, v)
		}
		var deadline any
		if notice != 0 {
			deadline = addDays(ws, -int(notice))
		}
		now, err := c.shiftrulesWeekRows(ws)
		if err != nil {
			return err
		}
		pv, err := c.shiftrulesPostView(p, notice)
		if err != nil {
			return err
		}
		var post any
		if pv != nil {
			post = pv
		}
		return c.JSON(M{"noticeDays": notice, "premiumCents": c.checkaddsSetting("fair_premium_cents"), "weekStart": ws, "deadline": deadline, "shiftsNow": len(now),
			"post": post, "changes": changes, "people": people, "totals": M{"changes": len(changes), "late": late, "owedCents": owed}, "recent": recent})
	})
	rt.staff("POST /schedule-posts", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("weekStart", safetyDayField("Pick the week"), "confirm", valid.Opt(valid.Bool())))
		if err != nil {
			return err
		}
		ws := c.shiftrulesWeekStart(str(b["weekStart"]))
		today := opsToday(c)
		if ws < c.shiftrulesWeekStart(today) {
			return conflict("That week has already started")
		}
		dup, err := c.One(`SELECT 1 x FROM schedule_posts WHERE week_start = ?`, ws)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("That week is already posted. Changes from now on are logged.")
		}
		rows, err := c.shiftrulesWeekRows(ws)
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return bad("There are no shifts in that week yet")
		}
		// round 47: a week the schedule check flags needs a yes first
		// round 48: when labor is over target, the suggested cuts come along so they can be applied from the warning
		warnings, cuts, err := c.schedcheckWarningsFull(ws)
		if err != nil {
			return err
		}
		if len(warnings) > 0 && b["confirm"] != true {
			return failX(409, "This week has some warnings. Look them over, then post it anyway if it is right.", M{"needsConfirm": true, "warnings": warnings, "cuts": cuts})
		}
		snap := crewpathJSON(rows)
		r, err := c.Run(`INSERT INTO schedule_posts (week_start, posted_on, snapshot, baseline, posted_by, at) VALUES (?,?,?,?,?,?)`, ws, today, snap, snap, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		detail := fmt.Sprintf("week of %s (%d shifts)", ws, len(rows))
		if len(warnings) > 0 {
			detail += ", posted with warnings: " + strings.Join(warnings, "; ")
		}
		if err := c.Audit("schedule.post", detail); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "The schedule is up", "body": fmt.Sprintf("Your shifts for the week of %s are posted.", ws),
			"tag": "schedule", "url": "/my-shifts"}, 0)
		c.Notify("shifts")
		return c.JSON(M{"id": r.LastID, "weekStart": ws, "shifts": len(rows), "warnings": warnings})
	})
	rt.staff("POST /schedule-changes/{id}/waive", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.One(`SELECT * FROM schedule_changes WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if ch == nil {
			return notFound("Not found")
		}
		if truthy(ch["waived_by"]) {
			return conflict("Already waived")
		}
		note, err := c.shiftrulesSay("Say why", 120)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE schedule_changes SET waived_note = ?, waived_by = ? WHERE id = ?`, note, c.U.ID, ch["id"]); err != nil {
			return err
		}
		nm, err := c.shiftrulesNameStr(ch["user_id"])
		if err != nil {
			return err
		}
		if err := c.Audit("schedule.premium_waive", fmt.Sprintf("%s %s: %s", nm, str(ch["shift_day"]), note)); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})
	rt.staff("GET /me/schedule-changes", "staff", func(c *C) error {
		if _, err := c.shiftrulesDetect(); err != nil {
			return err
		}
		list, err := c.shiftrulesChangeViews(`SELECT * FROM schedule_changes WHERE user_id = ? AND at >= ? ORDER BY id DESC LIMIT 30`, c.U.ID, addDays(opsToday(c), -60)+" 00:00:00")
		if err != nil {
			return err
		}
		return c.JSON(list)
	})
	a.G["detectScheduleChanges"] = func(c *C, args ...any) (any, error) { return c.shiftrulesDetect() }
	a.every("schedule change sweep", 10*time.Minute, func(c *C) error { _, err := c.shiftrulesDetect(); return err })

	/* ================= pay rate history and raise reviews ================= */
	rt.staff("GET /pay-rates", "owner", func(c *C) error {
		months := c.checkaddsSetting("pay_review_months")
		today := opsToday(c)
		users, err := c.All(`SELECT id, name, role, hourly_cents, created_at FROM users WHERE active = 1 AND role <> 'owner' ORDER BY name COLLATE "C", id`)
		if err != nil {
			return err
		}
		people := []M{}
		due := 0
		for _, u := range users {
			last, err := c.One(`SELECT * FROM pay_rates WHERE user_id = ? ORDER BY id DESC LIMIT 1`, u["id"])
			if err != nil {
				return err
			}
			lastRaise, err := c.One(`SELECT * FROM pay_rates WHERE user_id = ? AND kind = 'change' AND COALESCE(old_cents, 0) > 0 AND new_cents > old_cents ORDER BY id DESC LIMIT 1`, u["id"])
			if err != nil {
				return err
			}
			since := str(u["created_at"])
			if last != nil && truthy(last["at"]) {
				since = str(last["at"])
			}
			if len(since) > 10 {
				since = since[:10]
			}
			var dueOn any
			reviewDue := false
			if months != 0 {
				d := addDays(since, int(roundJS(float64(months)*30.4)))
				dueOn = d
				reviewDue = d <= today
			}
			if reviewDue {
				due++
			}
			var raiseAt, raiseCents any
			if lastRaise != nil {
				raiseAt = orNil(lastRaise["at"])
				raiseCents = i64(lastRaise["new_cents"]) - i64(lastRaise["old_cents"])
			}
			n, err := c.N(`SELECT COUNT(*) c FROM pay_rates WHERE user_id = ? AND kind = 'change'`, u["id"])
			if err != nil {
				return err
			}
			people = append(people, M{"userId": u["id"], "name": u["name"], "role": u["role"], "hourlyCents": u["hourly_cents"], "lastRaiseAt": raiseAt,
				"lastRaiseCents": raiseCents, "lastReviewOn": since, "reviewDueOn": dueOn, "reviewDue": reviewDue, "changes": n})
		}
		rows, err := c.All(`SELECT r.*, u.name FROM pay_rates r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 100`)
		if err != nil {
			return err
		}
		history := []M{}
		for _, r := range rows {
			v, err := c.shiftrulesRateView(r)
			if err != nil {
				return err
			}
			v["userId"] = r["user_id"]
			v["name"] = r["name"]
			if !truthy(r["name"]) {
				v["name"] = "?"
			}
			history = append(history, v)
		}
		return c.JSON(M{"reviewMonths": months, "people": people, "history": history, "due": due})
	})
	rt.staff("GET /pay-rates/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name, hourly_cents FROM users WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		rows, err := c.All(`SELECT * FROM pay_rates WHERE user_id = ? ORDER BY id DESC`, u["id"])
		if err != nil {
			return err
		}
		history := []M{}
		for _, r := range rows {
			v, err := c.shiftrulesRateView(r)
			if err != nil {
				return err
			}
			history = append(history, v)
		}
		return c.JSON(M{"userId": u["id"], "name": u["name"], "hourlyCents": u["hourly_cents"], "history": history})
	})
	rt.staff("POST /pay-rates/{id}/review", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name, hourly_cents, active FROM users WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if u == nil || !truthy(u["active"]) {
			return notFound("Not found")
		}
		note, err := c.shiftrulesSay("Say how the review went", 200)
		if err != nil {
			return err
		}
		if err := c.shiftrulesLogRate(i64(u["id"]), "review", u["hourly_cents"], i64(u["hourly_cents"]), note, c.U.ID); err != nil {
			return err
		}
		if err := c.Audit("pay.review", fmt.Sprintf("%s: %s", str(u["name"]), note)); err != nil {
			return err
		}
		c.Notify("payroll")
		return c.OK()
	})

	/* ================= hours wanted per week ================= */
	rt.staff("GET /me/hours-wanted", "staff", func(c *C) error {
		w, err := c.shiftrulesWantOf(c.U.ID)
		if err != nil {
			return err
		}
		if w == nil {
			return c.JSON(nil)
		}
		return c.JSON(w)
	})
	rt.staff("PUT /me/hours-wanted", "staff", func(c *C) error {
		b, err := c.Body(shiftrulesWantSchema())
		if err != nil {
			return err
		}
		if err := c.shiftrulesSaveWant(c.U.ID, b); err != nil {
			return err
		}
		c.Notify("shifts")
		w, err := c.shiftrulesWantOf(c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(w)
	})
	rt.staff("PUT /hours-wanted/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id FROM users WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		b, err := c.Body(shiftrulesWantSchema())
		if err != nil {
			return err
		}
		if err := c.shiftrulesSaveWant(i64(u["id"]), b); err != nil {
			return err
		}
		c.Notify("shifts")
		w, err := c.shiftrulesWantOf(i64(u["id"]))
		if err != nil {
			return err
		}
		return c.JSON(w)
	})
	rt.staff("GET /hours-wanted", "manager", func(c *C) error {
		d, ok := sectionQDay(c, "weekStart")
		if !ok {
			d = opsToday(c)
		}
		ws := c.shiftrulesWeekStart(d)
		rows, err := c.shiftrulesWeekRows(ws)
		if err != nil {
			return err
		}
		users, err := c.All(`SELECT id, name, role FROM users WHERE active = 1 AND role <> 'owner' ORDER BY name COLLATE "C", id`)
		if err != nil {
			return err
		}
		people := []M{}
		var over, under, unset int64
		for _, u := range users {
			uid := i64(u["id"])
			w, err := c.shiftrulesWantOf(uid)
			if err != nil {
				return err
			}
			hrs, shifts := 0.0, 0
			for _, r := range rows {
				if r.UserID == uid {
					hrs += shiftrulesHours(r.Start, r.End)
					shifts++
				}
			}
			hrs = round2(hrs)
			status := "ok"
			var minH, maxH any
			note := any("")
			switch {
			case w == nil:
				status = "unset"
			case hrs > f64(w["maxHours"]):
				status = "over"
			case hrs < f64(w["minHours"]):
				status = "under"
			}
			if w != nil {
				minH, maxH = w["minHours"], w["maxHours"]
				if truthy(w["note"]) {
					note = w["note"]
				}
			}
			switch status {
			case "over":
				over++
			case "under":
				under++
			case "unset":
				unset++
			}
			people = append(people, M{"userId": u["id"], "name": u["name"], "role": u["role"], "minHours": minH, "maxHours": maxH, "note": note, "scheduledHours": hrs,
				"shifts": shifts, "status": status})
		}
		return c.JSON(M{"weekStart": ws, "people": people, "totals": M{"over": over, "under": under, "unset": unset}})
	})

	/* ================= responsible alcohol service log ================= */
	rt.staff("POST /service-log", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("kind", valid.Enum(shiftrulesKinds...), "place", valid.String().Trim().Max(40).Default(""),
			"guest", valid.String().Trim().Max(120).Default(""), "note", valid.String().Trim().Max(500).Default("")))
		if err != nil {
			return err
		}
		kind, place, guest, note := str(b["kind"]), str(b["place"]), str(b["guest"]), str(b["note"])
		if kind == "other" && note == "" {
			return bad("Say what happened")
		}
		if guest == "" && place == "" {
			return bad("Say where or who, so the manager can follow up")
		}
		r, err := c.Run(`INSERT INTO service_incidents (kind, place, guest, note, user_id, at) VALUES (?,?,?,?,?,?)`, kind, place, guest, note, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		at := ""
		if place != "" {
			at = " at " + place
		}
		if err := c.Audit("bar.service_log", kind+at); err != nil {
			return err
		}
		what := "an incident"
		switch kind {
		case "fake_id":
			what = "a fake ID"
		case "cutoff":
			what = "a guest cut off"
		case "refused":
			what = "a refused sale"
		case "ride":
			what = "a ride called"
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.safetyBiz() + ": alcohol service", "body": fmt.Sprintf("%s logged %s%s.", c.U.Name, what, at),
			"tag": "service-log", "url": "/service-log"}, 0)
		c.Notify("bar")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("GET /service-log", "staff", func(c *C) error {
		today := opsToday(c)
		n := int64(30)
		if d, ok := shiftrulesQNumber(c, "days"); ok && d == math.Trunc(d) && d >= 7 && d <= 365 {
			n = int64(d)
		}
		since, _ := opsDayBounds(addDays(today, -int(n-1)), opsTZ(c))
		rows, err := c.All(`SELECT * FROM service_incidents WHERE at >= ? ORDER BY at DESC, id DESC`, since)
		if err != nil {
			return err
		}
		mgr := checkaddsIsMgr(c.U.Role)
		list := []M{}
		for _, r := range rows {
			if !mgr && i64(r["user_id"]) != c.U.ID {
				continue
			}
			v, err := c.shiftrulesIncView(r)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		type group struct {
			name  string
			count int64
		}
		order := []*group{}
		by := map[int64]*group{}
		counts := map[string]int64{}
		unsigned := 0
		for _, i := range list {
			uid := i64(i["userId"])
			g := by[uid]
			if g == nil {
				nm := "?"
				if i["by"] != nil {
					nm = str(i["by"])
				}
				g = &group{name: nm}
				by[uid] = g
				order = append(order, g)
			}
			g.count++
			counts[str(i["kind"])]++
			if !truthy(i["signedAt"]) {
				unsigned++
			}
		}
		sort.SliceStable(order, func(i, j int) bool {
			if order[i].count != order[j].count {
				return order[i].count > order[j].count
			}
			return sectionCmp(order[i].name, order[j].name) < 0
		})
		people := []M{}
		for _, g := range order {
			people = append(people, M{"name": g.name, "count": g.count})
		}
		kinds := []M{}
		for _, k := range shiftrulesKinds {
			kinds = append(kinds, M{"kind": k, "count": counts[k]})
		}
		return c.JSON(M{"days": n, "incidents": list, "kinds": kinds, "people": people, "unsigned": unsigned})
	})
	rt.staff("POST /service-log/{id}/sign", "manager", func(c *C) error {
		i, err := c.shiftrulesIncident()
		if err != nil {
			return err
		}
		if truthy(i["signed_at"]) {
			return conflict("Already signed")
		}
		if i["user_id"] != nil && i64(i["user_id"]) == c.U.ID && c.U.Role != "owner" {
			return forbidden("Another manager signs your own entry")
		}
		if _, err := c.Run(`UPDATE service_incidents SET signed_by = ?, signed_at = ? WHERE id = ?`, c.U.ID, store.Now(), i["id"]); err != nil {
			return err
		}
		c.Notify("bar")
		return c.OK()
	})
	rt.staff("DELETE /service-log/{id}", "staff", func(c *C) error {
		i, err := c.shiftrulesIncident()
		if err != nil {
			return err
		}
		if truthy(i["signed_at"]) {
			return conflict("It was signed. Keep the record.")
		}
		fresh := nowMs()-opsMs(str(i["at"])) < 3600000
		own := i["user_id"] != nil && i64(i["user_id"]) == c.U.ID
		if !checkaddsIsMgr(c.U.Role) && !(own && fresh) {
			return forbidden("Only a manager can remove this")
		}
		if _, err := c.Run(`DELETE FROM service_incidents WHERE id = ?`, i["id"]); err != nil {
			return err
		}
		c.Notify("bar")
		return c.OK()
	})
}
