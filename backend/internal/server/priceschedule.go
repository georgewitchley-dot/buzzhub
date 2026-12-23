package server

// Port of priceschedule.js: planned price changes on the Price Desk. A new price for one dish, or a planner change for
// the menu, a category or picked dishes, set to start at a date and time (the location's own time). They wait as
// 'pending'; when due, the autopilot job "scheduled prices" applies them through pricedeskApply, the same code as an
// immediate change (price_changes batch, audit, menu refresh, and the 14-day "Did it work?" result and push). A dish
// whose price was changed by hand since, or that is no longer on the menu, is left as it is and the owner is told.
// (The tables are created by migrations/0036_catering_holds_price_schedules.sql.)

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerPriceSchedule) }

const (
	priceschedGone   = "This dish is no longer on the menu"
	priceschedByHand = "The price was changed by hand since this was planned"
)

var priceschedTimeRE = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

func priceschedUSD(c int64) string { return "$" + dollars(c) }

// priceschedBlock says why a dish of a planned change can't be changed now ("" when it can), and its price now.
func (c *C) priceschedBlock(it store.Row) (any, string, error) {
	m, err := c.One(`SELECT price_cents, active FROM menu_items WHERE id = ?`, it["item_id"])
	if err != nil {
		return nil, "", err
	}
	if m == nil {
		return nil, priceschedGone, nil
	}
	now := i64(m["price_cents"])
	if i64(m["active"]) != 1 {
		return now, priceschedGone, nil
	}
	if now != i64(it["old_cents"]) {
		return now, priceschedByHand, nil
	}
	return now, "", nil
}

func (c *C) priceschedView(s store.Row) (M, error) {
	pending := str(s["status"]) == "pending"
	rows, err := c.All(`SELECT * FROM price_schedule_items WHERE schedule_id = ? ORDER BY id`, s["id"])
	if err != nil {
		return nil, err
	}
	items := []M{}
	var up int64
	for _, it := range rows {
		now, note, err := c.priceschedBlock(it)
		if err != nil {
			return nil, err
		}
		var n any
		if pending {
			if note != "" {
				n = note
			}
		} else {
			n = orNil(it["note"])
		}
		items = append(items, M{"itemId": i64(it["item_id"]), "name": it["name"], "oldCents": i64(it["old_cents"]), "newCents": i64(it["new_cents"]), "nowCents": now,
			"status": it["status"], "note": n})
		up += i64(it["new_cents"]) - i64(it["old_cents"])
	}
	by, err := c.crewpathName(s["user_id"])
	if err != nil {
		return nil, err
	}
	doneBy, err := c.crewpathName(s["done_by"])
	if err != nil {
		return nil, err
	}
	return M{"id": s["id"], "startLocal": s["start_local"], "summary": s["summary"], "status": s["status"], "note": orNil(s["note"]), "batch": orNil(s["batch"]),
		"by": by, "createdAt": s["created_at"], "doneAt": orNil(s["done_at"]), "doneBy": doneBy, "count": len(items), "upCents": up, "items": items}, nil
}

