package server

// Port of caterallergy.js (round 62, migrations/0086): the allergy check on catering events. An event can list the dishes
// it serves (catering_hold_dishes: menu item, its name when added, portions or null), sent as `dishes` on create, carried
// by Book again and replaced with PUT /catering-holds/{id}/dishes. Allergens and diet tags are read from the menu each
// time. dietaryWarnings (event, staff list, kitchen prep groups; not the invoice or the quote page): nut allergy -> tree
// nuts / peanuts, gluten-free -> wheat, dairy-free -> milk, vegan -> meat / milk / eggs / fish / shellfish, vegetarian ->
// meat / fish / shellfish ("meat" is the dish's Contains meat marker, menu_items.contains_meat, round 63; it is not an
// allergen and does not count as allergen info). allergyNote "N dishes have no allergen info" (nothing marked on them) when the event has dietary needs.
// POST /catering-holds/{id}/allergy-checked keeps who and when, for the dishes and needs at the time
// (allergy_checked_for); a change to either clears it. Needs you cat-allergy-<id> for booked events up to 14 days ahead.
// caterallergyTotals adds up a prep day's catering events (dietaryTotals on GET /prep and /api/kds/prep).

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerCaterAllergy) }

const (
	caterallergyDays      = 14
	caterallergyDishesMax = 60
)

// caterallergyNeeds: [key, how many guests "need" it, allergens it can't have].
var caterallergyNeeds = []struct {
	key, label string
	bad        []string
}{
	{"nutAllergy", "nut-free", []string{"tree nuts", "peanuts"}}, {"glutenFree", "gluten-free", []string{"wheat"}}, {"dairyFree", "dairy-free", []string{"milk"}},
	{"vegan", "vegan", []string{"meat", "milk", "eggs", "fish", "shellfish"}}, {"vegetarian", "vegetarian", []string{"meat", "fish", "shellfish"}},
}

type caterallergyDish struct {
	itemID    int64
	name      string
	portions  any
	allergens []string
	meat      bool
	noInfo    bool
}

// caterallergyHas: whether a dish has one of the things a need can't have ("meat" is the Contains meat marker).
func caterallergyHas(d caterallergyDish, a string) bool {
	if a == "meat" {
		return d.meat
	}
	for _, h := range d.allergens {
		if h == a {
			return true
		}
	}
	return false
}

func caterallergyAndList(a []string) string {
	if len(a) <= 1 {
		return strings.Join(a, "")
	}
	return strings.Join(a[:len(a)-1], ", ") + " and " + a[len(a)-1]
}

