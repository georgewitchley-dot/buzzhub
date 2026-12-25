package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of copyweek.js (round 43): copy last week's schedule into another week. POST /schedule/copy-week {from, to,
// dryRun?, notify?} (managers). Both days are read as the pay weeks they fall in (payWeekStartDow). Every shift in
// the source week goes to the same weekday and clock times in the target week; a shift that ends the next morning
// still ends the next morning. Local clock times are copied as text, so a daylight saving change between the weeks
// never moves a shift. Shifts are left out (with a plain reason) when the person no longer works here, has approved
// time off that day, is not available that day or only at other hours, or already has a shift starting then in the
// target week.
// Round 44: after a real copy each person gets ONE alert listing their new shifts (notify, default true; only while
// the target week is not over). The preview and the result both say who is told, and what the target week's schedule
// costs in wages after the copy (the schedule check's labor forecast) against the sales of the same week last year,
// or else the average week of the last 4 weeks.
// Round 57: schedule templates (save a week's shifts under a name, use it for any week) and undo for a copy. Copying a
// week and using a template share copyweekInto: the same skip reasons, overnight shifts, preview, cost and one alert
// per person. Every real copy is recorded (schedule_copies: the schedule rows it added, as they were) so it can be
// undone once: shifts that are unchanged and not started yet come off; the rest stay, with a reason each.
// Round 58: undoing a copy into a posted week logs each removal right away, like deleting one shift
// (schededitLogRemovals), but people still get only the one "Shifts removed from the schedule" alert. Templates can go
// on the schedule by themselves (PUT /schedule/templates/{id}/auto, job "schedule templates"; migrations/0074).

func init() { modules = append(modules, (*App).registerCopyWeek) }

// copyweekCount: "1 shift", "3 shifts".
func copyweekCount(n int) string {
	if n == 1 {
		return "1 shift"
	}
	return fmt.Sprintf("%d shifts", n)
}

func (c *C) copyweekStart(d string) string {
	return addDays(d, -(((dow(d)-payWeekStartDow(c.S()))%7 + 7) % 7))
}

// copyweekJoin: "Ann", "Ann and Pat", "Ann, Pat and Lee".
func copyweekJoin(a []string) string {
	if len(a) < 2 {
		return strings.Join(a, "")
	}
	return strings.Join(a[:len(a)-1], ", ") + " and " + a[len(a)-1]
}

var copyweekThousands = regexp.MustCompile(`^(-?\d+)(\d{3})`)

// copyweekDollars: "$4,120", whole dollars with thousands commas.
func copyweekDollars(cents int64) string {
	s := fmt.Sprintf("%d", roundJS(float64(cents)/100))
	for {
		n := copyweekThousands.ReplaceAllString(s, "$1,$2")
		if n == s {
			break
		}
		s = n
	}
	return "$" + s
}

// copyweekSales: sales after discounts (like the labor screen) for the local days from..to.
func (c *C) copyweekSales(from, to string) (int64, error) {
	tz := opsTZ(c)
	start, _ := backDayBounds(from, tz)
	_, end := backDayBounds(to, tz)
	return c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
}

// copyweekCost is copyWeekCost: the target week's scheduled wages (as the schedule stands now) against the sales of the
// same week last year, or else the average week of the 4 full weeks before this one, with one plain sentence.
func (c *C) copyweekCost(toWeek string, dry bool) (M, error) {
	chk, err := c.schedcheckBuild(toWeek)
	if err != nil {
		return nil, err
	}
	labor := chk["labor"].(M)
	week := labor["week"].(M)
	laborCents := i64(week["laborCents"])
	target := f64(labor["targetPct"])
	noRate := []string{}
	for _, x := range labor["noRate"].([]M) {
		noRate = append(noRate, str(x["name"]))
	}
	sales, err := c.copyweekSales(addDays(toWeek, -364), addDays(toWeek, -358))
	if err != nil {
		return nil, err
	}
	var basis any
	if sales > 0 {
		basis = "lastYear"
	} else {
		thisWeek := c.copyweekStart(opsToday(c))
		sum, err := c.copyweekSales(addDays(thisWeek, -28), addDays(thisWeek, -1))
		if err != nil {
			return nil, err
		}
		sales = roundJS(float64(sum) / 4)
		if sales > 0 {
			basis = "recent"
		}
	}
	var pct any
	over := false
	if basis == nil {
		sales = 0
	} else {
		p := roundJS(float64(laborCents*100) / float64(sales))
		pct = p
		over = float64(p) > target
	}
	paid := laborCents > 0 || len(noRate) > 0
	var text string
	if !paid {
		text = "This week has no paid hours on the schedule"
		if dry {
			text += " after the copy"
		}
		text += "."
	} else {
		verb := "will cost"
		if dry {
			verb = "would cost"
		}
		text = fmt.Sprintf("This week %s about %s in wages", verb, copyweekDollars(laborCents))
		if pct != nil {
			of := "usual sales (the last 4 weeks)"
			if basis == "lastYear" {
				of = "sales in the same week last year"
			}
			text += fmt.Sprintf(", about %d%% of %s; your target is %v%%.", pct, of, target)
		} else {
			text += ". There are no sales from the same week last year or the last 4 weeks to compare with."
		}
		if len(noRate) > 0 {
			has := "have"
			if len(noRate) == 1 {
				has = "has"
			}
			text += fmt.Sprintf(" %s %s no pay rate, so the real cost is higher.", copyweekJoin(noRate), has)
		}
	}
	return M{"laborCents": laborCents, "hours": week["hours"], "salesCents": sales, "basis": basis, "pct": pct, "targetPct": target, "over": over,
		"noRate": noRate, "text": text}, nil
}

