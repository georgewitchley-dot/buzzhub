package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of counter.js (round 26): auto-gratuity for big parties, card surcharge, age checks for alcohol,
// chargeback tracker, settings change history (with undo), tax-exempt orders, round-up donations,
// health inspection practice runs, receipt footer and staff meals.
// (The surcharge and tax-exempt rules are applied in the pay route in core_routes.go; the
// inspection checklist defaults are seeded by migrations/0006_counter.sql.)

func init() { modules = append(modules, (*App).registerCounter) }

var (
	counterDayRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	counterMonthRE = regexp.MustCompile(`^\d{4}-\d{2}$`)
)

// counterStringify is JSON.stringify (no HTML escaping, no trailing newline).
func counterStringify(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return string(bytes.TrimRight(buf.Bytes(), "\n"))
}

// counterParsed is {...x, items: JSON.parse(x.items)}.
func counterParsed(rows []store.Row) []store.Row {
	for _, x := range rows {
		var v any
		if json.Unmarshal([]byte(str(x["items"])), &v) == nil {
			x["items"] = v
		}
	}
	return rows
}

// counterRange is range(req.query, back): from/to days, defaulting to the last back+1 days.
func (c *C) counterRange(back int) (string, string) {
	today := officeToday(c)
	to := c.Q("to")
	if !counterDayRE.MatchString(to) {
		to = today
	}
	from := c.Q("from")
	if !counterDayRE.MatchString(from) {
		from = addDays(to, -back)
	}
	return from, to
}

// counterRecordSettings is recordSettings(user, before, body): a history row for each changed key
// (in schema key order), then keep only the newest 2000.
func (c *C) counterRecordSettings(before map[string]string, body valid.M, keys []string) error {
	var uid, uname any
	if c.U != nil {
		uid, uname = c.U.ID, c.U.Name
	}
	for _, k := range keys {
		nv := settingString(body[k])
		ov, has := before[k]
		if has && ov == nv {
			continue
		}
		var old any
		if has {
			old = ov
		}
		if _, err := c.Run(`INSERT INTO settings_history (key, old_value, new_value, user_id, user_name) VALUES (?,?,?,?,?)`, k, old, nv, uid, uname); err != nil {
			return err
		}
	}
	_, err := c.Run(`DELETE FROM settings_history WHERE id NOT IN (SELECT id FROM settings_history ORDER BY id DESC LIMIT 2000)`)
	return err
}

// counterPartyOf is the party size for an order: its guest, or the guest seated at its table.
func (c *C) counterPartyOf(o store.Row) (int64, error) {
	if truthy(o["guest_id"]) {
		g, err := c.One(`SELECT party_size FROM guests WHERE id = ?`, o["guest_id"])
		if err != nil {
			return 0, err
		}
		if g != nil && truthy(g["party_size"]) {
			return i64(g["party_size"]), nil
		}
	}
	if truthy(o["table_id"]) {
		g, err := c.One(`SELECT g.party_size FROM tables t JOIN guests g ON g.id = t.guest_id WHERE t.id = ?`, o["table_id"])
		if err != nil {
			return 0, err
		}
		if g != nil && truthy(g["party_size"]) {
			return i64(g["party_size"]), nil
		}
	}
	return 0, nil
}

func (c *C) counterCustomerCert(customerID any) (string, error) {
	if !truthy(customerID) {
		return "", nil
	}
	r, err := c.One(`SELECT tax_exempt_cert FROM customers WHERE id = ?`, customerID)
	if err != nil || r == nil {
		return "", err
	}
	return str(r["tax_exempt_cert"]), nil
}

func (c *C) counterAgeList() (M, error) {
	min := f64(c.S()["age_min"])
	if min == 0 {
		min = 21
	}
	items, err := c.All(`SELECT a.item_id "itemId", m.name FROM age_items a JOIN menu_items m ON m.id = a.item_id ORDER BY m.name`)
	if err != nil {
		return nil, err
	}
	return M{"minAge": min, "items": items}, nil
}

