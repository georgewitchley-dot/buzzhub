package server

// Port of pricequestion.js (round 58): ask a supplier about a price rise (Purchasing > Price watch).
// POST /suppliers/{id}/price-question {preview?, note?, days?} (managers; days 7-365, default 90): a polite email to the
// supplier's email on file listing every item that costs more on the last delivery than the first one in the period
// (priceCreep: first and last unit price, percent up). preview answers {to, subject, body} only; otherwise it is emailed
// like supplier orders, recorded in supplier_price_questions (migrations/0075), audited supplier.price_question and shown
// on the price creep answer as askedOn. At most one email per supplier in 7 days (409).

import (
	"fmt"
	"os"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerPriceQuestion) }

const priceQuestionAgainDays = 7

func priceQuestionDay(d string) string {
	if len(d) < 10 {
		return d
	}
	return fmt.Sprintf("%s %d", warrantyMon[int(atoiSafe(d[5:7]))-1], atoiSafe(d[8:10]))
}

func atoiSafe(s string) int64 {
	var n int64
	for _, r := range s {
		if r < '0' || r > '9' {
			break
		}
		n = n*10 + int64(r-'0')
	}
	return n
}

type priceQuestionMail struct {
	to                 any
	subject, body      string
	items              int
	supplierName, addr string
}

// priceQuestion builds the email. 404 for an unknown supplier, 409 when nothing went up.
func (c *C) priceQuestion(id int64, days int, note string) (*priceQuestionMail, error) {
	sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if sup == nil {
		return nil, notFound("Not found")
	}
	rep, err := c.priceCreep(days)
	if err != nil {
		return nil, err
	}
	var ups []M
	for _, s := range rep["suppliers"].([]M) {
		if i64(s["supplierId"]) != i64(sup["id"]) {
			continue
		}
		for _, l := range s["lines"].([]M) {
			if l["up"] == true {
				ups = append(ups, l)
			}
		}
	}
	name := str(sup["name"])
	if len(ups) == 0 {
		return nil, conflict(fmt.Sprintf("Nothing from %s costs more than %d days ago, so there is nothing to ask about.", name, days))
	}
	lines := make([]string, len(ups))
	for i, l := range ups {
		per := ""
		if u := str(l["unit"]); u != "" {
			per = " / " + u
		}
		lines[i] = fmt.Sprintf("- %s: was %s%s, now %s%s (up %s%%)", str(l["name"]), plusUSD(float64(roundJS(f64(l["firstCents"])))), per,
			plusUSD(float64(roundJS(f64(l["lastCents"])))), per, fmtJSNum(f64(l["pct"])))
	}
	these, this := "these prices have", "these prices"
	if len(ups) == 1 {
		these, this = "this price has", "this price"
	}
	body := fmt.Sprintf("Hello %s,\n\nWe have been going over our deliveries from you in the last %d days and noticed that %s gone up:\n\n%s\n\n", name, days, these, strings.Join(lines, "\n")) +
		fmt.Sprintf("Could you let us know what is behind the increase, and whether there is anything you can do on %s?", this)
	if note != "" {
		body += "\n\n" + note
	}
	body += "\n\nThank you,\n" + c.S()["business_name"]
	m := &priceQuestionMail{to: nil, subject: "A question about our prices", body: body, items: len(ups), supplierName: name, addr: str(sup["email"])}
	if m.addr != "" {
		m.to = m.addr
	}
	return m, nil
}

func (a *App) registerPriceQuestion(rt *router) {
	rt.staff("POST /suppliers/{id}/price-question", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("preview", valid.Bool().Optional(), "note", valid.String().Trim().Max(500).Optional(), "days", valid.Int().Min(7).Max(365).Optional()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		days := 90
		if b["days"] != nil {
			days = int(i64(b["days"]))
		}
		q, err := c.priceQuestion(id, days, str(b["note"]))
		if err != nil {
			return err
		}
		if b["preview"] == true {
			return c.JSON(M{"to": q.to, "subject": q.subject, "body": q.body})
		}
		if q.addr == "" {
			return conflict("This supplier has no email on file.")
		}
		if !emailEnabled() {
			return fail(503, "Email is not set up. Add SMTP settings in Railway.")
		}
		today := c.ownerToday()
		last, err := c.Val(`SELECT asked_on FROM supplier_price_questions WHERE supplier_id = ? ORDER BY asked_on COLLATE "C" DESC, id DESC LIMIT 1`, id)
		if err != nil {
			return err
		}
		if l := str(last); l != "" && l > addDays(today, -priceQuestionAgainDays) {
			return conflict(fmt.Sprintf("You already asked %s about prices on %s. You can ask again from %s.", q.supplierName, priceQuestionDay(l), priceQuestionDay(addDays(l, priceQuestionAgainDays))))
		}
		s := c.S()
		ok, err := emailGuest(q.addr, emailMsg{Kind: "price-question", Slug: c.Slug(), BusinessName: s["business_name"], Subject: q.subject, Message: q.body, Link: os.Getenv("PUBLIC_URL"), Accent: s["accent"], Button: s["business_name"]})
		if !ok || err != nil {
			return fail(502, "The email could not be sent. Try again in a minute.")
		}
		if _, err := c.Run(`INSERT INTO supplier_price_questions (supplier_id, asked_on, to_email, subject, body, items, by_id) VALUES (?,?,?,?,?,?,?)`,
			id, today, q.addr, q.subject, q.body, q.items, c.U.ID); err != nil {
			return err
		}
		plural := "s"
		if q.items == 1 {
			plural = ""
		}
		if err := c.Audit("supplier.price_question", fmt.Sprintf("%s: asked about %d price rise%s (%s)", q.supplierName, q.items, plural, q.addr)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"ok": true, "to": q.addr, "subject": q.subject, "askedOn": today})
	})
}
