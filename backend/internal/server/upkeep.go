package server

import (
	"encoding/base64"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of upkeep.js (round 28): staff birthdays and work anniversaries, equipment downtime that 86s the
// dishes it feeds, quoted versus actual waits, delivery check-in problems (photo, then a supplier credit once
// agreed), missed temperature checks, photos in lost and found and the guest card on the floor.
// (The tables are created by migrations/0008_upkeep.sql.)

func init() { modules = append(modules, (*App).registerUpkeep) }

var (
	upkeepMD      = regexp.MustCompile(`^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`)
	upkeepImageRE = regexp.MustCompile(`^data:(image/(?:png|jpeg));base64,(.+)$`)
)

const upkeepImagePat = `^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$`

func upkeepImage() *valid.StringS {
	return valid.String().Max(700000).RegexMsg(upkeepImagePat, "That picture could not be read")
}

func upkeepIsLeap(y int) bool { return (y%4 == 0 && y%100 != 0) || y%400 == 0 }

func upkeepValidMD(md string) bool {
	if !upkeepMD.MatchString(md) {
		return false
	}
	var m, d int
	fmt.Sscanf(md, "%d-%d", &m, &d)
	return d <= []int{31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}[m-1]
}

func upkeepValidDay(d string) bool {
	if !huddleDayRE.MatchString(d) {
		return false
	}
	t, err := time.Parse("2006-01-02", d)
	return err == nil && t.Format("2006-01-02") == d
}

// upkeepDayDiff is dayDiff(a, b): whole days from a to b.
func upkeepDayDiff(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02", a)
	tb, _ := time.Parse("2006-01-02", b)
	return roundJS(tb.Sub(ta).Hours() / 24)
}

// upkeepParseTS reads a stored UTC timestamp ('YYYY-MM-DD HH:MM:SS', also with fractions or an offset).
func upkeepParseTS(s string) (time.Time, bool) {
	t := strings.Replace(strings.TrimSpace(s), " ", "T", 1)
	for _, f := range []string{"2006-01-02T15:04:05.999999999Z07:00", "2006-01-02T15:04:05.999999999Z07", "2006-01-02T15:04:05.999999999"} {
		if x, err := time.Parse(f, t); err == nil {
			return x, true
		}
	}
	return time.Time{}, false
}

// upkeepTS shows a stored timestamp as 'YYYY-MM-DD HH:MM:SS' (left as it is if it can't be read).
func upkeepTS(v any) any {
	if v == nil {
		return nil
	}
	if t, ok := upkeepParseTS(str(v)); ok {
		return opsFmtSQL(t)
	}
	return v
}

// upkeepMinutesBetween is minutesBetween(a, b) (NaN reads as 0).
func upkeepMinutesBetween(a, b string) float64 {
	ta, ok1 := upkeepParseTS(a)
	tb, ok2 := upkeepParseTS(b)
	if !ok1 || !ok2 {
		return math.NaN()
	}
	return float64(tb.Sub(ta).Milliseconds()) / 60000
}

// upkeepRoundMin is Math.max(0, Math.round(m)) (NaN stays NaN in JS, which JSON prints as null).
func upkeepRoundMin(m float64) any {
	if math.IsNaN(m) {
		return nil
	}
	return int64(math.Max(0, float64(roundJS(m))))
}

func upkeepNowSQL() string { return store.Now() }

func upkeepSince90() string { return opsFmtSQL(time.Now().Add(-90 * 24 * time.Hour)) }

func upkeepCmp(a, b string) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

/* ---------- birthdays and work anniversaries ---------- */

// upkeepNextOccurrence is nextOccurrence(md, today). Feb 29 falls on Feb 28 in other years.
func upkeepNextOccurrence(md, today string) string {
	var y int
	fmt.Sscanf(today[:4], "%d", &y)
	for i := 0; i < 2; i, y = i+1, y+1 {
		d := fmt.Sprintf("%d-%s", y, md)
		if md == "02-29" && !upkeepIsLeap(y) {
			d = fmt.Sprintf("%d-02-28", y)
		}
		if d >= today {
			return d
		}
	}
	return ""
}

type upkeepCeleb struct {
	userID int64
	name   string
	kind   string
	date   string
	inDays int64
	years  any
}

func (c *C) upkeepCelebrations(today string, days int) ([]upkeepCeleb, error) {
	end := addDays(today, days-1)
	rows, err := c.All(`SELECT u.id, u.name, d.birthday, d.hired_on FROM users u JOIN user_dates d ON d.user_id = u.id WHERE u.active = 1`)
	if err != nil {
		return nil, err
	}
	out := []upkeepCeleb{}
	for _, r := range rows {
		if b := str(r["birthday"]); b != "" {
			if d := upkeepNextOccurrence(b, today); d != "" && d <= end {
				out = append(out, upkeepCeleb{i64(r["id"]), str(r["name"]), "birthday", d, upkeepDayDiff(today, d), nil})
			}
		}
		if h := str(r["hired_on"]); h != "" && len(h) >= 5 {
			d := upkeepNextOccurrence(h[5:], today)
			var years int64
			if d != "" {
				var a, b int64
				fmt.Sscanf(d[:4], "%d", &a)
				fmt.Sscanf(h[:4], "%d", &b)
				years = a - b
			}
			if d != "" && d <= end && years >= 1 {
				out = append(out, upkeepCeleb{i64(r["id"]), str(r["name"]), "anniversary", d, upkeepDayDiff(today, d), years})
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if x := upkeepCmp(a.date, b.date); x != 0 {
			return x < 0
		}
		if x := upkeepCmp(a.kind, b.kind); x != 0 {
			return x < 0
		}
		if x := upkeepCmp(a.name, b.name); x != 0 {
			return x < 0
		}
		return a.userID < b.userID
	})
	return out, nil
}

/* ---------- equipment downtime ---------- */

func (c *C) upkeepUnit(id int64) (store.Row, error) {
	e, err := c.One(`SELECT id, name FROM equipment WHERE id = ? AND active = 1`, id)
	if err != nil {
		return nil, err
	}
	if e == nil {
		return nil, notFound("Not found")
	}
	return e, nil
}

func (c *C) upkeepOpenDown(id any) (store.Row, error) {
	return c.One(`SELECT * FROM equipment_downtime WHERE equipment_id = ? AND up_at IS NULL ORDER BY id LIMIT 1`, id)
}

func (c *C) upkeepLinked(id any) ([]store.Row, error) {
	return c.All(`SELECT m.id, m.name FROM equipment_items x JOIN menu_items m ON m.id = x.item_id WHERE x.equipment_id = ? ORDER BY m.name, m.id`, id)
}

func (c *C) upkeepEquipmentDown() ([]M, error) {
	rows, err := c.All(`SELECT e.id, e.name, d.down_at FROM equipment_downtime d JOIN equipment e ON e.id = d.equipment_id WHERE d.up_at IS NULL ORDER BY d.down_at, e.id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, x := range rows {
		out = append(out, M{"id": x["id"], "name": x["name"], "since": upkeepTS(x["down_at"])})
	}
	return out, nil
}

func (c *C) upkeepTellManagers(title, body, url, tag string) {
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": title, "body": body, "tag": tag, "url": url}, 0)
}

/* ---------- quoted versus actual waits ---------- */

type upkeepWait struct {
	guestID   any
	name      any
	partySize int64
	quoted    float64
	actual    float64
	userID    int64 // 0 = none
	host      any
	at        any
	hour      int
}

func upkeepStats(rows []upkeepWait) M {
	n := len(rows)
	if n == 0 {
		return M{"parties": 0, "avgQuoted": 0, "avgActual": 0, "avgOverBy": 0, "withinPct": 0, "longerPct": 0, "shorterPct": 0}
	}
	var q, a, o float64
	var within, longer, shorter int
	for _, r := range rows {
		q += r.quoted
		a += r.actual
		o += r.actual - r.quoted
		if math.Abs(r.actual-r.quoted) <= 5 {
			within++
		}
		if r.actual-r.quoted > 5 {
			longer++
		}
		if r.quoted-r.actual > 5 {
			shorter++
		}
	}
	fn := float64(n)
	return M{"parties": n, "avgQuoted": huddleR1(q / fn), "avgActual": huddleR1(a / fn), "avgOverBy": huddleR1(o / fn),
		"withinPct": roundJS(float64(within*100) / fn), "longerPct": roundJS(float64(longer*100) / fn), "shorterPct": roundJS(float64(shorter*100) / fn)}
}

func upkeepSize(p int64) string {
	switch {
	case p <= 2:
		return "1-2"
	case p <= 4:
		return "3-4"
	case p <= 6:
		return "5-6"
	}
	return "7+"
}

/* ---------- delivery check-in problems ---------- */

const upkeepIssueSQL = `SELECT i.*, s.name supplier_name, s.email supplier_email, g.name ing_name, g.unit ing_unit, u.name by_name, (SELECT 1 FROM po_issue_photos p WHERE p.issue_id = i.id) has_photo
    FROM po_issues i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN ingredients g ON g.id = i.ingredient_id LEFT JOIN users u ON u.id = i.created_by`

func upkeepIssueView(x store.Row) M {
	var sup any
	if truthy(x["supplier_id"]) {
		sup = M{"id": x["supplier_id"], "name": str(x["supplier_name"]), "email": str(x["supplier_email"])}
	}
	return M{"id": x["id"], "poId": x["po_id"], "supplier": sup, "ingredient": x["ing_name"], "unit": x["ing_unit"],
		"kind": x["kind"], "qty": x["qty"], "creditCents": x["credit_cents"], "note": str(x["note"]), "status": x["status"], "resolvedNote": str(x["resolved_note"]),
		"photo": truthy(x["has_photo"]), "at": upkeepTS(x["at"]), "resolvedAt": upkeepTS(orNil(x["resolved_at"])), "by": orNil(x["by_name"]), "creditId": orNil(x["credit_id"])}
}

func upkeepIssueList(rows []store.Row) []M {
	out := []M{}
	for _, x := range rows {
		out = append(out, upkeepIssueView(x))
	}
	return out
}

// upkeepSlice16 is s.slice(0, n) counted in UTF-16 code units.
func upkeepSlice16(s string, n int) string {
	units := 0
	for i, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if units+w > n {
			return s[:i]
		}
		units += w
	}
	return s
}

type upkeepCreditItem struct {
	Name string  `json:"name"`
	Qty  float64 `json:"qty"`
	Note string  `json:"note,omitempty"`
}

func (c *C) upkeepSendPhoto(p store.Row) error {
	data := str(p["data"])
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		raw, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(data, "="))
	}
	c.W.Header().Set("Content-Type", str(p["mime"]))
	c.W.Header().Set("Cache-Control", "private, max-age=60")
	_, err = c.W.Write(raw)
	return err
}

// upkeepPhotoMissing is the 404 of a photo route, byte for byte as Express sends it (no trailing newline),
// since the client and tests read these routes as raw bytes.
func (c *C) upkeepPhotoMissing() error {
	c.W.Header().Set("Content-Type", "application/json; charset=utf-8")
	c.W.WriteHeader(http.StatusNotFound)
	_, err := c.W.Write([]byte(`{"error":"Not found"}`))
	return err
}

/* ---------- missed temperature checks ---------- */

type upkeepOverdue struct {
	unitID     any
	name       any
	lastID     int64
	lastAt     any
	hoursSince any
}

func (c *C) upkeepEveryHours() float64 {
	f, ok := huddleJSNumber(c.S()["temp_check_hours"])
	if !ok || math.IsNaN(f) {
		return 0
	}
	return f
}

func (c *C) upkeepOverdueTemps() ([]upkeepOverdue, error) {
	hrs := c.upkeepEveryHours()
	if hrs == 0 {
		return []upkeepOverdue{}, nil
	}
	now := upkeepNowSQL()
	rows, err := c.All(`SELECT u.id, u.name, (SELECT l.id FROM temp_logs l WHERE l.unit_id = u.id ORDER BY l.id DESC LIMIT 1) last_id, (SELECT l.at FROM temp_logs l WHERE l.unit_id = u.id ORDER BY l.id DESC LIMIT 1) last_at FROM temp_units u WHERE u.active = 1 ORDER BY u.id`)
	if err != nil {
		return nil, err
	}
	out := []upkeepOverdue{}
	for _, u := range rows {
		o := upkeepOverdue{unitID: u["id"], name: u["name"], lastID: i64(u["last_id"]), lastAt: upkeepTS(orNil(u["last_at"]))}
		if truthy(u["last_at"]) {
			m := upkeepMinutesBetween(str(u["last_at"]), now)
			if math.IsNaN(m) {
				continue // NaN >= hrs is false in JS
			}
			h := huddleR1(m / 60)
			o.hoursSince = h
			if h < hrs {
				continue
			}
		}
		out = append(out, o)
	}
	return out, nil
}

func (c *C) upkeepTempOverdueSweep() error {
	hm := time.Now().In(loadTZ(opsTZ(c))).Format("15:04")
	if hm < "07:00" || hm > "23:00" {
		return nil
	}
	list, err := c.upkeepOverdueTemps()
	if err != nil {
		return err
	}
	for _, u := range list {
		a, err := c.One(`SELECT last_log_id FROM temp_overdue_alerts WHERE unit_id = ?`, u.unitID)
		if err != nil {
			return err
		}
		if a != nil && i64(a["last_log_id"]) == u.lastID {
			continue // already told them about this gap
		}
		if _, err := c.Run(`INSERT INTO temp_overdue_alerts (unit_id, last_log_id) VALUES (?,?) ON CONFLICT(unit_id) DO UPDATE SET last_log_id = excluded.last_log_id`, u.unitID, u.lastID); err != nil {
			return err
		}
		body := fmt.Sprintf("%s has never been checked.", str(u.name))
		if u.lastAt != nil {
			body = fmt.Sprintf("%s hasn't been checked for %s hours.", str(u.name), fmtJSNum(f64(u.hoursSince)))
		}
		c.upkeepTellManagers(c.S()["business_name"]+": temperature check missed", body, "/checklists", fmt.Sprintf("tempdue-%v", u.unitID))
	}
	return nil
}

func (a *App) registerUpkeep(rt *router) {
	/* ---------- birthdays and work anniversaries ---------- */
	a.G["celebrationsToday"] = func(c *C, args ...any) (any, error) {
		out := []M{}
		if c.S()["celebrate_lineup"] == "0" {
			return out, nil
		}
		list, err := c.upkeepCelebrations(officeToday(c), 1)
		if err != nil {
			return nil, err
		}
		for _, x := range list {
			out = append(out, M{"name": x.name, "kind": x.kind, "years": x.years})
		}
		return out, nil
	}
	rt.staff("GET /celebrations", "staff", func(c *C) error {
		days := 14
		if n, ok := huddleJSNumber(c.Q("days")); ok && n == math.Trunc(n) && n >= 1 && n <= 60 {
			days = int(n)
		}
		list, err := c.upkeepCelebrations(officeToday(c), days)
		if err != nil {
			return err
		}
		up := []M{}
		for _, x := range list {
			up = append(up, M{"userId": x.userID, "name": x.name, "kind": x.kind, "date": x.date, "inDays": x.inDays, "years": x.years})
		}
		out := M{"days": days, "upcoming": up}
		if officeIsMgr(c) {
			rows, err := c.All(`SELECT u.id, u.name, d.birthday, d.hired_on FROM users u LEFT JOIN user_dates d ON d.user_id = u.id WHERE u.active = 1 ORDER BY u.name, u.id`)
			if err != nil {
				return err
			}
			people := []M{}
			for _, u := range rows {
				people = append(people, M{"userId": u["id"], "name": u["name"], "birthday": orNil(u["birthday"]), "hiredOn": orNil(u["hired_on"])})
			}
			out["people"] = people
		}
		return c.JSON(out)
	})
	rt.staff("PUT /celebrations/{userId}", "manager", func(c *C) error {
		n, ok := huddleJSNumber(c.Param("userId"))
		if !ok || math.IsInf(n, 0) || n != math.Trunc(n) || n <= 0 {
			return notFound("Not found")
		}
		uid := int64(n)
		b, err := c.Body(valid.Ordered("birthday", valid.String().Nullable(), "hiredOn", valid.String().Nullable()))
		if err != nil {
			return err
		}
		if b["birthday"] != nil && !upkeepValidMD(str(b["birthday"])) {
			return bad("Pick a real birthday")
		}
		if b["hiredOn"] != nil && !upkeepValidDay(str(b["hiredOn"])) {
			return bad("Pick a real start date")
		}
		if b["hiredOn"] != nil && str(b["hiredOn"]) > officeToday(c) {
			return bad("That start date hasn't happened yet")
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ? AND active = 1`, uid)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`INSERT INTO user_dates (user_id, birthday, hired_on) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET birthday = excluded.birthday, hired_on = excluded.hired_on`, uid, b["birthday"], b["hiredOn"]); err != nil {
			return err
		}
		if err := c.Audit("staff.dates", str(u["name"])); err != nil {
			return err
		}
		c.Notify("staff")
		return c.OK()
	})

	/* ---------- equipment downtime ---------- */
	a.G["equipmentDown"] = func(c *C, args ...any) (any, error) { return c.upkeepEquipmentDown() }
	rt.staff("GET /equipment-down", "staff", func(c *C) error {
		list, err := c.upkeepEquipmentDown()
		if err != nil {
			return err
		}
		now := upkeepNowSQL()
		for _, x := range list {
			x["minutes"] = upkeepRoundMin(upkeepMinutesBetween(str(x["since"]), now))
			items, err := c.upkeepLinked(x["id"])
			if err != nil {
				return err
			}
			x["items"] = items
		}
		return c.JSON(list)
	})
	rt.staff("GET /equipment/{id}/downtime", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.upkeepUnit(id)
		if err != nil {
			return err
		}
		d, err := c.upkeepOpenDown(e["id"])
		if err != nil {
			return err
		}
		now := upkeepNowSQL()
		rows, err := c.All(`SELECT d.*, a.name down_name, b.name up_name FROM equipment_downtime d LEFT JOIN users a ON a.id = d.down_by LEFT JOIN users b ON b.id = d.up_by WHERE d.equipment_id = ? ORDER BY d.down_at DESC, d.id DESC LIMIT 50`, e["id"])
		if err != nil {
			return err
		}
		since := upkeepSince90()
		hist := []M{}
		var count, minutes, cost int64
		for _, x := range rows {
			end := now
			if truthy(x["up_at"]) {
				end = str(x["up_at"])
			}
			mins := upkeepRoundMin(upkeepMinutesBetween(str(x["down_at"]), end))
			downAt := upkeepTS(x["down_at"])
			hist = append(hist, M{"id": x["id"], "downAt": downAt, "upAt": upkeepTS(x["up_at"]), "minutes": mins, "note": str(x["note"]), "fixNote": str(x["fix_note"]),
				"costCents": x["cost_cents"], "downBy": orNil(x["down_name"]), "upBy": orNil(x["up_name"])})
			if str(downAt) >= since {
				count++
				minutes += i64(mins)
				cost += i64(x["cost_cents"])
			}
		}
		items, err := c.upkeepLinked(e["id"])
		if err != nil {
			return err
		}
		var sinceDown any
		if d != nil {
			sinceDown = upkeepTS(d["down_at"])
		}
		return c.JSON(M{"id": e["id"], "name": e["name"], "down": d != nil, "since": sinceDown, "items": items, "history": hist,
			"last90": M{"count": count, "minutes": minutes, "costCents": cost}})
	})
	rt.staff("PUT /equipment/{id}/items", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.upkeepUnit(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("itemIds", valid.Array(valid.Int().Positive()).Max(100)))
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM equipment_items WHERE equipment_id = ?`, e["id"]); err != nil {
			return err
		}
		ids, _ := b["itemIds"].([]any)
		for _, i := range ids {
			if _, err := c.Run(`INSERT INTO equipment_items (equipment_id, item_id) SELECT ?, id FROM menu_items WHERE id = ? ON CONFLICT DO NOTHING`, e["id"], i); err != nil {
				return err
			}
		}
		if err := c.Audit("equipment.items", str(e["name"])); err != nil {
			return err
		}
		c.Notify("equipment")
		items, err := c.upkeepLinked(e["id"])
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "items": items})
	})
	rt.staff("POST /equipment/{id}/down", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.upkeepUnit(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("note", officeOpt(300)))
		if err != nil {
			return err
		}
		d, err := c.upkeepOpenDown(e["id"])
		if err != nil {
			return err
		}
		if d != nil {
			return conflict("Already marked out of service")
		}
		note := str(b["note"])
		now := upkeepNowSQL()
		if _, err := c.Run(`INSERT INTO equipment_downtime (equipment_id, note, down_by, down_at) VALUES (?,?,?,?)`, e["id"], orNil(note), c.U.ID, now); err != nil {
			return err
		}
		evNote := "Out of service"
		if note != "" {
			evNote += ": " + note
		}
		if _, err := c.Run(`INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, user_id, at) VALUES (?, 'issue', ?, 0, 'open', ?, ?)`, e["id"], evNote, c.U.ID, now); err != nil {
			return err
		}
		ms, err := c.All(`SELECT m.id, m.name, m.stock FROM equipment_items x JOIN menu_items m ON m.id = x.item_id WHERE x.equipment_id = ? ORDER BY m.name, m.id`, e["id"])
		if err != nil {
			return err
		}
		out := []string{}
		for _, m := range ms {
			n, err := c.N(`SELECT COUNT(*) FROM equipment_holds WHERE item_id = ?`, m["id"])
			if err != nil {
				return err
			}
			if n > 0 {
				continue
			}
			if _, err := c.Run(`INSERT INTO equipment_holds (item_id, equipment_id, prev_stock) VALUES (?,?,?)`, m["id"], e["id"], m["stock"]); err != nil {
				return err
			}
			if _, err := c.Run(`UPDATE menu_items SET stock = 0 WHERE id = ?`, m["id"]); err != nil {
				return err
			}
			out = append(out, str(m["name"]))
		}
		body := fmt.Sprintf("%s marked it out of service", strings.SplitN(c.U.Name, " ", 2)[0])
		if note != "" {
			body += ": " + note
		}
		body += "."
		if len(out) > 0 {
			body += fmt.Sprintf(" 86'd: %s.", strings.Join(out, ", "))
		}
		c.upkeepTellManagers(fmt.Sprintf("%s: %s is down", c.S()["business_name"], str(e["name"])), body, "/equipment", fmt.Sprintf("eqdown-%v", e["id"]))
		if err := c.Audit("equipment.down", str(e["name"])); err != nil {
			return err
		}
		c.Notify("equipment")
		c.Notify("menu")
		return c.JSON(M{"ok": true, "eightySixed": out})
	})
	rt.staff("POST /equipment/{id}/up", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.upkeepUnit(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("fixNote", officeOpt(300), "costCents", valid.Int().Min(0).Max(10_000_000).Default(0)))
		if err != nil {
			return err
		}
		d, err := c.upkeepOpenDown(e["id"])
		if err != nil {
			return err
		}
		if d == nil {
			return conflict("It isn't marked out of service")
		}
		var cost int64
		if officeIsMgr(c) {
			cost = i64(b["costCents"])
		}
		now := upkeepNowSQL()
		fix := str(b["fixNote"])
		restored := []string{}
		if _, err := c.Run(`UPDATE equipment_downtime SET up_at = ?, fix_note = ?, cost_cents = ?, up_by = ? WHERE id = ?`, now, orNil(fix), cost, c.U.ID, d["id"]); err != nil {
			return err
		}
		evNote := "Back in service"
		if fix != "" {
			evNote += ": " + fix
		}
		if _, err := c.Run(`INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, user_id, at) VALUES (?, 'repair', ?, ?, 'done', ?, ?)`, e["id"], evNote, cost, c.U.ID, now); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE equipment_events SET status = 'done' WHERE equipment_id = ? AND status = 'open'`, e["id"]); err != nil {
			return err
		}
		holds, err := c.All(`SELECT x.item_id, x.prev_stock, m.name, m.stock FROM equipment_holds x JOIN menu_items m ON m.id = x.item_id WHERE x.equipment_id = ? ORDER BY m.name, m.id`, e["id"])
		if err != nil {
			return err
		}
		for _, h := range holds {
			// still needed by another unit that is down: hand the hold over instead of putting it back
			other, err := c.One(`SELECT x.equipment_id FROM equipment_items x JOIN equipment_downtime d ON d.equipment_id = x.equipment_id AND d.up_at IS NULL WHERE x.item_id = ? AND x.equipment_id <> ? ORDER BY x.equipment_id LIMIT 1`, h["item_id"], e["id"])
			if err != nil {
				return err
			}
			if other != nil {
				if _, err := c.Run(`UPDATE equipment_holds SET equipment_id = ? WHERE item_id = ?`, other["equipment_id"], h["item_id"]); err != nil {
					return err
				}
				continue
			}
			if _, err := c.Run(`DELETE FROM equipment_holds WHERE item_id = ?`, h["item_id"]); err != nil {
				return err
			}
			if h["stock"] != nil && i64(h["stock"]) == 0 {
				if _, err := c.Run(`UPDATE menu_items SET stock = ? WHERE id = ?`, h["prev_stock"], h["item_id"]); err != nil {
					return err
				}
				restored = append(restored, str(h["name"]))
			}
		}
		minutes := upkeepRoundMin(upkeepMinutesBetween(str(d["down_at"]), now))
		mt := "NaN"
		if minutes != nil {
			mt = itoa(i64(minutes))
		}
		if err := c.Audit("equipment.up", fmt.Sprintf("%s after %s min", str(e["name"]), mt)); err != nil {
			return err
		}
		c.Notify("equipment")
		c.Notify("menu")
		return c.JSON(M{"ok": true, "minutes": minutes, "restored": restored})
	})

	/* ---------- quoted versus actual waits ---------- */
	rt.staff("POST /guests/{id}/quote", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("minutes", valid.Int().Min(0).Max(240)))
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT id, status, kind FROM guests WHERE id = ? AND kind = 'table'`, id)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		if s := str(g["status"]); s != "waiting" && s != "buzzed" && s != "acknowledged" {
			return conflict("This party has already been seated")
		}
		if _, err := c.Run(`INSERT INTO wait_quotes (guest_id, minutes, user_id, at) VALUES (?,?,?,?) ON CONFLICT(guest_id) DO UPDATE SET minutes = excluded.minutes, user_id = excluded.user_id, at = excluded.at`, id, b["minutes"], c.U.ID, upkeepNowSQL()); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("GET /wait-accuracy", "manager", func(c *C) error {
		days := 30
		if n, ok := huddleJSNumber(c.Q("days")); ok && n == math.Trunc(n) && n >= 1 && n <= 180 {
			days = int(n)
		}
		tz := opsTZ(c)
		start, _ := opsDayBounds(addDays(officeToday(c), -(days-1)), tz)
		grows, err := c.All(`SELECT g.id, g.name, g.party_size, g.created_at, g.seated_at, q.minutes, q.user_id, u.name host FROM wait_quotes q JOIN guests g ON g.id = q.guest_id LEFT JOIN users u ON u.id = q.user_id
      WHERE g.seated_at IS NOT NULL AND g.created_at >= ? ORDER BY g.seated_at DESC, g.id DESC`, start)
		if err != nil {
			return err
		}
		rows := []upkeepWait{}
		for _, g := range grows {
			act := upkeepMinutesBetween(str(g["created_at"]), str(g["seated_at"]))
			if math.IsNaN(act) {
				act = 0
			}
			hour := 0
			if t, ok := upkeepParseTS(str(g["created_at"])); ok {
				hour = t.In(loadTZ(tz)).Hour()
			}
			rows = append(rows, upkeepWait{guestID: g["id"], name: g["name"], partySize: i64(g["party_size"]), quoted: f64(g["minutes"]), actual: huddleR1(math.Max(0, act)),
				userID: i64(g["user_id"]), host: orNil(g["host"]), at: upkeepTS(g["seated_at"]), hour: hour})
		}
		// by host, in first-seen order, then most parties first
		type hostGroup struct {
			id   int64
			name string
			list []upkeepWait
		}
		hosts := []*hostGroup{}
		hostBy := map[int64]*hostGroup{}
		for _, r := range rows {
			g := hostBy[r.userID]
			if g == nil {
				name := "Unknown"
				if r.host != nil {
					name = str(r.host)
				}
				g = &hostGroup{id: r.userID, name: name}
				hostBy[r.userID] = g
				hosts = append(hosts, g)
			}
			g.list = append(g.list, r)
		}
		sort.SliceStable(hosts, func(i, j int) bool {
			if len(hosts[i].list) != len(hosts[j].list) {
				return len(hosts[i].list) > len(hosts[j].list)
			}
			return hosts[i].name < hosts[j].name
		})
		byHost := []M{}
		for _, g := range hosts {
			var uid any
			if g.id != 0 {
				uid = g.id
			}
			m := M{"userId": uid, "name": g.name}
			for k, v := range upkeepStats(g.list) {
				m[k] = v
			}
			byHost = append(byHost, m)
		}
		bySize := []M{}
		for _, s := range []string{"1-2", "3-4", "5-6", "7+"} {
			l := []upkeepWait{}
			for _, r := range rows {
				if upkeepSize(r.partySize) == s {
					l = append(l, r)
				}
			}
			if len(l) == 0 {
				continue
			}
			m := M{"size": s}
			for k, v := range upkeepStats(l) {
				m[k] = v
			}
			bySize = append(bySize, m)
		}
		hourBy := map[int][]upkeepWait{}
		hoursSeen := []int{}
		for _, r := range rows {
			if _, ok := hourBy[r.hour]; !ok {
				hoursSeen = append(hoursSeen, r.hour)
			}
			hourBy[r.hour] = append(hourBy[r.hour], r)
		}
		sort.Ints(hoursSeen)
		byHour := []M{}
		for _, h := range hoursSeen {
			st := upkeepStats(hourBy[h])
			byHour = append(byHour, M{"hour": h, "parties": st["parties"], "avgOverBy": st["avgOverBy"]})
		}
		recent := []M{}
		for i, r := range rows {
			if i >= 20 {
				break
			}
			recent = append(recent, M{"guestId": r.guestID, "name": r.name, "partySize": r.partySize, "quoted": r.quoted, "actual": r.actual, "host": r.host, "at": r.at})
		}
		return c.JSON(M{"days": days, "overall": upkeepStats(rows), "byHost": byHost, "bySize": bySize, "byHour": byHour, "recent": recent})
	})

	/* ---------- delivery check-in problems and supplier credits ---------- */
	rt.staff("GET /purchase-orders/{id}/issues", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT id FROM purchase_orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return notFound("Not found")
		}
		rows, err := c.All(upkeepIssueSQL+` WHERE i.po_id = ? ORDER BY i.id`, po["id"])
		if err != nil {
			return err
		}
		return c.JSON(upkeepIssueList(rows))
	})
	rt.staff("POST /purchase-orders/{id}/issues", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return notFound("Not found")
		}
		if str(po["status"]) == "cancelled" {
			return conflict("This order was cancelled")
		}
		b, err := c.Body(valid.Ordered("lineId", valid.Int().Positive(), "kind", valid.Enum("short", "damaged", "wrong", "quality"), "qty", valid.Number().Min(0.01).Max(1e6),
			"note", officeOpt(300), "photo", upkeepImage().Optional()))
		if err != nil {
			return err
		}
		line, err := c.One(`SELECT * FROM po_lines WHERE id = ? AND po_id = ?`, b["lineId"], po["id"])
		if err != nil {
			return err
		}
		if line == nil {
			return notFound("That item is not on this order")
		}
		qty := f64(b["qty"])
		credit := roundJS(qty * f64(line["cost_cents"]))
		r, err := c.Run(`INSERT INTO po_issues (po_id, line_id, ingredient_id, supplier_id, kind, qty, credit_cents, note, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
			po["id"], line["id"], line["ingredient_id"], orNil(po["supplier_id"]), b["kind"], qty, credit, orNil(b["note"]), c.U.ID, upkeepNowSQL())
		if err != nil {
			return err
		}
		if p := str(b["photo"]); p != "" {
			mm := upkeepImageRE.FindStringSubmatch(p)
			if _, err := c.Run(`INSERT INTO po_issue_photos (issue_id, mime, data) VALUES (?,?,?)`, r.LastID, mm[1], mm[2]); err != nil {
				return err
			}
		}
		if err := c.Audit("po.issue", fmt.Sprintf("PO %v: %s %s", po["id"], str(b["kind"]), fmtJSNum(qty))); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.JSON(M{"ok": true, "id": r.LastID, "creditCents": credit})
	})
	rt.staff("GET /delivery-issues", "manager", func(c *C) error {
		q := upkeepIssueSQL
		if c.Q("status") != "all" {
			q += ` WHERE i.status = 'open'`
		}
		rows, err := c.All(q + ` ORDER BY i.at DESC, i.id DESC LIMIT 300`)
		if err != nil {
			return err
		}
		open, err := c.One(`SELECT COUNT(*) n, COALESCE(SUM(credit_cents),0) c FROM po_issues WHERE status = 'open'`)
		if err != nil {
			return err
		}
		got, err := c.Val(`SELECT COALESCE(SUM(credit_cents),0) c FROM po_issues WHERE status = 'credited' AND resolved_at >= ?`, upkeepSince90())
		if err != nil {
			return err
		}
		return c.JSON(M{"list": upkeepIssueList(rows), "totals": M{"openCount": i64(open["n"]), "openCents": i64(open["c"]), "creditedCents90": i64(got)}})
	})
	rt.staff("POST /delivery-issues/{id}/resolve", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.One(`SELECT * FROM po_issues WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if i == nil {
			return notFound("Not found")
		}
		if str(i["status"]) != "open" {
			return conflict("This one is already settled")
		}
		b, err := c.Body(valid.Ordered("status", valid.Enum("credited", "declined"), "note", officeOpt(300), "creditCents", valid.Int().Min(0).Max(10_000_000).Optional()))
		if err != nil {
			return err
		}
		status := str(b["status"])
		credit := i64(i["credit_cents"])
		if v, ok := b["creditCents"]; status == "credited" && ok && v != nil {
			credit = i64(v)
		}
		var creditID any
		// a credit the supplier agreed to becomes a supplier credit, ready to take off their next bill
		if status == "credited" && credit > 0 && truthy(i["supplier_id"]) {
			g, err := c.One(`SELECT name FROM ingredients WHERE id = ?`, i["ingredient_id"])
			if err != nil {
				return err
			}
			name := ""
			if g != nil {
				name = str(g["name"])
			}
			item := upkeepCreditItem{Name: upkeepSlice16(name, 60), Qty: f64(i["qty"])}
			if n := str(i["note"]); n != "" {
				item.Note = upkeepSlice16(n, 80)
			}
			reason := str(i["kind"])
			if reason == "wrong" {
				reason = "wrong item"
			}
			r, err := c.Run(`INSERT INTO supplier_credits (supplier_id, po_id, amount_cents, reason, items, created_by, created_at) VALUES (?,?,?,?,?,?,?)`,
				i["supplier_id"], i["po_id"], credit, reason, counterStringify([]upkeepCreditItem{item}), c.U.ID, upkeepNowSQL())
			if err != nil {
				return err
			}
			creditID = r.LastID
		}
		if _, err := c.Run(`UPDATE po_issues SET status = ?, resolved_note = ?, credit_cents = ?, resolved_by = ?, resolved_at = ?, credit_id = ? WHERE id = ?`,
			status, orNil(b["note"]), credit, c.U.ID, upkeepNowSQL(), creditID, i["id"]); err != nil {
			return err
		}
		if err := c.Audit("po.issue."+status, fmt.Sprintf("#%v", i["id"])); err != nil {
			return err
		}
		c.Notify("purchasing")
		if creditID != nil {
			c.Notify("bills")
		}
		return c.JSON(M{"ok": true, "creditId": creditID})
	})
	rt.staff("GET /delivery-issues/{id}/photo", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT mime, data FROM po_issue_photos WHERE issue_id = ?`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return c.upkeepPhotoMissing()
		}
		return c.upkeepSendPhoto(p)
	})

	/* ---------- the guest card on the floor ---------- */
	rt.staff("GET /tables/{id}/guest", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.One(`SELECT t.id, t.guest_id, g.customer_id FROM tables t LEFT JOIN guests g ON g.id = t.guest_id WHERE t.id = ?`, id)
		if err != nil {
			return err
		}
		if t == nil {
			return notFound("Not found")
		}
		return c.JSON(M{"guestId": orNil(t["guest_id"]), "customerId": orNil(t["customer_id"])})
	})

	/* ---------- photos in lost and found ---------- */
	rt.staff("GET /office/lost-photos", "staff", func(c *C) error {
		rows, err := c.All(`SELECT item_id FROM lost_photos ORDER BY item_id`)
		if err != nil {
			return err
		}
		out := []any{}
		for _, x := range rows {
			out = append(out, x["item_id"])
		}
		return c.JSON(out)
	})
	rt.staff("PUT /office/lost/{id}/photo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		l, err := c.One(`SELECT id, description FROM lost_items WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if l == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("image", upkeepImage()))
		if err != nil {
			return err
		}
		mm := upkeepImageRE.FindStringSubmatch(str(b["image"]))
		if _, err := c.Run(`INSERT INTO lost_photos (item_id, mime, data) VALUES (?,?,?) ON CONFLICT(item_id) DO UPDATE SET mime = excluded.mime, data = excluded.data`, l["id"], mm[1], mm[2]); err != nil {
			return err
		}
		if err := c.Audit("lost.photo", str(l["description"])); err != nil {
			return err
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("DELETE /office/lost/{id}/photo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM lost_photos WHERE item_id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("office")
		return c.OK()
	})
	rt.staff("GET /office/lost/{id}/photo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT mime, data FROM lost_photos WHERE item_id = ?`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return c.upkeepPhotoMissing()
		}
		return c.upkeepSendPhoto(p)
	})

	/* ---------- missed temperature checks ---------- */
	rt.staff("GET /temps/overdue", "staff", func(c *C) error {
		list, err := c.upkeepOverdueTemps()
		if err != nil {
			return err
		}
		out := []M{}
		for _, u := range list {
			out = append(out, M{"unitId": u.unitID, "name": u.name, "lastAt": u.lastAt, "hoursSince": u.hoursSince})
		}
		return c.JSON(M{"everyHours": c.upkeepEveryHours(), "overdue": out})
	})
	a.G["tempOverdueSweep"] = func(c *C, args ...any) (any, error) { return nil, c.upkeepTempOverdueSweep() }
	a.every("temp overdue", 15*time.Minute, func(c *C) error { return c.upkeepTempOverdueSweep() })
}
