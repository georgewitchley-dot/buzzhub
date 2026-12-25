package server

// Port of pricecreep.js: supplier price creep (Purchasing > Price watch). Per supplier, which items cost more now than at
// the start of the period, from what was paid on received supplier orders (purchase_orders status 'received',
// po_lines.cost_cents per unit and received_qty), the supplier's average change weighted by spend, what it costs a
// month at the volume bought in the period, flagged above the price_creep_pct setting (default 5, 0 = off).
// GET /suppliers/price-creep?days=90 (managers; 7-365, default 90). alertedAt per supplier: when owners and managers
// were last told (price_creep_alerts); askedOn: the day a manager last emailed the supplier about its prices.
// Alert (autopilot job "price creep", checked every hour, acts on Mondays from 9:00 in the business time zone): every
// supplier flagged over the last 90 days that nobody was told about in the last 30 days gets one phone alert to owners
// and managers with the plain text (push tag price-creep-<supplier id>), audited (supplier.price_creep), remembered in
// price_creep_alerts. POST /suppliers/price-creep/check runs it now, any day. Flagged suppliers show in Needs you.

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

func init() { modules = append(modules, (*App).registerPriceCreep) }

const priceCreepEPS = 0.005

func priceCreepRound1(x float64) float64 { return float64(roundJS(x*10)) / 10 }

func (c *C) priceCreepPct() float64 {
	n := ownerNum(c.S()["price_creep_pct"])
	if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
		return 5
	}
	return n
}

type priceCreepItem struct {
	id         int64
	name, unit string
	costs      []float64
	qty        float64
}

type priceCreepSup struct {
	id    int64
	name  string
	order []int64
	items map[int64]*priceCreepItem
}

// priceCreepDesc orders higher first, null (nil) last.
func priceCreepDesc(a, b any) int {
	switch {
	case a == nil && b == nil:
		return 0
	case a == nil:
		return 1
	case b == nil:
		return -1
	}
	x, y := a.(float64), b.(float64)
	if x > y {
		return -1
	}
	if x < y {
		return 1
	}
	return 0
}

