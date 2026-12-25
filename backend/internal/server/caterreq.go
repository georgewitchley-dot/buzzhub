package server

// Port of caterreq.js (round 60): clients ask for a change from their catering quote page.
// POST /api/catering-quote/{token}/request {message, name?} (public) keeps the message in catering_quote_requests
// (migrations/0080). Refused like accepting is (404 bad link, 409 no longer booked, 410 expired quote) and 409 once the
// event day has passed; at most 5 per quote in an hour (429, counted in the table). Owners and managers get a push
// (tag cat-request-<id>, catering kind) and a Needs you item until it is answered. The quote page answer lists the
// requests and answers (requests, canRequest). Staff: GET /catering-holds/{id}/requests and
// POST /catering-holds/requests/{id}/reply {message, emailClient} (managers; emailed with kind "catering-reply" through
// emailGuest, a failed email answers 502 and nothing is kept; audited catering.change_reply).

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerCaterReq) }

const caterreqPerHour = 5

// caterreqLen: the length as JS counts it (UTF-16 units).
func caterreqLen(s string) int { return len(utf16.Encode([]rune(s))) }

// caterreqShort: the first n characters, with "..." when cut.
func caterreqShort(t string, n int) string {
	u := utf16.Encode([]rune(t))
	if len(u) <= n {
		return t
	}
	return string(utf16.Decode(u[:n-3])) + "..."
}

// caterreqWho: the name they typed, else the client's name on the event, else "The client".
func caterreqWho(r store.Row, clientName any) string {
	if n := str(r["name"]); n != "" {
		return n
	}
	if n := str(clientName); n != "" {
		return n
	}
	return "The client"
}

func caterreqPublicView(r store.Row) M {
	var reply any
	if str(r["replied_at"]) != "" {
		reply = r["reply"]
	}
	return M{"id": r["id"], "message": r["message"], "name": str(r["name"]), "at": r["created_at"], "reply": reply, "repliedAt": orNil(r["replied_at"])}
}

func (c *C) caterreqStaffView(r store.Row, x store.Row) (M, error) {
	v := caterreqPublicView(r)
	by, err := c.crewpathName(r["replied_by"])
	if err != nil {
		return nil, err
	}
	v["who"], v["answered"], v["repliedBy"], v["replyEmailed"] = caterreqWho(r, x["client_name"]), str(r["replied_at"]) != "", by, i64(r["reply_emailed"]) == 1
	return v, nil
}

func (c *C) caterreqRows(holdID any) ([]store.Row, error) {
	return c.All(`SELECT * FROM catering_quote_requests WHERE hold_id = ? ORDER BY id`, holdID)
}

// caterreqClosed: why the client can't ask for a change right now (status and message), or 0 when they can.
func (c *C) caterreqClosed(x store.Row, today string) (int, string) {
	if st := str(x["status"]); st != "held" && st != "used" {
		return 409, "This event is no longer booked. Contact us."
	}
	if str(x["event_date"]) < today {
		return 409, "This event has already happened. Contact us."
	}
	if until, expired, _ := c.catquoteTerms(x, today); expired {
		return 410, catquoteExpiredMsg(until)
	}
	return 0, ""
}

// caterreqPublic adds requests and canRequest to the client's quote page answer.
func (c *C) caterreqPublic(x store.Row, out M) error {
	rows, err := c.caterreqRows(x["id"])
	if err != nil {
		return err
	}
	list := []M{}
	for _, r := range rows {
		list = append(list, caterreqPublicView(r))
	}
	code, _ := c.caterreqClosed(x, opsToday(c))
	out["requests"], out["canRequest"] = list, code == 0
	return nil
}

