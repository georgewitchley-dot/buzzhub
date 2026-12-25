package server

// Port of the quote acceptance part of caterhold.js: the client's quote page /quote/<quote_token> (a link on the quote,
// made the first time it is needed for a booked event with a price) shows the quote and an "Accept this quote" form:
// the client types their full name and ticks "I agree to the quote and its terms". That records accepted_at,
// accepted_name, accepted_total_cents and the client's IP on the event (the latest) and a row in catering_quote_accepts
// (every acceptance), audits it (catering.accept) and tells owners (push tag cat-accept-<id>). Once accepted it can't be
// accepted again unless the total changes afterwards: then the event shows "Changed since accepted" and the client can
// accept the new total. With the catering_require_accept setting on (default off), the /cpay pay link sends the client
// to the quote page to accept first.
// GET /api/catering-quote/{token}, POST /api/catering-quote/{token}/accept {name, agree}.

import (
	"fmt"
	"strings"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerCatQuote) }

// catquoteAccepted is the latest acceptance and whether the total changed since (nil if never). total is the event's
// total now (nil without a price).
func (c *C) catquoteAccepted(h store.Row, total any) (any, error) {
	if str(h["accepted_at"]) == "" {
		return nil, nil
	}
	n, err := c.N(`SELECT COUNT(*) n FROM catering_quote_accepts WHERE hold_id = ?`, h["id"])
	if err != nil {
		return nil, err
	}
	changed := total == nil || h["accepted_total_cents"] == nil || i64(total) != i64(h["accepted_total_cents"])
	var at any
	if h["accepted_total_cents"] != nil {
		at = i64(h["accepted_total_cents"])
	}
	return M{"name": str(h["accepted_name"]), "at": h["accepted_at"], "totalCents": at, "changed": changed, "times": n}, nil
}

func (c *C) catquoteRequire() bool { return c.S()["catering_require_accept"] == "1" }

// catquoteOpen: the client can accept the quote of a booked event with a price.
func catquoteOpen(h store.Row) bool {
	st := str(h["status"])
	return (st == "held" || st == "used") && h["price_cents"] != nil
}

// catquoteLink is the client's quote page link (made the first time), or "" when the event can't be accepted.
func (c *C) catquoteLink(h store.Row, base string) (string, error) {
	if base == "" || !catquoteOpen(h) {
		return "", nil
	}
	t := str(h["quote_token"])
	if t == "" {
		t = caterholdToken(18)
		if _, err := c.Run(`UPDATE catering_holds SET quote_token = ? WHERE id = ?`, t, h["id"]); err != nil {
			return "", err
		}
		h["quote_token"] = t
	}
	return base + "/quote/" + t + c.caterholdLocQ(), nil
}

// catquoteNeedsAccept: true when the client has to accept (again) before paying, with catering_require_accept on.
func (c *C) catquoteNeedsAccept(h store.Row) (bool, error) {
	m, err := c.caterholdMoney(h)
	if err != nil {
		return false, err
	}
	acc, err := c.catquoteAccepted(h, m["totalCents"])
	if err != nil {
		return false, err
	}
	return acc == nil || acc.(M)["changed"] == true, nil
}

func (c *C) catquotePublic(x store.Row) (M, error) {
	v, err := c.caterholdInvoice(x, c.PublicBase())
	if err != nil {
		return nil, err
	}
	open := catquoteOpen(x)
	biz := v["business"].(M)
	ev := v["event"].(M)
	cl := v["client"].(M)
	dep := v["deposit"].(M)
	var acc any
	canAccept := open
	if a, ok := v["accepted"].(M); ok {
		acc = M{"name": a["name"], "at": a["at"], "totalCents": a["totalCents"], "changed": a["changed"]}
		canAccept = open && a["changed"] == true
	}
	return M{"kind": v["kind"], "number": v["number"], "issuedOn": v["issuedOn"],
		"business": M{"name": biz["name"], "address": biz["address"], "phone": biz["phone"], "accent": c.S()["accent"]},
		"event":    M{"name": ev["name"], "eventDate": ev["eventDate"], "day": ev["day"], "booked": open},
		"client":   M{"name": cl["name"], "note": cl["note"]}, "hasPrice": v["hasPrice"], "lines": v["lines"], "subtotalCents": v["subtotalCents"],
		"taxCents": v["taxCents"], "taxLabel": v["taxLabel"], "servicePct": v["servicePct"], "serviceCents": v["serviceCents"], "totalCents": v["totalCents"],
		"tipText": v["tipText"], "paidCents": v["paidCents"], "balanceCents": v["balanceCents"],
		"deposit": M{"pct": dep["pct"], "dueCents": dep["dueCents"], "dueOn": dep["dueOn"]}, "payLink": v["payLink"], "payPart": v["payPart"], "payCents": v["payCents"],
		"accepted": acc, "canAccept": canAccept, "requireAccept": v["requireAccept"], "currency": c.S()["currency"]}, nil
}

