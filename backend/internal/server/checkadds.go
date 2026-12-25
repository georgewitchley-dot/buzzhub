package server

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of checkadds.js (round 38): corkage and cake-cutting fees, container deposits and bag fees, food and drink
// pairings, the lost sales log, and cash drop alerts when a drawer holds too much cash.
// Fees go into orders.fee_cents (untaxed, already part of every total and payment), so the kitchen never sees them;
// check_fees keeps the breakdown for reports.
// (The tables are created by migrations/0018_round38.sql.)

func init() { modules = append(modules, (*App).registerCheckAdds) }

var checkaddsLostReasons = []string{"sold_out", "not_on_menu", "too_long", "price", "other"}

// checkaddsSetting is Number(getSettings()[key]) || 0.
func (c *C) checkaddsSetting(key string) int64 {
	n, ok := huddleJSNumber(c.S()[key])
	if !ok {
		return 0
	}
	return int64(n)
}

func checkaddsIsMgr(role string) bool { return role == "manager" || role == "owner" }

// checkaddsMinutes is minutesBetween(a, b): whole minutes from one stored timestamp to another.
func checkaddsMinutes(a, b string) int64 {
	ta, _ := time.Parse("2006-01-02 15:04:05", a)
	tb, _ := time.Parse("2006-01-02 15:04:05", b)
	return roundJS(float64(tb.Sub(ta).Milliseconds()) / 60000)
}

/* ---------- container deposits and the bag fee at the moment an order is rung ---------- */

func (c *C) checkaddsOrderInserted(orderID int64, lines []M, createdBy any) error {
	frows, err := c.All(`SELECT * FROM item_fees`)
	if err != nil {
		return err
	}
	fees := map[int64]store.Row{}
	for _, f := range frows {
		fees[i64(f["item_id"])] = f
	}
	type feeRow struct {
		kind, label string
		qty, unit   int64
	}
	rows := []feeRow{}
	per := map[int64]int64{}
	ids := []int64{}
	for _, l := range lines {
		if !truthy(l["item_id"]) {
			continue
		}
		f := fees[i64(l["item_id"])]
		if f == nil {
			continue
		}
		id := i64(f["item_id"])
		if _, ok := per[id]; !ok {
			ids = append(ids, id)
		}
		per[id] += i64(l["qty"])
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		f := fees[id]
		rows = append(rows, feeRow{"container", str(f["label"]), per[id], i64(f["cents"])})
	}
	if bag := c.checkaddsSetting("bag_fee_cents"); bag > 0 {
		o, err := c.One(`SELECT fulfillment FROM orders WHERE id = ?`, orderID)
		if err != nil {
			return err
		}
		if o != nil && truthy(o["fulfillment"]) && str(o["fulfillment"]) != "dine_in" {
			rows = append(rows, feeRow{"bag", "Bag fee", 1, bag})
		}
	}
	if len(rows) == 0 {
		return nil
	}
	at := store.Now()
	var by any
	if truthy(createdBy) {
		by = createdBy
	}
	var sum int64
	for _, r := range rows {
		if _, err := c.Run(`INSERT INTO check_fees (order_id, kind, label, qty, unit_cents, cents, user_id, at) VALUES (?,?,?,?,?,?,?,?)`,
			orderID, r.kind, r.label, r.qty, r.unit, r.qty*r.unit, by, at); err != nil {
			return err
		}
		sum += r.qty * r.unit
	}
	_, err = c.Run(`UPDATE orders SET fee_cents = COALESCE(fee_cents,0) + ?, total_cents = total_cents + ? WHERE id = ?`, sum, sum, orderID)
	return err
}

/* ---------- corkage and cake-cutting ---------- */

func (c *C) checkaddsByoView(orderID any) (M, error) {
	rows, err := c.All(`SELECT * FROM check_fees WHERE order_id = ? AND kind IN ('corkage','cake') ORDER BY kind DESC, id`, orderID)
	if err != nil {
		return nil, err
	}
	var cork, cake any
	for _, r := range rows {
		if str(r["kind"]) == "corkage" && cork == nil {
			cork = r
		}
		if str(r["kind"]) == "cake" && cake == nil {
			cake = r
		}
	}
	return M{"corkage": cork, "cake": cake}, nil
}

/* ---------- food and drink pairings ---------- */