// caterreqOpen: requests not answered yet, for Needs you, oldest first.
func (c *C) caterreqOpen() ([]M, error) {
	rows, err := c.All(`SELECT r.*, h.name hold_name, h.event_date, h.client_name FROM catering_quote_requests r JOIN catering_holds h ON h.id = r.hold_id
    WHERE r.replied_at IS NULL ORDER BY r.id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		out = append(out, M{"id": i64(r["id"]), "holdId": i64(r["hold_id"]), "title": caterreqWho(r, r["client_name"]) + " asked for a change to " + str(r["hold_name"]),
			"detail": fmt.Sprintf("\"%s\" The event is on %s. Answer it on the Scale for catering page.", caterreqShort(str(r["message"]), 200), str(r["event_date"]))})
	}
	return out, nil
}

func (a *App) registerCaterReq(rt *router) {
	rt.pub("POST /api/catering-quote/{token}/request", func(c *C) error {
		t := c.Param("token")
		var x store.Row
		if caterholdPayTokRE.MatchString(t) {
			var err error
			if x, err = c.One(`SELECT * FROM catering_holds WHERE quote_token = ?`, t); err != nil {
				return err
			}
		}
		if x == nil {
			return notFound("This quote link is not valid. Ask us for a new one.")
		}
		b, err := c.Body(valid.Ordered("message", valid.String().Max(5000).Default(""), "name", valid.String().Max(500).Default("")))
		if err != nil {
			return err
		}
		if code, msg := c.caterreqClosed(x, opsToday(c)); code != 0 {
			return fail(code, msg)
		}
		message := strings.TrimSpace(str(b["message"]))
		if message == "" {
			return bad("Write what you would like to change.")
		}
		if caterreqLen(message) > 1000 {
			return bad("Keep your message under 1000 characters")
		}
		name := strings.Join(strings.Fields(str(b["name"])), " ")
		if caterreqLen(name) > 80 {
			return bad("Keep your name under 80 characters")
		}
		since := time.Now().Add(-time.Hour).UTC().Format("2006-01-02 15:04:05")
		n, err := c.N(`SELECT COUNT(*) n FROM catering_quote_requests WHERE hold_id = ? AND created_at >= ?`, x["id"], since)
		if err != nil {
			return err
		}
		if n >= caterreqPerHour {
			return fail(429, "You have sent a lot of messages in the last hour. Wait a little, or call us.")
		}
		var ip any
		if s := c.IP(); s != "" {
			ip = s
		}
		res, err := c.Run(`INSERT INTO catering_quote_requests (hold_id, message, name, ip) VALUES (?,?,?,?)`, x["id"], message, name, ip)
		if err != nil {
			return err
		}
		r, err := c.Get(`SELECT * FROM catering_quote_requests WHERE id = ?`, res.LastID)
		if err != nil {
			return err
		}
		who := caterreqWho(r, x["client_name"])
		nm, ev := str(x["name"]), str(x["event_date"])
		if err := c.AuditAs(nil, "catering.change_request", fmt.Sprintf("%s (%s): %s asked for a change: %s", nm, ev, who, caterreqShort(message, 200)), str(ip)); err != nil {
			return err
		}
		c.Notify("menu")
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": change asked for a quote",
			"body": fmt.Sprintf("%s asked for a change to %s on %s: \"%s\" Answer it on the Scale for catering page.", who, nm, caterholdDayLabel(ev), caterreqShort(message, 140)),
			"tag":  fmt.Sprintf("cat-request-%d", res.LastID), "url": "/catering-scale"}, 0)
		rows, err := c.caterreqRows(x["id"])
		if err != nil {
			return err
		}
		list := []M{}
		for _, y := range rows {
			list = append(list, caterreqPublicView(y))
		}
		return c.JSON(M{"ok": true, "text": "Thank you! We got your message and will get back to you soon.", "request": caterreqPublicView(r), "requests": list})
	}, a.publicLim())

	holdOf := func(c *C, id any) (store.Row, error) {
		return c.One(`SELECT * FROM catering_holds WHERE id = ?`, id)
	}
	openCount := func(c *C, id any) (int64, error) {
		return c.N(`SELECT COUNT(*) n FROM catering_quote_requests WHERE hold_id = ? AND replied_at IS NULL`, id)
	}
	rt.staff("GET /catering-holds/{id}/requests", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := holdOf(c, id)
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		rows, err := c.caterreqRows(x["id"])
		if err != nil {
			return err
		}
		list := []M{}
		open := 0
		for _, r := range rows {
			v, err := c.caterreqStaffView(r, x)
			if err != nil {
				return err
			}
			if v["answered"] != true {
				open++
			}
			list = append(list, v)
		}
		return c.JSON(M{"requests": list, "openCount": open, "emailEnabled": emailEnabled(), "clientEmail": str(x["client_email"])})
	})
	rt.staff("POST /catering-holds/requests/{id}/reply", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("message", valid.String().Max(5000).Default(""), "emailClient", valid.Bool().Default(false)))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT * FROM catering_quote_requests WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		x, err := holdOf(c, r["hold_id"])
		if err != nil {
			return err
		}
		if x == nil {
			return notFound("Not found")
		}
		if str(r["replied_at"]) != "" {
			return conflict("This request is already answered.")
		}
		answer := strings.TrimSpace(str(b["message"]))
		if answer == "" {
			return bad("Write your answer")
		}
		if caterreqLen(answer) > 2000 {
			return bad("Keep your answer under 2000 characters")
		}
		who := caterreqWho(r, x["client_name"])
		nm, ev := str(x["name"]), str(x["event_date"])
		emailed := false
		if b["emailClient"] == true {
			if str(x["client_email"]) == "" {
				return bad("Add the client's email address first")
			}
			if !emailEnabled() {
				return bad("Email isn't set up, so this can't be sent. Untick \"Email the client\" and tell them yourself.")
			}
			s := c.S()
			base := c.PublicBase()
			link, err := c.catquoteLink(x, base)
			if err != nil {
				return err
			}
			tail := []string{}
			if link != "" {
				tail = append(tail, "You can see your quote with the button below.")
			}
			if p := s["business_phone"]; p != "" {
				tail = append(tail, "Questions? Call us at "+p+".")
			}
			hi := str(x["client_name"])
			if hi == "" {
				hi = str(r["name"])
			}
			if hi == "" {
				hi = "there"
			}
			msg := fmt.Sprintf("Hi %s,\n\nYou asked about %s on %s:\n\"%s\"\n\n%s", hi, nm, caterholdDayLabel(ev), str(r["message"]), answer)
			if len(tail) > 0 {
				msg += "\n\n" + strings.Join(tail, " ")
			}
			to, button := link, "See your quote"
			if link == "" {
				to, button = base, "Visit us"
			}
			ok, sendErr := emailGuest(str(x["client_email"]), emailMsg{Kind: "catering-reply", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "About your quote for " + nm,
				Message: msg, Link: to, Accent: s["accent"], Button: button})
			if !ok || sendErr != nil {
				return fail(502, "The email couldn't be sent. Try again in a minute.")
			}
			emailed = true
		}
		sent := 0
		if emailed {
			sent = 1
		}
		if _, err := c.Run(`UPDATE catering_quote_requests SET reply = ?, replied_at = datetime('now'), replied_by = ?, reply_emailed = ? WHERE id = ?`, answer, c.U.ID, sent, r["id"]); err != nil {
			return err
		}
		note := ""
		if emailed {
			note = ", emailed to the client"
		}
		if err := c.Audit("catering.change_reply", fmt.Sprintf("%s (%s): answered %s's request%s", nm, ev, who, note)); err != nil {
			return err
		}
		c.Notify("menu")
		y, err := c.Get(`SELECT * FROM catering_quote_requests WHERE id = ?`, r["id"])
		if err != nil {
			return err
		}
		v, err := c.caterreqStaffView(y, x)
		if err != nil {
			return err
		}
		n, err := openCount(c, x["id"])
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "emailed": emailed, "request": v, "openCount": n})
	})
}
