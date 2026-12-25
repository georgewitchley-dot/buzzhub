package server

// Port of the newer parts of caterhold.js:
// Calendar feed: the owner can turn on a secret link (catering_feed, one row; GET/POST/DELETE /catering-holds/feed,
// owners only, audited) that a phone calendar subscribes to: GET /cal/catering/<token>.ics lists held and used events
// from 30 days ago on, as all-day events with the money left to collect in the title and the client and prep day in the
// notes. Making a new link stops the old one. DTSTAMP is the event's created time, so both servers give the same file.
// Pay online: when online payments are set up, the quote or invoice carries a link /cpay/<pay_token> (made the first
// time it is needed). Opening it makes a payment (kind 'catering') for the deposit while nothing is paid, else the
// balance, and goes on to the shared pay page. When it is paid, payHooks.catering records it as a catering payment,
// once per payment row (payment_id), audited.
// Catering on the prep list: caterholdNeeds(date) adds up what the events prepped that day need per ingredient, against
// stock on hand less what other events set aside (shortfalls flagged); it rides along with GET /prep (house.go).
// (pay_token, payment_id and catering_feed come from migrations/0059_catering_feed_pay.sql.)

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerCaterFeed) }

type caterholdDue struct {
	part  any
	cents int64
}

func caterholdToken(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func (c *C) caterholdLocQ() string {
	if s := slugOf(c.R); s != "main" {
		return "?l=" + s
	}
	return ""
}

// caterholdPayDue: the deposit while nothing is paid (when a deposit is asked for), else the balance.
func (c *C) caterholdPayDue(h store.Row) (caterholdDue, error) {
	m, err := c.caterholdMoney(h)
	if err != nil {
		return caterholdDue{}, err
	}
	var total int64
	if m["totalCents"] != nil {
		total = i64(m["totalCents"])
	}
	balance := total - i64(m["paidCents"])
	st := str(h["status"])
	if (st != "held" && st != "used") || m["priceCents"] == nil || balance <= 0 {
		return caterholdDue{nil, 0}, nil
	}
	var dep int64
	if len(m["payments"].([]M)) == 0 {
		dep = roundJS(float64(total) * c.caterholdDepositPct() / 100)
	}
	if dep > 0 && dep < balance {
		return caterholdDue{"deposit", dep}, nil
	}
	return caterholdDue{"balance", balance}, nil
}

// caterholdPayLink: the event's online pay link (made the first time), or "" when online payments aren't set up or
// nothing is owed.
func (c *C) caterholdPayLink(h store.Row, base string) (string, error) {
	if base == "" {
		return "", nil
	}
	on, err := c.clubPayOn()
	if err != nil || !on {
		return "", err
	}
	due, err := c.caterholdPayDue(h)
	if err != nil || due.cents == 0 {
		return "", err
	}
	t := str(h["pay_token"])
	if t == "" {
		t = caterholdToken(18)
		if _, err := c.Run(`UPDATE catering_holds SET pay_token = ? WHERE id = ?`, t, h["id"]); err != nil {
			return "", err
		}
	}
	return base + "/cpay/" + t + c.caterholdLocQ(), nil
}

/* ---------------- calendar feed ---------------- */

var caterholdICSEsc = strings.NewReplacer(`\`, `\\`, ";", `\;`, ",", `\,`, "\n", `\n`)

// caterholdICSText: text for an .ics property (RFC 5545 3.3.11).
func caterholdICSText(v string) string {
	v = strings.ReplaceAll(v, "\r\n", "\n")
	v = strings.ReplaceAll(v, "\r", "\n")
	return caterholdICSEsc.Replace(v)
}

// caterholdICSFold folds one content line at 75 octets (RFC 5545 3.1), never inside a character.
func caterholdICSFold(line string) string {
	if len(line) <= 75 {
		return line
	}
	out := []string{}
	var cur strings.Builder
	n, limit := 0, 75
	for _, r := range line {
		k := len(string(r))
		if n+k > limit {
			out = append(out, cur.String())
			cur.Reset()
			n, limit = 0, 74
		}
		cur.WriteRune(r)
		n += k
	}
	out = append(out, cur.String())
	return strings.Join(out, "\r\n ")
}

var caterholdStampRE = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})`)

func caterholdICSStamp(t any) string {
	m := caterholdStampRE.FindStringSubmatch(str(t))
	if m == nil {
		return "19700101T000000Z"
	}
	return m[1] + m[2] + m[3] + "T" + m[4] + m[5] + m[6] + "Z"
}

// caterholdFeedSummary: "Catering: Smith wedding ($300.00 owed)" / "(paid)" / no money part without a price.
func caterholdFeedSummary(h store.Row, m M) string {
	if m["priceCents"] == nil {
		return "Catering: " + str(h["name"])
	}
	if o := i64(m["owedCents"]); o > 0 {
		return fmt.Sprintf("Catering: %s (%s owed)", str(h["name"]), watchMoney(o))
	}
	return fmt.Sprintf("Catering: %s (paid)", str(h["name"]))
}

func caterholdQtyStr(q float64) string { return fmtJSNum(backRound(q, 2)) }

func (c *C) caterholdFeedNotes(h store.Row, m M) (string, error) {
	out := []string{}
	if v := str(h["client_name"]); v != "" {
		out = append(out, "Client: "+v)
	}
	if v := str(h["client_phone"]); v != "" {
		out = append(out, "Phone: "+v)
	}
	if v := str(h["client_email"]); v != "" {
		out = append(out, "Email: "+v)
	}
	if h["guests"] != nil && i64(h["guests"]) > 0 {
		out = append(out, fmt.Sprintf("Guests: %d", i64(h["guests"])))
	}
	if t := caterdietText(caterdietOf(h)); t != nil {
		out = append(out, "Dietary needs: "+str(t))
	}
	ev := str(h["event_date"])
	if i64(h["prep_day_before"]) == 1 {
		out = append(out, fmt.Sprintf("Prep the day before (%s).", caterholdDayLabel(addDays(ev, -1))))
	} else {
		out = append(out, "Prep on the day.")
	}
	if m["priceCents"] != nil {
		o := i64(m["owedCents"])
		left := "paid in full"
		if o > 0 {
			left = watchMoney(o) + " still owed"
		}
		svc := ""
		if i64(m["serviceCents"]) != 0 {
			svc = fmt.Sprintf(" with a %s%% service charge", fmtJSNum(m["servicePct"].(float64)))
			if m["taxOnService"] == true {
				svc += ", taxed"
			}
		}
		out = append(out, fmt.Sprintf("Total %s%s, paid %s, %s.", watchMoney(i64(m["totalCents"])), svc, watchMoney(i64(m["paidCents"])), left))
	}
	if str(h["status"]) == "used" {
		out = append(out, "Marked used.")
	}
	lines, err := c.All(`SELECT name, unit, qty FROM catering_hold_lines WHERE hold_id = ? ORDER BY id`, h["id"])
	if err != nil {
		return "", err
	}
	if len(lines) > 0 {
		parts := []string{}
		for _, l := range lines {
			parts = append(parts, fmt.Sprintf("%s %s %s", caterholdQtyStr(f64(l["qty"])), str(l["unit"]), str(l["name"])))
		}
		out = append(out, "Set aside: "+strings.Join(parts, ", "))
	}
	if v := str(h["client_note"]); v != "" {
		out = append(out, "Note: "+v)
	}
	return strings.Join(out, "\n"), nil
}

// caterholdICS: the whole .ics file, held and used events from 30 days ago on.
func (c *C) caterholdICS() (string, error) {
	s := c.S()
	slug := slugOf(c.R)
	rows, err := c.All(`SELECT * FROM catering_holds WHERE status IN ('held','used') AND event_date >= ? ORDER BY event_date, id`, addDays(opsToday(c), -30))
	if err != nil {
		return "", err
	}
	biz := s["business_name"]
	if biz == "" {
		biz = "BuzzHub"
	}
	L := []string{"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//BuzzHub//Catering calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
		"X-WR-CALNAME:" + caterholdICSText(biz+" catering"), "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"}
	for _, h := range rows {
		m, err := c.caterholdMoney(h)
		if err != nil {
			return "", err
		}
		notes, err := c.caterholdFeedNotes(h, m)
		if err != nil {
			return "", err
		}
		ev := str(h["event_date"])
		L = append(L, "BEGIN:VEVENT", fmt.Sprintf("UID:catering-%d-%s@buzzhub", i64(h["id"]), slug), "DTSTAMP:"+caterholdICSStamp(h["created_at"]),
			"DTSTART;VALUE=DATE:"+strings.ReplaceAll(ev, "-", ""), "DTEND;VALUE=DATE:"+strings.ReplaceAll(addDays(ev, 1), "-", ""),
			"SUMMARY:"+caterholdICSText(caterholdFeedSummary(h, m)), "DESCRIPTION:"+caterholdICSText(notes), "STATUS:CONFIRMED", "TRANSP:TRANSPARENT", "END:VEVENT")
	}
	L = append(L, "END:VCALENDAR")
	for i, l := range L {
		L[i] = caterholdICSFold(l)
	}
	return strings.Join(L, "\r\n") + "\r\n", nil
}

/* ---------------- catering on the prep list ---------------- */

func caterholdAndList(a []string) string {
	if len(a) <= 1 {
		return strings.Join(a, "")
	}
	return strings.Join(a[:len(a)-1], ", ") + " and " + a[len(a)-1]
}

// caterholdNeeds is cateringNeeds(date).
func (c *C) caterholdNeeds(date string) (M, error) {
	holds, err := c.All(`SELECT * FROM catering_holds WHERE status = 'held' AND ((prep_day_before = 0 AND event_date = ?) OR (prep_day_before = 1 AND event_date = ?))
    ORDER BY event_date, id`, date, addDays(date, 1))
	if err != nil {
		return nil, err
	}
	ids := map[int64]bool{}
	for _, x := range holds {
		ids[i64(x["id"])] = true
	}
	rows, err := c.All(`SELECT l.ingredient_id, l.qty, h.id hold_id FROM catering_hold_lines l JOIN catering_holds h ON h.id = l.hold_id
    WHERE h.status = 'held' AND h.event_date >= ? ORDER BY h.event_date, h.id, l.id`, opsToday(c))
	if err != nil {
		return nil, err
	}
	other := map[int64]float64{}
	for _, r := range rows {
		if !ids[i64(r["hold_id"])] {
			other[i64(r["ingredient_id"])] += f64(r["qty"])
		}
	}
	type need struct {
		id     int64
		name   string
		unit   string
		qty    float64
		events []string
	}
	order := []*need{}
	by := map[int64]*need{}
	for _, x := range holds {
		lines, err := c.All(`SELECT * FROM catering_hold_lines WHERE hold_id = ? AND qty > 0 ORDER BY id`, x["id"])
		if err != nil {
			return nil, err
		}
		for _, l := range lines {
			gid := i64(l["ingredient_id"])
			e := by[gid]
			if e == nil {
				e = &need{id: gid, name: str(l["name"]), unit: str(l["unit"]), events: []string{}}
				by[gid] = e
				order = append(order, e)
			}
			e.qty += f64(l["qty"])
			nm := str(x["name"])
			seen := false
			for _, n := range e.events {
				if n == nm {
					seen = true
				}
			}
			if !seen {
				e.events = append(e.events, nm)
			}
		}
	}
	ings := []M{}
	shortN := 0
	unknown := false
	for _, e := range order {
		g, err := c.One(`SELECT name, stock, active FROM ingredients WHERE id = ?`, e.id)
		if err != nil {
			return nil, err
		}
		tracked := g != nil && g["stock"] != nil && i64(g["active"]) == 1
		name := e.name
		if g != nil {
			name = str(g["name"])
		}
		qty := backRound(e.qty, 2)
		head := fmt.Sprintf("%s: %s %s for %s.", name, caterholdQtyStr(qty), e.unit, caterholdAndList(e.events))
		if !tracked {
			unknown = true
			ings = append(ings, M{"ingredientId": e.id, "name": name, "unit": e.unit, "qty": qty, "events": e.events, "tracked": false, "onHand": nil, "setAside": 0,
				"available": nil, "shortBy": 0, "short": false, "sentence": head + " Stock isn't counted for this one, so check it by hand."})
			continue
		}
		stock := f64(g["stock"])
		o := other[e.id]
		avail := stock - o
		short := e.qty-avail > 1e-9
		var shortBy float64
		if short {
			shortBy = backRound(e.qty-avail, 2)
			shortN++
		}
		sent := fmt.Sprintf("%s %s %s on hand", head, caterholdQtyStr(stock), e.unit)
		if o > 0 {
			sent += fmt.Sprintf(", %s %s of it set aside for other events", caterholdQtyStr(o), e.unit)
		}
		if short {
			sent += fmt.Sprintf(". Short by %s %s.", fmtJSNum(shortBy), e.unit)
		} else {
			sent += ". Enough."
		}
		ings = append(ings, M{"ingredientId": e.id, "name": name, "unit": e.unit, "qty": qty, "events": e.events, "tracked": true, "onHand": backRound(stock, 2),
			"setAside": backRound(o, 2), "available": backRound(avail, 2), "shortBy": shortBy, "short": short, "sentence": sent})
	}
	events := []M{}
	names := []string{}
	for _, x := range holds {
		ev := str(x["event_date"])
		events = append(events, M{"holdId": x["id"], "name": x["name"], "eventDate": ev, "dayBefore": ev != date, "clientName": str(x["client_name"])})
		if ev != date {
			names = append(names, str(x["name"])+" (the next day)")
		} else {
			names = append(names, str(x["name"]))
		}
	}
	day := caterholdDayLabel(date)
	sentence := "No catering to prep on " + day + "."
	if len(holds) > 0 {
		s := ""
		if len(holds) != 1 {
			s = "s"
		}
		sentence = fmt.Sprintf("%d catering event%s to prep on %s: %s. ", len(holds), s, day, caterholdAndList(names))
		switch {
		case shortN == 1:
			sentence += "1 ingredient is short."
		case shortN > 1:
			sentence += fmt.Sprintf("%d ingredients are short.", shortN)
		case unknown:
			sentence += "Everything counted in stock is there. Check the others by hand."
		default:
			sentence += "Everything is in stock."
		}
	}
	return M{"date": date, "day": day, "events": events, "ingredients": ings, "shortCount": shortN, "sentence": sentence}, nil
}

func caterholdPlain(c *C, code int, msg string) error {
	c.W.Header().Set("Content-Type", "text/plain; charset=utf-8")
	c.W.WriteHeader(code)
	_, _ = c.W.Write([]byte(msg))
	return nil
}

var caterholdFeedFileRE = regexp.MustCompile(`^([A-Za-z0-9_-]{20,64})\.ics$`)
var caterholdPayTokRE = regexp.MustCompile(`^[A-Za-z0-9_-]{20,40}$`)
var caterholdPaidBy = map[string]string{"card": "card", "paypal": "PayPal", "venmo": "Venmo", "cashapp": "Cash App", "paypalme": "PayPal", "zelle": "Zelle"}

func (a *App) registerCaterFeed(rt *router) {
	feedView := func(c *C) (M, error) {
		f, err := c.One(`SELECT token FROM catering_feed WHERE id = 1`)
		if err != nil {
			return nil, err
		}
		if f == nil {
			return M{"on": false, "url": nil, "webcal": nil}, nil
		}
		url := c.PublicBase() + "/cal/catering/" + str(f["token"]) + ".ics" + c.caterholdLocQ()
		web := url
		if i := strings.Index(web, "://"); i >= 0 && strings.HasPrefix(web, "http") {
			web = "webcal://" + web[i+3:]
		}
		return M{"on": true, "url": url, "webcal": web}, nil
	}
	rt.staff("GET /catering-holds/feed", "owner", func(c *C) error {
		v, err := feedView(c)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /catering-holds/feed", "owner", func(c *C) error {
		had, err := c.One(`SELECT 1 x FROM catering_feed WHERE id = 1`)
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO catering_feed (id, token, created_at) VALUES (1, ?, datetime('now')) ON CONFLICT(id) DO UPDATE SET token = excluded.token, created_at = excluded.created_at`, caterholdToken(24)); err != nil {
			return err
		}
		detail := "calendar link turned on"
		if had != nil {
			detail = "calendar link reset, the old link stopped working"
		}
		if err := c.Audit("catering.feed", detail); err != nil {
			return err
		}
		v, err := feedView(c)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("DELETE /catering-holds/feed", "owner", func(c *C) error {
		r, err := c.Run(`DELETE FROM catering_feed WHERE id = 1`)
		if err != nil {
			return err
		}
		if r.Changes > 0 {
			if err := c.Audit("catering.feed", "calendar link turned off"); err != nil {
				return err
			}
		}
		v, err := feedView(c)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.pub("GET /cal/catering/{file}", func(c *C) error {
		m := caterholdFeedFileRE.FindStringSubmatch(c.Param("file"))
		var f store.Row
		if m != nil {
			var err error
			if f, err = c.One(`SELECT token FROM catering_feed WHERE id = 1`); err != nil {
				return err
			}
		}
		if f == nil || str(f["token"]) != m[1] {
			return caterholdPlain(c, 404, "This calendar link is not valid. Ask the owner for the new one.")
		}
		body, err := c.caterholdICS()
		if err != nil {
			return err
		}
		h := c.W.Header()
		h.Set("Cache-Control", "no-cache")
		h.Set("X-Robots-Tag", "noindex")
		h.Set("Content-Disposition", `inline; filename="catering.ics"`)
		h.Set("Content-Type", "text/calendar; charset=utf-8")
		c.W.WriteHeader(200)
		_, _ = c.W.Write([]byte(body))
		return nil
	}, a.publicLim())

	rt.pub("GET /cpay/{token}", func(c *C) error {
		t := c.Param("token")
		var x store.Row
		if caterholdPayTokRE.MatchString(t) {
			var err error
			if x, err = c.One(`SELECT * FROM catering_holds WHERE pay_token = ?`, t); err != nil {
				return err
			}
		}
		if x == nil {
			return caterholdPlain(c, 404, "This payment link is not valid.")
		}
		if on, err := c.clubPayOn(); err != nil {
			return err
		} else if !on {
			return caterholdPlain(c, 400, "Online payment is not set up. Contact us to pay.")
		}
		due, err := c.caterholdPayDue(x)
		if err != nil {
			return err
		}
		if st := str(x["status"]); st != "held" && st != "used" {
			return caterholdPlain(c, 400, "This event is no longer booked. Contact us.")
		}
		if due.cents == 0 {
			return caterholdPlain(c, 400, "Nothing is owed for this event. Thank you!")
		}
		// With catering_require_accept on, the client accepts the quote (as it stands now) before paying.
		if c.catquoteRequire() {
			need, err := c.catquoteNeedsAccept(x)
			if err != nil {
				return err
			}
			if need {
				ql, err := c.catquoteLink(x, c.PublicBase())
				if err != nil {
					return err
				}
				http.Redirect(c.W, c.R, ql, http.StatusFound)
				return nil
			}
		}
		part := str(due.part)
		meta := reachJSON(reachObj{{"holdId", i64(x["id"])}, {"part", part}})
		prev, err := c.One(`SELECT pay_token FROM payments WHERE kind = 'catering' AND status <> 'paid' AND amount_cents = ? AND meta = ? AND pay_token IS NOT NULL ORDER BY id DESC LIMIT 1`, due.cents, meta)
		if err != nil {
			return err
		}
		base := c.PublicBase()
		if prev != nil {
			http.Redirect(c.W, c.R, base+"/pay/"+str(prev["pay_token"])+c.caterholdLocQ(), http.StatusFound)
			return nil
		}
		name, ev := str(x["name"]), str(x["event_date"])
		r, err := c.Run(`INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('catering', ?, 'card', ?, ?)`, due.cents, name+" "+part, meta)
		if err != nil {
			return err
		}
		back := base + "/go" + c.caterholdLocQ()
		email := any(nil)
		if e := str(x["client_email"]); e != "" {
			email = e
		}
		url, err := c.clubStartPay(r.LastID, M{"base": base, "lines": []M{{"name": fmt.Sprintf("Catering for %s, %s (%s)", name, caterholdDayLabel(ev), part), "cents": due.cents}},
			"successUrl": back, "cancelUrl": back, "email": email, "descr": name + " " + part})
		if err != nil {
			return err
		}
		if err := c.AuditAs(nil, "catering.pay_link", fmt.Sprintf("%s (%s): %s %s opened", name, ev, part, watchMoney(due.cents)), c.IP()); err != nil {
			return err
		}
		http.Redirect(c.W, c.R, url, http.StatusFound)
		return nil
	}, a.publicLim())

	// payHooks.catering(payment row): an online catering payment came in.
	a.G["payHooks.catering"] = func(c *C, args ...any) (any, error) {
		p := args[0].(store.Row)
		meta, _ := jparse(p["meta"], M{}).(map[string]any)
		if meta == nil {
			return nil, nil
		}
		x, err := c.One(`SELECT * FROM catering_holds WHERE id = ?`, meta["holdId"])
		if err != nil || x == nil {
			return nil, err
		}
		dup, err := c.One(`SELECT 1 x FROM catering_hold_payments WHERE payment_id = ?`, p["id"])
		if err != nil || dup != nil {
			return nil, err
		}
		m, err := c.caterholdMoney(x)
		if err != nil {
			return nil, err
		}
		first := len(m["payments"].([]M)) == 0
		method := caterholdPaidBy[str(p["method"])]
		if method == "" {
			method = "card"
		}
		amt := i64(p["amount_cents"])
		if _, err := c.Run(`INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method, user_id, payment_id) VALUES (?,?,?,?,?,?)`, x["id"], amt, opsToday(c), method, nil, p["id"]); err != nil {
			return nil, err
		}
		kind := "payment"
		if first {
			kind = "deposit"
		}
		// The money was taken, so it is always recorded. When the event is no longer booked, or this pays more than was
		// owed, the owners are told to refund it (or book the event again).
		st := str(x["status"])
		booked := st == "held" || st == "used"
		after, err := c.caterholdMoney(x)
		if err != nil {
			return nil, err
		}
		var over int64
		if after["owedCents"] != nil && i64(after["owedCents"]) < 0 {
			over = -i64(after["owedCents"])
		}
		note := ""
		if !booked {
			note = ", but the event is no longer booked"
		} else if over > 0 {
			note = ", " + watchMoney(over) + " more than was owed"
		}
		name, ev := str(x["name"]), str(x["event_date"])
		if err := c.AuditAs(nil, "catering.payment", fmt.Sprintf("%s (%s): %s %s paid online by %s%s", name, ev, kind, watchMoney(amt), method, note), ""); err != nil {
			return nil, err
		}
		c.Notify("menu")
		who := str(x["client_name"])
		if who == "" {
			who = "The client"
		}
		msg := fmt.Sprintf("%s paid %s online for %s on %s", who, watchMoney(amt), name, caterholdDayLabel(ev))
		if !booked {
			msg += ", but that event is no longer booked. Refund the payment, or book the event again."
		} else if over > 0 {
			msg += ". That is " + watchMoney(over) + " more than was owed, so refund the difference."
		} else {
			msg += "."
		}
		c.alertOwners(c.S()["business_name"]+": catering payment", msg, fmt.Sprintf("cat-paid-%d", i64(x["id"])))
		return nil, nil
	}
}
