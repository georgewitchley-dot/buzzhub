package server

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of huddle.js (round 27): the pre-shift lineup (shown at clock-in, with who has read it), named floor
// sections assigned to a server in one tap, supplier price comparison, driver mileage with reimbursement,
// and recipe cards with steps, photos and scaling.
// (Shift swaps, time off and availability on the lock screen are in people.go + timeclock.go;
// the tables are created by migrations/0007_huddle.sql.)

func init() { modules = append(modules, (*App).registerHuddle) }

var (
	huddleDayRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	huddleDigits  = regexp.MustCompile(`^\d+$`)
	huddleImageRE = regexp.MustCompile(`^data:(image/(?:png|jpeg));base64,(.+)$`)
)

func huddleR1(x float64) float64 { return float64(roundJS(x*10)) / 10 }
func huddleR2(x float64) float64 { return float64(roundJS(x*100)) / 100 }

// huddleMilesBetween is milesBetween: straight-line (haversine) distance in miles.
func huddleMilesBetween(aLat, aLng, bLat, bLng float64) float64 {
	const R = 3958.7613
	r := func(x float64) float64 { return (x * math.Pi) / 180 }
	d := math.Pow(math.Sin(r(bLat-aLat)/2), 2) + math.Cos(r(aLat))*math.Cos(r(bLat))*math.Pow(math.Sin(r(bLng-aLng)/2), 2)
	return 2 * R * math.Asin(math.Sqrt(d))
}

// huddleDayQ is dayQ(q): a YYYY-MM-DD day, or today.
func huddleDayQ(c *C, q string) string {
	if huddleDayRE.MatchString(q) {
		return q
	}
	return officeToday(c)
}