func priceCreepCmp(a, b string) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func (c *C) priceCreep(days int) (M, error) {
	since := time.Now().UTC().Add(-time.Duration(days) * 24 * time.Hour).Format("2006-01-02 15:04:05")
	rows, err := c.All(`SELECT p.supplier_id, s.name supplier, l.ingredient_id, g.name, g.unit, l.cost_cents, COALESCE(l.received_qty, l.qty) qty
    FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id JOIN suppliers s ON s.id = p.supplier_id JOIN ingredients g ON g.id = l.ingredient_id
    WHERE p.status = 'received' AND p.received_at COLLATE "C" >= ? AND COALESCE(l.received_qty, l.qty) > 0 AND l.cost_cents > 0
    ORDER BY p.supplier_id, l.ingredient_id, p.received_at COLLATE "C", p.id, l.id`, since)
	if err != nil {
		return nil, err
	}
	limit := c.priceCreepPct()
	cheapSince := time.Now().UTC().Add(-time.Duration(max(days, priceCreepCheaperDays)) * 24 * time.Hour).Format("2006-01-02 15:04:05")
	var sups []*priceCreepSup
	byID := map[int64]*priceCreepSup{}
	for _, r := range rows {
		sid := i64(r["supplier_id"])
		s := byID[sid]
		if s == nil {
			s = &priceCreepSup{id: sid, name: str(r["supplier"]), items: map[int64]*priceCreepItem{}}
			byID[sid] = s
			sups = append(sups, s)
		}
		gid := i64(r["ingredient_id"])
		it := s.items[gid]
		if it == nil {
			it = &priceCreepItem{id: gid, name: str(r["name"]), unit: str(r["unit"])}
			s.items[gid] = it
			s.order = append(s.order, gid)
		}
		it.costs = append(it.costs, f64(r["cost_cents"]))
		it.qty += f64(r["qty"])
	}
	type supOut struct {
		m       M
		flagged bool
		avg     any
		name    string
		id      int64
		menu    []priceCreepPlate
	}
	outs := []supOut{}
	for _, s := range sups {
		upCount, compared := 0, 0
		extra, base := 0.0, 0.0
		type lineOut struct {
			m    M
			pct  any
			name string
			id   int64
		}
		lines := []lineOut{}
		for _, gid := range s.order {
			it := s.items[gid]
			first, last := it.costs[0], it.costs[len(it.costs)-1]
			rises := 0
			for i := 1; i < len(it.costs); i++ {
				if it.costs[i] > it.costs[i-1]+priceCreepEPS {
					rises++
				}
			}
			monthly := it.qty * 30 / float64(days)
			both := len(it.costs) >= 2
			up := both && last > first+priceCreepEPS
			var pct any
			var lineExtra int64
			if both {
				compared++
				extra += monthly * (last - first)
				base += monthly * first
				if up {
					upCount++
				}
				pct = priceCreepRound1((last - first) / first * 100)
				lineExtra = roundJS(monthly * (last - first))
			}
			lines = append(lines, lineOut{M{"ingredientId": it.id, "name": it.name, "unit": it.unit, "firstCents": first, "lastCents": last, "deliveries": len(it.costs),
				"rises": rises, "pct": pct, "up": up, "monthlyQty": priceCreepRound1(monthly), "extraCentsPerMonth": lineExtra}, pct, it.name, it.id})
		}
		sort.SliceStable(lines, func(i, j int) bool {
			if d := priceCreepDesc(lines[i].pct, lines[j].pct); d != 0 {
				return d < 0
			}
			if d := priceCreepCmp(lines[i].name, lines[j].name); d != 0 {
				return d < 0
			}
			return lines[i].id < lines[j].id
		})
		ls := make([]M, len(lines))
		cheaperCount := 0
		deltas := map[int64]float64{}
		var deltaOrder []int64
		for i, l := range lines {
			ls[i] = l.m
			l.m["cheaper"] = nil
			if l.m["up"] == true {
				ch, err := c.priceCreepCheaper(l.id, s.id, f64(l.m["lastCents"]), cheapSince)
				if err != nil {
					return nil, err
				}
				if ch != nil {
					l.m["cheaper"] = ch
					cheaperCount++
				}
				deltas[l.id] = f64(l.m["lastCents"]) - f64(l.m["firstCents"])
				deltaOrder = append(deltaOrder, l.id)
			}
		}
		var avg any
		avgF := 0.0
		if compared > 0 && base > 0 {
			avgF = priceCreepRound1(extra / base * 100)
			avg = avgF
		}
		extraCents := roundJS(extra)
		flagged := limit > 0 && avg != nil && avgF > limit
		var text any
		if compared > 0 {
			about := func(p float64) string {
				if r := roundJS(p); r >= 1 {
					return fmt.Sprintf("about %d%%", r)
				}
				return "less than 1%"
			}
			dollars := roundJS(math.Abs(float64(extraCents)) / 100)
			usdT := "less than $1"
			if dollars >= 1 {
				usdT = fmt.Sprintf("about $%d", dollars)
			}
			less := ""
			if avgF < 0 {
				less = "you pay " + about(-avgF) + " less overall"
			}
			var t string
			if upCount == 0 {
				t = fmt.Sprintf("%s: no items cost more than %d days ago", s.name, days)
				if less != "" {
					t += ", and " + less
				}
				t += "."
			} else {
				plural := "s"
				if compared == 1 {
					plural = ""
				}
				t = fmt.Sprintf("%s: %d of %d item%s cost more than %d days ago", s.name, upCount, compared, plural, days)
				switch {
				case avgF > 0:
					t += fmt.Sprintf(", %s on average, %s more a month.", about(avgF), usdT)
				case less != "":
					t += ", but " + less + "."
				default:
					t += ", but about the same overall."
				}
			}
			text = t
		}
		alerted, err := c.Val(`SELECT alerted_at FROM price_creep_alerts WHERE supplier_id = ?`, s.id)
		if err != nil {
			return nil, err
		}
		// askedOn: the day a manager last emailed this supplier about its prices (pricequestion.go), or null
		asked, err := c.Val(`SELECT MAX(asked_on) d FROM supplier_price_questions WHERE supplier_id = ?`, s.id)
		if err != nil {
			return nil, err
		}
		var menu []priceCreepPlate
		if flagged {
			if menu, err = c.priceCreepMenu(deltas, deltaOrder); err != nil {
				return nil, err
			}
		}
		menuItems := []M{}
		for i, m := range menu {
			if i >= priceCreepMenuPerSupplier {
				break
			}
			menuItems = append(menuItems, m.view())
		}
		outs = append(outs, supOut{M{"supplierId": s.id, "name": s.name, "items": len(ls), "compared": compared, "upCount": upCount, "avgPct": avg,
			"extraCentsPerMonth": extraCents, "flagged": flagged, "text": text, "lines": ls, "alertedAt": alerted, "askedOn": asked,
			"cheaperCount": cheaperCount, "menuItems": menuItems, "menuCount": len(menu)}, flagged, avg, s.name, s.id, menu})
	}
	sort.SliceStable(outs, func(i, j int) bool {
		a, b := outs[i], outs[j]
		if a.flagged != b.flagged {
			return a.flagged
		}
		if d := priceCreepDesc(a.avg, b.avg); d != 0 {
			return d < 0
		}
		if d := priceCreepCmp(a.name, b.name); d != 0 {
			return d < 0
		}
		return a.id < b.id
	})
	list := make([]M, len(outs))
	flaggedText := []any{}
	for i, o := range outs {
		list[i] = o.m
		if o.flagged {
			flaggedText = append(flaggedText, o.m["text"])
		}
	}
	// menuHit: the menu items hit hardest across every flagged supplier (each item's extra cost per plate added up)
	hit := map[int64]*priceCreepPlate{}
	hitSup := map[int64][]any{}
	var hitOrder []int64
	for _, o := range outs {
		for _, m := range o.menu {
			x := hit[m.itemID]
			if x == nil {
				x = &priceCreepPlate{itemID: m.itemID, name: m.name, priceCents: m.priceCents, now: m.now}
				hit[m.itemID] = x
				hitOrder = append(hitOrder, m.itemID)
			}
			x.extra += m.extra
			hitSup[m.itemID] = append(hitSup[m.itemID], o.name)
		}
	}
	hits := make([]*priceCreepPlate, 0, len(hitOrder))
	for _, id := range hitOrder {
		hits = append(hits, hit[id])
	}
	sort.SliceStable(hits, func(i, j int) bool { return priceCreepPlateLess(*hits[i], *hits[j]) })
	menuHit := []M{}
	for i, x := range hits {
		if i >= priceCreepMenuHit {
			break
		}
		v := x.view()
		v["suppliers"] = hitSup[x.itemID]
		menuHit = append(menuHit, v)
	}
	return M{"days": days, "thresholdPct": limit, "flagged": flaggedText, "suppliers": list, "menuHit": menuHit}, nil
}

