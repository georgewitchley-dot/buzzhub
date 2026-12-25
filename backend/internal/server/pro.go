package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Stripe card readers (server-driven Terminal), receipts and booking deposits (pro.js).

func init() { modules = append(modules, (*App).registerPro) }

/* ---------- Stripe (commerce.js stripe / stripeEnabled) ---------- */

var proStripeKeyRE = regexp.MustCompile(`^sk_(live|test)_`)

func proStripeKey() string          { return os.Getenv("STRIPE_SECRET_KEY") }
func proStripeEnabled() bool        { return proStripeKeyRE.MatchString(proStripeKey()) }
func proStripeErr(msg string) error { return fail(http.StatusBadGateway, msg) }

// proStripe calls the Stripe API with a form body (pairs of key, value in order).
func proStripe(ctx context.Context, method, path string, form ...string) (M, error) {
	var body io.Reader
	if len(form) > 0 {
		v := []string{}
		for i := 0; i+1 < len(form); i += 2 {
			v = append(v, url.QueryEscape(form[i])+"="+url.QueryEscape(form[i+1]))
		}
		body = strings.NewReader(strings.Join(v, "&"))
	}
	req, err := http.NewRequestWithContext(ctx, method, stripeAPIBase()+"/v1"+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+proStripeKey())
	req.Header.Set("Stripe-Version", "2024-06-20")
	if body != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	res, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return nil, proStripeErr("Couldn't reach the card processor. Please try again or pay your server.")
	}
	defer res.Body.Close()
	data := M{}
	if err := json.NewDecoder(res.Body).Decode(&data); err != nil {
		return nil, proStripeErr("Card payments are not available right now")
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		msg := "Card payments are not available right now"
		if e, ok := data["error"].(map[string]any); ok && truthy(e["message"]) {
			msg = str(e["message"])
		}
		return nil, proStripeErr(msg)
	}
	return data, nil
}

func proNeedStripe() error {
	if !proStripeEnabled() {
		return fail(503, "Connect Stripe first: add your Stripe secret key in Railway.")
	}
	return nil
}

/* ---------- receipts ---------- */

func (c *C) proReceiptToken(orderID int64) (any, error) {
	o, err := c.One(`SELECT receipt_token FROM orders WHERE id = ?`, orderID)
	if err != nil || o == nil {
		return nil, err
	}
	if truthy(o["receipt_token"]) {
		return o["receipt_token"], nil
	}
	t := newToken(15)
	if _, err := c.Run(`UPDATE orders SET receipt_token = ? WHERE id = ?`, t, orderID); err != nil {
		return nil, err
	}
	return t, nil
}

func (c *C) proReceiptData(o store.Row) (M, error) {
	s := c.S()
	rows, err := c.All(`SELECT oi.qty, oi.name, oi.price_cents, oi.mods, oi.note FROM order_items oi WHERE oi.order_id = ? ORDER BY oi.id`, o["id"])
	if err != nil {
		return nil, err
	}
	items := []M{}
	for _, i := range rows {
		mods := []string{}
		src := i["mods"]
		if !truthy(src) {
			src = "[]"
		}
		if l, ok := jparse(src, []any{}).([]any); ok {
			for _, m := range l {
				mods = append(mods, printModName(m))
			}
		}
		items = append(items, M{"qty": i["qty"], "name": i["name"], "cents": i64(i["qty"]) * i64(i["price_cents"]), "mods": mods, "note": i["note"]})
	}
	var table any
	if truthy(o["table_id"]) {
		if table, err = c.Val(`SELECT label FROM tables WHERE id = ?`, o["table_id"]); err != nil && !store.IsNoRows(err) {
			return nil, err
		}
	}
	pays, err := c.All(`SELECT p.method, p.amount_cents, p.tip_cents, p.label FROM payments p JOIN bill_orders bo ON bo.bill_id = p.bill_id WHERE bo.order_id = ? AND p.status = 'paid' ORDER BY p.id`, o["id"])
	if err != nil {
		return nil, err
	}
	payments := []M{}
	for _, p := range pays {
		payments = append(payments, M{"method": p["method"], "label": p["label"], "cents": i64(p["amount_cents"]) + i64(p["tip_cents"])})
	}
	var logo any
	if v := s["logo_version"]; v != "" && v != "0" {
		l := ""
		if c.Slug() != "main" {
			l = "&l=" + c.Slug()
		}
		logo = "/api/public/logo?v=" + v + l
	}
	var proof any
	if str(o["fulfillment"]) == "delivery" && c.Has("proofFor") {
		if proof, err = c.G("proofFor", o["id"]); err != nil {
			return nil, err
		}
	}
	at := o["paid_at"]
	if !truthy(at) {
		at = o["created_at"]
	}
	return M{
		"business": M{"name": s["business_name"], "accent": s["accent"], "logo": logo, "unit": s["unit_label"]},
		"number":   o["number"], "at": at, "table": table, "name": o["customer_name"], "fulfillment": orNil(o["fulfillment"]),
		"items": items, "subtotalCents": o["subtotal_cents"], "discountCents": o["discount_cents"], "promo": o["promo_code"], "taxCents": o["tax_cents"], "feeCents": i64(o["fee_cents"]),
		"giftCents": i64(o["gift_cents"]), "tipCents": o["tip_cents"], "totalCents": o["total_cents"], "method": o["payment_method"], "paid": truthy(o["paid_at"]), "status": o["status"],
		"payments": payments, "proof": proof, "currency": s["currency"], "taxRate": f64(s["tax_rate"]),
		"surchargeCents": i64(o["surcharge_cents"]), "taxExempt": truthy(o["tax_exempt"]), "footer": s["receipt_footer"],
	}, nil
}

