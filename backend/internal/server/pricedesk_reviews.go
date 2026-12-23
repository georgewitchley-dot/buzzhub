package server

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of the low-review reminders in pricedesk.js: each review fetched from Google is kept (google_reviews_seen, from
// migrations/0031_price_putback_reviews_watch.sql) so reviews of 3 stars or fewer with no reply marked can be counted
// and, once, reminded about after they have waited pricedeskRemindAfter days. Reviews posted more than
// pricedeskRemindMax days ago are counted but never reminded about (Google's list can hold old reviews).

func init() { modules = append(modules, (*App).registerPriceDeskReviews) }

const (
	pricedeskRemindAfter = 2
	pricedeskRemindMax   = 30
	pricedeskLowStars    = 3
)

var pricedeskPostedRE = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})`)

// pricedeskPostedAt is postedAtOf: Google's publishTime as a UTC database time, or "".
func pricedeskPostedAt(t any) string {
	m := pricedeskPostedRE.FindStringSubmatch(str(t))
	if m == nil {
		return ""
	}
	return m[1] + " " + m[2]
}

// A review seen for the first time, posted in the last pricedeskAlertMaxDays days, with pricedeskAlertStars stars or
// fewer is pushed to managers and owners right away, once (alerted_at, migrations/0035; setting review_alert_instant).
// The 2-day reminder still comes later if no reply is marked, and then says "Still no reply".
const (
	pricedeskAlertStars   = 2
	pricedeskAlertMaxDays = 7
	pricedeskAlertTextMax = 80
)

// pricedeskAlertSnippet is alertSnippet(): the review text on one line, cut to about pricedeskAlertTextMax characters (at a word end when it can) with "…".
func pricedeskAlertSnippet(t string) string {
	one := []rune(strings.Join(strings.Fields(t), " "))
	if len(one) <= pricedeskAlertTextMax {
		return string(one)
	}
	cut := one[:pricedeskAlertTextMax-1]
	for i := len(cut) - 1; i >= pricedeskAlertTextMax/2; i-- {
		if cut[i] == ' ' { // end on a whole word when there is one
			cut = cut[:i]
			break
		}
	}
	return strings.TrimRightFunc(string(cut), unicode.IsSpace) + "…"
}

// pricedeskReviewAlertText is reviewAlertText().
func pricedeskReviewAlertText(author string, rating int64, text string) string {
	who := "a Google user"
	if f := strings.Fields(author); len(f) > 0 {
		who = f[0]
	}
	snip := pricedeskAlertSnippet(text)
	tail := "."
	if snip != "" {
		tail = ": '" + snip + "'"
	}
	return fmt.Sprintf("New %d-star Google review from %s%s Tap to reply.", rating, who, tail)
}

// pricedeskSaveSeenReviews is saveSeenReviews: keeps every review fetched from Google, and pushes new low ones.
func (c *C) pricedeskSaveSeenReviews(data map[string]any) error {
	now := store.Now()
	nowMS := time.Now().UnixMilli()
	list, _ := data["reviews"].([]any)
	type fresh struct {
		key, author, text, posted string
		rating                    int64
	}
	news := []fresh{}
	for _, x := range list {
		rv := pricedeskObj(x)
		text := str(pricedeskObj(rv["text"])["text"])
		if text == "" {
			text = str(pricedeskObj(rv["originalText"])["text"])
		}
		posted := pricedeskPostedAt(rv["publishTime"])
		if posted == "" {
			posted = now
		}
		key, author, rating := pricedeskReviewKey(rv), str(pricedeskObj(rv["authorAttribution"])["displayName"]), roundJS(f64(rv["rating"]))
		had, err := c.One(`SELECT 1 x FROM google_reviews_seen WHERE review_key = ?`, key)
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES (?,?,?,?,?,?)
			ON CONFLICT(review_key) DO UPDATE SET author = excluded.author, rating = excluded.rating, text = excluded.text`,
			key, author, rating, text, posted, now); err != nil {
			return err
		}
		if had == nil {
			news = append(news, fresh{key, author, text, posted, rating})
		}
	}
	s := c.S()
	if s["review_alert_instant"] == "0" {
		return nil
	}
	since := pricedeskSQLAt(nowMS - pricedeskAlertMaxDays*pricedeskDayMS)
	for _, rv := range news {
		if !(rv.rating >= 1 && rv.rating <= pricedeskAlertStars) || rv.posted < since {
			continue
		}
		r, err := c.Run(`UPDATE google_reviews_seen SET alerted_at = ? WHERE review_key = ? AND alerted_at IS NULL`, now, rv.key)
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			continue
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": fmt.Sprintf("%s: new %d-star review", s["business_name"], rv.rating),
			"body": pricedeskReviewAlertText(rv.author, rv.rating, rv.text), "tag": "review-" + rv.key, "url": "/price-desk"}, 0)
	}
	return nil
}