func (c *C) checkaddsPairsOf(itemID any) ([]M, error) {
	rows, err := c.All(`SELECT p.pair_id, p.note, m.name, m.price_cents, m.active FROM item_pairings p JOIN menu_items m ON m.id = p.pair_id WHERE p.item_id = ? ORDER BY p.sort, p.pair_id`, itemID)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, p := range rows {
		out = append(out, M{"itemId": i64(p["pair_id"]), "name": p["name"], "priceCents": p["price_cents"], "active": truthy(p["active"]), "note": p["note"]})
	}
	return out, nil
}

/* ---------- cash drop alerts ---------- */

// checkaddsCashDropSweep is h.cashDropSweep(): push managers when the open drawer goes over the limit, and again at each
// further multiple; clear once it is back under.
func (c *C) checkaddsCashDropSweep() error {
	limit := c.checkaddsSetting("cash_drop_limit_cents")
	cs, err := c.opsOpenSession()
	if err != nil {
		return err
	}
	if limit == 0 || cs == nil {
		return nil
	}
	sum, err := c.opsCashSummary(cs)
	if err != nil {
		return err
	}
	expected := i64(sum["expectedCents"])
	level := int64(0)
	if expected > limit {
		level = (expected - 1) / limit
	}
	// alerts above the current level are done (the cash was dropped); a new rise alerts again
	if _, err := c.Run(`UPDATE cash_drop_alerts SET cleared_at = ? WHERE session_id = ? AND cleared_at IS NULL AND level > ?`, store.Now(), cs["id"], level); err != nil {
		return err
	}
	if level < 1 {
		return nil
	}
	last, err := c.Val(`SELECT MAX(level) l FROM cash_drop_alerts WHERE session_id = ? AND cleared_at IS NULL`, cs["id"])
	if err != nil {
		return err
	}
	if level > i64(last) {
		if _, err := c.Run(`INSERT INTO cash_drop_alerts (session_id, level, expected_cents, at) VALUES (?,?,?,?)`, cs["id"], level, expected, store.Now()); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.safetyBiz() + ": drop cash",
			"body": fmt.Sprintf("The drawer has about %s, over the %s limit. Drop cash to the safe.", backroomMoney(expected), backroomMoney(limit)), "tag": "cash-drop", "url": "/cash-drops"}, 0)
		c.Notify("cash")
	}
	return nil
}

func (c *C) checkaddsDropView() (M, error) {
	limit := c.checkaddsSetting("cash_drop_limit_cents")
	cs, err := c.opsOpenSession()
	if err != nil {
		return nil, err
	}
	var expected any
	if cs != nil {
		sum, err := c.opsCashSummary(cs)
		if err != nil {
			return nil, err
		}
		expected = i64(sum["expectedCents"])
	}
	since, _ := opsDayBounds(addDays(opsToday(c), -29), opsTZ(c))
	arows, err := c.All(`SELECT a.*, s.opened_at FROM cash_drop_alerts a JOIN cash_sessions s ON s.id = a.session_id WHERE a.at >= ? ORDER BY a.at DESC, a.id DESC LIMIT 100`, since)
	if err != nil {
		return nil, err
	}
	alerts := []M{}
	var doneN, doneSum int64
	openN := 0
	for _, a := range arows {
		var minutes any
		if truthy(a["cleared_at"]) {
			m := checkaddsMinutes(str(a["at"]), str(a["cleared_at"]))
			minutes = m
			doneN++
			doneSum += m
		} else {
			openN++
		}
		alerts = append(alerts, M{"id": a["id"], "sessionId": a["session_id"], "level": a["level"], "expectedCents": a["expected_cents"], "at": a["at"],
			"clearedAt": a["cleared_at"], "minutes": minutes})
	}
	var avg any
	if doneN > 0 {
		avg = roundJS(float64(doneSum) / float64(doneN))
	}
	drops, err := c.All(`SELECT m.amount_cents, m.reason, m.at, u.name FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.kind = 'out' AND LOWER(m.reason) LIKE '%drop%' AND m.at COLLATE "C" >= ? ORDER BY m.at COLLATE "C" DESC, m.id DESC LIMIT 50`, since)
	if err != nil {
		return nil, err
	}
	var drawer M
	if cs != nil {
		over := int64(0)
		needs := false
		if expected != nil {
			e := expected.(int64)
			if limit != 0 && e-limit > 0 {
				over = e - limit
			}
			needs = limit != 0 && e > limit
		}
		drawer = M{"open": true, "expectedCents": expected, "overCents": over, "needsDrop": needs}
	} else {
		drawer = M{"open": false}
	}
	return M{"limitCents": limit, "drawer": drawer, "alerts": alerts, "avgMinutesToDrop": avg, "openAlerts": openN, "drops": drops,
		"safeLog": c.S()["safe_log_enabled"] == "1"}, nil
}

