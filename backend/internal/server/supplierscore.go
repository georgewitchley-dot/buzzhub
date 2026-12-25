package server

// Port of supplierscore.js (round 59): the supplier scorecard (GET /suppliers/scorecard), a supplier's answer to a price
// question recorded as agreed prices on the existing supplier contracts (backline: supplier_contracts / contract_prices;
// GET /suppliers/price-questions, POST /suppliers/price-questions/{id}/answer), and deliveries charged above an agreed
// price flagged on the receive answer (back.go calls the overContractAnswer hook) and in Needs you (autopilot.go).
// Columns for the answer: migrations/0078.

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

func init() { modules = append(modules, (*App).registerSupplierScore) }

const (
	supplierscoreNote     = "Late deliveries are not counted: no order in this period has an expected delivery date."
	supplierscoreLateNote = "An order is late when it was received after its expected delivery date. Orders without an expected date are never late."
	supplierscoreOverDays = 7
	supplierscoreEPS      = 0.0001
)

func supplierscoreTS(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") }

func supplierscoreUSD(c float64) string { return "$" + dollars(roundJS(c)) }

func supplierscorePctWord(p float64) string {
	if roundJS(p) >= 1 {
		return fmt.Sprintf("%d%%", roundJS(p))
	}
	return "less than 1%"
}

/* ================= scorecard ================= */

func (c *C) supplierScorecard(days int) (M, error) {
	since := supplierscoreTS(time.Now().Add(-time.Duration(days) * 24 * time.Hour))
	rows, err := c.All(`SELECT p.id po_id, p.supplier_id, s.name, p.expected_on, p.received_at, l.qty, COALESCE(l.received_qty, l.qty) got, l.cost_cents
    FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN po_lines l ON l.po_id = p.id
    WHERE p.status = 'received' AND p.received_at COLLATE "C" >= ? AND l.qty > 0 ORDER BY p.supplier_id, p.id, l.id`, since)
	if err != nil {
		return nil, err
	}
	type sup struct {
		id                int64
		name              string
		orders, short     map[int64]bool
		late              map[int64]bool
		lines, shortLines int
		shortCents        float64
	}
	var order []*sup
	byID := map[int64]*sup{}
	lateCounted := false
	for _, r := range rows {
		id := i64(r["supplier_id"])
		s := byID[id]
		if s == nil {
			s = &sup{id: id, name: str(r["name"]), orders: map[int64]bool{}, short: map[int64]bool{}, late: map[int64]bool{}}
			byID[id] = s
			order = append(order, s)
		}
		po := i64(r["po_id"])
		s.orders[po] = true
		s.lines++
		// round 60: received (local day) after the expected day
		if exp := str(r["expected_on"]); exp != "" {
			lateCounted = true
			if rec := str(r["received_at"]); !s.late[po] && rec != "" && officeLocalDay(c, rec) > exp {
				s.late[po] = true
			}
		}
		qty, got := f64(r["qty"]), f64(r["got"])
		if got < qty-supplierscoreEPS {
			s.short[po] = true
			s.shortLines++
			s.shortCents += (qty - got) * f64(r["cost_cents"])
		}
	}
	creep, err := c.priceCreep(days)
	if err != nil {
		return nil, err
	}
	creepBy := map[int64]M{}
	for _, s := range creep["suppliers"].([]M) {
		creepBy[i64(s["supplierId"])] = s
	}
	out := []M{}
	for _, s := range order {
		orders, shortOrders := len(s.orders), len(s.short)
		var avg any
		upCount, compared := int64(0), int64(0)
		if cr, ok := creepBy[s.id]; ok {
			avg, upCount, compared = cr["avgPct"], i64(cr["upCount"]), i64(cr["compared"])
		}
		shortPen := roundJS(float64(shortOrders*100) / float64(orders) / 2)
		if shortPen > 50 {
			shortPen = 50
		}
		pricePen := int64(0)
		if avg != nil && f64(avg) > 0 {
			pricePen = roundJS(f64(avg) * 3)
			if pricePen > 50 {
				pricePen = 50
			}
		}
		lateOrders := len(s.late)
		latePen := roundJS(float64(lateOrders*200) / float64(orders))
		if latePen > 30 {
			latePen = 30
		}
		score := 100 - shortPen - pricePen - latePen
		if score < 0 {
			score = 0
		}
		reasons := []string{}
		if shortOrders > 0 {
			word := "deliveries"
			if orders == 1 {
				word = "delivery"
			}
			reasons = append(reasons, fmt.Sprintf("%d of %d %s short", shortOrders, orders, word))
		}
		if lateOrders > 0 {
			word := "orders"
			if orders == 1 {
				word = "order"
			}
			reasons = append(reasons, fmt.Sprintf("%d of %d %s came late", lateOrders, orders, word))
		}
		if avg != nil && f64(avg) > 0 {
			items := ""
			if upCount > 0 {
				items = fmt.Sprintf(" (%d item%s)", upCount, map[bool]string{true: "", false: "s"}[upCount == 1])
			}
			reasons = append(reasons, "prices up "+supplierscorePctWord(f64(avg))+items)
		}
		if len(reasons) == 0 {
			none := "no short deliveries"
			if lateCounted {
				none = "no short or late deliveries"
			}
			if avg != nil && f64(avg) < 0 {
				reasons = append(reasons, none+", prices down "+supplierscorePctWord(-f64(avg)))
			} else {
				reasons = append(reasons, none+" and no price rises")
			}
		}
		shown := make([]string, len(reasons))
		copy(shown, reasons)
		shown[0] = strings.ToUpper(shown[0][:1]) + shown[0][1:]
		rs := make([]any, len(reasons))
		for i, x := range reasons {
			rs[i] = x
		}
		out = append(out, M{"supplierId": s.id, "name": s.name, "orders": orders, "lines": s.lines, "shortOrders": shortOrders, "shortLines": s.shortLines,
			"shortPct": round1(float64(s.shortLines*100) / float64(s.lines)), "shortCents": roundJS(s.shortCents), "avgPct": avg, "upCount": upCount, "compared": compared,
			"lateOrders": lateOrders, "latePct": round1(float64(lateOrders*100) / float64(orders)),
			"score": score, "reasons": rs, "text": fmt.Sprintf("%s: %d out of 100. %s.", s.name, score, strings.Join(shown, ", "))})
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if i64(a["score"]) != i64(b["score"]) {
			return i64(a["score"]) < i64(b["score"])
		}
		if str(a["name"]) != str(b["name"]) {
			return str(a["name"]) < str(b["name"])
		}
		return i64(a["supplierId"]) < i64(b["supplierId"])
	})
	note := supplierscoreNote
	if lateCounted {
		note = supplierscoreLateNote
	}
	return M{"days": days, "lateCounted": lateCounted, "note": note, "suppliers": out}, nil
}