// copyweekBlock is copyWeekBlock: why a person can't take a shift that day, or "".
func (c *C) copyweekBlock(userID any, date, start, end string) (string, error) {
	off, err := c.One(`SELECT reason FROM time_off WHERE user_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ? ORDER BY id LIMIT 1`, userID, date, date)
	if err != nil {
		return "", err
	}
	if off != nil {
		s := "Has approved time off"
		if r := str(off["reason"]); r != "" {
			s += " (" + r + ")"
		}
		return s, nil
	}
	av, err := c.One(`SELECT * FROM availability WHERE user_id = ? AND dow = ?`, userID, dow(date))
	if err != nil || av == nil {
		return "", err
	}
	day := peopleDays[i64(av["dow"])%7]
	if !truthy(av["available"]) {
		return "Not available on " + day + "s", nil
	}
	if st, en := str(av["start_time"]), str(av["end_time"]); st != "" && en != "" && (start < st || end > en || end <= start) {
		return fmt.Sprintf("Only available %s–%s on %ss", st, en, day), nil
	}
	return "", nil
}

// copyweekUndo rolls a preview's added shifts back once its cost is known.
var copyweekUndo = errors.New("copy week preview")

// copyweekPerson is one person's new (or removed) shifts, for their single alert.
type copyweekPerson struct {
	uid   int64
	name  string
	items []string
}

// copyweekItem is one shift to add, already placed in the target week.
type copyweekItem struct {
	userID     any
	name       any
	active     any
	startLocal string
	endLocal   string
	note       any
}

// copyweekRow is one schedule row a copy added, as it was then (schedule_copies.rows).
type copyweekRow struct {
	ID     int64   `json:"id"`
	UserID int64   `json:"userId"`
	Start  string  `json:"start"`
	End    string  `json:"end"`
	Note   *string `json:"note"`
}

// copyweekTplShift is one shift of a schedule template (schedule_templates.shifts).
type copyweekTplShift struct {
	UserID    int64   `json:"userId"`
	Dow       int     `json:"dow"`
	Start     string  `json:"start"`
	End       string  `json:"end"`
	Overnight int     `json:"overnight"`
	Note      *string `json:"note"`
}

type copyweekOpts struct {
	toWeek      string
	items       []copyweekItem
	dry         bool
	notifyOpt   any
	source      string
	label       string
	auditAction string
	auditText   func(n, left int) string
	system      bool // a background run: audited and recorded with no user
}

func copyweekPlural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

func copyweekNotePtr(v any) *string {
	if s := str(v); s != "" {
		return &s
	}
	return nil
}

func copyweekNoteVal(p *string) any {
	if p == nil || *p == "" {
		return nil
	}
	return *p
}

func (c *C) copyweekNameOf(id any) (string, error) {
	if i64(id) == 0 {
		return "", nil
	}
	v, err := c.Val(`SELECT name FROM users WHERE id = ?`, id)
	if err != nil {
		return "", err
	}
	return str(v), nil
}

func copyweekFirst(name string) string { return strings.SplitN(name, " ", 2)[0] }

