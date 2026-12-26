package server

// Port of pettycash.js (round 64, migrations/0095): the petty cash box, apart from the register drawer and paid-outs.
// One table petty_cash: 'topup' (money in, today), 'spend' (money out: spending type from monthbudgetCats, what, note,
// the day spent, receipt in assets petty:<id>) and 'count' (counted amount and the balance expected then, today).
// Balance = last count + top-ups - spends entered after it. A count off by more than $5 pushes the owners (tag
// budget:petty:<id>). Routes for managers (GET also accountants): GET /petty-cash?month=, POST /petty-cash/topup,
// POST /petty-cash/spend, PUT/DELETE /petty-cash/spend/{id} (assertOpen on its day), PUT/GET /petty-cash/spend/{id}/receipt,
// POST /petty-cash/count. Spends count in the monthly budgets (monthbudget.go, pettyCents). Needs you petty-receipts
// (info, sales/books) while 3+ spends from the last 14 days have no receipt.

import (
	"encoding/base64"
	"fmt"
	"math"
	"strings"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerPettyCash) }

const (
	pettycashMax   = 10000000
	pettycashAlert = 500
)

func pettycashUSD(c int64) string {
	if c < 0 {
		return "-" + watchMoney(-c)
	}
	return watchMoney(c)
}

func pettycashLen(s string) int { return len(utf16.Encode([]rune(s))) }

func (c *C) pettycashBalance() (int64, error) {
	last, err := c.One(`SELECT id, amount_cents FROM petty_cash WHERE kind = 'count' ORDER BY id DESC LIMIT 1`)
	if err != nil {
		return 0, err
	}
	var from, start int64
	if last != nil {
		from, start = i64(last["id"]), i64(last["amount_cents"])
	}
	moved, err := c.Val(`SELECT COALESCE(SUM(CASE WHEN kind = 'topup' THEN amount_cents WHEN kind = 'spend' THEN -amount_cents ELSE 0 END), 0) c FROM petty_cash WHERE id > ?`, from)
	if err != nil {
		return 0, err
	}
	return start + i64(moved), nil
}

const pettycashSelect = `SELECT p.*, u.name by_name, (SELECT 1 FROM assets a WHERE a.key = 'petty:' || p.id) has_receipt FROM petty_cash p LEFT JOIN users u ON u.id = p.user_id`

func pettycashItem(r store.Row) M {
	x := M{"id": r["id"], "kind": r["kind"], "day": r["day"], "amountCents": i64(r["amount_cents"]), "by": orNil(r["by_name"]), "note": str(r["note"]), "createdAt": r["created_at"]}
	switch str(r["kind"]) {
	case "spend":
		cat := str(r["category"])
		lab := ""
		if cat != "" {
			lab = monthbudgetLabel(cat)
		}
		x["type"], x["typeLabel"], x["what"], x["receipt"] = r["category"], lab, str(r["what"]), r["has_receipt"] != nil
	case "count":
		x["expectedCents"] = i64(r["expected_cents"])
		x["diffCents"] = i64(r["amount_cents"]) - i64(r["expected_cents"])
	}
	return x
}

func (c *C) pettycashItemOf(id any) (M, error) {
	r, err := c.Get(pettycashSelect+` WHERE p.id = ?`, id)
	if err != nil {
		return nil, err
	}
	return pettycashItem(r), nil
}

func (c *C) pettycashView(ym, today string) (M, error) {
	first, last := ym+"-01", fmt.Sprintf("%s-%02d", ym, monthbudgetDim(ym))
	rows, err := c.All(pettycashSelect+` WHERE p.day >= ? AND p.day <= ? ORDER BY p.day DESC, p.id DESC`, first, last)
	if err != nil {
		return nil, err
	}
	list := []M{}
	var topped, spent, diff int64
	spends, missing := 0, 0
	byCents, byCount := map[string]int64{}, map[string]int{}
	for _, r := range rows {
		x := pettycashItem(r)
		list = append(list, x)
		switch str(r["kind"]) {
		case "topup":
			topped += i64(r["amount_cents"])
		case "spend":
			spent += i64(r["amount_cents"])
			spends++
			if x["receipt"] != true {
				missing++
			}
			byCents[str(r["category"])] += i64(r["amount_cents"])
			byCount[str(r["category"])]++
		case "count":
			diff += i64(x["diffCents"])
		}
	}
	byType, types := []M{}, []M{}
	for _, k := range monthbudgetCats {
		types = append(types, M{"key": k, "label": monthbudgetLabel(k)})
		if byCount[k] > 0 {
			byType = append(byType, M{"key": k, "label": monthbudgetLabel(k), "count": byCount[k], "cents": byCents[k]})
		}
	}
	lc, err := c.One(pettycashSelect + ` WHERE p.kind = 'count' ORDER BY p.id DESC LIMIT 1`)
	if err != nil {
		return nil, err
	}
	var lastCount any
	if lc != nil {
		lastCount = pettycashItem(lc)
	}
	bal, err := c.pettycashBalance()
	if err != nil {
		return nil, err
	}
	return M{"month": ym, "monthName": monthbudgetName(ym), "today": today, "balanceCents": bal, "lastCount": lastCount,
		"totals": M{"toppedUpCents": topped, "spentCents": spent, "spends": spends, "countDiffCents": diff},
		"byType": byType, "missingReceipts": missing, "alertCents": pettycashAlert, "types": types, "list": list}, nil
}

