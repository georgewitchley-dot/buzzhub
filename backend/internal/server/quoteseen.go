package server

// Port of quoteseen.js (round 59): "What changed" on the client's catering quote page. Each look at the public quote
// page (not signed-in staff) keeps what the client saw per event in catering_quote_views (migrations/0078); the next
// look after a change answers changes [{what, was, now}] and changesText, shown for 7 days after the client first saw
// them (or until something else changes, or they accept). Accepting counts as seeing the quote as it is. The event
// shows quoteViewedOn and quoteViews.
// Round 60: the guest count is compared too ("Guests: was 60, now 75"); it is only in the snapshot when the event has one,
// so older snapshots show no false change.
// Round 61: the dietary needs too (caterdietDiff), one line per count or the other text; only in the snapshot when set.

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
)

const quoteseenShownDays = 7

type quoteseenLine struct {
	Label       any `json:"label"`
	AmountCents any `json:"amountCents"`
}

type quoteseenSnap struct {
	EventDate     string          `json:"eventDate"`
	Lines         []quoteseenLine `json:"lines"`
	SubtotalCents int64           `json:"subtotalCents"`
	ServicePct    float64         `json:"servicePct"`
	ServiceCents  int64           `json:"serviceCents"`
	TaxCents      int64           `json:"taxCents"`
	TotalCents    int64           `json:"totalCents"`
	// round 60: only kept when the event has a guest count, so older snapshots stay the same
	Guests int64 `json:"guests,omitempty"`
	// round 61: only kept when the event has dietary needs, for the same reason
	Dietary *caterdiet `json:"dietary,omitempty"`
}

func quoteseenSnapOf(v M) quoteseenSnap {
	s := quoteseenSnap{Lines: []quoteseenLine{}, SubtotalCents: i64(v["subtotalCents"]), ServicePct: f64(v["servicePct"]), ServiceCents: i64(v["serviceCents"]),
		TaxCents: i64(v["taxCents"]), TotalCents: i64(v["totalCents"])}
	if v["guests"] != nil {
		s.Guests = i64(v["guests"])
	}
	s.Dietary = caterdietFromAny(v["dietary"])
	if ev, ok := v["event"].(M); ok {
		s.EventDate = str(ev["eventDate"])
	}
	switch ls := v["lines"].(type) {
	case []M:
		for _, l := range ls {
			s.Lines = append(s.Lines, quoteseenLine{l["label"], l["amountCents"]})
		}
	case []any:
		for _, x := range ls {
			if l, ok := x.(M); ok {
				s.Lines = append(s.Lines, quoteseenLine{l["label"], l["amountCents"]})
			}
		}
	}
	return s
}

// quoteseenDay: "Saturday, Jan 9, 2027"
func quoteseenDay(d string) string {
	if len(d) < 4 {
		return d
	}
	return caterholdDayLabel(d) + ", " + d[:4]
}

func quoteseenMoney(c int64) string {
	if c == 0 {
		return "None"
	}
	return taxfilingUSD(c)
}

func quoteseenService(s quoteseenSnap) string {
	if s.ServiceCents == 0 {
		return "None"
	}
	return fmt.Sprintf("%s (%s%%)", taxfilingUSD(s.ServiceCents), fmtJSNum(s.ServicePct))
}

// quoteseenDiff lists what differs between two snapshots, in the order the client reads them.
func quoteseenDiff(a, b quoteseenSnap) []M {
	out := []M{}
	if a.EventDate != b.EventDate {
		out = append(out, M{"what": "Date", "was": quoteseenDay(a.EventDate), "now": quoteseenDay(b.EventDate)})
	}
	if a.Guests != b.Guests {
		out = append(out, M{"what": "Guests", "was": quoteseenGuests(a.Guests), "now": quoteseenGuests(b.Guests)})
	}
	out = append(out, caterdietDiff(a.Dietary, b.Dietary)...)
	if a.SubtotalCents != b.SubtotalCents {
		out = append(out, M{"what": "Price", "was": quoteseenMoney(a.SubtotalCents), "now": quoteseenMoney(b.SubtotalCents)})
	}
	if a.ServiceCents != b.ServiceCents || a.ServicePct != b.ServicePct {
		out = append(out, M{"what": "Service charge", "was": quoteseenService(a), "now": quoteseenService(b)})
	}
	if a.TaxCents != b.TaxCents {
		out = append(out, M{"what": "Sales tax", "was": quoteseenMoney(a.TaxCents), "now": quoteseenMoney(b.TaxCents)})
	}
	if a.TotalCents != b.TotalCents {
		out = append(out, M{"what": "Total", "was": quoteseenMoney(a.TotalCents), "now": quoteseenMoney(b.TotalCents)})
	}
	return out
}

