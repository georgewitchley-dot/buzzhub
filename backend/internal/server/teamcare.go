package server

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of teamcare.js (round 32): a monthly anonymous staff survey on the clock-in screen, restroom rounds (scan the
// QR on the door, see the gaps), a warning when a close is followed by an open without enough rest, and a tip
// credit check.
// (The tables, and the three default survey questions, are created by migrations/0012_round32.sql.)

func init() {
	modules = append(modules, (*App).registerTeamCare)
	// teamcare.js wraps h.shiftConflicts after backbar.js has (index.js registers it later); teamcare.go sorts after
	// backbar.go, so this wrap goes on top of backbar's.
	afterModules = append(afterModules, (*App).teamcareWrapShiftConflicts)
}

const teamcareMinSurvey = 3

var (
	teamcareHMRE    = `^([01]\d|2[0-3]):[0-5]\d$`
	teamcareTokenRE = regexp.MustCompile(`^[a-f0-9]{24}$`)
)

/* ---------- JS-like helpers ---------- */

// teamcareLocalHMOf is localHMOf(ts): a stored UTC timestamp as local HH:MM.
func teamcareLocalHMOf(ts string, tz string) string {
	t, ok := upkeepParseTS(ts)
	if !ok {
		return ""
	}
	return t.In(loadTZ(tz)).Format("15:04")
}

func teamcareLocalHM(c *C) string { return time.Now().In(loadTZ(opsTZ(c))).Format("15:04") }

// teamcareMonthBack is monthBack(m, n): the YYYY-MM n months before m.
func teamcareMonthBack(m string, n int) string {
	var y, mo int
	fmt.Sscanf(m, "%d-%d", &y, &mo)
	t := y*12 + (mo - 1) - n
	return fmt.Sprintf("%d-%02d", int(math.Floor(float64(t)/12)), ((t%12)+12)%12+1)
}

// teamcareLocalMinutes is localMinutes(a, b): minutes between two local 'YYYY-MM-DD HH:MM' strings.
func teamcareLocalMinutes(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02 15:04", a)
	tb, _ := time.Parse("2006-01-02 15:04", b)
	return roundJS(tb.Sub(ta).Minutes())
}

// teamcareNiceDay is the short weekday name of a YYYY-MM-DD ("Mon").
func teamcareNiceDay(d string) string {
	t, _ := time.Parse("2006-01-02", d)
	return t.Weekday().String()[:3]
}

func teamcareSlice(s string, from, to int) string {
	if from > len(s) {
		return ""
	}
	if to > len(s) {
		to = len(s)
	}
	return s[from:to]
}

/* ---------- staff survey ---------- */

func (c *C) teamcareActiveQuestions() ([]store.Row, error) {
	return c.All(`SELECT id, text FROM survey_questions WHERE active = 1 ORDER BY id`)
}

func (c *C) teamcareSurveyDone(month string, uid int64) (bool, error) {
	r, err := c.One(`SELECT 1 x FROM survey_done WHERE month = ? AND user_id = ?`, month, uid)
	return r != nil, err
}

// teamcareSurveyFor is h.surveyFor: what the lock screen shows, this month's questions until the person answers or skips.
func (c *C) teamcareSurveyFor(uid int64) (any, error) {
	if c.S()["survey_enabled"] != "1" {
		return nil, nil
	}
	month := opsToday(c)[:7]
	qs, err := c.teamcareActiveQuestions()
	if err != nil {
		return nil, err
	}
	if len(qs) == 0 {
		return nil, nil
	}
	done, err := c.teamcareSurveyDone(month, uid)
	if err != nil || done {
		return nil, err
	}
	out := []M{}
	for _, q := range qs {
		out = append(out, M{"id": q["id"], "text": q["text"]})
	}
	return M{"month": month, "questions": out}, nil
}

func teamcareSurveyAnswerSchema() *valid.ObjectS {
	return valid.Ordered("skip", valid.Bool().Default(false),
		"answers", valid.Array(valid.Ordered("questionId", valid.Int().Positive(), "score", valid.Int().Min(1).Max(5))).Max(10).Default([]any{}),
		"comment", valid.String().Trim().Max(300).Default(""))
}

// teamcareSurveyAnswer is h.surveyAnswer(user, body).
func (c *C) teamcareSurveyAnswer(user *auth.User) error {
	b, err := c.Body(teamcareSurveyAnswerSchema())
	if err != nil {
		return err
	}
	if c.S()["survey_enabled"] != "1" {
		return conflict("The survey is turned off")
	}
	month := opsToday(c)[:7]
	done, err := c.teamcareSurveyDone(month, user.ID)
	if err != nil {
		return err
	}
	if done {
		return conflict("You already answered this month")
	}
	qs, err := c.teamcareActiveQuestions()
	if err != nil {
		return err
	}
	skip := b["skip"] == true
	answers, _ := b["answers"].([]any)
	if !skip {
		ids := map[int64]bool{}
		for _, q := range qs {
			ids[i64(q["id"])] = true
		}
		seen := map[int64]bool{}
		for _, a := range answers {
			qid := i64(a.(valid.M)["questionId"])
			if !ids[qid] || seen[qid] {
				return bad("Answer each question once")
			}
			seen[qid] = true
		}
		if len(seen) != len(ids) {
			return bad("Answer every question")
		}
	}
	skipped := 0
	if skip {
		skipped = 1
	}
	if _, err := c.Run(`INSERT INTO survey_done (month, user_id, skipped) VALUES (?,?,?)`, month, user.ID, skipped); err != nil {
		return err
	}
	if skip {
		return nil
	}
	for _, a := range answers {
		m := a.(valid.M)
		if _, err := c.Run(`INSERT INTO survey_answers (month, question_id, score) VALUES (?,?,?)`, month, m["questionId"], m["score"]); err != nil {
			return err
		}
	}
	if cm := str(b["comment"]); cm != "" {
		if _, err := c.Run(`INSERT INTO survey_comments (month, text) VALUES (?,?)`, month, cm); err != nil {
			return err
		}
	}
	return nil
}

func teamcareQText() *valid.StringS {
	return valid.String().Trim().MinMsg(3, "Write the question").Max(120)
}

/* ---------- restroom rounds ---------- */

func teamcareSpotSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(60), "everyMin", valid.Int().Min(10).Max(240).Default(60),
		"from", valid.String().RegexMsg(teamcareHMRE, "Pick a time").Default("11:00"), "to", valid.String().RegexMsg(teamcareHMRE, "Pick a time").Default("22:00"))
}