func (c *C) counterChargebackAlerts() (int, error) {
	soon := addDays(officeToday(c), 3)
	due, err := c.All(`SELECT * FROM chargebacks WHERE status = 'open' AND alerted = 0 AND deadline <= ? ORDER BY deadline`, soon)
	if err != nil || len(due) == 0 {
		return 0, err
	}
	body := ""
	for i, x := range due {
		if i > 0 {
			body += "\n"
		}
		body += fmt.Sprintf("%s, %s, reply by %s", str(x["reason"]), officeFmt(i64(x["amount_cents"])), str(x["deadline"]))
	}
	c.alertOwners(c.S()["business_name"]+": chargeback reply due", body, "chargeback")
	for _, x := range due {
		if _, err := c.Run(`UPDATE chargebacks SET alerted = 1 WHERE id = ?`, x["id"]); err != nil {
			return 0, err
		}
	}
	return len(due), nil
}

func (c *C) counterMealPolicy() (int64, int64) {
	s := c.S()
	return int64(f64(s["staff_meal_allowance_cents"])), int64(f64(s["staff_meal_discount_pct"]))
}

func (c *C) counterMealUsed(uid any, day string) (int64, error) {
	return c.N(`SELECT COALESCE(SUM(covered_cents),0) c FROM staff_meals WHERE user_id = ? AND day = ?`, uid, day)
}