func quoteseenGuests(g int64) string {
	if g == 0 {
		return "None"
	}
	return strconv.FormatInt(g, 10)
}

func quoteseenText(list []M) any {
	if len(list) == 0 {
		return nil
	}
	parts := make([]string, len(list))
	for i, x := range list {
		parts[i] = fmt.Sprintf("%s: was %s, now %s.", str(x["what"]), str(x["was"]), str(x["now"]))
	}
	return strings.Join(parts, " ")
}

func quoteseenParse(s string) quoteseenSnap {
	var x quoteseenSnap
	_ = json.Unmarshal([]byte(s), &x)
	return x
}

func quoteseenTS(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") }

// quoteseenIsStaff: the request carries a valid staff session (staff looking at the link are not recorded).
func (c *C) quoteseenIsStaff() bool {
	t := cookie(c.R, auth.SessionCookie)
	if t == "" {
		return false
	}
	u, err := c.a.sess.UserFromToken(c.Ctx, c.Tx, t)
	return err == nil && u != nil
}

// quoteseenSeen adds changes / changesText to the quote page answer and records the look when record is true.
func (c *C) quoteseenSeen(holdID any, v M, record bool) error {
	snap := quoteseenSnapOf(v)
	raw, _ := json.Marshal(snap)
	cur := string(raw)
	now := time.Now()
	today := opsToday(c)
	row, err := c.One(`SELECT * FROM catering_quote_views WHERE hold_id = ?`, holdID)
	if err != nil {
		return err
	}
	changes := []M{}
	switch {
	case row == nil:
		if record {
			if _, err := c.Run(`INSERT INTO catering_quote_views (hold_id, base, last, viewed_on, viewed_at, views) VALUES (?,?,?,?,?,1)`, holdID, cur, cur, today, quoteseenTS(now)); err != nil {
				return err
			}
		}
	case str(row["last"]) != cur:
		changes = quoteseenDiff(quoteseenParse(str(row["last"])), snap)
		if record {
			if _, err := c.Run(`UPDATE catering_quote_views SET base = last, last = ?, changed_at = ?, viewed_on = ?, viewed_at = ?, views = views + 1 WHERE hold_id = ?`,
				cur, quoteseenTS(now), today, quoteseenTS(now), holdID); err != nil {
				return err
			}
		}
	default:
		if ch := str(row["changed_at"]); ch != "" && ch >= quoteseenTS(now.Add(-quoteseenShownDays*24*time.Hour)) {
			changes = quoteseenDiff(quoteseenParse(str(row["base"])), snap)
		}
		if record {
			if _, err := c.Run(`UPDATE catering_quote_views SET viewed_on = ?, viewed_at = ?, views = views + 1 WHERE hold_id = ?`, today, quoteseenTS(now), holdID); err != nil {
				return err
			}
		}
	}
	v["changes"], v["changesText"] = changes, quoteseenText(changes)
	return nil
}

// quoteseenAccepted: what the client accepted is what they saw.
func (c *C) quoteseenAccepted(holdID any, v M) error {
	raw, _ := json.Marshal(quoteseenSnapOf(v))
	cur := string(raw)
	now := quoteseenTS(time.Now())
	if _, err := c.Run(`INSERT INTO catering_quote_views (hold_id, base, last, viewed_on, viewed_at, views) VALUES (?,?,?,?,?,0)
    ON CONFLICT(hold_id) DO UPDATE SET base = excluded.base, last = excluded.last, changed_at = NULL, viewed_on = excluded.viewed_on, viewed_at = excluded.viewed_at`,
		holdID, cur, cur, opsToday(c), now); err != nil {
		return err
	}
	v["changes"], v["changesText"] = []M{}, nil
	return nil
}

// quoteseenViewOf: the day the client last looked at the quote (or nil) and how many times, for the event view.
func (c *C) quoteseenViewOf(v M, holdID any) error {
	r, err := c.One(`SELECT viewed_on, views FROM catering_quote_views WHERE hold_id = ?`, holdID)
	if err != nil {
		return err
	}
	v["quoteViewedOn"], v["quoteViews"] = nil, int64(0)
	if r != nil {
		v["quoteViewedOn"], v["quoteViews"] = orNil(r["viewed_on"]), i64(r["views"])
	}
	return nil
}