func (c *C) proEmailReceipt(o store.Row, to, base string) (bool, error) {
	if !emailEnabled() || to == "" {
		return false, nil
	}
	s := c.S()
	r, err := c.proReceiptData(o)
	if err != nil {
		return false, err
	}
	ls := []string{}
	for _, i := range r["items"].([]M) {
		m := ""
		if ms := i["mods"].([]string); len(ms) > 0 {
			m = " (" + strings.Join(ms, ", ") + ")"
		}
		ls = append(ls, fmt.Sprintf("%v × %s%s  %s", i["qty"], str(i["name"]), m, printMoney(i64(i["cents"]))))
	}
	tot := []string{"Subtotal " + printMoney(i64(r["subtotalCents"]))}
	if i64(r["discountCents"]) != 0 {
		tot = append(tot, "Discount −"+printMoney(i64(r["discountCents"])))
	}
	tot = append(tot, "Tax "+printMoney(i64(r["taxCents"])))
	if i64(r["feeCents"]) != 0 {
		tot = append(tot, "Delivery "+printMoney(i64(r["feeCents"])))
	}
	if i64(r["tipCents"]) != 0 {
		tot = append(tot, "Tip "+printMoney(i64(r["tipCents"])))
	}
	tot = append(tot, "Total "+printMoney(i64(r["totalCents"])))
	tok, err := c.proReceiptToken(i64(o["id"]))
	if err != nil {
		return false, err
	}
	extra := ""
	if pm, ok := r["proof"].(M); ok && pm != nil {
		what := "signature is"
		if truthy(pm["photo"]) && truthy(pm["signature"]) {
			what = "photo and signature are"
		} else if truthy(pm["photo"]) {
			what = "photo is"
		}
		extra = "\n\nYour delivery " + what + " on the receipt."
	}
	ok, err := emailGuest(to, emailMsg{Kind: "receipt", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("Receipt for order #%v", o["number"]), Message: "Thanks for visiting!\n\n" + strings.Join(ls, "\n") + "\n\n" + strings.Join(tot, "\n") + extra,
		Link: base + "/r/" + str(tok), Accent: s["accent"], Button: "View receipt"})
	if err != nil {
		return false, nil
	}
	return ok, nil
}