func (a *App) registerCounter(rt *router) {
	a.every("chargeback alerts", time.Hour, func(c *C) error { _, err := c.counterChargebackAlerts(); return err })
	a.G["chargebackAlerts"] = func(c *C, args ...any) (any, error) { return c.counterChargebackAlerts() }

	/* ---------- order extras for the register (auto-gratuity, surcharge, tax-exempt, age items) ---------- */
	rt.staff("GET /counter/orders/{id}", "staff", func(c *C) error {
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
		s := c.S()
		party, err := c.counterPartyOf(o)
		if err != nil {
			return err
		}
		gratParty, gratPct := f64(s["auto_grat_party"]), f64(s["auto_grat_pct"])
		base := i64(o["subtotal_cents"]) - i64(o["discount_cents"])
		gratOn := gratParty > 0 && gratPct > 0 && float64(party) >= gratParty
		surPct := f64(s["card_surcharge_pct"])
		ageRows, err := c.All(`SELECT DISTINCT oi.name FROM order_items oi JOIN age_items a ON a.item_id = oi.item_id WHERE oi.order_id = ? ORDER BY oi.name`, o["id"])
		if err != nil {
			return err
		}
		age := []any{}
		for _, r := range ageRows {
			age = append(age, r["name"])
		}
		checked, err := c.One(`SELECT result FROM age_checks WHERE order_id = ? ORDER BY id DESC LIMIT 1`, o["id"])
		if err != nil {
			return err
		}
		var cert any = orNil(o["tax_exempt_cert"])
		if cert == nil {
			cc, err := c.counterCustomerCert(o["customer_id"])
			if err != nil {
				return err
			}
			cert = orNil(cc)
		}
		var gp any = 0
		var gc int64
		if gratOn {
			gp, gc = gratPct, roundJS(float64(base)*gratPct/100)
		}
		var sc int64
		if surPct > 0 {
			tax := i64(o["tax_cents"])
			if truthy(o["tax_exempt"]) {
				tax = 0
			}
			sc = roundJS(float64(base+tax) * surPct / 100)
		}
		ageMin := f64(s["age_min"])
		if ageMin == 0 {
			ageMin = 21
		}
		var ac any
		if checked != nil {
			ac = orNil(checked["result"])
		}
		var roundup any
		if s["roundup_enabled"] == "1" {
			cause := s["roundup_cause"]
			if cause == "" {
				cause = "charity"
			}
			roundup = M{"cause": cause}
		}
		return c.JSON(M{"partySize": party, "autoGratPct": gp, "autoGratCents": gc, "surchargePct": surPct, "surchargeCents": sc,
			"taxExempt": truthy(o["tax_exempt"]), "cert": cert, "ageItems": age, "ageMin": ageMin, "ageChecked": ac, "roundup": roundup})
	})

	/* ---------- tax-exempt orders and customers ---------- */
	rt.staff("POST /counter/orders/{id}/tax-exempt", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("exempt", valid.Bool(), "cert", officeOpt(60)))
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
		if st := str(o["status"]); st == "paid" || st == "void" || truthy(o["prepaid"]) {
			return conflict("Order already closed")
		}
		if err := c.assertOpenOrder(o); err != nil { // round 62: closed months
			return err
		}
		exempt := b["exempt"] == true
		cert := str(b["cert"])
		if exempt && cert == "" {
			if cert, err = c.counterCustomerCert(o["customer_id"]); err != nil {
				return err
			}
		}
		if exempt && cert == "" {
			return bad("Enter the tax-exempt certificate number")
		}
		var tax int64
		if !exempt {
			tax = roundJS(float64(i64(o["subtotal_cents"])-i64(o["discount_cents"])) * f64(c.S()["tax_rate"]) / 100)
		}
		total := i64(o["subtotal_cents"]) - i64(o["discount_cents"]) + tax + i64(o["fee_cents"])
		flag, certV := 0, any(nil)
		if exempt {
			flag, certV = 1, cert
		}
		if _, err := c.Run(`UPDATE orders SET tax_exempt = ?, tax_exempt_cert = ?, tax_cents = ?, total_cents = ? WHERE id = ?`, flag, certV, tax, total, id); err != nil {
			return err
		}
		what := "taxed"
		if exempt {
			what = "exempt (" + cert + ")"
		}
		if err := c.Audit("order.tax_exempt", fmt.Sprintf("#%v %s", o["number"], what)); err != nil {
			return err
		}
		c.Notify("orders")
		return c.JSON(M{"ok": true, "taxCents": tax, "totalCents": total})
	})
	rt.staff("PUT /counter/customers/{id}/tax-exempt", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("cert", valid.String().Trim().Max(60)))
		if err != nil {
			return err
		}
		cu, err := c.One(`SELECT id, name FROM customers WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if cu == nil {
			return notFound("Not found")
		}
		cert := orNil(b["cert"])
		if _, err := c.Run(`UPDATE customers SET tax_exempt_cert = ? WHERE id = ?`, cert, id); err != nil {
			return err
		}
		label := str(b["cert"])
		if label == "" {
			label = "removed"
		}
		if err := c.Audit("customer.tax_exempt", fmt.Sprintf("%s: %s", str(cu["name"]), label)); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "cert": cert})
	})

	/* ---------- age checks ---------- */
	rt.staff("GET /counter/age-items", "staff", func(c *C) error {
		l, err := c.counterAgeList()
		if err != nil {
			return err
		}
		return c.JSON(l)
	})
	rt.staff("PUT /counter/age-items", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("itemIds", valid.Array(valid.Int().Positive()).Max(500)))
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM age_items`); err != nil {
			return err
		}
		ids, _ := b["itemIds"].([]any)
		for _, i := range ids {
			if _, err := c.Run(`INSERT OR IGNORE INTO age_items (item_id) SELECT id FROM menu_items WHERE id = ?`, i); err != nil {
				return err
			}
		}
		if err := c.Audit("age.items", fmt.Sprintf("%d items", len(ids))); err != nil {
			return err
		}
		l, err := c.counterAgeList()
		if err != nil {
			return err
		}
		return c.JSON(l)
	})
	rt.staff("POST /counter/age-checks", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("orderId", valid.Int().Positive().Optional(), "items", valid.String().Trim().Min(1).Max(200), "result", valid.Enum("passed", "refused"),
			"method", valid.Enum("id", "over_age").Default("id"), "note", officeOpt(200)))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO age_checks (order_id, items, result, method, note, user_id) VALUES (?,?,?,?,?,?)`, b["orderId"], b["items"], b["result"], b["method"], orNil(b["note"]), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("age.check", fmt.Sprintf("%s: %s", str(b["result"]), str(b["items"]))); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("GET /counter/age-checks", "manager", func(c *C) error {
		from, to := c.counterRange(29)
		list, err := c.All(`SELECT c.id, c.order_id, c.items, c.result, c.method, c.note, c.at, u.name user_name FROM age_checks c LEFT JOIN users u ON u.id = c.user_id WHERE substr(c.at,1,10) >= ? AND substr(c.at,1,10) <= ? ORDER BY c.id DESC LIMIT 300`, from, to)
		if err != nil {
			return err
		}
		refused := 0
		for _, x := range list {
			if str(x["result"]) == "refused" {
				refused++
			}
		}
		return c.JSON(M{"from": from, "to": to, "list": list, "refused": refused})
	})

	/* ---------- chargebacks ---------- */
	cbPairs := func() []any {
		return []any{"orderNumber", valid.Int().Positive().Nullable().Optional(), "amountCents", valid.Int().Min(1).Max(10_000_000), "reason", valid.String().Trim().Min(1).Max(120),
			"deadline", valid.String().RegexMsg(counterDayRE.String(), "Pick the response deadline"), "notes", officeOpt(600)}
	}
	cbStatus := []string{"open", "submitted", "won", "lost", "accepted"}
	cbRow := func(c *C, id int64) (store.Row, error) {
		r, err := c.One(`SELECT * FROM chargebacks WHERE id = ?`, id)
		if err != nil {
			return nil, err
		}
		if r == nil {
			return nil, notFound("Not found")
		}
		return r, nil
	}
	rt.staff("GET /counter/chargebacks", "manager", func(c *C) error {
		list, err := c.All(`SELECT * FROM chargebacks ORDER BY CASE WHEN status IN ('open','submitted') THEN 0 ELSE 1 END, deadline, id DESC LIMIT 300`)
		if err != nil {
			return err
		}
		soon := addDays(officeToday(c), 3)
		var openCount, dueSoon int
		var openCents, lostCents int64
		for _, x := range list {
			st := str(x["status"])
			if st == "open" || st == "submitted" {
				openCount++
				openCents += i64(x["amount_cents"])
			}
			if st == "open" && str(x["deadline"]) <= soon {
				dueSoon++
			}
			if st == "lost" || st == "accepted" {
				lostCents += i64(x["amount_cents"])
			}
		}
		return c.JSON(M{"list": list, "openCount": openCount, "openCents": openCents, "dueSoon": dueSoon, "lostCents": lostCents})
	})
	rt.staff("POST /counter/chargebacks", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(cbPairs()...))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO chargebacks (order_number, amount_cents, reason, deadline, notes, created_by) VALUES (?,?,?,?,?,?)`, b["orderNumber"], b["amountCents"], b["reason"], b["deadline"], orNil(b["notes"]), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("chargeback.add", fmt.Sprintf("%s %s", str(b["reason"]), officeFmt(i64(b["amountCents"])))); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /counter/chargebacks/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered(append(cbPairs(), "status", valid.Enum(cbStatus...))...).Partial())
		if err != nil {
			return err
		}
		r, err := cbRow(c, id)
		if err != nil {
			return err
		}
		pick := func(k, col string) any {
			if v, ok := b[k]; ok {
				return v
			}
			return r[col]
		}
		notes := r["notes"]
		if v, ok := b["notes"]; ok {
			notes = orNil(v)
		}
		deadline := pick("deadline", "deadline")
		status := pick("status", "status")
		if _, err := c.Run(`UPDATE chargebacks SET order_number=?, amount_cents=?, reason=?, deadline=?, notes=?, status=?, alerted = CASE WHEN ? <> deadline THEN 0 ELSE alerted END, updated_at=? WHERE id=?`,
			pick("orderNumber", "order_number"), pick("amountCents", "amount_cents"), pick("reason", "reason"), deadline, notes, status, deadline, store.Now(), id); err != nil {
			return err
		}
		if err := c.Audit("chargeback.update", fmt.Sprintf("%s: %s", str(r["reason"]), str(status))); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /counter/chargebacks/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := cbRow(c, id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM chargebacks WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		if err := c.Audit("chargeback.delete", str(r["reason"])); err != nil {
			return err
		}
		return c.OK()
	})

	/* ---------- settings change history ---------- */
	rt.staff("GET /counter/settings-history", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, key, old_value, new_value, user_name, undo_of, at FROM settings_history ORDER BY id DESC LIMIT 200`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /counter/settings-history/{id}/undo", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT * FROM settings_history WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		if r["old_value"] == nil {
			return conflict("That setting had no earlier value")
		}
		key := str(r["key"])
		cur, has := c.S()[key]
		if !has {
			cur = "undefined"
		}
		if r["new_value"] == nil || cur != str(r["new_value"]) {
			return conflict("That setting has changed again since. Undo the newer change first.")
		}
		old := str(r["old_value"])
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{key: old}); err != nil {
			return err
		}
		c.Refresh()
		if _, err := c.Run(`INSERT INTO settings_history (key, old_value, new_value, user_id, user_name, undo_of) VALUES (?,?,?,?,?,?)`, key, r["new_value"], old, c.U.ID, c.U.Name, r["id"]); err != nil {
			return err
		}
		if err := c.Audit("settings.undo", key); err != nil {
			return err
		}
		c.Emit("all", "settings", c.settingsOut())
		return c.JSON(M{"ok": true, "key": key, "value": old})
	})

	/* ---------- round-up donations ---------- */
	rt.staff("POST /counter/donations", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("orderId", valid.Int().Positive().Optional(), "amountCents", valid.Int().Min(1).Max(10000)))
		if err != nil {
			return err
		}
		s := c.S()
		if s["roundup_enabled"] != "1" {
			return conflict("Round-up is turned off")
		}
		cause := s["roundup_cause"]
		if cause == "" {
			cause = "charity"
		}
		r, err := c.Run(`INSERT INTO donations (order_id, amount_cents, cause, user_id, month) VALUES (?,?,?,?,?)`, b["orderId"], b["amountCents"], cause, c.U.ID, officeToday(c)[:7])
		if err != nil {
			return err
		}
		if err := c.Audit("donation.add", fmt.Sprintf("%s for %s", officeFmt(i64(b["amountCents"])), cause)); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("GET /counter/donations", "manager", func(c *C) error {
		month := c.Q("month")
		if !counterMonthRE.MatchString(month) {
			month = officeToday(c)[:7]
		}
		list, err := c.All(`SELECT d.id, d.order_id, d.amount_cents, d.cause, d.at, u.name user_name FROM donations d LEFT JOIN users u ON u.id = d.user_id WHERE d.month = ? ORDER BY d.id DESC`, month)
		if err != nil {
			return err
		}
		byCause, err := c.All(`SELECT cause, COUNT(*) n, SUM(amount_cents) cents FROM donations WHERE month = ? GROUP BY cause ORDER BY cents DESC`, month)
		if err != nil {
			return err
		}
		var total int64
		for _, x := range list {
			total += i64(x["amount_cents"])
		}
		count := len(list)
		if len(list) > 300 {
			list = list[:300]
		}
		return c.JSON(M{"month": month, "count": count, "totalCents": total, "byCause": byCause, "list": list})
	})

	/* ---------- health inspection practice ---------- */
	rt.staff("GET /counter/inspection/items", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, area, text FROM inspection_items WHERE active = 1 ORDER BY sort, id`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /counter/inspection/items", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("area", valid.String().Trim().Min(1).Max(40), "text", valid.String().Trim().Min(1).Max(200)))
		if err != nil {
			return err
		}
		sort, err := c.N(`SELECT COALESCE(MAX(sort),0) + 1 n FROM inspection_items`)
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO inspection_items (area, text, sort) VALUES (?,?,?)`, b["area"], b["text"], sort)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("DELETE /counter/inspection/items/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.Run(`UPDATE inspection_items SET active = 0 WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return notFound("Not found")
		}
		return c.OK()
	})
	rt.staff("POST /counter/inspections", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(
			"answers", valid.Array(valid.Ordered("itemId", valid.Int().Positive(), "result", valid.Enum("pass", "fail", "na"), "note", officeOpt(200))).Min(1).Max(300),
			"notes", officeOpt(600)))
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT id, area, text FROM inspection_items`)
		if err != nil {
			return err
		}
		items := map[int64]store.Row{}
		for _, x := range rows {
			items[i64(x["id"])] = x
		}
		answers, _ := b["answers"].([]any)
		passes, fails := 0, 0
		for _, a := range answers {
			m := a.(valid.M)
			if _, ok := items[i64(m["itemId"])]; !ok {
				return bad("That checklist item is gone. Reload the list.")
			}
		}
		for _, a := range answers {
			switch str(a.(valid.M)["result"]) {
			case "pass":
				passes++
			case "fail":
				fails++
			}
		}
		nas := len(answers) - passes - fails
		score := int64(100)
		if passes+fails > 0 {
			score = roundJS(float64(passes) / float64(passes+fails) * 100)
		}
		ins, err := c.Run(`INSERT INTO inspections (user_id, user_name, score_pct, passes, fails, nas, notes) VALUES (?,?,?,?,?,?,?)`, c.U.ID, c.U.Name, score, passes, fails, nas, orNil(b["notes"]))
		if err != nil {
			return err
		}
		for _, a := range answers {
			m := a.(valid.M)
			it := items[i64(m["itemId"])]
			if _, err := c.Run(`INSERT INTO inspection_answers (inspection_id, item_id, area, text, result, note) VALUES (?,?,?,?,?,?)`, ins.LastID, m["itemId"], it["area"], it["text"], m["result"], orNil(m["note"])); err != nil {
				return err
			}
		}
		if err := c.Audit("inspection.run", fmt.Sprintf("%d%% (%d to fix)", score, fails)); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": ins.LastID, "scorePct": score, "fails": fails})
	})
	rt.staff("GET /counter/inspections", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, user_name, score_pct, passes, fails, nas, notes, at FROM inspections ORDER BY id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("GET /counter/inspections/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT id, user_name, score_pct, passes, fails, nas, notes, at FROM inspections WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		ans, err := c.All(`SELECT item_id, area, text, result, note FROM inspection_answers WHERE inspection_id = ? ORDER BY id`, r["id"])
		if err != nil {
			return err
		}
		r["answers"] = ans
		return c.JSON(r)
	})

	/* ---------- staff meals ---------- */
	rt.staff("GET /counter/meals/mine", "staff", func(c *C) error {
		day := officeToday(c)
		allow, disc := c.counterMealPolicy()
		used, err := c.counterMealUsed(c.U.ID, day)
		if err != nil {
			return err
		}
		list, err := c.All(`SELECT id, items, value_cents, covered_cents, charged_cents, at FROM staff_meals WHERE user_id = ? AND day = ? ORDER BY id`, c.U.ID, day)
		if err != nil {
			return err
		}
		left := allow - used
		if left < 0 {
			left = 0
		}
		return c.JSON(M{"allowanceCents": allow, "discountPct": disc, "usedCents": used, "leftCents": left, "list": counterParsed(list)})
	})
	rt.staff("POST /counter/meals", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered(
			"userId", valid.Int().Positive().Optional(),
			"items", valid.Array(valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "cents", valid.Int().Min(0).Max(100000), "qty", valid.Int().Min(1).Max(20).Default(1))).Min(1).Max(30)))
		if err != nil {
			return err
		}
		uid := c.U.ID
		if v, ok := b["userId"]; ok {
			uid = i64(v)
		}
		if uid != c.U.ID && !officeIsMgr(c) {
			return forbidden("Only a manager can log a meal for someone else")
		}
		who, err := c.One(`SELECT id, name FROM users WHERE id = ? AND active = 1`, uid)
		if err != nil {
			return err
		}
		if who == nil {
			return notFound("Not found")
		}
		day := officeToday(c)
		allow, disc := c.counterMealPolicy()
		items, _ := b["items"].([]any)
		var value int64
		stored := []any{}
		for _, x := range items {
			m := x.(valid.M)
			value += i64(m["cents"]) * i64(m["qty"])
			stored = append(stored, counterItem{m["name"], m["cents"], m["qty"]})
		}
		used, err := c.counterMealUsed(uid, day)
		if err != nil {
			return err
		}
		left := allow - used
		if left < 0 {
			left = 0
		}
		covered := value
		if left < covered {
			covered = left
		}
		charged := roundJS(float64(value-covered) * float64(100-disc) / 100)
		r, err := c.Run(`INSERT INTO staff_meals (user_id, day, items, value_cents, covered_cents, charged_cents, logged_by) VALUES (?,?,?,?,?,?,?)`, uid, day, counterStringify(stored), value, covered, charged, c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("meal.log", fmt.Sprintf("%s: %s, pays %s", str(who["name"]), officeFmt(value), officeFmt(charged))); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": r.LastID, "valueCents": value, "coveredCents": covered, "chargedCents": charged, "allowanceLeftCents": left - covered})
	})
	rt.staff("GET /counter/meals", "manager", func(c *C) error {
		from, to := c.counterRange(6)
		list, err := c.All(`SELECT m.id, m.user_id, u.name, m.day, m.items, m.value_cents, m.covered_cents, m.charged_cents, m.at FROM staff_meals m LEFT JOIN users u ON u.id = m.user_id WHERE m.day >= ? AND m.day <= ? ORDER BY m.id DESC LIMIT 500`, from, to)
		if err != nil {
			return err
		}
		counterParsed(list)
		type person struct {
			id                     int64
			name                   any
			meals                  int
			value, covered, charge int64
		}
		by := map[int64]*person{}
		order := []*person{}
		for _, x := range list {
			uid := i64(x["user_id"])
			p := by[uid]
			if p == nil {
				p = &person{id: uid, name: x["name"]}
				by[uid] = p
				order = append(order, p)
			}
			p.meals++
			p.value += i64(x["value_cents"])
			p.covered += i64(x["covered_cents"])
			p.charge += i64(x["charged_cents"])
		}
		sort.SliceStable(order, func(i, j int) bool {
			if order[i].value != order[j].value {
				return order[i].value > order[j].value
			}
			return order[i].id < order[j].id
		})
		people := []M{}
		var tv, tc, tch int64
		for _, p := range order {
			people = append(people, M{"userId": p.id, "name": p.name, "meals": p.meals, "valueCents": p.value, "coveredCents": p.covered, "chargedCents": p.charge})
			tv += p.value
			tc += p.covered
			tch += p.charge
		}
		return c.JSON(M{"from": from, "to": to, "list": list, "people": people, "totals": M{"meals": len(list), "valueCents": tv, "coveredCents": tc, "chargedCents": tch}})
	})
}

// counterItem keeps JSON.stringify's key order (name, cents, qty) for a staff meal line.
type counterItem struct {
	Name  any `json:"name"`
	Cents any `json:"cents"`
	Qty   any `json:"qty"`
}
