package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of sidework.js (round 29): breakage log and glassware par, linen service counts, the chemical safety
// binder, fryer oil, meal-break compliance, staff tastings of new dishes, bar bottles weighed for pour cost,
// injury and incident reports, sidework rotation, and valet / coat check tickets with a guest link.
// (The tables are created by migrations/0009_sidework.sql.)

func init() { modules = append(modules, (*App).registerSidework) }

var (
	sideworkDayRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	sideworkDataRE  = regexp.MustCompile(`^data:([a-z]+/[a-z]+);base64,(.+)$`)
	sideworkTokenRE = regexp.MustCompile(`^[a-f0-9]{24}$`)
	sideworkShift   = map[string]int{"open": 0, "mid": 1, "close": 2}
	sideworkClaimSt = map[string]int{"requested": 0, "ready": 1, "in": 2}
)

const sideworkSheetPat = `^data:(application/pdf|image/png|image/jpeg);base64,[A-Za-z0-9+/=]+$`

func sideworkSheet() *valid.StringS {
	return valid.String().Max(2_000_000).RegexMsg(sideworkSheetPat, "Use a PDF, PNG or JPEG file")
}

// sideworkSplit is splitData(s): the mime type and the base64 part of a data URL.
func sideworkSplit(s string) (string, string) {
	m := sideworkDataRE.FindStringSubmatch(s)
	if m == nil {
		return "", ""
	}
	return m[1], m[2]
}

// sideworkAgo is agoSql(days).
func sideworkAgo(days int) string {
	return opsFmtSQL(time.Now().Add(-time.Duration(days) * 24 * time.Hour))
}

// sideworkDaysQ is daysQ(v, def, max).
func sideworkDaysQ(v string, def, max int) int {
	if n, ok := huddleJSNumber(v); ok && n == math.Trunc(n) && n >= 1 && n <= float64(max) {
		return int(n)
	}
	return def
}

// sideworkNumOr is Number(s) || def.
// sideworkBreakReason is the plain reason a long shift needs a break: "Under 18: needs a 30-minute break after 5 hours".
func sideworkBreakReason(minor bool, need, limit float64) string {
	lead := "Needs"
	if minor {
		lead = "Under 18: needs"
	}
	return lead + " a " + fmtJSNum(need) + "-minute break after " + fmtJSNum(limit) + " hours"
}

func sideworkNumOr(s string, def float64) float64 {
	n, ok := huddleJSNumber(s)
	if !ok || math.IsNaN(n) || n == 0 {
		return def
	}
	return n
}

// sideworkLocalDateOf is localDateOf(ts): the business day of a stored UTC timestamp.
func sideworkLocalDateOf(ts any, tz string) any {
	if ts == nil {
		return nil
	}
	t, ok := upkeepParseTS(str(ts))
	if !ok {
		return nil
	}
	return t.In(loadTZ(tz)).Format("2006-01-02")
}

func sideworkFirst(n string) string { return strings.SplitN(n, " ", 2)[0] }

func sideworkSlugQ(c *C) string {
	if c.Slug() == "main" {
		return ""
	}
	return "?l=" + c.Slug()
}

func (c *C) sideworkBiz() string { return c.S()["business_name"] }

func (c *C) sideworkPush(roles []string, payload M) {
	c.a.pushToUsers(c.Ctx, c.Tx, roles, payload, 0)
}

// sideworkSameName is sameName(table, name, not).
func (c *C) sideworkSameName(table, name string, not int64) (bool, error) {
	r, err := c.One(`SELECT 1 x FROM `+table+` WHERE active = 1 AND LOWER(name) = LOWER(? COLLATE "C") AND id <> ?`, name, not)
	return r != nil, err
}

// sideworkActive loads an active row by id or answers 404.
func (c *C) sideworkActive(table string, id any) (store.Row, error) {
	r, err := c.One(`SELECT * FROM `+table+` WHERE id = ? AND active = 1`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	return r, nil
}

// sideworkSend sends a stored file, or the raw 404 when there is none.
func (c *C) sideworkSend(p store.Row) error {
	if p == nil {
		return c.upkeepPhotoMissing()
	}
	return c.upkeepSendPhoto(p)
}

/* ---------- breakage and glassware par ---------- */

func sideworkWareSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "category", valid.Enum("glass", "plate", "bowl", "cutlery", "other"),
		"unitCostCents", valid.Int().Min(0).Max(1_000_000), "onHand", valid.Int().Min(0).Max(100_000), "par", valid.Int().Min(0).Max(100_000))
}

func sideworkWareView(w store.Row) M {
	par, on := i64(w["par"]), i64(w["on_hand"])
	return M{"id": w["id"], "name": w["name"], "category": w["category"], "unitCostCents": i64(w["unit_cost_cents"]), "onHand": on, "par": par, "low": par > 0 && on < par}
}

/* ---------- chemical safety binder ---------- */

func (c *C) sideworkChemList(withUpdated bool) ([]M, error) {
	rows, err := c.All(`SELECT c.*, (SELECT 1 FROM chemical_sheets s WHERE s.chem_id = c.id) has_sheet FROM chemicals c WHERE c.active = 1 ORDER BY c.name, c.id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, x := range rows {
		m := M{"id": x["id"], "name": x["name"], "maker": str(x["maker"]), "useFor": str(x["use_for"]), "hazard": x["hazard"], "ppe": str(x["ppe"]), "firstAid": str(x["first_aid"]),
			"location": str(x["location"]), "sheet": truthy(x["has_sheet"])}
		if withUpdated {
			m["updatedAt"] = x["updated_at"]
		}
		out = append(out, m)
	}
	return out, nil
}

func (c *C) sideworkSheetOf(id any) (store.Row, error) {
	return c.One(`SELECT s.mime, s.data FROM chemical_sheets s JOIN chemicals c ON c.id = s.chem_id AND c.active = 1 WHERE s.chem_id = ?`, id)
}

func (c *C) sideworkQR(link string) error {
	svg, err := qrSVG(link, 1, "#0b0b12", "", false)
	if err != nil {
		return err
	}
	return c.JSON(M{"link": link, "svg": svg})
}

/* ---------- fryer oil ---------- */

func (c *C) sideworkOilMax() float64 { return sideworkNumOr(c.S()["oil_tpm_max"], 24) }

func (c *C) sideworkFryers() ([]M, error) {
	max := c.sideworkOilMax()
	now := store.Now()
	rows, err := c.All(`SELECT id, name FROM equipment WHERE active = 1 AND (LOWER(name) LIKE '%fry%' OR id IN (SELECT equipment_id FROM oil_logs)) ORDER BY name COLLATE "C", id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, e := range rows {
		ch, err := c.One(`SELECT at, id FROM oil_logs WHERE equipment_id = ? AND kind = 'change' ORDER BY at DESC, id DESC LIMIT 1`, e["id"])
		if err != nil {
			return nil, err
		}
		t, err := c.One(`SELECT tpm, at, id FROM oil_logs WHERE equipment_id = ? AND kind = 'test' ORDER BY at DESC, id DESC LIMIT 1`, e["id"])
		if err != nil {
			return nil, err
		}
		var chID int64
		var lastChange, daysSince any
		if ch != nil {
			chID = i64(ch["id"])
			lastChange = ch["at"]
			m := upkeepMinutesBetween(str(ch["at"]), now)
			if math.IsNaN(m) {
				daysSince = nil
			} else {
				daysSince = int64(math.Floor(math.Max(0, m) / 1440))
			}
		}
		counts := t != nil && i64(t["id"]) > chID
		var lastTpm, lastAt any
		needs := false
		if counts {
			lastTpm, lastAt = t["tpm"], t["at"]
			needs = t["tpm"] != nil && f64(t["tpm"]) >= max
		}
		out = append(out, M{"id": e["id"], "name": e["name"], "lastChange": lastChange, "daysSinceChange": daysSince, "lastTpm": lastTpm, "lastTestAt": lastAt, "needsChange": needs})
	}
	return out, nil
}

/* ---------- sidework rotation ---------- */

type sideworkTask struct {
	id    int64
	name  string
	shift string
	area  string
}

func (c *C) sideworkTasks() ([]sideworkTask, error) {
	rows, err := c.All(`SELECT * FROM sidework_tasks WHERE active = 1`)
	if err != nil {
		return nil, err
	}
	out := []sideworkTask{}
	for _, r := range rows {
		out = append(out, sideworkTask{i64(r["id"]), str(r["name"]), str(r["shift"]), str(r["area"])})
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if sideworkShift[a.shift] != sideworkShift[b.shift] {
			return sideworkShift[a.shift] < sideworkShift[b.shift]
		}
		if x := upkeepCmp(a.name, b.name); x != 0 {
			return x < 0
		}
		return a.id < b.id
	})
	return out, nil
}

// sideworkDayOf is dayOf(v): today when empty, else a YYYY-MM-DD shaped day.
func (c *C) sideworkDayOf(v any, present bool) (string, error) {
	if !present || v == "" {
		return officeToday(c), nil
	}
	s, ok := v.(string)
	if !ok || !sideworkDayRE.MatchString(s) {
		return "", bad("Pick a real day")
	}
	return s, nil
}

func (c *C) sideworkCandidates(day string) ([]store.Row, error) {
	q := `SELECT id, name FROM users WHERE active = 1 AND (id IN (SELECT user_id FROM schedule WHERE substr(start_local,1,10) = ?)`
	if day == officeToday(c) {
		q += ` OR id IN (SELECT user_id FROM shifts WHERE clock_out IS NULL)`
	}
	return c.All(q+`) ORDER BY name COLLATE "C", id`, day)
}

