package server

// Port of caterrate.js: "How did we do?" after a catering event (catering_holds). Catering ORDER invoices already have
// their own rating (desk.go, catering_feedback keyed by invoice_id); events get a parallel table, catering_hold_feedback
// (migrations/0065: one row per event with a secret token, the rating 1-5, the comment, when the email went out and when
// the client answered), and reuse the same public rating page (/rate-event/<token>, talking to /api/catering-rate/<token>).
// When: catering_feedback_days (setting, default 1, 0 = off) days after the event day, for events that happened (held,
// used or let go, not released) and have a client email, once per event, up to 14 days after that day. The autopilot job
// "catering feedback" makes the link and emails it. When email isn't set up the link waits ("queued") and goes out once
// email is set up (events in the last 30 days); the owner can also copy it. A rating of 2 or less alerts the owners
// (tag catrate-<event id>). Owners and managers see the ratings on the Scale for catering page.

import (
	"fmt"
	"math"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerCaterRate) }

const (
	caterrateMakeWindow = 14
	caterrateSendWindow = 30
)

var caterrateTokRE = regexp.MustCompile(`^[A-Za-z0-9_-]{20,40}$`)

// caterrateDays: how many days after the event to ask the client (0 = off).
func (c *C) caterrateDays() int {
	n := ownerNum(c.S()["catering_feedback_days"])
	if math.IsNaN(n) || n < 0 || n != math.Trunc(n) {
		return 1
	}
	return int(n)
}

func (c *C) caterrateLocQ() string {
	if s := c.Slug(); s != "main" {
		return "?l=" + s
	}
	return ""
}

func (c *C) caterrateLink(base string, token any) string {
	return base + "/rate-event/" + str(token) + c.caterrateLocQ()
}

// caterrateSweep makes the links that are due and emails the waiting ones when email is set up. Returns made, sent.
func (c *C) caterrateSweep(base string) (int, int, error) {
	n := c.caterrateDays()
	made, sent := 0, 0
	if n == 0 {
		return made, sent, nil
	}
	today := opsToday(c)
	due, err := c.All(`SELECT * FROM catering_holds h WHERE h.status IN ('held','used','expired') AND h.client_email <> '' AND h.event_date <= ? AND h.event_date >= ?
    AND NOT EXISTS (SELECT 1 FROM catering_hold_feedback f WHERE f.hold_id = h.id) ORDER BY h.event_date, h.id`, addDays(today, -n), addDays(today, -n-caterrateMakeWindow))
	if err != nil {
		return 0, 0, err
	}
	mail := emailEnabled()
	for _, x := range due {
		if _, err := c.Run(`INSERT INTO catering_hold_feedback (hold_id, token) VALUES (?, ?)`, x["id"], caterholdToken(18)); err != nil {
			return 0, 0, err
		}
		wait := ""
		if !mail {
			wait = ", waiting for email to be set up"
		}
		if err := c.AuditAs(nil, "catering.feedback_link", fmt.Sprintf(`%s (%s): "How did we do?" link made%s`, str(x["name"]), str(x["event_date"]), wait), ""); err != nil {
			return 0, 0, err
		}
		made++
	}
	if !mail || base == "" {
		return made, sent, nil
	}
	s := c.S()
	rows, err := c.All(`SELECT f.token, h.* FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.sent_at IS NULL AND f.rating IS NULL
    AND h.client_email <> '' AND h.event_date >= ? ORDER BY h.event_date, h.id`, addDays(today, -caterrateSendWindow))
	if err != nil {
		return 0, 0, err
	}
	for _, x := range rows {
		first := "there"
		if f := strings.Fields(str(x["client_name"])); len(f) > 0 {
			first = f[0]
		}
		ok, _ := emailGuest(str(x["client_email"]), emailMsg{BusinessName: s["business_name"], Subject: fmt.Sprintf("How did we do, %s?", first),
			Message: fmt.Sprintf("Hi %s,\n\nThank you for having us cater %s on %s. How did we do? It takes 10 seconds, and it helps a lot.", first, str(x["name"]), caterholdDayLabel(str(x["event_date"]))),
			Link:    c.caterrateLink(base, x["token"]), Accent: s["accent"], Button: "Rate your catering"})
		if !ok {
			continue
		}
		if _, err := c.Run(`UPDATE catering_hold_feedback SET sent_at = datetime('now') WHERE hold_id = ?`, x["id"]); err != nil {
			return 0, 0, err
		}
		if err := c.AuditAs(nil, "catering.feedback_sent", fmt.Sprintf(`%s (%s): "How did we do?" emailed to the client`, str(x["name"]), str(x["event_date"])), ""); err != nil {
			return 0, 0, err
		}
		sent++
	}
	return made, sent, nil
}