func (c *C) priceschedViewID(id any) (M, error) {
	s, err := c.Get(`SELECT * FROM price_schedules WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	return c.priceschedView(s)
}

func (c *C) priceschedList() (M, error) {
	views := func(q string) ([]M, error) {
		rows, err := c.All(q)
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, r := range rows {
			v, err := c.priceschedView(r)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	}
	pending, err := views(`SELECT * FROM price_schedules WHERE status = 'pending' ORDER BY start_local, id`)
	if err != nil {
		return nil, err
	}
	done, err := views(`SELECT * FROM price_schedules WHERE status <> 'pending' ORDER BY id DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	return M{"now": localNow(opsTZ(c)).Stamp, "pending": pending, "done": done}, nil
}

// priceschedSweep applies the planned changes that are due. Gives the changes applied (in full or in part) and the
// dishes left as they are.
func (c *C) priceschedSweep() (int, int, error) {
	due, err := c.All(`SELECT * FROM price_schedules WHERE status = 'pending' AND start_local <= ? ORDER BY start_local, id`, localNow(opsTZ(c)).Stamp)
	if err != nil || len(due) == 0 {
		return 0, 0, err
	}
	if _, err := c.officePriceSweep(); err != nil {
		return 0, 0, err
	}
	applied, skippedN := 0, 0
	for _, s := range due {
		items, err := c.All(`SELECT * FROM price_schedule_items WHERE schedule_id = ? ORDER BY id`, s["id"])
		if err != nil {
			return 0, 0, err
		}
		type skip struct {
			it   store.Row
			note string
		}
		change, skipped := []pricedeskRow{}, []skip{}
		for _, it := range items {
			_, note, err := c.priceschedBlock(it)
			if err != nil {
				return 0, 0, err
			}
			if note != "" {
				skipped = append(skipped, skip{it, note})
				continue
			}
			change = append(change, pricedeskRow{id: i64(it["item_id"]), name: it["name"], current: i64(it["old_cents"]), newC: i64(it["new_cents"])})
		}
		var user *auth.User
		if s["user_id"] != nil {
			u, err := c.One(`SELECT id, name, role FROM users WHERE id = ?`, s["user_id"])
			if err != nil {
				return 0, 0, err
			}
			if u != nil {
				user = &auth.User{ID: i64(u["id"]), Name: str(u["name"]), Role: str(u["role"])}
			}
		}
		var batch any
		if len(change) > 0 {
			b, err := c.pricedeskApply(change, user, "", fmt.Sprintf("%s (planned for %s)", str(s["summary"]), str(s["start_local"])))
			if err != nil {
				return 0, 0, err
			}
			batch = b
		}
		for _, x := range change {
			if _, err := c.Run(`UPDATE price_schedule_items SET status = 'applied' WHERE schedule_id = ? AND item_id = ?`, s["id"], x.id); err != nil {
				return 0, 0, err
			}
		}
		for _, x := range skipped {
			if _, err := c.Run(`UPDATE price_schedule_items SET status = 'skipped', note = ? WHERE id = ?`, x.note, x.it["id"]); err != nil {
				return 0, 0, err
			}
		}
		status := "skipped"
		if len(change) > 0 {
			status = "applied"
		}
		wasWere := "they were"
		if len(skipped) == 1 {
			wasWere = "it was"
		}
		var note any
		if len(skipped) > 0 {
			note = fmt.Sprintf("%d of %d left as %s", len(skipped), len(items), wasWere)
		}
		if _, err := c.Run(`UPDATE price_schedules SET status = ?, batch = ?, note = ?, done_at = datetime('now') WHERE id = ?`, status, batch, note, s["id"]); err != nil {
			return 0, 0, err
		}
		if len(change) > 0 {
			applied++
		}
		if len(skipped) == 0 {
			continue
		}
		skippedN += len(skipped)
		names, whys := []string{}, []string{}
		for i, x := range skipped {
			names = append(names, str(x.it["name"]))
			if i < 5 {
				why := "price changed by hand since"
				if x.note == priceschedGone {
					why = "no longer on the menu"
				}
				whys = append(whys, fmt.Sprintf("%s (%s)", str(x.it["name"]), why))
			}
		}
		detail := fmt.Sprintf("%s: %s", str(s["summary"]), strings.Join(names, ", "))
		if err := c.AuditAs(nil, "menu.price_schedule_skip", detail, ""); err != nil {
			return 0, 0, err
		}
		biz := c.S()["business_name"]
		title := biz + ": a planned price change was skipped"
		if len(change) > 0 {
			title = biz + ": some planned prices were not changed"
		}
		more := ""
		if len(skipped) > 5 {
			more = fmt.Sprintf(" and %d more", len(skipped)-5)
		}
		body := fmt.Sprintf("Left as %s: %s%s. Plan a new change in the Price Desk if you still want it.", wasWere, strings.Join(whys, ", "), more)
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": title, "body": body, "tag": "price-schedule", "url": "/price-desk"}, 0)
	}
	return applied, skippedN, nil
}

func (a *App) registerPriceSchedule(rt *router) {
	rt.staff("GET /price-schedule", "manager", func(c *C) error {
		v, err := c.priceschedList()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /price-schedule", "owner", func(c *C) error {
		w, err := c.Body(valid.Ordered("date", valid.String().Max(20).Default(""), "time", valid.String().Max(10).Default(""), "itemId", valid.Int().Optional(),
			"newCents", valid.Int().Min(0).Max(10000000).Optional()))
		if err != nil {
			return err
		}
		date, tm := str(w["date"]), str(w["time"])
		if !caterholdValidDay(date) || !priceschedTimeRE.MatchString(tm) {
			return bad("Pick a date and time")
		}
		start := date + " " + tm
		if start <= localNow(opsTZ(c)).Stamp {
			return bad("Pick a time later than now")
		}
		if date > addDays(opsToday(c), 366) {
			return bad("Pick a date within a year")
		}
		var change []pricedeskRow
		var summary string
		if _, ok := w["itemId"]; ok && w["itemId"] != nil {
			if w["newCents"] == nil {
				return bad("Enter the new price")
			}
			m, err := c.One(`SELECT id, name, price_cents FROM menu_items WHERE id = ? AND active = 1`, i64(w["itemId"]))
			if err != nil {
				return err
			}
			if m == nil {
				return notFound("That dish was not found")
			}
			nc := i64(w["newCents"])
			if i64(m["price_cents"]) == nc {
				return bad("That is already the price")
			}
			change = []pricedeskRow{{id: i64(m["id"]), name: m["name"], current: i64(m["price_cents"]), newC: nc}}
			summary = fmt.Sprintf("%s: %s to %s", str(m["name"]), priceschedUSD(i64(m["price_cents"])), priceschedUSD(nc))
		} else {
			b, err := c.pricedeskReadPlan()
			if err != nil {
				return err
			}
			rows, _, err := c.pricedeskPlan(b)
			if err != nil {
				return err
			}
			for _, r := range rows {
				if r.change() != 0 {
					change = append(change, r)
				}
			}
			if len(change) == 0 {
				return bad("None of these prices would change")
			}
			summary = pricedeskDescribe(b)
		}
		for _, x := range change {
			p, err := c.One(`SELECT s.start_local FROM price_schedule_items i JOIN price_schedules s ON s.id = i.schedule_id WHERE i.item_id = ? AND s.status = 'pending' ORDER BY s.start_local LIMIT 1`, x.id)
			if err != nil {
				return err
			}
			if p != nil {
				return conflict(fmt.Sprintf("%s already has a price change planned for %s. Cancel that one first.", str(x.name), str(p["start_local"])))
			}
		}
		res, err := c.Run(`INSERT INTO price_schedules (start_local, summary, user_id) VALUES (?,?,?)`, start, summary, c.U.ID)
		if err != nil {
			return err
		}
		for _, x := range change {
			if _, err := c.Run(`INSERT INTO price_schedule_items (schedule_id, item_id, name, old_cents, new_cents) VALUES (?,?,?,?,?)`, res.LastID, x.id, x.name, x.current, x.newC); err != nil {
				return err
			}
		}
		word := "prices"
		if len(change) == 1 {
			word = "price"
		}
		if err := c.Audit("menu.price_schedule", fmt.Sprintf("%d %s on %s: %s", len(change), word, start, summary)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.priceschedViewID(res.LastID)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /price-schedule/check", "owner", func(c *C) error {
		applied, skipped, err := c.priceschedSweep()
		if err != nil {
			return err
		}
		v, err := c.priceschedList()
		if err != nil {
			return err
		}
		v["applied"], v["skipped"] = applied, skipped
		return c.JSON(v)
	})
	rt.staff("POST /price-schedule/{id}/cancel", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		s, err := c.One(`SELECT * FROM price_schedules WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if s == nil {
			return notFound("Not found")
		}
		if str(s["status"]) != "pending" {
			return conflict("This change is no longer waiting")
		}
		if _, err := c.Run(`UPDATE price_schedules SET status = 'cancelled', done_at = datetime('now'), done_by = ? WHERE id = ?`, c.U.ID, s["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE price_schedule_items SET status = 'cancelled' WHERE schedule_id = ?`, s["id"]); err != nil {
			return err
		}
		if err := c.Audit("menu.price_schedule_cancel", fmt.Sprintf("%s: %s", str(s["start_local"]), str(s["summary"]))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.priceschedViewID(s["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	a.every("scheduled prices", time.Minute, func(c *C) error { _, _, err := c.priceschedSweep(); return err })
}