func (c *C) sideworkDayList(day string) ([]M, error) {
	rows, err := c.All(`SELECT d.*, t.name, t.shift, t.area, u.name who, b.name done_name FROM sidework_days d JOIN sidework_tasks t ON t.id = d.task_id LEFT JOIN users u ON u.id = d.user_id LEFT JOIN users b ON b.id = d.done_by WHERE d.day = ?`, day)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		sa, sb := sideworkShift[str(a["shift"])], sideworkShift[str(b["shift"])]
		if sa != sb {
			return sa < sb
		}
		if x := upkeepCmp(str(a["name"]), str(b["name"])); x != 0 {
			return x < 0
		}
		return i64(a["task_id"]) < i64(b["task_id"])
	})
	out := []M{}
	for _, d := range rows {
		out = append(out, M{"taskId": d["task_id"], "name": d["name"], "shift": d["shift"], "area": str(d["area"]), "userId": d["user_id"], "assignee": orNil(d["who"]),
			"done": truthy(d["done_at"]), "doneAt": orNil(d["done_at"]), "doneBy": orNil(d["done_name"])})
	}
	return out, nil
}

func (c *C) sideworkMarkDone(user *auth.User, day string, taskID int64, done bool) error {
	d, err := c.One(`SELECT * FROM sidework_days WHERE day = ? AND task_id = ?`, day, taskID)
	if err != nil {
		return err
	}
	if d == nil {
		return notFound("Not found")
	}
	if i64(d["user_id"]) != user.ID && user.Role != "manager" && user.Role != "owner" {
		return forbidden("That one is someone else's")
	}
	var at, by any
	if done {
		at, by = store.Now(), user.ID
	}
	if _, err := c.Run(`UPDATE sidework_days SET done_at = ?, done_by = ? WHERE day = ? AND task_id = ?`, at, by, day, taskID); err != nil {
		return err
	}
	c.Notify("sidework")
	return nil
}

/* ---------- valet and coat check ---------- */

func (c *C) sideworkClaimLink(token any) string {
	return c.PublicBase() + "/c/" + str(token) + sideworkSlugQ(c)
}

func (c *C) sideworkClaimView(t store.Row) M {
	return M{"id": t["id"], "kind": t["kind"], "number": t["number"], "name": str(t["name"]), "phone": str(t["phone"]), "details": str(t["details"]), "spot": str(t["spot"]),
		"status": t["status"], "guestId": orNil(t["guest_id"]), "at": t["at"], "requestedAt": orNil(t["requested_at"]), "readyAt": orNil(t["ready_at"]), "outAt": orNil(t["out_at"]),
		"link": c.sideworkClaimLink(t["token"])}
}