// copyweekInto is copyInto(): adds the items to the week starting toWeek (skip reasons, preview in a savepoint that is
// rolled back, cost, one alert per person, audit, and the record for undo).
func (c *C) copyweekInto(o copyweekOpts) (M, error) {
	have, err := c.All(`SELECT user_id, start_local FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ?`, o.toWeek, addDays(o.toWeek, 6))
	if err != nil {
		return nil, err
	}
	taken := map[string]bool{}
	for _, r := range have {
		taken[fmt.Sprintf("%d|%s", i64(r["user_id"]), str(r["start_local"]))] = true
	}
	// Round 59: days the business is closed. A shift starting that day is left out; an overnight shift starting the
	// day before is kept.
	shut, err := c.All(`SELECT day, reason FROM closures WHERE day >= ? AND day <= ?`, o.toWeek, addDays(o.toWeek, 6))
	if err != nil {
		return nil, err
	}
	closed := map[string]string{}
	for _, r := range shut {
		closed[str(r["day"])] = str(r["reason"])
	}
	shifts, skipped := []M{}, []M{}
	added := []copyweekRow{}
	people := []*copyweekPerson{}
	byUser := map[int64]*copyweekPerson{}
	var cost M
	// A preview adds the shifts as well (so the cost is the week after the copy), then undoes all of it.
	err = c.Tx.Savepoint(c.Ctx, func() error {
		for _, r := range o.items {
			newDay := schedcheckSub(r.startLocal, 0, 10)
			start, end := schedcheckSub(r.startLocal, 11, 16), schedcheckSub(r.endLocal, 11, 16)
			name := str(r.name)
			if name == "" {
				name = "Someone"
			}
			tm := schedcheckRangeText(start, end)
			key := fmt.Sprintf("%d|%s", i64(r.userID), r.startLocal)
			reason := ""
			why, isClosed := closed[newDay]
			switch {
			case isClosed:
				reason = "Closed that day (" + why + ")"
			case str(r.name) == "" || i64(r.active) != 1:
				reason = "No longer on the team"
			case taken[key]:
				reason = "Already has a shift starting then"
			default:
				var err error
				if reason, err = c.copyweekBlock(r.userID, newDay, start, end); err != nil {
					return err
				}
			}
			if reason != "" {
				skipped = append(skipped, M{"name": name, "day": newDay, "time": tm, "reason": reason})
				continue
			}
			taken[key] = true
			note := orNil(r.note)
			shifts = append(shifts, M{"name": name, "day": newDay, "time": tm, "start": start, "end": end, "note": note})
			uid := i64(r.userID)
			p := byUser[uid]
			if p == nil {
				p = &copyweekPerson{uid: uid, name: name}
				byUser[uid] = p
				people = append(people, p)
			}
			p.items = append(p.items, peopleDays[dow(newDay)][:3]+" "+tm)
			res, err := c.Run(`INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)`, uid, r.startLocal, r.endLocal, note)
			if err != nil {
				return err
			}
			added = append(added, copyweekRow{ID: res.LastID, UserID: uid, Start: r.startLocal, End: r.endLocal, Note: copyweekNotePtr(note)})
		}
		var err error
		if cost, err = c.copyweekCost(o.toWeek, o.dry); err != nil {
			return err
		}
		if o.dry {
			return copyweekUndo
		}
		return nil
	})
	if err != nil && !errors.Is(err, copyweekUndo) {
		return nil, err
	}
	// One alert per person listing all their new shifts, while the target week is not over yet.
	_, tmd := schedcheckDayText(o.toWeek)
	notify := o.notifyOpt != false && addDays(o.toWeek, 6) >= opsToday(c)
	tell, out, firsts := []M{}, []M{}, []string{}
	told := []int64{}
	if notify {
		for _, p := range people {
			t := fmt.Sprintf("Your shifts for the week of %s: %s", tmd, strings.Join(p.items, ", "))
			tell = append(tell, M{"uid": p.uid, "text": t})
			out = append(out, M{"name": p.name, "text": t})
			firsts = append(firsts, copyweekFirst(p.name))
			told = append(told, p.uid)
		}
	}
	var tellText any
	if len(shifts) > 0 && len(tell) == 0 {
		if o.notifyOpt == false {
			tellText = "Nobody gets an alert."
		} else {
			tellText = "That week is over, so nobody gets an alert."
		}
	} else if len(tell) > 0 {
		verb, whose := "each get", "their own"
		if !o.dry {
			verb = "each got"
		}
		if len(tell) == 1 {
			verb, whose = "gets", "their"
			if !o.dry {
				verb = "got"
			}
		}
		tellText = fmt.Sprintf("%s %s one alert listing %s new shifts.", copyweekJoin(firsts), verb, whose)
	}
	var copyID any
	if !o.dry {
		if o.system {
			if err := c.AuditAs(nil, o.auditAction, o.auditText(len(shifts), len(skipped)), ""); err != nil {
				return nil, err
			}
		} else if err := c.Audit(o.auditAction, o.auditText(len(shifts), len(skipped))); err != nil {
			return nil, err
		}
		if len(shifts) > 0 {
			c.Notify("shifts")
			rowsJ, _ := json.Marshal(added)
			toldJ, _ := json.Marshal(told)
			var by any
			if !o.system && c.U != nil {
				by = c.U.ID
			}
			res, err := c.Run(`INSERT INTO schedule_copies (source, label, to_week, rows, told, by_id) VALUES (?, ?, ?, ?, ?, ?)`, o.source, o.label, o.toWeek, string(rowsJ), string(toldJ), by)
			if err != nil {
				return nil, err
			}
			copyID = res.LastID
		}
		for _, x := range tell {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "New shifts on the schedule", "body": x["text"], "tag": "schedule", "url": "/my-shifts"}, i64(x["uid"]))
		}
	}
	return M{"copied": len(shifts), "shifts": shifts, "skipped": skipped, "notify": notify, "tell": out, "tellText": tellText, "cost": cost, "copyId": copyID}, nil
}

// copyweekApplyTemplate is applyTemplate(): a template's shifts into the week starting toWeek through copyweekInto
// (each on the same weekday). auto: a background run ("On its own: added ...", audited schedule.template_auto).
func (c *C) copyweekApplyTemplate(tp map[string]any, toWeek string, dry bool, notifyOpt any, auto bool) (M, error) {
	startDow := payWeekStartDow(c.S())
	raw := []copyweekTplShift{}
	_ = json.Unmarshal([]byte(str(tp["shifts"])), &raw)
	items := []copyweekItem{}
	for _, s := range raw {
		d := addDays(toWeek, ((s.Dow-startDow)%7+7)%7)
		u, err := c.One(`SELECT name, active FROM users WHERE id = ?`, s.UserID)
		if err != nil {
			return nil, err
		}
		var name, active any
		if u != nil {
			name, active = u["name"], u["active"]
		}
		items = append(items, copyweekItem{userID: s.UserID, name: name, active: active, startLocal: d + " " + s.Start, endLocal: addDays(d, s.Overnight) + " " + s.End, note: copyweekNoteVal(s.Note)})
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i].startLocal < items[j].startLocal }) // same start keeps the saved order
	tname := str(tp["name"])
	_, tmd := schedcheckDayText(toWeek)
	action, verb := "schedule.template_apply", "Added"
	if auto {
		action, verb = "schedule.template_auto", "On its own: added"
	}
	return c.copyweekInto(copyweekOpts{toWeek: toWeek, items: items, dry: dry, notifyOpt: notifyOpt, source: "template", label: tname, auditAction: action, system: auto,
		auditText: func(n, left int) string {
			d := fmt.Sprintf(`%s %s from the template "%s" to the week of %s`, verb, copyweekPlural(n, "shift", "shifts"), tname, tmd)
			if left > 0 {
				d += fmt.Sprintf(" (%d left out)", left)
			}
			return d
		}})
}

// copyweekRowState is one recorded shift of a copy and why it stays ("" = it can come off).
type copyweekRowState struct {
	r      copyweekRow
	reason string
}