// huddleJSNumber is Number(s) for a string (NaN as ok=false).
func huddleJSNumber(s string) (float64, bool) {
	t := strings.TrimSpace(s)
	if t == "" {
		return 0, true
	}
	if len(t) > 2 && t[0] == '0' && (t[1] == 'x' || t[1] == 'X' || t[1] == 'o' || t[1] == 'O' || t[1] == 'b' || t[1] == 'B') {
		n, err := strconv.ParseInt(t, 0, 64)
		return float64(n), err == nil
	}
	if strings.ContainsAny(t, "_xXpP") || strings.EqualFold(strings.TrimLeft(t, "+-"), "inf") || strings.EqualFold(strings.TrimLeft(t, "+-"), "nan") {
		return 0, false
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil && !math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

/* ---------- pre-shift lineup ---------- */

func (c *C) huddleLineupFor(day string, withReads bool) (M, error) {
	l, err := c.One(`SELECT l.*, u.name by_name FROM lineups l LEFT JOIN users u ON u.id = l.updated_by WHERE l.day = ?`, day)
	if err != nil {
		return nil, err
	}
	outRows, err := c.All(`SELECT name FROM menu_items WHERE stock IS NOT NULL AND stock <= 0 ORDER BY name`)
	if err != nil {
		return nil, err
	}
	out := []any{}
	for _, x := range outRows {
		out = append(out, x["name"])
	}
	lowRows, err := c.All(`SELECT name, stock FROM menu_items WHERE active = 1 AND stock IS NOT NULL AND stock > 0 AND stock <= COALESCE(low_stock, 0) ORDER BY name`)
	if err != nil {
		return nil, err
	}
	low := []M{}
	for _, x := range lowRows {
		low = append(low, M{"name": x["name"], "left": x["stock"]})
	}
	bk, err := c.One(`SELECT COUNT(*) n, COALESCE(SUM(party_size),0) p FROM bookings WHERE substr(start_local,1,10) = ? AND status IN ('booked','checked_in')`, day)
	if err != nil {
		return nil, err
	}
	bigRows, err := c.All(`SELECT substr(start_local,12,5) t, party_size FROM bookings WHERE substr(start_local,1,10) = ? AND status IN ('booked','checked_in') AND party_size >= 6 ORDER BY start_local`, day)
	if err != nil {
		return nil, err
	}
	big := []M{}
	for _, x := range bigRows {
		big = append(big, M{"time": x["t"], "size": x["party_size"]})
	}
	if l == nil {
		l = store.Row{}
	}
	res := M{"day": day, "note": str(l["note"]), "specials": str(l["specials"]), "focus": str(l["focus"]), "updatedBy": orNil(l["by_name"]), "updatedAt": orNil(l["updated_at"]),
		"eightySixed": out, "low": low, "bookings": i64(bk["n"]), "bookingCovers": i64(bk["p"]), "bigParties": big}
	celebs, downNames := []any{}, []any{}
	if day == officeToday(c) {
		cv, err := c.G("celebrationsToday")
		if err != nil {
			return nil, err
		}
		if l, ok := cv.([]M); ok {
			for _, x := range l {
				celebs = append(celebs, x)
			}
		}
		dv, err := c.G("equipmentDown")
		if err != nil {
			return nil, err
		}
		if l, ok := dv.([]M); ok {
			for _, x := range l {
				downNames = append(downNames, x["name"])
			}
		}
	}
	res["celebrations"], res["equipmentDown"] = celebs, downNames
	mod, err := c.G("modFor", day)
	if err != nil {
		return nil, err
	}
	if m, ok := mod.(M); ok && m != nil {
		res["mod"] = m
	} else {
		res["mod"] = nil
	}
	events := []any{}
	ev, err := c.G("eventsOn", day)
	if err != nil {
		return nil, err
	}
	if l, ok := ev.([]M); ok {
		for _, x := range l {
			events = append(events, x)
		}
	}
	res["events"] = events
	if withReads {
		reads, err := c.All(`SELECT u.name, r.at FROM lineup_reads r JOIN users u ON u.id = r.user_id WHERE r.day = ? ORDER BY r.at, r.user_id`, day)
		if err != nil {
			return nil, err
		}
		res["readBy"] = reads
	}
	return res, nil
}

func (c *C) huddleLineupRead(uid any) error {
	day := officeToday(c)
	n, err := c.N(`SELECT COUNT(*) FROM lineups WHERE day = ?`, day)
	if err != nil || n == 0 {
		return err
	}
	// at is set here: Postgres's now() is the transaction start, before the PIN lookup, while SQLite's is the insert time.
	_, err = c.Run(`INSERT OR IGNORE INTO lineup_reads (day, user_id, at) VALUES (?, ?, ?)`, day, uid, store.Now())
	return err
}

/* ---------- floor sections ---------- */

func (c *C) huddleSections() (M, error) {
	tables, err := c.All(`SELECT t.id, t.label, t.seats, t.server_id, t.status, st.section_id FROM tables t LEFT JOIN floor_section_tables st ON st.table_id = t.id ORDER BY t.id`)
	if err != nil {
		return nil, err
	}
	urows, err := c.All(`SELECT id, name FROM users`)
	if err != nil {
		return nil, err
	}
	users := map[int64]string{}
	for _, u := range urows {
		users[i64(u["id"])] = str(u["name"])
	}
	secs, err := c.All(`SELECT * FROM floor_sections ORDER BY sort, id`)
	if err != nil {
		return nil, err
	}
	list := []M{}
	serverOf := []int64{} // the section's single server (0 = none), parallel to list
	for _, s := range secs {
		mine := []M{}
		var seats int64
		ids := []any{}
		for _, t := range tables {
			if t["section_id"] == nil || i64(t["section_id"]) != i64(s["id"]) {
				continue
			}
			mine = append(mine, M{"id": t["id"], "label": t["label"], "seats": t["seats"], "status": t["status"]})
			seats += i64(t["seats"])
			seen := false
			for _, x := range ids {
				if (x == nil && t["server_id"] == nil) || (x != nil && t["server_id"] != nil && i64(x) == i64(t["server_id"])) {
					seen = true
					break
				}
			}
			if !seen {
				ids = append(ids, t["server_id"])
			}
		}
		var sid int64
		if len(ids) == 1 && truthy(ids[0]) {
			sid = i64(ids[0])
		}
		var server any
		if sid != 0 {
			server = M{"id": sid, "name": users[sid]}
		}
		list = append(list, M{"id": s["id"], "name": s["name"], "color": s["color"], "tables": mine, "seats": seats, "server": server, "mixed": len(ids) > 1})
		serverOf = append(serverOf, sid)
	}
	start, _ := opsDayBounds(officeToday(c), opsTZ(c))
	covRows, err := c.All(`SELECT t.server_id sid, COALESCE(SUM(g.party_size),0) c FROM guests g JOIN tables t ON t.id = g.table_id WHERE g.seated_at >= ? AND t.server_id IS NOT NULL GROUP BY t.server_id`, start)
	if err != nil {
		return nil, err
	}
	covers := map[int64]int64{}
	for _, x := range covRows {
		covers[i64(x["sid"])] = i64(x["c"])
	}
	on, err := c.All(`SELECT DISTINCT u.id, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL ORDER BY u.name`)
	if err != nil {
		return nil, err
	}
	onClock := []M{}
	for _, u := range on {
		uid := i64(u["id"])
		var section any
		for i, sid := range serverOf {
			if sid == uid {
				section = orNil(list[i]["name"])
				break
			}
		}
		onClock = append(onClock, M{"id": u["id"], "name": u["name"], "covers": covers[uid], "section": section})
	}
	uns := []M{}
	for _, t := range tables {
		if !truthy(t["section_id"]) {
			uns = append(uns, M{"id": t["id"], "label": t["label"], "seats": t["seats"]})
		}
	}
	return M{"sections": list, "unsectioned": uns, "onClock": onClock}, nil
}

func huddleSecSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().Min(1).Max(30), "color", valid.String().Regex(`^#[0-9a-fA-F]{6}$`).Default("#7aa7ff"),
		"tableIds", valid.Array(valid.Int().Positive()).Max(200).Default([]any{}))
}

