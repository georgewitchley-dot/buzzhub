package server

// Port of caterhold.js: catering holds. Ingredients set aside for a catering event (event name, event date, an amount
// per ingredient). While a hold is active (status 'held' and the event is today or later) its amounts are not
// available: low-stock alerts, automatic reorders, the Purchasing suggestions, standing orders up to par and the
// catering "use what's on hand" all count stock less what is held (caterholdHeld), and Purchasing shows "Held for
// <event>". A hold can be released, or marked used on or after the event day, which takes the amounts off stock like
// a stock adjustment (backAdjustStock). Holds not acted on 2 days after the event let go on their own (autopilot job
// "catering holds") and managers are told. On the prep day (the event day, or the day before when "Prep the day before"
// is ticked) the hold shows on that day's prep list as its own group "For <event>" (caterholdPrep), ticked off like
// other prep (prep_log kind 'catering'). Released and expired holds drop off the list.
// (The tables are created by migrations/0036_catering_holds_price_schedules.sql, prep_day_before by 0040.)

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerCaterHold) }

const caterholdReleaseDays = 2

var caterholdDayRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func caterholdValidDay(d string) bool {
	if !caterholdDayRE.MatchString(d) {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

// caterholdEntry is what active holds set aside of one ingredient.
type caterholdEntry struct {
	qty   float64
	holds []M
}

// caterholdHeld is heldMap(exceptHoldId): what active holds set aside, per ingredient. except 0 leaves none out.
func (c *C) caterholdHeld(except int64) (map[int64]*caterholdEntry, error) {
	rows, err := c.All(`SELECT l.ingredient_id, l.qty, h.id hold_id, h.name, h.event_date FROM catering_hold_lines l JOIN catering_holds h ON h.id = l.hold_id
		WHERE h.status = 'held' AND h.event_date >= ? ORDER BY h.event_date, h.id, l.id`, opsToday(c))
	if err != nil {
		return nil, err
	}
	m := map[int64]*caterholdEntry{}
	for _, r := range rows {
		if except != 0 && i64(r["hold_id"]) == except {
			continue
		}
		gid := i64(r["ingredient_id"])
		e := m[gid]
		if e == nil {
			e = &caterholdEntry{holds: []M{}}
			m[gid] = e
		}
		e.qty += f64(r["qty"])
		e.holds = append(e.holds, M{"holdId": i64(r["hold_id"]), "name": r["name"], "eventDate": r["event_date"], "qty": backRound(f64(r["qty"]), 2)})
	}
	return m, nil
}

// caterholdPrep is cateringPrep(date): the catering groups on one day's prep list, for holds still held (or already
// marked used) whose prep day is that date. Each line says who ticked it off that day on any kitchen screen.
func (c *C) caterholdPrep(date string) ([]M, error) {
	holds, err := c.All(`SELECT * FROM catering_holds WHERE status IN ('held','used') AND ((prep_day_before = 0 AND event_date = ?) OR (prep_day_before = 1 AND event_date = ?))
		ORDER BY event_date, id`, date, addDays(date, 1))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, h := range holds {
		lines, err := c.All(`SELECT l.id, l.ingredient_id, l.name, l.unit, l.qty, (SELECT p.by_label FROM prep_log p WHERE p.kind = 'catering' AND p.ref_id = l.id AND p.day = ? ORDER BY p.id LIMIT 1) done_by
			FROM catering_hold_lines l WHERE l.hold_id = ? ORDER BY l.id`, date, h["id"])
		if err != nil {
			return nil, err
		}
		ls := []M{}
		for _, l := range lines {
			ls = append(ls, M{"id": l["id"], "ingredientId": l["ingredient_id"], "name": l["name"], "unit": l["unit"], "qty": backRound(f64(l["qty"]), 2), "doneBy": orNil(l["done_by"])})
		}
		out = append(out, M{"holdId": h["id"], "name": h["name"], "title": "For " + str(h["name"]), "eventDate": h["event_date"], "dayBefore": str(h["event_date"]) != date, "lines": ls})
	}
	return out, nil
}

// caterholdQty is heldQty(ingredientId).
func (c *C) caterholdQty(id int64) (float64, error) {
	m, err := c.caterholdHeld(0)
	if err != nil || m[id] == nil {
		return 0, err
	}
	return m[id].qty, nil
}

func (c *C) caterholdView(h store.Row, today string) (M, error) {
	lines, err := c.All(`SELECT l.*, g.stock, g.active FROM catering_hold_lines l LEFT JOIN ingredients g ON g.id = l.ingredient_id WHERE l.hold_id = ? ORDER BY l.id`, h["id"])
	if err != nil {
		return nil, err
	}
	by, err := c.crewpathName(h["user_id"])
	if err != nil {
		return nil, err
	}
	doneBy, err := c.crewpathName(h["done_by"])
	if err != nil {
		return nil, err
	}
	ls := []M{}
	for _, l := range lines {
		var stock any
		if l["stock"] != nil {
			stock = backRound(f64(l["stock"]), 2)
		}
		ls = append(ls, M{"ingredientId": i64(l["ingredient_id"]), "name": l["name"], "unit": l["unit"], "qty": backRound(f64(l["qty"]), 2),
			"tracked": l["stock"] != nil && i64(l["active"]) == 1, "stock": stock})
	}
	held := str(h["status"]) == "held"
	ev := str(h["event_date"])
	dayBefore := i64(h["prep_day_before"]) == 1
	prepOn := ev
	if dayBefore {
		prepOn = addDays(ev, -1)
	}
	return M{"id": h["id"], "name": h["name"], "eventDate": ev, "status": h["status"], "active": held && ev >= today, "canUse": held && today >= ev,
		"releaseOn": addDays(ev, caterholdReleaseDays), "prepDayBefore": dayBefore, "prepOn": prepOn, "by": by, "createdAt": h["created_at"], "doneAt": orNil(h["done_at"]), "doneBy": doneBy, "lines": ls}, nil
}

func (c *C) caterholdViewID(id any) (M, error) {
	h, err := c.Get(`SELECT * FROM catering_holds WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	return c.caterholdView(h, opsToday(c))
}

func (c *C) caterholdList() (M, error) {
	today := opsToday(c)
	views := func(q string) ([]M, error) {
		rows, err := c.All(q)
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, r := range rows {
			v, err := c.caterholdView(r, today)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	}
	open, err := views(`SELECT * FROM catering_holds WHERE status = 'held' ORDER BY event_date, id`)
	if err != nil {
		return nil, err
	}
	done, err := views(`SELECT * FROM catering_holds WHERE status <> 'held' ORDER BY id DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	return M{"today": today, "releaseDays": caterholdReleaseDays, "holds": open, "done": done}, nil
}

// caterholdSweep lets go of holds still waiting caterholdReleaseDays after their event, and tells managers.
func (c *C) caterholdSweep() (int, error) {
	due, err := c.All(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date <= ? ORDER BY event_date, id`, addDays(opsToday(c), -caterholdReleaseDays))
	if err != nil || len(due) == 0 {
		return 0, err
	}
	for _, h := range due {
		if _, err := c.Run(`UPDATE catering_holds SET status = 'expired', done_at = datetime('now') WHERE id = ?`, h["id"]); err != nil {
			return 0, err
		}
		if err := c.AuditAs(nil, "catering.hold_expired", fmt.Sprintf("%s (%s)", str(h["name"]), str(h["event_date"])), ""); err != nil {
			return 0, err
		}
	}
	biz := c.S()["business_name"]
	one := due[0]
	title := biz + ": catering hold let go"
	body := fmt.Sprintf(`Nobody marked "%s" (%s) as used or released, so what was set aside for it counts as available again. If it was used, count the stock in Purchasing.`, str(one["name"]), str(one["event_date"]))
	if len(due) > 1 {
		title = biz + ": catering holds let go"
		body = fmt.Sprintf("%d catering holds were not marked used or released 2 days after their event, so what was set aside counts as available again. If they were used, count the stock in Purchasing.", len(due))
	}
	c.upkeepTellManagers(title, body, "/catering-scale", "catering-hold")
	return len(due), nil
}

func (a *App) registerCaterHold(rt *router) {
	lowCheck := func(c *C, ids []any) error {
		for _, id := range ids {
			if err := c.backLowCheck(id); err != nil {
				return err
			}
		}
		return nil
	}
	hold := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		h, err := c.One(`SELECT * FROM catering_holds WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		if h == nil {
			return nil, notFound("Not found")
		}
		return h, nil
	}
	holdLines := func(c *C, id any) ([]any, error) {
		rows, err := c.All(`SELECT ingredient_id FROM catering_hold_lines WHERE hold_id = ? ORDER BY id`, id)
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, r := range rows {
			out = append(out, r["ingredient_id"])
		}
		return out, nil
	}

	rt.staff("GET /catering-holds", "manager", func(c *C) error {
		v, err := c.caterholdList()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Max(200).Default(""), "eventDate", valid.String().Max(20).Default(""),
			"lines", valid.Array(valid.Ordered("ingredientId", valid.Int(), "qty", valid.Number().Min(0).Max(1e6))).Max(100).Default([]any{}),
			"prepDayBefore", valid.Bool().Default(false)))
		if err != nil {
			return err
		}
		name := strings.TrimSpace(str(b["name"]))
		ev := str(b["eventDate"])
		if name == "" {
			return bad("Give the event a name")
		}
		if len(utf16.Encode([]rune(name))) > 80 {
			return bad("Keep the event name under 80 characters")
		}
		if !caterholdValidDay(ev) {
			return bad("Pick the event date")
		}
		today := opsToday(c)
		if ev < today {
			return bad("Pick today or a later date")
		}
		if ev > addDays(today, 366) {
			return bad("Pick a date within a year")
		}
		type line struct {
			id   int64
			qty  float64
			name string
			unit string
		}
		lines := []*line{}
		seen := map[int64]bool{}
		dup := false
		raw, _ := b["lines"].([]any)
		for _, lv := range raw {
			l := lv.(valid.M)
			if f64(l["qty"]) <= 0 {
				continue
			}
			id := i64(l["ingredientId"])
			if seen[id] {
				dup = true
			}
			seen[id] = true
			lines = append(lines, &line{id: id, qty: f64(l["qty"])})
		}
		if len(lines) == 0 {
			return bad("Set aside at least one ingredient")
		}
		if dup {
			return bad("Each ingredient once")
		}
		for _, l := range lines {
			g, err := c.One(`SELECT id, name, unit FROM ingredients WHERE id = ? AND active = 1`, l.id)
			if err != nil {
				return err
			}
			if g == nil {
				return notFound("That ingredient is not on the list")
			}
			l.name, l.unit = str(g["name"]), str(g["unit"])
		}
		prepDay := 0
		if b["prepDayBefore"] == true {
			prepDay = 1
		}
		res, err := c.Run(`INSERT INTO catering_holds (name, event_date, user_id, prep_day_before) VALUES (?,?,?,?)`, name, ev, c.U.ID, prepDay)
		if err != nil {
			return err
		}
		ids := []any{}
		for _, l := range lines {
			if _, err := c.Run(`INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (?,?,?,?,?)`, res.LastID, l.id, l.name, l.unit, l.qty); err != nil {
				return err
			}
			ids = append(ids, l.id)
		}
		if err := lowCheck(c, ids); err != nil {
			return err
		}
		word := "ingredients"
		if len(lines) == 1 {
			word = "ingredient"
		}
		if err := c.Audit("catering.hold", fmt.Sprintf("%s on %s: %d %s", name, ev, len(lines), word)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(res.LastID)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/check", "manager", func(c *C) error {
		n, err := c.caterholdSweep()
		if err != nil {
			return err
		}
		if n > 0 {
			c.Notify("menu")
		}
		v, err := c.caterholdList()
		if err != nil {
			return err
		}
		v["released"] = n
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/release", "manager", func(c *C) error {
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		if _, err := c.Run(`UPDATE catering_holds SET status = 'released', done_at = datetime('now'), done_by = ? WHERE id = ?`, c.U.ID, h["id"]); err != nil {
			return err
		}
		ids, err := holdLines(c, h["id"])
		if err != nil {
			return err
		}
		if err := lowCheck(c, ids); err != nil {
			return err
		}
		if err := c.Audit("catering.hold_release", fmt.Sprintf("%s (%s)", str(h["name"]), str(h["event_date"]))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/prep-day", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("dayBefore", valid.Bool()))
		if err != nil {
			return err
		}
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		on, what := 0, "prep on the day"
		if b["dayBefore"] == true {
			on, what = 1, "prep the day before"
		}
		if _, err := c.Run(`UPDATE catering_holds SET prep_day_before = ? WHERE id = ?`, on, h["id"]); err != nil {
			return err
		}
		if err := c.Audit("catering.hold_prep_day", fmt.Sprintf("%s (%s): %s", str(h["name"]), str(h["event_date"]), what)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/used", "manager", func(c *C) error {
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		ev := str(h["event_date"])
		if opsToday(c) < ev {
			return conflict(fmt.Sprintf("You can mark it used on or after the event day (%s). To free the ingredients now, release it.", ev))
		}
		if _, err := c.Run(`UPDATE catering_holds SET status = 'used', done_at = datetime('now'), done_by = ? WHERE id = ?`, c.U.ID, h["id"]); err != nil {
			return err
		}
		lines, err := c.All(`SELECT * FROM catering_hold_lines WHERE hold_id = ? ORDER BY id`, h["id"])
		if err != nil {
			return err
		}
		taken, untracked := []M{}, []any{}
		for _, l := range lines {
			g, err := c.One(`SELECT * FROM ingredients WHERE id = ?`, l["ingredient_id"])
			if err != nil {
				return err
			}
			if g == nil || g["stock"] == nil || i64(g["active"]) != 1 {
				untracked = append(untracked, l["name"])
				continue
			}
			next, err := c.backAdjustStock(g, f64(g["stock"])-f64(l["qty"]), "catering", "ingredient.catering", fmt.Sprintf(" (%s)", str(h["name"])))
			if err != nil {
				return err
			}
			taken = append(taken, M{"ingredientId": i64(g["id"]), "name": g["name"], "unit": g["unit"], "qty": backRound(f64(l["qty"]), 2), "stock": next})
		}
		if err := c.Audit("catering.hold_used", fmt.Sprintf("%s (%s): %d taken off stock", str(h["name"]), ev, len(taken))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		v["taken"], v["untracked"] = taken, untracked
		return c.JSON(v)
	})
	a.every("catering holds", time.Hour, func(c *C) error {
		n, err := c.caterholdSweep()
		if err == nil && n > 0 {
			c.Notify("menu")
		}
		return err
	})
}