var pricedeskWaiting = fmt.Sprintf(`FROM google_reviews_seen s WHERE s.rating BETWEEN 1 AND %d AND NOT EXISTS (SELECT 1 FROM google_review_replies r WHERE r.review_key = s.review_key)`, pricedeskLowStars)

func pricedeskDaysSince(at any, nowMS int64) int64 {
	a := strings.Replace(str(at), "T", " ", 1)
	if len(a) > 19 {
		a = a[:19]
	}
	t, err := time.Parse("2006-01-02 15:04:05", a)
	if err != nil {
		return 0
	}
	d := int64(math.Floor(float64(nowMS-t.UnixMilli()) / float64(pricedeskDayMS)))
	if d < 0 {
		return 0
	}
	return d
}

// pricedeskWaitingReviews is waitingReviews().
func (c *C) pricedeskWaitingReviews(nowMS int64) (M, error) {
	n, err := c.Val(`SELECT COUNT(*) n ` + pricedeskWaiting)
	if err != nil {
		return nil, err
	}
	rows, err := c.All(`SELECT s.* ` + pricedeskWaiting + ` ORDER BY s.posted_at DESC, s.review_key LIMIT 50`)
	if err != nil {
		return nil, err
	}
	list := []M{}
	for _, r := range rows {
		author := str(r["author"])
		if author == "" {
			author = "A Google user"
		}
		list = append(list, M{"key": r["review_key"], "author": author, "rating": i64(r["rating"]), "text": r["text"], "postedAt": r["posted_at"],
			"days": pricedeskDaysSince(r["posted_at"], nowMS), "remindedAt": orNil(r["reminded_at"]), "alertedAt": orNil(r["alerted_at"])})
	}
	return M{"count": i64(n), "afterDays": pricedeskRemindAfter, "stars": pricedeskLowStars, "reviews": list}, nil
}

// pricedeskReviewReminderSweep is reviewReminderSweep(): reminds managers and owners once about each low review that
// has waited long enough. Returns how many.
func (c *C) pricedeskReviewReminderSweep(nowMS int64) (int, error) {
	due, err := c.All(`SELECT s.* `+pricedeskWaiting+` AND s.reminded_at IS NULL AND s.posted_at <= ? AND s.posted_at >= ? ORDER BY s.posted_at, s.review_key`,
		pricedeskSQLAt(nowMS-pricedeskRemindAfter*pricedeskDayMS), pricedeskSQLAt(nowMS-pricedeskRemindMax*pricedeskDayMS))
	if err != nil || len(due) == 0 {
		return 0, err
	}
	at := store.Now()
	for _, r := range due {
		if _, err := c.Run(`UPDATE google_reviews_seen SET reminded_at = ? WHERE review_key = ?`, at, r["review_key"]); err != nil {
			return 0, err
		}
	}
	biz := c.S()["business_name"]
	// after an instant alert, the reminder says so: the team already heard about it once
	still := ""
	for _, r := range due {
		if r["alerted_at"] != nil {
			still = "Still no reply. "
		}
	}
	var title, body string
	if len(due) == 1 {
		one := due[0]
		author := str(one["author"])
		if author == "" {
			author = "A Google user"
		}
		word := "stars"
		if i64(one["rating"]) == 1 {
			word = "star"
		}
		title = biz + ": a review is waiting for a reply"
		body = fmt.Sprintf("%s%s gave %d %s %d days ago and nobody has replied yet.", still, author, i64(one["rating"]), word, pricedeskDaysSince(one["posted_at"], nowMS))
	} else {
		title = biz + ": reviews waiting for a reply"
		body = fmt.Sprintf("%s%d reviews of %d stars or fewer have waited over %d days for a reply.", still, len(due), pricedeskLowStars, pricedeskRemindAfter)
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": title, "body": body, "tag": "review-reminder", "url": "/price-desk"}, 0)
	return len(due), nil
}

func (a *App) registerPriceDeskReviews(rt *router) {
	// Reviews of 3 stars or fewer with no reply marked yet, from every review fetched so far.
	rt.staff("GET /reviews-desk/waiting", "manager", func(c *C) error {
		v, err := c.pricedeskWaitingReviews(time.Now().UnixMilli())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /reviews-desk/waiting/check", "manager", func(c *C) error {
		now := time.Now().UnixMilli()
		sent, err := c.pricedeskReviewReminderSweep(now)
		if err != nil {
			return err
		}
		if sent > 0 {
			c.Notify("reviews")
		}
		v, err := c.pricedeskWaitingReviews(now)
		if err != nil {
			return err
		}
		v["sent"] = sent
		return c.JSON(v)
	})
	a.every("review reminders", time.Hour, func(c *C) error {
		sent, err := c.pricedeskReviewReminderSweep(time.Now().UnixMilli())
		if sent > 0 {
			c.Notify("reviews")
		}
		return err
	})
}
