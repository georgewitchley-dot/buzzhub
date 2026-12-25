package server

// Port of catfollow.js (round 57): a catering quote the client has not accepted catering_quote_followup_days (default 3,
// 0 = off) days after it was sent (quote_sent_on) gets ONE friendly reminder email with the quote link and the
// valid-until date, and the owners are told (push tag cat-followup-<event id>, catering kind). Once per event
// (quote_followup_at, quote_followup_emailed; migrations/0070). Only booked events (held), today or later, with a price
// and a client email, not accepted, not expired; quotes sent more than 30 days before they were due are left alone.
// Without email (or a public address for the link) the client isn't emailed, but it is still marked done and the
// owners are told to get in touch themselves. A failed send is tried again next time. Job "catering quote followup";
// POST /catering-holds/quote-followup-check runs it now and answers who was reminded.

import (
	"fmt"
	"math"
	"os"
	"strings"
	"time"
)

func init() { modules = append(modules, (*App).registerCatFollow) }

const catfollowWindow = 30

// catfollowDays: how many days after the quote was sent to remind the client (0 = off).
func (c *C) catfollowDays() int {
	n := ownerNum(c.S()["catering_quote_followup_days"])
	if math.IsNaN(n) || n < 0 || n != math.Trunc(n) {
		return 3
	}
	return int(n)
}

// catfollowSweep reminds the clients whose quotes are due. base: the public address for the quote links.
func (c *C) catfollowSweep(base string) ([]M, error) {
	out := []M{}
	n := c.catfollowDays()
	if n == 0 {
		return out, nil
	}
	s := c.S()
	today := opsToday(c)
	mail := emailEnabled() && base != ""
	due, err := c.All(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date >= ? AND price_cents IS NOT NULL AND client_email <> ''
    AND accepted_at IS NULL AND quote_followup_at IS NULL AND quote_sent_on IS NOT NULL AND quote_sent_on <= ? AND quote_sent_on >= ?
    ORDER BY quote_sent_on, id`, today, addDays(today, -n), addDays(today, -n-catfollowWindow))
	if err != nil {
		return nil, err
	}
	for _, x := range due {
		until, expired, _ := c.catquoteTerms(x, today)
		if expired {
			continue
		}
		valid := ""
		if until != "" {
			valid = fmt.Sprintf(" It is valid until %s.", caterholdDayLabel(until))
		}
		name, ev := str(x["name"]), str(x["event_date"])
		emailed := false
		if mail {
			link, err := c.catquoteLink(x, base)
			if err != nil {
				return nil, err
			}
			first := "there"
			if f := strings.Fields(str(x["client_name"])); len(f) > 0 {
				first = f[0]
			}
			call := ""
			if p := s["business_phone"]; p != "" {
				call = " or call us at " + p
			}
			ok, sendErr := emailGuest(str(x["client_email"]), emailMsg{Kind: "catering-followup", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "Your quote for " + name,
				Message: fmt.Sprintf("Hi %s,\n\nJust checking in on your quote C-%d for %s on %s. You can see it and accept it online with the button below.%s\n\nQuestions? Just reply%s.",
					first, i64(x["id"]), name, caterholdDayLabel(ev), valid, call),
				Link: link, Accent: s["accent"], Button: "See and accept the quote"})
			if !ok || sendErr != nil {
				continue
			}
			emailed = true
		}
		flag := 0
		if emailed {
			flag = 1
		}
		if _, err := c.Run(`UPDATE catering_holds SET quote_followup_at = datetime('now'), quote_followup_emailed = ? WHERE id = ?`, flag, x["id"]); err != nil {
			return nil, err
		}
		who := str(x["client_name"])
		if who == "" {
			who = "The client"
		}
		text := fmt.Sprintf("%s hasn't accepted the quote for %s on %s yet. Email isn't set up, so get in touch with them yourself: %s.%s", who, name, caterholdDayLabel(ev), str(x["client_email"]), valid)
		what := "quote not accepted yet, email is not set up so the client was not emailed"
		if emailed {
			text = fmt.Sprintf("%s hasn't accepted the quote for %s on %s yet, so we emailed them a friendly reminder.%s", who, name, caterholdDayLabel(ev), valid)
			what = "reminder emailed to the client"
		}
		if err := c.AuditAs(nil, "catering.quote_followup", fmt.Sprintf("%s (%s): %s", name, ev, what), ""); err != nil {
			return nil, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": s["business_name"] + ": quote not accepted yet", "body": text,
			"tag": fmt.Sprintf("cat-followup-%d", i64(x["id"])), "url": "/catering-scale"}, 0)
		out = append(out, M{"id": x["id"], "name": name, "eventDate": ev, "clientName": str(x["client_name"]), "clientEmail": str(x["client_email"]),
			"emailed": emailed, "validUntil": orNil(until), "text": text})
	}
	return out, nil
}

func (a *App) registerCatFollow(rt *router) {
	rt.staff("POST /catering-holds/quote-followup-check", "manager", func(c *C) error {
		list, err := c.catfollowSweep(c.PublicBase())
		if err != nil {
			return err
		}
		if len(list) > 0 {
			c.Notify("menu")
		}
		return c.JSON(M{"days": c.catfollowDays(), "emailEnabled": emailEnabled(), "count": len(list), "reminded": list})
	})
	a.every("catering quote followup", time.Hour, func(c *C) error {
		list, err := c.catfollowSweep(strings.TrimRight(os.Getenv("PUBLIC_URL"), "/"))
		if err == nil && len(list) > 0 {
			c.Notify("menu")
		}
		return err
	})
}
