package server

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of backline.js (round 40): repeat no-show flags on bookings (and the online booking block), donation and
// sponsorship requests, ingredient substitutions with allergen warnings, utility meter readings, and supplier contracts
// with agreed prices.
// (The tables are created by migrations/0020_round40.sql.)

func init() { modules = append(modules, (*App).registerBackLine) }

var (
	backlineDonationKinds = []string{"gift_card", "food", "cash", "other"}
	backlineMeterKinds    = []string{"electric", "gas", "water", "other"}
	backlineYearRE        = regexp.MustCompile(`^\d{4}$`)
)

/* ---------- repeat no-shows ---------- */

// backlineNoShowCount is noShowCount(customerId): no-shows in the last year for one guest account.
func (c *C) backlineNoShowCount(customerID int64) (int64, error) {
	return c.N(`SELECT COUNT(*) c FROM bookings WHERE customer_id = ? AND status = 'noshow' AND start_local COLLATE "C" >= ?`, customerID, addDays(opsToday(c), -365)+" 00:00")
}

// backlineNoShowBlock is noShowBlock(customerId): the reason online booking is refused for this guest, or "".
func (c *C) backlineNoShowBlock(customerID int64) (string, error) {
	n := c.checkaddsSetting("noshow_flag_count")
	if c.S()["noshow_block"] != "1" || n == 0 {
		return "", nil
	}
	got, err := c.backlineNoShowCount(customerID)
	if err != nil {
		return "", err
	}
	if got >= n {
		return "Please call us to book.", nil
	}
	return "", nil
}

/* ---------- donations ---------- */

func (c *C) backlineDonView(d store.Row) (M, error) {
	var card any
	if truthy(d["gift_card_id"]) {
		g, err := c.One(`SELECT code, initial_cents, balance_cents FROM gift_cards WHERE id = ?`, d["gift_card_id"])
		if err != nil {
			return nil, err
		}
		if g != nil {
			card = M{"code": g["code"], "valueCents": i64(g["initial_cents"]), "usedCents": i64(g["initial_cents"]) - i64(g["balance_cents"])}
		}
	}
	by, err := c.crewpathName(d["decided_by"])
	if err != nil {
		return nil, err
	}
	return M{"id": d["id"], "org": d["org"], "contact": d["contact"], "eventDay": d["event_day"], "ask": d["ask"], "status": d["status"], "kind": d["kind"],
		"valueCents": d["value_cents"], "note": d["note"], "decidedBy": by, "decidedAt": d["decided_at"], "at": d["at"], "card": card}, nil
}

func (c *C) backlineDonation() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	d, err := c.One(`SELECT * FROM donation_requests WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if d == nil {
		return nil, notFound("Not found")
	}
	return d, nil
}

/* ---------- substitutions ---------- */

func backlineSubActive(x store.Row, today string) bool {
	return !truthy(x["ended_at"]) && (!truthy(x["until_day"]) || str(x["until_day"]) >= today)
}

func (c *C) backlineSubView(x store.Row, today string) (M, error) {
	ing, err := c.One(`SELECT name, unit FROM ingredients WHERE id = ?`, x["ingredient_id"])
	if err != nil {
		return nil, err
	}
	adds := []string{}
	_ = json.Unmarshal([]byte(str(x["adds_allergens"])), &adds)
	rows, err := c.All(`SELECT m.id, m.name, m.category, m.allergens FROM item_recipes r JOIN menu_items m ON m.id = r.item_id WHERE r.ingredient_id = ? AND m.active = 1 ORDER BY m.name COLLATE "C", m.id`, x["ingredient_id"])
	if err != nil {
		return nil, err
	}
	dishes := []M{}
	warn := false
	for _, m := range rows {
		has := []any{}
		al := str(m["allergens"])
		if al == "" {
			al = "[]"
		}
		_ = json.Unmarshal([]byte(al), &has)
		newA := []string{}
		for _, a := range adds {
			found := false
			for _, h := range has {
				if h == a {
					found = true
					break
				}
			}
			if !found {
				newA = append(newA, a)
			}
		}
		if len(newA) > 0 {
			warn = true
		}
		cat := any("")
		if truthy(m["category"]) {
			cat = m["category"]
		}
		dishes = append(dishes, M{"itemId": m["id"], "name": m["name"], "category": cat, "newAllergens": newA})
	}
	ingName := any("?")
	if ing != nil && truthy(ing["name"]) {
		ingName = ing["name"]
	}
	by, err := c.crewpathName(x["created_by"])
	if err != nil {
		return nil, err
	}
	endedBy, err := c.crewpathName(x["ended_by"])
	if err != nil {
		return nil, err
	}
	return M{"id": x["id"], "ingredientId": x["ingredient_id"], "ingredient": ingName, "subName": x["sub_name"], "addsAllergens": adds, "note": x["note"],
		"untilDay": x["until_day"], "active": backlineSubActive(x, today), "by": by, "at": x["at"], "endedAt": x["ended_at"], "endedBy": endedBy, "dishes": dishes,
		"warn": warn}, nil
}

/* ---------- utility meters ---------- */

func (c *C) backlineMeter(id any) (store.Row, error) {
	m, err := c.One(`SELECT * FROM utility_meters WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, notFound("Not found")
	}
	return m, nil
}