func (a *App) registerCatQuote(rt *router) {
	byQuote := func(c *C) (store.Row, error) {
		t := c.Param("token")
		if !caterholdPayTokRE.MatchString(t) {
			return nil, notFound("This quote link is not valid. Ask us for a new one.")
		}
		x, err := c.One(`SELECT * FROM catering_holds WHERE quote_token = ?`, t)
		if err != nil {
			return nil, err
		}
		if x == nil {
			return nil, notFound("This quote link is not valid. Ask us for a new one.")
		}
		return x, nil
	}
	rt.pub("GET /api/catering-quote/{token}", func(c *C) error {
		x, err := byQuote(c)
		if err != nil {
			return err
		}
		v, err := c.catquotePublic(x)
		if err != nil {
			return err
		}
		c.W.Header().Set("Cache-Control", "no-store")
		return c.JSON(v)
	}, a.publicLim())
	rt.pub("POST /api/catering-quote/{token}/accept", func(c *C) error {
		x, err := byQuote(c)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("name", valid.String().Max(500).Default(""), "agree", valid.Bool().Default(false)))
		if err != nil {
			return err
		}
		if st := str(x["status"]); st != "held" && st != "used" {
			return conflict("This event is no longer booked. Contact us.")
		}
		if x["price_cents"] == nil {
			return conflict("This quote has no price yet. Contact us.")
		}
		name := strings.Join(strings.Fields(str(b["name"])), " ")
		if n := len(utf16.Encode([]rune(name))); n < 2 {
			return bad("Type your full name to accept the quote.")
		} else if n > 80 {
			return bad("Keep your name under 80 characters")
		}
		if b["agree"] != true {
			return bad("Tick the box to agree to the quote and its terms.")
		}
		m, err := c.caterholdMoney(x)
		if err != nil {
			return err
		}
		total := i64(m["totalCents"])
		again := str(x["accepted_at"]) != ""
		if again && x["accepted_total_cents"] != nil && i64(x["accepted_total_cents"]) == total {
			return conflict("This quote is already accepted. Thank you!")
		}
		ip := any(nil)
		if s := c.IP(); s != "" {
			ip = s
		}
		if _, err := c.Run(`INSERT INTO catering_quote_accepts (hold_id, name, total_cents, ip) VALUES (?,?,?,?)`, x["id"], name, total, ip); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE catering_holds SET accepted_at = datetime('now'), accepted_name = ?, accepted_total_cents = ?, accepted_ip = ? WHERE id = ?`, name, total, ip, x["id"]); err != nil {
			return err
		}
		ev, nm := str(x["event_date"]), str(x["name"])
		word, was, note := "accepted", "", ""
		if again {
			word = "accepted again"
			was = fmt.Sprintf(" (it was %s when last accepted)", watchMoney(i64(x["accepted_total_cents"])))
			note = fmt.Sprintf(" (the total changed from %s since they last accepted)", watchMoney(i64(x["accepted_total_cents"])))
		}
		if err := c.AuditAs(nil, "catering.accept", fmt.Sprintf("%s (%s): quote %s by %s for %s%s", nm, ev, word, name, watchMoney(total), was), str(ip)); err != nil {
			return err
		}
		c.Notify("menu")
		c.alertOwners(c.S()["business_name"]+": quote accepted", fmt.Sprintf("%s accepted the quote for %s on %s for %s%s.", name, nm, caterholdDayLabel(ev), watchMoney(total), note), fmt.Sprintf("cat-accept-%d", i64(x["id"])))
		y, err := c.Get(`SELECT * FROM catering_holds WHERE id = ?`, x["id"])
		if err != nil {
			return err
		}
		v, err := c.catquotePublic(y)
		if err != nil {
			return err
		}
		return c.JSON(v)
	}, a.publicLim())
}