/* ================= over the agreed price ================= */

// supplierscoreOver lists the lines of one received order paid above an agreed contract price for that day.
func (c *C) supplierscoreOver(poID any) ([]M, error) {
	out := []M{}
	po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ?`, poID)
	if err != nil || po == nil || str(po["status"]) != "received" || str(po["received_at"]) == "" {
		return out, err
	}
	day := officeLocalDay(c, str(po["received_at"]))
	prows, err := c.All(`SELECT p.ingredient_id, p.cents, c.id cid, c.title, c.ends_on FROM contract_prices p JOIN supplier_contracts c ON c.id = p.contract_id
    WHERE c.supplier_id = ? AND c.starts_on COLLATE "C" <= ? AND c.ends_on COLLATE "C" >= ? ORDER BY p.cents, c.id`, po["supplier_id"], day, day)
	if err != nil {
		return nil, err
	}
	agreed := map[int64]store.Row{}
	for _, p := range prows {
		if _, ok := agreed[i64(p["ingredient_id"])]; !ok {
			agreed[i64(p["ingredient_id"])] = p
		}
	}
	if len(agreed) == 0 {
		return out, nil
	}
	lines, err := c.All(`SELECT l.*, g.name, g.unit FROM po_lines l LEFT JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id`, po["id"])
	if err != nil {
		return nil, err
	}
	for _, l := range lines {
		a, ok := agreed[i64(l["ingredient_id"])]
		qty := l["received_qty"]
		if qty == nil {
			qty = l["qty"]
		}
		paid, ag := f64(l["cost_cents"]), f64(a["cents"])
		if !ok || !(f64(qty) > 0) || paid <= ag+0.5 {
			continue
		}
		name := "?"
		if truthy(l["name"]) {
			name = str(l["name"])
		}
		unit := ""
		if u := str(l["unit"]); u != "" {
			unit = " / " + u
		}
		until := str(a["ends_on"])
		out = append(out, M{"lineId": l["id"], "ingredientId": l["ingredient_id"], "ingredient": name, "unit": str(l["unit"]), "qty": f64(qty), "paidCents": paid, "agreedCents": ag,
			"overCents": roundJS((paid - ag) * f64(qty)), "contractId": a["cid"], "contract": a["title"], "until": until,
			"text": fmt.Sprintf("%s: charged %s%s, agreed %s%s until %s.", name, supplierscoreUSD(paid), unit, supplierscoreUSD(ag), unit, priceQuestionDay(until))})
	}
	return out, nil
}

func supplierscoreOverText(list []M) string {
	var total int64
	texts := make([]string, len(list))
	for i, o := range list {
		total += i64(o["overCents"])
		texts[i] = str(o["text"])
	}
	head := fmt.Sprintf("%d items cost", len(list))
	if len(list) == 1 {
		head = "1 item costs"
	}
	return fmt.Sprintf("%s more than the agreed price, %s extra on this delivery. %s", head, supplierscoreUSD(float64(total)), strings.Join(texts, " "))
}

// supplierscoreOverRecent: orders received in the last 7 days with a line over the agreed price (Needs you).
func (c *C) supplierscoreOverRecent() ([]M, error) {
	rows, err := c.All(`SELECT p.id, p.supplier_id, s.name FROM purchase_orders p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.status = 'received' AND p.received_at COLLATE "C" >= ? ORDER BY p.received_at COLLATE "C", p.id`,
		supplierscoreTS(time.Now().Add(-supplierscoreOverDays*24*time.Hour)))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, p := range rows {
		list, err := c.supplierscoreOver(p["id"])
		if err != nil {
			return nil, err
		}
		if len(list) == 0 {
			continue
		}
		var total int64
		for _, o := range list {
			total += i64(o["overCents"])
		}
		name := "A supplier"
		if truthy(p["name"]) {
			name = str(p["name"])
		}
		out = append(out, M{"poId": i64(p["id"]), "supplierId": p["supplier_id"], "supplier": name, "count": len(list), "overCents": total, "text": supplierscoreOverText(list)})
	}
	return out, nil
}

/* ================= the supplier's answer ================= */

type supplierscoreAgreed struct {
	IngredientID int64   `json:"ingredientId"`
	AgreedCents  float64 `json:"agreedCents"`
	Until        string  `json:"until"`
	ContractID   int64   `json:"contractId"`
}

func (c *C) supplierscoreQuestionView(q store.Row) (M, error) {
	supName := "?"
	if s, err := c.Val(`SELECT name FROM suppliers WHERE id = ?`, q["supplier_id"]); err != nil {
		return nil, err
	} else if truthy(s) {
		supName = str(s)
	}
	var agreed []supplierscoreAgreed
	if raw := str(q["agreed"]); raw != "" {
		_ = json.Unmarshal([]byte(raw), &agreed)
	}
	prices := []M{}
	for _, p := range agreed {
		g, err := c.One(`SELECT name, unit FROM ingredients WHERE id = ?`, p.IngredientID)
		if err != nil {
			return nil, err
		}
		name, unit := "?", ""
		if g != nil {
			if truthy(g["name"]) {
				name = str(g["name"])
			}
			unit = str(g["unit"])
		}
		prices = append(prices, M{"ingredientId": p.IngredientID, "name": name, "unit": unit, "agreedCents": p.AgreedCents, "until": p.Until, "contractId": p.ContractID})
	}
	by, err := c.crewpathName(q["answered_by"])
	if err != nil {
		return nil, err
	}
	return M{"id": q["id"], "supplierId": q["supplier_id"], "supplier": supName, "askedOn": q["asked_on"], "to": q["to_email"], "subject": q["subject"], "body": q["body"], "items": q["items"],
		"answered": str(q["answered_on"]) != "", "answer": orNil(q["answer"]), "answeredOn": orNil(q["answered_on"]), "answeredBy": by, "prices": prices}, nil
}

func (a *App) registerSupplierScore(rt *router) {
	a.G["overContractAnswer"] = func(c *C, args ...any) (any, error) {
		list, err := c.supplierscoreOver(args[0])
		if err != nil || len(list) == 0 {
			return nil, err
		}
		return M{"overContract": list, "overContractText": supplierscoreOverText(list)}, nil
	}

	rt.staff("GET /suppliers/scorecard", "manager", func(c *C) error {
		d := math.Floor(plusNumber(c.Q("days")))
		if math.IsNaN(d) || math.IsInf(d, 0) || d <= 0 {
			d = 90
		}
		d = math.Min(365, math.Max(30, d))
		v, err := c.supplierScorecard(int(d))
		if err != nil {
			return err
		}
		return c.JSON(v)
	})

	rt.staff("GET /suppliers/price-questions", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM supplier_price_questions ORDER BY id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		list := []M{}
		open := 0
		for _, q := range rows {
			v, err := c.supplierscoreQuestionView(q)
			if err != nil {
				return err
			}
			if v["answered"] != true {
				open++
			}
			list = append(list, v)
		}
		return c.JSON(M{"questions": list, "open": open})
	})

	answerSchema := valid.Ordered("answer", valid.String().Trim().MinMsg(1, "Write down what they said").Max(2000),
		"prices", valid.Array(valid.Ordered("ingredientId", valid.Int(), "agreedCents", valid.Number().Min(0).Max(10_000_000), "until", valid.String().Nullable().Optional())).Max(50).Default([]any{}))
	rt.staff("POST /suppliers/price-questions/{id}/answer", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		q, err := c.One(`SELECT * FROM supplier_price_questions WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if q == nil {
			return notFound("Not found")
		}
		b, err := c.Body(answerSchema)
		if err != nil {
			return err
		}
		if str(q["answered_on"]) != "" {
			return conflict("Their answer is already recorded. Change the agreed prices on the Supplier contracts page.")
		}
		today := opsToday(c)
		raw := b["prices"].([]any)
		seen := map[int64]bool{}
		for _, x := range raw {
			g := i64(x.(map[string]any)["ingredientId"])
			if seen[g] {
				return bad("Each item once")
			}
			seen[g] = true
		}
		for _, x := range raw {
			n, err := c.N(`SELECT COUNT(*) FROM ingredients WHERE id = ?`, x.(map[string]any)["ingredientId"])
			if err != nil {
				return err
			}
			if n == 0 {
				return bad("Pick items from your ingredients")
			}
		}
		prices := []*supplierscoreAgreed{}
		for _, x := range raw {
			p := x.(map[string]any)
			until := str(p["until"])
			if until != "" && !backbarValidDay(until) {
				return bad("Pick a valid date")
			}
			if until != "" && until <= today {
				return bad("The agreed price has to last past today")
			}
			if until == "" {
				until = addDays(today, 365)
			}
			prices = append(prices, &supplierscoreAgreed{IngredientID: i64(p["ingredientId"]), AgreedCents: f64(p["agreedCents"]), Until: until})
		}
		supName := "The supplier"
		if s, err := c.Val(`SELECT name FROM suppliers WHERE id = ?`, q["supplier_id"]); err != nil {
			return err
		} else if truthy(s) {
			supName = str(s)
		}
		title := "Agreed prices (asked " + priceQuestionDay(str(q["asked_on"])) + ")"
		answer := str(b["answer"])
		note := answer
		if u := []rune(note); len(u) > 500 {
			note = string(u[:500])
		}
		untils := []string{}
		seenU := map[string]bool{}
		for _, p := range prices {
			if !seenU[p.Until] {
				seenU[p.Until] = true
				untils = append(untils, p.Until)
			}
		}
		sort.Strings(untils)
		contracts := []M{}
		for _, until := range untils {
			r, err := c.Run(`INSERT INTO supplier_contracts (supplier_id, title, starts_on, ends_on, notice_days, note, created_by, at) VALUES (?,?,?,?,?,?,?,?)`,
				q["supplier_id"], title, today, until, 14, note, c.U.ID, store.Now())
			if err != nil {
				return err
			}
			n := 0
			for _, p := range prices {
				if p.Until != until {
					continue
				}
				if _, err := c.Run(`INSERT INTO contract_prices (contract_id, ingredient_id, cents) VALUES (?,?,?)`, r.LastID, p.IngredientID, p.AgreedCents); err != nil {
					return err
				}
				p.ContractID = r.LastID
				n++
			}
			contracts = append(contracts, M{"id": r.LastID, "title": title, "endsOn": until, "count": n})
		}
		plain := make([]supplierscoreAgreed, len(prices))
		for i, p := range prices {
			plain[i] = *p
		}
		js, _ := json.Marshal(plain)
		if _, err := c.Run(`UPDATE supplier_price_questions SET answer = ?, answered_on = ?, answered_by = ?, answered_at = ?, agreed = ? WHERE id = ?`,
			answer, today, c.U.ID, store.Now(), string(js), q["id"]); err != nil {
			return err
		}
		n := len(prices)
		detail := supName + ": answer recorded"
		if n > 0 {
			detail += fmt.Sprintf(", %d agreed price%s", n, map[bool]string{true: "", false: "s"}[n == 1])
		}
		if err := c.Audit("supplier.price_answer", detail); err != nil {
			return err
		}
		c.Notify("purchasing")
		text := "Saved."
		if n > 0 {
			verb := "s are"
			if n == 1 {
				verb = " is"
			}
			cs := "s"
			if len(contracts) == 1 {
				cs = ""
			}
			text = fmt.Sprintf("Saved. %d agreed price%s now on %s's contract%s. A delivery charged more than that is flagged.", n, verb, supName, cs)
		}
		q2, err := c.Get(`SELECT * FROM supplier_price_questions WHERE id = ?`, q["id"])
		if err != nil {
			return err
		}
		v, err := c.supplierscoreQuestionView(q2)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "question": v, "contracts": contracts, "text": text})
	})
}