/* ---------- registration ---------- */

func (a *App) registerCheckAdds(rt *router) {
	a.orders.inserted = append(a.orders.inserted, func(c *C, orderID int64, lines []M, userID any) error {
		return c.checkaddsOrderInserted(orderID, lines, userID)
	})

	/* ================= corkage and cake-cutting ================= */
	rt.staff("GET /orders/{id}/byo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT id FROM orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Not found")
		}
		v, err := c.checkaddsByoView(o["id"])
		if err != nil {
			return err
		}
		v["corkageCents"] = c.checkaddsSetting("corkage_cents")
		v["freeBottles"] = c.checkaddsSetting("corkage_free_bottles")
		v["cakeCents"] = c.checkaddsSetting("cake_fee_cents")
		return c.JSON(v)
	})
	rt.staff("POST /orders/{id}/byo", "staff", func(c *C) error {
		cork, cake, free := c.checkaddsSetting("corkage_cents"), c.checkaddsSetting("cake_fee_cents"), c.checkaddsSetting("corkage_free_bottles")
		if cork == 0 && cake == 0 {
			return conflict("Corkage and cake fees are off. Turn them on in Settings.")
		}
		b, err := c.Body(valid.Ordered("bottles", valid.Int().Min(0).Max(50).Default(0), "cakeGuests", valid.Int().Min(0).Max(200).Default(0),
			"waive", valid.Bool().Default(false), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Not found")
		}
		if str(o["status"]) == "void" {
			return conflict("That order is void")
		}
		if truthy(o["paid_at"]) {
			return conflict("That order is paid")
		}
		if err := c.assertOpenOrder(o); err != nil { // round 62: closed months
			return err
		}
		bottles, guests, waive, note := i64(b["bottles"]), i64(b["cakeGuests"]), b["waive"] == true, str(b["note"])
		if bottles != 0 && cork == 0 {
			return bad("Corkage is off")
		}
		if guests != 0 && cake == 0 {
			return bad("The cake-cutting fee is off")
		}
		if waive && !checkaddsIsMgr(c.U.Role) {
			return failX(403, "A manager has to waive it", M{"needsManager": true})
		}
		if waive && note == "" {
			return bad("Say why it is waived")
		}
		type feeRow struct {
			kind, label     string
			qty, unit, full int64
		}
		rows := []feeRow{}
		if bottles != 0 {
			charged := bottles - free
			if charged < 0 {
				charged = 0
			}
			rows = append(rows, feeRow{"corkage", "Corkage", bottles, cork, charged * cork})
		}
		if guests != 0 {
			rows = append(rows, feeRow{"cake", "Cake cutting", guests, cake, guests * cake})
		}
		old, err := c.N(`SELECT COALESCE(SUM(cents),0)::bigint c FROM check_fees WHERE order_id = ? AND kind IN ('corkage','cake')`, o["id"])
		if err != nil {
			return err
		}
		var now int64
		for _, r := range rows {
			if !waive {
				now += r.full
			}
		}
		if _, err := c.Run(`DELETE FROM check_fees WHERE order_id = ? AND kind IN ('corkage','cake')`, o["id"]); err != nil {
			return err
		}
		for _, r := range rows {
			cents, waived := r.full, int64(0)
			if waive {
				cents, waived = 0, r.full
			}
			if _, err := c.Run(`INSERT INTO check_fees (order_id, kind, label, qty, unit_cents, cents, waived_cents, note, user_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
				o["id"], r.kind, r.label, r.qty, r.unit, cents, waived, note, c.U.ID, store.Now()); err != nil {
				return err
			}
		}
		if _, err := c.Run(`UPDATE orders SET fee_cents = COALESCE(fee_cents,0) - ? + ?, total_cents = total_cents - ? + ? WHERE id = ?`, old, now, old, now, o["id"]); err != nil {
			return err
		}
		tail := backroomMoney(now)
		if waive {
			tail = "waived: " + note
		}
		if err := c.Audit("order.byo", fmt.Sprintf("#%d %d bottles, %d cake guests %s", i64(o["number"]), bottles, guests, tail)); err != nil {
			return err
		}
		c.Notify("orders")
		total, err := c.Val(`SELECT total_cents FROM orders WHERE id = ?`, o["id"])
		if err != nil {
			return err
		}
		v, err := c.checkaddsByoView(o["id"])
		if err != nil {
			return err
		}
		v["feeCents"] = now
		v["totalCents"] = total
		return c.JSON(v)
	})

	/* ================= container deposits and bag fees ================= */
	rt.staff("GET /item-fees", "manager", func(c *C) error {
		rows, err := c.All(`SELECT f.item_id, f.cents, f.label, m.name, m.category FROM item_fees f JOIN menu_items m ON m.id = f.item_id ORDER BY m.category COLLATE "C", m.name COLLATE "C", f.item_id`)
		if err != nil {
			return err
		}
		items := []M{}
		for _, f := range rows {
			items = append(items, M{"itemId": i64(f["item_id"]), "name": f["name"], "category": f["category"], "cents": f["cents"], "label": f["label"]})
		}
		return c.JSON(M{"bagFeeCents": c.checkaddsSetting("bag_fee_cents"), "items": items})
	})
	rt.staff("PUT /item-fees/{itemId}", "manager", func(c *C) error {
		var m store.Row
		if id := menulifeNumParam(c, "itemId"); id != nil {
			var err error
			if m, err = c.One(`SELECT id, name FROM menu_items WHERE id = ?`, id); err != nil {
				return err
			}
		}
		if m == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("cents", valid.Int().Min(1).Max(10_000), "label", valid.String().Trim().MinMsg(1, "Name the fee").Max(40)))
		if err != nil {
			return err
		}
		cents, label := i64(b["cents"]), str(b["label"])
		if _, err := c.Run(`INSERT INTO item_fees (item_id, cents, label) VALUES (?,?,?) ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents, label = excluded.label`, m["id"], cents, label); err != nil {
			return err
		}
		if err := c.Audit("fee.item", fmt.Sprintf("%s: %s %s", str(m["name"]), label, backroomMoney(cents))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /item-fees/{itemId}", "manager", func(c *C) error {
		var changes int64
		if id := menulifeNumParam(c, "itemId"); id != nil {
			r, err := c.Run(`DELETE FROM item_fees WHERE item_id = ?`, id)
			if err != nil {
				return err
			}
			changes = r.Changes
		}
		if changes == 0 {
			return notFound("Not found")
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("GET /check-fees", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(31)
		rows, err := c.All(`SELECT f.kind, f.label, SUM(f.qty)::bigint qty, SUM(f.cents)::bigint cents, SUM(f.waived_cents)::bigint waived, COUNT(DISTINCT f.order_id) orders FROM check_fees f JOIN orders o ON o.id = f.order_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at COLLATE "C" >= ? AND o.paid_at COLLATE "C" < ? GROUP BY f.kind, f.label`, start, end)
		if err != nil {
			return err
		}
		kindsOrder := []string{"container", "bag", "corkage", "cake"}
		idx := func(k string) int {
			for i, x := range kindsOrder {
				if x == k {
					return i
				}
			}
			return -1
		}
		kinds := []M{}
		var total int64
		for _, k := range kindsOrder {
			var qty, cents, waived, orders int64
			for _, x := range rows {
				if str(x["kind"]) == k {
					qty += i64(x["qty"])
					cents += i64(x["cents"])
					waived += i64(x["waived"])
					orders += i64(x["orders"])
				}
			}
			total += cents
			kinds = append(kinds, M{"kind": k, "qty": qty, "cents": cents, "waivedCents": waived, "orders": orders})
		}
		sort.SliceStable(rows, func(i, j int) bool {
			a, b := rows[i], rows[j]
			if d := idx(str(a["kind"])) - idx(str(b["kind"])); d != 0 {
				return d < 0
			}
			return sectionCmp(str(a["label"]), str(b["label"])) < 0
		})
		lines := []M{}
		for _, x := range rows {
			lines = append(lines, M{"kind": x["kind"], "label": x["label"], "qty": i64(x["qty"]), "cents": i64(x["cents"]), "waivedCents": i64(x["waived"]), "orders": i64(x["orders"])})
		}
		waived, err := c.All(`SELECT f.order_id, o.number, f.kind, f.waived_cents, f.note, u.name, f.at FROM check_fees f JOIN orders o ON o.id = f.order_id LEFT JOIN users u ON u.id = f.user_id
      WHERE f.waived_cents > 0 AND f.at >= ? AND f.at < ? ORDER BY f.at DESC, f.id DESC LIMIT 50`, start, end)
		if err != nil {
			return err
		}
		return c.JSON(M{"from": from, "to": to, "kinds": kinds, "lines": lines, "totalCents": total, "waived": waived})
	})

	/* ================= food and drink pairings ================= */
	rt.staff("GET /pairings", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(28)
		dishes, err := c.All(`SELECT DISTINCT p.item_id, m.name COLLATE "C" AS name, m.category COLLATE "C" AS category FROM item_pairings p JOIN menu_items m ON m.id = p.item_id ORDER BY 3, 2, 1`)
		if err != nil {
			return err
		}
		lines, err := c.All(`SELECT oi.order_id, oi.item_id FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ? AND oi.price_cents > 0 AND oi.item_id IS NOT NULL`, start, end)
		if err != nil {
			return err
		}
		byOrder := map[int64]map[int64]bool{}
		for _, l := range lines {
			oid := i64(l["order_id"])
			if byOrder[oid] == nil {
				byOrder[oid] = map[int64]bool{}
			}
			byOrder[oid][i64(l["item_id"])] = true
		}
		out := []M{}
		for _, d := range dishes {
			did := i64(d["item_id"])
			pairs, err := c.checkaddsPairsOf(did)
			if err != nil {
				return err
			}
			each := map[int64]int64{}
			var checks, paired int64
			for _, s := range byOrder {
				if !s[did] {
					continue
				}
				checks++
				any := false
				for _, p := range pairs {
					if id := p["itemId"].(int64); s[id] {
						each[id]++
						any = true
					}
				}
				if any {
					paired++
				}
			}
			var pct any
			if checks != 0 {
				pct = ledgerR1(float64(paired*100) / float64(checks))
			}
			ps := []M{}
			for _, p := range pairs {
				p["checks"] = each[p["itemId"].(int64)]
				ps = append(ps, p)
			}
			out = append(out, M{"itemId": did, "name": d["name"], "category": d["category"], "checks": checks, "paired": paired, "pct": pct, "pairs": ps})
		}
		return c.JSON(M{"from": from, "to": to, "dishes": out})
	})
	rt.staff("PUT /pairings/{itemId}", "manager", func(c *C) error {
		var m store.Row
		if id := menulifeNumParam(c, "itemId"); id != nil {
			var err error
			if m, err = c.One(`SELECT id, name FROM menu_items WHERE id = ?`, id); err != nil {
				return err
			}
		}
		if m == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("pairs", valid.Array(valid.Ordered("itemId", valid.Int(), "note", valid.String().Trim().Max(80).Default(""))).MaxMsg(3, "Pick at most 3 pairings")))
		if err != nil {
			return err
		}
		raw, _ := b["pairs"].([]any)
		ids := []int64{}
		notes := []string{}
		seen := map[int64]bool{}
		dup := false
		for _, x := range raw {
			p, _ := x.(valid.M)
			id := i64(p["itemId"])
			if seen[id] {
				dup = true
			}
			seen[id] = true
			ids = append(ids, id)
			notes = append(notes, str(p["note"]))
		}
		if dup {
			return bad("Each pairing once")
		}
		if seen[i64(m["id"])] {
			return bad("A dish cannot pair with itself")
		}
		for _, id := range ids {
			x, err := c.One(`SELECT 1 x FROM menu_items WHERE id = ?`, id)
			if err != nil {
				return err
			}
			if x == nil {
				return bad("Pick items from the menu")
			}
		}
		if _, err := c.Run(`DELETE FROM item_pairings WHERE item_id = ?`, m["id"]); err != nil {
			return err
		}
		for i, id := range ids {
			if _, err := c.Run(`INSERT INTO item_pairings (item_id, pair_id, note, sort) VALUES (?,?,?,?)`, m["id"], id, notes[i], i); err != nil {
				return err
			}
		}
		if err := c.Audit("menu.pairings", fmt.Sprintf("%s: %d", str(m["name"]), len(ids))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	// what to suggest for the dishes on a check (any staff, for the register and server station)
	rt.staff("GET /pairings/for", "staff", func(c *C) error {
		ids := []int64{}
		for _, part := range strings.Split(strings.Join(c.R.URL.Query()["items"], ","), ",") {
			n, ok := huddleJSNumber(part)
			if ok && n > 0 && n == float64(int64(n)) {
				ids = append(ids, int64(n))
			}
		}
		if len(ids) > 50 {
			ids = ids[:50]
		}
		have := map[int64]bool{}
		for _, id := range ids {
			have[id] = true
		}
		out := []M{}
		seen := map[int64]bool{}
		done := map[int64]bool{}
		for _, id := range ids {
			if done[id] {
				continue
			}
			done[id] = true
			m, err := c.One(`SELECT id, name FROM menu_items WHERE id = ?`, id)
			if err != nil {
				return err
			}
			if m == nil {
				continue
			}
			pairs, err := c.checkaddsPairsOf(id)
			if err != nil {
				return err
			}
			keep := []M{}
			for _, p := range pairs {
				pid := p["itemId"].(int64)
				if p["active"] == true && !have[pid] && !seen[pid] {
					keep = append(keep, p)
				}
			}
			for _, p := range keep {
				seen[p["itemId"].(int64)] = true
				delete(p, "active")
			}
			if len(keep) > 0 {
				out = append(out, M{"itemId": id, "name": m["name"], "pairs": keep})
			}
		}
		return c.JSON(out)
	})

	/* ================= lost sales ================= */
	rt.staff("POST /lost-sales", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("itemId", valid.Int().Nullable().Optional(), "name", valid.String().Trim().Max(60).Default(""),
			"qty", valid.Int().Min(1).Max(50).Default(1), "reason", valid.Enum(checkaddsLostReasons...), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		name := str(b["name"])
		if truthy(b["itemId"]) {
			m, err := c.One(`SELECT name FROM menu_items WHERE id = ?`, b["itemId"])
			if err != nil {
				return err
			}
			if m == nil {
				return bad("Pick an item from the menu")
			}
			name = str(m["name"])
		} else if name == "" {
			return bad("Say what the guest wanted")
		}
		r, err := c.Run(`INSERT INTO lost_sales (item_id, name, qty, reason, note, user_id, at) VALUES (?,?,?,?,?,?,?)`, b["itemId"], name, b["qty"], b["reason"], b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		c.Notify("lostsales")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /lost-sales/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		l, err := c.One(`SELECT * FROM lost_sales WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if l == nil {
			return notFound("Not found")
		}
		if !checkaddsIsMgr(c.U.Role) && (l["user_id"] == nil || i64(l["user_id"]) != c.U.ID) {
			return forbidden("Not allowed")
		}
		if _, err := c.Run(`DELETE FROM lost_sales WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		c.Notify("lostsales")
		return c.OK()
	})
	rt.staff("GET /lost-sales", "manager", func(c *C) error {
		from, to, start, end := c.menuplusRange(28)
		rows, err := c.All(`SELECT l.*, u.name user_name, m.price_cents FROM lost_sales l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN menu_items m ON m.id = l.item_id WHERE l.at >= ? AND l.at < ? ORDER BY l.at DESC, l.id DESC`, start, end)
		if err != nil {
			return err
		}
		type group struct {
			itemID       any
			name         string
			onMenu       bool
			qty, times   int64
			lostC        int64
			reasonKeys   []string
			reasonCounts map[string]int64
		}
		groups := []*group{}
		idx := map[string]*group{}
		var totalQty int64
		for _, l := range rows {
			key := "n" + strings.ToLower(str(l["name"]))
			if truthy(l["item_id"]) {
				key = fmt.Sprintf("i%d", i64(l["item_id"]))
			}
			g := idx[key]
			if g == nil {
				g = &group{itemID: l["item_id"], name: str(l["name"]), onMenu: truthy(l["item_id"]), reasonCounts: map[string]int64{}}
				idx[key] = g
				groups = append(groups, g)
			}
			q := i64(l["qty"])
			g.qty += q
			g.times++
			if truthy(l["item_id"]) {
				g.lostC += q * i64(l["price_cents"])
			}
			rk := str(l["reason"])
			if _, ok := g.reasonCounts[rk]; !ok {
				g.reasonKeys = append(g.reasonKeys, rk)
			}
			g.reasonCounts[rk] += q
			totalQty += q
		}
		reasons := []M{}
		for _, k := range checkaddsLostReasons {
			var n int64
			for _, l := range rows {
				if str(l["reason"]) == k {
					n += i64(l["qty"])
				}
			}
			reasons = append(reasons, M{"reason": k, "qty": n})
		}
		var lost int64
		for _, g := range groups {
			lost += g.lostC
		}
		sort.SliceStable(groups, func(i, j int) bool {
			a, b := groups[i], groups[j]
			if a.qty != b.qty {
				return a.qty > b.qty
			}
			if a.lostC != b.lostC {
				return a.lostC > b.lostC
			}
			return sectionCmp(a.name, b.name) < 0
		})
		items := []M{}
		for _, g := range groups {
			rs := M{}
			for _, k := range g.reasonKeys {
				rs[k] = g.reasonCounts[k]
			}
			items = append(items, M{"itemId": g.itemID, "name": g.name, "onMenu": g.onMenu, "qty": g.qty, "times": g.times, "lostCents": g.lostC, "reasons": rs})
		}
		recent := []M{}
		for i, l := range rows {
			if i >= 50 {
				break
			}
			recent = append(recent, M{"id": l["id"], "itemId": l["item_id"], "name": l["name"], "qty": l["qty"], "reason": l["reason"], "note": l["note"], "by": l["user_name"], "at": l["at"]})
		}
		return c.JSON(M{"from": from, "to": to, "total": M{"times": len(rows), "qty": totalQty, "lostCents": lost}, "reasons": reasons, "items": items, "recent": recent})
	})
	rt.staff("GET /me/lost-sales", "staff", func(c *C) error {
		start, _ := opsDayBounds(opsToday(c), opsTZ(c))
		rows, err := c.All(`SELECT id, item_id, name, qty, reason, note, at FROM lost_sales WHERE user_id = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT 20`, c.U.ID, start)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ================= cash drop alerts ================= */
	a.every("cash drop sweep", 2*time.Minute, func(c *C) error { return c.checkaddsCashDropSweep() })
	rt.staff("GET /cash-drops", "manager", func(c *C) error {
		v, err := c.checkaddsDropView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /cash-drops/check", "manager", func(c *C) error {
		if err := c.checkaddsCashDropSweep(); err != nil {
			return err
		}
		v, err := c.checkaddsDropView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	// a drop straight from the drawer when the safe log is off (with the safe log on, drop from the Safe page so it is witnessed)
	rt.staff("POST /cash-drops", "manager", func(c *C) error {
		if c.S()["safe_log_enabled"] == "1" {
			return conflict("The safe log is on. Drop the cash from the Safe page so it is counted into the safe.")
		}
		cs, err := c.opsOpenSession()
		if err != nil {
			return err
		}
		if cs == nil {
			return conflict("Open the drawer first")
		}
		b, err := c.Body(valid.Ordered("amountCents", valid.Int().Min(1).Max(10_000_000), "note", valid.String().Trim().Max(60).Default("")))
		if err != nil {
			return err
		}
		sum, err := c.opsCashSummary(cs)
		if err != nil {
			return err
		}
		amount, note := i64(b["amountCents"]), str(b["note"])
		if expected := i64(sum["expectedCents"]); amount > expected {
			return bad("The drawer should only have " + backroomMoney(expected))
		}
		reason := "Cash drop"
		if note != "" {
			reason = "Cash drop: " + note
		}
		if _, err := c.Run(`INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES (?, 'out', ?, ?, ?, ?)`, cs["id"], amount, reason, c.U.ID, store.Now()); err != nil {
			return err
		}
		if err := c.Audit("cash.drop", backroomMoney(amount)); err != nil {
			return err
		}
		if err := c.checkaddsCashDropSweep(); err != nil {
			return err
		}
		c.Notify("cash")
		v, err := c.checkaddsDropView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