/* What the rises do to the menu, and who sells it for less (see menuImpact and cheaperElsewhere in pricecreep.js). */
const (
	priceCreepMenuPerSupplier = 20
	priceCreepMenuHit         = 10
	priceCreepCheaperDays     = 180
)

type priceCreepPlate struct {
	itemID     int64
	name       string
	priceCents int64
	now, extra float64
}

func priceCreepPlateLess(a, b priceCreepPlate) bool {
	if a.extra != b.extra {
		return a.extra > b.extra
	}
	if d := priceCreepCmp(a.name, b.name); d != 0 {
		return d < 0
	}
	return a.itemID < b.itemID
}

func (p priceCreepPlate) view() M {
	before := p.now - p.extra
	margin := func(c float64) any {
		if p.priceCents > 0 {
			return priceCreepRound1((float64(p.priceCents) - c) / float64(p.priceCents) * 100)
		}
		return nil
	}
	return M{"itemId": p.itemID, "name": p.name, "priceCents": p.priceCents, "beforeCents": roundJS(before), "nowCents": roundJS(p.now),
		"extraCentsPerPlate": roundJS(p.extra), "marginBeforePct": margin(before), "marginNowPct": margin(p.now)}
}

// priceCreepMenu: the active menu items whose recipe uses one of the risen items (ingredient id -> last - first per unit).
func (c *C) priceCreepMenu(deltas map[int64]float64, ids []int64) ([]priceCreepPlate, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	uses, err := c.All(`SELECT r.item_id, r.ingredient_id, r.qty FROM item_recipes r JOIN menu_items m ON m.id = r.item_id
    WHERE m.active = 1 AND r.qty > 0 AND r.ingredient_id IN (`+priceCreepMarks(len(ids))+`) ORDER BY r.item_id, r.ingredient_id`, args...)
	if err != nil {
		return nil, err
	}
	extra := map[int64]float64{}
	var items []any
	for _, u := range uses {
		id := i64(u["item_id"])
		if _, ok := extra[id]; !ok {
			items = append(items, id)
		}
		extra[id] += f64(u["qty"]) * deltas[i64(u["ingredient_id"])]
	}
	if len(items) == 0 {
		return nil, nil
	}
	rows, err := c.All(`SELECT r.item_id, r.qty, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id IN (`+priceCreepMarks(len(items))+`) ORDER BY r.item_id, r.ingredient_id`, items...)
	if err != nil {
		return nil, err
	}
	now := map[int64]float64{}
	for _, r := range rows {
		now[i64(r["item_id"])] += f64(r["qty"]) * f64(r["cost_cents"])
	}
	ms, err := c.All(`SELECT id, name, price_cents FROM menu_items WHERE id IN (`+priceCreepMarks(len(items))+`)`, items...)
	if err != nil {
		return nil, err
	}
	out := []priceCreepPlate{}
	for _, m := range ms {
		id := i64(m["id"])
		if extra[id] <= priceCreepEPS {
			continue
		}
		out = append(out, priceCreepPlate{itemID: id, name: str(m["name"]), priceCents: i64(m["price_cents"]), now: now[id], extra: extra[id]})
	}
	sort.SliceStable(out, func(i, j int) bool { return priceCreepPlateLess(out[i], out[j]) })
	return out, nil
}

