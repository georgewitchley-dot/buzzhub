package server

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of guestdesk.js (round 35): house accounts (business tabs with a limit, payments and a monthly statement),
// today's waitlist and bookings checked against the guest watch list, check-back reminders after food is ready, and a
// "tell me if a time opens" waitlist for full booking days. (The tables are created by migrations/0015_round35.sql.)

func init() {
	modules = append(modules, (*App).registerGuestDesk)
	afterModules = append(afterModules, (*App).guestdeskWrapBookingCancel)
}

var guestdeskMonthRE = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

const guestdeskTimeRE = `^([01]\d|2[0-3]):[0-5]\d$`

func guestdeskMoney(c int64) string { return fmt.Sprintf("$%.2f", float64(c)/100) }

func guestdeskNextMonth(m string) string {
	var y, mo int
	fmt.Sscanf(m, "%d-%d", &y, &mo)
	if mo == 12 {
		return fmt.Sprintf("%d-01", y+1)
	}
	return fmt.Sprintf("%d-%02d", y, mo+1)
}

// guestdeskJSString is String(v || def) for a JSON body value.
func guestdeskJSString(v any, def string) string {
	if !truthy(v) {
		return def
	}
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return fmtJSNum(x)
	case bool:
		return "true"
	case []any:
		parts := []string{}
		for _, e := range x {
			if e == nil {
				parts = append(parts, "")
			} else {
				parts = append(parts, guestdeskJSString(e, ""))
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// guestdeskQStr is String(req.query[name] || def): a repeated parameter is an array, joined with commas.
func guestdeskQStr(c *C, name, def string) string {
	v := c.R.URL.Query()[name]
	if len(v) == 0 || (len(v) == 1 && v[0] == "") {
		return def
	}
	return strings.Join(v, ",")
}

func (c *C) guestdeskNames() (map[int64]string, error) {
	rows, err := c.All(`SELECT id, name FROM users`)
	if err != nil {
		return nil, err
	}
	out := map[int64]string{}
	for _, u := range rows {
		out[i64(u["id"])] = str(u["name"])
	}
	return out, nil
}

/* ---------- house accounts ---------- */

func (c *C) guestdeskBalance(id any, before string) (int64, error) {
	q := ``
	args := []any{id}
	if before != "" {
		q = ` AND at < ?`
		args = append(args, before)
	}
	ch, err := c.Val(`SELECT COALESCE(SUM(amount_cents),0) s FROM account_charges WHERE account_id = ?`+q, args...)
	if err != nil {
		return 0, err
	}
	pd, err := c.Val(`SELECT COALESCE(SUM(amount_cents),0) s FROM account_payments WHERE account_id = ?`+q, args...)
	if err != nil {
		return 0, err
	}
	return i64(ch) - i64(pd), nil
}

func (c *C) guestdeskAccountView(a store.Row) (M, error) {
	bal, err := c.guestdeskBalance(a["id"], "")
	if err != nil {
		return nil, err
	}
	last, err := c.Val(`SELECT MAX(at) at FROM account_charges WHERE account_id = ?`, a["id"])
	if err != nil {
		return nil, err
	}
	lastPay, err := c.Val(`SELECT MAX(at) at FROM account_payments WHERE account_id = ?`, a["id"])
	if err != nil {
		return nil, err
	}
	limit := i64(a["limit_cents"])
	var avail any
	if limit > 0 {
		avail = max(0, limit-bal)
	}
	return M{"id": a["id"], "name": a["name"], "contact": a["contact"], "email": a["email"], "phone": a["phone"], "limitCents": limit, "active": truthy(a["active"]), "note": a["note"],
		"balanceCents": bal, "availableCents": avail, "overLimit": limit > 0 && bal > limit, "lastChargeAt": orNil(last), "lastPaymentAt": orNil(lastPay)}, nil
}

func (c *C) guestdeskAccount(id int64) (store.Row, error) {
	a, err := c.One(`SELECT * FROM house_accounts WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, notFound("Not found")
	}
	return a, nil
}

func (c *C) guestdeskAccountOut(id any) error {
	a, err := c.guestdeskAccount(i64(id))
	if err != nil {
		return err
	}
	v, err := c.guestdeskAccountView(a)
	if err != nil {
		return err
	}
	return c.JSON(v)
}

// guestdeskAcctSchema is acctSchema; partial=true is acctSchema.partial().extend({ active }). zod 4 keeps a field's
// .default() inside .partial(), so only name (which has no default) and active can be left out.
func guestdeskAcctSchema(partial bool) *valid.ObjectS {
	name := valid.String().Trim().MinMsg(1, "Give the account a name").Max(80)
	contact := valid.String().Trim().Max(80)
	email := valid.String().Trim().Lower().Max(120).Email("Email looks wrong").Or(valid.Literal(""))
	phone := valid.String().Trim().Max(20).RegexMsg(`^[+\d\s()-]*$`, "Phone looks wrong")
	limit := valid.Int().Min(0).Max(10_000_000)
	note := valid.String().Trim().Max(300)
	if partial {
		// an update only changes the fields it sends
		return valid.Ordered("name", name.Optional(), "contact", contact.Optional(), "email", email.Optional(), "phone", phone.Optional(),
			"limitCents", limit.Optional(), "note", note.Optional(), "active", valid.Bool().Optional())
	}
	return valid.Ordered("name", name, "contact", contact.Default(""), "email", email.Default(""), "phone", phone.Default(""),
		"limitCents", limit.Default(0), "note", note.Default(""))
}

func (c *C) guestdeskNameTaken(name any, except any) (bool, error) {
	r, err := c.One(`SELECT 1 x FROM house_accounts WHERE lower(name) = lower(?) AND id != ?`, name, except)
	return r != nil, err
}

/* ---------- check-backs ---------- */

func (c *C) guestdeskCBMinutes() float64 {
	n, ok := huddleJSNumber(c.S()["checkback_minutes"])
	if !ok || math.IsNaN(n) {
		return 0
	}
	return n
}

// guestdeskCheckbackSync is h.checkbackSync: table orders whose food came out in the last 3 hours each get one
// check-back, due N minutes after ready.
func (c *C) guestdeskCheckbackSync() error {
	n := c.guestdeskCBMinutes()
	if n == 0 {
		return nil
	}
	since := ledgerSQLAt(nowMs() - 3*3600_000)
	rows, err := c.All(`SELECT o.id, o.ready_at, o.created_by, t.server_id FROM orders o JOIN tables t ON t.id = o.table_id WHERE o.ready_at IS NOT NULL AND o.ready_at COLLATE "C" >= ? AND o.status != 'void' AND NOT EXISTS (SELECT 1 FROM checkbacks c WHERE c.order_id = o.id) ORDER BY o.id`, since)
	if err != nil {
		return err
	}
	for _, r := range rows {
		var uid any
		if truthy(r["server_id"]) {
			uid = r["server_id"]
		} else if truthy(r["created_by"]) {
			uid = r["created_by"]
		}
		ready := str(r["ready_at"])
		if _, err := c.Run(`INSERT INTO checkbacks (order_id, user_id, ready_at, due_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, r["id"], uid, ready, ledgerSQLAt(opsMs(ready)+int64(n*60_000))); err != nil {
			return err
		}
	}
	return nil
}

func (c *C) guestdeskCheckbackSweep() error {
	if err := c.guestdeskCheckbackSync(); err != nil {
		return err
	}
	due, err := c.All(`SELECT c.*, o.number, t.label FROM checkbacks c JOIN orders o ON o.id = c.order_id LEFT JOIN tables t ON t.id = o.table_id WHERE c.done_at IS NULL AND c.pushed_at IS NULL AND c.due_at <= ? AND c.due_at >= ? ORDER BY c.due_at`,
		store.Now(), ledgerSQLAt(nowMs()-3*3600_000))
	if err != nil {
		return err
	}
	for _, x := range due {
		if _, err := c.Run(`UPDATE checkbacks SET pushed_at = ? WHERE order_id = ?`, store.Now(), x["order_id"]); err != nil {
			return err
		}
		if truthy(x["user_id"]) {
			label := str(x["label"])
			if label == "" {
				label = "#" + str(x["number"])
			}
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Check back: " + label, "body": "Food has been out a couple of minutes. Ask how everything is.",
				"tag": fmt.Sprintf("checkback-%d", i64(x["order_id"])), "url": "/checkbacks"}, i64(x["user_id"]))
		}
	}
	if len(due) > 0 {
		c.Notify("checkbacks")
	}
	return nil
}

func guestdeskCBView(x store.Row, who map[int64]string, now int64) M {
	due := opsMs(str(x["due_at"]))
	return M{"orderId": x["order_id"], "number": x["number"], "table": str(x["label"]), "userId": orNil(x["user_id"]), "server": who[i64(x["user_id"])], "readyAt": x["ready_at"],
		"dueAt": x["due_at"], "due": due <= now, "overdueMinutes": max(0, int64(math.Floor(float64(now-due)/60000))), "pushed": truthy(x["pushed_at"]), "doneAt": orNil(x["done_at"])}
}

/* ---------- booking wishes ---------- */

func guestdeskWishView(w store.Row, withCustomer bool) M {
	v := M{"id": w["id"], "day": w["day"], "from": w["from_time"], "to": w["to_time"], "partySize": w["party_size"], "status": w["status"], "slot": orNil(w["slot"]),
		"createdAt": w["created_at"], "notifiedAt": orNil(w["notified_at"])}
	if withCustomer {
		v["customer"], v["email"], v["phone"] = w["name"], w["email"], str(w["phone"])
	}
	return v
}

// guestdeskOpenIn is openIn(day, from, to): the first bookable slot with room in that window (nil when none).
func (c *C) guestdeskOpenIn(day, from, to string) (M, error) {
	slots, err := c.slotsFor(day)
	if err != nil {
		return nil, err
	}
	for _, s := range slots {
		t := str(s["time"])
		if i64(s["left"]) > 0 && t >= from && t <= to {
			return s, nil
		}
	}
	return nil, nil
}

// guestdeskWishSweep is h.wishSweep: expire past wishes and tell each waiting customer when a time opens.
func (c *C) guestdeskWishSweep() error {
	today := opsToday(c)
	if _, err := c.Run(`UPDATE booking_wishes SET status = 'expired' WHERE status = 'active' AND day < ?`, today); err != nil {
		return err
	}
	s := c.S()
	rows, err := c.All(`SELECT * FROM booking_wishes WHERE status = 'active' ORDER BY id`)
	if err != nil {
		return err
	}
	for _, w := range rows {
		slot, err := c.guestdeskOpenIn(str(w["day"]), str(w["from_time"]), str(w["to_time"]))
		if err != nil {
			return err
		}
		if slot == nil {
			continue
		}
		t := str(slot["time"])
		if _, err := c.Run(`UPDATE booking_wishes SET status = 'notified', slot = ?, notified_at = ? WHERE id = ?`, t, store.Now(), w["id"]); err != nil {
			return err
		}
		cu, err := c.One(`SELECT * FROM customers WHERE id = ?`, w["customer_id"])
		if err != nil {
			return err
		}
		msg := fmt.Sprintf("A table opened on %s at %s. Book it before someone else does.", str(w["day"]), t)
		biz := s["business_name"]
		c.a.pushToCustomer(c.Ctx, c.Tx, i64(w["customer_id"]), M{"title": biz + ": a time opened", "body": msg, "tag": fmt.Sprintf("wish-%d", i64(w["id"])), "url": "/account"})
		if cu != nil && truthy(cu["email"]) && emailEnabled() {
			em := emailMsg{Kind: "waitlist-opening", Slug: c.Slug(), BusinessName: biz, Subject: "A time opened at " + biz, Message: msg, Button: "Book now"}
			to := str(cu["email"])
			c.Tx.AfterCommit(func() { go func() { _, _ = emailGuest(to, em) }() })
		}
	}
	return nil
}

// guestdeskWrapBookingCancel: a cancellation frees a slot, so the waiting list is checked right away instead of on
// the next sweep.
func (a *App) guestdeskWrapBookingCancel() {
	prev := a.G["onBookingCancel"]
	a.G["onBookingCancel"] = func(c *C, args ...any) (any, error) {
		var r any
		if prev != nil {
			var err error
			if r, err = prev(c, args...); err != nil {
				return nil, err
			}
		}
		_ = c.Tx.Savepoint(c.Ctx, func() error { return c.guestdeskWishSweep() })
		return r, nil
	}
}

func (a *App) registerGuestDesk(rt *router) {
	a.G["checkbackSync"] = func(c *C, args ...any) (any, error) { return nil, c.guestdeskCheckbackSync() }
	a.G["checkbackSweep"] = func(c *C, args ...any) (any, error) { return nil, c.guestdeskCheckbackSweep() }
	a.G["wishSweep"] = func(c *C, args ...any) (any, error) { return nil, c.guestdeskWishSweep() }
	a.every("check-backs", 30*time.Second, func(c *C) error { return c.guestdeskCheckbackSweep() })
	a.every("booking wishes", 60*time.Second, func(c *C) error { return c.guestdeskWishSweep() })

	/* ================= house accounts ================= */
	rt.staff("GET /house-accounts", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM house_accounts ORDER BY active DESC, name COLLATE NOCASE, id`)
		if err != nil {
			return err
		}
		list := []M{}
		var owed int64
		for _, a := range rows {
			v, err := c.guestdeskAccountView(a)
			if err != nil {
				return err
			}
			owed += max(0, i64(v["balanceCents"]))
			list = append(list, v)
		}
		return c.JSON(M{"list": list, "owedCents": owed})
	})
	rt.staff("POST /house-accounts", "manager", func(c *C) error {
		b, err := c.Body(guestdeskAcctSchema(false))
		if err != nil {
			return err
		}
		taken, err := c.guestdeskNameTaken(b["name"], 0)
		if err != nil {
			return err
		}
		if taken {
			return conflict("An account with that name already exists")
		}
		r, err := c.Run(`INSERT INTO house_accounts (name, contact, email, phone, limit_cents, note, created_at) VALUES (?,?,?,?,?,?,?)`, b["name"], b["contact"], b["email"], b["phone"], b["limitCents"], b["note"], store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("account.create", str(b["name"])); err != nil {
			return err
		}
		c.Notify("accounts")
		return c.guestdeskAccountOut(r.LastID)
	})
	rt.staff("PUT /house-accounts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		a, err := c.guestdeskAccount(id)
		if err != nil {
			return err
		}
		b, err := c.Body(guestdeskAcctSchema(true))
		if err != nil {
			return err
		}
		if v, ok := b["name"]; ok {
			taken, err := c.guestdeskNameTaken(v, a["id"])
			if err != nil {
				return err
			}
			if taken {
				return conflict("An account with that name already exists")
			}
		}
		pick := func(k, col string) any {
			if v, ok := b[k]; ok && v != nil {
				return v
			}
			return a[col]
		}
		active := a["active"]
		if v, ok := b["active"]; ok {
			active = 0
			if v == true {
				active = 1
			}
		}
		name := pick("name", "name")
		if _, err := c.Run(`UPDATE house_accounts SET name=?, contact=?, email=?, phone=?, limit_cents=?, note=?, active=? WHERE id=?`, name, pick("contact", "contact"), pick("email", "email"),
			pick("phone", "phone"), pick("limitCents", "limit_cents"), pick("note", "note"), active, a["id"]); err != nil {
			return err
		}
		if err := c.Audit("account.update", str(name)); err != nil {
			return err
		}
		c.Notify("accounts")
		return c.guestdeskAccountOut(a["id"])
	})
	// Statement for one month (YYYY-MM in local time): opening balance, every charge and payment, closing balance.
	rt.staff("GET /house-accounts/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		a, err := c.guestdeskAccount(id)
		if err != nil {
			return err
		}
		month := guestdeskQStr(c, "month", opsToday(c)[:7])
		if !guestdeskMonthRE.MatchString(month) {
			return bad("Use a month like 2026-05")
		}
		tz := opsTZ(c)
		start, _ := opsDayBounds(month+"-01", tz)
		end, _ := opsDayBounds(guestdeskNextMonth(month)+"-01", tz)
		who, err := c.guestdeskNames()
		if err != nil {
			return err
		}
		opening, err := c.guestdeskBalance(a["id"], start)
		if err != nil {
			return err
		}
		crows, err := c.All(`SELECT c.*, o.number FROM account_charges c LEFT JOIN orders o ON o.id = c.order_id WHERE c.account_id = ? AND c.at >= ? AND c.at < ? ORDER BY c.at, c.id`, a["id"], start, end)
		if err != nil {
			return err
		}
		charges := []M{}
		var charged, paid int64
		for _, x := range crows {
			charged += i64(x["amount_cents"])
			charges = append(charges, M{"id": x["id"], "orderId": x["order_id"], "number": x["number"], "amountCents": x["amount_cents"], "note": x["note"], "at": x["at"],
				"day": sideworkLocalDateOf(x["at"], tz), "by": who[i64(x["by_user"])]})
		}
		prows, err := c.All(`SELECT * FROM account_payments WHERE account_id = ? AND at >= ? AND at < ? ORDER BY at, id`, a["id"], start, end)
		if err != nil {
			return err
		}
		payments := []M{}
		for _, p := range prows {
			paid += i64(p["amount_cents"])
			payments = append(payments, M{"id": p["id"], "amountCents": p["amount_cents"], "method": p["method"], "reference": p["reference"], "at": p["at"],
				"day": sideworkLocalDateOf(p["at"], tz), "by": who[i64(p["by_user"])]})
		}
		view, err := c.guestdeskAccountView(a)
		if err != nil {
			return err
		}
		return c.JSON(M{"account": view, "month": month, "business": c.safetyBiz(), "openingCents": opening, "chargedCents": charged, "paidCents": paid,
			"closingCents": opening + charged - paid, "charges": charges, "payments": payments})
	})
	// Put an open order on the account: the order closes as paid with method "account" and the account balance goes up.
	rt.staff("POST /house-accounts/{id}/charge", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		a, err := c.guestdeskAccount(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("orderId", valid.Int().Positive(), "tipCents", valid.Int().Min(0).Max(1_000_000).Default(0), "note", valid.String().Trim().Max(120).Default("")))
		if err != nil {
			return err
		}
		if !truthy(a["active"]) {
			return conflict("That account is closed")
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ?`, b["orderId"])
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Unknown order")
		}
		if st := str(o["status"]); st == "paid" || st == "void" || truthy(o["paid_at"]) {
			return conflict("Order already closed")
		}
		if truthy(o["prepaid"]) {
			return conflict("This order was already paid online")
		}
		reload := func() error {
			var err error
			o, err = c.Get(`SELECT * FROM orders WHERE id = ?`, o["id"])
			return err
		}
		if truthy(o["tax_exempt"]) && truthy(o["tax_cents"]) {
			if _, err := c.Run(`UPDATE orders SET tax_cents = 0 WHERE id = ?`, o["id"]); err != nil {
				return err
			}
			if err := reload(); err != nil {
				return err
			}
		}
		// no card surcharge on an account charge; drop any left from an earlier card attempt
		if truthy(o["surcharge_cents"]) {
			if _, err := c.Run(`UPDATE orders SET fee_cents = COALESCE(fee_cents,0) - ?, surcharge_cents = 0 WHERE id = ?`, o["surcharge_cents"], o["id"]); err != nil {
				return err
			}
			if err := reload(); err != nil {
				return err
			}
		}
		tip := i64(b["tipCents"])
		owed := dueOf(o) + tip
		bal, err := c.guestdeskBalance(a["id"], "")
		if err != nil {
			return err
		}
		limit := i64(a["limit_cents"])
		if limit > 0 && bal+owed > limit {
			return conflict(fmt.Sprintf("That would put %s over its limit by %s", str(a["name"]), guestdeskMoney(bal+owed-limit)))
		}
		total := i64(o["subtotal_cents"]) - i64(o["discount_cents"]) + i64(o["tax_cents"]) + i64(o["fee_cents"]) + tip
		st := str(o["status"])
		stillCooking := st == "sent" || st == "open" || st == "held"
		at := store.Now()
		newSt, prepaid := "paid", 0
		if stillCooking {
			newSt, prepaid = st, 1
			if st == "held" {
				newSt = "sent"
			}
		}
		method := "account"
		if truthy(o["gift_cents"]) {
			method = "account+gift"
		}
		if _, err := c.Run(`UPDATE orders SET status=?, prepaid=?, tip_cents=?, total_cents=?, payment_method=?, paid_at=?, sent_at=COALESCE(sent_at, ?) WHERE id=?`, newSt, prepaid, tip, total, method, at, at, o["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO account_charges (account_id, order_id, amount_cents, note, at, by_user) VALUES (?,?,?,?,?,?)`, a["id"], o["id"], owed, b["note"], at, c.U.ID); err != nil {
			return err
		}
		if truthy(o["guest_id"]) && str(o["source"]) != "guest" {
			if _, err := c.Run(`UPDATE guests SET status='done', closed_at=? WHERE id=? AND kind='order' AND status IN ('waiting','buzzed','acknowledged')`, at, o["guest_id"]); err != nil {
				return err
			}
			if err := c.pushGuest(i64(o["guest_id"])); err != nil {
				return err
			}
		}
		if err := c.Audit("order.pay", fmt.Sprintf("#%s account %s %.2f", str(o["number"]), str(a["name"]), float64(total)/100)); err != nil {
			return err
		}
		if err := c.watchBigTicket("order", total, fmt.Sprintf("Order #%v", o["number"])); err != nil {
			return err
		}
		c.Notify("orders")
		c.Notify("guests")
		c.Notify("accounts")
		a2, err := c.guestdeskAccount(i64(a["id"]))
		if err != nil {
			return err
		}
		view, err := c.guestdeskAccountView(a2)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "totalCents": owed, "account": view})
	})
	rt.staff("POST /house-accounts/{id}/payments", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		a, err := c.guestdeskAccount(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("amountCents", valid.Int().MinMsg(1, "Enter the amount").Max(10_000_000), "method", valid.Enum("cash", "card", "check", "transfer"),
			"reference", valid.String().Trim().Max(60).Default("")))
		if err != nil {
			return err
		}
		amt := i64(b["amountCents"])
		r, err := c.Run(`INSERT INTO account_payments (account_id, amount_cents, method, reference, at, by_user) VALUES (?,?,?,?,?,?)`, a["id"], amt, b["method"], b["reference"], store.Now(), c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("account.payment", fmt.Sprintf("%s %s %s", str(a["name"]), guestdeskMoney(amt), str(b["method"]))); err != nil {
			return err
		}
		c.Notify("accounts")
		view, err := c.guestdeskAccountView(a)
		if err != nil {
			return err
		}
		return c.JSON(M{"id": r.LastID, "account": view})
	})
	rt.staff("DELETE /house-accounts/payments/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM account_payments WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`DELETE FROM account_payments WHERE id = ?`, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("account.payment.delete", fmt.Sprintf("#%d %s", i64(p["account_id"]), guestdeskMoney(i64(p["amount_cents"])))); err != nil {
			return err
		}
		c.Notify("accounts")
		return c.OK()
	})
	rt.staff("POST /house-accounts/{id}/send", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		a, err := c.guestdeskAccount(id)
		if err != nil {
			return err
		}
		var month any
		if m, ok := c.Raw().(map[string]any); ok {
			month = m["month"]
		}
		mo := guestdeskJSString(month, opsToday(c)[:7])
		if !guestdeskMonthRE.MatchString(mo) {
			return bad("Use a month like 2026-05")
		}
		if str(a["email"]) == "" {
			return conflict("Add an email to this account first")
		}
		if !emailEnabled() {
			return conflict("Email is not set up on this server")
		}
		bal, err := c.guestdeskBalance(a["id"], "")
		if err != nil {
			return err
		}
		biz := c.safetyBiz()
		who := str(a["contact"])
		if who == "" {
			who = str(a["name"])
		}
		if _, err := emailGuest(str(a["email"]), emailMsg{Kind: "statement", Slug: c.Slug(), BusinessName: biz, Subject: fmt.Sprintf("%s statement for %s", biz, mo),
			Message: fmt.Sprintf("Hello %s, your house account balance is %s. Thank you for your business.", who, guestdeskMoney(bal)), Button: "Statement"}); err != nil {
			return err
		}
		if err := c.Audit("account.statement", fmt.Sprintf("%s %s", str(a["name"]), mo)); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= watch list: today's bookings and waitlist ================= */
	rt.staff("GET /watch/today", "staff", func(c *C) error {
		today := opsToday(c)
		out := []M{}
		guests, err := c.All(`SELECT id, name, phone, party_size, created_at FROM guests WHERE kind = 'table' AND status IN ('waiting','buzzed','acknowledged') ORDER BY id`)
		if err != nil {
			return err
		}
		for _, g := range guests {
			ms, err := c.officeWatchCheck(str(g["name"]), str(g["phone"]), "")
			if err != nil {
				return err
			}
			for _, m := range ms {
				out = append(out, M{"kind": "waitlist", "id": g["id"], "name": g["name"], "partySize": g["party_size"], "when": g["created_at"], "watchId": m["id"], "level": m["level"], "reason": m["reason"]})
			}
		}
		bks, err := c.All(`SELECT b.id, b.start_local, b.party_size, c.name, c.phone, c.email FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE substr(b.start_local,1,10) = ? AND b.status IN ('booked','checked_in') ORDER BY b.start_local COLLATE "C", b.id`, today)
		if err != nil {
			return err
		}
		for _, bk := range bks {
			ms, err := c.officeWatchCheck(str(bk["name"]), str(bk["phone"]), str(bk["email"]))
			if err != nil {
				return err
			}
			for _, m := range ms {
				out = append(out, M{"kind": "booking", "id": bk["id"], "name": bk["name"], "partySize": bk["party_size"], "when": bk["start_local"], "watchId": m["id"], "level": m["level"], "reason": m["reason"]})
			}
		}
		return c.JSON(M{"day": today, "list": out})
	})

	/* ================= check-back reminders ================= */
	rt.staff("GET /checkbacks", "staff", func(c *C) error {
		if err := c.guestdeskCheckbackSync(); err != nil {
			return err
		}
		now := nowMs()
		who, err := c.guestdeskNames()
		if err != nil {
			return err
		}
		manager := c.U.Role == "manager" || c.U.Role == "owner"
		q, _ := safetyQ(c, "mine")
		mine := q == "1" || !manager
		sql := `SELECT c.*, o.number, t.label FROM checkbacks c JOIN orders o ON o.id = c.order_id LEFT JOIN tables t ON t.id = o.table_id WHERE c.done_at IS NULL AND c.ready_at >= ?`
		args := []any{ledgerSQLAt(now - 3*3600_000)}
		if mine {
			sql += ` AND c.user_id = ?`
			args = append(args, c.U.ID)
		}
		rows, err := c.All(sql+` ORDER BY c.due_at, c.order_id`, args...)
		if err != nil {
			return err
		}
		list := []M{}
		for _, x := range rows {
			list = append(list, guestdeskCBView(x, who, now))
		}
		return c.JSON(M{"minutes": c.guestdeskCBMinutes(), "mine": mine, "list": list})
	})
	rt.staff("POST /checkbacks/{orderId}/done", "staff", func(c *C) error {
		if err := c.guestdeskCheckbackSync(); err != nil {
			return err
		}
		n, ok := huddleJSNumber(c.Param("orderId"))
		if !ok || n <= 0 || n != math.Trunc(n) || n > 1<<53 {
			return notFound("Not found")
		}
		id := int64(n)
		x, err := c.One(`SELECT * FROM checkbacks WHERE order_id = ?`, id)
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		if truthy(x["done_at"]) {
			return conflict("Already checked back")
		}
		if _, err := c.Run(`UPDATE checkbacks SET done_at = ?, done_by = ? WHERE order_id = ?`, store.Now(), c.U.ID, id); err != nil {
			return err
		}
		c.Notify("checkbacks")
		return c.OK()
	})
	// Check-back rate per server: how many of their tables they checked on, and how long after the food came out.
	rt.staff("GET /checkbacks/report", "manager", func(c *C) error {
		if err := c.guestdeskCheckbackSync(); err != nil {
			return err
		}
		today := opsToday(c)
		to := guestdeskQStr(c, "to", today)
		from := guestdeskQStr(c, "from", "")
		if from == "" {
			from = addDays(to, -13)
		}
		if !backbarValidDay(from) || !backbarValidDay(to) {
			return bad("Bad date")
		}
		if from > to {
			return bad("From must be before to")
		}
		if to > today {
			return bad("That date is in the future")
		}
		if opsMs(to+" 12:00:00")-opsMs(from+" 12:00:00") > 91*86400000 {
			return bad("Pick 92 days or fewer")
		}
		tz := opsTZ(c)
		start, _ := opsDayBounds(from, tz)
		end, _ := opsDayBounds(addDays(to, 1), tz)
		who, err := c.guestdeskNames()
		if err != nil {
			return err
		}
		type tally struct {
			userID              any
			name                string
			total, done, onTime int64
			mins                float64
		}
		by := map[int64]*tally{}
		order := []*tally{}
		rows, err := c.All(`SELECT * FROM checkbacks WHERE ready_at >= ? AND ready_at < ? ORDER BY order_id`, start, end)
		if err != nil {
			return err
		}
		for _, x := range rows {
			k := i64(x["user_id"])
			t := by[k]
			if t == nil {
				name := who[k]
				if name == "" {
					name = "No server"
				}
				t = &tally{userID: orNil(x["user_id"]), name: name}
				by[k] = t
				order = append(order, t)
			}
			t.total++
			if truthy(x["done_at"]) {
				t.done++
				done := str(x["done_at"])
				t.mins += float64(opsMs(done)-opsMs(str(x["ready_at"]))) / 60000
				if done <= ledgerSQLAt(opsMs(str(x["due_at"]))+5*60_000) {
					t.onTime++
				}
			}
		}
		type row struct {
			rate, total int64
			name        string
			out         M
		}
		list := []row{}
		var total, done int64
		for _, t := range order {
			rate := roundJS(float64(t.done) / float64(t.total) * 100)
			var avg any
			if t.done > 0 {
				avg = ledgerR1(t.mins / float64(t.done))
			}
			total += t.total
			done += t.done
			list = append(list, row{rate: rate, total: t.total, name: t.name, out: M{"userId": t.userID, "name": t.name, "total": t.total, "done": t.done, "onTime": t.onTime, "ratePct": rate, "avgMinutes": avg}})
		}
		sort.SliceStable(list, func(i, j int) bool {
			a, b := list[i], list[j]
			if a.rate != b.rate {
				return b.rate < a.rate
			}
			if a.total != b.total {
				return b.total < a.total
			}
			return sectionCmp(a.name, b.name) < 0
		})
		out := []M{}
		for _, x := range list {
			out = append(out, x.out)
		}
		var rate int64
		if total > 0 {
			rate = roundJS(float64(done) / float64(total) * 100)
		}
		return c.JSON(M{"from": from, "to": to, "minutes": c.guestdeskCBMinutes(), "total": total, "done": done, "ratePct": rate, "list": out})
	})

	/* ================= booking waitlist ("tell me if a time opens") ================= */
	rt.pub("GET /api/c/bookings/wishes", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT * FROM booking_wishes WHERE customer_id = ? AND day >= ? AND status IN ('active','notified') ORDER BY day, from_time, id`, cu.ID, opsToday(c))
		if err != nil {
			return err
		}
		list := []M{}
		for _, w := range rows {
			list = append(list, guestdeskWishView(w, false))
		}
		return c.JSON(M{"list": list})
	})
	rt.pub("POST /api/c/bookings/wishes", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		s := c.S()
		if s["booking_enabled"] != "1" {
			return fail(403, "Online booking is turned off.")
		}
		b, err := c.Body(valid.Ordered("date", valid.String().Refine(backbarValidDay, "Pick a date"), "from", valid.String().RegexMsg(guestdeskTimeRE, "Use a time like 18:00"),
			"to", valid.String().RegexMsg(guestdeskTimeRE, "Use a time like 20:00"), "partySize", valid.Int().Min(1).Max(20).Default(2)))
		if err != nil {
			return err
		}
		date, from, to := str(b["date"]), str(b["from"]), str(b["to"])
		today := opsToday(c)
		if date < today {
			return bad("That date has passed")
		}
		ahead, ok := huddleJSNumber(s["booking_days_ahead"])
		if !ok || math.IsNaN(ahead) || date > addDays(today, int(ahead)) {
			return bad("That date is too far ahead")
		}
		if from > to {
			return bad("The earliest time must be before the latest")
		}
		slots, err := c.slotsFor(date)
		if err != nil {
			return err
		}
		if len(slots) == 0 {
			return bad("We are not taking bookings that day")
		}
		open, err := c.guestdeskOpenIn(date, from, to)
		if err != nil {
			return err
		}
		if open != nil {
			return conflict(str(open["time"]) + " is open now. Book it.")
		}
		n, err := c.N(`SELECT COUNT(*) c FROM booking_wishes WHERE customer_id = ? AND status = 'active'`, cu.ID)
		if err != nil {
			return err
		}
		if n >= 3 {
			return conflict("You are already waiting on 3 times. Remove one first.")
		}
		dup, err := c.One(`SELECT 1 x FROM booking_wishes WHERE customer_id = ? AND status = 'active' AND day = ?`, cu.ID, date)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict("You are already on the list for that day")
		}
		r, err := c.Run(`INSERT INTO booking_wishes (customer_id, day, from_time, to_time, party_size, created_at) VALUES (?,?,?,?,?,?)`, cu.ID, date, from, to, b["partySize"], store.Now())
		if err != nil {
			return err
		}
		if err := c.AuditAs(nil, "booking.wish", fmt.Sprintf("%s %s %s-%s", cu.Name, date, from, to), c.IP()); err != nil {
			return err
		}
		c.Notify("bookings")
		w, err := c.Get(`SELECT * FROM booking_wishes WHERE id = ?`, r.LastID)
		if err != nil {
			return err
		}
		return c.JSON(guestdeskWishView(w, false))
	})
	rt.pub("DELETE /api/c/bookings/wishes/{id}", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		n, ok := huddleJSNumber(c.Param("id"))
		if !ok || n != math.Trunc(n) || math.Abs(n) > 1<<53 {
			n = 0
		}
		w, err := c.One(`SELECT * FROM booking_wishes WHERE id = ? AND customer_id = ?`, int64(n), cu.ID)
		if err != nil {
			return err
		}
		if w == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE booking_wishes SET status = 'cancelled' WHERE id = ?`, w["id"]); err != nil {
			return err
		}
		c.Notify("bookings")
		return c.OK()
	})
	rt.staff("GET /booking-wishes", "manager", func(c *C) error {
		if err := c.guestdeskWishSweep(); err != nil {
			return err
		}
		rows, err := c.All(`SELECT w.*, c.name, c.email, c.phone FROM booking_wishes w JOIN customers c ON c.id = w.customer_id WHERE w.day >= ? AND w.status IN ('active','notified') ORDER BY w.day, w.from_time, w.id`, opsToday(c))
		if err != nil {
			return err
		}
		list := []M{}
		for _, w := range rows {
			list = append(list, guestdeskWishView(w, true))
		}
		return c.JSON(M{"list": list})
	})
}