/* zod 4 runs an object's .refine() even when a field already failed a size, pattern or refine check (those issues
   don't abort); only a wrong type, a bad enum value or a missing field stops it. The valid package skips refines on
   any field issue, so the bodies with refines are checked here: the field issues first, then each refine that fails. */

// zodRaw is the request body's value for a key, and whether it is there.
func zodRaw(c *C, k string) (any, bool) {
	m, _ := c.Raw().(map[string]any)
	v, ok := m[k]
	return v, ok
}

func zodIsStr(c *C, k string, optional bool) bool {
	v, ok := zodRaw(c, k)
	if !ok {
		return optional
	}
	_, isS := v.(string)
	return isS
}

func zodIsNum(c *C, k string, isInt, optional bool) bool {
	v, ok := zodRaw(c, k)
	if !ok {
		return optional
	}
	f, isN := v.(float64)
	return isN && (!isInt || backbarIsInt(f))
}

func zodIsEnum(c *C, k string, optional bool, vals ...string) bool {
	v, ok := zodRaw(c, k)
	if !ok {
		return optional
	}
	sv, isS := v.(string)
	for _, x := range vals {
		if isS && x == sv {
			return true
		}
	}
	return false
}

// zodRawStr is the body's string (untrimmed, as a failed field keeps it) or def.
func zodRawStr(c *C, k, def string) string {
	if v, ok := zodRaw(c, k); ok {
		if sv, isS := v.(string); isS {
			return sv
		}
	}
	return def
}