func (c *C) sideworkClaim(id any) (store.Row, error) {
	t, err := c.One(`SELECT * FROM claim_tickets WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, notFound("Not found")
	}
	return t, nil
}

func (c *C) sideworkByToken(token string) (store.Row, error) {
	if !sideworkTokenRE.MatchString(token) {
		return nil, notFound("Not found")
	}
	t, err := c.One(`SELECT * FROM claim_tickets WHERE token = ?`, token)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, notFound("Not found")
	}
	return t, nil
}

/* ---------- incidents ---------- */

func (c *C) sideworkVisible(id any) (store.Row, error) {
	i, err := c.One(`SELECT * FROM incidents WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if i == nil || (!officeIsMgr(c) && i64(i["reported_by"]) != c.U.ID) {
		return nil, notFound("Not found")
	}
	return i, nil
}

type sideworkWitness struct {
	Name  string `json:"name"`
	Phone string `json:"phone"`
}

func sideworkR1(x float64) float64 { return huddleR1(x) }

func sideworkMax0(x int64) int64 {
	if x < 0 {
		return 0
	}
	return x
}

func (a *App) registerSidework(rt *router) {
	/* ================= breakage and glassware par ================= */
	rt.staff("GET /ware", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM ware_items WHERE active = 1 ORDER BY category, name, id`)
		if err != nil {
			return err
		}
		items := []M{}
		reorder := []M{}
		for _, w := range rows {
			v := sideworkWareView(w)
			items = append(items, v)
			if v["low"].(bool) {
				need := i64(v["par"]) - i64(v["onHand"])
				reorder = append(reorder, M{"id": v["id"], "name": v["name"], "need": need, "costCents": need * i64(v["unitCostCents"])})
			}
		}
		return c.JSON(M{"items": items, "reorder": reorder})
	})
	rt.staff("POST /ware", "manager", func(c *C) error {
		b, err := c.Body(sideworkWareSchema())
		if err != nil {
			return err
		}
		if dup, err := c.sideworkSameName("ware_items", str(b["name"]), 0); err != nil {
			return err
		} else if dup {
			return conflict("That item is already on the list")
		}
		r, err := c.Run(`INSERT INTO ware_items (name, category, unit_cost_cents, on_hand, par) VALUES (?,?,?,?,?)`, b["name"], b["category"], b["unitCostCents"], b["onHand"], b["par"])
		if err != nil {
			return err
		}
		if err := c.Audit("ware.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("ware")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /ware/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.sideworkActive("ware_items", id)
		if err != nil {
			return err
		}
		b, err := c.Body(sideworkWareSchema())
		if err != nil {
			return err
		}
		if dup, err := c.sideworkSameName("ware_items", str(b["name"]), i64(w["id"])); err != nil {
			return err
		} else if dup {
			return conflict("That item is already on the list")
		}
		if _, err := c.Run(`UPDATE ware_items SET name = ?, category = ?, unit_cost_cents = ?, on_hand = ?, par = ? WHERE id = ?`, b["name"], b["category"], b["unitCostCents"], b["onHand"], b["par"], w["id"]); err != nil {
			return err
		}
		if err := c.Audit("ware.edit", str(b["name"])); err != nil {
			return err
		}
		c.Notify("ware")
		return c.OK()
	})
	rt.staff("DELETE /ware/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.sideworkActive("ware_items", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE ware_items SET active = 0 WHERE id = ?`, w["id"]); err != nil {
			return err
		}
		if err := c.Audit("ware.remove", str(w["name"])); err != nil {
			return err
		}
		c.Notify("ware")
		return c.OK()
	})
	rt.staff("POST /ware/{id}/broke", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.sideworkActive("ware_items", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("qty", valid.Int().Min(1).Max(500), "note", officeOpt(200)))
		if err != nil {
			return err
		}
		qty := i64(b["qty"])
		was, par := i64(w["on_hand"]), i64(w["par"])
		onHand := sideworkMax0(was - qty)
		if _, err := c.Run(`INSERT INTO breakage (ware_id, qty, cost_cents, note, user_id, at) VALUES (?,?,?,?,?,?)`, w["id"], qty, qty*i64(w["unit_cost_cents"]), orNil(b["note"]), c.U.ID, store.Now()); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE ware_items SET on_hand = ? WHERE id = ?`, onHand, w["id"]); err != nil {
			return err
		}
		low := par > 0 && onHand < par
		if low && !(was < par) {
			c.upkeepTellManagers(fmt.Sprintf("%s: %s below par", c.sideworkBiz(), str(w["name"])), fmt.Sprintf("%d left, par is %d. Time to reorder.", onHand, par), "/breakage", fmt.Sprintf("ware-%v", w["id"]))
		}
		if err := c.Audit("ware.broke", fmt.Sprintf("%d × %s", qty, str(w["name"]))); err != nil {
			return err
		}
		c.Notify("ware")
		return c.JSON(M{"ok": true, "onHand": onHand, "low": low})
	})
	rt.staff("GET /breakage", "manager", func(c *C) error {
		days := sideworkDaysQ(c.Q("days"), 30, 365)
		since, _ := opsDayBounds(addDays(officeToday(c), -(days-1)), opsTZ(c))
		rows, err := c.All(`SELECT b.*, w.name, u.name by_name FROM breakage b JOIN ware_items w ON w.id = b.ware_id LEFT JOIN users u ON u.id = b.user_id WHERE b.at >= ? ORDER BY b.at DESC, b.id DESC`, since)
		if err != nil {
			return err
		}
		type agg struct {
			id         int64
			name       string
			qty, cents int64
		}
		by := map[int64]*agg{}
		order := []*agg{}
		var count, cents int64
		recent := []M{}
		for i, r := range rows {
			wid := i64(r["ware_id"])
			x := by[wid]
			if x == nil {
				x = &agg{id: wid, name: str(r["name"])}
				by[wid] = x
				order = append(order, x)
			}
			x.qty += i64(r["qty"])
			x.cents += i64(r["cost_cents"])
			count += i64(r["qty"])
			cents += i64(r["cost_cents"])
			if i < 50 {
				recent = append(recent, M{"id": r["id"], "wareId": r["ware_id"], "name": r["name"], "qty": r["qty"], "costCents": r["cost_cents"], "note": str(r["note"]), "by": orNil(r["by_name"]), "at": r["at"]})
			}
		}
		sort.SliceStable(order, func(i, j int) bool {
			a, b := order[i], order[j]
			if a.cents != b.cents {
				return a.cents > b.cents
			}
			if a.qty != b.qty {
				return a.qty > b.qty
			}
			if x := upkeepCmp(a.name, b.name); x != 0 {
				return x < 0
			}
			return a.id < b.id
		})
		byItem := []M{}
		for _, x := range order {
			byItem = append(byItem, M{"wareId": x.id, "name": x.name, "qty": x.qty, "cents": x.cents})
		}
		return c.JSON(M{"days": days, "totals": M{"count": count, "cents": cents}, "byItem": byItem, "recent": recent})
	})

	/* ================= linen service ================= */
	linenSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "unitCostCents", valid.Int().Min(0).Max(100_000), "par", valid.Int().Min(0).Max(100_000))
	}
	rt.staff("GET /linens", "manager", func(c *C) error {
		trows, err := c.All(`SELECT * FROM linen_types WHERE active = 1 ORDER BY name, id`)
		if err != nil {
			return err
		}
		types := []M{}
		for _, t := range trows {
			types = append(types, M{"id": t["id"], "name": t["name"], "unitCostCents": t["unit_cost_cents"], "par": t["par"]})
		}
		drows, err := c.All(`SELECT d.*, u.name by_name FROM linen_drops d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.at DESC, d.id DESC LIMIT 20`)
		if err != nil {
			return err
		}
		lines := []store.Row{}
		if len(drows) > 0 {
			ids := []any{}
			for _, d := range drows {
				ids = append(ids, d["id"])
			}
			ph := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
			if lines, err = c.All(`SELECT l.*, t.name FROM linen_lines l JOIN linen_types t ON t.id = l.type_id WHERE l.drop_id IN (`+ph+`) ORDER BY t.name, t.id`, ids...); err != nil {
				return err
			}
		}
		short := func(l store.Row) int64 { return sideworkMax0(i64(l["invoiced"]) - i64(l["received"])) }
		drops := []M{}
		for _, d := range drows {
			ls := []M{}
			var sc, scents int64
			for _, l := range lines {
				if i64(l["drop_id"]) != i64(d["id"]) {
					continue
				}
				s := short(l)
				ls = append(ls, M{"typeId": l["type_id"], "name": l["name"], "invoiced": l["invoiced"], "received": l["received"], "soiled": l["soiled"], "short": s})
				sc += s
				scents += s * i64(l["unit_cost_cents"])
			}
			drops = append(drops, M{"id": d["id"], "at": d["at"], "note": str(d["note"]), "by": orNil(d["by_name"]), "lines": ls, "shortCount": sc, "shortCents": scents})
		}
		since := sideworkAgo(90)
		recent, err := c.All(`SELECT l.*, t.name FROM linen_lines l JOIN linen_drops d ON d.id = l.drop_id JOIN linen_types t ON t.id = l.type_id WHERE d.at >= ?`, since)
		if err != nil {
			return err
		}
		type agg struct {
			id           int64
			name         any
			short, cents int64
		}
		by := map[int64]*agg{}
		order := []*agg{}
		for _, l := range recent {
			s := short(l)
			if s == 0 {
				continue
			}
			tid := i64(l["type_id"])
			x := by[tid]
			if x == nil {
				x = &agg{id: tid, name: l["name"]}
				by[tid] = x
				order = append(order, x)
			}
			x.short += s
			x.cents += s * i64(l["unit_cost_cents"])
		}
		sort.SliceStable(order, func(i, j int) bool {
			a, b := order[i], order[j]
			if a.cents != b.cents {
				return a.cents > b.cents
			}
			if a.short != b.short {
				return a.short > b.short
			}
			return a.id < b.id
		})
		byType := []M{}
		var tShort, tCents int64
		for _, x := range order {
			byType = append(byType, M{"typeId": x.id, "name": x.name, "short": x.short, "cents": x.cents})
			tShort += x.short
			tCents += x.cents
		}
		n, err := c.N(`SELECT COUNT(*) n FROM linen_drops WHERE at >= ?`, since)
		if err != nil {
			return err
		}
		return c.JSON(M{"types": types, "drops": drops, "totals90": M{"drops": n, "short": tShort, "cents": tCents}, "byType90": byType})
	})
	rt.staff("POST /linens/types", "manager", func(c *C) error {
		b, err := c.Body(linenSchema())
		if err != nil {
			return err
		}
		if dup, err := c.sideworkSameName("linen_types", str(b["name"]), 0); err != nil {
			return err
		} else if dup {
			return conflict("That linen is already on the list")
		}
		r, err := c.Run(`INSERT INTO linen_types (name, unit_cost_cents, par) VALUES (?,?,?)`, b["name"], b["unitCostCents"], b["par"])
		if err != nil {
			return err
		}
		c.Notify("linens")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /linens/types/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.sideworkActive("linen_types", id)
		if err != nil {
			return err
		}
		b, err := c.Body(linenSchema())
		if err != nil {
			return err
		}
		if dup, err := c.sideworkSameName("linen_types", str(b["name"]), i64(t["id"])); err != nil {
			return err
		} else if dup {
			return conflict("That linen is already on the list")
		}
		if _, err := c.Run(`UPDATE linen_types SET name = ?, unit_cost_cents = ?, par = ? WHERE id = ?`, b["name"], b["unitCostCents"], b["par"], t["id"]); err != nil {
			return err
		}
		c.Notify("linens")
		return c.OK()
	})
	rt.staff("DELETE /linens/types/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.sideworkActive("linen_types", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE linen_types SET active = 0 WHERE id = ?`, t["id"]); err != nil {
			return err
		}
		c.Notify("linens")
		return c.OK()
	})
	rt.staff("POST /linens/drops", "manager", func(c *C) error {
		n := func() *valid.NumberS { return valid.Int().Min(0).Max(10_000) }
		b, err := c.Body(valid.Ordered("note", officeOpt(200), "lines", valid.Array(valid.Ordered("typeId", valid.Int().Positive(), "invoiced", n(), "received", n(), "soiled", n())).MinMsg(1, "Count at least one item").Max(50)))
		if err != nil {
			return err
		}
		lines, _ := b["lines"].([]any)
		seen := map[int64]bool{}
		for _, l := range lines {
			seen[i64(l.(M)["typeId"])] = true
		}
		if len(seen) != len(lines) {
			return bad("Each linen once")
		}
		types := []store.Row{}
		for _, l := range lines {
			t, err := c.One(`SELECT * FROM linen_types WHERE id = ? AND active = 1`, l.(M)["typeId"])
			if err != nil {
				return err
			}
			if t == nil {
				return notFound("That linen is not on the list")
			}
			types = append(types, t)
		}
		r, err := c.Run(`INSERT INTO linen_drops (note, user_id, at) VALUES (?,?,?)`, orNil(b["note"]), c.U.ID, store.Now())
		if err != nil {
			return err
		}
		var sc, scents int64
		for i, x := range lines {
			l := x.(M)
			if _, err := c.Run(`INSERT INTO linen_lines (drop_id, type_id, invoiced, received, soiled, unit_cost_cents) VALUES (?,?,?,?,?,?)`, r.LastID, l["typeId"], l["invoiced"], l["received"], l["soiled"], types[i]["unit_cost_cents"]); err != nil {
				return err
			}
			s := sideworkMax0(i64(l["invoiced"]) - i64(l["received"]))
			sc += s
			scents += s * i64(types[i]["unit_cost_cents"])
		}
		if err := c.Audit("linens.drop", fmt.Sprintf("%d short", sc)); err != nil {
			return err
		}
		c.Notify("linens")
		return c.JSON(M{"ok": true, "id": r.LastID, "shortCount": sc, "shortCents": scents})
	})

	/* ================= chemical safety binder ================= */
	chemSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "maker", valid.String().Trim().Max(80).Default(""), "useFor", valid.String().Trim().Max(120).Default(""),
			"hazard", valid.Enum("none", "irritant", "corrosive", "flammable", "toxic", "oxidizer").Default("none"), "ppe", valid.String().Trim().Max(200).Default(""),
			"firstAid", valid.String().Trim().Max(500).Default(""), "location", valid.String().Trim().Max(80).Default(""))
	}
	rt.staff("GET /chemicals", "staff", func(c *C) error {
		list, err := c.sideworkChemList(true)
		if err != nil {
			return err
		}
		return c.JSON(list)
	})
	rt.staff("POST /chemicals", "manager", func(c *C) error {
		b, err := c.Body(chemSchema())
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO chemicals (name, maker, use_for, hazard, ppe, first_aid, location, updated_at) VALUES (?,?,?,?,?,?,?,?)`, b["name"], b["maker"], b["useFor"], b["hazard"], b["ppe"], b["firstAid"], b["location"], store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("chemical.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("chemicals")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /chemicals/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.sideworkActive("chemicals", id)
		if err != nil {
			return err
		}
		b, err := c.Body(chemSchema())
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE chemicals SET name = ?, maker = ?, use_for = ?, hazard = ?, ppe = ?, first_aid = ?, location = ?, updated_at = ? WHERE id = ?`, b["name"], b["maker"], b["useFor"], b["hazard"], b["ppe"], b["firstAid"], b["location"], store.Now(), ch["id"]); err != nil {
			return err
		}
		if err := c.Audit("chemical.edit", str(b["name"])); err != nil {
			return err
		}
		c.Notify("chemicals")
		return c.OK()
	})
	rt.staff("DELETE /chemicals/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.sideworkActive("chemicals", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE chemicals SET active = 0 WHERE id = ?`, ch["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM chemical_sheets WHERE chem_id = ?`, ch["id"]); err != nil {
			return err
		}
		if err := c.Audit("chemical.remove", str(ch["name"])); err != nil {
			return err
		}
		c.Notify("chemicals")
		return c.OK()
	})
	rt.staff("PUT /chemicals/{id}/sheet", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.sideworkActive("chemicals", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("file", sideworkSheet()))
		if err != nil {
			return err
		}
		mime, data := sideworkSplit(str(b["file"]))
		if _, err := c.Run(`INSERT INTO chemical_sheets (chem_id, mime, data) VALUES (?,?,?) ON CONFLICT(chem_id) DO UPDATE SET mime = excluded.mime, data = excluded.data`, ch["id"], mime, data); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE chemicals SET updated_at = ? WHERE id = ?`, store.Now(), ch["id"]); err != nil {
			return err
		}
		if err := c.Audit("chemical.sheet", str(ch["name"])); err != nil {
			return err
		}
		c.Notify("chemicals")
		return c.OK()
	})
	rt.staff("DELETE /chemicals/{id}/sheet", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.sideworkActive("chemicals", id)
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM chemical_sheets WHERE chem_id = ?`, ch["id"])
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("chemicals")
		return c.OK()
	})
	rt.staff("GET /chemicals/{id}/sheet", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.sideworkSheetOf(id)
		if err != nil {
			return err
		}
		return c.sideworkSend(s)
	})
	rt.staff("GET /chemicals-qr", "manager", func(c *C) error {
		return c.sideworkQR(c.PublicBase() + "/sds" + sideworkSlugQ(c))
	})
	// Safety sheets have to be reachable by every worker without a login, so the binder is public and read-only.
	rt.pub("GET /api/public/sds", func(c *C) error {
		list, err := c.sideworkChemList(false)
		if err != nil {
			return err
		}
		return c.JSON(M{"business": c.sideworkBiz(), "list": list})
	}, a.publicLim())
	rt.pub("GET /api/public/sds/{id}/sheet", func(c *C) error {
		n, ok := huddleJSNumber(c.Param("id"))
		if !ok || math.IsInf(n, 0) || n != math.Trunc(n) || n <= 0 {
			return c.upkeepPhotoMissing()
		}
		s, err := c.sideworkSheetOf(int64(n))
		if err != nil {
			return err
		}
		return c.sideworkSend(s)
	}, a.publicLim())

	/* ================= fryer oil ================= */
	rt.staff("GET /oil", "staff", func(c *C) error {
		days := sideworkDaysQ(c.Q("days"), 30, 180)
		rows, err := c.All(`SELECT o.*, e.name fryer, u.name by_name FROM oil_logs o JOIN equipment e ON e.id = o.equipment_id LEFT JOIN users u ON u.id = o.user_id WHERE o.at >= ? ORDER BY o.at DESC, o.id DESC`, sideworkAgo(days))
		if err != nil {
			return err
		}
		fr, err := c.sideworkFryers()
		if err != nil {
			return err
		}
		var cost int64
		var liters float64
		changes, filters, tests := 0, 0, 0
		recent := []M{}
		for i, r := range rows {
			cost += i64(r["cost_cents"])
			if r["liters"] != nil {
				liters += f64(r["liters"])
			}
			switch str(r["kind"]) {
			case "change":
				changes++
			case "filter":
				filters++
			case "test":
				tests++
			}
			if i < 50 {
				recent = append(recent, M{"id": r["id"], "equipmentId": r["equipment_id"], "fryer": r["fryer"], "kind": r["kind"], "tpm": r["tpm"], "liters": r["liters"], "costCents": r["cost_cents"],
					"note": str(r["note"]), "by": orNil(r["by_name"]), "at": r["at"]})
			}
		}
		return c.JSON(M{"days": days, "tpmMax": c.sideworkOilMax(), "fryers": fr, "recent": recent,
			"totals": M{"changes": changes, "filters": filters, "tests": tests, "liters": sideworkR1(liters), "costCents": cost, "perWeekCents": roundJS(float64(cost*7) / float64(days))}})
	})
	rt.staff("POST /oil", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("equipmentId", valid.Int().Positive(), "kind", valid.Enum("change", "filter", "test", "topup"), "tpm", valid.Number().Min(0).Max(60).Optional(),
			"liters", valid.Number().Min(0).Max(200).Optional(), "costCents", valid.Int().Min(0).Max(1_000_000).Default(0), "note", officeOpt(200)))
		if err != nil {
			return err
		}
		e, err := c.One(`SELECT id, name FROM equipment WHERE id = ? AND active = 1`, b["equipmentId"])
		if err != nil {
			return err
		}
		if e == nil {
			return notFound("Not found")
		}
		kind := str(b["kind"])
		_, hasTpm := b["tpm"]
		if kind == "test" && !hasTpm {
			return bad("Type the test strip reading")
		}
		var tpm, liters any
		if kind == "test" {
			tpm = f64(b["tpm"])
		}
		if v, ok := b["liters"]; ok && (kind == "change" || kind == "topup") {
			liters = f64(v)
		}
		var cost int64
		if officeIsMgr(c) {
			cost = i64(b["costCents"])
		}
		r, err := c.Run(`INSERT INTO oil_logs (equipment_id, kind, tpm, liters, cost_cents, note, user_id, at) VALUES (?,?,?,?,?,?,?,?)`, e["id"], kind, tpm, liters, cost, orNil(b["note"]), c.U.ID, store.Now())
		if err != nil {
			return err
		}
		max := c.sideworkOilMax()
		needs := kind == "test" && f64(tpm) >= max
		if needs {
			c.upkeepTellManagers(fmt.Sprintf("%s: change the oil in %s", c.sideworkBiz(), str(e["name"])), fmt.Sprintf("Test strip read %s%%. The limit is %s%%.", fmtJSNum(f64(tpm)), fmtJSNum(max)), "/fryer-oil", fmt.Sprintf("oil-%v", e["id"]))
		}
		if err := c.Audit("oil."+kind, str(e["name"])); err != nil {
			return err
		}
		c.Notify("oil")
		return c.JSON(M{"ok": true, "id": r.LastID, "needsChange": needs})
	})
	rt.staff("DELETE /oil/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM oil_logs WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		c.Notify("oil")
		return c.OK()
	})

	/* ================= meal-break compliance ================= */
	// Closed shifts longer than the break line with no break or a short one: per shift (with clock-in and clock-out
	// times), per person and per payroll week. ?weeks=1..8 (default 2); the older ?days=1..62 still works.
	rt.staff("GET /breaks/compliance", "manager", func(c *C) error {
		s := c.S()
		after := sideworkNumOr(s["break_after_hours"], 6)
		minM := sideworkNumOr(s["break_minutes_planned"], 30)
		days := sideworkDaysQ(c.Q("days"), 14, 62)
		if wq, ok := huddleJSNumber(c.Q("weeks")); ok && wq == math.Trunc(wq) && wq >= 1 && wq <= 8 {
			days = int(wq) * 7
		}
		tz := opsTZ(c)
		loc := loadTZ(tz)
		today := officeToday(c)
		from := addDays(today, -(days - 1))
		since, _ := opsDayBounds(from, tz)
		wsDow := payWeekStartDow(s)
		weekOf := func(d string) string { return addDays(d, -((dow(d) - wsDow + 7) % 7)) }
		clockOf := func(ts any) string {
			t, ok := upkeepParseTS(str(ts))
			if !ok {
				return ""
			}
			return t.In(loc).Format("15:04")
		}
		// Staff under 18 on the shift date follow their own break rule (minor_break_after_hours, 0 = off, and minor_break_min).
		minorAfter := 0.0
		if ma, ok := huddleJSNumber(s["minor_break_after_hours"]); ok && !math.IsNaN(ma) && !math.IsInf(ma, 0) && ma > 0 {
			minorAfter = ma
		}
		minorMin := sideworkNumOr(s["minor_break_min"], 30)
		births := map[int64]string{}
		mrows, err := c.All(`SELECT user_id, birth_date FROM minor_staff`)
		if err != nil {
			return err
		}
		for _, m := range mrows {
			births[i64(m["user_id"])] = str(m["birth_date"])
		}
		rows, err := c.All(`SELECT s.id, s.user_id, s.clock_in, s.clock_out, s.break_minutes, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NOT NULL AND s.clock_in >= ? ORDER BY s.clock_in DESC, s.id DESC`, since)
		if err != nil {
			return err
		}
		type agg struct {
			id           int64
			name         string
			shifts, miss int
		}
		type week struct {
			start      string
			long, miss int
			people     map[int64]*agg
			order      []*agg
		}
		sortAgg := func(xs []*agg) []M {
			people := []*agg{}
			for _, x := range xs {
				if x.miss > 0 {
					people = append(people, x)
				}
			}
			sort.SliceStable(people, func(i, j int) bool {
				a, b := people[i], people[j]
				if a.miss != b.miss {
					return a.miss > b.miss
				}
				if x := upkeepCmp(a.name, b.name); x != 0 {
					return x < 0
				}
				return a.id < b.id
			})
			out := []M{}
			for _, x := range people {
				out = append(out, M{"userId": x.id, "name": x.name, "shifts": x.shifts, "missed": x.miss})
			}
			return out
		}
		by := map[int64]*agg{}
		order := []*agg{}
		weeks := map[string]*week{}
		weekKeys := []string{}
		missed := []M{}
		long := 0
		for _, r := range rows {
			hours := upkeepMinutesBetween(str(r["clock_in"]), str(r["clock_out"])) / 60
			uid := i64(r["user_id"])
			date := str(sideworkLocalDateOf(r["clock_in"], tz))
			b, isMinor := births[uid]
			minor := minorAfter > 0 && isMinor && backbarAgeOn(b, date) < 18
			limit, need := after, minM
			if minor {
				limit, need = minorAfter, minorMin
			}
			if !(hours > limit) {
				continue
			}
			long++
			brk := i64(r["break_minutes"])
			x := by[uid]
			if x == nil {
				x = &agg{id: uid, name: str(r["name"])}
				by[uid] = x
				order = append(order, x)
			}
			wk := weekOf(date)
			w := weeks[wk]
			if w == nil {
				w = &week{start: wk, people: map[int64]*agg{}}
				weeks[wk] = w
				weekKeys = append(weekKeys, wk)
			}
			p := w.people[uid]
			if p == nil {
				p = &agg{id: uid, name: str(r["name"])}
				w.people[uid] = p
				w.order = append(w.order, p)
			}
			x.shifts++
			w.long++
			p.shifts++
			if float64(brk) < need {
				x.miss++
				w.miss++
				p.miss++
				problem := "short"
				if brk == 0 {
					problem = "none"
				}
				if len(missed) < 200 {
					missed = append(missed, M{"shiftId": r["id"], "userId": r["user_id"], "name": r["name"], "date": date, "start": clockOf(r["clock_in"]), "end": clockOf(r["clock_out"]),
						"endDate": sideworkLocalDateOf(r["clock_out"], tz), "weekStart": wk, "hours": sideworkR1(hours), "breakMinutes": brk, "problem": problem, "minor": minor,
						"reason": sideworkBreakReason(minor, need, limit)})
				}
			}
		}
		sort.Strings(weekKeys)
		byWeek := []M{}
		for i := len(weekKeys) - 1; i >= 0; i-- {
			w := weeks[weekKeys[i]]
			byWeek = append(byWeek, M{"weekStart": w.start, "weekEnd": addDays(w.start, 6), "longShifts": w.long, "missed": w.miss, "people": sortAgg(w.order)})
		}
		var weeksOut any
		if days%7 == 0 {
			weeksOut = days / 7
		}
		return c.JSON(M{"days": days, "weeks": weeksOut, "from": from, "to": today, "afterHours": after, "minMinutes": minM, "minorAfterHours": minorAfter, "minorMinMinutes": minorMin, "longShifts": long, "missed": missed,
			"byPerson": sortAgg(order), "byWeek": byWeek})
	})

	/* ================= staff tastings ================= */
	score := func() *valid.NumberS { return valid.Int().Min(1).Max(5) }
	tasting := func(c *C, id any) (store.Row, error) {
		t, err := c.One(`SELECT * FROM tastings WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		if t == nil {
			return nil, notFound("Not found")
		}
		return t, nil
	}
	rt.staff("GET /tastings", "staff", func(c *C) error {
		mgrView := officeIsMgr(c)
		rows, err := c.All(`SELECT * FROM tastings ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, at DESC, id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		list := []M{}
		for _, t := range rows {
			v, err := c.All(`SELECT v.*, u.name FROM tasting_votes v LEFT JOIN users u ON u.id = v.user_id WHERE v.tasting_id = ? ORDER BY v.at, v.user_id`, t["id"])
			if err != nil {
				return err
			}
			n := float64(len(v))
			avg := func(k string) any {
				if len(v) == 0 {
					return nil
				}
				var s float64
				for _, x := range v {
					s += f64(x[k])
				}
				return sideworkR1(s / n)
			}
			var pct any
			if len(v) > 0 {
				w := 0
				for _, x := range v {
					if truthy(x["would_order"]) {
						w++
					}
				}
				pct = roundJS(float64(w*100) / n)
			}
			var mine any
			for _, x := range v {
				if i64(x["user_id"]) == c.U.ID {
					mine = M{"taste": x["taste"], "look": x["look"], "value": x["value"], "wouldOrder": truthy(x["would_order"]), "comment": str(x["comment"])}
					break
				}
			}
			out := M{"id": t["id"], "name": t["name"], "notes": str(t["notes"]), "priceCents": t["price_cents"], "status": t["status"], "decision": orNil(t["decision"]), "at": t["at"],
				"closedAt": orNil(t["closed_at"]), "votes": len(v), "avg": M{"taste": avg("taste"), "look": avg("look"), "value": avg("value")}, "wouldOrderPct": pct, "mine": mine}
			if mgrView {
				comments := []M{}
				for _, x := range v {
					if truthy(x["comment"]) {
						comments = append(comments, M{"name": str(x["name"]), "comment": x["comment"], "taste": x["taste"], "look": x["look"], "value": x["value"], "wouldOrder": truthy(x["would_order"])})
					}
				}
				out["comments"] = comments
			}
			list = append(list, out)
		}
		return c.JSON(list)
	})
	rt.staff("POST /tastings", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "notes", officeOpt(500), "priceCents", valid.Int().Min(0).Max(1_000_000).Nullable().Optional()))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO tastings (name, notes, price_cents, created_by, at) VALUES (?,?,?,?,?)`, b["name"], orNil(b["notes"]), b["priceCents"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		c.sideworkPush([]string{"staff", "manager", "owner"}, M{"title": c.sideworkBiz() + ": taste something new", "body": str(b["name"]) + " is up for tasting. Give it your score.", "tag": fmt.Sprintf("tasting-%d", r.LastID), "url": "/tastings"})
		if err := c.Audit("tasting.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("tastings")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("POST /tastings/{id}/vote", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := tasting(c, id)
		if err != nil {
			return err
		}
		if str(t["status"]) != "open" {
			return conflict("This tasting is closed")
		}
		b, err := c.Body(valid.Ordered("taste", score(), "look", score(), "value", score(), "wouldOrder", valid.Bool(), "comment", officeOpt(300)))
		if err != nil {
			return err
		}
		wo := 0
		if b["wouldOrder"] == true {
			wo = 1
		}
		if _, err := c.Run(`INSERT INTO tasting_votes (tasting_id, user_id, taste, look, value, would_order, comment, at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(tasting_id, user_id) DO UPDATE SET taste = excluded.taste, look = excluded.look, value = excluded.value, would_order = excluded.would_order, comment = excluded.comment, at = excluded.at`,
			t["id"], c.U.ID, b["taste"], b["look"], b["value"], wo, orNil(b["comment"]), store.Now()); err != nil {
			return err
		}
		c.Notify("tastings")
		return c.OK()
	})
	rt.staff("POST /tastings/{id}/close", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := tasting(c, id)
		if err != nil {
			return err
		}
		if str(t["status"]) != "open" {
			return conflict("Already closed")
		}
		b, err := c.Body(valid.Ordered("decision", valid.Enum("launch", "rework", "drop")))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE tastings SET status = 'closed', decision = ?, closed_at = ? WHERE id = ?`, b["decision"], store.Now(), t["id"]); err != nil {
			return err
		}
		if err := c.Audit("tasting.close", fmt.Sprintf("%s: %s", str(t["name"]), str(b["decision"]))); err != nil {
			return err
		}
		c.Notify("tastings")
		return c.OK()
	})
	rt.staff("DELETE /tastings/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := tasting(c, id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM tasting_votes WHERE tasting_id = ?`, t["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM tastings WHERE id = ?`, t["id"]); err != nil {
			return err
		}
		c.Notify("tastings")
		return c.OK()
	})

	/* ================= bar bottles by weight ================= */
	bottleSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "sizeMl", valid.Int().Min(50).Max(5000), "fullG", valid.Number().Min(1).Max(10000), "emptyG", valid.Number().Min(1).Max(10000),
			"costCents", valid.Int().Min(0).Max(1_000_000), "pourMl", valid.Number().Min(5).Max(500).Default(44), "itemId", valid.Int().Positive().Nullable().Optional())
	}
	checkBottle := func(c *C, b valid.M) error {
		if f64(b["emptyG"]) >= f64(b["fullG"]) {
			return bad("The empty weight has to be less than the full weight")
		}
		if b["itemId"] != nil {
			m, err := c.One(`SELECT 1 x FROM menu_items WHERE id = ?`, b["itemId"])
			if err != nil {
				return err
			}
			if m == nil {
				return notFound("That menu item is not on the menu")
			}
		}
		return nil
	}
	pourCost := func(x store.Row) int64 { return roundJS(f64(x["cost_cents"]) * f64(x["pour_ml"]) / f64(x["size_ml"])) }
	rt.staff("GET /bar/bottles", "manager", func(c *C) error {
		rows, err := c.All(`SELECT b.*, m.name item_name, m.price_cents FROM bottles b LEFT JOIN menu_items m ON m.id = b.item_id WHERE b.active = 1 ORDER BY b.name, b.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, x := range rows {
			pc := pourCost(x)
			var price, pct any
			if truthy(x["item_id"]) && x["price_cents"] != nil {
				price = x["price_cents"]
			}
			if truthy(x["item_id"]) && x["price_cents"] != nil && f64(x["price_cents"]) > 0 {
				pct = sideworkR1(float64(pc*100) / f64(x["price_cents"]))
			}
			out = append(out, M{"id": x["id"], "name": x["name"], "sizeMl": x["size_ml"], "fullG": x["full_g"], "emptyG": x["empty_g"], "costCents": x["cost_cents"], "pourMl": x["pour_ml"],
				"itemId": orNil(x["item_id"]), "itemName": orNil(x["item_name"]), "pourCostCents": pc, "priceCents": price, "pourCostPct": pct})
		}
		return c.JSON(out)
	})
	rt.staff("POST /bar/bottles", "manager", func(c *C) error {
		b, err := c.Body(bottleSchema())
		if err != nil {
			return err
		}
		if err := checkBottle(c, b); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO bottles (name, size_ml, full_g, empty_g, cost_cents, pour_ml, item_id) VALUES (?,?,?,?,?,?,?)`, b["name"], b["sizeMl"], f64(b["fullG"]), f64(b["emptyG"]), b["costCents"], f64(b["pourMl"]), b["itemId"])
		if err != nil {
			return err
		}
		if err := c.Audit("bottle.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("bar")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /bar/bottles/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.sideworkActive("bottles", id)
		if err != nil {
			return err
		}
		b, err := c.Body(bottleSchema())
		if err != nil {
			return err
		}
		if err := checkBottle(c, b); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE bottles SET name = ?, size_ml = ?, full_g = ?, empty_g = ?, cost_cents = ?, pour_ml = ?, item_id = ? WHERE id = ?`, b["name"], b["sizeMl"], f64(b["fullG"]), f64(b["emptyG"]), b["costCents"], f64(b["pourMl"]), b["itemId"], x["id"]); err != nil {
			return err
		}
		c.Notify("bar")
		return c.OK()
	})
	rt.staff("DELETE /bar/bottles/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.sideworkActive("bottles", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE bottles SET active = 0 WHERE id = ?`, x["id"]); err != nil {
			return err
		}
		c.Notify("bar")
		return c.OK()
	})
	rt.staff("POST /bar/received", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("bottleId", valid.Int().Positive(), "qty", valid.Int().Min(1).Max(1000)))
		if err != nil {
			return err
		}
		x, err := c.sideworkActive("bottles", b["bottleId"])
		if err != nil {
			return err
		}
		last, err := c.Val(`SELECT COALESCE(MAX(id), 0) FROM bottle_counts`)
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO bottle_received (bottle_id, qty, after_count, user_id, at) VALUES (?,?,?,?,?)`, x["id"], b["qty"], i64(last), c.U.ID, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("bottle.received", fmt.Sprintf("%d × %s", i64(b["qty"]), str(x["name"]))); err != nil {
			return err
		}
		c.Notify("bar")
		return c.OK()
	})
	rt.staff("POST /bar/counts", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("note", officeOpt(200), "lines", valid.Array(valid.Ordered("bottleId", valid.Int().Positive(), "full", valid.Int().Min(0).Max(1000), "partialG", valid.Number().Min(0).Max(10000).Default(0))).MinMsg(1, "Count at least one bottle").Max(300)))
		if err != nil {
			return err
		}
		in, _ := b["lines"].([]any)
		seen := map[int64]bool{}
		for _, l := range in {
			seen[i64(l.(M)["bottleId"])] = true
		}
		if len(seen) != len(in) {
			return bad("Each bottle once")
		}
		type line struct {
			id      int64
			full    int64
			partial float64
			ml      float64
		}
		lines := []line{}
		var total float64
		for _, x := range in {
			l := x.(M)
			bt, err := c.One(`SELECT * FROM bottles WHERE id = ? AND active = 1`, l["bottleId"])
			if err != nil {
				return err
			}
			if bt == nil {
				return notFound("That bottle is not on the list")
			}
			partial := f64(l["partialG"])
			size, full, empty := f64(bt["size_ml"]), f64(bt["full_g"]), f64(bt["empty_g"])
			open := 0.0
			if partial > 0 {
				open = math.Min(size, math.Max(0, ((partial-empty)/(full-empty))*size))
			}
			ml := sideworkR1(float64(i64(l["full"]))*size + open)
			lines = append(lines, line{i64(l["bottleId"]), i64(l["full"]), partial, ml})
		}
		for _, l := range lines {
			total += l.ml
		}
		r, err := c.Run(`INSERT INTO bottle_counts (note, user_id, at) VALUES (?,?,?)`, orNil(b["note"]), c.U.ID, store.Now())
		if err != nil {
			return err
		}
		for _, l := range lines {
			if _, err := c.Run(`INSERT INTO bottle_count_lines (count_id, bottle_id, "full", partial_g, ml) VALUES (?,?,?,?,?)`, r.LastID, l.id, l.full, l.partial, l.ml); err != nil {
				return err
			}
		}
		if err := c.Audit("bar.count", fmt.Sprintf("%d bottles", len(lines))); err != nil {
			return err
		}
		c.Notify("bar")
		return c.JSON(M{"ok": true, "id": r.LastID, "totalMl": sideworkR1(total)})
	})
	rt.staff("GET /bar/counts", "manager", func(c *C) error {
		rows, err := c.All(`SELECT c.*, u.name by_name, (SELECT COUNT(*) FROM bottle_count_lines l WHERE l.count_id = c.id) n, (SELECT COALESCE(SUM(l.ml),0) FROM bottle_count_lines l WHERE l.count_id = c.id) ml FROM bottle_counts c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.id DESC LIMIT 20`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, x := range rows {
			out = append(out, M{"id": x["id"], "at": x["at"], "note": str(x["note"]), "by": orNil(x["by_name"]), "bottles": i64(x["n"]), "totalMl": sideworkR1(f64(x["ml"]))})
		}
		return c.JSON(out)
	})
	rt.staff("GET /bar/report", "manager", func(c *C) error {
		cs, err := c.All(`SELECT * FROM bottle_counts ORDER BY id DESC LIMIT 2`)
		if err != nil {
			return err
		}
		if len(cs) < 2 {
			return c.JSON(M{"ready": false, "from": nil, "to": nil, "lines": []M{}, "totals": nil})
		}
		b, a := cs[0], cs[1]
		mlOf := func(cid any) (map[int64]float64, []int64, error) {
			rows, err := c.All(`SELECT bottle_id, ml FROM bottle_count_lines WHERE count_id = ?`, cid)
			if err != nil {
				return nil, nil, err
			}
			m := map[int64]float64{}
			ids := []int64{}
			for _, r := range rows {
				m[i64(r["bottle_id"])] = f64(r["ml"])
				ids = append(ids, i64(r["bottle_id"]))
			}
			return m, ids, nil
		}
		prev, pids, err := mlOf(a["id"])
		if err != nil {
			return err
		}
		now, nids, err := mlOf(b["id"])
		if err != nil {
			return err
		}
		seen := map[int64]bool{}
		rows := []store.Row{}
		for _, id := range append(pids, nids...) {
			if seen[id] {
				continue
			}
			seen[id] = true
			x, err := c.One(`SELECT b.*, m.name item_name FROM bottles b LEFT JOIN menu_items m ON m.id = b.item_id WHERE b.id = ?`, id)
			if err != nil {
				return err
			}
			if x != nil {
				rows = append(rows, x)
			}
		}
		sort.SliceStable(rows, func(i, j int) bool {
			if x := upkeepCmp(str(rows[i]["name"]), str(rows[j]["name"])); x != 0 {
				return x < 0
			}
			return i64(rows[i]["id"]) < i64(rows[j]["id"])
		})
		lines := []M{}
		var usedCost, sales int64
		var variance float64
		for _, x := range rows {
			xid := i64(x["id"])
			size := f64(x["size_ml"])
			q, err := c.Val(`SELECT COALESCE(SUM(qty),0) q FROM bottle_received WHERE bottle_id = ? AND after_count >= ? AND after_count < ?`, xid, a["id"], b["id"])
			if err != nil {
				return err
			}
			recv := float64(i64(q)) * size
			used := sideworkR1(prev[xid] + recv - now[xid])
			var soldPours, salesCents, expected, varML any
			if truthy(x["item_id"]) {
				s, err := c.One(`SELECT COALESCE(SUM(oi.qty),0) q, COALESCE(SUM(oi.qty * oi.price_cents),0) c FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND o.status <> 'void' AND o.paid_at > ? AND o.paid_at <= ?`, x["item_id"], a["at"], b["at"])
				if err != nil {
					return err
				}
				soldPours, salesCents = i64(s["q"]), i64(s["c"])
				e := sideworkR1(float64(i64(s["q"])) * f64(x["pour_ml"]))
				expected = e
				varML = sideworkR1(used - e)
				sales += i64(s["c"])
				variance += f64(varML)
			}
			uc := roundJS(used * f64(x["cost_cents"]) / size)
			usedCost += uc
			lines = append(lines, M{"bottleId": xid, "name": x["name"], "item": orNil(x["item_name"]), "prevMl": prev[xid], "receivedMl": recv, "nowMl": now[xid], "usedMl": used,
				"usedCostCents": uc, "soldPours": soldPours, "salesCents": salesCents, "expectedMl": expected, "varianceMl": varML})
		}
		var pct any
		if sales > 0 {
			pct = sideworkR1(float64(usedCost*100) / float64(sales))
		}
		return c.JSON(M{"ready": true, "from": a["at"], "to": b["at"], "lines": lines,
			"totals": M{"usedCostCents": usedCost, "salesCents": sales, "pourCostPct": pct, "varianceMl": sideworkR1(variance)}})
	})

	/* ================= injury and incident reports ================= */
	rt.staff("POST /incidents", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("kind", valid.Enum("injury", "guest_injury", "property", "security", "other"),
			"happenedAt", valid.String().RegexMsg(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$`, "Say when it happened"), "place", valid.String().Trim().Max(100).Default(""),
			"description", valid.String().Trim().MinMsg(1, "Say what happened").Max(2000), "injured", valid.String().Trim().Max(100).Default(""),
			"treatment", valid.Enum("none", "first_aid", "clinic", "ambulance").Default("none"),
			"witnesses", valid.Array(valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "phone", valid.String().Trim().Max(30).Default(""))).Max(10).Default([]any{})))
		if err != nil {
			return err
		}
		if str(b["happenedAt"])[:10] > officeToday(c) {
			return bad("That date hasn't happened yet")
		}
		ws := []sideworkWitness{}
		if arr, ok := b["witnesses"].([]any); ok {
			for _, w := range arr {
				m := w.(M)
				ws = append(ws, sideworkWitness{str(m["name"]), str(m["phone"])})
			}
		}
		kind, injured, place, treat := str(b["kind"]), str(b["injured"]), str(b["place"]), str(b["treatment"])
		r, err := c.Run(`INSERT INTO incidents (kind, happened_at, place, description, injured, treatment, witnesses, reported_by, at) VALUES (?,?,?,?,?,?,?,?,?)`,
			kind, b["happenedAt"], place, b["description"], injured, treat, counterStringify(ws), c.U.ID, store.Now())
		if err != nil {
			return err
		}
		urgent := ""
		if treat == "clinic" || treat == "ambulance" {
			urgent = "URGENT "
		}
		body := sideworkFirst(c.U.Name) + " reported " + strings.Replace(kind, "_", " ", 1)
		if injured != "" {
			body += " (" + injured + ")"
		}
		if place != "" {
			body += " at " + place
		}
		c.upkeepTellManagers(fmt.Sprintf("%s: %sincident report", c.sideworkBiz(), urgent), body+".", "/incidents", fmt.Sprintf("incident-%d", r.LastID))
		if err := c.Audit("incident.add", fmt.Sprintf("#%d %s", r.LastID, kind)); err != nil {
			return err
		}
		c.Notify("incidents")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("GET /incidents", "staff", func(c *C) error {
		all := c.Q("status") == "all"
		mine := !officeIsMgr(c)
		where := []string{}
		args := []any{}
		if !all {
			where = append(where, "i.status = 'open'")
		}
		if mine {
			where = append(where, "i.reported_by = ?")
			args = append(args, c.U.ID)
		}
		q := `SELECT i.*, u.name by_name, (SELECT COUNT(*) FROM incident_photos p WHERE p.incident_id = i.id) photos, (SELECT COUNT(*) FROM incident_notes n WHERE n.incident_id = i.id) notes
      FROM incidents i LEFT JOIN users u ON u.id = i.reported_by`
		if len(where) > 0 {
			q += " WHERE " + strings.Join(where, " AND ")
		}
		rows, err := c.All(q+` ORDER BY i.happened_at DESC, i.id DESC LIMIT 200`, args...)
		if err != nil {
			return err
		}
		list := []M{}
		for _, i := range rows {
			list = append(list, M{"id": i["id"], "kind": i["kind"], "happenedAt": i["happened_at"], "place": str(i["place"]), "injured": str(i["injured"]), "treatment": i["treatment"],
				"status": i["status"], "by": orNil(i["by_name"]), "at": i["at"], "photos": i64(i["photos"]), "notes": i64(i["notes"])})
		}
		var open int64
		if mine {
			open, err = c.N(`SELECT COUNT(*) n FROM incidents WHERE status = 'open' AND reported_by = ?`, c.U.ID)
		} else {
			open, err = c.N(`SELECT COUNT(*) n FROM incidents WHERE status = 'open'`)
		}
		if err != nil {
			return err
		}
		return c.JSON(M{"list": list, "openCount": open})
	})
	rt.staff("GET /incidents/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.sideworkVisible(id)
		if err != nil {
			return err
		}
		nameOf := func(uid any) (any, error) {
			if !truthy(uid) {
				return nil, nil
			}
			u, err := c.One(`SELECT name FROM users WHERE id = ?`, uid)
			if err != nil || u == nil {
				return nil, err
			}
			return orNil(u["name"]), nil
		}
		by, err := nameOf(i["reported_by"])
		if err != nil {
			return err
		}
		cb, err := nameOf(i["closed_by"])
		if err != nil {
			return err
		}
		var witnesses any
		if json.Unmarshal([]byte(str(i["witnesses"])), &witnesses) != nil {
			witnesses = []any{}
		}
		nrows, err := c.All(`SELECT n.id, n.body, n.at, u.name FROM incident_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.incident_id = ? ORDER BY n.id`, i["id"])
		if err != nil {
			return err
		}
		notes := []M{}
		for _, n := range nrows {
			notes = append(notes, M{"id": n["id"], "body": n["body"], "by": orNil(n["name"]), "at": n["at"]})
		}
		prows, err := c.All(`SELECT id FROM incident_photos WHERE incident_id = ? ORDER BY id`, i["id"])
		if err != nil {
			return err
		}
		pids := []any{}
		for _, p := range prows {
			pids = append(pids, p["id"])
		}
		return c.JSON(M{"id": i["id"], "kind": i["kind"], "happenedAt": i["happened_at"], "place": str(i["place"]), "description": i["description"], "injured": str(i["injured"]),
			"treatment": i["treatment"], "witnesses": witnesses, "status": i["status"], "by": by, "at": i["at"], "closedAt": orNil(i["closed_at"]), "closedBy": cb,
			"closedNote": str(i["closed_note"]), "notes": notes, "photoIds": pids})
	})
	rt.staff("POST /incidents/{id}/notes", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.sideworkVisible(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("body", valid.String().Trim().Min(1).Max(1000)))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO incident_notes (incident_id, body, user_id, at) VALUES (?,?,?,?)`, i["id"], b["body"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		c.Notify("incidents")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("POST /incidents/{id}/photos", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.sideworkVisible(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("image", upkeepImage()))
		if err != nil {
			return err
		}
		n, err := c.N(`SELECT COUNT(*) n FROM incident_photos WHERE incident_id = ?`, i["id"])
		if err != nil {
			return err
		}
		if n >= 6 {
			return conflict("Six photos is the most")
		}
		mime, data := sideworkSplit(str(b["image"]))
		r, err := c.Run(`INSERT INTO incident_photos (incident_id, mime, data) VALUES (?,?,?)`, i["id"], mime, data)
		if err != nil {
			return err
		}
		c.Notify("incidents")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("GET /incidents/{id}/photos/{pid}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.sideworkVisible(id)
		if he, ok := err.(*HTTPError); ok && he.Status == 404 {
			return c.upkeepPhotoMissing()
		} else if err != nil {
			return err
		}
		n, ok := huddleJSNumber(c.Param("pid"))
		if !ok || math.IsInf(n, 0) || n != math.Trunc(n) {
			return c.upkeepPhotoMissing()
		}
		p, err := c.One(`SELECT mime, data FROM incident_photos WHERE id = ? AND incident_id = ?`, int64(n), i["id"])
		if err != nil {
			return err
		}
		return c.sideworkSend(p)
	})
	rt.staff("POST /incidents/{id}/close", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		i, err := c.sideworkVisible(id)
		if err != nil {
			return err
		}
		if str(i["status"]) != "open" {
			return conflict("Already closed")
		}
		b, err := c.Body(valid.Ordered("note", officeOpt(1000)))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE incidents SET status = 'closed', closed_by = ?, closed_at = ?, closed_note = ? WHERE id = ?`, c.U.ID, store.Now(), orNil(b["note"]), i["id"]); err != nil {
			return err
		}
		if err := c.Audit("incident.close", fmt.Sprintf("#%v", i["id"])); err != nil {
			return err
		}
		c.Notify("incidents")
		return c.OK()
	})

	/* ================= sidework rotation ================= */
	taskSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "shift", valid.Enum("open", "mid", "close"), "area", valid.String().Trim().Max(40).Default(""))
	}
	queryDay := func(c *C) (string, error) {
		vals, present := c.R.URL.Query()["day"]
		if !present {
			return c.sideworkDayOf(nil, false)
		}
		if len(vals) != 1 {
			return "", bad("Pick a real day")
		}
		return c.sideworkDayOf(vals[0], true)
	}
	rt.staff("GET /sidework", "staff", func(c *C) error {
		day, err := queryDay(c)
		if err != nil {
			return err
		}
		tasks, err := c.sideworkTasks()
		if err != nil {
			return err
		}
		tl := []M{}
		for _, t := range tasks {
			tl = append(tl, M{"id": t.id, "name": t.name, "shift": t.shift, "area": t.area})
		}
		as, err := c.sideworkDayList(day)
		if err != nil {
			return err
		}
		ps, err := c.sideworkCandidates(day)
		if err != nil {
			return err
		}
		people := []M{}
		for _, u := range ps {
			people = append(people, M{"userId": u["id"], "name": u["name"]})
		}
		return c.JSON(M{"day": day, "tasks": tl, "assignments": as, "people": people})
	})
	rt.staff("POST /sidework/tasks", "manager", func(c *C) error {
		b, err := c.Body(taskSchema())
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO sidework_tasks (name, shift, area) VALUES (?,?,?)`, b["name"], b["shift"], b["area"])
		if err != nil {
			return err
		}
		c.Notify("sidework")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /sidework/tasks/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.sideworkActive("sidework_tasks", id)
		if err != nil {
			return err
		}
		b, err := c.Body(taskSchema())
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE sidework_tasks SET name = ?, shift = ?, area = ? WHERE id = ?`, b["name"], b["shift"], b["area"], t["id"]); err != nil {
			return err
		}
		c.Notify("sidework")
		return c.OK()
	})
	rt.staff("DELETE /sidework/tasks/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.sideworkActive("sidework_tasks", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE sidework_tasks SET active = 0 WHERE id = ?`, t["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM sidework_days WHERE task_id = ? AND day >= ? AND done_at IS NULL`, t["id"], officeToday(c)); err != nil {
			return err
		}
		c.Notify("sidework")
		return c.OK()
	})
	rt.staff("POST /sidework/assign", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("day", valid.String().Optional()))
		if err != nil {
			return err
		}
		v, has := b["day"]
		day, err := c.sideworkDayOf(v, has)
		if err != nil {
			return err
		}
		people, err := c.sideworkCandidates(day)
		if err != nil {
			return err
		}
		if len(people) == 0 {
			return conflict("No one is on the schedule that day")
		}
		tasks, err := c.sideworkTasks()
		if err != nil {
			return err
		}
		if len(tasks) == 0 {
			return conflict("Add some sidework first")
		}
		rv, err := c.One(`SELECT n FROM sidework_rotation WHERE k = 'n'`)
		if err != nil {
			return err
		}
		var rot int64
		if rv != nil {
			rot = i64(rv["n"])
		}
		assigned := 0
		for i, t := range tasks {
			cur, err := c.One(`SELECT done_at FROM sidework_days WHERE day = ? AND task_id = ?`, day, t.id)
			if err != nil {
				return err
			}
			if cur != nil && truthy(cur["done_at"]) {
				continue
			}
			who := people[(int64(i)+rot)%int64(len(people))]["id"]
			if _, err := c.Run(`INSERT INTO sidework_days (day, task_id, user_id) VALUES (?,?,?) ON CONFLICT(day, task_id) DO UPDATE SET user_id = excluded.user_id`, day, t.id, who); err != nil {
				return err
			}
			assigned++
		}
		if _, err := c.Run(`INSERT INTO sidework_rotation (k, n) VALUES ('n', ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n`, rot+1); err != nil {
			return err
		}
		if err := c.Audit("sidework.assign", fmt.Sprintf("%s: %d", day, assigned)); err != nil {
			return err
		}
		c.Notify("sidework")
		return c.JSON(M{"ok": true, "assigned": assigned})
	})
	taskNum := func(c *C) (int64, bool) {
		n, ok := huddleJSNumber(c.Param("taskId"))
		if !ok || math.IsInf(n, 0) || n != math.Trunc(n) {
			return 0, false
		}
		return int64(n), true
	}
	rt.staff("PUT /sidework/{day}/{taskId}", "manager", func(c *C) error {
		day, err := c.sideworkDayOf(c.Param("day"), true)
		if err != nil {
			return err
		}
		tid, ok := taskNum(c)
		if !ok {
			return notFound("Not found")
		}
		t, err := c.sideworkActive("sidework_tasks", tid)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("userId", valid.Int().Positive().Nullable()))
		if err != nil {
			return err
		}
		if b["userId"] == nil {
			if _, err := c.Run(`DELETE FROM sidework_days WHERE day = ? AND task_id = ?`, day, t["id"]); err != nil {
				return err
			}
		} else {
			u, err := c.One(`SELECT 1 x FROM users WHERE id = ? AND active = 1`, b["userId"])
			if err != nil {
				return err
			}
			if u == nil {
				return notFound("Not found")
			}
			if _, err := c.Run(`INSERT INTO sidework_days (day, task_id, user_id) VALUES (?,?,?) ON CONFLICT(day, task_id) DO UPDATE SET user_id = excluded.user_id`, day, t["id"], b["userId"]); err != nil {
				return err
			}
		}
		c.Notify("sidework")
		return c.OK()
	})
	rt.staff("POST /sidework/{day}/{taskId}/done", "staff", func(c *C) error {
		day, err := c.sideworkDayOf(c.Param("day"), true)
		if err != nil {
			return err
		}
		tid, ok := taskNum(c)
		if !ok || tid <= 0 {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("done", valid.Bool().Default(true)))
		if err != nil {
			return err
		}
		if err := c.sideworkMarkDone(c.U, day, tid, b["done"] == true); err != nil {
			return err
		}
		return c.OK()
	})
	a.G["sideworkFor"] = func(c *C, args ...any) (any, error) {
		uid := i64(args[0])
		list, err := c.sideworkDayList(officeToday(c))
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, d := range list {
			if i64(d["userId"]) == uid {
				out = append(out, M{"taskId": d["taskId"], "name": d["name"], "shift": d["shift"], "area": d["area"], "done": d["done"]})
			}
		}
		return out, nil
	}
	a.G["sideworkDone"] = func(c *C, args ...any) (any, error) {
		return nil, c.sideworkMarkDone(args[0].(*auth.User), officeToday(c), i64(args[1]), args[2] == true)
	}

	/* ================= valet and coat check ================= */
	rt.staff("GET /claims", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM claim_tickets WHERE status <> 'out'`)
		if err != nil {
			return err
		}
		sort.SliceStable(rows, func(i, j int) bool {
			a, b := rows[i], rows[j]
			sa, sb := sideworkClaimSt[str(a["status"])], sideworkClaimSt[str(b["status"])]
			if sa != sb {
				return sa < sb
			}
			if x := upkeepCmp(str(a["at"]), str(b["at"])); x != 0 {
				return x < 0
			}
			return i64(a["id"]) < i64(b["id"])
		})
		active := []M{}
		for _, t := range rows {
			active = append(active, c.sideworkClaimView(t))
		}
		start, _ := opsDayBounds(officeToday(c), opsTZ(c))
		done := func(k string) (int64, error) {
			return c.N(`SELECT COUNT(*) n FROM claim_tickets WHERE status = 'out' AND kind = ? AND out_at >= ?`, k, start)
		}
		dv, err := done("valet")
		if err != nil {
			return err
		}
		dc, err := done("coat")
		if err != nil {
			return err
		}
		return c.JSON(M{"active": active, "doneToday": M{"valet": dv, "coat": dc}})
	})
	rt.staff("POST /claims", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("kind", valid.Enum("valet", "coat"), "number", valid.String().Trim().MinMsg(1, "Type the ticket number").Max(12), "guestId", valid.Int().Positive().Nullable().Optional(),
			"name", valid.String().Trim().Max(60).Default(""), "phone", valid.String().Trim().Max(30).Default(""), "details", valid.String().Trim().Max(120).Default(""), "spot", valid.String().Trim().Max(40).Default("")))
		if err != nil {
			return err
		}
		used, err := c.One(`SELECT 1 x FROM claim_tickets WHERE kind = ? AND number = ? AND status <> 'out'`, b["kind"], b["number"])
		if err != nil {
			return err
		}
		if used != nil {
			return conflict(fmt.Sprintf("Ticket %s is already in use", str(b["number"])))
		}
		name, phone := str(b["name"]), str(b["phone"])
		gid := orNil(b["guestId"])
		if gid != nil {
			g, err := c.One(`SELECT id, name, phone FROM guests WHERE id = ?`, gid)
			if err != nil {
				return err
			}
			if g == nil {
				return notFound("Not found")
			}
			if name == "" {
				name = str(g["name"])
			}
			if phone == "" {
				phone = str(g["phone"])
			}
		}
		raw := make([]byte, 12)
		if _, err := rand.Read(raw); err != nil {
			return err
		}
		token := hex.EncodeToString(raw)
		r, err := c.Run(`INSERT INTO claim_tickets (kind, number, token, guest_id, name, phone, details, spot, user_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
			b["kind"], b["number"], token, gid, name, phone, b["details"], b["spot"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("claim."+str(b["kind"]), "#"+str(b["number"])); err != nil {
			return err
		}
		c.Notify("claims")
		return c.JSON(M{"ok": true, "id": r.LastID, "link": c.sideworkClaimLink(token)})
	})
	rt.staff("GET /claims/{id}/qr", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.sideworkClaim(id)
		if err != nil {
			return err
		}
		return c.sideworkQR(c.sideworkClaimLink(t["token"]))
	})
	rt.staff("POST /claims/{id}/status", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.sideworkClaim(id)
		if err != nil {
			return err
		}
		if str(t["status"]) == "out" {
			return conflict("That ticket is already closed")
		}
		b, err := c.Body(valid.Ordered("status", valid.Enum("in", "requested", "ready", "out"), "spot", valid.String().Trim().Max(40).Optional()))
		if err != nil {
			return err
		}
		status := str(b["status"])
		col := map[string]string{"requested": "requested_at", "ready": "ready_at", "out": "out_at"}[status]
		q := `UPDATE claim_tickets SET status = ?`
		args := []any{status}
		if col != "" {
			q += ", " + col + " = ?"
			args = append(args, store.Now())
		}
		if v, ok := b["spot"]; ok {
			q += ", spot = ?"
			args = append(args, v)
		}
		args = append(args, t["id"])
		if _, err := c.Run(q+" WHERE id = ?", args...); err != nil {
			return err
		}
		if status == "ready" && truthy(t["guest_id"]) {
			title, where := "Your coat is ready", "Pick it up at the coat check."
			if str(t["kind"]) == "valet" {
				title, where = "Your car is ready", "It is waiting out front."
			}
			c.a.pushToGuest(c.Ctx, c.Tx, i64(t["guest_id"]), M{"title": title, "body": fmt.Sprintf("Ticket %s. %s", str(t["number"]), where), "tag": fmt.Sprintf("claim-%v", t["id"])})
		}
		c.Notify("claims")
		return c.OK()
	})
	// The guest's side: the link on the ticket shows where things are and has one button to ask for the car.
	rt.pub("GET /api/c/{token}", func(c *C) error {
		t, err := c.sideworkByToken(c.Param("token"))
		if err != nil {
			return err
		}
		return c.JSON(M{"business": c.sideworkBiz(), "kind": t["kind"], "number": t["number"], "status": t["status"], "requestedAt": orNil(t["requested_at"]), "readyAt": orNil(t["ready_at"])})
	}, a.publicLim())
	rt.pub("POST /api/c/{token}/request", func(c *C) error {
		t, err := c.sideworkByToken(c.Param("token"))
		if err != nil {
			return err
		}
		status := str(t["status"])
		if status == "out" {
			return conflict("This ticket is closed")
		}
		if status == "in" {
			if _, err := c.Run(`UPDATE claim_tickets SET status = 'requested', requested_at = ? WHERE id = ?`, store.Now(), t["id"]); err != nil {
				return err
			}
			title := fmt.Sprintf("Coat #%s requested", str(t["number"]))
			if str(t["kind"]) == "valet" {
				title = fmt.Sprintf("Bring car #%s", str(t["number"]))
			}
			body := "The guest is ready to go."
			if n := str(t["name"]); n != "" {
				body = n + " is ready to go."
			}
			c.sideworkPush([]string{"staff", "manager", "owner"}, M{"title": title, "body": body, "tag": fmt.Sprintf("claim-%v", t["id"]), "url": "/valet"})
			c.Notify("claims")
			status = "requested"
		}
		return c.JSON(M{"ok": true, "status": status})
	}, a.publicLim())
}