// copyweekState is copyState(): where each recorded shift of a copy stands now.
func (c *C) copyweekState(cp map[string]any, stamp string) ([]copyweekRowState, error) {
	rows := []copyweekRow{}
	_ = json.Unmarshal([]byte(str(cp["rows"])), &rows)
	out := []copyweekRowState{}
	for _, r := range rows {
		now, err := c.One(`SELECT * FROM schedule WHERE id = ?`, r.ID)
		if err != nil {
			return nil, err
		}
		reason := ""
		switch {
		case now == nil:
			reason = "Already taken off the schedule"
		case i64(now["user_id"]) != r.UserID || str(now["start_local"]) != r.Start || str(now["end_local"]) != r.End || str(now["role_note"]) != str(copyweekNoteVal(r.Note)):
			reason = "Changed since the copy"
		case r.Start <= stamp:
			reason = "Already started"
		}
		out = append(out, copyweekRowState{r, reason})
	}
	return out, nil
}

func (c *C) copyweekStamp() string { return localNow(opsTZ(c)).Stamp }

func (c *C) copyweekTemplateView(tp map[string]any) (M, error) {
	raw := []copyweekTplShift{}
	_ = json.Unmarshal([]byte(str(tp["shifts"])), &raw)
	shifts := []M{}
	seen := map[int64]bool{}
	for _, s := range raw {
		name, err := c.copyweekNameOf(s.UserID)
		if err != nil {
			return nil, err
		}
		if name == "" {
			name = "Someone"
		}
		seen[s.UserID] = true
		shifts = append(shifts, M{"userId": s.UserID, "name": name, "dow": s.Dow, "weekday": peopleDays[((s.Dow%7)+7)%7][:3], "start": s.Start, "end": s.End,
			"overnight": s.Overnight, "time": schedcheckRangeText(s.Start, s.End), "note": copyweekNoteVal(s.Note)})
	}
	by, err := c.copyweekNameOf(tp["by_id"])
	if err != nil {
		return nil, err
	}
	auto, err := c.copyweekAutoView(tp["id"])
	if err != nil {
		return nil, err
	}
	return M{"id": tp["id"], "name": tp["name"], "fromWeek": orNil(tp["from_week"]), "count": len(shifts), "people": len(seen), "shifts": shifts, "by": orNil(by), "createdAt": tp["created_at"],
		"auto": auto}, nil
}

func (c *C) copyweekView(cp map[string]any, stamp string) (M, error) {
	st, err := c.copyweekState(cp, stamp)
	if err != nil {
		return nil, err
	}
	_, tmd := schedcheckDayText(str(cp["to_week"]))
	added, undoable := len(st), 0
	for _, x := range st {
		if x.reason == "" {
			undoable++
		}
	}
	undone := truthy(cp["undone_at"])
	what := ""
	if str(cp["source"]) == "template" {
		what = fmt.Sprintf(`Used the template "%s" for the week of %s`, str(cp["label"]), tmd)
	} else {
		_, fmd := schedcheckDayText(str(cp["label"]))
		what = fmt.Sprintf("Copied the week of %s into the week of %s", fmd, tmd)
	}
	removed, kept := int(i64(cp["removed"])), int(i64(cp["kept"]))
	var status string
	switch {
	case undone:
		status = "Undone: " + copyweekPlural(removed, "shift", "shifts") + " taken off"
		if kept > 0 {
			status += fmt.Sprintf(", %d kept", kept)
		}
		status += "."
	case undoable == 0:
		status = "Its shifts have all changed, started or been taken off, so there is nothing to undo."
	default:
		status = "Undo takes off " + copyweekPlural(undoable, "shift", "shifts")
		if undoable < added {
			status += fmt.Sprintf(" (%d changed, started or already gone stay)", added-undoable)
		}
		status += "."
	}
	told := []int64{}
	_ = json.Unmarshal([]byte(str(cp["told"])), &told)
	by, err := c.copyweekNameOf(cp["by_id"])
	if err != nil {
		return nil, err
	}
	return M{"id": cp["id"], "source": cp["source"], "label": cp["label"], "toWeek": cp["to_week"], "text": fmt.Sprintf("%s (%s)", what, copyweekPlural(added, "shift", "shifts")),
		"added": added, "undoable": undoable, "notified": len(told) > 0, "by": orNil(by), "at": cp["at"], "undone": undone, "undoneAt": orNil(cp["undone_at"]),
		"removed": removed, "kept": kept, "canUndo": !undone && undoable > 0, "status": status}, nil
}