// caterallergyList: a JSON list of strings from a menu column (non-strings dropped).
func caterallergyList(v any) []string {
	out := []string{}
	raw := str(v)
	if raw == "" {
		raw = "[]"
	}
	var a []any
	if json.Unmarshal([]byte(raw), &a) != nil {
		return out
	}
	for _, x := range a {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// caterallergySorted: the allergens in the menu's order, then any others as stored.
func caterallergySorted(has []string) []string {
	out := []string{}
	in := func(a []string, s string) bool {
		for _, x := range a {
			if x == s {
				return true
			}
		}
		return false
	}
	for _, a := range reachAllergens {
		if in(has, a) {
			out = append(out, a)
		}
	}
	for _, a := range has {
		if !in(reachAllergens, a) {
			out = append(out, a)
		}
	}
	return out
}

// caterallergyInfo is dishAllergyInfo(itemId): one menu item's allergens and whether nothing is marked on it.
func (c *C) caterallergyInfo(itemID any) (M, error) {
	m, err := c.One(`SELECT allergens, diet, contains_meat FROM menu_items WHERE id = ?`, itemID)
	if err != nil {
		return nil, err
	}
	var al, di any
	meat := false
	if m != nil {
		al, di, meat = m["allergens"], m["diet"], i64(m["contains_meat"]) == 1
	}
	a := caterallergySorted(caterallergyList(al))
	return M{"allergens": a, "containsMeat": meat, "noAllergenInfo": len(a) == 0 && len(caterallergyList(di)) == 0}, nil
}

// caterallergyField is dishField: the dishes sent with a create or PUT /dishes. has is false when left out.
func (c *C) caterallergyField(b map[string]any) (out []M, has bool, err error) {
	raw, ok := b["dishes"]
	if !ok {
		return nil, false, nil
	}
	out = []M{}
	if raw == nil {
		return out, true, nil
	}
	arr, ok := raw.([]any)
	if !ok {
		return nil, false, bad("Give the dishes as a list")
	}
	if len(arr) > caterallergyDishesMax {
		return nil, false, bad(fmt.Sprintf("Keep it to %d dishes or fewer", caterallergyDishesMax))
	}
	for _, x := range arr {
		m, ok := x.(map[string]any)
		if !ok {
			return nil, false, bad("Pick each dish from the menu")
		}
		id, isNum := m["itemId"].(float64)
		if !isNum || id != math.Trunc(id) || math.IsInf(id, 0) {
			return nil, false, bad("Pick each dish from the menu")
		}
		var portions any
		if p, present := m["portions"]; present && p != nil {
			f, isNum := p.(float64)
			if !isNum || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 || f > 100000 {
				return nil, false, bad("Give the portions as a number above 0, up to 100000")
			}
			portions = f
		}
		out = append(out, M{"itemId": int64(id), "portions": portions})
	}
	seen := map[int64]bool{}
	for _, x := range out {
		if seen[i64(x["itemId"])] {
			return nil, false, bad("Each dish once")
		}
		seen[i64(x["itemId"])] = true
	}
	for _, x := range out {
		m, err := c.One(`SELECT name FROM menu_items WHERE id = ?`, x["itemId"])
		if err != nil {
			return nil, false, err
		}
		if m == nil {
			return nil, false, notFound("That dish is not on the menu")
		}
		x["name"] = str(m["name"])
	}
	return out, true, nil
}

// caterallergySave replaces the event's dishes.
func (c *C) caterallergySave(holdID any, dishes []M) error {
	if _, err := c.Run(`DELETE FROM catering_hold_dishes WHERE hold_id = ?`, holdID); err != nil {
		return err
	}
	for _, x := range dishes {
		if _, err := c.Run(`INSERT INTO catering_hold_dishes (hold_id, item_id, name, portions) VALUES (?,?,?,?)`, holdID, x["itemId"], x["name"], x["portions"]); err != nil {
			return err
		}
	}
	return nil
}

// caterallergyCopy: Book again puts the same dishes on the new event.
func (c *C) caterallergyCopy(fromID, toID any) error {
	rows, err := c.All(`SELECT * FROM catering_hold_dishes WHERE hold_id = ? ORDER BY id`, fromID)
	if err != nil {
		return err
	}
	for _, x := range rows {
		if _, err := c.Run(`INSERT INTO catering_hold_dishes (hold_id, item_id, name, portions) VALUES (?,?,?,?)`, toID, x["item_id"], x["name"], x["portions"]); err != nil {
			return err
		}
	}
	return nil
}

// caterallergyDishes is holdDishes(holdId).
func (c *C) caterallergyDishes(holdID any) ([]caterallergyDish, error) {
	rows, err := c.All(`SELECT d.item_id, d.name, d.portions, m.name menu_name, m.allergens, m.diet, m.contains_meat FROM catering_hold_dishes d LEFT JOIN menu_items m ON m.id = d.item_id
		WHERE d.hold_id = ? ORDER BY d.id`, holdID)
	if err != nil {
		return nil, err
	}
	out := []caterallergyDish{}
	for _, r := range rows {
		name := str(r["menu_name"])
		if name == "" {
			name = str(r["name"])
		}
		var portions any
		if r["portions"] != nil {
			portions = f64(r["portions"])
		}
		a := caterallergySorted(caterallergyList(r["allergens"]))
		out = append(out, caterallergyDish{itemID: i64(r["item_id"]), name: name, portions: portions, allergens: a, meat: i64(r["contains_meat"]) == 1, noInfo: len(a) == 0 && len(caterallergyList(r["diet"])) == 0})
	}
	return out, nil
}

func caterallergyDishesM(ds []caterallergyDish) []M {
	out := []M{}
	for _, d := range ds {
		out = append(out, M{"itemId": d.itemID, "name": d.name, "portions": d.portions, "allergens": d.allergens, "containsMeat": d.meat, "noInfo": d.noInfo})
	}
	return out
}

// caterallergyWarnings is warningsOf: one warning per dietary need and dish that has something that need can't have.
func caterallergyWarnings(dishes []caterallergyDish, diet *caterdiet) []M {
	out := []M{}
	if diet == nil {
		return out
	}
	for _, nd := range caterallergyNeeds {
		n := diet.count(nd.key)
		if n <= 0 {
			continue
		}
		for _, d := range dishes {
			found := []string{}
			for _, a := range nd.bad {
				if caterallergyHas(d, a) {
					found = append(found, a)
				}
			}
			if len(found) == 0 {
				continue
			}
			var who string
			if nd.key == "vegan" || nd.key == "vegetarian" {
				if n == 1 {
					who = fmt.Sprintf("%d guest is %s", n, nd.label)
				} else {
					who = fmt.Sprintf("%d guests are %s", n, nd.label)
				}
			} else if n == 1 {
				who = fmt.Sprintf("%d guest needs %s", n, nd.label)
			} else {
				who = fmt.Sprintf("%d guests need %s", n, nd.label)
			}
			al := caterallergyAndList(found)
			out = append(out, M{"need": nd.key, "label": nd.label, "guests": n, "itemId": d.itemID, "dish": d.name, "allergen": al, "allergens": found,
				"text": fmt.Sprintf("%s; %s contains %s", who, d.name, al)})
		}
	}
	return out
}

// caterallergySig: what a "Checked" was for, the dishes and the dietary needs.
func caterallergySig(dishes []caterallergyDish, diet *caterdiet) string {
	ids := []string{}
	for _, d := range dishes {
		ids = append(ids, fmt.Sprint(d.itemID))
	}
	t := ""
	if s, ok := caterdietText(diet).(string); ok {
		t = s
	}
	return strings.Join(ids, ",") + "|" + t
}

func caterallergyNote(dishes []caterallergyDish, diet *caterdiet) any {
	if diet == nil {
		return nil
	}
	n := 0
	for _, d := range dishes {
		if d.noInfo {
			n++
		}
	}
	if n == 0 {
		return nil
	}
	if n == 1 {
		return "1 dish has no allergen info"
	}
	return fmt.Sprintf("%d dishes have no allergen info", n)
}

// caterallergyView is allergyView(h): adds dishes, dietaryWarnings, allergyNote, allergyChecked and allergyCheckDue.
func (c *C) caterallergyView(v M, h store.Row, today string) error {
	dishes, err := c.caterallergyDishes(h["id"])
	if err != nil {
		return err
	}
	diet := caterdietOf(h)
	w := caterallergyWarnings(dishes, diet)
	var checked any
	if h["allergy_checked_at"] != nil && str(h["allergy_checked_for"]) == caterallergySig(dishes, diet) && h["allergy_checked_for"] != nil {
		by, err := c.crewpathName(h["allergy_checked_by"])
		if err != nil {
			return err
		}
		checked = M{"at": h["allergy_checked_at"], "by": by}
	}
	ev := str(h["event_date"])
	v["dishes"], v["dietaryWarnings"], v["allergyNote"], v["allergyChecked"] = caterallergyDishesM(dishes), w, caterallergyNote(dishes, diet), checked
	v["allergyCheckDue"] = len(w) > 0 && checked == nil && str(h["status"]) == "held" && ev >= today && ev <= addDays(today, caterallergyDays)
	return nil
}

// caterallergyPrep is allergyPrep(h): the fields added to a kitchen prep group.
func (c *C) caterallergyPrep(g M, h store.Row) error {
	dishes, err := c.caterallergyDishes(h["id"])
	if err != nil {
		return err
	}
	diet := caterdietOf(h)
	names := []string{}
	for _, d := range dishes {
		names = append(names, d.name)
	}
	g["dishes"], g["dietaryWarnings"], g["allergyNote"] = names, caterallergyWarnings(dishes, diet), caterallergyNote(dishes, diet)
	return nil
}

// caterallergyDue is cateringAllergyDue: booked events in the next 14 days with warnings nobody marked checked.
func (c *C) caterallergyDue() ([]M, error) {
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date >= ? AND event_date <= ? ORDER BY event_date, id`, today, addDays(today, caterallergyDays))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, h := range rows {
		v := M{}
		if err := c.caterallergyView(v, h, today); err != nil {
			return nil, err
		}
		if v["allergyCheckDue"] != true {
			continue
		}
		w := v["dietaryWarnings"].([]M)
		more := ""
		if len(w) > 1 {
			more = fmt.Sprintf(" (and %d more)", len(w)-1)
		}
		out = append(out, M{"id": h["id"], "name": h["name"], "eventDate": h["event_date"], "count": len(w), "title": "Check allergies for " + str(h["name"]),
			"detail": fmt.Sprintf("%s%s. The event is on %s. Tell the kitchen, then press Checked on the Scale for catering page.", str(w[0]["text"]), more, caterallergyDayLabel(str(h["event_date"])))})
	}
	return out, nil
}

// caterallergyDayLabel: "Saturday, Jan 9".
func caterallergyDayLabel(d string) string {
	return caterholdDayLabel(d)
}

// caterallergyTotals is dietTotals(groups): the day's dietary totals across the catering groups (nil when none).
func (c *C) caterallergyTotals(groups []M) (any, error) {
	if len(groups) == 0 {
		return nil, nil
	}
	counts := map[string]int64{}
	var guests, noGuests int64
	other, warnings := []M{}, []M{}
	for _, g := range groups {
		x, err := c.One(`SELECT guests, dietary FROM catering_holds WHERE id = ?`, g["holdId"])
		if err != nil {
			return nil, err
		}
		if x != nil && x["guests"] != nil && i64(x["guests"]) > 0 {
			guests += i64(x["guests"])
		} else {
			noGuests++
		}
		var d *caterdiet
		if x != nil {
			d = caterdietOf(x)
		}
		if d != nil {
			for _, k := range caterdietKeys {
				counts[k[0]] += d.count(k[0])
			}
			if d.Other != "" {
				other = append(other, M{"holdId": g["holdId"], "event": g["name"], "text": d.Other, "allergy": strings.Contains(strings.ToLower(d.Other), "allerg")})
			}
		}
		ws, _ := g["dietaryWarnings"].([]M)
		for _, w := range ws {
			y := M{"holdId": g["holdId"], "event": g["name"]}
			for k, v := range w {
				y[k] = v
			}
			warnings = append(warnings, y)
		}
	}
	t := M{"events": len(groups), "guests": guests, "noGuestCount": noGuests}
	parts := []string{}
	for _, k := range caterdietKeys {
		t[k[0]] = counts[k[0]]
		if counts[k[0]] > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", counts[k[0]], k[2]))
		}
	}
	allergy := counts["nutAllergy"] > 0 || len(warnings) > 0
	for _, o := range other {
		if o["allergy"] == true {
			allergy = true
		}
	}
	ev := fmt.Sprintf("%d events", len(groups))
	if len(groups) == 1 {
		ev = "1 event"
	}
	var gt string
	if guests > 0 {
		s := "s"
		if guests == 1 {
			s = ""
		}
		gt = fmt.Sprintf("%d guest%s across %s", guests, s, ev)
		if noGuests > 0 {
			gt += fmt.Sprintf(" (%d without a guest count)", noGuests)
		}
	} else {
		gt = ev + ", no guest count"
	}
	text := strings.Join(parts, ", ")
	if text == "" {
		text = "No dietary needs counted"
	}
	t["other"], t["warnings"], t["allergy"], t["guestsText"], t["text"] = other, warnings, allergy, gt, text
	return t, nil
}

func (a *App) registerCaterAllergy(rt *router) {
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
		if s := str(h["status"]); s != "held" && s != "used" {
			return nil, conflict("This event is no longer booked")
		}
		return h, nil
	}
	rt.staff("PUT /catering-holds/{id}/dishes", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("dishes", valid.Any()))
		if err != nil {
			return err
		}
		x, err := hold(c)
		if err != nil {
			return err
		}
		dishes, has, err := c.caterallergyField(b)
		if err != nil {
			return err
		}
		if !has {
			return bad("Give the dishes as a list")
		}
		if err := c.caterallergySave(x["id"], dishes); err != nil {
			return err
		}
		names := []string{}
		for _, d := range dishes {
			names = append(names, str(d["name"]))
		}
		what := strings.Join(names, ", ")
		if len(names) == 0 {
			what = "no dishes"
		}
		if err := c.Audit("catering.dishes", fmt.Sprintf("%s (%s): %s", str(x["name"]), str(x["event_date"]), what)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(x["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/allergy-checked", "manager", func(c *C) error {
		x, err := hold(c)
		if err != nil {
			return err
		}
		dishes, err := c.caterallergyDishes(x["id"])
		if err != nil {
			return err
		}
		diet := caterdietOf(x)
		n := len(caterallergyWarnings(dishes, diet))
		if n == 0 {
			return bad("Nothing to check: no dish on this event clashes with the dietary needs")
		}
		if _, err := c.Run(`UPDATE catering_holds SET allergy_checked_at = datetime('now'), allergy_checked_by = ?, allergy_checked_for = ? WHERE id = ?`, c.U.ID, caterallergySig(dishes, diet), x["id"]); err != nil {
			return err
		}
		s := "s"
		if n == 1 {
			s = ""
		}
		if err := c.Audit("catering.allergy_checked", fmt.Sprintf("%s (%s): %d allergy warning%s checked", str(x["name"]), str(x["event_date"]), n, s)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(x["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