func (c *C) huddleSetTables(id int64, tableIDs any) error {
	if _, err := c.Run(`DELETE FROM floor_section_tables WHERE section_id = ?`, id); err != nil {
		return err
	}
	ids, _ := tableIDs.([]any)
	for _, t := range ids {
		if _, err := c.Run(`INSERT INTO floor_section_tables (table_id, section_id) SELECT id, ? FROM tables WHERE id = ? ON CONFLICT(table_id) DO UPDATE SET section_id = excluded.section_id`, id, t); err != nil {
			return err
		}
	}
	return nil
}

func (c *C) huddleSecRow(id int64) (store.Row, error) {
	r, err := c.One(`SELECT * FROM floor_sections WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	return r, nil
}

/* ---------- supplier price comparison ---------- */

func (c *C) huddlePricePoints(ingID any) ([]store.Row, error) {
	return c.All(`
    SELECT 'order' AS source, l.id AS ref, p.supplier_id, s.name AS supplier, l.cost_cents, p.received_at AS at, NULL AS note FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id JOIN suppliers s ON s.id = p.supplier_id
      WHERE l.ingredient_id = ? AND p.status = 'received' AND p.received_at IS NOT NULL AND l.cost_cents > 0
    UNION ALL
    SELECT 'quote' AS source, q.id AS ref, q.supplier_id, s.name AS supplier, q.cost_cents, q.at, q.note FROM supplier_quotes q JOIN suppliers s ON s.id = q.supplier_id WHERE q.ingredient_id = ?
    ORDER BY at, source, ref`, ingID, ingID)
}

/* ---------- driver mileage ---------- */

func (c *C) huddleRate() float64 {
	f, ok := huddleJSNumber(c.S()["mileage_rate_cents"])
	if !ok || math.IsInf(f, 0) {
		return 0
	}
	return f
}

/* ---------- recipe cards ---------- */

func (c *C) huddleItem(id int64) (store.Row, error) {
	m, err := c.One(`SELECT id, name, category, price_cents FROM menu_items WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, notFound("Not found")
	}
	return m, nil
}

func huddleSteps(v any) []any {
	var l []any
	if json.Unmarshal([]byte(str(v)), &l) != nil || l == nil {
		return []any{}
	}
	return l
}

func (c *C) huddleCard(m store.Row) (M, error) {
	cd, err := c.One(`SELECT * FROM recipe_cards WHERE item_id = ?`, m["id"])
	if err != nil {
		return nil, err
	}
	prows, err := c.All(`SELECT step FROM recipe_photos WHERE item_id = ?`, m["id"])
	if err != nil {
		return nil, err
	}
	photos := map[int64]bool{}
	for _, p := range prows {
		photos[i64(p["step"])] = true
	}
	ings, err := c.All(`SELECT g.name, g.unit, r.qty, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ? ORDER BY g.name, g.id`, m["id"])
	if err != nil {
		return nil, err
	}
	steps := []any{}
	if cd != nil {
		steps = huddleSteps(cd["steps"])
	}
	stepsOut := []M{}
	for i, s := range steps {
		var text any
		if sm, ok := s.(map[string]any); ok {
			text = sm["text"]
		}
		stepsOut = append(stepsOut, M{"text": text, "photo": photos[int64(i)]})
	}
	ingOut := []M{}
	total := 0.0
	for _, g := range ings {
		v := f64(g["qty"]) * f64(g["cost_cents"])
		total += v
		ingOut = append(ingOut, M{"name": g["name"], "unit": g["unit"], "qty": g["qty"], "costCents": huddleR2(v)})
	}
	var yq, yu, pm, upd any = int64(1), "portion", nil, nil
	notes := ""
	if cd != nil {
		yq, yu, pm, upd, notes = cd["yield_qty"], cd["yield_unit"], cd["prep_minutes"], orNil(cd["updated_at"]), str(cd["notes"])
	}
	return M{"itemId": m["id"], "name": m["name"], "category": m["category"], "priceCents": m["price_cents"], "hasCard": cd != nil, "yieldQty": yq, "yieldUnit": yu,
		"prepMinutes": pm, "notes": notes, "steps": stepsOut, "ingredients": ingOut, "costCents": huddleR2(total), "updatedAt": upd}, nil
}