// backlineChecks is checksBetween(from, to): paid checks after the from reading's day, through the to reading's day.
func (c *C) backlineChecks(from, to string) (int64, error) {
	tz := opsTZ(c)
	start, _ := opsDayBounds(addDays(from, 1), tz)
	_, end := opsDayBounds(to, tz)
	return c.N(`SELECT COUNT(*) c FROM orders WHERE status <> 'void' AND paid_at IS NOT NULL AND paid_at COLLATE "C" >= ? AND paid_at COLLATE "C" < ?`, start, end)
}

func (c *C) backlineMeterView(m store.Row) (M, error) {
	rs, err := c.All(`SELECT * FROM meter_readings WHERE meter_id = ? ORDER BY day`, m["id"])
	if err != nil {
		return nil, err
	}
	cost := f64(m["cost_per_unit_cents"])
	periods := []M{}
	for i := 1; i < len(rs); i++ {
		a, b := rs[i-1], rs[i]
		days := backroomDayDiff(str(a["day"]), str(b["day"]))
		use := round2(f64(b["value"]) - f64(a["value"]))
		checks, err := c.backlineChecks(str(a["day"]), str(b["day"]))
		if err != nil {
			return nil, err
		}
		var perCheck any
		if checks != 0 {
			perCheck = round2(use / float64(checks))
		}
		periods = append(periods, M{"from": a["day"], "to": b["day"], "days": days, "usage": use, "perDay": round2(use / float64(days)), "costCents": roundJS(use * cost),
			"checks": checks, "perCheck": perCheck, "spike": false})
	}
	for i := range periods {
		lo := i - 4
		if lo < 0 {
			lo = 0
		}
		prev := periods[lo:i]
		if len(prev) < 2 {
			continue
		}
		sum := 0.0
		for _, p := range prev {
			sum += p["perDay"].(float64)
		}
		avg := sum / float64(len(prev))
		pd := periods[i]["perDay"].(float64)
		periods[i]["spike"] = avg > 0 && pd > avg*1.5
		if avg > 0 {
			periods[i]["vsAvgPct"] = roundJS(((pd - avg) * 100) / avg)
		} else {
			periods[i]["vsAvgPct"] = nil
		}
	}
	var last any
	spike := false
	if len(periods) > 0 {
		l := periods[len(periods)-1]
		last = l
		spike = l["spike"] == true
	}
	var lastReading any
	if len(rs) > 0 {
		r := rs[len(rs)-1]
		lastReading = M{"id": r["id"], "day": r["day"], "value": f64(r["value"])}
	}
	readings := []M{}
	for i := len(rs) - 1; i >= 0 && i >= len(rs)-12; i-- {
		r := rs[i]
		by, err := c.crewpathName(r["user_id"])
		if err != nil {
			return nil, err
		}
		readings = append(readings, M{"id": r["id"], "day": r["day"], "value": f64(r["value"]), "by": by})
	}
	recent := []M{}
	for i := len(periods) - 1; i >= 0 && i >= len(periods)-12; i-- {
		recent = append(recent, periods[i])
	}
	return M{"id": m["id"], "name": m["name"], "kind": m["kind"], "unit": m["unit"], "costPerUnitCents": cost, "active": truthy(m["active"]), "lastReading": lastReading,
		"readings": readings, "periods": recent, "last": last, "spike": spike}, nil
}

func backlineMeterSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name the meter").Max(40), "kind", valid.Enum(backlineMeterKinds...),
		"unit", valid.String().Trim().MinMsg(1, "Enter the unit").Max(12), "costPerUnitCents", valid.Number().Min(0).Max(100_000).Default(0),
		"active", valid.Bool().Default(true))
}

/* ---------- supplier contracts ---------- */