func (c *C) proOrderByReceipt(t string) (store.Row, error) {
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{16,30}$`).MatchString(t) {
		return nil, nil
	}
	return c.One(`SELECT * FROM orders WHERE receipt_token = ?`, t)
}

/* ---------- card readers ---------- */

func (c *C) proFinishCharge(ch store.Row, piID any) error {
	if str(ch["status"]) == "paid" {
		return nil
	}
	r, err := c.Run(`UPDATE terminal_charges SET status = 'paid', done_at = ? WHERE id = ? AND status <> 'paid'`, store.Now(), ch["id"])
	if err != nil || r.Changes == 0 {
		return err
	}
	bill, err := c.One(`SELECT * FROM bills WHERE id = ?`, ch["bill_id"])
	if err != nil {
		return err
	}
	share, _ := jparse(orNil(ch["share"]), M{}).(map[string]any)
	if share == nil {
		share = M{}
	}
	label := share["label"]
	if !truthy(label) {
		label = "Card reader"
	}
	ids := share["itemIds"]
	if ids == nil {
		ids = []any{}
	}
	idsJ, _ := json.Marshal(ids)
	if !truthy(piID) {
		piID = ch["pi_id"]
	}
	if _, err := c.Run(`INSERT INTO payments (bill_id, amount_cents, tip_cents, method, status, label, items, user_id, paid_at, stripe_session) VALUES (?, ?, ?, 'card', 'paid', ?, ?, ?, ?, ?)`,
		ch["bill_id"], ch["amount_cents"], ch["tip_cents"], label, string(idsJ), ch["user_id"], store.Now(), piID); err != nil {
		return err
	}
	var uid *int64
	if ch["user_id"] != nil {
		v := i64(ch["user_id"])
		uid = &v
	}
	name := "card reader"
	if err := c.Tx.Audit(c.Ctx, uid, &name, "terminal.paid", fmt.Sprintf("%s on %s", printMoney(i64(ch["amount_cents"])+i64(ch["tip_cents"])), str(ch["reader_id"])), ""); err != nil {
		return err
	}
	if bill != nil {
		if _, err := c.G("settleBill", bill); err != nil {
			return err
		}
	}
	c.Notify("orders")
	c.Emit("staff", "terminal", M{"id": ch["id"], "status": "paid"})
	return nil
}

func proShareLabel(b M) string {
	if truthy(b["label"]) {
		return str(b["label"])
	}
	switch str(b["split"]) {
	case "even":
		return fmt.Sprintf("1 of %v", b["ways"])
	case "items":
		return "Own items"
	}
	return "Card reader"
}

func proJoinNumbers(v any) string {
	parts := []string{}
	switch l := v.(type) {
	case []any:
		for _, x := range l {
			parts = append(parts, fmt.Sprint(x))
		}
	case []int64:
		for _, x := range l {
			parts = append(parts, itoa(x))
		}
	}
	return strings.Join(parts, ", #")
}

// proStartReaderCharge starts a charge on a reader: whole order, or a share of a check.
func (c *C) proStartReaderCharge(b M, user *auth.User) (M, error) {
	readerID := str(b["readerId"])
	isSq := strings.HasPrefix(readerID, "sq_")
	if !isSq {
		if err := proNeedStripe(); err != nil {
			return nil, err
		}
	}
	var bill any
	if truthy(b["billId"]) {
		r, err := c.One(`SELECT * FROM bills WHERE id = ? AND status = 'open'`, b["billId"])
		if err != nil {
			return nil, err
		}
		if r != nil {
			bill = r
		}
	} else if truthy(b["orderId"]) {
		o, err := c.One(`SELECT * FROM orders WHERE id = ?`, b["orderId"])
		if err != nil {
			return nil, err
		}
		if o == nil || str(o["status"]) == "void" || truthy(o["paid_at"]) {
			return nil, conflict("This order is already closed")
		}
		if bill, err = c.G("billFor", M{"orderId": o["id"]}); err != nil {
			return nil, err
		}
	}
	if !truthy(bill) {
		return nil, conflict("That check is already settled")
	}
	sv, err := c.G("billSummary", bill)
	if err != nil {
		return nil, err
	}
	sum, _ := sv.(M)
	if sum == nil || i64(sum["remainingCents"]) <= 0 {
		return nil, conflict("Nothing left to pay")
	}
	sb := M{"split": "full"}
	for k, v := range b {
		sb[k] = v
	}
	av, err := c.G("shareAmount", sum, sb)
	if err != nil {
		return nil, err
	}
	amount := i64(av)
	total := amount + i64(b["tipCents"])
	s := c.S()
	billID := i64(store.Row(asRow(bill))["id"])
	ids := b["itemIds"]
	if ids == nil {
		ids = []any{}
	}
	shareJ := hardwareOrderedJSON([]string{"label", "itemIds"}, M{"label": proShareLabel(b), "itemIds": ids})
	var uid any
	if user != nil {
		uid = user.ID
	}
	nums := proJoinNumbers(sum["numbers"])
	if isSq {
		cid, err := c.G("squareCharge", readerID[3:], total, "Order #"+nums)
		if err != nil {
			return nil, err
		}
		res, err := c.Run(`INSERT INTO terminal_charges (bill_id, reader_id, pi_id, amount_cents, tip_cents, share, user_id) VALUES (?,?,?,?,?,?,?)`, billID, readerID, "sqc:"+fmt.Sprint(cid), amount, i64(b["tipCents"]), shareJ, uid)
		if err != nil {
			return nil, err
		}
		if err := c.AuditAs(user, "terminal.charge", fmt.Sprintf("%s on Square order #%s", printMoney(total), nums), ""); err != nil {
			return nil, err
		}
		return M{"id": res.LastID, "amountCents": total, "status": "waiting"}, nil
	}
	pi, err := proStripe(c.Ctx, "POST", "/payment_intents", "amount", itoa(total), "currency", strings.ToLower(s["currency"]), "payment_method_types[]", "card_present", "capture_method", "automatic",
		"metadata[loc]", c.Slug(), "metadata[bill_id]", itoa(billID), "description", fmt.Sprintf("%s order #%s", s["business_name"], nums))
	if err != nil {
		return nil, err
	}
	res, err := c.Run(`INSERT INTO terminal_charges (bill_id, reader_id, pi_id, amount_cents, tip_cents, share, user_id) VALUES (?,?,?,?,?,?,?)`, billID, readerID, pi["id"], amount, i64(b["tipCents"]), shareJ, uid)
	if err != nil {
		return nil, err
	}
	if _, err := proStripe(c.Ctx, "POST", "/terminal/readers/"+readerID+"/process_payment_intent", "payment_intent", str(pi["id"])); err != nil {
		_, _ = proStripe(c.Ctx, "POST", "/payment_intents/"+str(pi["id"])+"/cancel")
		// Node keeps the failed charge row; keep it here too.
		if _, e := c.Run(`UPDATE terminal_charges SET status = 'failed', error = ? WHERE id = ?`, err.Error(), res.LastID); e != nil {
			return nil, e
		}
		return nil, &committedError{HTTPError{Status: 502, Msg: "The reader didn't respond: " + err.Error()}}
	}
	if err := c.AuditAs(user, "terminal.charge", fmt.Sprintf("%s order #%s", printMoney(total), nums), ""); err != nil {
		return nil, err
	}
	return M{"id": res.LastID, "amountCents": total, "status": "waiting"}, nil
}

// asRow reads a hook's row result (store.Row or M).
func asRow(v any) map[string]any {
	switch x := v.(type) {
	case map[string]any:
		return x
	}
	return map[string]any{}
}

func (c *C) proReaderChargeStatus(id int64) (M, error) {
	ch, err := c.One(`SELECT * FROM terminal_charges WHERE id = ?`, id)
	if err != nil || ch == nil {
		return nil, err
	}
	pid := str(ch["pi_id"])
	if str(ch["status"]) == "waiting" && strings.HasPrefix(pid, "sqc:") {
		sv, err := c.G("squareChargeStatus", pid[4:])
		if err != nil {
			return nil, err
		}
		st := asRow(sv)
		switch str(st["status"]) {
		case "COMPLETED":
			ref := any(pid)
			if truthy(st["paymentId"]) {
				ref = "square:" + str(st["paymentId"])
			}
			if err := c.proFinishCharge(ch, ref); err != nil {
				return nil, err
			}
		case "CANCELED":
			if _, err := c.Run(`UPDATE terminal_charges SET status = 'cancelled', error = ? WHERE id = ?`, orNil(st["reason"]), ch["id"]); err != nil {
				return nil, err
			}
		}
	} else if str(ch["status"]) == "waiting" && proStripeEnabled() {
		pi, _ := proStripe(c.Ctx, "GET", "/payment_intents/"+pid)
		if pi != nil {
			if str(pi["status"]) == "succeeded" {
				if err := c.proFinishCharge(ch, pi["id"]); err != nil {
					return nil, err
				}
			} else if le, ok := pi["last_payment_error"].(map[string]any); ok && le != nil {
				msg := str(le["message"])
				if msg == "" {
					msg = "Card declined"
				}
				if _, err := c.Run(`UPDATE terminal_charges SET error = ? WHERE id = ?`, msg, ch["id"]); err != nil {
					return nil, err
				}
			} else if str(pi["status"]) == "canceled" {
				if _, err := c.Run(`UPDATE terminal_charges SET status = 'cancelled' WHERE id = ?`, ch["id"]); err != nil {
					return nil, err
				}
			}
		}
	}
	r, err := c.Get(`SELECT * FROM terminal_charges WHERE id = ?`, ch["id"])
	if err != nil {
		return nil, err
	}
	return M{"id": r["id"], "status": r["status"], "error": r["error"], "amountCents": i64(r["amount_cents"]) + i64(r["tip_cents"])}, nil
}

var proShareFields = valid.Ordered(
	"split", valid.Enum("full", "even", "items").Default("full"), "ways", valid.Int().Min(2).Max(20).Optional(), "itemIds", valid.Array(valid.Int()).Max(200).Optional(),
	"tipCents", valid.Int().Min(0).Max(1_000_000).Default(0))
var proChargeExtra = valid.Ordered("readerId", valid.String().Regex(`^tmr_[A-Za-z0-9]+$`), "orderId", valid.Int().Optional(), "billId", valid.Int().Optional(), "label", valid.String().Trim().Max(30).Optional())

// proChargeBody is h.shareSchema.and(z.object({...})): zod reports the share fields, then the share
// refinements (they run even when a field failed), then the extra fields.
func (c *C) proChargeBody() (valid.M, error) {
	errs := []string{}
	left, err := valid.Obj(proShareFields, c.Raw())
	if err != nil {
		errs = append(errs, err.Error())
	}
	raw, _ := c.Raw().(map[string]any)
	split := "full"
	if v, ok := raw["split"]; ok {
		split = fmt.Sprint(v)
	}
	if split == "even" && !truthy(raw["ways"]) {
		errs = append(errs, "input: Pick how many ways to split")
	}
	if l, _ := raw["itemIds"].([]any); split == "items" && len(l) == 0 {
		errs = append(errs, "input: Pick your items")
	}
	right, err := valid.Obj(proChargeExtra, c.Raw())
	if err != nil {
		errs = append(errs, err.Error())
	}
	if len(errs) > 0 {
		return nil, bad(strings.Join(errs, "; "))
	}
	for k, v := range right {
		left[k] = v
	}
	return left, nil
}

/* ---------- booking deposits ---------- */

func (c *C) proDepositOn() (bool, error) {
	on, err := c.G("onlinePayEnabled")
	if err != nil {
		return false, err
	}
	return truthy(on) && f64(c.S()["booking_deposit_cents"]) > 0, nil
}

func (c *C) proDepositCheckout(bk store.Row) (any, error) {
	s := c.S()
	base := c.PublicBase()
	l := ""
	if c.Slug() != "main" {
		l = "l=" + c.Slug() + "&"
	}
	meta := `{"bookingId":` + itoa(i64(bk["id"])) + `}`
	res, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('deposit', ?, 'card', ?, ?)`, bk["deposit_cents"], fmt.Sprintf("Deposit for booking %v", bk["id"]), meta)
	if err != nil {
		return nil, err
	}
	var email any
	if cu, err := c.One(`SELECT email FROM customers WHERE id = ?`, bk["customer_id"]); err != nil {
		return nil, err
	} else if cu != nil {
		email = cu["email"]
	}
	cancel := base + "/account"
	if l != "" {
		cancel += "?" + l[:len(l)-1]
	}
	return c.G("startPay", res.LastID, M{"base": base, "lines": []M{{"name": fmt.Sprintf("%s booking deposit (%s)", s["business_name"], str(bk["start_local"])), "cents": bk["deposit_cents"]}},
		"successUrl": base + "/account?" + l + "deposit={TOKEN}", "cancelUrl": cancel, "email": email, "descr": "Booking deposit"})
}