// zodBody parses the body with schema; when runRefines (no aborting issue), the failed refines' issues are added.
func zodBody(c *C, schema *valid.ObjectS, runRefines func() bool, refines func(b valid.M) []string) (valid.M, error) {
	b, err := valid.Obj(schema, c.Raw())
	if _, isObj := c.Raw().(map[string]any); c.Raw() != nil && !isObj {
		return nil, bad(err.Error())
	}
	msgs := []string{}
	if err != nil {
		if !runRefines() {
			return nil, bad(err.Error())
		}
		msgs = append(msgs, err.Error())
	}
	msgs = append(msgs, refines(b)...)
	if len(msgs) > 0 {
		return nil, bad(strings.Join(msgs, "; "))
	}
	return b, nil
}

// teamcareSpotBody is parse(spotSchema, req.body).
func (c *C) teamcareSpotBody() (valid.M, error) {
	return zodBody(c, teamcareSpotSchema(), func() bool {
		return zodIsStr(c, "name", false) && zodIsNum(c, "everyMin", true, true) && zodIsStr(c, "from", true) && zodIsStr(c, "to", true)
	}, func(b valid.M) []string {
		from, to := zodRawStr(c, "from", "11:00"), zodRawStr(c, "to", "22:00")
		if b != nil {
			from, to = str(b["from"]), str(b["to"])
		}
		if to > from {
			return nil
		}
		return []string{"input: Close time must be after open time"}
	})
}

func teamcareCheckSchema() *valid.ObjectS {
	return valid.Ordered("problem", valid.Bool().Default(false), "note", valid.String().Trim().Max(200).Default("")).
		RefineAt("note", func(b valid.M) bool { return b["problem"] != true || str(b["note"]) != "" }, "Say what's wrong")
}

func (c *C) teamcareSpot(id any) (store.Row, error) { return c.backbarActive("round_spots", id) }

func (c *C) teamcareSpotLink(s store.Row) string {
	return c.PublicBase() + "/spot/" + str(s["token"]) + sideworkSlugQ(c)
}

func (c *C) teamcareChecksOn(sid any, date string) ([]store.Row, error) {
	a, z := opsDayBounds(date, opsTZ(c))
	return c.All(`SELECT c.*, u.name by_name FROM round_checks c LEFT JOIN users u ON u.id = c.user_id WHERE c.spot_id = ? AND c.at >= ? AND c.at < ? ORDER BY c.at, c.id`, sid, a, z)
}

// teamcareSpotDay is spotDay(s, date, today, nowM): the checks of a day, the gaps longer than the interval, and the status now.
func (c *C) teamcareSpotDay(s store.Row, date, today string, nowM int) (M, []M, error) {
	from, to := backbarHmMin(str(s["open_from"])), backbarHmMin(str(s["open_to"]))
	every := int(i64(s["every_min"]))
	rows, err := c.teamcareChecksOn(s["id"], date)
	if err != nil {
		return nil, nil, err
	}
	tz := opsTZ(c)
	checks := []M{}
	inWin := []int{}
	problems := 0
	for _, r := range rows {
		t := teamcareLocalHMOf(str(r["at"]), tz)
		checks = append(checks, M{"id": r["id"], "at": r["at"], "time": t, "by": orNil(r["by_name"]), "problem": truthy(r["problem"]), "note": r["note"]})
		if m := backbarHmMin(t); m >= from && m <= to {
			inWin = append(inWin, m)
		}
		if truthy(r["problem"]) {
			problems++
		}
	}
	gaps := []M{}
	longest := 0
	if date <= today {
		pts := append([]int{from}, inWin...)
		if date < today || nowM >= to {
			pts = append(pts, to)
		}
		for i := 1; i < len(pts); i++ {
			if d := pts[i] - pts[i-1]; d > every {
				gaps = append(gaps, M{"from": fromMin(pts[i-1]), "to": fromMin(pts[i]), "minutes": d})
				if d > longest {
					longest = d
				}
			}
		}
	}
	status := "closed"
	var minutesSince any
	if date == today && nowM >= from && nowM < to {
		last := from
		for _, m := range inWin {
			if m <= nowM {
				last = m
			}
		}
		ms := nowM - last
		minutesSince = ms
		status = "ok"
		if ms > every {
			status = "late"
		}
	}
	return M{"checks": checks, "gaps": gaps, "longestGap": longest, "problems": problems, "status": status, "minutesSince": minutesSince}, checks, nil
}

