package server

// Port of menumix.js: menu mix shift. Each dish's share of sales (by quantity and by money) in a period against the
// period before (?period=month, the default: this month so far vs the same days last month; ?period=4w: the last 4
// weeks vs the 4 before), with the change in share points, the biggest gainers and losers, dishes new to the menu,
// dishes that did not sell this period, and the same per category. Managers and owners, on the Menu engineering page.
// See menumix.js for where each number comes from.

import (
	"fmt"
	"sort"
	"strconv"
	"time"
)

func init() { modules = append(modules, (*App).registerMenuMix) }

const menumixPaid = "o.paid_at IS NOT NULL AND o.status <> 'void'"
const menumixLimit = 5

func menumixPeriods(periodIn, today string) (string, M, M) {
	if periodIn == "4w" {
		return "4w", M{"from": addDays(today, -27), "to": today, "label": "Last 4 weeks"},
			M{"from": addDays(today, -55), "to": addDays(today, -28), "label": "The 4 weeks before"}
	}
	t, _ := time.Parse("2006-01-02", today)
	y, m, d := t.Year(), int(t.Month()), t.Day()
	py, pm := y, m-1
	if m == 1 {
		py, pm = y-1, 12
	}
	dim := time.Date(py, time.Month(pm)+1, 0, 12, 0, 0, 0, time.UTC).Day()
	if d > dim {
		d = dim
	}
	return "month", M{"from": today[:8] + "01", "to": today, "label": "This month so far"},
		M{"from": fmt.Sprintf("%04d-%02d-01", py, pm), "to": fmt.Sprintf("%04d-%02d-%02d", py, pm, d), "label": "The same days last month"}
}

func menumixShare(part, total int64) int64 {
	if total > 0 {
		return roundJS(float64(part*1000) / float64(total))
	}
	return 0
}
func menumixPct(t int64) string { return strconv.FormatFloat(float64(t)/10, 'f', -1, 64) + "%" }
func menumixPoints(d int64) string {
	a := d
	sign := "+"
	if d < 0 {
		a, sign = -d, "-"
	}
	s := "s"
	if a == 10 {
		s = ""
	}
	return sign + strconv.FormatFloat(float64(a)/10, 'f', -1, 64) + " point" + s
}
func menumixShift(name string, before, now int64, what string) string {
	if before == now {
		return name + " stayed at " + menumixPct(now) + " of " + what
	}
	return name + " went from " + menumixPct(before) + " to " + menumixPct(now) + " of " + what + ": " + menumixPoints(now-before)
}
func menumixKey(itemID any, name string) string {
	if itemID == nil {
		return "name:" + name
	}
	return "item:" + strconv.FormatInt(i64(itemID), 10)
}

type menumixDish struct {
	key, name, category            string
	itemID                         any
	onMenu, hasMenu                bool
	qty, cents, prevQty, prevCents int64
	nDishes                        int64
	qS, pqS, mS, pmS               int64
	isNew, notSold                 bool
}

func (x *menumixDish) shares(tot *menumixDish) {
	x.qS, x.pqS = menumixShare(x.qty, tot.qty), menumixShare(x.prevQty, tot.prevQty)
	x.mS, x.pmS = menumixShare(x.cents, tot.cents), menumixShare(x.prevCents, tot.prevCents)
}
func (x *menumixDish) shareFields(row M) {
	row["qtyShare"], row["prevQtyShare"], row["qtyPoints"] = float64(x.qS)/10, float64(x.pqS)/10, float64(x.qS-x.pqS)/10
	row["moneyShare"], row["prevMoneyShare"], row["moneyPoints"] = float64(x.mS)/10, float64(x.pmS)/10, float64(x.mS-x.pmS)/10
}
func menumixByName(a, b *menumixDish) bool {
	if a.name != b.name {
		return a.name < b.name
	}
	return a.key < b.key
}

func (c *C) menumix(periodIn string) (M, error) {
	period, current, previous := menumixPeriods(periodIn, opsToday(c))
	return c.menumixFor(period, current, previous)
}

