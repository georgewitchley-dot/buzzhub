package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of crewpath.js (round 39): pay advances paid back over the next pay periods, staff referral bonuses (from the
// hiring pipeline), the pay adjustments list for each payroll run, trainee shadow shifts with trainer sign-off (they sign
// the existing training modules), and interview scorecards for comparing applicants.
// (The tables are created by migrations/0019_round39.sql.)

func init() { modules = append(modules, (*App).registerCrewPath) }

const crewpathHM = `^([01]\d|2[0-3]):[0-5]\d$`

// crewpathJSON is JSON.stringify(v) (no HTML escaping).
func crewpathJSON(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimSuffix(buf.String(), "\n")
}

func (c *C) crewpathUser(id any) (store.Row, error) {
	if id == nil {
		return nil, nil
	}
	return c.One(`SELECT id, name, role, active FROM users WHERE id = ?`, id)
}

// crewpathName is nameOf(id): the user's name, or null.
func (c *C) crewpathName(id any) (any, error) {
	if !truthy(id) {
		return nil, nil
	}
	u, err := c.crewpathUser(id)
	if err != nil || u == nil {
		return nil, err
	}
	return orNil(u["name"]), nil
}

/* ---------- referral bonuses: the hire hook (called from teamcycle.go inside the hire) ---------- */

func (c *C) crewpathHireHook(a store.Row, uid int64) error {
	cents := c.checkaddsSetting("staff_referral_bonus_cents")
	if cents == 0 || !truthy(a["referred_by"]) {
		return nil
	}
	today := opsToday(c)
	days := c.checkaddsSetting("staff_referral_days")
	if days == 0 {
		days = 90
	}
	_, err := c.Run(`INSERT OR IGNORE INTO referral_bonuses (applicant_id, referrer_id, hire_id, hired_on, due_on, cents) VALUES (?,?,?,?,?,?)`,
		a["id"], a["referred_by"], uid, today, addDays(today, int(days)), cents)
	return err
}

/* ---------- pay advances ---------- */

func (c *C) crewpathPaid(id any) (int64, error) {
	return c.N(`SELECT COALESCE(SUM(cents),0)::bigint c FROM advance_repayments WHERE advance_id = ?`, id)
}

func crewpathInstallment(a store.Row) int64 {
	return int64(math.Ceil(float64(i64(a["amount_cents"])) / float64(i64(a["periods"]))))
}

func (c *C) crewpathAdvView(a store.Row) (M, error) {
	paid, err := c.crewpathPaid(a["id"])
	if err != nil {
		return nil, err
	}
	name, err := c.crewpathName(a["user_id"])
	if err != nil {
		return nil, err
	}
	givenBy, err := c.crewpathName(a["given_by"])
	if err != nil {
		return nil, err
	}
	reps, err := c.All(`SELECT id, cents, period_from, period_to, note, at FROM advance_repayments WHERE advance_id = ? ORDER BY id`, a["id"])
	if err != nil {
		return nil, err
	}
	return M{"id": a["id"], "userId": a["user_id"], "name": name, "amountCents": a["amount_cents"], "paidCents": paid, "balanceCents": i64(a["amount_cents"]) - paid,
		"installmentCents": crewpathInstallment(a), "periods": a["periods"], "reason": a["reason"], "givenOn": a["given_on"], "givenBy": givenBy,
		"fromDrawer": truthy(a["from_drawer"]), "status": a["status"], "closedNote": a["closed_note"], "closedAt": a["closed_at"], "repayments": reps}, nil
}

func (c *C) crewpathAdvance(id any) (store.Row, error) {
	a, err := c.One(`SELECT * FROM pay_advances WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, notFound("Not found")
	}
	return a, nil
}

func (c *C) crewpathAdvViews(q string, args ...any) ([]M, error) {
	rows, err := c.All(q, args...)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		v, err := c.crewpathAdvView(r)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func (c *C) crewpathRepay(a store.Row, cents int64, from, to any, note string) error {
	if _, err := c.Run(`INSERT INTO advance_repayments (advance_id, cents, period_from, period_to, note, user_id, at) VALUES (?,?,?,?,?,?,?)`,
		a["id"], cents, from, to, note, c.U.ID, store.Now()); err != nil {
		return err
	}
	paid, err := c.crewpathPaid(a["id"])
	if err != nil {
		return err
	}
	if paid >= i64(a["amount_cents"]) {
		_, err = c.Run(`UPDATE pay_advances SET status = 'repaid', closed_at = ? WHERE id = ?`, store.Now(), a["id"])
	}
	return err
}

// crewpathSayWhy parses { note: z.string({ error: 'Say why' }).trim().min(1, 'Say why').max(120) }: every problem with
// the note reads "note: Say why".
func (c *C) crewpathSayWhy() (string, error) {
	raw := c.Raw()
	if _, ok := raw.(map[string]any); !ok && raw != nil {
		_, err := c.Body(valid.Ordered("note", valid.String()))
		if err != nil {
			return "", err
		}
	}
	b, err := valid.Obj(valid.Ordered("note", valid.String().Trim().Min(1).Max(120)), raw)
	if err != nil {
		return "", bad("note: Say why")
	}
	return str(b["note"]), nil
}

/* ---------- staff referral bonuses ---------- */

func (c *C) crewpathBonusView(r store.Row) (M, error) {
	hire, err := c.crewpathUser(r["hire_id"])
	if err != nil {
		return nil, err
	}
	today := opsToday(c)
	state := str(r["status"])
	if state == "pending" {
		switch {
		case hire == nil || !truthy(hire["active"]):
			state = "lost"
		case str(r["due_on"]) <= today:
			state = "due"
		default:
			state = "waiting"
		}
	}
	var daysLeft any
	if state == "waiting" {
		daysLeft = backroomDayDiff(today, str(r["due_on"]))
	}
	referrer, err := c.crewpathName(r["referrer_id"])
	if err != nil {
		return nil, err
	}
	hireName := any("?")
	if hire != nil && truthy(hire["name"]) {
		hireName = hire["name"]
	}
	return M{"id": r["id"], "applicantId": r["applicant_id"], "referrerId": r["referrer_id"], "referrer": referrer, "hireId": r["hire_id"], "hire": hireName,
		"hiredOn": r["hired_on"], "dueOn": r["due_on"], "daysLeft": daysLeft, "cents": r["cents"], "status": state, "note": r["note"], "periodTo": r["period_to"],
		"closedAt": r["closed_at"]}, nil
}

func (c *C) crewpathBonus() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	r, err := c.One(`SELECT * FROM referral_bonuses WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	return r, nil
}

/* ---------- pay adjustments for a payroll run ---------- */

type crewpathPerson struct {
	uid               int64
	name              any
	deduct, bonus     int64
	advances, bonuses []M
}

func (c *C) crewpathAdjustments(to string) ([]*crewpathPerson, error) {
	order := []*crewpathPerson{}
	by := map[int64]*crewpathPerson{}
	get := func(uid int64) (*crewpathPerson, error) {
		if p := by[uid]; p != nil {
			return p, nil
		}
		name, err := c.crewpathName(uid)
		if err != nil {
			return nil, err
		}
		p := &crewpathPerson{uid: uid, name: name, advances: []M{}, bonuses: []M{}}
		by[uid] = p
		order = append(order, p)
		return p, nil
	}
	advs, err := c.All(`SELECT * FROM pay_advances WHERE status = 'open' ORDER BY id`)
	if err != nil {
		return nil, err
	}
	for _, a := range advs {
		paid, err := c.crewpathPaid(a["id"])
		if err != nil {
			return nil, err
		}
		bal := i64(a["amount_cents"]) - paid
		take := crewpathInstallment(a)
		if bal < take {
			take = bal
		}
		done, err := c.One(`SELECT 1 x FROM advance_repayments WHERE advance_id = ? AND period_to = ?`, a["id"], to)
		if err != nil {
			return nil, err
		}
		if done != nil {
			continue
		}
		p, err := get(i64(a["user_id"]))
		if err != nil {
			return nil, err
		}
		p.deduct += take
		p.advances = append(p.advances, M{"id": a["id"], "cents": take, "balanceCents": bal})
	}
	bons, err := c.All(`SELECT * FROM referral_bonuses WHERE status = 'pending' AND due_on <= ? ORDER BY id`, to)
	if err != nil {
		return nil, err
	}
	for _, r := range bons {
		v, err := c.crewpathBonusView(r)
		if err != nil {
			return nil, err
		}
		if v["status"] != "due" {
			continue
		}
		p, err := get(i64(r["referrer_id"]))
		if err != nil {
			return nil, err
		}
		p.bonus += i64(r["cents"])
		p.bonuses = append(p.bonuses, M{"id": r["id"], "cents": r["cents"], "hire": v["hire"]})
	}
	sort.SliceStable(order, func(i, j int) bool { return sectionCmp(str(order[i].name), str(order[j].name)) < 0 })
	return order, nil
}

func crewpathPeopleJSON(ps []*crewpathPerson) ([]M, int64, int64) {
	out := []M{}
	var d, b int64
	for _, p := range ps {
		out = append(out, M{"userId": p.uid, "name": p.name, "deductCents": p.deduct, "bonusCents": p.bonus, "advances": p.advances, "bonuses": p.bonuses})
		d += p.deduct
		b += p.bonus
	}
	return out, d, b
}

/* ---------- trainee shadow shifts ---------- */

func (c *C) crewpathRequiredFor(role string) ([]store.Row, error) {
	rows, err := c.All(`SELECT id, title, roles FROM training_modules WHERE active = 1 AND required = 1 ORDER BY sort, id`)
	if err != nil {
		return nil, err
	}
	out := []store.Row{}
	for _, m := range rows {
		if role == "owner" {
			out = append(out, m)
			continue
		}
		roles := []any{}
		_ = json.Unmarshal([]byte(str(m["roles"])), &roles)
		for _, r := range roles {
			if r == role {
				out = append(out, m)
				break
			}
		}
	}
	return out, nil
}

func (c *C) crewpathPlanView(p store.Row) (M, error) {
	t, err := c.crewpathUser(p["trainee_id"])
	if err != nil {
		return nil, err
	}
	tName, tRole := any("?"), "staff"
	if t != nil {
		tName, tRole = t["name"], str(t["role"])
	}
	srows, err := c.All(`SELECT * FROM shadow_shifts WHERE plan_id = ? ORDER BY day, start_local, id`, p["id"])
	if err != nil {
		return nil, err
	}
	shifts := []M{}
	done := int64(0)
	var rSum, rN int64
	for _, s := range srows {
		trainer, err := c.crewpathName(s["trainer_id"])
		if err != nil {
			return nil, err
		}
		doneBy, err := c.crewpathName(s["done_by"])
		if err != nil {
			return nil, err
		}
		var skills any = []any{}
		_ = json.Unmarshal([]byte(str(s["skills"])), &skills)
		isDone := truthy(s["done_at"])
		if isDone {
			done++
		}
		if truthy(s["rating"]) {
			rSum += i64(s["rating"])
			rN++
		}
		shifts = append(shifts, M{"id": s["id"], "day": s["day"], "start": s["start_local"], "end": s["end_local"], "trainerId": s["trainer_id"], "trainer": trainer,
			"rating": s["rating"], "notes": s["notes"], "skills": skills, "done": isDone, "doneAt": s["done_at"], "doneBy": doneBy})
	}
	req, err := c.crewpathRequiredFor(tRole)
	if err != nil {
		return nil, err
	}
	srs, err := c.All(`SELECT module_id FROM training_progress WHERE user_id = ? AND signed_at IS NOT NULL`, p["trainee_id"])
	if err != nil {
		return nil, err
	}
	signed := map[int64]bool{}
	for _, r := range srs {
		signed[i64(r["module_id"])] = true
	}
	missing := []M{}
	for _, m := range req {
		if !signed[i64(m["id"])] {
			missing = append(missing, M{"id": m["id"], "title": m["title"]})
		}
	}
	trainer, err := c.crewpathName(p["trainer_id"])
	if err != nil {
		return nil, err
	}
	clearedBy, err := c.crewpathName(p["cleared_by"])
	if err != nil {
		return nil, err
	}
	var avg any
	if rN > 0 {
		avg = ledgerR1(float64(rSum) / float64(rN))
	}
	return M{"id": p["id"], "traineeId": p["trainee_id"], "trainee": tName, "role": tRole, "trainerId": p["trainer_id"], "trainer": trainer,
		"shiftsNeeded": p["shifts_needed"], "shiftsDone": done, "note": p["note"], "clearedAt": p["cleared_at"], "clearedBy": clearedBy, "at": p["at"], "shifts": shifts,
		"training": M{"required": len(req), "signed": len(req) - len(missing), "missing": missing}, "avgRating": avg,
		"ready": !truthy(p["cleared_at"]) && done >= i64(p["shifts_needed"]) && len(missing) == 0}, nil
}

func (c *C) crewpathPlanViews(q string, args ...any) ([]M, error) {
	rows, err := c.All(q, args...)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		v, err := c.crewpathPlanView(r)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func (c *C) crewpathPlan(id any) (store.Row, error) {
	p, err := c.One(`SELECT * FROM shadow_plans WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, notFound("Not found")
	}
	return p, nil
}

func (c *C) crewpathShift() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	s, err := c.One(`SELECT * FROM shadow_shifts WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if s == nil {
		return nil, notFound("Not found")
	}
	return s, nil
}

func (c *C) crewpathActiveUser(id any, msg string) (store.Row, error) {
	u, err := c.crewpathUser(id)
	if err != nil {
		return nil, err
	}
	if u == nil || !truthy(u["active"]) {
		return nil, bad(msg)
	}
	return u, nil
}

func (c *C) crewpathModules() ([]M, error) {
	rows, err := c.All(`SELECT id, title, required FROM training_modules WHERE active = 1 ORDER BY sort, id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, m := range rows {
		out = append(out, M{"id": m["id"], "title": m["title"], "required": truthy(m["required"])})
	}
	return out, nil
}

/* ---------- interview scorecards ---------- */

func (c *C) crewpathKitView(k store.Row) (M, error) {
	qs := []any{}
	_ = json.Unmarshal([]byte(str(k["questions"])), &qs)
	n, err := c.N(`SELECT COUNT(*) c FROM interview_scores WHERE kit_id = ?`, k["id"])
	if err != nil {
		return nil, err
	}
	return M{"id": k["id"], "position": k["position"], "questions": qs, "active": truthy(k["active"]), "uses": n}, nil
}

func (c *C) crewpathKitViews(q string, args ...any) ([]M, error) {
	rows, err := c.All(q, args...)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		v, err := c.crewpathKitView(r)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func (c *C) crewpathKit(id any) (store.Row, error) {
	k, err := c.One(`SELECT * FROM interview_kits WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if k == nil {
		return nil, notFound("Not found")
	}
	return k, nil
}

func crewpathKitFields() []any {
	return []any{"position", valid.String().Trim().MinMsg(1, "Name the job").Max(40),
		"questions", valid.Array(valid.String().Trim().MinMsg(1, "Write the question").Max(200)).MinMsg(1, "Add a question").MaxMsg(12, "At most 12 questions")}
}

func crewpathQuestionCount(k store.Row) int {
	qs := []any{}
	_ = json.Unmarshal([]byte(str(k["questions"])), &qs)
	return len(qs)
}

func (c *C) crewpathCards(aid any) ([]M, error) {
	rows, err := c.All(`SELECT s.*, u.name, k.position, k.questions FROM interview_scores s JOIN interview_kits k ON k.id = s.kit_id LEFT JOIN users u ON u.id = s.user_id WHERE s.applicant_id = ? ORDER BY s.at, s.id`, aid)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, s := range rows {
		qs := []any{}
		_ = json.Unmarshal([]byte(str(s["questions"])), &qs)
		ans := []map[string]any{}
		_ = json.Unmarshal([]byte(str(s["answers"])), &ans)
		answers := []M{}
		for i, q := range qs {
			var score any
			note := any("")
			if i < len(ans) && ans[i] != nil {
				if v, ok := ans[i]["score"]; ok && v != nil {
					score = v
				}
				if truthy(ans[i]["note"]) {
					note = ans[i]["note"]
				}
			}
			answers = append(answers, M{"question": q, "score": score, "note": note})
		}
		out = append(out, M{"id": s["id"], "kitId": s["kit_id"], "position": s["position"], "userId": s["user_id"], "by": s["name"], "pct": s["pct"], "at": s["at"], "answers": answers})
	}
	return out, nil
}

func (c *C) crewpathApplicant(id any) (store.Row, error) {
	a, err := c.One(`SELECT * FROM applicants WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, notFound("Not found")
	}
	return a, nil
}

/* ---------- registration ---------- */

func (a *App) registerCrewPath(rt *router) {
	/* ================= pay advances ================= */
	rt.staff("GET /pay-advances", "owner", func(c *C) error {
		since := addDays(opsToday(c), -180)
		open, err := c.crewpathAdvViews(`SELECT * FROM pay_advances WHERE status = 'open' ORDER BY given_on, id`)
		if err != nil {
			return err
		}
		closed, err := c.crewpathAdvViews(`SELECT * FROM pay_advances WHERE status <> 'open' AND given_on >= ? ORDER BY closed_at DESC NULLS LAST, id DESC`, since)
		if err != nil {
			return err
		}
		return c.JSON(M{"maxCents": c.checkaddsSetting("pay_advance_max_cents"), "open": open, "closed": closed})
	})
	rt.staff("POST /pay-advances", "owner", func(c *C) error {
		max := c.checkaddsSetting("pay_advance_max_cents")
		if max == 0 {
			return conflict("Pay advances are off. Set the most you will advance in Settings.")
		}
		b, err := c.Body(valid.Ordered("userId", valid.Int(), "amountCents", valid.Int().Min(100).Max(10_000_000), "periods", valid.Int().Min(1).Max(6).Default(1),
			"reason", valid.String().Trim().Max(120).Default(""), "fromDrawer", valid.Bool().Default(false)))
		if err != nil {
			return err
		}
		u, err := c.crewpathUser(b["userId"])
		if err != nil {
			return err
		}
		if u == nil || !truthy(u["active"]) {
			return bad("Pick someone on the team")
		}
		amount := i64(b["amountCents"])
		if amount > max {
			return bad("The most is " + backroomMoney(max))
		}
		open, err := c.One(`SELECT 1 x FROM pay_advances WHERE user_id = ? AND status = 'open'`, u["id"])
		if err != nil {
			return err
		}
		if open != nil {
			return conflict("They are still paying back an advance")
		}
		fromDrawer := b["fromDrawer"] == true
		var cs store.Row
		if fromDrawer {
			if cs, err = c.One(`SELECT id FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1`); err != nil {
				return err
			}
			if cs == nil {
				return conflict("Open the drawer first")
			}
		}
		at := store.Now()
		fd := int64(0)
		if fromDrawer {
			fd = 1
		}
		r, err := c.Run(`INSERT INTO pay_advances (user_id, amount_cents, periods, reason, given_on, from_drawer, given_by, at) VALUES (?,?,?,?,?,?,?,?)`,
			u["id"], amount, b["periods"], b["reason"], opsToday(c), fd, c.U.ID, at)
		if err != nil {
			return err
		}
		if cs != nil {
			if _, err := c.Run(`INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES (?, 'out', ?, ?, ?, ?)`, cs["id"], amount,
				"Pay advance: "+str(u["name"]), c.U.ID, at); err != nil {
				return err
			}
		}
		if err := c.Audit("pay.advance", fmt.Sprintf("%s %s over %d", str(u["name"]), backroomMoney(amount), i64(b["periods"]))); err != nil {
			return err
		}
		c.Notify("payroll")
		if cs != nil {
			c.Notify("cash")
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /pay-advances/{id}/repay", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		adv, err := c.crewpathAdvance(id)
		if err != nil {
			return err
		}
		if str(adv["status"]) != "open" {
			return conflict("This advance is closed")
		}
		b, err := c.Body(valid.Ordered("cents", valid.Int().Min(1).Max(10_000_000), "note", valid.String().Trim().Max(120).Default("")))
		if err != nil {
			return err
		}
		paid, err := c.crewpathPaid(adv["id"])
		if err != nil {
			return err
		}
		bal := i64(adv["amount_cents"]) - paid
		if i64(b["cents"]) > bal {
			return bad("Only " + backroomMoney(bal) + " is left")
		}
		note := str(b["note"])
		if note == "" {
			note = "Paid back"
		}
		if err := c.crewpathRepay(adv, i64(b["cents"]), nil, nil, note); err != nil {
			return err
		}
		c.Notify("payroll")
		adv, err = c.crewpathAdvance(adv["id"])
		if err != nil {
			return err
		}
		v, err := c.crewpathAdvView(adv)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /pay-advances/{id}/forgive", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		adv, err := c.crewpathAdvance(id)
		if err != nil {
			return err
		}
		if str(adv["status"]) != "open" {
			return conflict("This advance is closed")
		}
		note, err := c.crewpathSayWhy()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE pay_advances SET status = 'forgiven', closed_note = ?, closed_at = ? WHERE id = ?`, note, store.Now(), adv["id"]); err != nil {
			return err
		}
		name, err := c.crewpathName(adv["user_id"])
		if err != nil {
			return err
		}
		paid, err := c.crewpathPaid(adv["id"])
		if err != nil {
			return err
		}
		nm := "null"
		if name != nil {
			nm = str(name)
		}
		if err := c.Audit("pay.advance_forgive", fmt.Sprintf("%s %s: %s", nm, backroomMoney(i64(adv["amount_cents"])-paid), note)); err != nil {
			return err
		}
		c.Notify("payroll")
		return c.OK()
	})
	rt.staff("DELETE /pay-advances/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		adv, err := c.crewpathAdvance(id)
		if err != nil {
			return err
		}
		paid, err := c.crewpathPaid(adv["id"])
		if err != nil {
			return err
		}
		if paid > 0 {
			return conflict("Some of it was paid back. Keep the record.")
		}
		if truthy(adv["from_drawer"]) {
			return conflict("It came out of the drawer. Forgive it instead.")
		}
		if _, err := c.Run(`DELETE FROM pay_advances WHERE id = ?`, adv["id"]); err != nil {
			return err
		}
		c.Notify("payroll")
		return c.OK()
	})
	rt.staff("GET /me/pay-advances", "staff", func(c *C) error {
		list, err := c.crewpathAdvViews(`SELECT * FROM pay_advances WHERE user_id = ? ORDER BY id DESC LIMIT 10`, c.U.ID)
		if err != nil {
			return err
		}
		out := []M{}
		for _, v := range list {
			out = append(out, M{"id": v["id"], "amountCents": v["amountCents"], "paidCents": v["paidCents"], "balanceCents": v["balanceCents"],
				"installmentCents": v["installmentCents"], "givenOn": v["givenOn"], "status": v["status"]})
		}
		return c.JSON(out)
	})

	/* ================= staff referral bonuses ================= */
	rt.staff("GET /referral-bonuses", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM referral_bonuses WHERE status = 'pending' OR closed_at >= ? ORDER BY due_on, id`, addDays(opsToday(c), -365)+" 00:00:00")
		if err != nil {
			return err
		}
		list := []M{}
		var due, waiting, paid int64
		for _, r := range rows {
			v, err := c.crewpathBonusView(r)
			if err != nil {
				return err
			}
			list = append(list, v)
			switch v["status"] {
			case "due":
				due += i64(v["cents"])
			case "waiting":
				waiting += i64(v["cents"])
			case "paid":
				paid += i64(v["cents"])
			}
		}
		days := c.checkaddsSetting("staff_referral_days")
		if days == 0 {
			days = 90
		}
		return c.JSON(M{"bonusCents": c.checkaddsSetting("staff_referral_bonus_cents"), "afterDays": days, "bonuses": list,
			"totals": M{"due": due, "waiting": waiting, "paid": paid}})
	})
	rt.staff("POST /referral-bonuses/{id}/paid", "owner", func(c *C) error {
		r, err := c.crewpathBonus()
		if err != nil {
			return err
		}
		v, err := c.crewpathBonusView(r)
		if err != nil {
			return err
		}
		if v["status"] != "due" {
			if v["status"] == "waiting" {
				return conflict("It is due on " + str(r["due_on"]))
			}
			return conflict("This bonus is closed")
		}
		b, err := c.Body(valid.Ordered("note", valid.String().Trim().Max(120).Default("")))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE referral_bonuses SET status = 'paid', note = ?, closed_at = ?, closed_by = ? WHERE id = ?`, b["note"], store.Now(), c.U.ID, r["id"]); err != nil {
			return err
		}
		ref := "null"
		if v["referrer"] != nil {
			ref = str(v["referrer"])
		}
		if err := c.Audit("pay.referral_bonus", fmt.Sprintf("%s for %s %s", ref, str(v["hire"]), backroomMoney(i64(r["cents"])))); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Referral bonus",
			"body": fmt.Sprintf("Your %s bonus for referring %s is on its way. Thank you!", backroomMoney(i64(r["cents"])), str(v["hire"])), "tag": "team", "url": "/my-shifts"},
			i64(r["referrer_id"]))
		c.Notify("payroll")
		return c.OK()
	})
	rt.staff("POST /referral-bonuses/{id}/void", "owner", func(c *C) error {
		r, err := c.crewpathBonus()
		if err != nil {
			return err
		}
		if str(r["status"]) != "pending" {
			return conflict("This bonus is closed")
		}
		note, err := c.crewpathSayWhy()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE referral_bonuses SET status = 'void', note = ?, closed_at = ?, closed_by = ? WHERE id = ?`, note, store.Now(), c.U.ID, r["id"]); err != nil {
			return err
		}
		c.Notify("payroll")
		return c.OK()
	})
	rt.staff("GET /me/referrals", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM referral_bonuses WHERE referrer_id = ? ORDER BY id DESC LIMIT 20`, c.U.ID)
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			v, err := c.crewpathBonusView(r)
			if err != nil {
				return err
			}
			out = append(out, M{"id": v["id"], "hire": v["hire"], "hiredOn": v["hiredOn"], "dueOn": v["dueOn"], "daysLeft": v["daysLeft"], "cents": v["cents"], "status": v["status"]})
		}
		return c.JSON(out)
	})

	/* ================= pay adjustments for a payroll run ================= */
	rt.staff("GET /pay-adjustments", "owner", func(c *C) error {
		to, ok := sectionQDay(c, "to")
		if !ok {
			to = opsToday(c)
		}
		from, ok := sectionQDay(c, "from")
		if !ok || from > to {
			from = addDays(to, -13)
		}
		ps, err := c.crewpathAdjustments(to)
		if err != nil {
			return err
		}
		people, d, b := crewpathPeopleJSON(ps)
		return c.JSON(M{"from": from, "to": to, "people": people, "totals": M{"deductCents": d, "bonusCents": b}})
	})
	rt.staff("POST /pay-adjustments/record", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("from", safetyDayField("Pick the pay period"), "to", safetyDayField("Pick the pay period")))
		if err != nil {
			return err
		}
		from, to := str(b["from"]), str(b["to"])
		if to < from {
			return bad("The end date is before the start date")
		}
		if err := c.assertOpenRange(from, to); err != nil { // round 62: closed months
			return err
		}
		ps, err := c.crewpathAdjustments(to)
		if err != nil {
			return err
		}
		var advances, bonuses int64
		for _, p := range ps {
			for _, x := range p.advances {
				adv, err := c.crewpathAdvance(x["id"])
				if err != nil {
					return err
				}
				if err := c.crewpathRepay(adv, i64(x["cents"]), from, to, "Payroll"); err != nil {
					return err
				}
				advances++
			}
			for _, x := range p.bonuses {
				if _, err := c.Run(`UPDATE referral_bonuses SET status = 'paid', period_to = ?, note = 'Payroll', closed_at = ?, closed_by = ? WHERE id = ?`, to, store.Now(), c.U.ID, x["id"]); err != nil {
					return err
				}
				bonuses++
			}
		}
		if advances == 0 && bonuses == 0 {
			return conflict("Nothing to record for this pay period")
		}
		if err := c.Audit("pay.adjustments", fmt.Sprintf("%s..%s: %d repayments, %d bonuses", from, to, advances, bonuses)); err != nil {
			return err
		}
		c.Notify("payroll")
		return c.JSON(M{"advances": advances, "bonuses": bonuses})
	})

	/* ================= trainee shadow shifts ================= */
	rt.staff("GET /shadow-plans", "manager", func(c *C) error {
		since := addDays(opsToday(c), -90) + " 00:00:00"
		open, err := c.crewpathPlanViews(`SELECT * FROM shadow_plans WHERE cleared_at IS NULL ORDER BY at, id`)
		if err != nil {
			return err
		}
		cleared, err := c.crewpathPlanViews(`SELECT * FROM shadow_plans WHERE cleared_at >= ? ORDER BY cleared_at DESC, id DESC`, since)
		if err != nil {
			return err
		}
		mods, err := c.crewpathModules()
		if err != nil {
			return err
		}
		return c.JSON(M{"open": open, "cleared": cleared, "modules": mods})
	})
	rt.staff("POST /shadow-plans", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("traineeId", valid.Int(), "trainerId", valid.Int(), "shiftsNeeded", valid.Int().Min(1).Max(10).Default(3),
			"note", valid.String().Trim().Max(300).Default("")))
		if err != nil {
			return err
		}
		t, err := c.crewpathActiveUser(b["traineeId"], "Pick the new person")
		if err != nil {
			return err
		}
		if _, err := c.crewpathActiveUser(b["trainerId"], "Pick a trainer"); err != nil {
			return err
		}
		if i64(b["traineeId"]) == i64(b["trainerId"]) {
			return bad("Pick someone else to train them")
		}
		if str(t["role"]) == "owner" {
			return bad("Owners do not need shadow shifts")
		}
		open, err := c.One(`SELECT 1 x FROM shadow_plans WHERE trainee_id = ? AND cleared_at IS NULL`, t["id"])
		if err != nil {
			return err
		}
		if open != nil {
			return conflict("They already have shadow shifts going")
		}
		r, err := c.Run(`INSERT INTO shadow_plans (trainee_id, trainer_id, shifts_needed, note, created_by, at) VALUES (?,?,?,?,?,?)`, t["id"], b["trainerId"], b["shiftsNeeded"],
			b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		trainer, err := c.crewpathName(b["trainerId"])
		if err != nil {
			return err
		}
		tn := "null"
		if trainer != nil {
			tn = str(trainer)
		}
		if err := c.Audit("training.shadow_plan", fmt.Sprintf("%s with %s (%d)", str(t["name"]), tn, i64(b["shiftsNeeded"]))); err != nil {
			return err
		}
		c.Notify("training")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /shadow-plans/{id}/shifts", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.crewpathPlan(id)
		if err != nil {
			return err
		}
		if truthy(p["cleared_at"]) {
			return conflict("They are already cleared")
		}
		b, err := c.Body(valid.Ordered("day", safetyDayField("Pick the day"), "start", valid.String().RegexMsg(crewpathHM, "Pick the start time"),
			"end", valid.String().RegexMsg(crewpathHM, "Pick the end time"), "trainerId", valid.Int().Nullable().Optional()))
		if err != nil {
			return err
		}
		day, start, end := str(b["day"]), str(b["start"]), str(b["end"])
		if day < opsToday(c) {
			return bad("That day is in the past")
		}
		if end <= start {
			return bad("The shift ends before it starts")
		}
		trainerID := i64(b["trainerId"])
		if trainerID == 0 {
			trainerID = i64(p["trainer_id"])
		}
		tr, err := c.crewpathActiveUser(trainerID, "Pick a trainer")
		if err != nil {
			return err
		}
		if trainerID == i64(p["trainee_id"]) {
			return bad("Pick someone else to train them")
		}
		dup, err := c.One(`SELECT 1 x FROM shadow_shifts WHERE plan_id = ? AND day = ?`, p["id"], day)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("There is already a shadow shift that day")
		}
		sr, err := c.Run(`INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?,?,?,?)`, p["trainee_id"], day+" "+start, day+" "+end, "Shadow: "+str(tr["name"]))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO shadow_shifts (plan_id, day, start_local, end_local, trainer_id, schedule_id) VALUES (?,?,?,?,?,?)`, p["id"], day, start, end, trainerID, sr.LastID)
		if err != nil {
			return err
		}
		trainee, err := c.crewpathName(p["trainee_id"])
		if err != nil {
			return err
		}
		tn := "null"
		if trainee != nil {
			tn = str(trainee)
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "You are training someone",
			"body": fmt.Sprintf("%s shadows you on %s from %s.", tn, day, start), "tag": "training", "url": "/shadow-shifts"}, trainerID)
		c.Notify("shifts")
		c.Notify("training")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /shadow-shifts/{id}/review", "staff", func(c *C) error {
		s, err := c.crewpathShift()
		if err != nil {
			return err
		}
		p, err := c.crewpathPlan(s["plan_id"])
		if err != nil {
			return err
		}
		if !checkaddsIsMgr(c.U.Role) && c.U.ID != i64(s["trainer_id"]) {
			return forbidden("Only their trainer or a manager can sign this")
		}
		if c.U.ID == i64(p["trainee_id"]) {
			return forbidden("Someone else has to sign your shadow shift")
		}
		if truthy(p["cleared_at"]) {
			return conflict("They are already cleared")
		}
		if str(s["day"]) > opsToday(c) {
			return conflict("Sign it after the shift")
		}
		b, err := c.Body(valid.Ordered("rating", valid.Int().Min(1).Max(5), "notes", valid.String().Trim().Max(500).Default(""),
			"skills", valid.Array(valid.Int()).Max(50).Default([]any{})))
		if err != nil {
			return err
		}
		seen := map[int64]bool{}
		skills := []int64{}
		for _, x := range b["skills"].([]any) {
			n := i64(x)
			if !seen[n] {
				seen[n] = true
				skills = append(skills, n)
			}
		}
		for _, m := range skills {
			ok, err := c.One(`SELECT 1 x FROM training_modules WHERE id = ? AND active = 1`, m)
			if err != nil {
				return err
			}
			if ok == nil {
				return bad("Pick skills from the training list")
			}
		}
		if _, err := c.Run(`UPDATE shadow_shifts SET rating = ?, notes = ?, skills = ?, done_at = ?, done_by = ? WHERE id = ?`, b["rating"], b["notes"], crewpathJSON(skills),
			store.Now(), c.U.ID, s["id"]); err != nil {
			return err
		}
		for _, m := range skills {
			if _, err := c.Run(`INSERT INTO training_progress (user_id, module_id, read_at, signed_by, signed_at) VALUES (?, ?, datetime('now'), ?, datetime('now')) ON CONFLICT(user_id, module_id) DO UPDATE SET signed_by = excluded.signed_by, signed_at = excluded.signed_at`,
				p["trainee_id"], m, c.U.ID); err != nil {
				return err
			}
		}
		trainee, err := c.crewpathName(p["trainee_id"])
		if err != nil {
			return err
		}
		tn := "null"
		if trainee != nil {
			tn = str(trainee)
		}
		if err := c.Audit("training.shadow_review", fmt.Sprintf("%s %s: %d/5, %d skills", tn, str(s["day"]), i64(b["rating"]), len(skills))); err != nil {
			return err
		}
		c.Notify("training")
		p, err = c.crewpathPlan(p["id"])
		if err != nil {
			return err
		}
		v, err := c.crewpathPlanView(p)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("DELETE /shadow-shifts/{id}", "manager", func(c *C) error {
		s, err := c.crewpathShift()
		if err != nil {
			return err
		}
		if truthy(s["done_at"]) {
			return conflict("It was signed. Keep the record.")
		}
		if truthy(s["schedule_id"]) {
			if _, err := c.Run(`DELETE FROM schedule WHERE id = ?`, s["schedule_id"]); err != nil {
				return err
			}
		}
		if _, err := c.Run(`DELETE FROM shadow_shifts WHERE id = ?`, s["id"]); err != nil {
			return err
		}
		c.Notify("shifts")
		c.Notify("training")
		return c.OK()
	})
	rt.staff("POST /shadow-plans/{id}/clear", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.crewpathPlan(id)
		if err != nil {
			return err
		}
		if truthy(p["cleared_at"]) {
			return conflict("They are already cleared")
		}
		if c.U.ID == i64(p["trainee_id"]) {
			return forbidden("Someone else has to clear you")
		}
		v, err := c.crewpathPlanView(p)
		if err != nil {
			return err
		}
		need, done := i64(v["shiftsNeeded"]), i64(v["shiftsDone"])
		if done < need {
			s := "s"
			if need-done == 1 {
				s = ""
			}
			return conflict(fmt.Sprintf("%d more signed shadow shift%s first", need-done, s))
		}
		if missing := v["training"].(M)["missing"].([]M); len(missing) > 0 {
			titles := []string{}
			for _, m := range missing {
				titles = append(titles, str(m["title"]))
			}
			return conflict("Still to sign: " + strings.Join(titles, ", "))
		}
		if _, err := c.Run(`UPDATE shadow_plans SET cleared_at = ?, cleared_by = ? WHERE id = ?`, store.Now(), c.U.ID, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("training.cleared", str(v["trainee"])); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "You are cleared to work on your own",
			"body": "Nice work on your training shifts. Welcome to the team!", "tag": "training", "url": "/shadow-shifts"}, i64(p["trainee_id"]))
		c.Notify("training")
		return c.OK()
	})
	rt.staff("DELETE /shadow-plans/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.crewpathPlan(id)
		if err != nil {
			return err
		}
		if truthy(p["cleared_at"]) {
			return conflict("They were cleared. Keep the record.")
		}
		open, err := c.All(`SELECT * FROM shadow_shifts WHERE plan_id = ? AND done_at IS NULL`, p["id"])
		if err != nil {
			return err
		}
		for _, s := range open {
			if truthy(s["schedule_id"]) {
				if _, err := c.Run(`DELETE FROM schedule WHERE id = ?`, s["schedule_id"]); err != nil {
					return err
				}
			}
		}
		if _, err := c.Run(`DELETE FROM shadow_shifts WHERE plan_id = ?`, p["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM shadow_plans WHERE id = ?`, p["id"]); err != nil {
			return err
		}
		c.Notify("shifts")
		c.Notify("training")
		return c.OK()
	})
	rt.staff("GET /me/shadow", "staff", func(c *C) error {
		mine, err := c.One(`SELECT * FROM shadow_plans WHERE trainee_id = ? ORDER BY id DESC LIMIT 1`, c.U.ID)
		if err != nil {
			return err
		}
		var plan any
		if mine != nil {
			if plan, err = c.crewpathPlanView(mine); err != nil {
				return err
			}
		}
		rows, err := c.All(`SELECT s.id, s.day, s.start_local, s.end_local, s.done_at, p.trainee_id FROM shadow_shifts s JOIN shadow_plans p ON p.id = s.plan_id
      WHERE s.trainer_id = ? AND p.cleared_at IS NULL ORDER BY s.day, s.start_local, s.id`, c.U.ID)
		if err != nil {
			return err
		}
		today := opsToday(c)
		training := []M{}
		for _, s := range rows {
			trainee, err := c.crewpathName(s["trainee_id"])
			if err != nil {
				return err
			}
			done := truthy(s["done_at"])
			training = append(training, M{"id": s["id"], "day": s["day"], "start": s["start_local"], "end": s["end_local"], "trainee": trainee, "done": done,
				"canSign": !done && str(s["day"]) <= today})
		}
		mods, err := c.crewpathModules()
		if err != nil {
			return err
		}
		return c.JSON(M{"plan": plan, "training": training, "modules": mods})
	})

	/* ================= interview scorecards ================= */
	rt.staff("GET /interview-kits", "manager", func(c *C) error {
		list, err := c.crewpathKitViews(`SELECT * FROM interview_kits ORDER BY active DESC, position, id`)
		if err != nil {
			return err
		}
		return c.JSON(list)
	})
	rt.staff("POST /interview-kits", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(crewpathKitFields()...))
		if err != nil {
			return err
		}
		pos := str(b["position"])
		dup, err := c.One(`SELECT 1 x FROM interview_kits WHERE active = 1 AND LOWER(position) = LOWER(?)`, pos)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("There is already a scorecard for " + pos)
		}
		r, err := c.Run(`INSERT INTO interview_kits (position, questions, at) VALUES (?,?,?)`, pos, crewpathJSON(b["questions"]), store.Now())
		if err != nil {
			return err
		}
		c.Notify("hiring")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /interview-kits/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		k, err := c.crewpathKit(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered(append(crewpathKitFields(), "active", valid.Bool().Default(true))...))
		if err != nil {
			return err
		}
		qs, _ := b["questions"].([]any)
		used, err := c.One(`SELECT 1 x FROM interview_scores WHERE kit_id = ?`, k["id"])
		if err != nil {
			return err
		}
		if used != nil && crewpathQuestionCount(k) != len(qs) {
			return conflict("It has scores. Keep the same number of questions, or make a new scorecard.")
		}
		pos := str(b["position"])
		active := b["active"] == true
		if active {
			dup, err := c.One(`SELECT 1 x FROM interview_kits WHERE active = 1 AND id <> ? AND LOWER(position) = LOWER(?)`, k["id"], pos)
			if err != nil {
				return err
			}
			if dup != nil {
				return conflict("There is already a scorecard for " + pos)
			}
		}
		act := int64(0)
		if active {
			act = 1
		}
		if _, err := c.Run(`UPDATE interview_kits SET position = ?, questions = ?, active = ? WHERE id = ?`, pos, crewpathJSON(qs), act, k["id"]); err != nil {
			return err
		}
		c.Notify("hiring")
		return c.OK()
	})
	rt.staff("DELETE /interview-kits/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		k, err := c.crewpathKit(id)
		if err != nil {
			return err
		}
		used, err := c.One(`SELECT 1 x FROM interview_scores WHERE kit_id = ?`, k["id"])
		if err != nil {
			return err
		}
		if used != nil {
			return conflict("It has scores. Turn it off instead.")
		}
		if _, err := c.Run(`DELETE FROM interview_kits WHERE id = ?`, k["id"]); err != nil {
			return err
		}
		c.Notify("hiring")
		return c.OK()
	})
	rt.staff("GET /applicants/{id}/scorecards", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ap, err := c.crewpathApplicant(id)
		if err != nil {
			return err
		}
		cards, err := c.crewpathCards(ap["id"])
		if err != nil {
			return err
		}
		kits, err := c.crewpathKitViews(`SELECT * FROM interview_kits WHERE active = 1 ORDER BY position, id`)
		if err != nil {
			return err
		}
		var suggested any
		for _, k := range kits {
			if strings.ToLower(str(k["position"])) == strings.ToLower(str(ap["position"])) {
				suggested = k["id"]
				break
			}
		}
		var avg any
		if len(cards) > 0 {
			sum := 0.0
			for _, cd := range cards {
				sum += f64(cd["pct"])
			}
			avg = ledgerR1(sum / float64(len(cards)))
		}
		return c.JSON(M{"kits": kits, "suggestedKitId": suggested, "cards": cards, "avgPct": avg})
	})
	rt.staff("POST /applicants/{id}/scorecards", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ap, err := c.crewpathApplicant(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("kitId", valid.Int(), "answers", valid.Array(valid.Ordered("score", valid.Int().Min(1).Max(5),
			"note", valid.String().Trim().Max(200).Default(""))).Max(12)))
		if err != nil {
			return err
		}
		k, err := c.crewpathKit(b["kitId"])
		if err != nil {
			return err
		}
		if !truthy(k["active"]) {
			return conflict("That scorecard is off")
		}
		n := crewpathQuestionCount(k)
		answers, _ := b["answers"].([]any)
		if len(answers) != n {
			return bad("Score every question")
		}
		var sum int64
		stored := []M{}
		for _, x := range answers {
			m := x.(valid.M)
			sum += i64(m["score"])
			stored = append(stored, M{"score": i64(m["score"]), "note": m["note"]})
		}
		pct := ledgerR1(float64(sum*100) / float64(n*5))
		at := store.Now()
		if _, err := c.Run(`INSERT INTO interview_scores (applicant_id, kit_id, user_id, answers, pct, at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(applicant_id, kit_id, user_id) DO UPDATE SET answers = excluded.answers, pct = excluded.pct, at = excluded.at`, ap["id"], k["id"], c.U.ID, crewpathJSON(stored), pct, at); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE applicants SET updated_at = ? WHERE id = ?`, store.Now(), ap["id"]); err != nil {
			return err
		}
		c.Notify("hiring")
		return c.JSON(M{"pct": pct})
	})
	rt.staff("GET /interview-compare", "manager", func(c *C) error {
		pos := ""
		if qs := c.R.URL.Query()["position"]; len(qs) > 0 {
			pos = strings.Join(qs, ",")
		}
		pos = strings.TrimSpace(pos)
		if u := utf16.Encode([]rune(pos)); len(u) > 40 {
			pos = string(utf16.Decode(u[:40]))
		}
		rows, err := c.All(`SELECT a.id, a.name, a.position, a.stage, a.rating, AVG(s.pct) avg, COUNT(s.id) n FROM applicants a JOIN interview_scores s ON s.applicant_id = a.id
      WHERE (? = '' OR LOWER(a.position) = LOWER(?)) GROUP BY a.id, a.name, a.position, a.stage, a.rating`, pos, pos)
		if err != nil {
			return err
		}
		list := []M{}
		for _, r := range rows {
			list = append(list, M{"id": r["id"], "name": r["name"], "position": r["position"], "stage": r["stage"], "rating": r["rating"], "avgPct": ledgerR1(f64(r["avg"])),
				"cards": i64(r["n"])})
		}
		sort.SliceStable(list, func(i, j int) bool {
			a, b := list[i]["avgPct"].(float64), list[j]["avgPct"].(float64)
			if a != b {
				return a > b
			}
			return sectionCmp(str(list[i]["name"]), str(list[j]["name"])) < 0
		})
		return c.JSON(M{"position": pos, "applicants": list})
	})
}