func (c *C) backlineContract(id any) (store.Row, error) {
	k, err := c.One(`SELECT * FROM supplier_contracts WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if k == nil {
		return nil, notFound("Not found")
	}
	return k, nil
}

func (c *C) backlineContractView(k store.Row, today string) (M, error) {
	sup, err := c.One(`SELECT name FROM suppliers WHERE id = ?`, k["supplier_id"])
	if err != nil {
		return nil, err
	}
	prows, err := c.All(`SELECT p.ingredient_id, p.cents, i.name, i.unit FROM contract_prices p LEFT JOIN ingredients i ON i.id = p.ingredient_id WHERE p.contract_id = ? ORDER BY i.name COLLATE "C" NULLS FIRST, p.ingredient_id`, k["id"])
	if err != nil {
		return nil, err
	}
	prices := []M{}
	agreed := map[int64]float64{}
	for _, p := range prows {
		name, unit := any("?"), any("")
		if truthy(p["name"]) {
			name = p["name"]
		}
		if truthy(p["unit"]) {
			unit = p["unit"]
		}
		prices = append(prices, M{"ingredientId": p["ingredient_id"], "name": name, "unit": unit, "cents": f64(p["cents"])})
		agreed[i64(p["ingredient_id"])] = f64(p["cents"])
	}
	lines, err := c.All(`SELECT l.po_id, l.ingredient_id, l.qty, l.received_qty, l.cost_cents, po.received_at, i.name FROM po_lines l JOIN purchase_orders po ON po.id = l.po_id LEFT JOIN ingredients i ON i.id = l.ingredient_id
      WHERE po.supplier_id = ? AND po.status = 'received' AND po.received_at IS NOT NULL ORDER BY po.received_at COLLATE "C", l.id`, k["supplier_id"])
	if err != nil {
		return nil, err
	}
	starts, ends := str(k["starts_on"]), str(k["ends_on"])
	over := []M{}
	var overCents int64
	for _, l := range lines {
		a, ok := agreed[i64(l["ingredient_id"])]
		if !ok || l["ingredient_id"] == nil {
			continue
		}
		day := officeLocalDay(c, str(l["received_at"]))
		if day < starts || day > ends {
			continue
		}
		paid := f64(l["cost_cents"])
		if paid <= a+0.5 {
			continue
		}
		qty := l["received_qty"]
		if qty == nil {
			qty = l["qty"]
		}
		name := any("?")
		if truthy(l["name"]) {
			name = l["name"]
		}
		oc := roundJS((paid - a) * f64(qty))
		overCents += oc
		over = append(over, M{"poId": l["po_id"], "day": day, "ingredient": name, "qty": f64(qty), "paidCents": paid, "agreedCents": a, "overCents": oc})
	}
	for i, j := 0, len(over)-1; i < j; i, j = i+1, j-1 {
		over[i], over[j] = over[j], over[i]
	}
	status := "active"
	switch {
	case today < starts:
		status = "upcoming"
	case today > ends:
		status = "ended"
	case backroomDayDiff(today, ends) <= i64(k["notice_days"]):
		status = "expiring"
	}
	var daysLeft any
	if status != "ended" {
		daysLeft = backroomDayDiff(today, ends)
	}
	supName := any("?")
	if sup != nil && truthy(sup["name"]) {
		supName = sup["name"]
	}
	return M{"id": k["id"], "supplierId": k["supplier_id"], "supplier": supName, "title": k["title"], "startsOn": starts, "endsOn": ends, "noticeDays": k["notice_days"],
		"note": k["note"], "status": status, "daysLeft": daysLeft, "prices": prices, "overcharges": over, "overCents": overCents}, nil
}

func backlineContractSchema() *valid.ObjectS {
	return valid.Ordered("supplierId", valid.Int(), "title", valid.String().Trim().MinMsg(1, "Name the contract").Max(80),
		"startsOn", safetyDayField("Pick the start date"), "endsOn", safetyDayField("Pick the end date"), "noticeDays", valid.Int().Min(0).Max(180).Default(30),
		"note", valid.String().Trim().Max(500).Default(""),
		"prices", valid.Array(valid.Ordered("ingredientId", valid.Int(), "cents", valid.Number().Min(0).Max(10_000_000))).Max(100).Default([]any{}))
}

func backlinePrices(b valid.M) []valid.M {
	out := []valid.M{}
	xs, _ := b["prices"].([]any)
	for _, x := range xs {
		if m, ok := x.(valid.M); ok {
			out = append(out, m)
		}
	}
	return out
}

func (c *C) backlineCheckContract(b valid.M) error {
	if str(b["endsOn"]) <= str(b["startsOn"]) {
		return bad("The end date has to be after the start date")
	}
	sup, err := c.One(`SELECT 1 x FROM suppliers WHERE id = ?`, b["supplierId"])
	if err != nil {
		return err
	}
	if sup == nil {
		return bad("Pick the supplier")
	}
	seen := map[int64]bool{}
	ps := backlinePrices(b)
	for _, p := range ps {
		seen[i64(p["ingredientId"])] = true
	}
	if len(seen) != len(ps) {
		return bad("Each item once")
	}
	for _, p := range ps {
		ok, err := c.One(`SELECT 1 x FROM ingredients WHERE id = ?`, p["ingredientId"])
		if err != nil {
			return err
		}
		if ok == nil {
			return bad("Pick items from your ingredients")
		}
	}
	return nil
}

func (c *C) backlineSavePrices(cid any, b valid.M) error {
	if _, err := c.Run(`DELETE FROM contract_prices WHERE contract_id = ?`, cid); err != nil {
		return err
	}
	for _, p := range backlinePrices(b) {
		if _, err := c.Run(`INSERT INTO contract_prices (contract_id, ingredient_id, cents) VALUES (?,?,?)`, cid, p["ingredientId"], f64(p["cents"])); err != nil {
			return err
		}
	}
	return nil
}

// backlineContractSweep is h.contractSweep(): push managers once per contract (and end date) inside its notice window.
func (c *C) backlineContractSweep() (int, error) {
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM supplier_contracts WHERE ends_on >= ?`, today)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, k := range rows {
		if backroomDayDiff(today, str(k["ends_on"])) > i64(k["notice_days"]) {
			continue
		}
		r, err := c.Run(`INSERT OR IGNORE INTO contract_alerts (key, at) VALUES (?, ?)`, fmt.Sprintf("%d:%s", i64(k["id"]), str(k["ends_on"])), store.Now())
		if err != nil {
			return 0, err
		}
		if r.Changes == 0 {
			continue
		}
		n++
		sup := "A supplier"
		if s, err := c.One(`SELECT name FROM suppliers WHERE id = ?`, k["supplier_id"]); err != nil {
			return 0, err
		} else if s != nil && truthy(s["name"]) {
			sup = str(s["name"])
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.safetyBiz() + ": contract ending",
			"body": fmt.Sprintf("%s: \"%s\" ends on %s. Time to renew or shop around.", sup, str(k["title"]), str(k["ends_on"])),
			"tag":  fmt.Sprintf("contract-%d", i64(k["id"])), "url": "/supplier-contracts"}, 0)
	}
	return n, nil
}