// menumixFor is menuMix(periodIn, range) with the periods given (the weekly owner report uses a 7-day one).
func (c *C) menumixFor(period string, current, previous M) (M, error) {
	mrows, err := c.All(`SELECT id, name, category, active FROM menu_items ORDER BY id`)
	if err != nil {
		return nil, err
	}
	menu := map[int64]M{}
	for _, m := range mrows {
		menu[i64(m["id"])] = M(m)
	}
	dishes := map[string]*menumixDish{}
	order := []*menumixDish{}
	dish := func(itemID any, name string) *menumixDish {
		key := menumixKey(itemID, name)
		var m M
		if itemID != nil {
			m = menu[i64(itemID)]
		}
		x := dishes[key]
		if x == nil {
			x = &menumixDish{key: key, itemID: nil, name: name, category: "Other"}
			if itemID != nil {
				x.itemID = i64(itemID)
			}
			if m != nil {
				x.name, x.category, x.onMenu, x.hasMenu = str(m["name"]), str(m["category"]), i64(m["active"]) == 1, true
			}
			dishes[key] = x
			order = append(order, x)
		} else if m == nil && name < x.name {
			x.name = name
		}
		return x
	}
	sold := func(from, to any) ([]map[string]any, error) {
		rows, err := c.All(`SELECT oi.item_id, oi.name, SUM(oi.qty)::bigint qty, SUM(oi.qty * oi.price_cents)::bigint cents FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE `+menumixPaid+` AND localdate(o.paid_at) BETWEEN ? AND ? GROUP BY oi.item_id, oi.name`, from, to)
		out := make([]map[string]any, len(rows))
		for i, r := range rows {
			out[i] = r
		}
		return out, err
	}
	cur, err := sold(current["from"], current["to"])
	if err != nil {
		return nil, err
	}
	for _, r := range cur {
		x := dish(r["item_id"], str(r["name"]))
		x.qty += i64(r["qty"])
		x.cents += i64(r["cents"])
	}
	prev, err := sold(previous["from"], previous["to"])
	if err != nil {
		return nil, err
	}
	for _, r := range prev {
		x := dish(r["item_id"], str(r["name"]))
		x.prevQty += i64(r["qty"])
		x.prevCents += i64(r["cents"])
	}
	for _, m := range mrows {
		if i64(m["active"]) == 1 {
			dish(m["id"], str(m["name"]))
		}
	}
	erows, err := c.All(`SELECT DISTINCT oi.item_id, oi.name FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE `+menumixPaid+` AND localdate(o.paid_at) < ?`, current["from"])
	if err != nil {
		return nil, err
	}
	earlier := map[string]bool{}
	for _, r := range erows {
		earlier[menumixKey(r["item_id"], str(r["name"]))] = true
	}

	tot := &menumixDish{}
	for _, x := range order {
		tot.qty += x.qty
		tot.cents += x.cents
		tot.prevQty += x.prevQty
		tot.prevCents += x.prevCents
	}
	rows := []*menumixDish{}
	for _, x := range order {
		if x.qty == 0 && x.prevQty == 0 && !x.onMenu {
			continue
		}
		x.shares(tot)
		x.isNew = x.qty > 0 && !earlier[x.key]
		x.notSold = x.qty == 0
		rows = append(rows, x)
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.cents != b.cents {
			return a.cents > b.cents
		}
		if a.prevCents != b.prevCents {
			return a.prevCents > b.prevCents
		}
		return menumixByName(a, b)
	})
	dishJSON := func(x *menumixDish) M {
		var text string
		switch {
		case x.isNew:
			text = x.name + " is new: " + menumixPct(x.mS) + " of sales so far"
		case x.notSold && x.prevQty > 0:
			text = x.name + " did not sell this period (it was " + menumixPct(x.pmS) + " of sales before)"
		case x.notSold:
			text = x.name + " did not sell in either period"
		default:
			text = menumixShift(x.name, x.pmS, x.mS, "sales")
		}
		row := M{"key": x.key, "itemId": x.itemID, "name": x.name, "category": x.category, "onMenu": x.onMenu,
			"qty": x.qty, "cents": x.cents, "prevQty": x.prevQty, "prevCents": x.prevCents,
			"isNew": x.isNew, "notSold": x.notSold, "text": text, "qtyText": menumixShift(x.name, x.pqS, x.qS, "dishes sold")}
		x.shareFields(row)
		return row
	}
	list := func(xs []*menumixDish) []M {
		out := []M{}
		for _, x := range xs {
			out = append(out, dishJSON(x))
		}
		return out
	}
	moved := []*menumixDish{}
	for _, x := range rows {
		if x.qty > 0 || x.prevQty > 0 {
			moved = append(moved, x)
		}
	}
	gainers, losers := []*menumixDish{}, []*menumixDish{}
	for _, x := range moved {
		if x.mS > x.pmS {
			gainers = append(gainers, x)
		} else if x.mS < x.pmS {
			losers = append(losers, x)
		}
	}
	sort.SliceStable(gainers, func(i, j int) bool {
		a, b := gainers[i], gainers[j]
		if a.mS-a.pmS != b.mS-b.pmS {
			return a.mS-a.pmS > b.mS-b.pmS
		}
		if a.qS-a.pqS != b.qS-b.pqS {
			return a.qS-a.pqS > b.qS-b.pqS
		}
		return menumixByName(a, b)
	})
	sort.SliceStable(losers, func(i, j int) bool {
		a, b := losers[i], losers[j]
		if a.mS-a.pmS != b.mS-b.pmS {
			return a.mS-a.pmS < b.mS-b.pmS
		}
		if a.qS-a.pqS != b.qS-b.pqS {
			return a.qS-a.pqS < b.qS-b.pqS
		}
		return menumixByName(a, b)
	})
	if len(gainers) > menumixLimit {
		gainers = gainers[:menumixLimit]
	}
	if len(losers) > menumixLimit {
		losers = losers[:menumixLimit]
	}
	newDishes, notSold := []*menumixDish{}, []*menumixDish{}
	for _, x := range rows {
		if x.isNew {
			newDishes = append(newDishes, x)
		}
		if x.notSold {
			notSold = append(notSold, x)
		}
	}
	sort.SliceStable(notSold, func(i, j int) bool {
		a, b := notSold[i], notSold[j]
		if a.prevCents != b.prevCents {
			return a.prevCents > b.prevCents
		}
		return menumixByName(a, b)
	})

	cats := map[string]*menumixDish{}
	catOrder := []*menumixDish{}
	for _, x := range rows {
		k := cats[x.category]
		if k == nil {
			k = &menumixDish{name: x.category, key: x.category, category: x.category}
			cats[x.category] = k
			catOrder = append(catOrder, k)
		}
		k.nDishes++
		k.qty += x.qty
		k.cents += x.cents
		k.prevQty += x.prevQty
		k.prevCents += x.prevCents
	}
	sort.SliceStable(catOrder, func(i, j int) bool {
		a, b := catOrder[i], catOrder[j]
		if a.cents != b.cents {
			return a.cents > b.cents
		}
		if a.prevCents != b.prevCents {
			return a.prevCents > b.prevCents
		}
		return a.category < b.category
	})
	categories := []M{}
	for _, k := range catOrder {
		k.shares(tot)
		row := M{"category": k.category, "dishes": k.nDishes, "qty": k.qty, "cents": k.cents, "prevQty": k.prevQty, "prevCents": k.prevCents,
			"text": menumixShift(k.category, k.pmS, k.mS, "sales")}
		k.shareFields(row)
		categories = append(categories, row)
	}

	return M{"period": period, "current": current, "previous": previous,
		"totals": M{"qty": tot.qty, "cents": tot.cents, "prevQty": tot.prevQty, "prevCents": tot.prevCents},
		"dishes": list(rows), "gainers": list(gainers), "losers": list(losers), "newDishes": list(newDishes), "notSold": list(notSold),
		"categories": categories}, nil
}

func (a *App) registerMenuMix(rt *router) {
	rt.staff("GET /menu-mix", "manager", func(c *C) error {
		v, err := c.menumix(c.Q("period"))
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