// pettycashReceiptsDue is pettyReceiptsDue(): nil unless 3+ spends from the last 14 days have no receipt.
func (c *C) pettycashReceiptsDue() (M, error) {
	today := opsToday(c)
	n, err := c.N(`SELECT COUNT(*) n FROM petty_cash p WHERE p.kind = 'spend' AND p.day >= ? AND p.day <= ? AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.key = 'petty:' || p.id)`, addDays(today, -13), today)
	if err != nil {
		return nil, err
	}
	if n < 3 {
		return nil, nil
	}
	return M{"count": n, "title": fmt.Sprintf("%d petty cash spends have no receipt", n), "detail": "From the last 14 days. Add a photo of each receipt on the Petty cash page."}, nil
}

func pettycashWhole(v any, lo, hi float64) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < lo || f > hi {
		return 0, false
	}
	return int64(f), true
}

func pettycashAmount(v any) (int64, error) {
	n, ok := pettycashWhole(v, 1, pettycashMax)
	if !ok {
		return 0, bad("Give an amount from $0.01 to $100,000")
	}
	return n, nil
}

func pettycashNote(v any) (string, error) {
	if v == nil {
		return "", nil
	}
	s, ok := v.(string)
	if !ok || pettycashLen(strings.TrimSpace(s)) > 200 {
		return "", bad("Keep the note under 200 characters")
	}
	return strings.TrimSpace(s), nil
}

func pettycashType(v any) (string, error) {
	s, ok := v.(string)
	if !ok || !monthbudgetIs(s) {
		return "", bad("Pick what kind of spending it was")
	}
	return s, nil
}

func pettycashWhat(v any) (string, error) {
	s, _ := v.(string)
	s = strings.TrimSpace(s)
	if s == "" {
		return "", bad("Say what it was for")
	}
	if pettycashLen(s) > 80 {
		return "", bad("Keep what it was for under 80 characters")
	}
	return s, nil
}

func pettycashDay(v any, today string) (string, error) {
	if v == nil || v == "" {
		return today, nil
	}
	s, ok := v.(string)
	if !ok || !caterholdValidDay(s) {
		return "", bad("Pick the day it was spent")
	}
	if s > today {
		return "", bad("The day can't be in the future")
	}
	return s, nil
}

type pettycashFile struct {
	mime string
	buf  []byte
}

func pettycashReceipt(v any) (*pettycashFile, error) {
	s, ok := v.(string)
	if !ok || len(s) > 1_400_000 {
		return nil, bad("Upload a photo or a PDF")
	}
	x := ownerFileRE.FindStringSubmatch(s)
	if x == nil {
		return nil, bad("Upload a photo or a PDF")
	}
	buf, err := base64.StdEncoding.DecodeString(x[3])
	if err != nil {
		buf, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(x[3], "="))
	}
	sig := map[string][]byte{"png": {0x89, 0x50, 0x4e, 0x47}, "jpeg": {0xff, 0xd8, 0xff}, "webp": {0x52, 0x49, 0x46, 0x46}, "": {0x25, 0x50, 0x44, 0x46}}[x[2]]
	okSig := len(buf) >= len(sig)
	for i := 0; okSig && i < len(sig); i++ {
		okSig = buf[i] == sig[i]
	}
	if len(buf) > 1_000_000 || !okSig {
		return nil, bad("That file is not valid (max 1 MB)")
	}
	return &pettycashFile{x[1], buf}, nil
}

func (c *C) pettycashSaveReceipt(id any, f *pettycashFile) error {
	_, err := c.Run(`INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`, fmt.Sprintf("petty:%d", i64(id)), f.mime, f.buf)
	return err
}

func (c *C) pettycashBody() map[string]any {
	b, ok := c.Raw().(map[string]any)
	if !ok {
		return map[string]any{}
	}
	return b
}

