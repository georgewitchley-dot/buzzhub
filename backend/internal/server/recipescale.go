package server

import (
	"math"
	"sort"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of recipescale.js: recipe scaling for catering. Scales one or more dishes to a number of portions or guests
// using the recipe card yield (item_recipes for the ingredients, recipe_cards for yield, prep time and steps), with one
// combined shopping list, friendly units, ingredient cost, total cost and cost per portion. No tables of its own.

func init() { modules = append(modules, (*App).registerRecipeScale) }

// scaleNice is nice(x): whole numbers from 100, one decimal from 10, two from 0.1, three below that.
func scaleNice(x float64) float64 {
	a := math.Abs(x)
	switch {
	case a >= 100:
		return float64(roundJS(x))
	case a >= 10:
		return float64(roundJS(x*10)) / 10
	case a >= 0.1:
		return float64(roundJS(x*100)) / 100
	}
	return float64(roundJS(x*1000)) / 1000
}

var scaleUnits = []struct {
	kind  string
	names []string
}{
	{"g", []string{"g", "gr", "gram", "grams"}},
	{"ml", []string{"ml", "milliliter", "milliliters", "millilitre", "millilitres"}},
	{"oz", []string{"oz", "ounce", "ounces"}},
	{"tsp", []string{"tsp", "teaspoon", "teaspoons"}},
	{"tbsp", []string{"tbsp", "tbs", "tablespoon", "tablespoons"}},
}

func scaleKind(unit string) string {
	u := strings.ToLower(strings.TrimSpace(unit))
	for _, k := range scaleUnits {
		for _, n := range k.names {
			if n == u {
				return k.kind
			}
		}
	}
	return ""
}

// scaleFriendly is friendly(qty, unit): g→kg, ml→l, oz→lb, tsp→tbsp→cup when it reads better.
func scaleFriendly(qty float64, unit string) (float64, string) {
	k, q, u := scaleKind(unit), qty, unit
	switch {
	case k == "g" && q >= 1000:
		q, u = q/1000, "kg"
	case k == "ml" && q >= 1000:
		q, u = q/1000, "l"
	case k == "oz" && q >= 16:
		q, u = q/16, "lb"
	default:
		if k == "tsp" && q >= 3 {
			q, u, k = q/3, "tbsp", "tbsp"
		}
		if k == "tbsp" && q >= 4 {
			q, u = q/16, "cup"
		}
	}
	return scaleNice(q), u
}

type scaleShop struct {
	id         int64
	name, unit string
	cents, qty float64
	usedIn     []string
}

// scaleOpen is what is still to come in on supplier orders that were sent but not received yet (openOrders in Node).
type scaleOpen struct {
	byIng map[int64]float64
	pos   map[int64][]int64
	info  map[int64]M
}

// scaleOpenOrders reads the open supplier orders: status 'sent' (drafts are not ordered yet, and an order is received in
// one go, which closes it). Each line counts what is still to be received (qty less anything already received). Order
// lines are always in the ingredient's own unit, so no conversion is needed.
func (c *C) scaleOpenOrders() (*scaleOpen, error) {
	rows, err := c.All(`SELECT l.po_id, l.ingredient_id, l.qty, l.received_qty, p.sent_at, s.name supplier FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id
		LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.status = 'sent' ORDER BY l.po_id, l.id`)
	if err != nil {
		return nil, err
	}
	o := &scaleOpen{byIng: map[int64]float64{}, pos: map[int64][]int64{}, info: map[int64]M{}}
	for _, r := range rows {
		left := math.Max(0, f64(r["qty"])-f64(r["received_qty"]))
		if left <= 0 {
			continue
		}
		gid, pid := i64(r["ingredient_id"]), i64(r["po_id"])
		o.byIng[gid] += left
		has := false
		for _, x := range o.pos[gid] {
			if x == pid {
				has = true
			}
		}
		if !has {
			o.pos[gid] = append(o.pos[gid], pid)
		}
		if o.info[pid] == nil {
			sup := str(r["supplier"])
			if r["supplier"] == nil || sup == "" {
				sup = "Unknown supplier"
			}
			o.info[pid] = M{"poId": pid, "supplier": sup, "sentAt": r["sent_at"]}
		}
	}
	return o, nil
}

// scaleSheet scales the dishes; gives the sheet plus the raw (unrounded) amount of each ingredient, sorted, for ordering.
func (c *C) scaleSheet(b map[string]any) (M, []*scaleShop, *scaleOpen, error) {
	{
		lines, _ := b["lines"].([]any)
		items := []M{}
		shop := map[int64]*scaleShop{}
		shopOrder := []*scaleShop{}
		for _, lv := range lines {
			l := lv.(valid.M)
			portions := f64(l["portions"])
			m, err := c.One(`SELECT id, name, category, price_cents FROM menu_items WHERE id = ?`, i64(l["itemId"]))
			if err != nil {
				return nil, nil, nil, err
			}
			if m == nil {
				return nil, nil, nil, notFound("That dish was not found")
			}
			cd, err := c.One(`SELECT * FROM recipe_cards WHERE item_id = ?`, m["id"])
			if err != nil {
				return nil, nil, nil, err
			}
			yieldQty := 1.0
			if cd != nil && f64(cd["yield_qty"]) > 0 {
				yieldQty = f64(cd["yield_qty"])
			}
			factor := portions / yieldQty
			ings, err := c.All(`SELECT g.id, g.name, g.unit, g.cost_cents, r.qty FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?`, m["id"])
			if err != nil {
				return nil, nil, nil, err
			}
			sort.SliceStable(ings, func(i, j int) bool {
				x, y := str(ings[i]["name"]), str(ings[j]["name"])
				if x != y {
					return x < y
				}
				return i64(ings[i]["id"]) < i64(ings[j]["id"])
			})
			mname := str(m["name"])
			cost := 0.0
			outLines := []M{}
			for _, g := range ings {
				gid := i64(g["id"])
				cents := f64(g["cost_cents"])
				q := f64(g["qty"]) * factor
				cost += q * cents
				s := shop[gid]
				if s == nil {
					s = &scaleShop{id: gid, name: str(g["name"]), unit: str(g["unit"]), cents: cents, usedIn: []string{}}
					shop[gid] = s
					shopOrder = append(shopOrder, s)
				}
				s.qty += q
				seen := false
				for _, n := range s.usedIn {
					if n == mname {
						seen = true
					}
				}
				if !seen {
					s.usedIn = append(s.usedIn, mname)
				}
				amt, au := scaleFriendly(q, str(g["unit"]))
				outLines = append(outLines, M{"ingredientId": gid, "name": g["name"], "unit": g["unit"], "perBatch": g["qty"], "qty": scaleNice(q),
					"amount": amt, "amountUnit": au, "costCents": huddleR2(q * cents)})
			}
			has := len(outLines) > 0
			costCents := roundJS(cost)
			var flag, yieldUnit, prep, totalPrep, ic, ipp any = nil, "portion", nil, nil, nil, nil
			if !has {
				flag = "No recipe yet"
			} else {
				ic, ipp = costCents, roundJS(float64(costCents)/portions)
			}
			steps := []any{}
			notes := ""
			if cd != nil {
				yieldUnit, prep, notes = cd["yield_unit"], cd["prep_minutes"], str(cd["notes"])
				if prep != nil {
					totalPrep = roundJS(f64(prep) * factor)
				}
				for _, s := range huddleSteps(cd["steps"]) {
					var text any
					if sm, ok := s.(map[string]any); ok {
						text = sm["text"]
					}
					steps = append(steps, text)
				}
			}
			info, err := c.caterallergyInfo(m["id"])
			if err != nil {
				return nil, nil, nil, err
			}
			items = append(items, M{"allergens": info["allergens"], "containsMeat": info["containsMeat"], "noAllergenInfo": info["noAllergenInfo"], "itemId": m["id"], "name": m["name"], "category": m["category"], "priceCents": m["price_cents"], "portions": l["portions"],
				"hasRecipe": has, "flag": flag, "hasCard": cd != nil, "yieldQty": yieldQty, "yieldUnit": yieldUnit, "batches": huddleR2(factor),
				"prepMinutes": prep, "totalPrepMinutes": totalPrep, "steps": steps, "notes": notes, "ingredients": outLines,
				"costCents": ic, "costPerPortionCents": ipp, "_portions": portions, "_cost": costCents})
		}
		sort.SliceStable(shopOrder, func(i, j int) bool {
			if shopOrder[i].name != shopOrder[j].name {
				return shopOrder[i].name < shopOrder[j].name
			}
			return shopOrder[i].id < shopOrder[j].id
		})
		open, err := c.scaleOpenOrders()
		if err != nil {
			return nil, nil, nil, err
		}
		shopping := []M{}
		for _, s := range shopOrder {
			amt, au := scaleFriendly(s.qty, s.unit)
			shopping = append(shopping, M{"ingredientId": s.id, "name": s.name, "unit": s.unit, "qty": scaleNice(s.qty), "amount": amt, "amountUnit": au,
				"costCents": huddleR2(s.qty * s.cents), "usedIn": s.usedIn, "onOrder": scaleNice(open.byIng[s.id])})
		}
		var total int64
		totalPortions, pricedPortions := 0.0, 0.0
		missing := []any{}
		for _, it := range items {
			p := it["_portions"].(float64)
			totalPortions += p
			if it["hasRecipe"].(bool) {
				total += it["_cost"].(int64)
				pricedPortions += p
			} else {
				missing = append(missing, it["name"])
			}
			delete(it, "_portions")
			delete(it, "_cost")
		}
		var perPortion, name any
		if pricedPortions != 0 {
			perPortion = roundJS(float64(total) / pricedPortions)
		}
		if n := str(b["name"]); n != "" {
			name = n
		}
		return M{"name": name, "portions": totalPortions, "items": items, "shopping": shopping, "costCents": total,
			"costPerPortionCents": perPortion, "missing": missing}, shopOrder, open, nil
	}
}

var scaleCounted = map[string]bool{}

func init() {
	for _, u := range []string{"each", "ea", "pc", "pcs", "piece", "pieces", "unit", "units", "can", "cans", "bottle", "bottles", "case", "cases", "box", "boxes",
		"bag", "bags", "pack", "packs", "packet", "packets", "bunch", "bunches", "head", "heads", "jar", "jars", "loaf", "loaves", "tray", "trays", "dozen", "tub", "tubs"} {
		scaleCounted[u] = true
	}
}

// scaleOrderQty is orderQty(x, unit): an amount to order, rounded UP and never below what is needed. Whole numbers for
// counted units (each, case, bunch…), otherwise whole from 100, one decimal from 10, two from 0.1, three below that.
func scaleOrderQty(x float64, unit string) float64 {
	f := 1000.0
	switch {
	case scaleCounted[strings.ToLower(strings.TrimSpace(unit))] || x >= 100:
		f = 1
	case x >= 10:
		f = 10
	case x >= 0.1:
		f = 100
	}
	return math.Ceil(x*f-1e-9) / f
}

func (a *App) registerRecipeScale(rt *router) {
	linesSchema := func() valid.Schema {
		return valid.Array(valid.Ordered("itemId", valid.Int(), "portions", valid.Number().Positive().Max(100000))).Min(1).Max(40)
	}
	rt.staff("POST /recipes/scale", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("lines", linesSchema(), "name", valid.String().Trim().Max(80).Optional()))
		if err != nil {
			return err
		}
		sheet, _, _, err := c.scaleSheet(b)
		if err != nil {
			return err
		}
		return c.JSON(sheet)
	})

	// Turn the catering shopping list into draft supplier orders: one draft per supplier, made the same way as a draft made
	// in Purchasing (createDraftPo in back.go). Optionally uses what is on hand first (only ingredients that track stock, less
	// what other catering events' holds set aside), and what is already on order (sent to the supplier, not received yet).
	rt.staff("POST /recipes/scale/order", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("lines", linesSchema(), "name", valid.String().Trim().Max(80).Optional(), "subtractOnHand", valid.Bool().Optional(),
			"subtractOnOrder", valid.Bool().Optional(), "holdId", valid.Int().Optional()))
		if err != nil {
			return err
		}
		sheet, raw, open, err := c.scaleSheet(b)
		if err != nil {
			return err
		}
		subtract := truthy(b["subtractOnHand"])
		subtractOrder := truthy(b["subtractOnOrder"])
		// what other catering events' holds set aside is not on hand for this one (holdId is this event's own hold)
		held := map[int64]*caterholdEntry{}
		if subtract {
			if held, err = c.caterholdHeld(i64(b["holdId"])); err != nil {
				return err
			}
		}
		counted := map[int64]bool{}
		type group struct {
			id       int64
			supplier string
			lines    []M
		}
		bySup := map[int64]*group{}
		groups := []*group{}
		noSupplier, covered := []M{}, []M{}
		noSupCents := 0.0
		for _, s := range raw {
			g, err := c.Get(`SELECT i.stock, i.supplier_id, s.name supplier FROM ingredients i LEFT JOIN suppliers s ON s.id = i.supplier_id AND s.active = 1 WHERE i.id = ?`, s.id)
			if err != nil {
				return err
			}
			var onHand, onOrder, heldOthers any
			need := s.qty
			if subtract && g["stock"] != nil {
				hq := 0.0
				if e := held[s.id]; e != nil {
					hq = e.qty
				}
				oh := math.Max(0, f64(g["stock"])-hq)
				onHand, heldOthers, need = scaleNice(oh), scaleNice(hq), need-oh
			}
			if subtractOrder {
				oo := open.byIng[s.id]
				onOrder, need = scaleNice(oo), need-oo
				if oo != 0 {
					for _, id := range open.pos[s.id] {
						counted[id] = true
					}
				}
			}
			base := func() M {
				return M{"ingredientId": s.id, "name": s.name, "unit": s.unit, "needed": scaleNice(s.qty), "onHand": onHand, "heldForOthers": heldOthers, "onOrder": onOrder}
			}
			if need <= 1e-9 {
				covered = append(covered, base())
				continue
			}
			qty := scaleOrderQty(need, s.unit)
			if g["supplier"] == nil {
				m := base()
				m["qty"], m["costCents"] = qty, huddleR2(qty*s.cents)
				noSupCents += huddleR2(qty * s.cents)
				noSupplier = append(noSupplier, m)
				continue
			}
			sid := i64(g["supplier_id"])
			e := bySup[sid]
			if e == nil {
				e = &group{id: sid, supplier: str(g["supplier"])}
				bySup[sid] = e
				groups = append(groups, e)
			}
			m := base()
			m["qty"] = qty
			e.lines = append(e.lines, m)
		}
		label := "catering order"
		if n := str(b["name"]); n != "" {
			label = n
		}
		notes := "For catering: " + label
		after := []string{}
		if subtract {
			after = append(after, "what is on hand")
		}
		if subtractOrder {
			after = append(after, "what is already on order")
		}
		if len(after) > 0 {
			notes += " (after using " + strings.Join(after, " and ") + ")"
		}
		sort.SliceStable(groups, func(i, j int) bool {
			if groups[i].supplier != groups[j].supplier {
				return groups[i].supplier < groups[j].supplier
			}
			return groups[i].id < groups[j].id
		})
		orders := []M{}
		var total int64
		for _, e := range groups {
			pl := []any{}
			for _, l := range e.lines {
				pl = append(pl, map[string]any{"ingredientId": l["ingredientId"], "qty": l["qty"]})
			}
			v, err := c.G("createDraftPo", e.id, notes, pl)
			if err != nil {
				return err
			}
			po := v.(M)
			poLines, _ := po["lines"].([]M)
			for _, l := range e.lines {
				for _, x := range poLines {
					if i64(x["ingredient_id"]) == i64(l["ingredientId"]) {
						l["costCents"], l["lineCents"] = x["cost_cents"], x["lineCents"]
					}
				}
			}
			t := i64(po["totalCents"])
			total += t
			orders = append(orders, M{"poId": po["id"], "status": po["status"], "supplierId": e.id, "supplier": e.supplier, "notes": po["notes"],
				"totalCents": po["totalCents"], "lines": e.lines})
		}
		ids := []int64{}
		for id := range counted {
			ids = append(ids, id)
		}
		sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
		countedOrders := []M{}
		for _, id := range ids {
			countedOrders = append(countedOrders, open.info[id])
		}
		return c.JSON(M{"name": sheet["name"], "subtractOnHand": subtract, "subtractOnOrder": subtractOrder, "countedOrders": countedOrders, "orders": orders, "totalCents": total,
			"noSupplier": noSupplier, "noSupplierCents": roundJS(noSupCents), "covered": covered, "missing": sheet["missing"]})
	})
}