func (c *C) teamcareSpotView(s store.Row, date string) (M, error) {
	d, _, err := c.teamcareSpotDay(s, date, opsToday(c), backbarHmMin(teamcareLocalHM(c)))
	if err != nil {
		return nil, err
	}
	d["id"], d["name"], d["everyMin"], d["from"], d["to"], d["link"] = s["id"], s["name"], s["every_min"], s["open_from"], s["open_to"], c.teamcareSpotLink(s)
	return d, nil
}

func (c *C) teamcareAllSpots() ([]store.Row, error) {
	rows, err := c.All(`SELECT * FROM round_spots WHERE active = 1`)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(rows, func(i, j int) bool {
		if x := upkeepCmp(str(rows[i]["name"]), str(rows[j]["name"])); x != 0 {
			return x < 0
		}
		return i64(rows[i]["id"]) < i64(rows[j]["id"])
	})
	return rows, nil
}

// teamcareRecordCheck is recordCheck(s, userId, b).
func (c *C) teamcareRecordCheck(s store.Row, uid int64, b valid.M) (M, error) {
	at := store.Now()
	prob := 0
	if b["problem"] == true {
		prob = 1
	}
	r, err := c.Run(`INSERT INTO round_checks (spot_id, user_id, problem, note, at) VALUES (?,?,?,?,?)`, s["id"], uid, prob, b["note"], at)
	if err != nil {
		return nil, err
	}
	if prob == 1 {
		c.upkeepTellManagers(fmt.Sprintf("%s: %s needs attention", c.safetyBiz(), str(s["name"])), str(b["note"]), "/rounds", fmt.Sprintf("round-problem-%d", r.LastID))
	}
	c.Notify("rounds")
	return M{"id": r.LastID, "at": at, "time": teamcareLocalHMOf(at, opsTZ(c))}, nil
}

func (c *C) teamcareByToken(token string) (store.Row, error) {
	if !teamcareTokenRE.MatchString(token) {
		return nil, notFound("Not found")
	}
	s, err := c.One(`SELECT * FROM round_spots WHERE token = ? AND active = 1`, token)
	if err != nil {
		return nil, err
	}
	if s == nil {
		return nil, notFound("Not found")
	}
	return s, nil
}

// teamcareRoundsSweep is h.roundsSweep: tell managers once when a spot has gone a full extra interval without a check.
func (c *C) teamcareRoundsSweep() error {
	today := opsToday(c)
	nowM := backbarHmMin(teamcareLocalHM(c))
	spots, err := c.teamcareAllSpots()
	if err != nil {
		return err
	}
	for _, s := range spots {
		d, checks, err := c.teamcareSpotDay(s, today, today, nowM)
		if err != nil {
			return err
		}
		every := int(i64(s["every_min"]))
		if d["status"] != "late" || d["minutesSince"].(int) < every*2 {
			continue
		}
		var last M
		for _, ch := range checks {
			if backbarHmMin(str(ch["time"])) <= nowM {
				last = ch
			}
		}
		key := fmt.Sprintf("round:%v:%s", s["id"], today)
		if last != nil {
			key = fmt.Sprintf("round:%v:%v", s["id"], last["id"])
		}
		r, err := c.Run(`INSERT INTO round_alerts (key, at) VALUES (?, ?) ON CONFLICT DO NOTHING`, key, store.Now())
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			continue
		}
		c.upkeepTellManagers(fmt.Sprintf("%s: %s not checked", c.safetyBiz(), str(s["name"])), fmt.Sprintf("No check for %d minutes (every %d wanted).", d["minutesSince"], every), "/rounds", key)
	}
	return nil
}

/* ---------- rest between shifts ---------- */

func (c *C) teamcareRestMin() float64 {
	n, ok := huddleJSNumber(c.S()["rest_min_hours"])
	if !ok || math.IsNaN(n) {
		return 0
	}
	return n
}

