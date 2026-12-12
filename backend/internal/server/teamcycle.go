package server

import (
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of teamcycle.js (round 38): the hiring pipeline (applicants to staff accounts), mystery shopper scorecards, and
// staff shout-outs. Offboarding lives in the existing Leaving checklist (teamdesk); hiring reads its rehire answer.
// (The tables are created by migrations/0018_round38.sql.)

func init() { modules = append(modules, (*App).registerTeamCycle) }

var (
	teamcycleStages   = []string{"new", "interview", "trial", "offer", "hired", "rejected", "withdrawn"}
	teamcycleSources  = []string{"walk_in", "referral", "online", "job_board", "other"}
	teamcycleShopCats = []string{"greeting", "wait", "server", "food", "accuracy", "clean", "upsell", "goodbye"}
	teamcycleDayparts = []string{"breakfast", "lunch", "dinner", "late", "other"}
	teamcycleTags     = []string{"teamwork", "guests", "hustle", "clean", "other"}
)

// teamcycleDaysQ is Number(req.query.days) when it is a whole number in [lo, hi], else def.
func teamcycleDaysQ(c *C, lo, hi, def int64) int64 {
	if qs := c.R.URL.Query()["days"]; len(qs) == 1 {
		if n, ok := huddleJSNumber(qs[0]); ok && n == float64(int64(n)) && n >= float64(lo) && n <= float64(hi) {
			return int64(n)
		}
	}
	return def
}

/* ---------- hiring pipeline ---------- */

func (c *C) teamcycleAppView(a store.Row) (M, error) {
	out := M{}
	for k, v := range a {
		out[k] = v
	}
	var refName any
	if truthy(a["referred_by"]) {
		u, err := c.One(`SELECT name FROM users WHERE id = ?`, a["referred_by"])
		if err != nil {
			return nil, err
		}
		if u != nil && truthy(u["name"]) {
			refName = u["name"]
		}
	}
	out["referred_by_name"] = refName
	past, err := c.One(`SELECT l.rehire, l.last_day FROM leavers l JOIN users u ON u.id = l.user_id WHERE LOWER(u.name) = LOWER(?) ORDER BY l.id DESC LIMIT 1`, a["name"])
	if err != nil {
		return nil, err
	}
	if past != nil {
		out["pastStaff"] = past
	} else {
		out["pastStaff"] = nil
	}
	notes, err := c.All(`SELECT n.id, n.body, n.at, u.name FROM applicant_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.applicant_id = ? ORDER BY n.id`, a["id"])
	if err != nil {
		return nil, err
	}
	out["notes"] = notes
	return out, nil
}

func (c *C) teamcycleApplicant() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	a, err := c.One(`SELECT * FROM applicants WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, notFound("Not found")
	}
	return a, nil
}

var teamcycleLocalTS = `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$`

/* ---------- registration ---------- */

func (a *App) registerTeamCycle(rt *router) {
	/* ================= hiring pipeline ================= */
	rt.staff("GET /applicants", "manager", func(c *C) error {
		today := opsToday(c)
		list, err := c.All(`SELECT * FROM applicants WHERE stage IN ('new','interview','trial','offer') OR SUBSTR(updated_at,1,10) >= ? ORDER BY
      CASE stage WHEN 'offer' THEN 0 WHEN 'trial' THEN 1 WHEN 'interview' THEN 2 WHEN 'new' THEN 3 ELSE 4 END, updated_at DESC, id DESC LIMIT 300`, addDays(today, -90))
		if err != nil {
			return err
		}
		all, err := c.All(`SELECT source, stage, at, updated_at FROM applicants WHERE SUBSTR(at,1,10) >= ?`, addDays(today, -365))
		if err != nil {
			return err
		}
		apps := []M{}
		for _, x := range list {
			v, err := c.teamcycleAppView(x)
			if err != nil {
				return err
			}
			apps = append(apps, v)
		}
		counts := M{}
		for _, s := range teamcycleStages {
			n := 0
			for _, x := range list {
				if str(x["stage"]) == s {
					n++
				}
			}
			counts[s] = n
		}
		sources := []M{}
		for _, s := range teamcycleSources {
			n, h := 0, 0
			for _, x := range all {
				if str(x["source"]) == s {
					n++
					if str(x["stage"]) == "hired" {
						h++
					}
				}
			}
			sources = append(sources, M{"source": s, "applicants": n, "hired": h})
		}
		var hiredN, daySum int64
		for _, x := range all {
			if str(x["stage"]) == "hired" {
				hiredN++
				daySum += backroomDayDiff(str(x["at"])[:10], str(x["updated_at"])[:10])
			}
		}
		var avg any
		if hiredN > 0 {
			avg = ledgerR1(float64(daySum) / float64(hiredN))
		}
		return c.JSON(M{"applicants": apps, "counts": counts, "sources": sources, "avgDaysToHire": avg})
	})
	rt.staff("POST /applicants", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().MinMsg(1, "Enter their name").Max(60), "phone", valid.String().Trim().Max(20).Default(""),
			"email", valid.String().Trim().Max(80).Default(""), "position", valid.String().Trim().Max(40).Default(""), "source", valid.Enum(teamcycleSources...).Default("other"),
			"referredBy", valid.Int().Nullable().Optional(), "note", valid.String().Trim().Max(500).Default("")))
		if err != nil {
			return err
		}
		if truthy(b["referredBy"]) {
			u, err := c.One(`SELECT 1 x FROM users WHERE id = ?`, b["referredBy"])
			if err != nil {
				return err
			}
			if u == nil {
				return bad("Pick who referred them")
			}
		}
		at := store.Now()
		r, err := c.Run(`INSERT INTO applicants (name, phone, email, position, source, referred_by, created_by, at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
			b["name"], b["phone"], b["email"], b["position"], b["source"], b["referredBy"], c.U.ID, at, at)
		if err != nil {
			return err
		}
		if note := str(b["note"]); note != "" {
			if _, err := c.Run(`INSERT INTO applicant_notes (applicant_id, body, user_id, at) VALUES (?,?,?,?)`, r.LastID, note, c.U.ID, at); err != nil {
				return err
			}
		}
		detail := str(b["name"])
		if p := str(b["position"]); p != "" {
			detail += " (" + p + ")"
		}
		if err := c.Audit("applicant.add", detail); err != nil {
			return err
		}
		c.Notify("hiring")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("GET /applicants/{id}", "manager", func(c *C) error {
		ap, err := c.teamcycleApplicant()
		if err != nil {
			return err
		}
		v, err := c.teamcycleAppView(ap)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("PUT /applicants/{id}", "manager", func(c *C) error {
		ap, err := c.teamcycleApplicant()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().MinMsg(1, "Enter their name").Max(60).Optional(), "phone", valid.String().Trim().Max(20).Optional(),
			"email", valid.String().Trim().Max(80).Optional(), "position", valid.String().Trim().Max(40).Optional(), "source", valid.Enum(teamcycleSources...).Optional(),
			"stage", valid.Enum(teamcycleStages...).Optional(), "rating", valid.Int().Min(1).Max(5).Nullable().Optional(),
			"interviewAt", valid.String().RegexMsg(teamcycleLocalTS, "Pick an interview date and time").Nullable().Optional(),
			"trialDay", safetyDayField("Pick a valid trial day").Nullable().Optional()))
		if err != nil {
			return err
		}
		pick := func(key, col string) any {
			if v, ok := b[key]; ok && v != nil {
				return v
			}
			return ap[col]
		}
		has := func(key, col string) any {
			if v, ok := b[key]; ok {
				return v
			}
			return ap[col]
		}
		stage, hasStage := b["stage"].(string)
		if hasStage && stage == "hired" && str(ap["stage"]) != "hired" {
			return bad("Use Hire to create their staff login")
		}
		if str(ap["stage"]) == "hired" && hasStage && stage != "" && stage != "hired" {
			return conflict("They are already hired")
		}
		if _, err := c.Run(`UPDATE applicants SET name = ?, phone = ?, email = ?, position = ?, source = ?, stage = ?, rating = ?, interview_at = ?, trial_day = ?, updated_at = ? WHERE id = ?`,
			pick("name", "name"), pick("phone", "phone"), pick("email", "email"), pick("position", "position"), pick("source", "source"), pick("stage", "stage"),
			has("rating", "rating"), has("interviewAt", "interview_at"), has("trialDay", "trial_day"), store.Now(), ap["id"]); err != nil {
			return err
		}
		if hasStage && stage != "" && stage != str(ap["stage"]) {
			if err := c.Audit("applicant.stage", fmt.Sprintf("%s: %s → %s", str(ap["name"]), str(ap["stage"]), stage)); err != nil {
				return err
			}
		}
		c.Notify("hiring")
		return c.OK()
	})
	rt.staff("POST /applicants/{id}/notes", "manager", func(c *C) error {
		ap, err := c.teamcycleApplicant()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("body", valid.String().Trim().MinMsg(1, "Write a note").Max(500)))
		if err != nil {
			return err
		}
		at := store.Now()
		r, err := c.Run(`INSERT INTO applicant_notes (applicant_id, body, user_id, at) VALUES (?,?,?,?)`, ap["id"], b["body"], c.U.ID, at)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE applicants SET updated_at = ? WHERE id = ?`, at, ap["id"]); err != nil {
			return err
		}
		c.Notify("hiring")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /applicants/{id}/hire", "manager", func(c *C) error {
		ap, err := c.teamcycleApplicant()
		if err != nil {
			return err
		}
		switch str(ap["stage"]) {
		case "hired":
			return conflict("Already hired")
		case "rejected", "withdrawn":
			return conflict("Move them back into the pipeline first")
		}
		b, err := c.Body(valid.Ordered("role", valid.Enum("staff", "manager").Default("staff"), "pin", valid.String(),
			"hourlyCents", valid.Int().Min(0).Max(100_000).Default(0)))
		if err != nil {
			return err
		}
		role, pin := str(b["role"]), str(b["pin"])
		if role == "manager" && c.U.Role != "owner" {
			return forbidden("Only the owner can hire a manager")
		}
		if p := auth.PinProblem(pin); p != "" {
			return bad(p)
		}
		if used, err := auth.PinInUse(c.Ctx, c.Tx, pin, 0); err != nil {
			return err
		} else if used {
			return conflict("That PIN is already taken — pick another")
		}
		hash, err := auth.HashPin(pin)
		if err != nil {
			return err
		}
		uid, err := c.N(`INSERT INTO users (name, role, pin_hash, hourly_cents) VALUES (?,?,?,?) RETURNING id`, ap["name"], role, hash, b["hourlyCents"])
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE applicants SET stage = 'hired', user_id = ?, updated_at = ? WHERE id = ?`, uid, store.Now(), ap["id"]); err != nil {
			return err
		}
		// referral bonuses (crewpath)
		if err := c.crewpathHireHook(ap, uid); err != nil {
			return err
		}
		// pay rate history (shiftrules)
		if err := c.shiftrulesHireHook(uid); err != nil {
			return err
		}
		if err := c.Audit("user.add", fmt.Sprintf("%s (%s) hired from applicants", str(ap["name"]), role)); err != nil {
			return err
		}
		if truthy(ap["referred_by"]) {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Your referral was hired",
				"body": str(ap["name"]) + " is joining the team. Thanks for the referral!", "tag": "team", "url": "/shoutouts"}, i64(ap["referred_by"]))
		}
		c.Notify("hiring")
		return c.JSON(M{"userId": uid})
	})
	rt.staff("DELETE /applicants/{id}", "manager", func(c *C) error {
		ap, err := c.teamcycleApplicant()
		if err != nil {
			return err
		}
		if str(ap["stage"]) == "hired" {
			return conflict("They were hired. Keep the record.")
		}
		if _, err := c.Run(`DELETE FROM applicant_notes WHERE applicant_id = ?`, ap["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM applicants WHERE id = ?`, ap["id"]); err != nil {
			return err
		}
		if err := c.Audit("applicant.delete", str(ap["name"])); err != nil {
			return err
		}
		c.Notify("hiring")
		return c.OK()
	})

	/* ================= mystery shopper scorecards ================= */
	rt.staff("GET /mystery-shops", "manager", func(c *C) error {
		days := teamcycleDaysQ(c, 30, 730, 365)
		since := addDays(opsToday(c), -int(days-1))
		rows, err := c.All(`SELECT v.*, u.name server_name FROM shop_visits v LEFT JOIN users u ON u.id = v.server_id WHERE v.day >= ? ORDER BY v.day DESC, v.id DESC`, since)
		if err != nil {
			return err
		}
		visits := []M{}
		scores := []map[string]any{}
		for _, v := range rows {
			s := map[string]any{}
			_ = json.Unmarshal([]byte(str(v["scores"])), &s)
			out := M{}
			for k, x := range v {
				out[k] = x
			}
			out["scores"] = s
			visits = append(visits, out)
			scores = append(scores, s)
		}
		var avgPct any
		if len(rows) > 0 {
			sum := 0.0
			for _, v := range rows {
				sum += f64(v["pct"])
			}
			avgPct = ledgerR1(sum / float64(len(rows)))
		}
		type cat struct {
			key string
			avg any
			n   int
		}
		cats := []cat{}
		for _, k := range teamcycleShopCats {
			sum, n := 0.0, 0
			for _, s := range scores {
				if x, ok := s[k]; ok && x != nil {
					sum += f64(x)
					n++
				}
			}
			var avg any
			if n > 0 {
				avg = ledgerR1(sum / float64(n))
			}
			cats = append(cats, cat{k, avg, n})
		}
		categories := []M{}
		var weakest any
		var wAvg float64
		for _, ct := range cats {
			categories = append(categories, M{"key": ct.key, "avg": ct.avg, "n": ct.n})
			if ct.avg == nil {
				continue
			}
			x := ct.avg.(float64)
			if weakest == nil || x < wAvg || (x == wAvg && sectionCmp(ct.key, weakest.(string)) < 0) {
				weakest, wAvg = ct.key, x
			}
		}
		type agg struct {
			uid    int64
			name   any
			key    string
			visits int64
			sum    float64
		}
		srv := []*agg{}
		byS := map[int64]*agg{}
		mon := []*agg{}
		byM := map[string]*agg{}
		for _, v := range rows {
			if truthy(v["server_id"]) {
				id := i64(v["server_id"])
				g := byS[id]
				if g == nil {
					g = &agg{uid: id, name: v["server_name"]}
					byS[id] = g
					srv = append(srv, g)
				}
				g.visits++
				g.sum += f64(v["pct"])
			}
			k := str(v["day"])[:7]
			g := byM[k]
			if g == nil {
				g = &agg{key: k}
				byM[k] = g
				mon = append(mon, g)
			}
			g.visits++
			g.sum += f64(v["pct"])
		}
		byServer := []M{}
		for _, g := range srv {
			byServer = append(byServer, M{"userId": g.uid, "name": g.name, "visits": g.visits, "pct": ledgerR1(g.sum / float64(g.visits))})
		}
		sort.SliceStable(byServer, func(i, j int) bool {
			a, b := byServer[i]["pct"].(float64), byServer[j]["pct"].(float64)
			if a != b {
				return a > b
			}
			return sectionCmp(str(byServer[i]["name"]), str(byServer[j]["name"])) < 0
		})
		sort.SliceStable(mon, func(i, j int) bool { return sectionCmp(mon[i].key, mon[j].key) < 0 })
		byMonth := []M{}
		for _, g := range mon {
			byMonth = append(byMonth, M{"month": g.key, "visits": g.visits, "pct": ledgerR1(g.sum / float64(g.visits))})
		}
		return c.JSON(M{"days": days, "visits": visits, "avgPct": avgPct, "categories": categories, "weakest": weakest, "byServer": byServer, "byMonth": byMonth})
	})
	rt.staff("POST /mystery-shops", "manager", func(c *C) error {
		sc := []any{}
		for _, k := range teamcycleShopCats {
			sc = append(sc, k, valid.Int().Min(1).Max(5).Nullable().Optional())
		}
		b, err := c.Body(valid.Ordered("day", safetyDayField("Pick the visit date"), "shopper", valid.String().Trim().Max(60).Default(""),
			"daypart", valid.Enum(teamcycleDayparts...), "serverId", valid.Int().Nullable().Optional(), "section", valid.String().Trim().Max(30).Default(""),
			"scores", valid.Ordered(sc...), "notes", valid.String().Trim().Max(1000).Default("")))
		if err != nil {
			return err
		}
		day := str(b["day"])
		if day > opsToday(c) {
			return bad("That date is in the future")
		}
		if truthy(b["serverId"]) {
			u, err := c.One(`SELECT 1 x FROM users WHERE id = ?`, b["serverId"])
			if err != nil {
				return err
			}
			if u == nil {
				return bad("Pick a server")
			}
		}
		scores, _ := b["scores"].(valid.M)
		var sum, n int64
		js := "{"
		for i, k := range teamcycleShopCats {
			if i > 0 {
				js += ","
			}
			x := scores[k]
			if x == nil {
				js += fmt.Sprintf("%q:null", k)
				continue
			}
			sum += i64(x)
			n++
			js += fmt.Sprintf("%q:%d", k, i64(x))
		}
		js += "}"
		if n < 3 {
			return bad("Score at least 3 things")
		}
		pct := ledgerR1(float64(sum*100) / float64(n*5))
		r, err := c.Run(`INSERT INTO shop_visits (day, shopper, daypart, server_id, section, scores, pct, notes, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
			day, b["shopper"], b["daypart"], b["serverId"], b["section"], js, pct, b["notes"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("mystery.add", fmt.Sprintf("%s %s%%", day, fmtJSNum(pct))); err != nil {
			return err
		}
		c.Notify("mystery")
		return c.JSON(M{"id": r.LastID, "pct": pct})
	})
	rt.staff("DELETE /mystery-shops/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM shop_visits WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("mystery")
		return c.OK()
	})

	/* ================= shout-outs ================= */
	rt.staff("GET /shoutouts", "staff", func(c *C) error {
		days := teamcycleDaysQ(c, 1, 365, 30)
		today := opsToday(c)
		tz := opsTZ(c)
		since, _ := opsDayBounds(addDays(today, -int(days-1)), tz)
		month, _ := opsDayBounds(today[:8]+"01", tz)
		list, err := c.All(`SELECT s.id, s.from_id, s.to_id, s.tag, s.body, s.at, f.name from_name, t.name to_name FROM shoutouts s JOIN users f ON f.id = s.from_id JOIN users t ON t.id = s.to_id
      WHERE s.hidden = 0 AND s.at >= ? ORDER BY s.at DESC, s.id DESC LIMIT 200`, since)
		if err != nil {
			return err
		}
		board, err := c.All(`SELECT s.to_id user_id, u.name, COUNT(*) n FROM shoutouts s JOIN users u ON u.id = s.to_id WHERE s.hidden = 0 AND s.at >= ? GROUP BY s.to_id, u.name ORDER BY n DESC, u.name COLLATE "C" LIMIT 10`, month)
		if err != nil {
			return err
		}
		mine, err := c.Get(`SELECT SUM(CASE WHEN to_id = ? THEN 1 ELSE 0 END)::bigint received, SUM(CASE WHEN from_id = ? THEN 1 ELSE 0 END)::bigint given FROM shoutouts WHERE hidden = 0 AND at >= ?`,
			c.U.ID, c.U.ID, month)
		if err != nil {
			return err
		}
		lb := []M{}
		for _, x := range board {
			lb = append(lb, M{"userId": i64(x["user_id"]), "name": x["name"], "count": i64(x["n"])})
		}
		return c.JSON(M{"days": days, "shoutouts": list, "month": today[:7], "leaderboard": lb, "mine": M{"received": i64(mine["received"]), "given": i64(mine["given"])}})
	})
	rt.staff("POST /shoutouts", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("toUserId", valid.Int(), "tag", valid.Enum(teamcycleTags...), "body", valid.String().Trim().MinMsg(3, "Say what they did").Max(280)))
		if err != nil {
			return err
		}
		if i64(b["toUserId"]) == c.U.ID {
			return bad("Shout out someone else")
		}
		to, err := c.One(`SELECT id, name FROM users WHERE id = ? AND active = 1`, b["toUserId"])
		if err != nil {
			return err
		}
		if to == nil {
			return bad("Pick a teammate")
		}
		start, _ := opsDayBounds(opsToday(c), opsTZ(c))
		n, err := c.N(`SELECT COUNT(*) c FROM shoutouts WHERE from_id = ? AND at >= ?`, c.U.ID, start)
		if err != nil {
			return err
		}
		if n >= 10 {
			return fail(429, "That is 10 for today. Save some for tomorrow!")
		}
		r, err := c.Run(`INSERT INTO shoutouts (from_id, to_id, tag, body, at) VALUES (?,?,?,?,?)`, c.U.ID, to["id"], b["tag"], b["body"], store.Now())
		if err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": c.U.Name + " gave you a shout-out", "body": b["body"], "tag": "shoutout", "url": "/shoutouts"}, i64(to["id"]))
		c.Notify("shoutouts")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /shoutouts/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT * FROM shoutouts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if s == nil {
			return notFound("Not found")
		}
		mineS := i64(s["from_id"]) == c.U.ID
		fresh := time.Now().UnixMilli()-opsMs(str(s["at"])) < 15*60*1000
		switch {
		case mineS && fresh:
			if _, err := c.Run(`DELETE FROM shoutouts WHERE id = ?`, s["id"]); err != nil {
				return err
			}
		case checkaddsIsMgr(c.U.Role):
			if _, err := c.Run(`UPDATE shoutouts SET hidden = 1 WHERE id = ?`, s["id"]); err != nil {
				return err
			}
			if err := c.Audit("shoutout.hide", fmt.Sprintf("#%d", i64(s["id"]))); err != nil {
				return err
			}
		case mineS:
			return forbidden("You can only take one back in the first 15 minutes")
		default:
			return forbidden("Not allowed")
		}
		c.Notify("shoutouts")
		return c.OK()
	})
}
