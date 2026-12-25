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
// Asking happy clients for a review (migrations/0067_catering_review_ask.sql): catering_review_ask_days (default 2, 0 = off) days after a 4-5
// star rating, the same job emails the client once with the review_url ("Leave us a review"); needs a review link and a
// client email, ratings from the last 30 days only. Without email the ask waits (review_ask_at) and the list shows it.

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

// caterrateReviewDays: how many days after a 4-5 star rating to ask for a review (0 = off).
func (c *C) caterrateReviewDays() int {
	n := ownerNum(c.S()["catering_review_ask_days"])
	if math.IsNaN(n) || n < 0 || n != math.Trunc(n) {
		return 2
	}
	return int(n)
}

// caterrateDaysAgo is UTC "YYYY-MM-DD HH:MM:SS" n days before now (the format of responded_at).
func caterrateDaysAgo(n int) string {
	return time.Now().UTC().Add(-time.Duration(n) * 24 * time.Hour).Format("2006-01-02 15:04:05")
}

func caterrateFirst(x store.Row) string {
	if f := strings.Fields(str(x["client_name"])); len(f) > 0 {
		return f[0]
	}
	return "there"
}

func caterrateReviewMsg(x store.Row) (string, string) {
	first := caterrateFirst(x)
	return fmt.Sprintf("Thank you, %s!", first),
		fmt.Sprintf("Hi %s,\n\nThank you for the kind words about %s. If you have a minute, a short Google review helps other people find us, and it means a lot to our team.", first, str(x["name"]))
}