// teamcareRestIssues is restIssues(uid, date, start, end).
func (c *C) teamcareRestIssues(uid any, date, start, end string) ([]string, error) {
	min := c.teamcareRestMin()
	out := []string{}
	if min == 0 {
		return out, nil
	}
	meS, meE := date+" "+start, date+" "+end
	if end <= start {
		meE = addDays(date, 1) + " " + end // a shift whose end is not after its start ends the next morning
	}
	rows, err := c.All(`SELECT start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) COLLATE "C" >= ? AND substr(start_local,1,10) COLLATE "C" <= ? ORDER BY start_local COLLATE "C"`,
		uid, addDays(date, -1), addDays(date, 1))
	if err != nil {
		return nil, err
	}
	skippedSelf := false
	for _, r := range rows {
		st, en := str(r["start_local"]), str(r["end_local"])
		if !skippedSelf && st == meS && en == meE {
			skippedSelf = true // the schedule row is saved before this runs
			continue
		}
		if teamcareSlice(st, 0, 10) == date {
			continue // a split shift on the same day is not a close-then-open
		}
		if en <= meS {
			g := float64(teamcareLocalMinutes(en, meS)) / 60
			if g < min {
				out = append(out, fmt.Sprintf("only %s hours of rest after %s's shift ending %s (%s wanted)", fmtJSNum(huddleR1(g)), teamcareNiceDay(teamcareSlice(st, 0, 10)), teamcareSlice(en, 11, len(en)), fmtJSNum(min)))
			}
		} else if st >= meE {
			g := float64(teamcareLocalMinutes(meE, st)) / 60
			if g < min {
				out = append(out, fmt.Sprintf("only %s hours of rest before %s's shift at %s (%s wanted)", fmtJSNum(huddleR1(g)), teamcareNiceDay(teamcareSlice(st, 0, 10)), teamcareSlice(st, 11, len(st)), fmtJSNum(min)))
			}
		}
	}
	return out, nil
}

func (a *App) teamcareWrapShiftConflicts() {
	base := a.G["shiftConflicts"]
	a.G["shiftConflicts"] = func(c *C, args ...any) (any, error) {
		out := []string{}
		if base != nil {
			v, err := base(c, args...)
			if err != nil {
				return nil, err
			}
			switch x := v.(type) {
			case []string:
				out = append(out, x...)
			case []any:
				for _, s := range x {
					out = append(out, str(s))
				}
			}
		}
		extra, err := c.teamcareRestIssues(args[0], str(args[1]), str(args[2]), str(args[3]))
		if err != nil {
			return nil, err
		}
		return append(out, extra...), nil
	}
}

