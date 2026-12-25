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

// Port of opsbook.js (round 39): blind drawer counts (the count history; ops.go hides the expected cash from staff when
// it is on), card tip adjustments with an audit trail, merchandise with sizes (each size is a menu item in "Merchandise"
// with its own stock, kept off kitchen screens and tickets), recipe change history, and the draft line cleaning log.
// (The tables are created by migrations/0019_round39.sql.)

func init() { modules = append(modules, (*App).registerOpsBook) }

var opsbookTipReasons = []string{"slip", "typo", "guest_request", "other"}

const opsbookMerchCat = "Merchandise"

// opsbookHoursSince is hoursSince(ts).
func opsbookHoursSince(ts string) float64 {
	return float64(time.Now().UnixMilli()-opsMs(ts)) / 3600000
}

/* ---------- recipe change history (called from back.go PUT /recipes/{itemId}) ---------- */

type opsbookLine struct {
	IngredientID int64   `json:"ingredientId"`
	Qty          float64 `json:"qty"`
}

func opsbookLinesJSON(ls []opsbookLine) string {
	parts := make([]string, len(ls))
	for i, l := range ls {
		parts[i] = fmt.Sprintf(`{"ingredientId":%d,"qty":%s}`, l.IngredientID, fmtJSNum(l.Qty))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// opsbookRecipeHook keeps a recipe save with who changed it; identical saves are skipped.
func (c *C) opsbookRecipeHook(itemID int64, before []store.Row, after []any) error {
	b := []opsbookLine{}
	for _, r := range before {
		b = append(b, opsbookLine{i64(r["ingredient_id"]), f64(r["qty"])})
	}
	a := []opsbookLine{}
	for _, x := range after {
		l, _ := x.(map[string]any)
		a = append(a, opsbookLine{i64(l["ingredientId"]), f64(l["qty"])})
	}
	sort.SliceStable(b, func(i, j int) bool { return b[i].IngredientID < b[j].IngredientID })
	sort.SliceStable(a, func(i, j int) bool { return a[i].IngredientID < a[j].IngredientID })
	bj, aj := opsbookLinesJSON(b), opsbookLinesJSON(a)
	if aj == bj {
		return nil
	}
	var uid any
	if c.U != nil && c.U.ID != 0 {
		uid = c.U.ID
	}
	_, err := c.Run(`INSERT INTO recipe_changes (item_id, before_lines, after_lines, user_id, at) VALUES (?,?,?,?,?)`, itemID, bj, aj, uid, store.Now())
	return err
}

/* ---------- card tip adjustments ---------- */

func (c *C) opsbookTipState(o store.Row, checkUser bool) (string, error) {
	hours := c.checkaddsSetting("tip_adjust_hours")
	if hours == 0 {
		return "Tip adjustments are off. Turn them on in Settings.", nil
	}
	if str(o["status"]) == "void" || !truthy(o["paid_at"]) {
		return "Only paid checks can have their tip changed", nil
	}
	if str(o["payment_method"]) != "card" {
		return "Only card tips can be changed here", nil
	}
	// guests paying online or from the table pay through the card processor; fix those tips there
	if truthy(o["source"]) && str(o["source"]) != "staff" {
		return "This was paid online. Change the tip with the card processor.", nil
	}
	if opsbookHoursSince(str(o["paid_at"])) > float64(hours) {
		return fmt.Sprintf("Tips can only be changed for %d hours after payment", hours), nil
	}
	day := backLocalDate(str(o["paid_at"]), opsTZ(c))
	p, err := c.One(`SELECT 1 x FROM tip_payouts WHERE period_from <= ? AND period_to >= ?`, day, day)
	if err != nil {
		return "", err
	}
	if p != nil {
		return "Tips for that day were already paid out", nil
	}
	if checkUser && !checkaddsIsMgr(c.U.Role) && !(o["created_by"] != nil && i64(o["created_by"]) == c.U.ID) {
		return "Only the server on the check or a manager can change the tip", nil
	}
	return "", nil
}

func opsbookAdjView(a store.Row) M {
	return M{"id": a["id"], "orderId": a["order_id"], "oldCents": a["old_cents"], "newCents": a["new_cents"], "reason": a["reason"], "note": a["note"],
		"by": orNil(a["user_name"]), "at": a["at"]}
}

func (c *C) opsbookOrder() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	o, err := c.One(`SELECT * FROM orders WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if o == nil {
		return nil, notFound("Not found")
	}
	return o, nil
}

/* ---------- merchandise ---------- */

func (c *C) opsbookProduct(id any) (store.Row, error) {
	p, err := c.One(`SELECT * FROM merch_products WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, notFound("Not found")
	}
	return p, nil
}

func (c *C) opsbookVariant() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	v, err := c.One(`SELECT * FROM merch_variants WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if v == nil {
		return nil, notFound("Not found")
	}
	return v, nil
}

func opsbookItemName(name, label string) string {
	if label != "" {
		return name + " (" + label + ")"
	}
	return name
}

func (c *C) opsbookAddVariant(p store.Row, v valid.M, sort int64) (int64, error) {
	label := str(v["label"])
	if label != "" {
		x, err := c.One(`SELECT 1 x FROM merch_variants WHERE product_id = ? AND LOWER(label) = LOWER(?)`, p["id"], label)
		if err != nil {
			return 0, err
		}
		if x != nil {
			return 0, bad("There is already a " + label)
		}
	}
	stock := i64(v["stock"])
	r, err := c.Run(`INSERT INTO menu_items (name, category, price_cents, color, active, guest_orderable, stock) VALUES (?,?,?,?,?,0,?)`,
		opsbookItemName(str(p["name"]), label), opsbookMerchCat, p["price_cents"], "#8b5cf6", p["active"], stock)
	if err != nil {
		return 0, err
	}
	vr, err := c.Run(`INSERT INTO merch_variants (product_id, label, item_id, par, sort) VALUES (?,?,?,?,?)`, p["id"], label, r.LastID, i64(v["par"]), sort)
	if err != nil {
		return 0, err
	}
	if stock != 0 {
		if _, err := c.Run(`INSERT INTO merch_stock_moves (variant_id, delta, reason, user_id, at) VALUES (?, ?, 'Starting stock', ?, ?)`, vr.LastID, stock, c.U.ID, store.Now()); err != nil {
			return 0, err
		}
	}
	return vr.LastID, nil
}

func opsbookVarSchema() *valid.ObjectS {
	return valid.Ordered("label", valid.String().Trim().Max(20).Default(""), "stock", valid.Int().Min(0).Max(100_000).Default(0),
		"par", valid.Int().Min(0).Max(10_000).Default(0))
}

/* ---------- draft line cleaning ---------- */

func (c *C) opsbookLineView() (M, error) {
	every := c.checkaddsSetting("line_clean_days")
	today := opsToday(c)
	tz := opsTZ(c)
	onTap, err := c.All(`SELECT t.line, b.name FROM keg_taps t JOIN keg_beers b ON b.id = t.beer_id WHERE t.emptied_at IS NULL ORDER BY t.line, t.id`)
	if err != nil {
		return nil, err
	}
	since, _ := opsDayBounds(addDays(today, -364), tz)
	cleaned, err := c.All(`SELECT DISTINCT line FROM line_cleanings WHERE at >= ?`, since)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	names := []string{}
	for _, rs := range [][]store.Row{onTap, cleaned} {
		for _, r := range rs {
			l := str(r["line"])
			if !seen[l] {
				seen[l] = true
				names = append(names, l)
			}
		}
	}
	sort.SliceStable(names, func(i, j int) bool { return sectionCmp(names[i], names[j]) < 0 })
	lines := []M{}
	overdueN := 0
	for _, line := range names {
		last, err := c.One(`SELECT c.*, u.name FROM line_cleanings c LEFT JOIN users u ON u.id = c.user_id WHERE c.line = ? ORDER BY c.at DESC, c.id DESC LIMIT 1`, line)
		if err != nil {
			return nil, err
		}
		var lastDay string
		var since2, lastAt, lastBy, lastMethod, dueOn, beer any
		if last != nil {
			lastDay = backLocalDate(str(last["at"]), tz)
			since2 = backroomDayDiff(lastDay, today)
			lastAt = orNil(last["at"])
			lastBy = orNil(last["name"])
			lastMethod = orNil(last["method"])
		}
		for _, t := range onTap {
			if str(t["line"]) == line {
				beer = orNil(t["name"])
				break
			}
		}
		if every != 0 && lastDay != "" {
			dueOn = addDays(lastDay, int(every))
		}
		overdue := every != 0 && beer != nil && (since2 == nil || since2.(int64) >= every)
		if overdue {
			overdueN++
		}
		lines = append(lines, M{"line": line, "beer": beer, "lastAt": lastAt, "lastBy": lastBy, "lastMethod": lastMethod, "daysSince": since2, "dueOn": dueOn, "overdue": overdue})
	}
	history, err := c.All(`SELECT c.id, c.line, c.method, c.note, c.at, c.user_id, u.name FROM line_cleanings c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.at DESC, c.id DESC LIMIT 50`)
	if err != nil {
		return nil, err
	}
	return M{"everyDays": every, "lines": lines, "overdue": overdueN, "history": history}, nil
}

// opsbookLineCleanSweep is h.lineCleanSweep(): push managers once per overdue line (per last cleaning).
func (c *C) opsbookLineCleanSweep() (int, error) {
	v, err := c.opsbookLineView()
	if err != nil {
		return 0, err
	}
	if v["everyDays"].(int64) == 0 {
		return 0, nil
	}
	n := 0
	for _, l := range v["lines"].([]M) {
		if l["overdue"] != true {
			continue
		}
		key := str(l["line"]) + "|"
		if l["lastAt"] != nil {
			key += str(l["lastAt"])
		} else {
			key += "never"
		}
		r, err := c.Run(`INSERT OR IGNORE INTO line_clean_alerts (key, at) VALUES (?, ?)`, key, store.Now())
		if err != nil {
			return 0, err
		}
		if r.Changes == 0 {
			continue
		}
		n++
		body := fmt.Sprintf("%s line has no cleaning on record.", str(l["beer"]))
		if l["lastAt"] != nil {
			body = fmt.Sprintf("%s line was last cleaned %d days ago.", str(l["beer"]), i64(l["daysSince"]))
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.safetyBiz() + ": clean draft line " + str(l["line"]), "body": body,
			"tag": "line-" + str(l["line"]), "url": "/line-cleaning"}, 0)
	}
	return n, nil
}

/* ---------- registration ---------- */

func (a *App) registerOpsBook(rt *router) {
	/* ================= blind drawer counts: the count history ================= */
	rt.staff("GET /drawer-counts", "manager", func(c *C) error {
		days := teamcycleDaysQ(c, 7, 365, 30)
		since, _ := opsDayBounds(addDays(opsToday(c), -int(days-1)), opsTZ(c))
		rows, err := c.All(`SELECT s.id, s.closed_by, u.name, s.closed_at, s.counted_cents, s.expected_cents FROM cash_sessions s LEFT JOIN users u ON u.id = s.closed_by
      WHERE s.closed_at IS NOT NULL AND s.closed_at >= ? AND s.counted_cents IS NOT NULL ORDER BY s.closed_at DESC, s.id DESC`, since)
		if err != nil {
			return err
		}
		type grp struct {
			userID                                any
			name                                  any
			closes, balanced, over, short, abs, w int64
		}
		closes := []M{}
		groups := []*grp{}
		by := map[string]*grp{}
		var balanced, net int64
		for _, s := range rows {
			name := any("?")
			if truthy(s["name"]) {
				name = s["name"]
			}
			v := i64(s["counted_cents"]) - i64(s["expected_cents"])
			closes = append(closes, M{"id": s["id"], "userId": s["closed_by"], "name": name, "closedAt": s["closed_at"], "countedCents": s["counted_cents"],
				"expectedCents": s["expected_cents"], "varianceCents": v})
			k := "null"
			if s["closed_by"] != nil {
				k = itoa(i64(s["closed_by"]))
			}
			g := by[k]
			if g == nil {
				g = &grp{userID: s["closed_by"], name: name}
				by[k] = g
				groups = append(groups, g)
			}
			av := v
			if av < 0 {
				av = -av
			}
			g.closes++
			if av < 100 {
				g.balanced++
				balanced++
			}
			if v > 0 {
				g.over += v
			} else {
				g.short += -v
			}
			g.abs += av
			wa := g.w
			if wa < 0 {
				wa = -wa
			}
			if av > wa {
				g.w = v
			}
			net += v
		}
		people := []M{}
		for _, g := range groups {
			people = append(people, M{"userId": g.userID, "name": g.name, "closes": g.closes, "balanced": g.balanced, "overCents": g.over, "shortCents": g.short,
				"worstCents": g.w, "avgAbsCents": roundJS(float64(g.abs) / float64(g.closes))})
		}
		sort.SliceStable(people, func(i, j int) bool {
			a, b := people[i]["avgAbsCents"].(int64), people[j]["avgAbsCents"].(int64)
			if a != b {
				return a > b
			}
			return sectionCmp(str(people[i]["name"]), str(people[j]["name"])) < 0
		})
		total := len(closes)
		if len(closes) > 100 {
			closes = closes[:100]
		}
		return c.JSON(M{"days": days, "blind": c.S()["blind_count"] == "1", "closes": closes, "people": people,
			"totals": M{"closes": total, "balanced": balanced, "netCents": net}})
	})

	/* ================= card tip adjustments ================= */
	rt.staff("GET /orders/{id}/tip-adjust", "staff", func(c *C) error {
		o, err := c.opsbookOrder()
		if err != nil {
			return err
		}
		blocked, err := c.opsbookTipState(o, true)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT a.*, u.name user_name FROM tip_adjustments a LEFT JOIN users u ON u.id = a.user_id WHERE a.order_id = ? ORDER BY a.id`, o["id"])
		if err != nil {
			return err
		}
		history := []M{}
		for _, r := range rows {
			history = append(history, opsbookAdjView(r))
		}
		var bl any
		if blocked != "" {
			bl = blocked
		}
		return c.JSON(M{"orderId": o["id"], "number": o["number"], "tipCents": i64(o["tip_cents"]), "subtotalCents": o["subtotal_cents"], "totalCents": o["total_cents"],
			"canAdjust": blocked == "", "blocked": bl, "history": history})
	})
	rt.staff("POST /orders/{id}/tip-adjust", "staff", func(c *C) error {
		o, err := c.opsbookOrder()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("tipCents", valid.Int().Min(0).Max(1_000_000), "reason", valid.Enum(opsbookTipReasons...),
			"note", valid.String().Trim().Max(120).Default("")))
		if err != nil {
			return err
		}
		if err := c.assertOpenOrder(o); err != nil { // round 62: closed months
			return err
		}
		blocked, err := c.opsbookTipState(o, true)
		if err != nil {
			return err
		}
		if blocked != "" {
			if strings.HasPrefix(blocked, "Only the server") {
				return forbidden(blocked)
			}
			return conflict(blocked)
		}
		old := i64(o["tip_cents"])
		tip := i64(b["tipCents"])
		reason, note := str(b["reason"]), str(b["note"])
		if tip == old {
			return bad("That is already the tip")
		}
		if tip*2 > i64(o["subtotal_cents"]) && tip > old && !checkaddsIsMgr(c.U.Role) {
			return failX(403, "A tip over half the check needs a manager", M{"needsManager": true})
		}
		if reason == "other" && note == "" {
			return bad("Say why the tip changed")
		}
		delta := tip - old
		if _, err := c.Run(`UPDATE orders SET tip_cents = ?, total_cents = total_cents + ? WHERE id = ?`, tip, delta, o["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO tip_adjustments (order_id, old_cents, new_cents, reason, note, user_id, at) VALUES (?,?,?,?,?,?,?)`,
			o["id"], old, tip, reason, note, c.U.ID, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("order.tip_adjust", fmt.Sprintf("#%d: %s → %s (%s)", i64(o["number"]), backroomMoney(old), backroomMoney(tip), reason)); err != nil {
			return err
		}
		c.Notify("orders")
		return c.JSON(M{"tipCents": tip, "totalCents": i64(o["total_cents"]) + delta})
	})
	rt.staff("GET /tip-adjustments", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(14)
		rows, err := c.All(`SELECT a.*, u.name user_name, o.number, o.created_by, s.name server_name FROM tip_adjustments a JOIN orders o ON o.id = a.order_id LEFT JOIN users u ON u.id = a.user_id
      LEFT JOIN users s ON s.id = o.created_by WHERE a.at >= ? AND a.at < ? ORDER BY a.at DESC, a.id DESC`, start, end)
		if err != nil {
			return err
		}
		per := map[int64]int{}
		for _, a := range rows {
			per[i64(a["order_id"])]++
		}
		type grp struct {
			name            string
			count, up, down int64
		}
		list := []M{}
		groups := []*grp{}
		by := map[string]*grp{}
		var net int64
		flagged := 0
		for _, a := range rows {
			v := opsbookAdjView(a)
			d := i64(a["new_cents"]) - i64(a["old_cents"])
			v["number"] = a["number"]
			v["server"] = orNil(a["server_name"])
			v["deltaCents"] = d
			flags := []string{}
			sameUser := (a["user_id"] == nil && a["created_by"] == nil) || (a["user_id"] != nil && a["created_by"] != nil && i64(a["user_id"]) == i64(a["created_by"]))
			if !sameUser {
				flags = append(flags, "not_server")
			}
			if per[i64(a["order_id"])] > 1 {
				flags = append(flags, "repeat")
			}
			if d >= 2000 {
				flags = append(flags, "large")
			}
			v["flags"] = flags
			list = append(list, v)
			net += d
			if len(flags) > 0 {
				flagged++
			}
			k := "?"
			if v["by"] != nil {
				k = str(v["by"])
			}
			g := by[k]
			if g == nil {
				g = &grp{name: k}
				by[k] = g
				groups = append(groups, g)
			}
			g.count++
			if d > 0 {
				g.up += d
			} else {
				g.down += -d
			}
		}
		sort.SliceStable(groups, func(i, j int) bool {
			if groups[i].count != groups[j].count {
				return groups[i].count > groups[j].count
			}
			return sectionCmp(groups[i].name, groups[j].name) < 0
		})
		people := []M{}
		for _, g := range groups {
			people = append(people, M{"name": g.name, "count": g.count, "upCents": g.up, "downCents": g.down})
		}
		return c.JSON(M{"from": from, "to": to, "hours": c.checkaddsSetting("tip_adjust_hours"), "adjustments": list, "people": people,
			"totals": M{"count": len(list), "netCents": net, "flagged": flagged}})
	})

	/* ================= merchandise ================= */
	rt.staff("GET /merch", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(30)
		srows, err := c.All(`SELECT oi.item_id, SUM(oi.qty)::bigint qty, SUM(oi.qty * oi.price_cents)::bigint cents FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ? AND oi.item_id IN (SELECT item_id FROM merch_variants) GROUP BY oi.item_id`, start, end)
		if err != nil {
			return err
		}
		sold := map[int64]store.Row{}
		for _, x := range srows {
			sold[i64(x["item_id"])] = x
		}
		prows, err := c.All(`SELECT * FROM merch_products ORDER BY active DESC, name, id`)
		if err != nil {
			return err
		}
		products := []M{}
		low := []M{}
		var tQty, tCents, tMargin, tValue int64
		for _, p := range prows {
			vrows, err := c.All(`SELECT v.*, m.stock FROM merch_variants v JOIN menu_items m ON m.id = v.item_id WHERE v.product_id = ? ORDER BY v.sort, v.id`, p["id"])
			if err != nil {
				return err
			}
			variants := []M{}
			var qty, cents, stock int64
			cost := i64(p["cost_cents"])
			for _, v := range vrows {
				var sq, sc int64
				if s := sold[i64(v["item_id"])]; s != nil {
					sq, sc = i64(s["qty"]), i64(s["cents"])
				}
				st, par := i64(v["stock"]), i64(v["par"])
				isLow := par > 0 && st < par
				variants = append(variants, M{"id": v["id"], "itemId": v["item_id"], "label": v["label"], "stock": st, "par": par, "low": isLow, "soldQty": sq, "soldCents": sc})
				qty += sq
				cents += sc
				stock += st
				if isLow {
					low = append(low, M{"product": p["name"], "label": v["label"], "stock": st, "par": par})
				}
			}
			margin := cents - qty*cost
			products = append(products, M{"id": p["id"], "name": p["name"], "priceCents": p["price_cents"], "costCents": p["cost_cents"], "active": truthy(p["active"]),
				"variants": variants, "soldQty": qty, "soldCents": cents, "marginCents": margin, "stock": stock, "stockValueCents": stock * cost})
			tQty += qty
			tCents += cents
			tMargin += margin
			tValue += stock * cost
		}
		return c.JSON(M{"from": from, "to": to, "products": products, "low": low,
			"totals": M{"soldQty": tQty, "soldCents": tCents, "marginCents": tMargin, "stockValueCents": tValue}})
	})
	rt.staff("POST /merch", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(50), "priceCents", valid.Int().Min(0).Max(1_000_000),
			"costCents", valid.Int().Min(0).Max(1_000_000).Default(0), "variants", valid.Array(opsbookVarSchema()).MinMsg(1, "Add at least one size").Max(12)))
		if err != nil {
			return err
		}
		vs, _ := b["variants"].([]any)
		seen := map[string]bool{}
		hasBlank := false
		for _, x := range vs {
			l := strings.ToLower(str(x.(valid.M)["label"]))
			if seen[l] {
				return bad("Each size once")
			}
			seen[l] = true
			if l == "" {
				hasBlank = true
			}
		}
		if len(vs) > 1 && hasBlank {
			return bad("Name each size")
		}
		r, err := c.Run(`INSERT INTO merch_products (name, price_cents, cost_cents, at) VALUES (?,?,?,?)`, b["name"], b["priceCents"], b["costCents"], store.Now())
		if err != nil {
			return err
		}
		p, err := c.opsbookProduct(r.LastID)
		if err != nil {
			return err
		}
		for i, x := range vs {
			if _, err := c.opsbookAddVariant(p, x.(valid.M), int64(i)); err != nil {
				return err
			}
		}
		if err := c.Audit("merch.add", fmt.Sprintf("%s (%d)", str(b["name"]), len(vs))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /merch/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.opsbookProduct(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name it").Max(50).Optional(), "priceCents", valid.Int().Min(0).Max(1_000_000).Optional(),
			"costCents", valid.Int().Min(0).Max(1_000_000).Optional(), "active", valid.Bool().Optional()))
		if err != nil {
			return err
		}
		pick := func(k, col string) any {
			if v, ok := b[k]; ok && v != nil {
				return v
			}
			return p[col]
		}
		name, price, cost, active := pick("name", "name"), pick("priceCents", "price_cents"), pick("costCents", "cost_cents"), p["active"]
		if v, ok := b["active"].(bool); ok {
			active = int64(0)
			if v {
				active = int64(1)
			}
		}
		if _, err := c.Run(`UPDATE merch_products SET name = ?, price_cents = ?, cost_cents = ?, active = ? WHERE id = ?`, name, price, cost, active, p["id"]); err != nil {
			return err
		}
		vrows, err := c.All(`SELECT * FROM merch_variants WHERE product_id = ?`, p["id"])
		if err != nil {
			return err
		}
		for _, v := range vrows {
			if _, err := c.Run(`UPDATE menu_items SET name = ?, price_cents = ?, active = ? WHERE id = ?`, opsbookItemName(str(name), str(v["label"])), price, active, v["item_id"]); err != nil {
				return err
			}
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("POST /merch/{id}/variants", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.opsbookProduct(id)
		if err != nil {
			return err
		}
		b, err := c.Body(opsbookVarSchema())
		if err != nil {
			return err
		}
		if str(b["label"]) == "" {
			return bad("Name the size")
		}
		one, err := c.One(`SELECT 1 x FROM merch_variants WHERE product_id = ? AND label = ''`, p["id"])
		if err != nil {
			return err
		}
		if one != nil {
			return bad("This product has one size. Make a new product for sizes.")
		}
		n, err := c.N(`SELECT COUNT(*) c FROM merch_variants WHERE product_id = ?`, p["id"])
		if err != nil {
			return err
		}
		if n >= 12 {
			return bad("At most 12 sizes")
		}
		vid, err := c.opsbookAddVariant(p, b, n)
		if err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"id": vid})
	})
	rt.staff("PUT /merch/variants/{id}", "manager", func(c *C) error {
		v, err := c.opsbookVariant()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("par", valid.Int().Min(0).Max(10_000)))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE merch_variants SET par = ? WHERE id = ?`, b["par"], v["id"]); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("POST /merch/variants/{id}/stock", "manager", func(c *C) error {
		v, err := c.opsbookVariant()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("mode", valid.Enum("add", "set"), "qty", valid.Int().Min(0).Max(100_000), "note", valid.String().Trim().Max(60).Default("")))
		if err != nil {
			return err
		}
		curV, err := c.One(`SELECT stock FROM menu_items WHERE id = ?`, v["item_id"])
		if err != nil {
			return err
		}
		var cur int64
		if curV != nil {
			cur = i64(curV["stock"])
		}
		mode, qty := str(b["mode"]), i64(b["qty"])
		next := qty
		if mode == "add" {
			next = cur + qty
		}
		if mode == "add" && qty == 0 {
			return bad("Enter how many came in")
		}
		if next == cur {
			return bad("Nothing changed")
		}
		reason := str(b["note"])
		if reason == "" {
			reason = "Count"
			if mode == "add" {
				reason = "Received"
			}
		}
		if _, err := c.Run(`UPDATE menu_items SET stock = ? WHERE id = ?`, next, v["item_id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO merch_stock_moves (variant_id, delta, reason, user_id, at) VALUES (?,?,?,?,?)`, v["id"], next-cur, reason, c.U.ID, store.Now()); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"stock": next})
	})
	rt.staff("DELETE /merch/variants/{id}", "manager", func(c *C) error {
		v, err := c.opsbookVariant()
		if err != nil {
			return err
		}
		used, err := c.One(`SELECT 1 x FROM order_items WHERE item_id = ? LIMIT 1`, v["item_id"])
		if err != nil {
			return err
		}
		if used != nil {
			return conflict("It has sales. Turn the product off instead.")
		}
		for _, q := range []string{`DELETE FROM merch_stock_moves WHERE variant_id = ?`, `DELETE FROM merch_variants WHERE id = ?`} {
			if _, err := c.Run(q, v["id"]); err != nil {
				return err
			}
		}
		if _, err := c.Run(`DELETE FROM menu_items WHERE id = ?`, v["item_id"]); err != nil {
			return err
		}
		left, err := c.One(`SELECT 1 x FROM merch_variants WHERE product_id = ?`, v["product_id"])
		if err != nil {
			return err
		}
		if left == nil {
			if _, err := c.Run(`DELETE FROM merch_products WHERE id = ?`, v["product_id"]); err != nil {
				return err
			}
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("GET /merch/variants/{id}/moves", "manager", func(c *C) error {
		v, err := c.opsbookVariant()
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT m.delta, m.reason, m.at, u.name FROM merch_stock_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.variant_id = ? ORDER BY m.id DESC LIMIT 50`, v["id"])
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ================= recipe change history ================= */
	rt.staff("GET /recipe-history", "manager", func(c *C) error {
		days := teamcycleDaysQ(c, 7, 730, 90)
		var itemID any
		noMatch := false
		if qs := c.R.URL.Query()["itemId"]; len(qs) == 1 {
			if n, ok := huddleJSNumber(qs[0]); ok && n != 0 && !math.IsNaN(n) {
				if n == math.Trunc(n) && !math.IsInf(n, 0) {
					itemID = int64(n)
				} else {
					noMatch = true
				}
			}
		}
		since, _ := opsDayBounds(addDays(opsToday(c), -int(days-1)), opsTZ(c))
		irows, err := c.All(`SELECT id, name, unit, cost_cents FROM ingredients`)
		if err != nil {
			return err
		}
		ings := map[int64]store.Row{}
		for _, g := range irows {
			ings[i64(g["id"])] = g
		}
		cost := func(ls []opsbookLine) int64 {
			sum := 0.0
			for _, l := range ls {
				if g := ings[l.IngredientID]; g != nil {
					sum += l.Qty * f64(g["cost_cents"])
				}
			}
			return roundJS(sum)
		}
		var rows []store.Row
		if !noMatch {
			q := `SELECT c.*, m.name item_name, m.category, m.price_cents, u.name user_name FROM recipe_changes c LEFT JOIN menu_items m ON m.id = c.item_id LEFT JOIN users u ON u.id = c.user_id
      WHERE c.at >= ? `
			args := []any{since}
			if itemID != nil {
				q += `AND c.item_id = ? `
				args = append(args, itemID)
			}
			if rows, err = c.All(q+`ORDER BY c.at DESC, c.id DESC LIMIT 200`, args...); err != nil {
				return err
			}
		}
		changes := []M{}
		items := map[int64]bool{}
		for _, ch := range rows {
			var bl, al []opsbookLine
			_ = json.Unmarshal([]byte(str(ch["before_lines"])), &bl)
			_ = json.Unmarshal([]byte(str(ch["after_lines"])), &al)
			idSet := map[int64]bool{}
			ids := []int64{}
			for _, l := range append(append([]opsbookLine{}, bl...), al...) {
				if !idSet[l.IngredientID] {
					idSet[l.IngredientID] = true
					ids = append(ids, l.IngredientID)
				}
			}
			sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
			find := func(ls []opsbookLine, id int64) any {
				for _, l := range ls {
					if l.IngredientID == id {
						return l.Qty
					}
				}
				return nil
			}
			diff := []M{}
			for _, id := range ids {
				bq, aq := find(bl, id), find(al, id)
				if bq == aq {
					continue
				}
				name, unit := any("?"), any("")
				if g := ings[id]; g != nil {
					if truthy(g["name"]) {
						name = g["name"]
					}
					if truthy(g["unit"]) {
						unit = g["unit"]
					}
				}
				diff = append(diff, M{"ingredientId": id, "name": name, "unit": unit, "before": bq, "after": aq})
			}
			cb, ca := cost(bl), cost(al)
			var pb, pa any
			if price := f64(ch["price_cents"]); price != 0 {
				pb, pa = ledgerR1(float64(cb)*100/price), ledgerR1(float64(ca)*100/price)
			}
			name := any("?")
			if truthy(ch["item_name"]) {
				name = ch["item_name"]
			}
			cat := any("")
			if truthy(ch["category"]) {
				cat = ch["category"]
			}
			items[i64(ch["item_id"])] = true
			changes = append(changes, M{"id": ch["id"], "itemId": ch["item_id"], "name": name, "category": cat, "by": orNil(ch["user_name"]), "at": ch["at"], "diff": diff,
				"costBeforeCents": cb, "costAfterCents": ca, "deltaCents": ca - cb, "pctBefore": pb, "pctAfter": pa})
		}
		return c.JSON(M{"days": days, "changes": changes, "items": len(items)})
	})

	/* ================= draft line cleaning ================= */
	rt.staff("GET /line-cleaning", "staff", func(c *C) error {
		v, err := c.opsbookLineView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /line-cleaning", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("lines", valid.Array(valid.String().Trim().Min(1).Max(30)).MinMsg(1, "Pick the lines you cleaned").Max(20),
			"method", valid.Enum("full", "flush").Default("full"), "note", valid.String().Trim().Max(120).Default("")))
		if err != nil {
			return err
		}
		at := store.Now()
		seen := map[string]bool{}
		lines := []string{}
		for _, x := range b["lines"].([]any) {
			l := str(x)
			if !seen[l] {
				seen[l] = true
				lines = append(lines, l)
			}
		}
		for _, l := range lines {
			if _, err := c.Run(`INSERT INTO line_cleanings (line, method, note, user_id, at) VALUES (?,?,?,?,?)`, l, b["method"], b["note"], c.U.ID, at); err != nil {
				return err
			}
		}
		if err := c.Audit("bar.line_clean", fmt.Sprintf("%s (%s)", strings.Join(lines, ", "), str(b["method"]))); err != nil {
			return err
		}
		c.Notify("bar")
		v, err := c.opsbookLineView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("DELETE /line-cleaning/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		lc, err := c.One(`SELECT * FROM line_cleanings WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if lc == nil {
			return notFound("Not found")
		}
		if !checkaddsIsMgr(c.U.Role) && (i64(lc["user_id"]) != c.U.ID || lc["user_id"] == nil || opsbookHoursSince(str(lc["at"])) > 1) {
			return forbidden("Only a manager can remove this")
		}
		if _, err := c.Run(`DELETE FROM line_cleanings WHERE id = ?`, lc["id"]); err != nil {
			return err
		}
		c.Notify("bar")
		return c.OK()
	})
	a.G["lineCleanSweep"] = func(c *C, args ...any) (any, error) { return c.opsbookLineCleanSweep() }
	a.every("line clean sweep", time.Hour, func(c *C) error { _, err := c.opsbookLineCleanSweep(); return err })
}