func (c *C) pettycashWithBalance(id any) (M, error) {
	x, err := c.pettycashItemOf(id)
	if err != nil {
		return nil, err
	}
	if x["balanceCents"], err = c.pettycashBalance(); err != nil {
		return nil, err
	}
	return x, nil
}

func (a *App) registerPettyCash(rt *router) {
	spendRow := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		r, err := c.One(`SELECT * FROM petty_cash WHERE id = ? AND kind = 'spend'`, id)
		if err != nil {
			return nil, err
		}
		if r == nil {
			return nil, notFound("Not found")
		}
		return r, nil
	}
	rt.staff("GET /petty-cash", "manager", func(c *C) error {
		today := opsToday(c)
		ym := today[:7]
		if q, ok := c.R.URL.Query()["month"]; ok {
			v := ""
			if len(q) > 0 {
				v = q[0]
			}
			if len(q) != 1 || !monthbudgetMonthRe.MatchString(v) || v < "2000-01" || v > "2100-12" {
				return bad("Pick a month like 2026-01")
			}
			ym = v
		}
		v, err := c.pettycashView(ym, today)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /petty-cash/topup", "manager", func(c *C) error {
		b := c.pettycashBody()
		amount, err := pettycashAmount(b["amountCents"])
		if err != nil {
			return err
		}
		note, err := pettycashNote(b["note"])
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO petty_cash (kind, amount_cents, note, day, user_id) VALUES ('topup', ?, ?, ?, ?)`, amount, note, opsToday(c), c.U.ID)
		if err != nil {
			return err
		}
		d := pettycashUSD(amount)
		if note != "" {
			d += ": " + note
		}
		if err := c.Audit("petty.topup", d); err != nil {
			return err
		}
		c.Notify("cash")
		x, err := c.pettycashWithBalance(r.LastID)
		if err != nil {
			return err
		}
		return c.JSON(x)
	})
	rt.staff("POST /petty-cash/spend", "manager", func(c *C) error {
		b := c.pettycashBody()
		amount, err := pettycashAmount(b["amountCents"])
		if err != nil {
			return err
		}
		typ, err := pettycashType(b["type"])
		if err != nil {
			return err
		}
		what, err := pettycashWhat(b["what"])
		if err != nil {
			return err
		}
		note, err := pettycashNote(b["note"])
		if err != nil {
			return err
		}
		today := opsToday(c)
		day, err := pettycashDay(b["day"], today)
		if err != nil {
			return err
		}
		var rec *pettycashFile
		if rv := b["receipt"]; rv != nil && rv != "" {
			if rec, err = pettycashReceipt(rv); err != nil {
				return err
			}
		}
		if err := c.assertOpen(day); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO petty_cash (kind, amount_cents, category, what, note, day, user_id) VALUES ('spend', ?, ?, ?, ?, ?, ?)`, amount, typ, what, note, day, c.U.ID)
		if err != nil {
			return err
		}
		with := ""
		if rec != nil {
			if err := c.pettycashSaveReceipt(r.LastID, rec); err != nil {
				return err
			}
			with = ", with receipt"
		}
		if err := c.Audit("petty.spend", fmt.Sprintf("%s %s: %s (%s)%s", pettycashUSD(amount), monthbudgetLabel(typ), what, day, with)); err != nil {
			return err
		}
		c.Notify("cash")
		x, err := c.pettycashWithBalance(r.LastID)
		if err != nil {
			return err
		}
		return c.JSON(x)
	})
	rt.staff("PUT /petty-cash/spend/{id}", "manager", func(c *C) error {
		r, err := spendRow(c)
		if err != nil {
			return err
		}
		b := c.pettycashBody()
		amount, typ, what, note, day := i64(r["amount_cents"]), str(r["category"]), str(r["what"]), str(r["note"]), str(r["day"])
		if v, ok := b["amountCents"]; ok {
			if amount, err = pettycashAmount(v); err != nil {
				return err
			}
		}
		if v, ok := b["type"]; ok {
			if typ, err = pettycashType(v); err != nil {
				return err
			}
		}
		if v, ok := b["what"]; ok {
			if what, err = pettycashWhat(v); err != nil {
				return err
			}
		}
		if v, ok := b["note"]; ok {
			if note, err = pettycashNote(v); err != nil {
				return err
			}
		}
		if v, ok := b["day"]; ok {
			if day, err = pettycashDay(v, opsToday(c)); err != nil {
				return err
			}
		}
		if err := c.assertOpen(str(r["day"])); err != nil {
			return err
		}
		if day != str(r["day"]) {
			if err := c.assertOpen(day); err != nil {
				return err
			}
		}
		if _, err := c.Run(`UPDATE petty_cash SET amount_cents = ?, category = ?, what = ?, note = ?, day = ?, updated_at = ? WHERE id = ?`, amount, typ, what, note, day, store.Now(), r["id"]); err != nil {
			return err
		}
		was := ""
		if amount != i64(r["amount_cents"]) {
			was = ", was " + pettycashUSD(i64(r["amount_cents"]))
		}
		if err := c.Audit("petty.spend_edit", fmt.Sprintf("%s %s: %s (%s)%s", pettycashUSD(amount), monthbudgetLabel(typ), what, day, was)); err != nil {
			return err
		}
		c.Notify("cash")
		x, err := c.pettycashWithBalance(r["id"])
		if err != nil {
			return err
		}
		return c.JSON(x)
	})
	rt.staff("DELETE /petty-cash/spend/{id}", "manager", func(c *C) error {
		r, err := spendRow(c)
		if err != nil {
			return err
		}
		if err := c.assertOpen(str(r["day"])); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM petty_cash WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM assets WHERE key = ?`, fmt.Sprintf("petty:%d", i64(r["id"]))); err != nil {
			return err
		}
		if err := c.Audit("petty.spend_delete", fmt.Sprintf("%s %s: %s (%s)", pettycashUSD(i64(r["amount_cents"])), monthbudgetLabel(str(r["category"])), str(r["what"]), str(r["day"]))); err != nil {
			return err
		}
		c.Notify("cash")
		bal, err := c.pettycashBalance()
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "balanceCents": bal})
	})
	rt.staff("PUT /petty-cash/spend/{id}/receipt", "manager", func(c *C) error {
		r, err := spendRow(c)
		if err != nil {
			return err
		}
		rec, err := pettycashReceipt(c.pettycashBody()["dataUrl"])
		if err != nil {
			return err
		}
		if err := c.pettycashSaveReceipt(r["id"], rec); err != nil {
			return err
		}
		if err := c.Audit("petty.receipt", fmt.Sprintf("%s %s: %s (%s)", pettycashUSD(i64(r["amount_cents"])), monthbudgetLabel(str(r["category"])), str(r["what"]), str(r["day"]))); err != nil {
			return err
		}
		c.Notify("cash")
		x, err := c.pettycashItemOf(r["id"])
		if err != nil {
			return err
		}
		return c.JSON(x)
	})
	rt.staff("GET /petty-cash/spend/{id}/receipt", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT mime, data FROM assets WHERE key = ?`, fmt.Sprintf("petty:%d", id))
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		c.W.Header().Set("Content-Type", str(r["mime"]))
		c.W.Header().Set("Cache-Control", "private, max-age=3600")
		data, _ := r["data"].([]byte)
		_, _ = c.W.Write(data)
		return nil
	})
	rt.staff("POST /petty-cash/count", "manager", func(c *C) error {
		b := c.pettycashBody()
		counted, ok := pettycashWhole(b["countedCents"], 0, pettycashMax)
		if !ok {
			return bad("Give the amount counted, from $0 to $100,000")
		}
		note, err := pettycashNote(b["note"])
		if err != nil {
			return err
		}
		expected, err := c.pettycashBalance()
		if err != nil {
			return err
		}
		diff := counted - expected
		r, err := c.Run(`INSERT INTO petty_cash (kind, amount_cents, expected_cents, note, day, user_id) VALUES ('count', ?, ?, ?, ?, ?)`, counted, expected, note, opsToday(c), c.U.ID)
		if err != nil {
			return err
		}
		off := "matches"
		word := "short"
		if diff > 0 {
			word = "over"
		}
		if diff != 0 {
			off = fmt.Sprintf("%s by %s", word, pettycashUSD(int64(math.Abs(float64(diff)))))
		}
		d := fmt.Sprintf("Counted %s, expected %s: %s", pettycashUSD(counted), pettycashUSD(expected), off)
		if note != "" {
			d += " (" + note + ")"
		}
		if err := c.Audit("petty.count", d); err != nil {
			return err
		}
		c.Notify("cash")
		alerted := diff > pettycashAlert || -diff > pettycashAlert
		if alerted {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": fmt.Sprintf("%s: petty cash is %s", c.S()["business_name"], word),
				"body": fmt.Sprintf("%s counted %s in the petty cash box; %s was expected (%s).", c.U.Name, pettycashUSD(counted), pettycashUSD(expected), off),
				"tag":  fmt.Sprintf("budget:petty:%d", r.LastID), "url": "/petty-cash"}, 0)
		}
		x, err := c.pettycashWithBalance(r.LastID)
		if err != nil {
			return err
		}
		x["alerted"] = alerted
		return c.JSON(x)
	})
}