func (c *C) proRefundDeposit(bk store.Row, why string) (bool, error) {
	if str(bk["deposit_status"]) != "paid" {
		return false, nil
	}
	hv, err := c.G("refundRef", bk["deposit_pi"], bk["deposit_cents"])
	if err != nil {
		return false, err
	}
	how := str(hv)
	st := "refunded"
	note := ""
	if how == "manual" {
		st = "refund_due"
		note = ": refund it by hand in the app they paid with"
	}
	if _, err := c.Run(`UPDATE bookings SET deposit_status = ? WHERE id = ?`, st, bk["id"]); err != nil {
		return false, err
	}
	if err := c.AuditAs(nil, "deposit.refund", fmt.Sprintf("booking %v %s (%s)%s", bk["id"], printMoney(i64(bk["deposit_cents"])), why, note), ""); err != nil {
		return false, err
	}
	if how == "manual" {
		c.alertOwners(c.S()["business_name"]+": refund a deposit", fmt.Sprintf("A %s deposit paid by app needs to be sent back by hand (booking %v).", printMoney(i64(bk["deposit_cents"])), bk["id"]), "refund")
	}
	return how != "manual", nil
}

func (a *App) registerPro(rt *router) {
	a.G["receiptToken"] = func(c *C, args ...any) (any, error) { return c.proReceiptToken(i64(args[0])) }
	a.G["receiptData"] = func(c *C, args ...any) (any, error) { return c.proReceiptData(store.Row(asRow(args[0]))) }
	a.G["emailReceipt"] = func(c *C, args ...any) (any, error) {
		return c.proEmailReceipt(store.Row(asRow(args[0])), str(args[1]), str(args[2]))
	}
	a.G["finishCharge"] = func(c *C, args ...any) (any, error) {
		var pi any
		if len(args) > 1 {
			pi = asRow(args[1])["id"]
		}
		return nil, c.proFinishCharge(store.Row(asRow(args[0])), pi)
	}
	a.G["onIntentSucceeded"] = func(c *C, args ...any) (any, error) {
		pi := asRow(args[0])
		ch, err := c.One(`SELECT * FROM terminal_charges WHERE pi_id = ?`, str(pi["id"]))
		if err != nil || ch == nil {
			return nil, err
		}
		return nil, c.proFinishCharge(ch, pi["id"])
	}
	a.G["startReaderCharge"] = func(c *C, args ...any) (any, error) {
		var u *auth.User
		if len(args) > 1 {
			u, _ = args[1].(*auth.User)
		}
		return c.proStartReaderCharge(asRow(args[0]), u)
	}
	a.G["readerChargeStatus"] = func(c *C, args ...any) (any, error) {
		r, err := c.proReaderChargeStatus(i64(args[0]))
		if r == nil {
			return nil, err
		}
		return r, err
	}
	a.G["orderByReceipt"] = func(c *C, args ...any) (any, error) {
		r, err := c.proOrderByReceipt(str(args[0]))
		if r == nil {
			return nil, err
		}
		return r, err
	}
	a.G["depositOn"] = func(c *C, args ...any) (any, error) { return c.proDepositOn() }
	a.G["startDeposit"] = func(c *C, args ...any) (any, error) {
		on, err := c.proDepositOn()
		if err != nil || !on {
			return nil, err
		}
		cents := int64(f64(c.S()["booking_deposit_cents"]))
		if _, err := c.Run(`UPDATE bookings SET deposit_cents = ?, deposit_status = 'pending' WHERE id = ?`, cents, i64(args[0])); err != nil {
			return nil, err
		}
		bk, err := c.Get(`SELECT * FROM bookings WHERE id = ?`, i64(args[0]))
		if err != nil {
			return nil, err
		}
		u, err := c.proDepositCheckout(bk)
		if err != nil {
			return nil, err
		}
		return M{"url": u}, nil
	}
	a.G["onDepositPaid"] = func(c *C, args ...any) (any, error) {
		p := asRow(args[0])
		meta, _ := jparse(orNil(p["meta"]), M{}).(map[string]any)
		var ref any
		if f, err := c.One(`SELECT refund_ref FROM payments WHERE id = ?`, p["id"]); err != nil {
			return nil, err
		} else if f != nil {
			ref = orNil(f["refund_ref"])
		}
		if _, err := c.Run(`UPDATE bookings SET deposit_status = 'paid', deposit_pi = ? WHERE id = ? AND deposit_status IN ('pending','none')`, ref, i64(meta["bookingId"])); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "deposit.paid", fmt.Sprintf("booking %v %s", meta["bookingId"], printMoney(i64(p["amount_cents"]))), ""); err != nil {
			return nil, err
		}
		c.Notify("bookings")
		return nil, nil
	}
	a.G["onBookingCancel"] = func(c *C, args ...any) (any, error) {
		bk := store.Row(asRow(args[0]))
		var opt map[string]any
		if len(args) > 1 {
			opt = asRow(args[1])
		}
		switch str(bk["deposit_status"]) {
		case "pending":
			_, err := c.Run(`UPDATE bookings SET deposit_status = 'none' WHERE id = ?`, bk["id"])
			return nil, err
		case "paid":
		default:
			return nil, nil
		}
		hours := f64(c.S()["deposit_refund_hours"])
		money := printMoney(i64(bk["deposit_cents"]))
		by := truthy(opt["byBusiness"])
		if by || f64(opt["minutesUntil"]) >= hours*60 {
			why := "cancelled in time"
			if by {
				why = "cancelled by business"
			}
			// Node ignores refund errors here (.catch(() => {})); keep the rest of the request.
			_ = c.Tx.Savepoint(c.Ctx, func() error { _, e := c.proRefundDeposit(bk, why); return e })
			return "Your " + money + " deposit is on its way back to your card.", nil
		}
		if _, err := c.Run(`UPDATE bookings SET deposit_status = 'kept' WHERE id = ?`, bk["id"]); err != nil {
			return nil, err
		}
		return fmt.Sprintf("Cancelled less than %s hours ahead, so the %s deposit is kept.", fmtJSNum(hours), money), nil
	}
	a.G["onBookingNoShow"] = func(c *C, args ...any) (any, error) {
		bk := asRow(args[0])
		if str(bk["deposit_status"]) == "paid" {
			_, err := c.Run(`UPDATE bookings SET deposit_status = 'kept' WHERE id = ?`, bk["id"])
			return nil, err
		}
		return nil, nil
	}
	a.G["onBookingCheckin"] = func(c *C, args ...any) (any, error) {
		bk := asRow(args[0])
		if str(bk["deposit_status"]) != "paid" {
			return nil, nil
		}
		var cid any
		var name, email string
		switch cu := args[1].(type) {
		case *auth.Customer:
			cid, name, email = cu.ID, cu.Name, cu.Email
		default:
			m := asRow(cu)
			cid, name, email = m["id"], str(m["name"]), str(m["email"])
		}
		cv, err := c.G("issueCard", M{"cents": bk["deposit_cents"], "name": "Deposit: " + name, "email": email, "source": "deposit", "method": "card"})
		if err != nil || cv == nil {
			return nil, err
		}
		code := asRow(cv)["code"]
		if _, err := c.Run(`UPDATE bookings SET deposit_status = 'applied', deposit_code = ? WHERE id = ?`, code, bk["id"]); err != nil {
			return nil, err
		}
		c.a.pushToCustomer(c.Ctx, c.Tx, i64(cid), M{"title": c.S()["business_name"] + ": deposit credit", "body": fmt.Sprintf("Your %s deposit comes off your bill. Code %v.", printMoney(i64(bk["deposit_cents"])), code), "tag": "deposit", "url": "/account"})
		return code, nil
	}

	/* ================= Card readers ================= */
	rt.staff("GET /terminal/readers", "staff", func(c *C) error {
		s := c.S()
		sq := []any{}
		if c.Has("squareReaders") {
			v, err := c.G("squareReaders")
			if err != nil {
				return err
			}
			sq = proAnyList(v)
		}
		sqOn := false
		if c.Has("squareOn") {
			v, err := c.G("squareOn")
			if err != nil {
				return err
			}
			sqOn = truthy(v)
		}
		if !proStripeEnabled() {
			test := false
			for _, r := range sq {
				if strings.Contains(str(asRow(r)["type"]), "sandbox") {
					test = true
				}
			}
			return c.JSON(M{"enabled": len(sq) > 0, "square": sqOn, "stripe": false, "readers": sq, "location": nil, "test": test})
		}
		loc := s["terminal_location_id"]
		readers := []any{}
		if loc != "" {
			list, err := proStripe(c.Ctx, "GET", "/terminal/readers?location="+url.QueryEscape(loc)+"&limit=20")
			if err == nil {
				for _, r := range proAnyList(list["data"]) {
					m := asRow(r)
					readers = append(readers, M{"id": m["id"], "label": m["label"], "type": m["device_type"], "status": m["status"], "serial": m["serial_number"], "provider": "stripe"})
				}
			}
		}
		return c.JSON(M{"enabled": true, "stripe": true, "square": sqOn, "test": !strings.HasPrefix(proStripeKey(), "sk_live_"), "location": orNil(loc), "readers": append(readers, sq...)})
	})
	rt.staff("POST /terminal/readers", "manager", func(c *C) error {
		if err := proNeedStripe(); err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("code", valid.String().Trim().Min(3).Max(60), "label", valid.String().Trim().Min(1).Max(40),
			"address", valid.Ordered("line1", valid.String().Trim().Min(1).Max(100), "city", valid.String().Trim().Min(1).Max(60), "state", valid.String().Trim().Max(40).Optional(),
				"postal", valid.String().Trim().Min(1).Max(20), "country", valid.String().Trim().Len(2)).Optional()))
		if err != nil {
			return err
		}
		s := c.S()
		loc := s["terminal_location_id"]
		if loc == "" {
			ad, ok := b["address"].(valid.M)
			if !ok {
				return bad("Enter your business address the first time you add a reader")
			}
			L, err := proStripe(c.Ctx, "POST", "/terminal/locations", "display_name", s["business_name"], "address[line1]", str(ad["line1"]), "address[city]", str(ad["city"]), "address[state]", str(ad["state"]),
				"address[postal_code]", str(ad["postal"]), "address[country]", strings.ToUpper(str(ad["country"])))
			if err != nil {
				return err
			}
			loc = str(L["id"])
			if err := c.Tx.SetSettings(c.Ctx, map[string]string{"terminal_location_id": loc}); err != nil {
				return err
			}
			c.Refresh()
		}
		r, err := proStripe(c.Ctx, "POST", "/terminal/readers", "registration_code", str(b["code"]), "label", str(b["label"]), "location", loc)
		if err != nil {
			return err
		}
		if err := c.Audit("terminal.add", fmt.Sprintf("%s (%v)", str(b["label"]), r["device_type"])); err != nil {
			return err
		}
		return c.JSON(M{"id": r["id"], "label": r["label"], "type": r["device_type"], "status": r["status"]})
	})
	rt.staff("DELETE /terminal/readers/{rid}", "manager", func(c *C) error {
		if err := proNeedStripe(); err != nil {
			return err
		}
		rid := c.Param("rid")
		if !regexp.MustCompile(`^tmr_[A-Za-z0-9]+$`).MatchString(rid) {
			return bad("Bad reader")
		}
		if _, err := proStripe(c.Ctx, "DELETE", "/terminal/readers/"+rid); err != nil {
			return err
		}
		if err := c.Audit("terminal.remove", rid); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /terminal/charge", "staff", func(c *C) error {
		b, err := c.proChargeBody()
		if err != nil {
			return err
		}
		r, err := c.proStartReaderCharge(b, c.U)
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	rt.staff("GET /terminal/charge/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.proReaderChargeStatus(id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		return c.JSON(r)
	})
	rt.staff("POST /terminal/charge/{id}/cancel", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.One(`SELECT * FROM terminal_charges WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if ch == nil || str(ch["status"]) != "waiting" {
			return c.OK()
		}
		pid := str(ch["pi_id"])
		if strings.HasPrefix(pid, "sqc:") {
			if _, err := c.G("squareCancel", pid[4:]); err != nil {
				return err
			}
		} else {
			_, _ = proStripe(c.Ctx, "POST", "/terminal/readers/"+str(ch["reader_id"])+"/cancel_action")
			_, _ = proStripe(c.Ctx, "POST", "/payment_intents/"+pid+"/cancel")
		}
		if _, err := c.Run(`UPDATE terminal_charges SET status = 'cancelled', done_at = ? WHERE id = ?`, store.Now(), ch["id"]); err != nil {
			return err
		}
		if err := c.Audit("terminal.cancel", fmt.Sprintf("charge %v", ch["id"])); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /terminal/charge/{id}/simulate", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		ch, err := c.One(`SELECT * FROM terminal_charges WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if ch != nil && strings.HasPrefix(str(ch["pi_id"]), "sqc:") {
			return c.JSON(M{"ok": true, "note": "The Square test terminal approves on its own."})
		}
		if ch == nil || !strings.HasPrefix(proStripeKey(), "sk_test_") {
			return bad("Only available in test mode")
		}
		if _, err := proStripe(c.Ctx, "POST", "/test_helpers/terminal/readers/"+str(ch["reader_id"])+"/present_payment_method"); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= Receipts ================= */
	rt.pub("GET /api/r/{token}", func(c *C) error {
		o, err := c.proOrderByReceipt(c.Param("token"))
		if err != nil {
			return err
		}
		if o == nil || str(o["status"]) == "void" {
			return notFound("This receipt link is not valid.")
		}
		r, err := c.proReceiptData(o)
		if err != nil {
			return err
		}
		return c.JSON(r)
	}, a.publicLim())
	rt.staff("GET /orders/{id}/receipt", "staff", func(c *C) error {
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
		t, err := c.proReceiptToken(id)
		if err != nil {
			return err
		}
		link := c.PublicBase() + "/r/" + str(t)
		r, err := c.proReceiptData(o)
		if err != nil {
			return err
		}
		svg, err := qrSVG(link, 1, "", "", false)
		if err != nil {
			return err
		}
		r["token"], r["link"], r["svg"], r["email"], r["emailEnabled"] = t, link, svg, orNil(o["contact_email"]), emailEnabled()
		return c.JSON(r)
	})
	rt.staff("POST /orders/{id}/receipt/email", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("email", valid.String().Trim().Email().Max(120)))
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
		if !emailEnabled() {
			return fail(503, "Email is not set up. Add SMTP settings in Railway.")
		}
		ok, err := c.proEmailReceipt(o, str(b["email"]), c.PublicBase())
		if err != nil {
			return err
		}
		if !ok {
			return fail(502, "The email didn't send. Check the address.")
		}
		if err := c.Audit("receipt.email", fmt.Sprintf("#%v", o["number"])); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= Booking deposits ================= */
	rt.pub("POST /api/c/bookings/{id}/deposit", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		bk, err := c.One(`SELECT * FROM bookings WHERE id = ? AND customer_id = ? AND status = 'booked' AND deposit_status = 'pending'`, id, cu.ID)
		if err != nil {
			return err
		}
		if bk == nil {
			return conflict("Nothing to pay for this booking")
		}
		u, err := c.proDepositCheckout(bk)
		if err != nil {
			return err
		}
		return c.JSON(M{"url": u})
	})
	rt.pub("POST /api/c/deposit/confirm", func(c *C) error {
		if _, err := c.requireCustomer(); err != nil {
			return err
		}
		tok := ""
		if m, ok := c.Raw().(map[string]any); ok && m["sessionId"] != nil {
			tok = fmt.Sprint(m["sessionId"])
		}
		var p store.Row
		var err error
		if regexp.MustCompile(`^[A-Za-z0-9_-]{20,30}$`).MatchString(tok) {
			if p, err = c.One(`SELECT p.* FROM payments p WHERE p.pay_token = ? AND p.kind = 'deposit'`, tok); err != nil {
				return err
			}
		}
		if p == nil {
			return c.JSON(M{"ok": false})
		}
		if str(p["status"]) != "paid" {
			if _, err := c.G("verifyPayment", p); err != nil {
				return err
			}
		}
		st, err := c.Val(`SELECT status FROM payments WHERE id = ?`, p["id"])
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": str(st) == "paid"})
	})
	// unpaid deposits release their slot after 30 minutes
	a.every("pro.deposits", time.Minute, func(c *C) error {
		stale, err := c.All(`SELECT id FROM bookings WHERE status = 'booked' AND deposit_status = 'pending' AND created_at < datetime('now','-32 minutes')`)
		if err != nil {
			return err
		}
		for _, b := range stale {
			if _, err := c.Run(`UPDATE bookings SET status = 'cancelled', deposit_status = 'none' WHERE id = ?`, b["id"]); err != nil {
				return err
			}
		}
		if len(stale) > 0 {
			c.Notify("bookings")
		}
		return nil
	})
}

func proAnyList(v any) []any {
	switch l := v.(type) {
	case []any:
		return l
	case []M:
		out := make([]any, len(l))
		for i, x := range l {
			out[i] = x
		}
		return out
	}
	return []any{}
}