// caterrateReviewSweep asks clients who rated 4 or 5 for a review, once. Returns asked, reviewSent.
func (c *C) caterrateReviewSweep(mail bool) (int, int, error) {
	n := c.caterrateReviewDays()
	s := c.S()
	url := s["review_url"]
	asked, sent := 0, 0
	if n == 0 || url == "" {
		return 0, 0, nil
	}
	oldest := caterrateDaysAgo(caterrateSendWindow)
	due, err := c.All(`SELECT f.hold_id, h.name, h.event_date FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.rating >= 4
    AND f.review_ask_at IS NULL AND h.client_email <> '' AND f.responded_at <= ? AND f.responded_at >= ? ORDER BY f.responded_at, f.hold_id`, caterrateDaysAgo(n), oldest)
	if err != nil {
		return 0, 0, err
	}
	for _, x := range due {
		if _, err := c.Run(`UPDATE catering_hold_feedback SET review_ask_at = datetime('now') WHERE hold_id = ?`, x["hold_id"]); err != nil {
			return 0, 0, err
		}
		if !mail {
			if err := c.AuditAs(nil, "catering.review_ask", fmt.Sprintf("%s (%s): asking the client for a review, waiting for email to be set up", str(x["name"]), str(x["event_date"])), ""); err != nil {
				return 0, 0, err
			}
		}
		asked++
	}
	if !mail {
		return asked, sent, nil
	}
	rows, err := c.All(`SELECT f.hold_id, h.* FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.review_ask_at IS NOT NULL
    AND f.review_sent_at IS NULL AND f.rating >= 4 AND h.client_email <> '' AND f.responded_at >= ? ORDER BY f.responded_at, f.hold_id`, oldest)
	if err != nil {
		return 0, 0, err
	}
	for _, x := range rows {
		subj, msg := caterrateReviewMsg(x)
		ok, _ := emailGuest(str(x["client_email"]), emailMsg{Kind: "catering-review-ask", Slug: c.Slug(), BusinessName: s["business_name"], Subject: subj, Message: msg, Link: url, Accent: s["accent"], Button: "Leave us a review"})
		if !ok {
			continue
		}
		if _, err := c.Run(`UPDATE catering_hold_feedback SET review_sent_at = datetime('now') WHERE hold_id = ?`, x["hold_id"]); err != nil {
			return 0, 0, err
		}
		if err := c.AuditAs(nil, "catering.review_ask", fmt.Sprintf("%s (%s): asked the client for a review by email", str(x["name"]), str(x["event_date"])), ""); err != nil {
			return 0, 0, err
		}
		sent++
	}
	return asked, sent, nil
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

// caterrateSweep makes the links that are due, emails the waiting ones when email is set up, and asks happy clients
// for a review. Returns made, sent, asked, reviewSent.
func (c *C) caterrateSweep(base string) (int, int, int, int, error) {
	n := c.caterrateDays()
	made, sent := 0, 0
	mail := emailEnabled()
	today := opsToday(c)
	if n != 0 {
		due, err := c.All(`SELECT * FROM catering_holds h WHERE h.status IN ('held','used','expired') AND h.client_email <> '' AND h.event_date <= ? AND h.event_date >= ?
    AND NOT EXISTS (SELECT 1 FROM catering_hold_feedback f WHERE f.hold_id = h.id) ORDER BY h.event_date, h.id`, addDays(today, -n), addDays(today, -n-caterrateMakeWindow))
		if err != nil {
			return 0, 0, 0, 0, err
		}
		for _, x := range due {
			if _, err := c.Run(`INSERT INTO catering_hold_feedback (hold_id, token) VALUES (?, ?)`, x["id"], caterholdToken(18)); err != nil {
				return 0, 0, 0, 0, err
			}
			wait := ""
			if !mail {
				wait = ", waiting for email to be set up"
			}
			if err := c.AuditAs(nil, "catering.feedback_link", fmt.Sprintf(`%s (%s): "How did we do?" link made%s`, str(x["name"]), str(x["event_date"]), wait), ""); err != nil {
				return 0, 0, 0, 0, err
			}
			made++
		}
	}
	if n != 0 && mail && base != "" {
		s := c.S()
		rows, err := c.All(`SELECT f.token, h.* FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.sent_at IS NULL AND f.rating IS NULL
    AND h.client_email <> '' AND h.event_date >= ? ORDER BY h.event_date, h.id`, addDays(today, -caterrateSendWindow))
		if err != nil {
			return 0, 0, 0, 0, err
		}
		for _, x := range rows {
			first := caterrateFirst(x)
			ok, _ := emailGuest(str(x["client_email"]), emailMsg{Kind: "catering-feedback", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("How did we do, %s?", first),
				Message: fmt.Sprintf("Hi %s,\n\nThank you for having us cater %s on %s. How did we do? It takes 10 seconds, and it helps a lot.", first, str(x["name"]), caterholdDayLabel(str(x["event_date"]))),
				Link:    c.caterrateLink(base, x["token"]), Accent: s["accent"], Button: "Rate your catering"})
			if !ok {
				continue
			}
			if _, err := c.Run(`UPDATE catering_hold_feedback SET sent_at = datetime('now') WHERE hold_id = ?`, x["id"]); err != nil {
				return 0, 0, 0, 0, err
			}
			if err := c.AuditAs(nil, "catering.feedback_sent", fmt.Sprintf(`%s (%s): "How did we do?" emailed to the client`, str(x["name"]), str(x["event_date"])), ""); err != nil {
				return 0, 0, 0, 0, err
			}
			sent++
		}
	}
	asked, rsent, err := c.caterrateReviewSweep(mail)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	return made, sent, asked, rsent, nil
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
	askOn := c.caterrateReviewDays() > 0 && c.S()["review_url"] != ""
	oldest := caterrateDaysAgo(caterrateSendWindow)
	for _, r := range rows {
		var ask, askMsg any
		switch {
		case r["review_sent_at"] != nil:
			ask = "asked"
		case r["review_ask_at"] != nil:
			ask = "waiting"
			_, askMsg = caterrateReviewMsg(r)
		case askOn && i64(r["rating"]) >= 4 && str(r["client_email"]) != "" && str(r["responded_at"]) != "" && str(r["responded_at"]) >= oldest:
			ask = "soon"
		}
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
			"link": c.caterrateLink(base, r["token"]), "sentAt": orNil(r["sent_at"]), "respondedAt": orNil(r["responded_at"]),
			"reviewAsk": ask, "reviewAskedAt": orNil(r["review_sent_at"]), "reviewAskMessage": askMsg})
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
		made, sent, asked, rsent, err := c.caterrateSweep(c.PublicBase())
		if err != nil {
			return err
		}
		if made > 0 || sent > 0 || asked > 0 || rsent > 0 {
			c.Notify("menu")
		}
		v, err := c.caterrateList(c.PublicBase())
		if err != nil {
			return err
		}
		v["made"], v["sent"], v["asked"], v["reviewSent"] = made, sent, asked, rsent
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
		made, sent, asked, rsent, err := c.caterrateSweep(strings.TrimRight(os.Getenv("PUBLIC_URL"), "/"))
		if err == nil && (made > 0 || sent > 0 || asked > 0 || rsent > 0) {
			c.Notify("menu")
		}
		return err
	})
}