func (a *App) registerCopyWeek(rt *router) {
	body := valid.Ordered(
		"from", valid.String().Refine(backbarValidDay, "Pick the week to copy"),
		"to", valid.String().Refine(backbarValidDay, "Pick the week to copy into"),
		"dryRun", valid.Bool().Optional(),
		"notify", valid.Bool().Optional(),
	)
	rt.staff("POST /schedule/copy-week", "manager", func(c *C) error {
		b, err := c.Body(body)
		if err != nil {
			return err
		}
		dry := b["dryRun"] == true
		fromWeek, toWeek := c.copyweekStart(str(b["from"])), c.copyweekStart(str(b["to"]))
		if fromWeek == toWeek {
			return bad("Pick a different week to copy into")
		}
		move := deskDaysBetween(fromWeek, toWeek)
		rows, err := c.All(`SELECT sc.*, u.name, u.active FROM schedule sc LEFT JOIN users u ON u.id = sc.user_id
      WHERE substr(sc.start_local, 1, 10) >= ? AND substr(sc.start_local, 1, 10) <= ? ORDER BY sc.start_local, sc.id`, fromWeek, addDays(fromWeek, 6))
		if err != nil {
			return err
		}
		items := []copyweekItem{}
		for _, r := range rows {
			sl, el := str(r["start_local"]), str(r["end_local"])
			oldDay := schedcheckSub(sl, 0, 10)
			newDay := addDays(oldDay, move)
			endDay := addDays(newDay, deskDaysBetween(oldDay, schedcheckSub(el, 0, 10))) // an overnight shift still ends the next morning
			items = append(items, copyweekItem{userID: r["user_id"], name: r["name"], active: r["active"], startLocal: newDay + " " + schedcheckSub(sl, 11, 16),
				endLocal: endDay + " " + schedcheckSub(el, 11, 16), note: r["role_note"]})
		}
		_, fmd := schedcheckDayText(fromWeek)
		_, tmd := schedcheckDayText(toWeek)
		out, err := c.copyweekInto(copyweekOpts{toWeek: toWeek, items: items, dry: dry, notifyOpt: b["notify"], source: "week", label: fromWeek, auditAction: "schedule.copy_week",
			auditText: func(n, left int) string {
				d := fmt.Sprintf("Copied %s from the week of %s to the week of %s", copyweekCount(n), fmd, tmd)
				if left > 0 {
					d += fmt.Sprintf(" (%d left out)", left)
				}
				return d
			}})
		if err != nil {
			return err
		}
		out["fromWeek"], out["toWeek"], out["dryRun"] = fromWeek, toWeek, dry
		return c.JSON(out)
	})

	/* ===== schedule templates ===== */
	rt.staff("GET /schedule/templates", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM schedule_templates ORDER BY id`)
		if err != nil {
			return err
		}
		list := []M{}
		for _, tp := range rows {
			v, err := c.copyweekTemplateView(tp)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		sort.SliceStable(list, func(i, j int) bool {
			return strings.ToLower(str(list[i]["name"])) < strings.ToLower(str(list[j]["name"]))
		})
		return c.JSON(M{"templates": list})
	})
	saveBody := valid.Ordered(
		"name", valid.String().Trim().MinMsg(1, "Give the template a name").Max(40),
		"week", valid.String().Refine(backbarValidDay, "Pick the week to save"),
	)
	rt.staff("POST /schedule/templates", "manager", func(c *C) error {
		b, err := c.Body(saveBody)
		if err != nil {
			return err
		}
		name := str(b["name"])
		week := c.copyweekStart(str(b["week"]))
		names, err := c.All(`SELECT name FROM schedule_templates`)
		if err != nil {
			return err
		}
		for _, x := range names {
			if strings.ToLower(str(x["name"])) == strings.ToLower(name) {
				return conflict(fmt.Sprintf(`There is already a template called "%s". Pick another name or delete that one first.`, name))
			}
		}
		rows, err := c.All(`SELECT * FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ? ORDER BY start_local, id`, week, addDays(week, 6))
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return bad("That week has no shifts to save")
		}
		shifts := []copyweekTplShift{}
		for _, r := range rows {
			sl, el := str(r["start_local"]), str(r["end_local"])
			shifts = append(shifts, copyweekTplShift{UserID: i64(r["user_id"]), Dow: dow(schedcheckSub(sl, 0, 10)), Start: schedcheckSub(sl, 11, 16), End: schedcheckSub(el, 11, 16),
				Overnight: deskDaysBetween(schedcheckSub(sl, 0, 10), schedcheckSub(el, 0, 10)), Note: copyweekNotePtr(r["role_note"])})
		}
		j, _ := json.Marshal(shifts)
		res, err := c.Run(`INSERT INTO schedule_templates (name, from_week, shifts, by_id) VALUES (?, ?, ?, ?)`, name, week, string(j), c.U.ID)
		if err != nil {
			return err
		}
		_, wmd := schedcheckDayText(week)
		if err := c.Audit("schedule.template_save", fmt.Sprintf(`Saved the week of %s as "%s" (%s)`, wmd, name, copyweekPlural(len(shifts), "shift", "shifts"))); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"id": res.LastID, "name": name, "count": len(shifts)})
	})
	getTemplate := func(c *C) (map[string]any, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		tp, err := c.One(`SELECT * FROM schedule_templates WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		if tp == nil {
			return nil, notFound("That template is not there any more")
		}
		return tp, nil
	}
	rt.staff("DELETE /schedule/templates/{id}", "manager", func(c *C) error {
		tp, err := getTemplate(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM schedule_templates WHERE id = ?`, tp["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM schedule_template_auto WHERE template_id = ?`, tp["id"]); err != nil {
			return err
		}
		if err := c.Audit("schedule.template_delete", fmt.Sprintf(`Deleted the template "%s"`, str(tp["name"]))); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.OK()
	})
	applyBody := valid.Ordered(
		"week", valid.String().Refine(backbarValidDay, "Pick the week to use it for"),
		"dryRun", valid.Bool().Optional(),
		"notify", valid.Bool().Optional(),
	)
	rt.staff("POST /schedule/templates/{id}/apply", "manager", func(c *C) error {
		tp, err := getTemplate(c)
		if err != nil {
			return err
		}
		b, err := c.Body(applyBody)
		if err != nil {
			return err
		}
		dry := b["dryRun"] == true
		toWeek := c.copyweekStart(str(b["week"]))
		tname := str(tp["name"])
		out, err := c.copyweekApplyTemplate(tp, toWeek, dry, b["notify"], false)
		if err != nil {
			return err
		}
		out["templateId"], out["template"], out["toWeek"], out["dryRun"] = tp["id"], tname, toWeek, dry
		return c.JSON(out)
	})

	/* ===== recent copies and undo ===== */
	rt.staff("GET /schedule/copies", "manager", func(c *C) error {
		stamp := c.copyweekStamp()
		rows, err := c.All(`SELECT * FROM schedule_copies ORDER BY id DESC LIMIT 20`)
		if err != nil {
			return err
		}
		list := []M{}
		for _, cp := range rows {
			v, err := c.copyweekView(cp, stamp)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		return c.JSON(M{"copies": list})
	})
	rt.staff("POST /schedule/copies/{id}/undo", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		cp, err := c.One(`SELECT * FROM schedule_copies WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if cp == nil {
			return notFound("That copy is not there any more")
		}
		if truthy(cp["undone_at"]) {
			return conflict("That copy was already undone")
		}
		toldList := []int64{}
		_ = json.Unmarshal([]byte(str(cp["told"])), &toldList)
		told := map[int64]bool{}
		for _, u := range toldList {
			told[u] = true
		}
		st, err := c.copyweekState(cp, c.copyweekStamp())
		if err != nil {
			return err
		}
		removed, kept := []M{}, []M{}
		gone := []store.Row{}
		people := []*copyweekPerson{}
		byUser := map[int64]*copyweekPerson{}
		for _, x := range st {
			name, err := c.copyweekNameOf(x.r.UserID)
			if err != nil {
				return err
			}
			if name == "" {
				name = "Someone"
			}
			day := schedcheckSub(x.r.Start, 0, 10)
			tm := schedcheckRangeText(schedcheckSub(x.r.Start, 11, 16), schedcheckSub(x.r.End, 11, 16))
			if x.reason != "" {
				kept = append(kept, M{"name": name, "day": day, "time": tm, "reason": x.reason})
				continue
			}
			if _, err := c.Run(`DELETE FROM schedule WHERE id = ?`, x.r.ID); err != nil {
				return err
			}
			gone = append(gone, store.Row{"id": x.r.ID, "user_id": x.r.UserID, "start_local": x.r.Start, "end_local": x.r.End})
			removed = append(removed, M{"name": name, "day": day, "time": tm})
			if told[x.r.UserID] {
				p := byUser[x.r.UserID]
				if p == nil {
					p = &copyweekPerson{uid: x.r.UserID, name: name}
					byUser[x.r.UserID] = p
					people = append(people, p)
				}
				p.items = append(p.items, peopleDays[dow(day)][:3]+" "+tm)
			}
		}
		if _, err := c.Run(`UPDATE schedule_copies SET undone_at = datetime('now'), undone_by = ?, removed = ?, kept = ? WHERE id = ?`, c.U.ID, len(removed), len(kept), cp["id"]); err != nil {
			return err
		}
		// On a posted week each removal is logged at once (with any predictability pay), as a single delete would be.
		posted, premium, err := c.schededitLogRemovals(gone)
		if err != nil {
			return err
		}
		var notice any
		if posted {
			n := "This week was already posted, so taking these shifts off is logged."
			if premium > 0 {
				n += fmt.Sprintf(" Some are inside the notice window, so $%s predictability pay is owed unless you waive it on the Fair schedule page.", dollars(premium))
			}
			notice = n
		}
		_, tmd := schedcheckDayText(str(cp["to_week"]))
		tell, firsts := []M{}, []string{}
		for _, p := range people {
			tell = append(tell, M{"uid": p.uid, "name": p.name, "text": fmt.Sprintf("Taken off your schedule for the week of %s: %s", tmd, strings.Join(p.items, ", "))})
			firsts = append(firsts, copyweekFirst(p.name))
		}
		var tellText any
		switch {
		case len(tell) == 1:
			tellText = copyweekJoin(firsts) + " got one alert listing their removed shifts."
		case len(tell) > 1:
			tellText = copyweekJoin(firsts) + " each got one alert listing their own removed shifts."
		case len(removed) > 0 && len(toldList) > 0:
			tellText = "Nobody gets an alert."
		case len(removed) > 0:
			tellText = "The copy sent no alerts, so nobody gets one now."
		}
		detail := fmt.Sprintf("Undid the copy into the week of %s: took off %s", tmd, copyweekPlural(len(removed), "shift", "shifts"))
		if len(kept) > 0 {
			detail += fmt.Sprintf(" (%d kept)", len(kept))
		}
		if err := c.Audit("schedule.copy_undo", detail); err != nil {
			return err
		}
		c.Notify("shifts")
		out := []M{}
		for _, x := range tell {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Shifts removed from the schedule", "body": x["text"], "tag": "schedule", "url": "/my-shifts"}, i64(x["uid"]))
			out = append(out, M{"name": x["name"], "text": x["text"]})
		}
		text := "Nothing could be taken off: every shift changed, started or was already gone."
		if len(removed) > 0 {
			text = "Took " + copyweekPlural(len(removed), "shift", "shifts") + " off the schedule"
			if len(kept) > 0 {
				text += fmt.Sprintf("; %d stay", len(kept))
			}
			text += "."
		}
		return c.JSON(M{"id": cp["id"], "removed": removed, "kept": kept, "tell": out, "tellText": tellText, "text": text, "posted": posted, "premiumCents": premium, "notice": notice})
	})

	/* ===== templates on a schedule ===== */
	autoBody := valid.Ordered(
		"on", valid.Bool(),
		"weeksAhead", valid.Int().MinMsg(1, "Pick 1 to 4 weeks ahead").MaxMsg(4, "Pick 1 to 4 weeks ahead").Optional(),
		"notify", valid.Bool().Optional(),
	)
	rt.staff("PUT /schedule/templates/{id}/auto", "manager", func(c *C) error {
		tp, err := getTemplate(c)
		if err != nil {
			return err
		}
		b, err := c.Body(autoBody)
		if err != nil {
			return err
		}
		was, err := c.One(`SELECT * FROM schedule_template_auto WHERE template_id = ?`, tp["id"])
		if err != nil {
			return err
		}
		weeks, notify := int64(2), true
		if was != nil {
			weeks, notify = i64(was["weeks_ahead"]), truthy(was["notify"])
		}
		if b["weeksAhead"] != nil {
			weeks = i64(b["weeksAhead"])
		}
		if b["notify"] != nil {
			notify = b["notify"] == true
		}
		on := b["on"] == true
		if _, err := c.Run(`INSERT INTO schedule_template_auto (template_id, enabled, weeks_ahead, notify, by_id, at) VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT (template_id) DO UPDATE SET enabled = excluded.enabled, weeks_ahead = excluded.weeks_ahead, notify = excluded.notify, by_id = excluded.by_id, at = excluded.at`,
			tp["id"], copyweekBit(on), weeks, copyweekBit(notify), c.U.ID); err != nil {
			return err
		}
		a, err := c.copyweekAutoNext(tp["id"], opsToday(c))
		if err != nil {
			return err
		}
		name := str(tp["name"])
		detail := fmt.Sprintf(`"%s" no longer goes on the schedule by itself`, name)
		if on {
			detail = fmt.Sprintf(`"%s" goes on the schedule by itself, %s ahead`, name, copyweekPlural(int(weeks), "week", "weeks"))
			if !notify {
				detail += ", without alerts"
			}
		}
		if err := c.Audit("schedule.template_auto_set", detail); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"id": tp["id"], "name": name, "auto": a})
	})
	rt.staff("POST /schedule/templates/auto-check", "manager", func(c *C) error {
		previews, applied, err := c.copyweekAutoSweep(opsToday(c))
		if err != nil {
			return err
		}
		text := "Nothing is due yet."
		if len(applied) > 0 || len(previews) > 0 {
			text = fmt.Sprintf("%s added, %s sent.", copyweekPlural(len(applied), "template", "templates"), copyweekPlural(len(previews), "preview", "previews"))
		}
		return c.JSON(M{"previews": previews, "applied": applied, "text": text})
	})
	a.every("schedule templates", time.Hour, func(c *C) error {
		if schedcheckSub(c.copyweekStamp(), 11, 16) < "07:00" {
			return nil
		}
		_, _, err := c.copyweekAutoSweep(opsToday(c))
		return err
	})
}

/* ===== templates on a schedule (round 58) ===== */
// A template can be set to go on the schedule by itself: each pay week, on its first day, it is put into the week
// weeksAhead (1-4) weeks later, unless that week already has this template's shifts (used by hand) or was done before
// (schedule_template_runs keeps every week, so never twice). Two days before, managers get one preview alert; after it,
// a Needs you item when some shifts were left out. The copy is recorded like any other, so it can be undone.

func copyweekBit(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (c *C) copyweekRun(tplID any, week string) (store.Row, error) {
	return c.One(`SELECT * FROM schedule_template_runs WHERE template_id = ? AND week = ?`, tplID, week)
}

func (c *C) copyweekUsedByHand(name, week string) (bool, error) {
	r, err := c.One(`SELECT 1 x FROM schedule_copies WHERE source = 'template' AND label = ? AND to_week = ? AND undone_at IS NULL`, name, week)
	return r != nil, err
}

func copyweekDayWords(d, today string) string {
	if d == today {
		return "today"
	}
	wd, md := schedcheckDayText(d)
	return "on " + wd + ", " + md
}

// copyweekAutoNext is autoNext(): when the template goes on next, the week it fills and the day it does it.
func (c *C) copyweekAutoNext(tplID any, today string) (M, error) {
	a, err := c.One(`SELECT * FROM schedule_template_auto WHERE template_id = ?`, tplID)
	if err != nil {
		return nil, err
	}
	if a == nil || !truthy(a["enabled"]) {
		weeks, notify := int64(2), true
		if a != nil {
			weeks, notify = i64(a["weeks_ahead"]), truthy(a["notify"])
		}
		return M{"on": false, "weeksAhead": weeks, "notify": notify, "nextWeek": nil, "nextOn": nil, "text": "Not on a schedule."}, nil
	}
	k := int(i64(a["weeks_ahead"]))
	ws := c.copyweekStart(today)
	week, on := addDays(ws, 7*k), today
	r, err := c.copyweekRun(tplID, week)
	if err != nil {
		return nil, err
	}
	if r != nil && str(r["status"]) != "previewed" {
		week, on = addDays(week, 7), addDays(ws, 7)
	}
	_, md := schedcheckDayText(week)
	return M{"on": true, "weeksAhead": int64(k), "notify": truthy(a["notify"]), "nextWeek": week, "nextOn": on,
		"text": fmt.Sprintf("Goes into the week of %s %s.", md, copyweekDayWords(on, today))}, nil
}

// copyweekAutoView is the template's auto schedule plus the last week it went into by itself.
func (c *C) copyweekAutoView(tplID any) (M, error) {
	v, err := c.copyweekAutoNext(tplID, opsToday(c))
	if err != nil {
		return nil, err
	}
	last, err := c.One(`SELECT * FROM schedule_template_runs WHERE template_id = ? AND status = 'applied' ORDER BY week DESC, id DESC LIMIT 1`, tplID)
	if err != nil {
		return nil, err
	}
	v["last"] = nil
	if last != nil {
		sk := []M{}
		_ = json.Unmarshal([]byte(str(last["skipped"])), &sk)
		v["last"] = M{"week": last["week"], "added": i64(last["added"]), "skipped": len(sk), "at": last["applied_at"]}
	}
	return v, nil
}

// copyweekSkippedText: "Ann Sample Mon 9 am–5 pm (Has approved time off); ... and 2 more".
func copyweekSkippedText(list []M) string {
	parts := []string{}
	for i, x := range list {
		if i == 3 {
			break
		}
		wd, _ := schedcheckDayText(str(x["day"]))
		if len(wd) > 3 {
			wd = wd[:3]
		}
		parts = append(parts, fmt.Sprintf("%s %s %s (%s)", str(x["name"]), wd, str(x["time"]), str(x["reason"])))
	}
	s := strings.Join(parts, "; ")
	if len(list) > 3 {
		s += fmt.Sprintf(" and %d more", len(list)-3)
	}
	return s
}

func copyweekSkippedList(v any) []M {
	switch x := v.(type) {
	case []M:
		return x
	case []any:
		out := []M{}
		for _, e := range x {
			if m, ok := e.(M); ok {
				out = append(out, m)
			} else if m, ok := e.(map[string]any); ok {
				out = append(out, M(m))
			}
		}
		return out
	}
	return []M{}
}

// copyweekAutoSweep is templateAutoSweep(): applies the templates that are due and sends the previews.
func (c *C) copyweekAutoSweep(today string) ([]M, []M, error) {
	previews, applied := []M{}, []M{}
	s := c.S()
	tps, err := c.All(`SELECT t.*, a.weeks_ahead, a.notify FROM schedule_templates t JOIN schedule_template_auto a ON a.template_id = t.id WHERE a.enabled = 1 ORDER BY t.id`)
	if err != nil {
		return nil, nil, err
	}
	for _, tp := range tps {
		name := str(tp["name"])
		notify := truthy(tp["notify"])
		ws := c.copyweekStart(today)
		week := addDays(ws, 7*int(i64(tp["weeks_ahead"])))
		r, err := c.copyweekRun(tp["id"], week)
		if err != nil {
			return nil, nil, err
		}
		if r == nil || str(r["status"]) == "previewed" {
			save := func(status string, copyID any, added int64, skipped []M) error {
				j, _ := json.Marshal(skipped)
				_, err := c.Run(`INSERT INTO schedule_template_runs (template_id, week, status, copy_id, added, skipped, applied_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT (template_id, week) DO UPDATE SET status = excluded.status, copy_id = excluded.copy_id, added = excluded.added, skipped = excluded.skipped, applied_at = excluded.applied_at`,
					tp["id"], week, status, copyID, added, string(j))
				return err
			}
			byHand, err := c.copyweekUsedByHand(name, week)
			if err != nil {
				return nil, nil, err
			}
			if byHand {
				if err := save("manual", nil, 0, []M{}); err != nil {
					return nil, nil, err
				}
			} else {
				out, err := c.copyweekApplyTemplate(tp, week, false, notify, true)
				if err != nil {
					return nil, nil, err
				}
				sk := copyweekSkippedList(out["skipped"])
				n := int64(out["copied"].(int))
				if err := save("applied", out["copyId"], n, sk); err != nil {
					return nil, nil, err
				}
				_, md := schedcheckDayText(week)
				text := fmt.Sprintf("%s went into the week of %s: %s", name, md, copyweekPlural(int(n), "shift", "shifts"))
				if len(sk) > 0 {
					text += fmt.Sprintf(", %d left out.", len(sk))
				} else {
					text += "."
				}
				applied = append(applied, M{"templateId": tp["id"], "name": name, "week": week, "copyId": out["copyId"], "added": n, "skipped": sk, "text": text})
			}
		}
		// the preview, two days before the next one goes in
		next, on := addDays(week, 7), addDays(ws, 7)
		if deskDaysBetween(today, on) > 2 {
			continue
		}
		if r, err := c.copyweekRun(tp["id"], next); err != nil {
			return nil, nil, err
		} else if r != nil {
			continue
		}
		if byHand, err := c.copyweekUsedByHand(name, next); err != nil {
			return nil, nil, err
		} else if byHand {
			continue
		}
		out, err := c.copyweekApplyTemplate(tp, next, true, notify, true)
		if err != nil {
			return nil, nil, err
		}
		if _, err := c.Run(`INSERT INTO schedule_template_runs (template_id, week, status, previewed_at) VALUES (?, ?, 'previewed', datetime('now'))`, tp["id"], next); err != nil {
			return nil, nil, err
		}
		sk := copyweekSkippedList(out["skipped"])
		n := out["copied"].(int)
		labor := i64(out["cost"].(M)["laborCents"])
		_, nmd := schedcheckDayText(next)
		owd, _ := schedcheckDayText(on)
		text := fmt.Sprintf("%s will be added to the week of %s on %s: %s, about %s in wages.", name, nmd, owd, copyweekPlural(n, "shift", "shifts"), copyweekDollars(labor))
		if len(sk) > 0 {
			text += fmt.Sprintf(" %s would be left out: %s.", copyweekPlural(len(sk), "shift", "shifts"), copyweekSkippedText(sk))
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": s["business_name"] + ": schedule template", "body": text, "tag": fmt.Sprintf("sched-auto-%v", tp["id"]), "url": "/shifts"}, 0)
		previews = append(previews, M{"templateId": tp["id"], "name": name, "week": next, "applyOn": on, "count": n, "skipped": len(sk), "laborCents": labor, "text": text})
	}
	return previews, applied, nil
}

// copyweekAutoSkipped is templateAutoSkipped(): runs in the last 7 days that left shifts out, for weeks not over yet.
func (c *C) copyweekAutoSkipped() ([]M, error) {
	today := opsToday(c)
	rows, err := c.All(`SELECT r.*, t.name FROM schedule_template_runs r JOIN schedule_templates t ON t.id = r.template_id
    WHERE r.status = 'applied' AND r.skipped <> '[]' AND r.applied_at >= datetime('now', '-7 days') ORDER BY r.id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		if addDays(str(r["week"]), 6) < today {
			continue
		}
		sk := []M{}
		_ = json.Unmarshal([]byte(str(r["skipped"])), &sk)
		_, md := schedcheckDayText(str(r["week"]))
		out = append(out, M{"id": r["id"], "templateId": r["template_id"], "name": r["name"], "week": r["week"], "count": len(sk),
			"title":  fmt.Sprintf("%s left out %s in the week of %s", str(r["name"]), copyweekPlural(len(sk), "shift", "shifts"), md),
			"detail": fmt.Sprintf("It went on the schedule by itself. Left out: %s. Add cover by hand on the Shifts page if you need it.", copyweekSkippedText(sk))})
	}
	return out, nil
}