func (a *App) registerTeamCare(rt *router) {
	a.G["surveyFor"] = func(c *C, args ...any) (any, error) { return c.teamcareSurveyFor(i64(args[0])) }
	a.G["surveyAnswer"] = func(c *C, args ...any) (any, error) { return nil, c.teamcareSurveyAnswer(args[0].(*auth.User)) }

	/* ================= staff survey ================= */
	rt.staff("GET /staff-survey", "manager", func(c *C) error {
		n := safetyQNum(c, "months")
		if math.IsNaN(n) || n == 0 {
			n = 6
		}
		n = math.Min(24, math.Max(1, n))
		cur := opsToday(c)[:7]
		qrows, err := c.All(`SELECT id, text, active FROM survey_questions ORDER BY id`)
		if err != nil {
			return err
		}
		questions := []M{}
		for _, q := range qrows {
			questions = append(questions, M{"id": q["id"], "text": q["text"], "active": truthy(q["active"])})
		}
		team, err := c.N(`SELECT COUNT(*) c FROM users WHERE active = 1`)
		if err != nil {
			return err
		}
		months := []M{}
		for i := 0; float64(i) < n; i++ {
			m := teamcareMonthBack(cur, i)
			responses, err := c.N(`SELECT COUNT(*) c FROM survey_done WHERE month = ? AND skipped = 0`, m)
			if err != nil {
				return err
			}
			skipped, err := c.N(`SELECT COUNT(*) c FROM survey_done WHERE month = ? AND skipped = 1`, m)
			if err != nil {
				return err
			}
			hidden := responses < teamcareMinSurvey
			scores, comments := []M{}, []string{}
			if !hidden {
				rows, err := c.All(`SELECT question_id, AVG(score)::float8 a, COUNT(*) c FROM survey_answers WHERE month = ? GROUP BY question_id ORDER BY question_id`, m)
				if err != nil {
					return err
				}
				for _, r := range rows {
					scores = append(scores, M{"questionId": r["question_id"], "avg": huddleR1(f64(r["a"])), "count": r["c"]})
				}
				crows, err := c.All(`SELECT text FROM survey_comments WHERE month = ?`, m)
				if err != nil {
					return err
				}
				for _, r := range crows {
					comments = append(comments, str(r["text"]))
				}
				sort.SliceStable(comments, func(i, j int) bool { return upkeepCmp(comments[i], comments[j]) < 0 })
			}
			months = append(months, M{"month": m, "responses": responses, "skipped": skipped, "hidden": hidden, "scores": scores, "comments": comments})
		}
		return c.JSON(M{"enabled": c.S()["survey_enabled"] == "1", "minResponses": teamcareMinSurvey, "team": team, "questions": questions, "months": months})
	})
	rt.staff("POST /staff-survey/questions", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("text", teamcareQText()))
		if err != nil {
			return err
		}
		qs, err := c.teamcareActiveQuestions()
		if err != nil {
			return err
		}
		if len(qs) >= 5 {
			return bad("Keep it to five questions")
		}
		r, err := c.Run(`INSERT INTO survey_questions (text) VALUES (?)`, b["text"])
		if err != nil {
			return err
		}
		if err := c.Audit("survey.question", str(b["text"])); err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /staff-survey/questions/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		q, err := c.One(`SELECT * FROM survey_questions WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if q == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("text", teamcareQText().Optional(), "active", valid.Bool().Optional()))
		if err != nil {
			return err
		}
		if b["active"] == true && !truthy(q["active"]) {
			qs, err := c.teamcareActiveQuestions()
			if err != nil {
				return err
			}
			if len(qs) >= 5 {
				return bad("Keep it to five questions")
			}
		}
		text := q["text"]
		if v, ok := b["text"]; ok {
			text = v
		}
		active := i64(q["active"])
		if v, ok := b["active"]; ok {
			active = 0
			if v == true {
				active = 1
			}
		}
		if _, err := c.Run(`UPDATE survey_questions SET text = ?, active = ? WHERE id = ?`, text, active, id); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= restroom rounds ================= */
	rt.staff("GET /rounds", "staff", func(c *C) error {
		today := opsToday(c)
		date := today
		if s, ok := safetyQ(c, "date"); ok && backbarValidDay(s) {
			date = s
		}
		spots, err := c.teamcareAllSpots()
		if err != nil {
			return err
		}
		out := []M{}
		for _, s := range spots {
			v, err := c.teamcareSpotView(s, date)
			if err != nil {
				return err
			}
			out = append(out, v)
		}
		return c.JSON(M{"date": date, "today": opsToday(c), "spots": out})
	})
	rt.staff("POST /rounds", "manager", func(c *C) error {
		b, err := c.teamcareSpotBody()
		if err != nil {
			return err
		}
		tok := make([]byte, 12)
		_, _ = rand.Read(tok)
		r, err := c.Run(`INSERT INTO round_spots (name, token, every_min, open_from, open_to) VALUES (?,?,?,?,?)`, b["name"], hex.EncodeToString(tok), b["everyMin"], b["from"], b["to"])
		if err != nil {
			return err
		}
		if err := c.Audit("rounds.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("rounds")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /rounds/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.teamcareSpot(id)
		if err != nil {
			return err
		}
		b, err := c.teamcareSpotBody()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE round_spots SET name = ?, every_min = ?, open_from = ?, open_to = ? WHERE id = ?`, b["name"], b["everyMin"], b["from"], b["to"], s["id"]); err != nil {
			return err
		}
		c.Notify("rounds")
		return c.OK()
	})
	rt.staff("DELETE /rounds/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.teamcareSpot(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE round_spots SET active = 0 WHERE id = ?`, s["id"]); err != nil {
			return err
		}
		if err := c.Audit("rounds.remove", str(s["name"])); err != nil {
			return err
		}
		c.Notify("rounds")
		return c.OK()
	})
	rt.staff("GET /rounds/{id}/qr", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.teamcareSpot(id)
		if err != nil {
			return err
		}
		link := c.teamcareSpotLink(s)
		svg, err := qrSVG(link, 1, "#0b0b12", "#ffffff", false)
		if err != nil {
			return err
		}
		return c.JSON(M{"link": link, "svg": svg})
	})
	rt.staff("POST /rounds/{id}/check", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.teamcareSpot(id)
		if err != nil {
			return err
		}
		b, err := c.Body(teamcareCheckSchema())
		if err != nil {
			return err
		}
		r, err := c.teamcareRecordCheck(s, c.U.ID, b)
		if err != nil {
			return err
		}
		r["ok"] = true
		return c.JSON(r)
	})
	// The QR on the door: anyone can see the spot's name; checking it off takes a staff PIN.
	rt.pub("GET /api/spot/{token}", func(c *C) error {
		s, err := c.teamcareByToken(c.Param("token"))
		if err != nil {
			return err
		}
		checks, err := c.teamcareChecksOn(s["id"], opsToday(c))
		if err != nil {
			return err
		}
		var last any
		if len(checks) > 0 {
			last = teamcareLocalHMOf(str(checks[len(checks)-1]["at"]), opsTZ(c))
		}
		return c.JSON(M{"business": c.safetyBiz(), "name": s["name"], "everyMin": s["every_min"], "lastTime": last})
	}, a.publicLim())
	rt.pub("POST /api/spot/{token}", func(c *C) error {
		s, err := c.teamcareByToken(c.Param("token"))
		if err != nil {
			return err
		}
		ip := c.IP()
		if wait := a.lockout.Blocked(ip); wait > 0 {
			return fail(http.StatusTooManyRequests, fmt.Sprintf("Too many wrong PINs. Try again in %ds.", wait))
		}
		b, err := c.Body(valid.Ordered("pin", valid.String().RegexMsg(`^\d{4,8}$`, "Enter your PIN")))
		if err != nil {
			return err
		}
		user, _, err := auth.FindUserByPin(c.Ctx, c.Tx, str(b["pin"]))
		if err != nil {
			return err
		}
		if user == nil {
			_, locked := a.lockout.Fail(ip)
			if err := c.AuditAs(nil, "auth.fail", "bad PIN at restroom round", ip); err != nil {
				return err
			}
			msg := "Wrong PIN"
			if locked > 0 {
				msg = fmt.Sprintf("Too many wrong PINs. Locked for %ds.", locked)
			}
			return &committedError{HTTPError{Status: http.StatusUnauthorized, Msg: msg}}
		}
		a.lockout.Clear(ip)
		cb, err := c.Body(teamcareCheckSchema())
		if err != nil {
			return err
		}
		r, err := c.teamcareRecordCheck(s, user.ID, cb)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "firstName": strings.Split(user.Name, " ")[0], "time": r["time"]})
	}, a.publicLim())
	a.G["roundsSweep"] = func(c *C, args ...any) (any, error) { return nil, c.teamcareRoundsSweep() }
	a.every("restroom rounds", 5*time.Minute, func(c *C) error { return c.teamcareRoundsSweep() })

	/* ================= rest between shifts ================= */
	rt.staff("GET /rest-gaps", "manager", func(c *C) error {
		today := opsToday(c)
		from := today
		if s, ok := safetyQ(c, "from"); ok && backbarValidDay(s) {
			from = s
		}
		to := addDays(from, 13)
		if s, ok := safetyQ(c, "to"); ok && backbarValidDay(s) {
			to = s
		}
		if to < from || to > addDays(from, 62) {
			return bad("Pick up to two months")
		}
		min := c.teamcareRestMin()
		var rows []store.Row
		if min != 0 {
			var err error
			rows, err = c.All(`SELECT s.id, s.user_id, s.start_local, s.end_local, u.name FROM schedule s JOIN users u ON u.id = s.user_id
				WHERE substr(s.start_local,1,10) COLLATE "C" >= ? AND substr(s.start_local,1,10) COLLATE "C" <= ? ORDER BY s.user_id, s.start_local COLLATE "C", s.id`, addDays(from, -1), to)
			if err != nil {
				return err
			}
		}
		type gap struct {
			m                M
			day, start, name string
			id               int64
		}
		list := []gap{}
		for i := 1; i < len(rows); i++ {
			a, b := rows[i-1], rows[i]
			as, ae, bs, be := str(a["start_local"]), str(a["end_local"]), str(b["start_local"]), str(b["end_local"])
			if i64(a["user_id"]) != i64(b["user_id"]) || teamcareSlice(bs, 0, 10) < from || bs < ae || teamcareSlice(as, 0, 10) == teamcareSlice(bs, 0, 10) {
				continue
			}
			g := float64(teamcareLocalMinutes(ae, bs)) / 60
			if g >= min {
				continue
			}
			list = append(list, gap{M{"userId": a["user_id"], "name": a["name"], "hours": huddleR1(g),
				"before": M{"id": a["id"], "day": teamcareSlice(as, 0, 10), "start": teamcareSlice(as, 11, len(as)), "end": teamcareSlice(ae, 11, len(ae))},
				"after":  M{"id": b["id"], "day": teamcareSlice(bs, 0, 10), "start": teamcareSlice(bs, 11, len(bs)), "end": teamcareSlice(be, 11, len(be))}},
				teamcareSlice(bs, 0, 10), teamcareSlice(bs, 11, len(bs)), str(a["name"]), i64(b["id"])})
		}
		sort.SliceStable(list, func(i, j int) bool {
			x, y := list[i], list[j]
			for _, p := range [][2]string{{x.day, y.day}, {x.start, y.start}, {x.name, y.name}} {
				if r := upkeepCmp(p[0], p[1]); r != 0 {
					return r < 0
				}
			}
			return x.id < y.id
		})
		out := []M{}
		for _, g := range list {
			out = append(out, g.m)
		}
		return c.JSON(M{"from": from, "to": to, "minHours": min, "list": out})
	})

	/* ================= tip credit check ================= */
	rt.staff("GET /tip-credit", "owner", func(c *C) error {
		s := c.S()
		minWage, ok := huddleJSNumber(s["min_wage_cents"])
		if !ok || math.IsNaN(minWage) {
			minWage = 0
		}
		startDow := int(backNum(s["payroll_week_start"], 1))
		day := opsToday(c)
		if w, ok := safetyQ(c, "week"); ok && backbarValidDay(w) {
			day = w
		}
		from := backWeekStartOf(day, startDow)
		to := addDays(from, 6)
		if minWage == 0 {
			return c.JSON(M{"from": from, "to": to, "minWageCents": 0, "people": []M{}, "totalTopUpCents": 0})
		}
		pay, err := c.backPayroll(from, to)
		if err != nil {
			return err
		}
		people := []M{}
		var total int64
		for _, p := range pay["people"].([]M) {
			reg, ot := f64(p["regular"]), f64(p["overtime"])
			if !(float64(i64(p["rateCents"])) < minWage && reg+ot > 0) {
				continue
			}
			wages := i64(p["regularPayCents"]) + i64(p["overtimePayCents"])
			tips := i64(p["tipsCents"]) + i64(p["declaredTipsCents"])
			required := roundJS(reg*minWage + ot*minWage*1.5)
			topUp := required - wages - tips
			if topUp < 0 {
				topUp = 0
			}
			total += topUp
			people = append(people, M{"userId": p["userId"], "name": p["name"], "rateCents": p["rateCents"], "hours": huddleR1(reg + ot), "overtime": p["overtime"], "wagesCents": wages,
				"tipsCents": tips, "requiredCents": required, "effectiveCents": roundJS(float64(wages+tips) / (reg + ot)), "topUpCents": topUp})
		}
		return c.JSON(M{"from": from, "to": to, "minWageCents": minWage, "people": people, "totalTopUpCents": total})
	})
}
