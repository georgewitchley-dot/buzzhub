package server

// Port of caterhold.js: catering holds. Ingredients set aside for a catering event (event name, event date, an amount
// per ingredient). While a hold is active (status 'held' and the event is today or later) its amounts are not
// available: low-stock alerts, automatic reorders, the Purchasing suggestions, standing orders up to par and the
// catering "use what's on hand" all count stock less what is held (caterholdHeld), and Purchasing shows "Held for
// <event>". A hold can be released, or marked used on or after the event day, which takes the amounts off stock like
// a stock adjustment (backAdjustStock). Holds not acted on 2 days after the event let go on their own (autopilot job
// "catering holds") and managers are told. On the prep day (the event day, or the day before when "Prep the day before"
// is ticked) the hold shows on that day's prep list as its own group "For <event>" (caterholdPrep), ticked off like
// other prep (prep_log kind 'catering'). Released and expired holds drop off the list.
// Money for the event (recorded by hand, or paid online with the pay link below): the price quoted (price_cents) and the payments taken
// (catering_hold_payments: amount, date, how it was paid). The first payment is the deposit. Balance owed = price less
// all payments. A payment can't go over the balance, and the price can't go under what is already paid. Events whose
// day has passed with a balance still owed show in Needs you as "Balance owed for <event>" (caterholdOwed).
// No deposit yet: an active event (held, today or later) within the next catering_deposit_days days (setting, default 3,
// 0 = off) that has a price but no payment shows in Needs you as "No deposit yet for <event>" (caterholdNoDeposit), and
// owners and managers get one phone alert per event (autopilot job "catering deposits", deposit_warned_at remembers it).
// Book again: POST /catering-holds/:id/copy makes a new held event on another date with the same ingredients, price
// (no payments) and prep day, named "<name> (again)" unless a name is given. The list says how many times each event
// was booked (timesBooked), counting "<name> (again)" with "<name>".
// Client and paperwork: an event can carry the client's name, email, phone and a note (all optional; set on create,
// carried over by Book again, changed with PUT /catering-holds/{id}/client), and whether sales tax (the tax_rate setting,
// worked out like orders) is added on top of the price (add_tax, off unless ticked). GET /catering-holds/{id}/invoice
// gives everything for a printable quote or invoice (number "C-<id>"; kind "quote" until a payment is in, "invoice" once
// one is, "paid" when nothing is owed), and POST /catering-holds/{id}/invoice/email sends it to the client by email.
// Book again reminder: catering_repeat_days (setting, default 30, 0 = off) days before the one-year anniversary of a
// past event (used or held, not released) that nobody booked again, owners and managers get one phone alert per event
// (autopilot job "catering repeats", repeat_warned_at remembers it). The list shows those anniversaries (repeats).
// (The tables are created by migrations/0036_catering_holds_price_schedules.sql, prep_day_before by 0040, the price and
// payments by 0044, deposit_warned_at by 0047, the client, add_tax and repeat_warned_at by 0057, service_pct and
// tip_pct by 0062.)
// Service charge and suggested gratuity: an event can carry a service charge (service_pct, 0-30, decimals ok; new events
// start from the catering_service_pct setting, default 0) and a suggested gratuity (tip_pct, 0-30, 0 = not shown). The
// service charge is worked out on the price like the auto-gratuity on orders (a percent of the amount before tax,
// rounded to the cent) and, like it, sales tax is not charged on it. It is part of the total owed: total = price +
// service charge + sales tax, so the deposit, balance, pay link, invoice, calendar feed and the payment and price checks
// all use it. The suggested gratuity is only text on the quote and invoice ("Suggested gratuity 15%: $X", worked out on
// the price) and is not owed. Both are set on create, carried over by Book again and changed with PUT /client.
// Guests (round 60, migrations/0080): an optional guest count (1-10000; create, Book again carries it unless the copy
// sends its own, PUT /client changes or clears it with null). The event, invoice and quote page add guests and
// perGuestCents (total / guests, rounded; nil without guests or a price); the invoice and quote page add guestsText
// ("For 60 guests · about $18.50 a guest"), which the quote email puts above the price; the calendar notes add
// "Guests: 60"; quoteseen.go compares it. Client change requests: caterreq.go.
// Round 61: dietary needs (caterdiet.go) and the "your quote ends soon" email (catexpiry.go, quoteExpiryRemindedOn).
// Sales tax on the service charge: with the catering_service_taxed setting on (default off), sales tax is worked out on
// price + service charge instead of on the price alone (caterholdTaxOn), so every place that uses the total follows. The
// invoice then says "Sales tax (on food and service charge)" (taxLabel).
// Refunds (owners only): POST /catering-holds/{id}/payments/{paymentId}/refund gives back all or part of one recorded
// payment, with a reason. A payment that came in through the pay link with a card processor reference (payments.refund_ref
// "stripe:..." / "square:..." / "paypal:...") is refunded at that processor with the shared refund helper (refundRef in
// payments.go); when that processor isn't set up the answer is 503 "Card payments are not set up." and nothing is
// recorded. Any other payment is only recorded and the owner gives the money back by hand. Refunds are their own rows
// (catering_hold_refunds, migrations/0065) so the first payment stays the deposit; a refund can't be more than what is
// left of that payment (409). Paid = payments less refunds; the invoice lists the refunds. A payment with a refund can't
// be removed.

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerCaterHold) }

const caterholdReleaseDays = 2

var caterholdDayRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func caterholdValidDay(d string) bool {
	if !caterholdDayRE.MatchString(d) {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

// caterholdEntry is what active holds set aside of one ingredient.
type caterholdEntry struct {
	qty   float64
	holds []M
}

// caterholdHeld is heldMap(exceptHoldId): what active holds set aside, per ingredient. except 0 leaves none out.
func (c *C) caterholdHeld(except int64) (map[int64]*caterholdEntry, error) {
	rows, err := c.All(`SELECT l.ingredient_id, l.qty, h.id hold_id, h.name, h.event_date FROM catering_hold_lines l JOIN catering_holds h ON h.id = l.hold_id
		WHERE h.status = 'held' AND h.event_date >= ? ORDER BY h.event_date, h.id, l.id`, opsToday(c))
	if err != nil {
		return nil, err
	}
	m := map[int64]*caterholdEntry{}
	for _, r := range rows {
		if except != 0 && i64(r["hold_id"]) == except {
			continue
		}
		gid := i64(r["ingredient_id"])
		e := m[gid]
		if e == nil {
			e = &caterholdEntry{holds: []M{}}
			m[gid] = e
		}
		e.qty += f64(r["qty"])
		e.holds = append(e.holds, M{"holdId": i64(r["hold_id"]), "name": r["name"], "eventDate": r["event_date"], "qty": backRound(f64(r["qty"]), 2)})
	}
	return m, nil
}

// caterholdPrep is cateringPrep(date): the catering groups on one day's prep list, for holds still held (or already
// marked used) whose prep day is that date. Each line says who ticked it off that day on any kitchen screen.
func (c *C) caterholdPrep(date string) ([]M, error) {
	holds, err := c.All(`SELECT * FROM catering_holds WHERE status IN ('held','used') AND ((prep_day_before = 0 AND event_date = ?) OR (prep_day_before = 1 AND event_date = ?))
		ORDER BY event_date, id`, date, addDays(date, 1))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, h := range holds {
		lines, err := c.All(`SELECT l.id, l.ingredient_id, l.name, l.unit, l.qty, (SELECT p.by_label FROM prep_log p WHERE p.kind = 'catering' AND p.ref_id = l.id AND p.day = ? ORDER BY p.id LIMIT 1) done_by
			FROM catering_hold_lines l WHERE l.hold_id = ? ORDER BY l.id`, date, h["id"])
		if err != nil {
			return nil, err
		}
		ls := []M{}
		for _, l := range lines {
			ls = append(ls, M{"id": l["id"], "ingredientId": l["ingredient_id"], "name": l["name"], "unit": l["unit"], "qty": backRound(f64(l["qty"]), 2), "doneBy": orNil(l["done_by"])})
		}
		g := M{"holdId": h["id"], "name": h["name"], "title": "For " + str(h["name"]), "eventDate": h["event_date"], "dayBefore": str(h["event_date"]) != date, "lines": ls}
		caterdietView(g, h)
		if err := c.caterallergyPrep(g, h); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, nil
}

// caterholdQty is heldQty(ingredientId).
func (c *C) caterholdQty(id int64) (float64, error) {
	m, err := c.caterholdHeld(0)
	if err != nil || m[id] == nil {
		return 0, err
	}
	return m[id].qty, nil
}

// caterholdMoney: the price, payments (the first is the deposit) and balance owed of one hold.
func (c *C) caterholdMoney(h store.Row) (M, error) {
	pays, err := c.All(`SELECT * FROM catering_hold_payments WHERE hold_id = ? ORDER BY paid_on, id`, h["id"])
	if err != nil {
		return nil, err
	}
	refs, err := c.All(`SELECT * FROM catering_hold_refunds WHERE hold_id = ? ORDER BY id`, h["id"])
	if err != nil {
		return nil, err
	}
	var refunded int64
	refundedOf := map[int64]int64{}
	refList := []M{}
	for _, r := range refs {
		refunded += i64(r["amount_cents"])
		refundedOf[i64(r["payment_id"])] += i64(r["amount_cents"])
		by, err := c.crewpathName(r["user_id"])
		if err != nil {
			return nil, err
		}
		refList = append(refList, M{"id": r["id"], "paymentId": i64(r["payment_id"]), "amountCents": i64(r["amount_cents"]), "reason": str(r["reason"]), "how": str(r["how"]),
			"refundedOn": r["refunded_on"], "by": by})
	}
	var paid, deposit int64
	list := []M{}
	for i, p := range pays {
		paid += i64(p["amount_cents"])
		if i == 0 {
			deposit = i64(p["amount_cents"])
		}
		by, err := c.crewpathName(p["user_id"])
		if err != nil {
			return nil, err
		}
		list = append(list, M{"id": p["id"], "amountCents": i64(p["amount_cents"]), "paidOn": p["paid_on"], "method": p["method"], "deposit": i == 0, "by": by,
			"online": p["payment_id"] != nil && i64(p["payment_id"]) != 0, "refundedCents": refundedOf[i64(p["id"])]})
	}
	paid -= refunded
	var price, owed, total any
	tax, svc, tip := int64(0), int64(0), int64(0)
	if h["price_cents"] != nil {
		p := i64(h["price_cents"])
		price = p
		tax = c.caterholdTaxOn(h, p)
		svc = caterholdPctOn(h["service_pct"], p)
		tip = caterholdPctOn(h["tip_pct"], p)
		total = p + svc + tax
		owed = p + svc + tax - paid
	}
	return M{"priceCents": price, "addTax": i64(h["add_tax"]) == 1, "taxCents": tax, "servicePct": caterholdPct(h["service_pct"]), "serviceCents": svc,
		"tipPct": caterholdPct(h["tip_pct"]), "tipCents": tip, "totalCents": total, "taxOnService": tax > 0 && svc > 0 && c.caterholdServiceTaxed(),
		"depositCents": deposit, "paidCents": paid, "refundedCents": refunded, "owedCents": owed, "payments": list, "refunds": refList}, nil
}

// caterholdPct: a percent column (service charge, suggested gratuity) as a number, 0 when unset.
func caterholdPct(v any) float64 {
	if v == nil {
		return 0
	}
	n := f64(v)
	if math.IsNaN(n) || math.IsInf(n, 0) || n <= 0 {
		return 0
	}
	return n
}

// caterholdPctOn: a percent of a price, rounded to the cent like the auto-gratuity on orders (0 without one).
func caterholdPctOn(pct any, price int64) int64 {
	p := caterholdPct(pct)
	if price == 0 || p <= 0 {
		return 0
	}
	return roundJS(float64(price) * p / 100)
}

// caterholdTotal: what the event costs in all, price + service charge + sales tax (the price must be set).
func (c *C) caterholdTotal(h store.Row, price int64) int64 {
	return price + caterholdPctOn(h["service_pct"], price) + c.caterholdTaxOn(h, price)
}

// caterholdDefaultServicePct: the service charge new events start with (catering_service_pct, 0 when unset or out of range).
func (c *C) caterholdDefaultServicePct() float64 {
	n := ownerNum(c.S()["catering_service_pct"])
	if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > 30 {
		return 0
	}
	return backRound(n, 2)
}

// caterholdPctField: a service charge or suggested gratuity percent sent by the client: 0 to 30, kept to 2 decimals.
// ok is false when it wasn't sent.
func caterholdPctField(b valid.M, key, what string) (float64, bool, error) {
	v, has := b[key]
	if !has || v == nil {
		return 0, false, nil
	}
	n := f64(v)
	if !(n >= 0 && n <= 30) {
		return 0, false, bad(fmt.Sprintf("Keep the %s between 0%% and 30%%", what))
	}
	return backRound(n, 2), true, nil
}

// caterholdGuestsOf (round 60): the guest count (nil when not set) and what the total comes to a guest, rounded to the
// cent (nil without guests or a price).
func caterholdGuestsOf(h store.Row, total any) (any, any) {
	if h["guests"] == nil || i64(h["guests"]) <= 0 {
		return nil, nil
	}
	g := i64(h["guests"])
	if total == nil {
		return g, nil
	}
	return g, roundJS(float64(i64(total)) / float64(g))
}

// caterholdGuestsText: "For 60 guests · about $18.50 a guest" ("For 60 guests" without a price), nil without guests.
func caterholdGuestsText(g, per any) any {
	if g == nil {
		return nil
	}
	n := i64(g)
	t := fmt.Sprintf("For %d guest", n)
	if n != 1 {
		t += "s"
	}
	if per != nil {
		t += " · about " + watchMoney(i64(per)) + " a guest"
	}
	return t
}

// caterholdGuestsField: the guest count sent with a create, a copy or PUT /client. has is false when it was left out;
// val is nil to clear it, else 1 to 10000.
func caterholdGuestsField(b valid.M) (val any, has bool, err error) {
	raw, ok := b["guests"]
	if !ok {
		return nil, false, nil
	}
	if raw == nil {
		return nil, true, nil
	}
	f := f64(raw)
	if f != math.Trunc(f) || f < 1 || f > 10000 {
		return nil, false, bad("Give the number of guests as a whole number from 1 to 10000")
	}
	return int64(f), true, nil
}

// caterholdTaxRate: the sales tax rate used for orders (percent), 0 when it isn't a number.
func (c *C) caterholdTaxRate() float64 {
	n := ownerNum(c.S()["tax_rate"])
	if math.IsNaN(n) || math.IsInf(n, 0) || n <= 0 {
		return 0
	}
	return n
}

// caterholdServiceTaxed: whether sales tax also goes on the service charge (catering_service_taxed, off by default).
func (c *C) caterholdServiceTaxed() bool { return c.S()["catering_service_taxed"] == "1" }

// caterholdTaxOn: sales tax on a price, worked out like orders do (only when the event adds tax): on the price, plus the
// service charge when caterholdServiceTaxed.
func (c *C) caterholdTaxOn(h store.Row, price int64) int64 {
	return c.caterholdTaxOnAt(h, price, c.caterholdTaxRate())
}

// caterholdTaxOnAt is caterholdTaxOn at a given rate (the sales tax report passes the rate in effect on the event day;
// everything else uses today's rate).
func (c *C) caterholdTaxOnAt(h store.Row, price int64, rate float64) int64 {
	if i64(h["add_tax"]) != 1 || price == 0 || !(rate > 0) {
		return 0
	}
	base := price
	if c.caterholdServiceTaxed() {
		base += caterholdPctOn(h["service_pct"], price)
	}
	return roundJS(float64(base) * rate / 100)
}

// caterholdOwed: events whose day has passed with a balance still owed, oldest first (h.cateringOwed).
func (c *C) caterholdOwed() ([]M, error) {
	rows, err := c.All(`SELECT * FROM catering_holds WHERE price_cents IS NOT NULL AND event_date < ? ORDER BY event_date, id`, opsToday(c))
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, h := range rows {
		m, err := c.caterholdMoney(h)
		if err != nil {
			return nil, err
		}
		if o := i64(m["owedCents"]); o > 0 {
			out = append(out, M{"id": h["id"], "name": h["name"], "eventDate": h["event_date"], "owedCents": o})
		}
	}
	return out, nil
}

// caterholdDepositDays: how many days before an event to warn that no deposit is in yet (0 = off).
func (c *C) caterholdDepositDays() int {
	v := strings.TrimSpace(c.S()["catering_deposit_days"])
	if v == "" {
		return 0
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		return 3
	}
	return n
}

var caterholdDow = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}
var caterholdMon = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

// caterholdDayLabel: "Saturday, Dec 26".
func caterholdDayLabel(d string) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	return fmt.Sprintf("%s, %s %d", caterholdDow[t.Weekday()], caterholdMon[t.Month()-1], t.Day())
}

// caterholdNoDeposit: active events within the next caterholdDepositDays days that have a price but no payment yet,
// soonest first (h.cateringNoDeposit).
func (c *C) caterholdNoDeposit() ([]M, error) {
	n := c.caterholdDepositDays()
	out := []M{}
	if n == 0 {
		return out, nil
	}
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM catering_holds h WHERE h.status = 'held' AND h.event_date >= ? AND h.event_date <= ? AND h.price_cents IS NOT NULL AND h.price_cents > 0
    AND NOT EXISTS (SELECT 1 FROM catering_hold_payments p WHERE p.hold_id = h.id) ORDER BY h.event_date, h.id`, today, addDays(today, n))
	if err != nil {
		return nil, err
	}
	for _, h := range rows {
		out = append(out, M{"id": h["id"], "name": h["name"], "eventDate": h["event_date"], "priceCents": i64(h["price_cents"]), "warnedAt": orNil(h["deposit_warned_at"])})
	}
	return out, nil
}

// caterholdDepositSweep tells owners and managers, once per event, that an event coming up has a price but no deposit yet.
func (c *C) caterholdDepositSweep() (int, error) {
	list, err := c.caterholdNoDeposit()
	if err != nil {
		return 0, err
	}
	biz := c.S()["business_name"]
	n := 0
	for _, x := range list {
		if x["warnedAt"] != nil {
			continue
		}
		n++
		name, ev, price := str(x["name"]), str(x["eventDate"]), i64(x["priceCents"])
		if _, err := c.Run(`UPDATE catering_holds SET deposit_warned_at = datetime('now') WHERE id = ?`, x["id"]); err != nil {
			return 0, err
		}
		if err := c.AuditAs(nil, "catering.no_deposit", fmt.Sprintf("%s (%s): %s quoted", name, ev, watchMoney(price)), ""); err != nil {
			return 0, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": biz + ": no deposit yet",
			"body": fmt.Sprintf("No deposit yet for %s on %s: %s quoted. Record it on the Scale for catering page.", name, caterholdDayLabel(ev), watchMoney(price)),
			"tag":  fmt.Sprintf("catering-deposit-%d", i64(x["id"])), "url": "/catering-scale"}, 0)
	}
	return n, nil
}

func (c *C) caterholdView(h store.Row, today string) (M, error) {
	lines, err := c.All(`SELECT l.*, g.stock, g.active FROM catering_hold_lines l LEFT JOIN ingredients g ON g.id = l.ingredient_id WHERE l.hold_id = ? ORDER BY l.id`, h["id"])
	if err != nil {
		return nil, err
	}
	by, err := c.crewpathName(h["user_id"])
	if err != nil {
		return nil, err
	}
	doneBy, err := c.crewpathName(h["done_by"])
	if err != nil {
		return nil, err
	}
	ls := []M{}
	for _, l := range lines {
		var stock any
		if l["stock"] != nil {
			stock = backRound(f64(l["stock"]), 2)
		}
		ls = append(ls, M{"ingredientId": i64(l["ingredient_id"]), "name": l["name"], "unit": l["unit"], "qty": backRound(f64(l["qty"]), 2),
			"tracked": l["stock"] != nil && i64(l["active"]) == 1, "stock": stock})
	}
	held := str(h["status"]) == "held"
	ev := str(h["event_date"])
	dayBefore := i64(h["prep_day_before"]) == 1
	prepOn := ev
	if dayBefore {
		prepOn = addDays(ev, -1)
	}
	v := M{"id": h["id"], "name": h["name"], "eventDate": ev, "status": h["status"], "active": held && ev >= today, "canUse": held && today >= ev,
		"releaseOn": addDays(ev, caterholdReleaseDays), "prepDayBefore": dayBefore, "prepOn": prepOn, "by": by, "createdAt": h["created_at"], "doneAt": orNil(h["done_at"]), "doneBy": doneBy, "lines": ls}
	m, err := c.caterholdMoney(h)
	if err != nil {
		return nil, err
	}
	for k, x := range m {
		v[k] = x
	}
	n := c.caterholdDepositDays()
	v["noDeposit"] = held && n > 0 && ev >= today && ev <= addDays(today, n) && m["priceCents"] != nil && i64(m["priceCents"]) > 0 && len(m["payments"].([]M)) == 0
	v["depositWarnedAt"] = orNil(h["deposit_warned_at"])
	v["clientName"], v["clientEmail"], v["clientPhone"], v["clientNote"] = str(h["client_name"]), str(h["client_email"]), str(h["client_phone"]), str(h["client_note"])
	v["repeatWarnedAt"] = orNil(h["repeat_warned_at"])
	if v["accepted"], err = c.catquoteAccepted(h, m["totalCents"]); err != nil {
		return nil, err
	}
	c.catquoteTermsView(v, h, today)
	v["guests"], v["perGuestCents"] = caterholdGuestsOf(h, m["totalCents"])
	caterdietView(v, h)
	if err := c.caterallergyView(v, h, today); err != nil {
		return nil, err
	}
	c.catexpiryView(v, h, today)
	if v["requestsOpen"], err = c.N(`SELECT COUNT(*) n FROM catering_quote_requests WHERE hold_id = ? AND replied_at IS NULL`, h["id"]); err != nil {
		return nil, err
	}
	v["quoteFollowupAt"], v["quoteFollowupEmailed"] = orNil(h["quote_followup_at"]), i64(h["quote_followup_emailed"]) == 1
	if err := c.quoteseenViewOf(v, h["id"]); err != nil {
		return nil, err
	}
	v["cancelled"] = caterholdCancelView(h, m)
	return v, nil
}

// caterholdCancelView (round 64): the cancellation recorded on an event (nil if it was not cancelled).
func caterholdCancelView(h store.Row, m M) any {
	if !truthy(h["cancelled_on"]) {
		return nil
	}
	kept, refund := i64(h["cancel_kept_cents"]), i64(h["cancel_refund_cents"])
	left := i64(m["paidCents"]) - kept
	if refund < left {
		left = refund
	}
	if left < 0 {
		left = 0
	}
	return M{"on": h["cancelled_on"], "reason": str(h["cancel_reason"]), "daysBefore": h["cancel_days_before"], "keepPct": h["cancel_keep_pct"], "keptCents": kept,
		"refundCents": refund, "refundLeftCents": left, "text": catercancelCancelled(str(h["cancelled_on"]), kept, refund, left)}
}

// caterholdClientShape: the client fields a create, a copy or PUT /client may send.
func caterholdClientShape() []any {
	return []any{"clientName", valid.String().Max(500).Optional(), "clientEmail", valid.String().Max(500).Optional(),
		"clientPhone", valid.String().Max(500).Optional(), "clientNote", valid.String().Max(2000).Optional()}
}

var caterholdEmailRE = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)
var caterholdPhoneRE = regexp.MustCompile(`^[0-9+()\-.\s]*$`)

// caterholdClientFields checks and trims the client fields sent. Missing fields are left out. Keys are column names,
// in a fixed order.
func caterholdClientFields(b valid.M) ([][2]string, error) {
	out := [][2]string{}
	vals := map[string]string{}
	for _, f := range []struct {
		k, col string
		max    int
		what   string
	}{{"clientName", "client_name", 80, "name"}, {"clientEmail", "client_email", 120, "email"}, {"clientPhone", "client_phone", 30, "phone number"}, {"clientNote", "client_note", 500, "note"}} {
		raw, ok := b[f.k]
		if !ok || raw == nil {
			continue
		}
		v := strings.TrimSpace(str(raw))
		if len(utf16.Encode([]rune(v))) > f.max {
			return nil, bad(fmt.Sprintf("Keep the client's %s under %d characters", f.what, f.max))
		}
		out = append(out, [2]string{f.col, v})
		vals[f.col] = v
	}
	if e := vals["client_email"]; e != "" && !caterholdEmailRE.MatchString(e) {
		return nil, bad("That email address doesn't look right")
	}
	if p := vals["client_phone"]; p != "" && !caterholdPhoneRE.MatchString(p) {
		return nil, bad("Use only numbers, spaces and + ( ) - . in the phone number")
	}
	return out, nil
}

func caterholdField(f [][2]string, col string) string {
	for _, x := range f {
		if x[0] == col {
			return x[1]
		}
	}
	return ""
}

// caterholdNextYear: "2025-01-20" -> "2026-01-20" (Feb 29 -> Feb 28).
func caterholdNextYear(d string) string {
	y, _ := strconv.Atoi(d[:4])
	out := fmt.Sprintf("%d%s", y+1, d[4:])
	if strings.HasSuffix(out, "-02-29") {
		out = out[:8] + "28"
	}
	return out
}

// caterholdRepeatDays: how many days before the one-year mark to suggest booking again (0 = off).
func (c *C) caterholdRepeatDays() int {
	v, ok := c.S()["catering_repeat_days"]
	if !ok {
		return 30
	}
	n := ownerNum(v)
	if math.IsNaN(n) || n != math.Trunc(n) || n < 0 {
		return 30
	}
	return int(n)
}

// caterholdRepeats: past events (used or still held, not released) whose one-year mark is today or within
// caterholdRepeatDays days, that nobody booked again (no other event with the same name, "(again)" ignored, on or after
// 30 days ago), soonest first.
func (c *C) caterholdRepeats(today string) ([]M, error) {
	out := []M{}
	n := c.caterholdRepeatDays()
	if n == 0 {
		return out, nil
	}
	names, err := c.All(`SELECT name FROM catering_holds WHERE status <> 'released' AND event_date >= ?`, addDays(today, -30))
	if err != nil {
		return nil, err
	}
	later := map[string]bool{}
	for _, r := range names {
		later[caterholdBaseName(str(r["name"]))] = true
	}
	rows, err := c.All(`SELECT * FROM catering_holds WHERE status IN ('used','held') AND event_date < ? AND event_date >= ? ORDER BY event_date, id`, today, addDays(today, -370))
	if err != nil {
		return nil, err
	}
	type item struct {
		h  store.Row
		on string
	}
	items := []item{}
	for _, h := range rows {
		on := caterholdNextYear(str(h["event_date"]))
		if on >= today && on <= addDays(today, n) && !later[caterholdBaseName(str(h["name"]))] {
			items = append(items, item{h, on})
		}
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].on != items[j].on {
			return items[i].on < items[j].on
		}
		return i64(items[i].h["id"]) < i64(items[j].h["id"])
	})
	for _, x := range items {
		var price any
		if x.h["price_cents"] != nil {
			price = i64(x.h["price_cents"])
		}
		out = append(out, M{"id": x.h["id"], "name": x.h["name"], "eventDate": x.h["event_date"], "yearOn": x.on, "clientName": str(x.h["client_name"]),
			"clientEmail": str(x.h["client_email"]), "clientPhone": str(x.h["client_phone"]), "priceCents": price, "remindedAt": orNil(x.h["repeat_warned_at"])})
	}
	return out, nil
}

// caterholdRepeatText: "Smith wedding was on Jan 20 last year. Ask Ann Sample if they want to book again: ann@example.com"
func caterholdRepeatText(x M) string {
	ev := str(x["eventDate"])
	m, _ := strconv.Atoi(ev[5:7])
	d, _ := strconv.Atoi(ev[8:10])
	who := str(x["clientName"])
	if who == "" {
		who = "the client"
	}
	contact := str(x["clientEmail"])
	if contact == "" {
		contact = str(x["clientPhone"])
	}
	end := "."
	if contact != "" {
		end = ": " + contact
	}
	return fmt.Sprintf("%s was on %s %d last year. Ask %s if they want to book again%s", str(x["name"]), caterholdMon[m-1], d, who, end)
}

// caterholdRepeatSweep tells owners and managers, once per event, that a past event's one-year mark is coming up.
func (c *C) caterholdRepeatSweep() (int, error) {
	list, err := c.caterholdRepeats(opsToday(c))
	if err != nil {
		return 0, err
	}
	biz := c.S()["business_name"]
	n := 0
	for _, x := range list {
		if x["remindedAt"] != nil {
			continue
		}
		n++
		if _, err := c.Run(`UPDATE catering_holds SET repeat_warned_at = datetime('now') WHERE id = ?`, x["id"]); err != nil {
			return 0, err
		}
		if err := c.AuditAs(nil, "catering.repeat_reminder", fmt.Sprintf("%s (%s): a year on %s", str(x["name"]), str(x["eventDate"]), str(x["yearOn"])), ""); err != nil {
			return 0, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": biz + ": book again?", "body": caterholdRepeatText(x),
			"tag": fmt.Sprintf("catering-repeat-%d", i64(x["id"])), "url": "/catering-scale"}, 0)
	}
	return n, nil
}

// caterholdDepositPct: how much deposit to ask for (percent of the total), from the catering deposit setting.
func (c *C) caterholdDepositPct() float64 {
	v := strings.TrimSpace(c.S()["catering_deposit_pct"])
	n := ownerNum(v)
	if v == "" || math.IsNaN(n) || math.IsInf(n, 0) {
		return 50
	}
	return math.Min(100, math.Max(0, n))
}

// caterholdInvoice: everything for a printable quote or invoice for one event.
// base "" leaves the online pay link out (payLink null).
func (c *C) caterholdInvoice(h store.Row, base string) (M, error) {
	s := c.S()
	today := opsToday(c)
	m, err := c.caterholdMoney(h)
	if err != nil {
		return nil, err
	}
	n := c.caterholdDepositDays()
	var total int64
	if m["totalCents"] != nil {
		total = i64(m["totalCents"])
	}
	paid := i64(m["paidCents"])
	pays := m["payments"].([]M)
	balance := total - paid
	kind := "invoice"
	if len(pays) == 0 {
		kind = "quote"
	} else if balance <= 0 {
		kind = "paid"
	}
	ev := str(h["event_date"])
	dueOn := ev
	if n > 0 {
		dueOn = addDays(ev, -n)
	}
	pct := c.caterholdDepositPct()
	var dueCents int64
	if len(pays) == 0 && total > 0 {
		dueCents = roundJS(float64(total) * pct / 100)
	}
	lines := []M{}
	var subtotal int64
	if m["priceCents"] != nil {
		subtotal = i64(m["priceCents"])
		lines = append(lines, M{"label": fmt.Sprintf("Catering for %s, %s", str(h["name"]), caterholdDayLabel(ev)), "amountCents": subtotal})
	}
	ps := []M{}
	for _, p := range pays {
		ps = append(ps, M{"amountCents": p["amountCents"], "paidOn": p["paidOn"], "method": p["method"], "deposit": p["deposit"]})
	}
	rate := 0.0
	if m["addTax"] == true {
		rate = c.caterholdTaxRate()
	}
	taxLabel := fmt.Sprintf("Sales tax (%s%%)", strconv.FormatFloat(rate, 'f', -1, 64))
	if m["taxOnService"] == true {
		taxLabel = "Sales tax (on food and service charge)"
	}
	refs := []M{}
	for _, r := range m["refunds"].([]M) {
		refs = append(refs, M{"amountCents": r["amountCents"], "refundedOn": r["refundedOn"], "reason": r["reason"], "how": r["how"]})
	}
	var tipText any
	if t := i64(m["tipCents"]); t > 0 {
		tipText = fmt.Sprintf("Suggested gratuity %s%%: %s", fmtJSNum(m["tipPct"].(float64)), watchMoney(t))
	}
	out := M{"kind": kind, "number": fmt.Sprintf("C-%d", i64(h["id"])), "issuedOn": today,
		"business": M{"name": s["business_name"], "address": s["business_address"], "phone": s["business_phone"]},
		"event":    M{"id": h["id"], "name": h["name"], "eventDate": ev, "day": caterholdDayLabel(ev), "status": h["status"]},
		"client":   M{"name": str(h["client_name"]), "email": str(h["client_email"]), "phone": str(h["client_phone"]), "note": str(h["client_note"])},
		"hasPrice": m["priceCents"] != nil, "lines": lines, "subtotalCents": subtotal, "addTax": m["addTax"], "taxRate": rate, "taxCents": m["taxCents"],
		"taxOnService": m["taxOnService"], "taxLabel": taxLabel, "refunds": refs, "refundedCents": m["refundedCents"],
		"servicePct": m["servicePct"], "serviceCents": m["serviceCents"], "totalCents": total,
		"tipPct": m["tipPct"], "tipCents": m["tipCents"], "tipText": tipText,
		"payments": ps, "paidCents": paid, "deposit": M{"pct": pct, "dueCents": dueCents, "dueOn": dueOn, "paidCents": m["depositCents"]},
		"balanceCents": balance, "emailEnabled": emailEnabled(), "payLink": nil, "payPart": nil, "payCents": 0}
	if base != "" {
		link, err := c.caterholdPayLink(h, base)
		if err != nil {
			return nil, err
		}
		if link != "" {
			due, err := c.caterholdPayDue(h)
			if err != nil {
				return nil, err
			}
			out["payLink"], out["payPart"], out["payCents"] = link, due.part, due.cents
		}
	}
	out["quoteLink"] = nil
	if base != "" {
		ql, err := c.catquoteLink(h, base)
		if err != nil {
			return nil, err
		}
		if ql != "" {
			out["quoteLink"] = ql
		}
	}
	if out["accepted"], err = c.catquoteAccepted(h, m["totalCents"]); err != nil {
		return nil, err
	}
	out["requireAccept"] = c.catquoteRequire()
	out["guests"], out["perGuestCents"] = caterholdGuestsOf(h, m["totalCents"])
	out["guestsText"] = caterholdGuestsText(out["guests"], out["perGuestCents"])
	caterdietView(out, h)
	until, expired, _ := c.catquoteTerms(h, today)
	out["quoteValidUntil"], out["quoteExpired"] = orNil(until), expired
	out["cancelPolicyText"] = catercancelText(c.catercancelRules())
	out["cancelled"] = caterholdCancelView(h, m)
	return out, nil
}

func (c *C) caterholdViewID(id any) (M, error) {
	h, err := c.Get(`SELECT * FROM catering_holds WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	return c.caterholdView(h, opsToday(c))
}

// caterholdBaseName: "Wedding lunch (again)" -> "Wedding lunch": copies count with the event they came from.
func caterholdBaseName(n string) string { return strings.TrimSuffix(n, " (again)") }

func (c *C) caterholdList() (M, error) {
	today := opsToday(c)
	names, err := c.All(`SELECT name FROM catering_holds`)
	if err != nil {
		return nil, err
	}
	times := map[string]int{}
	for _, r := range names {
		times[caterholdBaseName(str(r["name"]))]++
	}
	views := func(q string) ([]M, error) {
		rows, err := c.All(q)
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, r := range rows {
			v, err := c.caterholdView(r, today)
			if err != nil {
				return nil, err
			}
			t := times[caterholdBaseName(str(r["name"]))]
			if t == 0 {
				t = 1
			}
			v["timesBooked"] = t
			out = append(out, v)
		}
		return out, nil
	}
	open, err := views(`SELECT * FROM catering_holds WHERE status = 'held' ORDER BY event_date, id`)
	if err != nil {
		return nil, err
	}
	done, err := views(`SELECT * FROM catering_holds WHERE status <> 'held' ORDER BY id DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	repeats, err := c.caterholdRepeats(today)
	if err != nil {
		return nil, err
	}
	return M{"today": today, "releaseDays": caterholdReleaseDays, "depositDays": c.caterholdDepositDays(), "repeatDays": c.caterholdRepeatDays(), "repeats": repeats,
		"emailEnabled": emailEnabled(), "holds": open, "done": done}, nil
}

// caterholdSweep lets go of holds still waiting caterholdReleaseDays after their event, and tells managers.
func (c *C) caterholdSweep() (int, error) {
	due, err := c.All(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date <= ? ORDER BY event_date, id`, addDays(opsToday(c), -caterholdReleaseDays))
	if err != nil || len(due) == 0 {
		return 0, err
	}
	for _, h := range due {
		if _, err := c.Run(`UPDATE catering_holds SET status = 'expired', done_at = datetime('now') WHERE id = ?`, h["id"]); err != nil {
			return 0, err
		}
		if err := c.AuditAs(nil, "catering.hold_expired", fmt.Sprintf("%s (%s)", str(h["name"]), str(h["event_date"])), ""); err != nil {
			return 0, err
		}
	}
	biz := c.S()["business_name"]
	one := due[0]
	title := biz + ": catering hold let go"
	body := fmt.Sprintf(`Nobody marked "%s" (%s) as used or released, so what was set aside for it counts as available again. If it was used, count the stock in Purchasing.`, str(one["name"]), str(one["event_date"]))
	if len(due) > 1 {
		title = biz + ": catering holds let go"
		body = fmt.Sprintf("%d catering holds were not marked used or released 2 days after their event, so what was set aside counts as available again. If they were used, count the stock in Purchasing.", len(due))
	}
	c.upkeepTellManagers(title, body, "/catering-scale", "catering-hold")
	return len(due), nil
}

func (a *App) registerCaterHold(rt *router) {
	lowCheck := func(c *C, ids []any) error {
		for _, id := range ids {
			if err := c.backLowCheck(id); err != nil {
				return err
			}
		}
		return nil
	}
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
		return h, nil
	}
	holdLines := func(c *C, id any) ([]any, error) {
		rows, err := c.All(`SELECT ingredient_id FROM catering_hold_lines WHERE hold_id = ? ORDER BY id`, id)
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, r := range rows {
			out = append(out, r["ingredient_id"])
		}
		return out, nil
	}

	rt.staff("GET /catering-holds", "manager", func(c *C) error {
		v, err := c.caterholdList()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds", "manager", func(c *C) error {
		shape := []any{"name", valid.String().Max(200).Default(""), "eventDate", valid.String().Max(20).Default(""),
			"lines", valid.Array(valid.Ordered("ingredientId", valid.Int(), "qty", valid.Number().Min(0).Max(1e6))).Max(100).Default([]any{}),
			"prepDayBefore", valid.Bool().Default(false)}
		shape = append(append(shape, caterholdClientShape()...), "addTax", valid.Bool().Default(false), "servicePct", valid.Number().Optional(), "tipPct", valid.Number().Optional(),
			"guests", valid.Number().Nullable().Optional(), "dietary", valid.Any(), "dishes", valid.Any())
		b, err := c.Body(valid.Ordered(shape...))
		if err != nil {
			return err
		}
		name := strings.TrimSpace(str(b["name"]))
		ev := str(b["eventDate"])
		if name == "" {
			return bad("Give the event a name")
		}
		if len(utf16.Encode([]rune(name))) > 80 {
			return bad("Keep the event name under 80 characters")
		}
		if !caterholdValidDay(ev) {
			return bad("Pick the event date")
		}
		today := opsToday(c)
		if ev < today {
			return bad("Pick today or a later date")
		}
		if ev > addDays(today, 366) {
			return bad("Pick a date within a year")
		}
		type line struct {
			id   int64
			qty  float64
			name string
			unit string
		}
		lines := []*line{}
		seen := map[int64]bool{}
		dup := false
		raw, _ := b["lines"].([]any)
		for _, lv := range raw {
			l := lv.(valid.M)
			if f64(l["qty"]) <= 0 {
				continue
			}
			id := i64(l["ingredientId"])
			if seen[id] {
				dup = true
			}
			seen[id] = true
			lines = append(lines, &line{id: id, qty: f64(l["qty"])})
		}
		if len(lines) == 0 {
			return bad("Set aside at least one ingredient")
		}
		if dup {
			return bad("Each ingredient once")
		}
		cf, err := caterholdClientFields(b)
		if err != nil {
			return err
		}
		svc, has, err := caterholdPctField(b, "servicePct", "service charge")
		if err != nil {
			return err
		}
		if !has {
			svc = c.caterholdDefaultServicePct()
		}
		tip, _, err := caterholdPctField(b, "tipPct", "suggested gratuity")
		if err != nil {
			return err
		}
		guests, _, err := caterholdGuestsField(b)
		if err != nil {
			return err
		}
		diet, _, err := caterdietField(b)
		if err != nil {
			return err
		}
		if err := caterdietCheck(diet, guests); err != nil {
			return err
		}
		dishes, _, err := c.caterallergyField(b)
		if err != nil {
			return err
		}
		for _, l := range lines {
			g, err := c.One(`SELECT id, name, unit FROM ingredients WHERE id = ? AND active = 1`, l.id)
			if err != nil {
				return err
			}
			if g == nil {
				return notFound("That ingredient is not on the list")
			}
			l.name, l.unit = str(g["name"]), str(g["unit"])
		}
		prepDay := 0
		if b["prepDayBefore"] == true {
			prepDay = 1
		}
		addTax := 0
		if b["addTax"] == true {
			addTax = 1
		}
		res, err := c.Run(`INSERT INTO catering_holds (name, event_date, user_id, prep_day_before, client_name, client_email, client_phone, client_note, add_tax, service_pct, tip_pct, guests, dietary) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			name, ev, c.U.ID, prepDay, caterholdField(cf, "client_name"), caterholdField(cf, "client_email"), caterholdField(cf, "client_phone"), caterholdField(cf, "client_note"), addTax, svc, tip, guests,
			caterdietJSON(diet))
		if err != nil {
			return err
		}
		ids := []any{}
		for _, l := range lines {
			if _, err := c.Run(`INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (?,?,?,?,?)`, res.LastID, l.id, l.name, l.unit, l.qty); err != nil {
				return err
			}
			ids = append(ids, l.id)
		}
		if err := c.caterallergySave(res.LastID, dishes); err != nil {
			return err
		}
		if err := lowCheck(c, ids); err != nil {
			return err
		}
		word := "ingredients"
		if len(lines) == 1 {
			word = "ingredient"
		}
		if err := c.Audit("catering.hold", fmt.Sprintf("%s on %s: %d %s", name, ev, len(lines), word)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(res.LastID)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	// Book again: a new event on another date with the same ingredients, price (no payments) and prep day.
	rt.staff("POST /catering-holds/{id}/copy", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("eventDate", valid.String().Max(20).Default(""), "name", valid.String().Max(200).Default(""), "guests", valid.Number().Nullable().Optional(),
			"dietary", valid.Any()))
		if err != nil {
			return err
		}
		x, err := hold(c)
		if err != nil {
			return err
		}
		src := str(x["name"])
		name := strings.TrimSpace(str(b["name"]))
		if name == "" {
			name = src
			if !strings.HasSuffix(src, " (again)") {
				name = src + " (again)"
			}
		}
		if len(utf16.Encode([]rune(name))) > 80 {
			return bad("Keep the event name under 80 characters")
		}
		ev := str(b["eventDate"])
		if !caterholdValidDay(ev) {
			return bad("Pick the event date")
		}
		today := opsToday(c)
		if ev < today {
			return bad("Pick today or a later date")
		}
		if ev > addDays(today, 366) {
			return bad("Pick a date within a year")
		}
		lines, err := c.All(`SELECT * FROM catering_hold_lines WHERE hold_id = ? AND qty > 0 ORDER BY id`, x["id"])
		if err != nil {
			return err
		}
		type line struct {
			g   store.Row
			qty float64
		}
		ings := []line{}
		leftOut := []any{}
		for _, l := range lines {
			g, err := c.One(`SELECT id, name, unit FROM ingredients WHERE id = ? AND active = 1`, l["ingredient_id"])
			if err != nil {
				return err
			}
			if g == nil {
				leftOut = append(leftOut, l["name"])
				continue
			}
			ings = append(ings, line{g: g, qty: f64(l["qty"])})
		}
		if len(ings) == 0 {
			return bad("None of the ingredients for this event are on the list any more, so there is nothing to set aside")
		}
		// the guest count carries over unless a new one is sent (null clears it)
		guests, hasGuests, err := caterholdGuestsField(b)
		if err != nil {
			return err
		}
		if !hasGuests {
			guests, _ = caterholdGuestsOf(x, nil)
		}
		// so do the dietary needs (round 61)
		diet, hasDiet, err := caterdietField(b)
		if err != nil {
			return err
		}
		if !hasDiet {
			diet = caterdietOf(x)
		}
		if err := caterdietCheck(diet, guests); err != nil {
			return err
		}
		prepDay := 0
		if i64(x["prep_day_before"]) == 1 {
			prepDay = 1
		}
		var price any
		if x["price_cents"] != nil {
			price = i64(x["price_cents"])
		}
		addTax := 0
		if i64(x["add_tax"]) == 1 {
			addTax = 1
		}
		res, err := c.Run(`INSERT INTO catering_holds (name, event_date, user_id, prep_day_before, price_cents, client_name, client_email, client_phone, client_note, add_tax, service_pct, tip_pct, guests, dietary)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, name, ev, c.U.ID, prepDay, price, str(x["client_name"]), str(x["client_email"]), str(x["client_phone"]), str(x["client_note"]), addTax,
			caterholdPct(x["service_pct"]), caterholdPct(x["tip_pct"]), guests, caterdietJSON(diet))
		if err != nil {
			return err
		}
		ids := []any{}
		for _, y := range ings {
			if _, err := c.Run(`INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (?,?,?,?,?)`, res.LastID, y.g["id"], y.g["name"], y.g["unit"], y.qty); err != nil {
				return err
			}
			ids = append(ids, y.g["id"])
		}
		if err := c.caterallergyCopy(x["id"], res.LastID); err != nil {
			return err
		}
		if err := lowCheck(c, ids); err != nil {
			return err
		}
		word := "ingredients"
		if len(ings) == 1 {
			word = "ingredient"
		}
		if err := c.Audit("catering.hold_copy", fmt.Sprintf("%s on %s: booked again from %s (%s), %d %s", name, ev, src, str(x["event_date"]), len(ings), word)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(res.LastID)
		if err != nil {
			return err
		}
		v["leftOut"] = leftOut
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/repeat-check", "manager", func(c *C) error {
		n, err := c.caterholdRepeatSweep()
		if err != nil {
			return err
		}
		if n > 0 {
			c.Notify("menu")
		}
		v, err := c.caterholdList()
		if err != nil {
			return err
		}
		v["reminded"] = n
		return c.JSON(v)
	})
	// The client for the event, whether sales tax goes on top of the price, the service charge and the suggested gratuity.
	// Only the fields sent change. The total can't go under what is already paid.
	rt.staff("PUT /catering-holds/{id}/client", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(append(caterholdClientShape(), "addTax", valid.Bool().Optional(), "servicePct", valid.Number().Optional(), "tipPct", valid.Number().Optional(),
			"guests", valid.Number().Nullable().Optional(), "dietary", valid.Any())...))
		if err != nil {
			return err
		}
		x, err := hold(c)
		if err != nil {
			return err
		}
		cf, err := caterholdClientFields(b)
		if err != nil {
			return err
		}
		guests, hasGuests, err := caterholdGuestsField(b)
		if err != nil {
			return err
		}
		diet, hasDiet, err := caterdietField(b)
		if err != nil {
			return err
		}
		if hasGuests || hasDiet {
			d, g := diet, guests
			if !hasDiet {
				d = caterdietOf(x)
			}
			if !hasGuests {
				g, _ = caterholdGuestsOf(x, nil)
			}
			if err := caterdietCheck(d, g); err != nil {
				return err
			}
		}
		sets, args := []string{}, []any{}
		for _, f := range cf {
			sets, args = append(sets, f[0]+" = ?"), append(args, f[1])
		}
		what := []string{}
		if len(cf) > 0 {
			what = append(what, "client details")
		}
		svc, hasSvc, err := caterholdPctField(b, "servicePct", "service charge")
		if err != nil {
			return err
		}
		tip, hasTip, err := caterholdPctField(b, "tipPct", "suggested gratuity")
		if err != nil {
			return err
		}
		at, hasTax := b["addTax"]
		hasTax = hasTax && at != nil
		next := store.Row{}
		for k, v := range x {
			next[k] = v
		}
		if hasTax {
			next["add_tax"] = int64(0)
			if at == true {
				next["add_tax"] = int64(1)
			}
		}
		if hasSvc {
			next["service_pct"] = svc
		}
		if x["price_cents"] != nil && (hasTax || hasSvc) {
			m, err := c.caterholdMoney(x)
			if err != nil {
				return err
			}
			paid, price := i64(m["paidCents"]), i64(x["price_cents"])
			nt := c.caterholdTotal(next, price)
			if nt < paid && (at == false || nt < c.caterholdTotal(x, price)) {
				if !hasSvc {
					return conflict(fmt.Sprintf("%s is already paid for this event, which is more than the price without tax.", watchMoney(paid)))
				}
				return conflict(fmt.Sprintf("%s is already paid for this event, which is more than the new total of %s.", watchMoney(paid), watchMoney(nt)))
			}
		}
		if hasTax {
			v, word := 0, "no sales tax"
			if at == true {
				v, word = 1, "sales tax added"
			}
			sets, args = append(sets, "add_tax = ?"), append(args, v)
			what = append(what, word)
		}
		if hasSvc {
			sets, args = append(sets, "service_pct = ?"), append(args, svc)
			if svc > 0 {
				what = append(what, "service charge "+fmtJSNum(svc)+"%")
			} else {
				what = append(what, "no service charge")
			}
		}
		if hasTip {
			sets, args = append(sets, "tip_pct = ?"), append(args, tip)
			if tip > 0 {
				what = append(what, "suggested gratuity "+fmtJSNum(tip)+"%")
			} else {
				what = append(what, "no suggested gratuity")
			}
		}
		if hasGuests {
			sets, args = append(sets, "guests = ?"), append(args, guests)
			if guests == nil {
				what = append(what, "no guest count")
			} else if g := i64(guests); g == 1 {
				what = append(what, "1 guest")
			} else {
				what = append(what, fmt.Sprintf("%d guests", g))
			}
		}
		if hasDiet {
			sets, args = append(sets, "dietary = ?"), append(args, caterdietJSON(diet))
			if diet == nil {
				what = append(what, "no dietary needs")
			} else {
				what = append(what, "dietary needs: "+str(caterdietText(diet)))
			}
		}
		if len(sets) == 0 {
			return bad("Nothing to change")
		}
		if _, err := c.Run(`UPDATE catering_holds SET `+strings.Join(sets, ", ")+` WHERE id = ?`, append(args, x["id"])...); err != nil {
			return err
		}
		if err := c.Audit("catering.client", fmt.Sprintf("%s (%s): %s", str(x["name"]), str(x["event_date"]), strings.Join(what, ", "))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(x["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("GET /catering-holds/{id}/invoice", "manager", func(c *C) error {
		x, err := hold(c)
		if err != nil {
			return err
		}
		v, err := c.caterholdInvoice(x, c.PublicBase())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/invoice/email", "manager", func(c *C) error {
		x, err := hold(c)
		if err != nil {
			return err
		}
		v, err := c.caterholdInvoice(x, c.PublicBase())
		if err != nil {
			return err
		}
		cl := v["client"].(M)
		if v["hasPrice"] != true {
			return bad("Set the price for this event first")
		}
		if str(cl["email"]) == "" {
			return bad("Add the client's email address first")
		}
		if !emailEnabled() {
			return bad("Email isn't set up, so this can't be sent. Print it or save it as a PDF and send it yourself.")
		}
		s := c.S()
		kind, number := str(v["kind"]), str(v["number"])
		word := "invoice"
		if kind == "quote" {
			word = "quote"
		} else if kind == "paid" {
			word = "paid invoice"
		}
		dep := v["deposit"].(M)
		lines := []string{}
		if v["guestsText"] != nil {
			lines = append(lines, str(v["guestsText"]))
		}
		if v["dietaryText"] != nil {
			lines = append(lines, "Dietary needs: "+str(v["dietaryText"]))
		}
		lines = append(lines, "Price: "+watchMoney(i64(v["subtotalCents"])))
		if sc := i64(v["serviceCents"]); sc != 0 {
			lines = append(lines, fmt.Sprintf("Service charge (%s%%): %s", fmtJSNum(v["servicePct"].(float64)), watchMoney(sc)))
		}
		if t := i64(v["taxCents"]); t != 0 {
			lines = append(lines, fmt.Sprintf("%s: %s", str(v["taxLabel"]), watchMoney(t)))
		}
		if i64(v["serviceCents"]) != 0 || i64(v["taxCents"]) != 0 {
			lines = append(lines, "Total: "+watchMoney(i64(v["totalCents"])))
		}
		if v["tipText"] != nil {
			lines = append(lines, str(v["tipText"])+" (not included in the total, up to you)")
		}
		if r := i64(v["refundedCents"]); r != 0 {
			lines = append(lines, "Refunded: "+watchMoney(r))
		}
		if p := i64(v["paidCents"]); p != 0 {
			lines = append(lines, "Paid so far: "+watchMoney(p))
		}
		if d := i64(dep["dueCents"]); d != 0 {
			lines = append(lines, fmt.Sprintf("Deposit to confirm, by %s: %s", caterholdDayLabel(str(dep["dueOn"])), watchMoney(d)))
		}
		if bal := i64(v["balanceCents"]); bal > 0 {
			lines = append(lines, "Balance due: "+watchMoney(bal))
		} else {
			lines = append(lines, "Paid in full. Thank you!")
		}
		link, button := c.PublicBase(), "Visit us"
		if kind == "quote" && v["quoteLink"] != nil {
			extra := ""
			if v["payLink"] != nil {
				extra = fmt.Sprintf(" You can pay the %s of %s there too.", str(v["payPart"]), watchMoney(i64(v["payCents"])))
			}
			lines = append(lines, "", "See your quote and accept it online with the button below."+extra)
			if u := str(v["quoteValidUntil"]); u != "" {
				lines = append(lines, "This quote is valid until "+caterholdDayLabel(u)+".")
			}
			link, button = str(v["quoteLink"]), "See and accept the quote"
		} else if v["payLink"] != nil {
			lines = append(lines, "", fmt.Sprintf("Pay the %s of %s online with the button below.", str(v["payPart"]), watchMoney(i64(v["payCents"]))))
			link, button = str(v["payLink"]), "Pay the "+str(v["payPart"])
		}
		hi := str(cl["name"])
		if hi == "" {
			hi = "there"
		}
		call := ""
		if p := s["business_phone"]; p != "" {
			call = " or call us at " + p
		}
		name, ev := str(x["name"]), str(x["event_date"])
		msg := fmt.Sprintf("Hi %s,\n\nHere is your %s %s for %s on %s.\n\n%s\n\nQuestions? Just reply%s.", hi, word, number, name, caterholdDayLabel(ev), strings.Join(lines, "\n"), call)
		ok, sendErr := emailGuest(str(cl["email"]), emailMsg{Kind: "catering-quote", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("%s%s %s: %s", strings.ToUpper(word[:1]), word[1:], number, name),
			Message: msg, Link: link, Accent: s["accent"], Button: button})
		if !ok || sendErr != nil {
			return fail(502, "The email couldn't be sent. Try again in a minute.")
		}
		if err := c.Audit("catering.invoice_email", fmt.Sprintf("%s (%s): %s %s emailed to the client", name, ev, word, number)); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "emailed": true, "kind": kind, "number": number})
	})
	rt.staff("POST /catering-holds/deposit-check", "manager", func(c *C) error {
		n, err := c.caterholdDepositSweep()
		if err != nil {
			return err
		}
		if n > 0 {
			c.Notify("menu")
		}
		v, err := c.caterholdList()
		if err != nil {
			return err
		}
		v["warned"] = n
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/check", "manager", func(c *C) error {
		n, err := c.caterholdSweep()
		if err != nil {
			return err
		}
		if n > 0 {
			c.Notify("menu")
		}
		v, err := c.caterholdList()
		if err != nil {
			return err
		}
		v["released"] = n
		return c.JSON(v)
	})
	// Money: price quoted, payments taken, balance owed. Record-keeping only.
	rt.staff("PUT /catering-holds/{id}/price", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("priceCents", valid.Int().Min(0).Max(100000000).Nullable()))
		if err != nil {
			return err
		}
		h, err := hold(c)
		if err != nil {
			return err
		}
		var price any
		if b["priceCents"] != nil && i64(b["priceCents"]) != 0 {
			price = i64(b["priceCents"])
		}
		m, err := c.caterholdMoney(h)
		if err != nil {
			return err
		}
		paid := i64(m["paidCents"])
		if price == nil && paid > 0 {
			return conflict("Payments are recorded for this event. Remove them before clearing the price.")
		}
		if price != nil && c.caterholdTotal(h, i64(price)) < paid {
			return conflict(fmt.Sprintf("%s is already paid for this event, so the price can't be less than that.", watchMoney(paid)))
		}
		if _, err := c.Run(`UPDATE catering_holds SET price_cents = ? WHERE id = ?`, price, h["id"]); err != nil {
			return err
		}
		what := "price cleared"
		if price != nil {
			what = "price " + watchMoney(i64(price))
		}
		if err := c.Audit("catering.price", fmt.Sprintf("%s (%s): %s", str(h["name"]), str(h["event_date"]), what)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/payments", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("amountCents", valid.Int().Min(1).Max(100000000), "paidOn", valid.String().Max(20).Default(""), "method", valid.String().Max(200).Default("")))
		if err != nil {
			return err
		}
		h, err := hold(c)
		if err != nil {
			return err
		}
		today := opsToday(c)
		paidOn := str(b["paidOn"])
		if paidOn == "" {
			paidOn = today
		}
		if !caterholdValidDay(paidOn) {
			return bad("Pick the day it was paid")
		}
		if paidOn > today {
			return bad("The payment day can't be in the future")
		}
		method := strings.TrimSpace(str(b["method"]))
		if len(utf16.Encode([]rune(method))) > 40 {
			return bad("Keep how it was paid under 40 characters")
		}
		m, err := c.caterholdMoney(h)
		if err != nil {
			return err
		}
		if m["priceCents"] == nil {
			return conflict("Set the price for this event first")
		}
		amount := i64(b["amountCents"])
		if owed := i64(m["owedCents"]); amount > owed {
			if owed > 0 {
				return conflict(fmt.Sprintf("That is more than the %s still owed.", watchMoney(owed)))
			}
			return conflict("This event is paid in full.")
		}
		if _, err := c.Run(`INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method, user_id) VALUES (?,?,?,?,?)`, h["id"], amount, paidOn, method, c.U.ID); err != nil {
			return err
		}
		kind := "deposit"
		if len(m["payments"].([]M)) > 0 {
			kind = "payment"
		}
		by := ""
		if method != "" {
			by = " by " + method
		}
		if err := c.Audit("catering.payment", fmt.Sprintf("%s (%s): %s %s on %s%s", str(h["name"]), str(h["event_date"]), kind, watchMoney(amount), paidOn, by)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("DELETE /catering-holds/{id}/payments/{paymentId}", "manager", func(c *C) error {
		h, err := hold(c)
		if err != nil {
			return err
		}
		var p store.Row
		if pid, e := strconv.Atoi(c.Param("paymentId")); e == nil && pid > 0 {
			if p, err = c.One(`SELECT * FROM catering_hold_payments WHERE id = ? AND hold_id = ?`, pid, h["id"]); err != nil {
				return err
			}
		}
		if p == nil {
			return notFound("Not found")
		}
		if r, err := c.One(`SELECT 1 x FROM catering_hold_refunds WHERE payment_id = ?`, p["id"]); err != nil {
			return err
		} else if r != nil {
			return conflict("This payment has a refund recorded, so it can't be removed.")
		}
		if _, err := c.Run(`DELETE FROM catering_hold_payments WHERE id = ?`, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("catering.payment_delete", fmt.Sprintf("%s (%s): %s from %s", str(h["name"]), str(h["event_date"]), watchMoney(i64(p["amount_cents"])), str(p["paid_on"]))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	// Refund all or part of one payment (owners only). Online payments with a card processor reference go back through
	// that processor; everything else is recorded and given back by hand.
	rt.staff("POST /catering-holds/{id}/payments/{paymentId}/refund", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("amountCents", valid.Int().Min(1).Max(100000000).Optional(), "reason", valid.String().Max(1000).Default("")))
		if err != nil {
			return err
		}
		h, err := hold(c)
		if err != nil {
			return err
		}
		var p store.Row
		if pid, e := strconv.Atoi(c.Param("paymentId")); e == nil && pid > 0 {
			if p, err = c.One(`SELECT * FROM catering_hold_payments WHERE id = ? AND hold_id = ?`, pid, h["id"]); err != nil {
				return err
			}
		}
		if p == nil {
			return notFound("Not found")
		}
		reason := strings.TrimSpace(str(b["reason"]))
		if reason == "" {
			return bad("Say why you are giving the money back")
		}
		if len(utf16.Encode([]rune(reason))) > 200 {
			return bad("Keep the reason under 200 characters")
		}
		done, err := c.Val(`SELECT COALESCE(SUM(amount_cents), 0) c FROM catering_hold_refunds WHERE payment_id = ?`, p["id"])
		if err != nil {
			return err
		}
		left := i64(p["amount_cents"]) - i64(done)
		if left <= 0 {
			return conflict("This payment was already refunded in full.")
		}
		amount := left
		if b["amountCents"] != nil {
			amount = i64(b["amountCents"])
		}
		if amount > left {
			return conflict(fmt.Sprintf("That is more than the %s left of this payment to refund.", watchMoney(left)))
		}
		// One refund of a payment at a time: another request refunding it holds this row until it is done (Node runs one
		// request at a time, and its refundRef turns the second one away with the same answer). Then count again, in case
		// one finished just before.
		if _, err := c.One(`SELECT id FROM catering_hold_payments WHERE id = ? FOR UPDATE NOWAIT`, p["id"]); err != nil {
			var pe *pgconn.PgError
			if errors.As(err, &pe) && pe.Code == "55P03" {
				return conflict(paymentsRefundBusy)
			}
			return err
		}
		if done, err = c.Val(`SELECT COALESCE(SUM(amount_cents), 0) c FROM catering_hold_refunds WHERE payment_id = ?`, p["id"]); err != nil {
			return err
		}
		if left = i64(p["amount_cents"]) - i64(done); left <= 0 {
			return conflict("This payment was already refunded in full.")
		}
		if amount > left {
			return conflict(fmt.Sprintf("That is more than the %s left of this payment to refund.", watchMoney(left)))
		}
		how := "manual"
		if p["payment_id"] != nil && i64(p["payment_id"]) != 0 {
			op, err := c.One(`SELECT refund_ref FROM payments WHERE id = ?`, p["payment_id"])
			if err != nil {
				return err
			}
			ref := ""
			if op != nil {
				ref = str(op["refund_ref"])
			}
			prov, id, _ := strings.Cut(ref, ":")
			on := map[string]func() bool{"stripe": commerceStripeEnabled, "square": paymentsSquareEnabled, "paypal": paymentsPayPalEnabled}[prov]
			if on != nil && id != "" {
				if !on() {
					if prov == "paypal" {
						return fail(503, "PayPal is not set up.")
					}
					return fail(503, "Card payments are not set up.")
				}
				r, err := c.G("refundRef", ref, amount)
				if err != nil {
					return err
				}
				how = str(r)
			}
		}
		name, ev := str(h["name"]), str(h["event_date"])
		if _, err := c.Run(`INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, reason, how, refunded_on, user_id) VALUES (?,?,?,?,?,?,?)`,
			h["id"], p["id"], amount, reason, how, opsToday(c), c.U.ID); err != nil {
			return err
		}
		word, msg := "by hand", fmt.Sprintf("The %s refund is recorded. Give the money back by hand.", watchMoney(amount))
		switch how {
		case "card":
			word, msg = "to the card", fmt.Sprintf("%s is on its way back to the client's card. It can take 5 to 10 days to show up.", watchMoney(amount))
		case "paypal":
			word, msg = "through PayPal", fmt.Sprintf("%s is on its way back to the client's PayPal.", watchMoney(amount))
		}
		if err := c.Audit("catering.refund", fmt.Sprintf("%s (%s): %s of the %s payment from %s given back %s: %s", name, ev, watchMoney(amount), watchMoney(i64(p["amount_cents"])), str(p["paid_on"]), word, reason)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		v["refund"] = M{"amountCents": amount, "how": how, "message": msg}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/release", "manager", func(c *C) error {
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		if _, err := c.Run(`UPDATE catering_holds SET status = 'released', done_at = datetime('now'), done_by = ? WHERE id = ?`, c.U.ID, h["id"]); err != nil {
			return err
		}
		ids, err := holdLines(c, h["id"])
		if err != nil {
			return err
		}
		if err := lowCheck(c, ids); err != nil {
			return err
		}
		if err := c.Audit("catering.hold_release", fmt.Sprintf("%s (%s)", str(h["name"]), str(h["event_date"]))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	// Round 64: cancel the event under the cancellation policy (catercancel.go): released like above, plus what is kept and
	// what is to be refunded. Refunds are given with the refund on each payment (owners); nothing is refunded here.
	rt.staff("POST /catering-holds/{id}/cancel", "manager", func(c *C) error {
		b, _ := c.Raw().(map[string]any)
		reason := ""
		if rv, ok := b["reason"]; ok && rv != nil {
			s, isStr := rv.(string)
			if !isStr {
				return bad("Keep the reason under 200 characters")
			}
			reason = strings.TrimSpace(s)
		}
		if len([]rune(reason)) > 200 {
			return bad("Keep the reason under 200 characters")
		}
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		today := opsToday(c)
		m, err := c.caterholdMoney(h)
		if err != nil {
			return err
		}
		rules := c.catercancelRules()
		sp := catercancelSplit(i64(m["paidCents"]), i64(m["depositCents"]), catercancelDaysUntil(today, str(h["event_date"])), rules)
		if _, err := c.Run(`UPDATE catering_holds SET status = 'released', done_at = datetime('now'), done_by = ?, cancelled_on = ?, cancel_reason = ?, cancel_days_before = ?, cancel_keep_pct = ?,
      cancel_kept_cents = ?, cancel_refund_cents = ? WHERE id = ?`, c.U.ID, today, reason, sp.days, sp.pct, sp.kept, sp.refund, h["id"]); err != nil {
			return err
		}
		ids, err := holdLines(c, h["id"])
		if err != nil {
			return err
		}
		if err := lowCheck(c, ids); err != nil {
			return err
		}
		when := "after the event day"
		if sp.days >= 0 {
			when = catercancelDaysWord(sp.days) + " before"
		}
		why := ""
		if reason != "" {
			why = ": " + reason
		}
		if err := c.Audit("catering.cancel", fmt.Sprintf("%s (%s): cancelled %s, %s kept, %s to refund%s", str(h["name"]), str(h["event_date"]), when, watchMoney(sp.kept), watchMoney(sp.refund), why)); err != nil {
			return err
		}
		c.Notify("menu")
		var msg string
		switch {
		case sp.paid == 0:
			msg = "The event is cancelled. Nothing was paid."
		case sp.refund == 0:
			under := ""
			if sp.policy {
				under = " under your cancellation policy"
			}
			msg = fmt.Sprintf("The event is cancelled. The %s paid is kept%s.", watchMoney(sp.kept), under)
		case sp.kept > 0:
			msg = fmt.Sprintf("The event is cancelled. Keep %s and refund %s: use Refund on the payments below.", watchMoney(sp.kept), watchMoney(sp.refund))
		default:
			msg = fmt.Sprintf("The event is cancelled. Refund the %s paid: use Refund on the payments below.", watchMoney(sp.refund))
		}
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		cx := sp.out(rules)
		cx["message"] = msg
		v["cancel"] = cx
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/prep-day", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("dayBefore", valid.Bool()))
		if err != nil {
			return err
		}
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		on, what := 0, "prep on the day"
		if b["dayBefore"] == true {
			on, what = 1, "prep the day before"
		}
		if _, err := c.Run(`UPDATE catering_holds SET prep_day_before = ? WHERE id = ?`, on, h["id"]); err != nil {
			return err
		}
		if err := c.Audit("catering.hold_prep_day", fmt.Sprintf("%s (%s): %s", str(h["name"]), str(h["event_date"]), what)); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/{id}/used", "manager", func(c *C) error {
		h, err := hold(c)
		if err != nil {
			return err
		}
		if str(h["status"]) != "held" {
			return conflict("This hold is already closed")
		}
		ev := str(h["event_date"])
		if opsToday(c) < ev {
			return conflict(fmt.Sprintf("You can mark it used on or after the event day (%s). To free the ingredients now, release it.", ev))
		}
		if _, err := c.Run(`UPDATE catering_holds SET status = 'used', done_at = datetime('now'), done_by = ? WHERE id = ?`, c.U.ID, h["id"]); err != nil {
			return err
		}
		lines, err := c.All(`SELECT * FROM catering_hold_lines WHERE hold_id = ? ORDER BY id`, h["id"])
		if err != nil {
			return err
		}
		taken, untracked := []M{}, []any{}
		for _, l := range lines {
			g, err := c.One(`SELECT * FROM ingredients WHERE id = ?`, l["ingredient_id"])
			if err != nil {
				return err
			}
			if g == nil || g["stock"] == nil || i64(g["active"]) != 1 {
				untracked = append(untracked, l["name"])
				continue
			}
			next, err := c.backAdjustStock(g, f64(g["stock"])-f64(l["qty"]), "catering", "ingredient.catering", fmt.Sprintf(" (%s)", str(h["name"])))
			if err != nil {
				return err
			}
			taken = append(taken, M{"ingredientId": i64(g["id"]), "name": g["name"], "unit": g["unit"], "qty": backRound(f64(l["qty"]), 2), "stock": next})
		}
		if err := c.Audit("catering.hold_used", fmt.Sprintf("%s (%s): %d taken off stock", str(h["name"]), ev, len(taken))); err != nil {
			return err
		}
		c.Notify("menu")
		v, err := c.caterholdViewID(h["id"])
		if err != nil {
			return err
		}
		v["taken"], v["untracked"] = taken, untracked
		return c.JSON(v)
	})
	a.every("catering deposits", time.Hour, func(c *C) error {
		n, err := c.caterholdDepositSweep()
		if err == nil && n > 0 {
			c.Notify("menu")
		}
		return err
	})
	a.every("catering repeats", time.Hour, func(c *C) error {
		n, err := c.caterholdRepeatSweep()
		if err == nil && n > 0 {
			c.Notify("menu")
		}
		return err
	})
	a.every("catering holds", time.Hour, func(c *C) error {
		n, err := c.caterholdSweep()
		if err == nil && n > 0 {
			c.Notify("menu")
		}
		return err
	})
}