// caterrateList: every event with a rating link, newest event first, with the average of the ratings.
func (c *C) caterrateList(base string) (M, error) {
	rows, err := c.All(`SELECT f.*, h.name, h.event_date, h.client_name, h.client_email FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id
    ORDER BY h.event_date DESC, h.id DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	items := []M{}
	var sum, rated int64
	for _, r := range rows {
		rating := i64(r["rating"])
		status := "waiting"
		if rating != 0 {
			status = "rated"
			sum += rating
			rated++
		} else if r["sent_at"] != nil {
			status = "sent"
		}
		var rv any
		if rating != 0 {
			rv = rating
		}
		items = append(items, M{"holdId": i64(r["hold_id"]), "name": r["name"], "eventDate": r["event_date"], "clientName": str(r["client_name"]), "clientEmail": str(r["client_email"]),
			"status": status, "rating": rv, "comment": str(r["comment"]), "low": rating != 0 && rating <= 2,
			"link": c.caterrateLink(base, r["token"]), "sentAt": orNil(r["sent_at"]), "respondedAt": orNil(r["responded_at"])})
	}
	var avg any
	if rated > 0 {
		avg = float64(roundJS(float64(sum)/float64(rated)*10)) / 10
	}
	return M{"days": c.caterrateDays(), "emailEnabled": emailEnabled(), "ratedCount": rated, "average": avg, "items": items}, nil
}

func (c *C) caterrateByToken(t string) (store.Row, error) {
	if !caterrateTokRE.MatchString(t) {
		return nil, nil
	}
	return c.One(`SELECT f.*, h.name, h.event_date, h.client_name FROM catering_hold_feedback f
    JOIN catering_holds h ON h.id = f.hold_id WHERE f.token = ?`, t)
}

func (a *App) registerCaterRate(rt *router) {
	rt.staff("GET /catering-holds/feedback", "manager", func(c *C) error {
		v, err := c.caterrateList(c.PublicBase())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/feedback-check", "manager", func(c *C) error {
		made, sent, err := c.caterrateSweep(c.PublicBase())
		if err != nil {
			return err
		}
		if made > 0 || sent > 0 {
			c.Notify("menu")
		}
		v, err := c.caterrateList(c.PublicBase())
		if err != nil {
			return err
		}
		v["made"], v["sent"] = made, sent
		return c.JSON(v)
	})
	rt.pub("GET /api/catering-rate/{token}", func(c *C) error {
		f, err := c.caterrateByToken(c.Param("token"))
		if err != nil {
			return err
		}
		if f == nil {
			return notFound("Not found")
		}
		s := c.S()
		return c.JSON(M{"title": fmt.Sprintf("%s, %s", str(f["name"]), caterholdDayLabel(str(f["event_date"]))), "name": str(f["client_name"]),
			"business": M{"name": s["business_name"], "accent": s["accent"], "review": s["review_url"]},
			"rated":    i64(f["rating"]) != 0, "rebook": c.PublicBase() + "/catering-order" + c.caterrateLocQ()})
	}, a.publicLim())
	rt.pub("POST /api/catering-rate/{token}", func(c *C) error {
		f, err := c.caterrateByToken(c.Param("token"))
		if err != nil {
			return err
		}
		if f == nil {
			return notFound("Not found")
		}
		b, err := c.Body(valid.Ordered("rating", valid.Int().Min(1).Max(5), "comment", valid.String().Trim().Max(800).Optional()))
		if err != nil {
			return err
		}
		if i64(f["rating"]) != 0 {
			return c.JSON(M{"ok": true, "already": true})
		}
		rating := i64(b["rating"])
		comment := str(b["comment"])
		if _, err := c.Run(`UPDATE catering_hold_feedback SET rating = ?, comment = ?, responded_at = datetime('now') WHERE hold_id = ?`, rating, orNil(b["comment"]), f["hold_id"]); err != nil {
			return err
		}
		s := c.S()
		name, ev := str(f["name"]), str(f["event_date"])
		said := ""
		if comment != "" {
			said = fmt.Sprintf(` "%s"`, comment)
		}
		if err := c.AuditAs(nil, "catering.rating", fmt.Sprintf("%s (%s): %d out of 5%s", name, ev, rating, said), ""); err != nil {
			return err
		}
		if rating <= 2 {
			who := str(f["client_name"])
			if who == "" {
				who = "A client"
			}
			tail := "."
			if comment != "" {
				tail = fmt.Sprintf(`: "%s"`, comment)
			}
			c.alertOwners(s["business_name"]+": low catering rating", fmt.Sprintf("%s rated %s on %s %d out of 5%s Give them a call.", who, name, caterholdDayLabel(ev), rating, tail),
				fmt.Sprintf("catrate-%d", i64(f["hold_id"])))
		}
		c.Notify("menu")
		review := ""
		if rating >= 4 {
			review = s["review_url"]
		}
		return c.JSON(M{"ok": true, "review": review})
	}, a.publicLim())
	a.every("catering feedback", time.Hour, func(c *C) error {
		made, sent, err := c.caterrateSweep(strings.TrimRight(os.Getenv("PUBLIC_URL"), "/"))
		if err == nil && (made > 0 || sent > 0) {
			c.Notify("menu")
		}
		return err
	})
}