// huddleStepOf is stepOf(req): the step number 0..39, else 404.
func (c *C) huddleStepOf() (int64, error) {
	n, ok := huddleJSNumber(c.Param("n"))
	if !ok || n != math.Trunc(n) || math.IsInf(n, 0) || n < 0 || n > 39 {
		return 0, notFound("Not found")
	}
	return int64(n), nil
}

type huddleStep struct {
	Text any `json:"text"`
}

func (a *App) registerHuddle(rt *router) {
	a.G["lineupFor"] = func(c *C, args ...any) (any, error) {
		l, err := c.huddleLineupFor(str(args[0]), false)
		if err != nil {
			return nil, err
		}
		if l["note"] != "" || l["specials"] != "" || l["focus"] != "" || len(l["eightySixed"].([]any)) > 0 || len(l["celebrations"].([]any)) > 0 || len(l["equipmentDown"].([]any)) > 0 || l["mod"] != nil || len(l["events"].([]any)) > 0 {
			return l, nil
		}
		return nil, nil
	}
	a.G["lineupRead"] = func(c *C, args ...any) (any, error) { return nil, c.huddleLineupRead(args[0]) }

	/* ---------- pre-shift lineup ---------- */
	rt.staff("GET /huddle/lineup", "staff", func(c *C) error {
		l, err := c.huddleLineupFor(huddleDayQ(c, c.Q("day")), officeIsMgr(c))
		if err != nil {
			return err
		}
		return c.JSON(l)
	})
	rt.staff("PUT /huddle/lineup", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("day", valid.String().RegexMsg(huddleDayRE.String(), "Pick a day"), "note", valid.String().Trim().Max(600).Default(""),
			"specials", valid.String().Trim().Max(600).Default(""), "focus", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		day := str(b["day"])
		if day < addDays(officeToday(c), -1) {
			return bad("That day has passed")
		}
		if _, err := c.Run(`INSERT INTO lineups (day, note, specials, focus, updated_by, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET note = excluded.note, specials = excluded.specials, focus = excluded.focus, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
			day, b["note"], b["specials"], b["focus"], c.U.ID, store.Now()); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM lineup_reads WHERE day = ?`, day); err != nil {
			return err
		}
		if err := c.Audit("lineup.save", day); err != nil {
			return err
		}
		c.Notify("lineup")
		l, err := c.huddleLineupFor(day, true)
		if err != nil {
			return err
		}
		return c.JSON(l)
	})
	rt.staff("POST /huddle/lineup/read", "staff", func(c *C) error {
		if err := c.huddleLineupRead(c.U.ID); err != nil {
			return err
		}
		return c.OK()
	})

	/* ---------- floor sections ---------- */
	rt.staff("GET /huddle/sections", "staff", func(c *C) error {
		s, err := c.huddleSections()
		if err != nil {
			return err
		}
		return c.JSON(s)
	})
	rt.staff("POST /huddle/sections", "manager", func(c *C) error {
		b, err := c.Body(huddleSecSchema())
		if err != nil {
			return err
		}
		sort, err := c.N(`SELECT COALESCE(MAX(sort),0) + 1 n FROM floor_sections`)
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO floor_sections (name, color, sort) VALUES (?,?,?)`, b["name"], b["color"], sort)
		if err != nil {
			return err
		}
		if err := c.huddleSetTables(r.LastID, b["tableIds"]); err != nil {
			return err
		}
		if err := c.Audit("section.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("tables")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /huddle/sections/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(huddleSecSchema())
		if err != nil {
			return err
		}
		if _, err := c.huddleSecRow(id); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE floor_sections SET name = ?, color = ? WHERE id = ?`, b["name"], b["color"], id); err != nil {
			return err
		}
		if err := c.huddleSetTables(id, b["tableIds"]); err != nil {
			return err
		}
		if err := c.Audit("section.edit", str(b["name"])); err != nil {
			return err
		}
		c.Notify("tables")
		return c.OK()
	})
	rt.staff("DELETE /huddle/sections/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.huddleSecRow(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM floor_section_tables WHERE section_id = ?`, r["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM floor_sections WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		if err := c.sectionSync(); err != nil {
			return err
		}
		if err := c.Audit("section.delete", str(r["name"])); err != nil {
			return err
		}
		c.Notify("tables")
		return c.OK()
	})
	rt.staff("POST /huddle/sections/{id}/assign", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("userId", valid.Int().Positive().Nullable()))
		if err != nil {
			return err
		}
		r, err := c.huddleSecRow(id)
		if err != nil {
			return err
		}
		var who store.Row
		if b["userId"] != nil {
			if who, err = c.One(`SELECT id, name FROM users WHERE id = ? AND active = 1`, b["userId"]); err != nil {
				return err
			}
			if who == nil {
				return notFound("Not found")
			}
		}
		var sid any
		label := "nobody"
		if who != nil {
			sid, label = who["id"], str(who["name"])
		}
		res, err := c.Run(`UPDATE tables SET server_id = ? WHERE id IN (SELECT table_id FROM floor_section_tables WHERE section_id = ?)`, sid, id)
		if err != nil {
			return err
		}
		if err := c.sectionSync(); err != nil {
			return err
		}
		if err := c.Audit("section.assign", fmt.Sprintf("%s: %s", str(r["name"]), label)); err != nil {
			return err
		}
		c.Notify("tables")
		return c.JSON(M{"ok": true, "tables": res.Changes})
	})
	rt.staff("POST /huddle/sections/clear", "manager", func(c *C) error {
		res, err := c.Run(`UPDATE tables SET server_id = NULL WHERE id IN (SELECT table_id FROM floor_section_tables)`)
		if err != nil {
			return err
		}
		if err := c.sectionSync(); err != nil {
			return err
		}
		if err := c.Audit("section.clear", fmt.Sprintf("%d tables", res.Changes)); err != nil {
			return err
		}
		c.Notify("tables")
		return c.JSON(M{"ok": true, "tables": res.Changes})
	})

	/* ---------- supplier price comparison ---------- */
	rt.staff("GET /huddle/prices", "manager", func(c *C) error {
		ings, err := c.All(`SELECT g.id, g.name, g.unit, g.cost_cents, g.supplier_id, s.name supplier FROM ingredients g LEFT JOIN suppliers s ON s.id = g.supplier_id WHERE g.active = 1 ORDER BY g.name, g.id`)
		if err != nil {
			return err
		}
		type sup struct {
			id     int64
			name   any
			cents  float64
			at     any
			source any
			points int
		}
		type item struct {
			m       M
			name    string
			savings float64
		}
		out := []item{}
		for _, g := range ings {
			pts, err := c.huddlePricePoints(g["id"])
			if err != nil {
				return err
			}
			if len(pts) == 0 {
				continue
			}
			by := map[int64]*sup{}
			order := []*sup{}
			for _, p := range pts {
				k := i64(p["supplier_id"])
				s := by[k]
				if s == nil {
					s = &sup{id: k}
					by[k] = s
					order = append(order, s)
				}
				s.name, s.cents, s.at, s.source = p["supplier"], huddleR2(f64(p["cost_cents"])), p["at"], p["source"]
				s.points++
			}
			sort.SliceStable(order, func(i, j int) bool {
				if order[i].cents != order[j].cents {
					return order[i].cents < order[j].cents
				}
				return order[i].id < order[j].id
			})
			sups := []M{}
			for _, s := range order {
				sups = append(sups, M{"supplierId": s.id, "name": s.name, "latestCents": s.cents, "latestAt": s.at, "source": s.source, "points": s.points})
			}
			cheap := order[0]
			cur := huddleR2(f64(g["cost_cents"]))
			savings := 0.0
			if cur > 0 && cheap.cents < cur {
				savings = float64(roundJS(((cur-cheap.cents)/cur)*1000)) / 10
			}
			out = append(out, item{m: M{"ingredientId": g["id"], "name": g["name"], "unit": g["unit"], "currentCents": cur, "currentSupplier": orNil(g["supplier"]), "suppliers": sups,
				"cheapest": M{"supplierId": cheap.id, "name": cheap.name, "cents": cheap.cents}, "savingsPct": savings}, name: str(g["name"]), savings: savings})
		}
		sort.SliceStable(out, func(i, j int) bool {
			if out[i].savings != out[j].savings {
				return out[i].savings > out[j].savings
			}
			return deskLocaleCmp(out[i].name, out[j].name) < 0
		})
		items := []M{}
		for _, x := range out {
			items = append(items, x.m)
		}
		suppliers, err := c.All(`SELECT id, name FROM suppliers WHERE active = 1 ORDER BY name, id`)
		if err != nil {
			return err
		}
		ingList := []M{}
		for _, g := range ings {
			ingList = append(ingList, M{"id": g["id"], "name": g["name"], "unit": g["unit"]})
		}
		return c.JSON(M{"items": items, "suppliers": suppliers, "ingredients": ingList})
	})
	rt.staff("GET /huddle/prices/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT id, name, unit, cost_cents FROM ingredients WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("Not found")
		}
		pts, err := c.huddlePricePoints(g["id"])
		if err != nil {
			return err
		}
		hist := []M{}
		for _, p := range pts {
			hist = append(hist, M{"source": p["source"], "id": p["ref"], "supplierId": p["supplier_id"], "supplier": p["supplier"], "cents": huddleR2(f64(p["cost_cents"])), "at": p["at"], "note": p["note"]})
		}
		return c.JSON(M{"ingredientId": g["id"], "name": g["name"], "unit": g["unit"], "currentCents": huddleR2(f64(g["cost_cents"])), "history": hist})
	})
	rt.staff("POST /huddle/quotes", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("ingredientId", valid.Int().Positive(), "supplierId", valid.Int().Positive(), "costCents", valid.Number().Min(0.01).Max(10_000_000), "note", officeOpt(120)))
		if err != nil {
			return err
		}
		g, err := c.One(`SELECT name FROM ingredients WHERE id = ?`, b["ingredientId"])
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT name FROM suppliers WHERE id = ?`, b["supplierId"])
		if err != nil {
			return err
		}
		if g == nil || s == nil {
			return notFound("Not found")
		}
		r, err := c.Run(`INSERT INTO supplier_quotes (ingredient_id, supplier_id, cost_cents, note, user_id) VALUES (?,?,?,?,?)`, b["ingredientId"], b["supplierId"], f64(b["costCents"]), orNil(b["note"]), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("price.quote", fmt.Sprintf("%s from %s: $%.2f", str(g["name"]), str(s["name"]), f64(b["costCents"])/100)); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("DELETE /huddle/quotes/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM supplier_quotes WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		return c.OK()
	})

	/* ---------- driver mileage ---------- */
	rt.staff("GET /huddle/mileage/estimate", "staff", func(c *C) error {
		day := huddleDayQ(c, c.Q("day"))
		uid := c.U.ID
		if q := c.Q("userId"); officeIsMgr(c) && huddleDigits.MatchString(q) {
			f, _ := strconv.ParseFloat(q, 64)
			uid = int64(f)
		}
		s := c.S()
		lat, okLat := huddleJSNumber(s["biz_lat"])
		lng, okLng := huddleJSNumber(s["biz_lng"])
		if s["biz_lat"] == "" || s["biz_lng"] == "" || !okLat || !okLng || math.IsInf(lat, 0) || math.IsInf(lng, 0) {
			return c.JSON(M{"day": day, "userId": uid, "deliveries": 0, "miles": 0, "located": 0, "needsLocation": true})
		}
		start, end := opsDayBounds(day, opsTZ(c))
		rows, err := c.All(`SELECT id, number, drop_lat, drop_lng FROM orders WHERE driver_id = ? AND delivered_at >= ? AND delivered_at < ? ORDER BY id`, uid, start, end)
		if err != nil {
			return err
		}
		trip := 2.0
		if s["mileage_round_trip"] == "0" {
			trip = 1
		}
		located := 0
		miles := 0.0
		for _, o := range rows {
			if o["drop_lat"] == nil || o["drop_lng"] == nil {
				continue
			}
			located++
			miles += huddleMilesBetween(lat, lng, f64(o["drop_lat"]), f64(o["drop_lng"])) * trip
		}
		return c.JSON(M{"day": day, "userId": uid, "deliveries": len(rows), "located": located, "miles": huddleR1(miles), "needsLocation": false})
	})
	rt.staff("POST /huddle/mileage", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("userId", valid.Int().Positive().Optional(), "day", valid.String().RegexMsg(huddleDayRE.String(), "Pick a day"),
			"miles", valid.Number().Min(0.1).Max(1000), "orders", valid.Int().Min(0).Max(200).Default(0), "note", officeOpt(120),
			"source", valid.Enum("manual", "auto").Default("manual")))
		if err != nil {
			return err
		}
		uid := c.U.ID
		if v, ok := b["userId"]; ok && v != nil {
			uid = i64(v)
		}
		if uid != c.U.ID && !officeIsMgr(c) {
			return forbidden("Only a manager can log miles for someone else")
		}
		day := str(b["day"])
		if day > officeToday(c) {
			return bad("That day hasn't happened yet")
		}
		who, err := c.One(`SELECT name FROM users WHERE id = ? AND active = 1`, uid)
		if err != nil {
			return err
		}
		if who == nil {
			return notFound("Not found")
		}
		miles := huddleR1(f64(b["miles"]))
		r, err := c.Run(`INSERT INTO driver_trips (user_id, day, miles, note, orders, source, created_by) VALUES (?,?,?,?,?,?,?)`, uid, day, miles, orNil(b["note"]), b["orders"], b["source"], c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("mileage.log", fmt.Sprintf("%s %s: %s mi", str(who["name"]), day, fmtJSNum(miles))); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID, "payCents": roundJS(miles * c.huddleRate())})
	})
	rt.staff("DELETE /huddle/mileage/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT * FROM driver_trips WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil || (!officeIsMgr(c) && (i64(r["user_id"]) != c.U.ID || str(r["day"]) != officeToday(c))) {
			return notFound("Not found")
		}
		if _, err := c.Run(`DELETE FROM driver_trips WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("GET /huddle/mileage", "staff", func(c *C) error {
		today := officeToday(c)
		to := c.Q("to")
		if !huddleDayRE.MatchString(to) {
			to = today
		}
		from := c.Q("from")
		if !huddleDayRE.MatchString(from) {
			from = addDays(to, -13)
		}
		all := officeIsMgr(c)
		rc := c.huddleRate()
		q := `SELECT t.id, t.user_id, u.name, t.day, t.miles, t.orders, t.note, t.source, t.at FROM driver_trips t LEFT JOIN users u ON u.id = t.user_id WHERE t.day >= ? AND t.day <= ?`
		args := []any{from, to}
		if !all {
			q += ` AND t.user_id = ?`
			args = append(args, c.U.ID)
		}
		list, err := c.All(q+` ORDER BY t.day DESC, t.id DESC LIMIT 500`, args...)
		if err != nil {
			return err
		}
		type person struct {
			id     int64
			name   any
			trips  int
			miles  float64
			orders int64
		}
		by := map[int64]*person{}
		order := []*person{}
		total := 0.0
		for _, x := range list {
			k := i64(x["user_id"])
			p := by[k]
			if p == nil {
				p = &person{id: k, name: x["name"]}
				by[k] = p
				order = append(order, p)
			}
			p.trips++
			p.miles += f64(x["miles"])
			p.orders += i64(x["orders"])
			total += f64(x["miles"])
			x["payCents"] = roundJS(f64(x["miles"]) * rc)
		}
		for _, p := range order {
			p.miles = huddleR1(p.miles)
		}
		sort.SliceStable(order, func(i, j int) bool {
			if order[i].miles != order[j].miles {
				return order[i].miles > order[j].miles
			}
			return order[i].id < order[j].id
		})
		people := []M{}
		for _, p := range order {
			people = append(people, M{"userId": p.id, "name": p.name, "trips": p.trips, "miles": p.miles, "orders": p.orders, "payCents": roundJS(p.miles * rc)})
		}
		miles := huddleR1(total)
		return c.JSON(M{"from": from, "to": to, "rateCents": rc, "list": list, "people": people, "totals": M{"trips": len(list), "miles": miles, "payCents": roundJS(miles * rc)}})
	})

	/* ---------- recipe cards ---------- */
	rt.staff("GET /huddle/recipes", "staff", func(c *C) error {
		crows, err := c.All(`SELECT item_id, steps FROM recipe_cards`)
		if err != nil {
			return err
		}
		cards := map[int64]int{}
		for _, x := range crows {
			cards[i64(x["item_id"])] = len(huddleSteps(x["steps"]))
		}
		irows, err := c.All(`SELECT DISTINCT item_id FROM item_recipes`)
		if err != nil {
			return err
		}
		ing := map[int64]bool{}
		for _, x := range irows {
			ing[i64(x["item_id"])] = true
		}
		items, err := c.All(`SELECT id, name, category FROM menu_items WHERE active = 1 ORDER BY category, sort, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, m := range items {
			id := i64(m["id"])
			n, has := cards[id]
			out = append(out, M{"itemId": m["id"], "name": m["name"], "category": m["category"], "hasCard": has, "steps": n, "hasIngredients": ing[id]})
		}
		return c.JSON(out)
	})
	rt.staff("GET /huddle/recipes/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.huddleItem(id)
		if err != nil {
			return err
		}
		cd, err := c.huddleCard(m)
		if err != nil {
			return err
		}
		return c.JSON(cd)
	})
	rt.staff("PUT /huddle/recipes/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("yieldQty", valid.Number().Min(0.01).Max(10000).Default(1), "yieldUnit", valid.String().Trim().Min(1).Max(20).Default("portion"),
			"prepMinutes", valid.Int().Min(0).Max(1440).Nullable().Optional(), "notes", valid.String().Trim().Max(1000).Optional(),
			"steps", valid.Array(valid.Ordered("text", valid.String().Trim().Min(1).Max(500))).Max(40)))
		if err != nil {
			return err
		}
		m, err := c.huddleItem(id)
		if err != nil {
			return err
		}
		steps, _ := b["steps"].([]any)
		stored := []huddleStep{}
		for _, s := range steps {
			stored = append(stored, huddleStep{s.(valid.M)["text"]})
		}
		if _, err := c.Run(`INSERT INTO recipe_cards (item_id, yield_qty, yield_unit, prep_minutes, steps, notes, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET yield_qty = excluded.yield_qty, yield_unit = excluded.yield_unit, prep_minutes = excluded.prep_minutes, steps = excluded.steps, notes = excluded.notes, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
			id, f64(b["yieldQty"]), b["yieldUnit"], b["prepMinutes"], counterStringify(stored), orNil(b["notes"]), c.U.ID, store.Now()); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM recipe_photos WHERE item_id = ? AND step >= ?`, id, len(steps)); err != nil {
			return err
		}
		if err := c.Audit("recipe.card", fmt.Sprintf("%s: %d steps", str(m["name"]), len(steps))); err != nil {
			return err
		}
		c.Notify("menu")
		cd, err := c.huddleCard(m)
		if err != nil {
			return err
		}
		return c.JSON(cd)
	})
	rt.staff("PUT /huddle/recipes/{id}/steps/{n}/photo", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		n, err := c.huddleStepOf()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("image", valid.String().Max(700000).RegexMsg(`^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$`, "That picture could not be read")))
		if err != nil {
			return err
		}
		m, err := c.huddleItem(id)
		if err != nil {
			return err
		}
		cd, err := c.One(`SELECT steps FROM recipe_cards WHERE item_id = ?`, id)
		if err != nil {
			return err
		}
		if cd == nil || n >= int64(len(huddleSteps(cd["steps"]))) {
			return conflict("Save the steps first")
		}
		mm := huddleImageRE.FindStringSubmatch(str(b["image"]))
		if _, err := c.Run(`INSERT INTO recipe_photos (item_id, step, mime, data) VALUES (?,?,?,?) ON CONFLICT(item_id, step) DO UPDATE SET mime = excluded.mime, data = excluded.data`, id, n, mm[1], mm[2]); err != nil {
			return err
		}
		if err := c.Audit("recipe.photo", fmt.Sprintf("%s step %d", str(m["name"]), n+1)); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /huddle/recipes/{id}/steps/{n}/photo", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		n, err := c.huddleStepOf()
		if err != nil {
			return err
		}
		r, err := c.Run(`DELETE FROM recipe_photos WHERE item_id = ? AND step = ?`, id, n)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		return c.OK()
	})
	rt.staff("GET /huddle/recipes/{id}/steps/{n}/photo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		n, err := c.huddleStepOf()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT mime, data FROM recipe_photos WHERE item_id = ? AND step = ?`, id, n)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		data := str(p["data"])
		raw, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			raw, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(data, "="))
		}
		c.W.Header().Set("Content-Type", str(p["mime"]))
		c.W.Header().Set("Cache-Control", "private, max-age=60")
		_, err = c.W.Write(raw)
		return err
	})
}