// priceCreepCheaper: the lowest unit price another supplier was paid for this ingredient since `since`, below lastCents.
func (c *C) priceCreepCheaper(ingredientID, supplierID int64, lastCents float64, since string) (any, error) {
	r, err := c.One(`SELECT p.supplier_id, s.name, l.cost_cents, p.received_at FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status = 'received' AND p.received_at COLLATE "C" >= ? AND l.ingredient_id = ? AND p.supplier_id <> ? AND COALESCE(l.received_qty, l.qty) > 0 AND l.cost_cents > 0 AND l.cost_cents < ?
    ORDER BY l.cost_cents, p.received_at COLLATE "C" DESC, p.id DESC, l.id DESC LIMIT 1`, since, ingredientID, supplierID, lastCents-priceCreepEPS)
	if err != nil || r == nil {
		return nil, err
	}
	on := str(r["received_at"])
	if len(on) > 10 {
		on = on[:10]
	}
	return M{"supplierId": i64(r["supplier_id"]), "name": str(r["name"]), "unitCents": f64(r["cost_cents"]), "lastOn": on}, nil
}

const (
	priceCreepAlertDays  = 90
	priceCreepRepeatDays = 30
)

// priceCreepFlagged lists the suppliers flagged over the last 90 days (for the alert and Needs you).
func (c *C) priceCreepFlagged() ([]M, error) {
	v, err := c.priceCreep(priceCreepAlertDays)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, s := range v["suppliers"].([]M) {
		if s["flagged"] == true {
			out = append(out, M{"supplierId": s["supplierId"], "name": s["name"], "avgPct": s["avgPct"], "extraCentsPerMonth": s["extraCentsPerMonth"], "text": s["text"], "alertedAt": s["alertedAt"]})
		}
	}
	return out, nil
}

// priceCreepSweep sends one phone alert per newly flagged supplier (not told about in the last 30 days).
func (c *C) priceCreepSweep() ([]any, error) {
	now := time.Now().UTC()
	since := now.Add(-priceCreepRepeatDays * 24 * time.Hour).Format("2006-01-02 15:04:05")
	list, err := c.priceCreepFlagged()
	if err != nil {
		return nil, err
	}
	biz := c.S()["business_name"]
	sent := []any{}
	for _, s := range list {
		if at := str(s["alertedAt"]); at != "" && at > since {
			continue
		}
		if _, err := c.Run(`INSERT INTO price_creep_alerts (supplier_id, pct, extra_cents, text, alerted_at) VALUES (?,?,?,?,?)
      ON CONFLICT(supplier_id) DO UPDATE SET pct = excluded.pct, extra_cents = excluded.extra_cents, text = excluded.text, alerted_at = excluded.alerted_at`,
			s["supplierId"], s["avgPct"], s["extraCentsPerMonth"], s["text"], now.Format("2006-01-02 15:04:05")); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "supplier.price_creep", str(s["text"]), ""); err != nil {
			return nil, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": biz + ": " + str(s["name"]) + " prices are creeping up", "body": str(s["text"]) + " See Purchasing, Price watch.",
			"tag": fmt.Sprintf("price-creep-%d", i64(s["supplierId"])), "url": "/purchasing?tab=watch"}, 0)
		sent = append(sent, s["text"])
	}
	return sent, nil
}

// priceCreepDue: Monday from 9:00 in the business time zone, when the weekly check runs.
func (c *C) priceCreepDue() bool {
	t := time.Now().In(loadTZ(opsTZ(c)))
	return t.Weekday() == time.Monday && t.Hour() >= 9
}

func (a *App) registerPriceCreep(rt *router) {
	rt.staff("POST /suppliers/price-creep/check", "manager", func(c *C) error {
		sent, err := c.priceCreepSweep()
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("purchasing")
		}
		list, err := c.priceCreepFlagged()
		if err != nil {
			return err
		}
		flagged := []any{}
		for _, s := range list {
			flagged = append(flagged, s["text"])
		}
		return c.JSON(M{"sent": len(sent), "alerts": sent, "flagged": flagged})
	})
	a.every("price creep", time.Hour, func(c *C) error {
		if !c.priceCreepDue() {
			return nil
		}
		sent, err := c.priceCreepSweep()
		if err == nil && len(sent) > 0 {
			c.Notify("purchasing")
		}
		return err
	})
	rt.staff("GET /suppliers/price-creep", "manager", func(c *C) error {
		d := math.Floor(plusNumber(c.Q("days")))
		if math.IsNaN(d) || math.IsInf(d, 0) || d <= 0 {
			d = 90
		}
		d = math.Min(365, math.Max(7, d))
		v, err := c.priceCreep(int(d))
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}

func priceCreepMarks(n int) string { return strings.TrimSuffix(strings.Repeat("?,", n), ",") }