/* ---------- registration ---------- */

func (a *App) registerBackLine(rt *router) {
	/* ================= repeat no-show flags ================= */
	rt.staff("GET /no-shows", "manager", func(c *C) error {
		flagAt := c.checkaddsSetting("noshow_flag_count")
		today := opsToday(c)
		days := int64(365)
		if d, ok := shiftrulesQNumber(c, "days"); ok && d == math.Trunc(d) && d >= 30 && d <= 730 {
			days = int64(d)
		}
		since := addDays(today, -int(days-1)) + " 00:00"
		rows, err := c.All(`SELECT c.id, c.name, c.phone, c.email, SUM(CASE WHEN b.status = 'noshow' THEN 1 ELSE 0 END)::bigint ns, SUM(CASE WHEN b.status IN ('done','checked_in') THEN 1 ELSE 0 END)::bigint kept,
      MAX(CASE WHEN b.status = 'noshow' THEN b.start_local COLLATE "C" END) last FROM customers c JOIN bookings b ON b.customer_id = c.id WHERE b.start_local COLLATE "C" >= ? GROUP BY c.id, c.name, c.phone, c.email ORDER BY c.id`, since)
		if err != nil {
			return err
		}
		guests := []M{}
		flagged := map[int64]int64{}
		for _, r := range rows {
			ns := i64(r["ns"])
			if ns <= 0 {
				continue
			}
			up, err := c.N(`SELECT COUNT(*) c FROM bookings WHERE customer_id = ? AND status = 'booked' AND start_local COLLATE "C" >= ?`, r["id"], today+" 00:00")
			if err != nil {
				return err
			}
			phone := any("")
			if truthy(r["phone"]) {
				phone = r["phone"]
			}
			f := flagAt != 0 && ns >= flagAt
			if f {
				flagged[i64(r["id"])] = ns
			}
			guests = append(guests, M{"customerId": r["id"], "name": r["name"], "phone": phone, "email": r["email"], "noShows": ns, "kept": i64(r["kept"]),
				"lastNoShow": r["last"], "upcoming": up, "flagged": f})
		}
		sort.SliceStable(guests, func(i, j int) bool {
			a, b := guests[i], guests[j]
			if a["noShows"].(int64) != b["noShows"].(int64) {
				return a["noShows"].(int64) > b["noShows"].(int64)
			}
			if x := sectionCmp(str(b["lastNoShow"]), str(a["lastNoShow"])); x != 0 {
				return x < 0
			}
			return sectionCmp(str(a["name"]), str(b["name"])) < 0
		})
		brows, err := c.All(`SELECT b.id, b.customer_id, c.name, b.start_local, b.party_size FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.status = 'booked' AND b.start_local COLLATE "C" >= ? ORDER BY b.start_local COLLATE "C", b.id`, today+" 00:00")
		if err != nil {
			return err
		}
		upcoming := []M{}
		for _, b := range brows {
			ns, ok := flagged[i64(b["customer_id"])]
			if !ok {
				continue
			}
			upcoming = append(upcoming, M{"bookingId": b["id"], "customerId": b["customer_id"], "name": b["name"], "start": b["start_local"], "partySize": b["party_size"], "noShows": ns})
		}
		all, err := c.Get(`SELECT COUNT(*) n, SUM(CASE WHEN status = 'noshow' THEN 1 ELSE 0 END)::bigint ns FROM bookings WHERE start_local COLLATE "C" >= ? AND start_local COLLATE "C" < ? AND status <> 'cancelled'`,
			since, addDays(today, 1)+" 00:00")
		if err != nil {
			return err
		}
		n, ns := i64(all["n"]), i64(all["ns"])
		rate := 0.0
		if n != 0 {
			rate = round2(float64(ns*100) / float64(n))
		}
		return c.JSON(M{"days": days, "flagAt": flagAt, "block": c.S()["noshow_block"] == "1", "guests": guests, "upcoming": upcoming,
			"totals": M{"bookings": n, "noShows": ns, "rate": rate, "flagged": len(flagged)}})
	})
	rt.staff("GET /no-show-flags", "staff", func(c *C) error {
		n := c.checkaddsSetting("noshow_flag_count")
		if n == 0 {
			return c.JSON(M{"flagAt": 0, "customers": M{}})
		}
		rows, err := c.All(`SELECT customer_id, COUNT(*) c FROM bookings WHERE status = 'noshow' AND start_local COLLATE "C" >= ? GROUP BY customer_id`, addDays(opsToday(c), -365)+" 00:00")
		if err != nil {
			return err
		}
		out := M{}
		for _, r := range rows {
			if i64(r["c"]) >= n {
				out[itoa(i64(r["customer_id"]))] = i64(r["c"])
			}
		}
		return c.JSON(M{"flagAt": n, "customers": out})
	})

	/* ================= donation and sponsorship requests ================= */
	rt.staff("GET /donations", "manager", func(c *C) error {
		y := strings.Join(c.R.URL.Query()["year"], ",")
		if !backlineYearRE.MatchString(y) {
			y = opsToday(c)[:4]
		}
		rows, err := c.All(`SELECT * FROM donation_requests WHERE status IN ('new','approved') OR substr(COALESCE(decided_at, at), 1, 4) = ? ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, COALESCE(event_day, '9999'), id DESC`, y)
		if err != nil {
			return err
		}
		list := []M{}
		for _, r := range rows {
			v, err := c.backlineDonView(r)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		given := []M{}
		var cNew, cApproved, cDeclined int64
		for _, d := range list {
			switch d["status"] {
			case "new":
				cNew++
			case "approved":
				cApproved++
			case "declined":
				cDeclined++
			}
			when := str(d["decidedAt"])
			if when == "" {
				when = str(d["at"])
			}
			if d["status"] == "fulfilled" && len(when) >= 4 && when[:4] == y {
				given = append(given, d)
			}
		}
		budget := c.checkaddsSetting("donation_budget_cents")
		var spent int64
		for _, d := range given {
			spent += i64(d["valueCents"])
		}
		var left any
		if budget != 0 {
			left = budget - spent
		}
		kinds := []M{}
		for _, k := range backlineDonationKinds {
			var n, cents int64
			for _, d := range given {
				if d["kind"] == k {
					n++
					cents += i64(d["valueCents"])
				}
			}
			kinds = append(kinds, M{"kind": k, "count": n, "cents": cents})
		}
		var issued, value, used, usedN int64
		for _, d := range given {
			card, ok := d["card"].(M)
			if !ok {
				continue
			}
			issued++
			value += card["valueCents"].(int64)
			used += card["usedCents"].(int64)
			if card["usedCents"].(int64) > 0 {
				usedN++
			}
		}
		return c.JSON(M{"year": y, "budgetCents": budget, "spentCents": spent, "leftCents": left, "requests": list, "kinds": kinds,
			"cards":  M{"issued": issued, "valueCents": value, "usedCents": used, "used": usedN},
			"counts": M{"new": cNew, "approved": cApproved, "declined": cDeclined, "fulfilled": len(given)}})
	})
	rt.staff("POST /donations", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("org", valid.String().Trim().MinMsg(1, "Name the group").Max(80), "contact", valid.String().Trim().Max(120).Default(""),
			"eventDay", safetyDayField("Pick a valid date").Nullable().Optional(), "ask", valid.String().Trim().Max(300).Default("")))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO donation_requests (org, contact, event_day, ask, created_by, at) VALUES (?,?,?,?,?,?)`, b["org"], b["contact"], b["eventDay"], b["ask"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		c.Notify("donations")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /donations/{id}/decide", "manager", func(c *C) error {
		d, err := c.backlineDonation()
		if err != nil {
			return err
		}
		if str(d["status"]) != "new" {
			return conflict("This request was already answered")
		}
		b, err := c.Body(valid.Ordered("approve", valid.Bool(), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		status := "declined"
		if b["approve"] == true {
			status = "approved"
		}
		if _, err := c.Run(`UPDATE donation_requests SET status = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ?`, status, b["note"], c.U.ID, store.Now(), d["id"]); err != nil {
			return err
		}
		if err := c.Audit("donation.decide", fmt.Sprintf("%s: %s", str(d["org"]), status)); err != nil {
			return err
		}
		c.Notify("donations")
		return c.OK()
	})
	rt.staff("POST /donations/{id}/fulfil", "manager", func(c *C) error {
		d, err := c.backlineDonation()
		if err != nil {
			return err
		}
		if str(d["status"]) != "approved" {
			if str(d["status"]) == "new" {
				return conflict("Approve it first")
			}
			return conflict("This request is closed")
		}
		b, err := c.Body(valid.Ordered("kind", valid.Enum(backlineDonationKinds...), "valueCents", valid.Int().MinMsg(1, "Enter what it was worth").Max(1_000_000),
			"note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		value := i64(b["valueCents"])
		kind, note := str(b["kind"]), str(b["note"])
		if budget := c.checkaddsSetting("donation_budget_cents"); budget != 0 {
			spent, err := c.N(`SELECT COALESCE(SUM(value_cents),0)::bigint c FROM donation_requests WHERE status = 'fulfilled' AND substr(decided_at, 1, 4) = ?`, opsToday(c)[:4])
			if err != nil {
				return err
			}
			if spent+value > budget && c.U.Role != "owner" {
				return failX(403, fmt.Sprintf("That goes over this year's giving budget (%s left)", backroomMoney(budget-spent)), M{"needsManager": true})
			}
		}
		var cardID, code any
		if kind == "gift_card" {
			card, err := c.commerceIssueCard(value, "Donation: "+str(d["org"]), nil, "donation", c.U.ID, "comp")
			if err != nil {
				return err
			}
			cardID, code = card.ID, card.Code
		}
		if _, err := c.Run(`UPDATE donation_requests SET status = 'fulfilled', kind = ?, value_cents = ?, gift_card_id = ?, note = CASE WHEN ?::text = '' THEN note ELSE ?::text END, decided_at = ? WHERE id = ?`,
			kind, value, cardID, note, note, store.Now(), d["id"]); err != nil {
			return err
		}
		if err := c.Audit("donation.give", fmt.Sprintf("%s: %s %s", str(d["org"]), kind, backroomMoney(value))); err != nil {
			return err
		}
		c.Notify("donations")
		if cardID != nil {
			c.Notify("giftcards")
		}
		return c.JSON(M{"ok": true, "code": code})
	})
	rt.staff("DELETE /donations/{id}", "manager", func(c *C) error {
		d, err := c.backlineDonation()
		if err != nil {
			return err
		}
		if st := str(d["status"]); st == "approved" || st == "fulfilled" {
			return conflict("Keep approved and given requests on record")
		}
		if _, err := c.Run(`DELETE FROM donation_requests WHERE id = ?`, d["id"]); err != nil {
			return err
		}
		c.Notify("donations")
		return c.OK()
	})

	/* ================= ingredient substitutions ================= */
	rt.staff("GET /substitutions", "staff", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT * FROM substitutions WHERE ended_at IS NULL OR ended_at >= ? ORDER BY id DESC`, addDays(today, -90)+" 00:00:00")
		if err != nil {
			return err
		}
		active, past := []M{}, []M{}
		for _, x := range rows {
			v, err := c.backlineSubView(x, today)
			if err != nil {
				return err
			}
			if v["active"] == true {
				active = append(active, v)
			} else if len(past) < 30 {
				past = append(past, v)
			}
		}
		return c.JSON(M{"active": active, "past": past, "allergens": reachAllergens})
	})
	rt.staff("POST /substitutions", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("ingredientId", valid.Int(), "subName", valid.String().Trim().MinMsg(1, "Say what it is swapped for").Max(80),
			"addsAllergens", valid.Array(valid.Enum(reachAllergens...)).Max(9).Default([]any{}), "note", valid.String().Trim().Max(300).Default(""),
			"untilDay", safetyDayField("Pick a valid date").Nullable().Optional()))
		if err != nil {
			return err
		}
		ing, err := c.One(`SELECT id, name FROM ingredients WHERE id = ?`, b["ingredientId"])
		if err != nil {
			return err
		}
		if ing == nil {
			return bad("Pick the ingredient that ran out")
		}
		today := opsToday(c)
		until := b["untilDay"]
		if until != nil && str(until) != "" && str(until) < today {
			return bad("That date is in the past")
		}
		existing, err := c.All(`SELECT * FROM substitutions WHERE ingredient_id = ?`, ing["id"])
		if err != nil {
			return err
		}
		for _, x := range existing {
			if backlineSubActive(x, today) {
				return conflict(str(ing["name"]) + " already has a swap. End it first.")
			}
		}
		set := map[string]bool{}
		adds := []string{}
		xs, _ := b["addsAllergens"].([]any)
		for _, x := range xs {
			if s := str(x); !set[s] {
				set[s] = true
				adds = append(adds, s)
			}
		}
		sort.Slice(adds, func(i, j int) bool { return sectionCmp(adds[i], adds[j]) < 0 })
		subName := str(b["subName"])
		r, err := c.Run(`INSERT INTO substitutions (ingredient_id, sub_name, adds_allergens, note, until_day, created_by, at) VALUES (?,?,?,?,?,?,?)`,
			ing["id"], subName, crewpathJSON(adds), b["note"], until, c.U.ID, store.Now())
		if err != nil {
			return err
		}
		x, err := c.One(`SELECT * FROM substitutions WHERE id = ?`, r.LastID)
		if err != nil {
			return err
		}
		v, err := c.backlineSubView(x, today)
		if err != nil {
			return err
		}
		name := str(ing["name"])
		if err := c.Audit("kitchen.substitution", name+" → "+subName); err != nil {
			return err
		}
		body := fmt.Sprintf("%s is out; we are using %s.", name, subName)
		if v["warn"] == true {
			names := []string{}
			for _, d := range v["dishes"].([]M) {
				if len(d["newAllergens"].([]string)) > 0 {
					names = append(names, str(d["name"]))
				}
			}
			body += " Allergens change on " + strings.Join(names, ", ") + "."
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Swap: " + name, "body": body, "tag": fmt.Sprintf("sub-%d", i64(ing["id"])),
			"url": "/substitutions"}, 0)
		c.Notify("menu")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /substitutions/{id}/end", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.One(`SELECT * FROM substitutions WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		if truthy(x["ended_at"]) {
			return conflict("It already ended")
		}
		if _, err := c.Run(`UPDATE substitutions SET ended_at = ?, ended_by = ? WHERE id = ?`, store.Now(), c.U.ID, x["id"]); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ================= utility meter readings ================= */
	rt.staff("GET /meters", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM utility_meters ORDER BY active DESC, kind, name, id`)
		if err != nil {
			return err
		}
		meters := []M{}
		spikes := 0
		var perDay int64
		for _, m := range rows {
			v, err := c.backlineMeterView(m)
			if err != nil {
				return err
			}
			meters = append(meters, v)
			if v["spike"] == true {
				spikes++
			}
			if l, ok := v["last"].(M); ok {
				perDay += roundJS(float64(l["costCents"].(int64)) / float64(l["days"].(int64)))
			}
		}
		return c.JSON(M{"meters": meters, "spikes": spikes, "costPerDayCents": perDay})
	})
	rt.staff("POST /meters", "manager", func(c *C) error {
		b, err := c.Body(backlineMeterSchema())
		if err != nil {
			return err
		}
		act := 0
		if b["active"] == true {
			act = 1
		}
		r, err := c.Run(`INSERT INTO utility_meters (name, kind, unit, cost_per_unit_cents, active, at) VALUES (?,?,?,?,?,?)`, b["name"], b["kind"], b["unit"], f64(b["costPerUnitCents"]), act, store.Now())
		if err != nil {
			return err
		}
		c.Notify("meters")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /meters/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.backlineMeter(id)
		if err != nil {
			return err
		}
		b, err := c.Body(backlineMeterSchema())
		if err != nil {
			return err
		}
		act := 0
		if b["active"] == true {
			act = 1
		}
		if _, err := c.Run(`UPDATE utility_meters SET name = ?, kind = ?, unit = ?, cost_per_unit_cents = ?, active = ? WHERE id = ?`, b["name"], b["kind"], b["unit"], f64(b["costPerUnitCents"]), act, m["id"]); err != nil {
			return err
		}
		c.Notify("meters")
		return c.OK()
	})
	rt.staff("POST /meters/{id}/readings", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.backlineMeter(id)
		if err != nil {
			return err
		}
		if !truthy(m["active"]) {
			return conflict("That meter is off")
		}
		b, err := c.Body(valid.Ordered("day", safetyDayField("Pick the day"), "value", valid.Number().Min(0).Max(1_000_000_000)))
		if err != nil {
			return err
		}
		day, value := str(b["day"]), f64(b["value"])
		if day > opsToday(c) {
			return bad("That day has not happened yet")
		}
		before, err := c.One(`SELECT day, value FROM meter_readings WHERE meter_id = ? AND day < ? ORDER BY day DESC LIMIT 1`, m["id"], day)
		if err != nil {
			return err
		}
		after, err := c.One(`SELECT day, value FROM meter_readings WHERE meter_id = ? AND day > ? ORDER BY day LIMIT 1`, m["id"], day)
		if err != nil {
			return err
		}
		if before != nil && value < f64(before["value"]) {
			return bad(fmt.Sprintf("That is lower than the %s reading (%s)", str(before["day"]), fmtJSNum(f64(before["value"]))))
		}
		if after != nil && value > f64(after["value"]) {
			return bad(fmt.Sprintf("That is higher than the %s reading (%s)", str(after["day"]), fmtJSNum(f64(after["value"]))))
		}
		if _, err := c.Run(`INSERT INTO meter_readings (meter_id, day, value, user_id, at) VALUES (?,?,?,?,?) ON CONFLICT(meter_id, day) DO UPDATE SET value = excluded.value, user_id = excluded.user_id, at = excluded.at`,
			m["id"], day, value, c.U.ID, store.Now()); err != nil {
			return err
		}
		c.Notify("meters")
		v, err := c.backlineMeterView(m)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("DELETE /meter-readings/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT * FROM meter_readings WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`DELETE FROM meter_readings WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		c.Notify("meters")
		return c.OK()
	})

	/* ================= supplier contracts ================= */
	rt.staff("GET /supplier-contracts", "manager", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT * FROM supplier_contracts ORDER BY ends_on, id`)
		if err != nil {
			return err
		}
		list := []M{}
		var over int64
		expiring := 0
		for _, k := range rows {
			v, err := c.backlineContractView(k, today)
			if err != nil {
				return err
			}
			list = append(list, v)
			over += v["overCents"].(int64)
			if v["status"] == "expiring" {
				expiring++
			}
		}
		order := map[string]int{"expiring": 0, "active": 1, "upcoming": 2, "ended": 3}
		sort.SliceStable(list, func(i, j int) bool {
			a, b := list[i], list[j]
			if oa, ob := order[str(a["status"])], order[str(b["status"])]; oa != ob {
				return oa < ob
			}
			if x := sectionCmp(str(a["endsOn"]), str(b["endsOn"])); x != 0 {
				return x < 0
			}
			return i64(a["id"]) < i64(b["id"])
		})
		return c.JSON(M{"contracts": list, "expiring": expiring, "overCents": over})
	})
	rt.staff("POST /supplier-contracts", "manager", func(c *C) error {
		b, err := c.Body(backlineContractSchema())
		if err != nil {
			return err
		}
		if err := c.backlineCheckContract(b); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO supplier_contracts (supplier_id, title, starts_on, ends_on, notice_days, note, created_by, at) VALUES (?,?,?,?,?,?,?,?)`,
			b["supplierId"], b["title"], b["startsOn"], b["endsOn"], b["noticeDays"], b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.backlineSavePrices(r.LastID, b); err != nil {
			return err
		}
		if err := c.Audit("supplier.contract", fmt.Sprintf("%s until %s", str(b["title"]), str(b["endsOn"]))); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /supplier-contracts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		k, err := c.backlineContract(id)
		if err != nil {
			return err
		}
		b, err := c.Body(backlineContractSchema())
		if err != nil {
			return err
		}
		if err := c.backlineCheckContract(b); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE supplier_contracts SET supplier_id = ?, title = ?, starts_on = ?, ends_on = ?, notice_days = ?, note = ? WHERE id = ?`,
			b["supplierId"], b["title"], b["startsOn"], b["endsOn"], b["noticeDays"], b["note"], k["id"]); err != nil {
			return err
		}
		if err := c.backlineSavePrices(k["id"], b); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.OK()
	})
	rt.staff("DELETE /supplier-contracts/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		k, err := c.backlineContract(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM contract_prices WHERE contract_id = ?`, k["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM supplier_contracts WHERE id = ?`, k["id"]); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.OK()
	})
	a.G["contractSweep"] = func(c *C, args ...any) (any, error) { return c.backlineContractSweep() }
	a.every("contract expiry sweep", time.Hour, func(c *C) error { _, err := c.backlineContractSweep(); return err })
}
