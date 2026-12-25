package server

// Port of catexpiry.js (round 61, migrations/0083): a catering quote that ends soon gets ONE email to the client 3 days
// before its valid-until day ("Your quote for <event> ends on <day>", with the quote link). Only booked events (held),
// today or later, with a price, a client email and a quote link, not accepted and not expired. Sent through emailGuest
// (Kind "catering-quote-expiring"). quote_expiry_reminded_on / _for / _at remember the day it went out and the end day it
// was for: once per quote, and again only when the end day changes. Nothing is sent or marked while email isn't set up;
// a failed send is tried again next time. Setting catering_quote_expiry_reminder ('1' default). Job "catering quote
// expiry" (hourly, acts from 9:00 in the business time zone); POST /catering-holds/quote-expiry-check runs it now.

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerCatExpiry) }

// catexpiryDays: how many days before the quote ends the email goes out.
const catexpiryDays = 3

func (c *C) catexpiryOn() bool { return c.S()["catering_quote_expiry_reminder"] != "0" }

// catexpiryView adds quoteExpiryRemindedOn: the day the reminder went out, while it was for the quote's current end day.
func (c *C) catexpiryView(v M, h store.Row, today string) {
	until, _, _ := c.catquoteTerms(h, today)
	v["quoteExpiryRemindedOn"] = nil
	if f := str(h["quote_expiry_reminded_for"]); f != "" && f == until {
		v["quoteExpiryRemindedOn"] = orNil(h["quote_expiry_reminded_on"])
	}
}

// catexpiryDue: from 9:00 in the business time zone, when the hourly job acts.
func (c *C) catexpiryDue() bool {
	return time.Now().In(loadTZ(opsTZ(c))).Hour() >= 9
}

// catexpirySweep emails the clients whose quotes end within catexpiryDays days. base: the public address for the links.
func (c *C) catexpirySweep(base string) ([]M, error) {
	out := []M{}
	if !c.catexpiryOn() || !emailEnabled() || base == "" {
		return out, nil
	}
	s := c.S()
	today := opsToday(c)
	rows, err := c.All(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date >= ? AND price_cents IS NOT NULL AND client_email <> ''
    AND accepted_at IS NULL AND quote_token IS NOT NULL ORDER BY event_date, id`, today)
	if err != nil {
		return nil, err
	}
	for _, x := range rows {
		until, expired, _ := c.catquoteTerms(x, today)
		if until == "" || expired || until > addDays(today, catexpiryDays) {
			continue
		}
		if str(x["quote_expiry_reminded_for"]) == until {
			continue
		}
		link, err := c.catquoteLink(x, base)
		if err != nil {
			return nil, err
		}
		if link == "" {
			continue
		}
		name, ev := str(x["name"]), str(x["event_date"])
		ends := caterholdDayLabel(until)
		first := "there"
		if f := strings.Fields(str(x["client_name"])); len(f) > 0 {
			first = f[0]
		}
		call := ""
		if p := s["business_phone"]; p != "" {
			call = " or call us at " + p
		}
		ok, sendErr := emailGuest(str(x["client_email"]), emailMsg{Kind: "catering-quote-expiring", Slug: c.Slug(), BusinessName: s["business_name"],
			Subject: fmt.Sprintf("Your quote for %s ends on %s", name, ends),
			Message: fmt.Sprintf("Hi %s,\n\nYour quote C-%d for %s on %s ends on %s. If you would like to go ahead, you can see it and accept it online with the button below before then.\n\nQuestions? Just reply%s.",
				first, i64(x["id"]), name, caterholdDayLabel(ev), ends, call),
			Link: link, Accent: s["accent"], Button: "See and accept the quote"})
		if !ok || sendErr != nil {
			continue
		}
		if _, err := c.Run(`UPDATE catering_holds SET quote_expiry_reminded_at = datetime('now'), quote_expiry_reminded_on = ?, quote_expiry_reminded_for = ? WHERE id = ?`,
			today, until, x["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "catering.quote_expiry_reminder", fmt.Sprintf("%s (%s): the client was emailed that the quote ends on %s", name, ev, until), ""); err != nil {
			return nil, err
		}
		who := str(x["client_name"])
		if who == "" {
			who = "the client"
		}
		out = append(out, M{"id": x["id"], "name": name, "eventDate": ev, "clientName": str(x["client_name"]), "clientEmail": str(x["client_email"]), "validUntil": until,
			"text": fmt.Sprintf("Emailed %s that the quote for %s ends on %s.", who, name, ends)})
	}
	return out, nil
}

func (a *App) registerCatExpiry(rt *router) {
	rt.staff("POST /catering-holds/quote-expiry-check", "manager", func(c *C) error {
		list, err := c.catexpirySweep(c.PublicBase())
		if err != nil {
			return err
		}
		if len(list) > 0 {
			c.Notify("menu")
		}
		return c.JSON(M{"on": c.catexpiryOn(), "days": catexpiryDays, "emailEnabled": emailEnabled(), "count": len(list), "reminded": list})
	})
	a.every("catering quote expiry", time.Hour, func(c *C) error {
		if !c.catexpiryDue() {
			return nil
		}
		list, err := c.catexpirySweep(strings.TrimRight(os.Getenv("PUBLIC_URL"), "/"))
		if err == nil && len(list) > 0 {
			c.Notify("menu")
		}
		return err
	})
}
