package server

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"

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

// pricedeskSaveSeenReviews is saveSeenReviews: keeps every review fetched from Google.
func (c *C) pricedeskSaveSeenReviews(data map[string]any) error {
	now := store.Now()
	list, _ := data["reviews"].([]any)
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
		if _, err := c.Run(`INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES (?,?,?,?,?,?)
			ON CONFLICT(review_key) DO UPDATE SET author = excluded.author, rating = excluded.rating, text = excluded.text`,
			pricedeskReviewKey(rv), str(pricedeskObj(rv["authorAttribution"])["displayName"]), roundJS(f64(rv["rating"])), text, posted, now); err != nil {
			return err
		}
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
			"days": pricedeskDaysSince(r["posted_at"], nowMS), "remindedAt": orNil(r["reminded_at"])})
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
		body = fmt.Sprintf("%s gave %d %s %d days ago and nobody has replied yet.", author, i64(one["rating"]), word, pricedeskDaysSince(one["posted_at"], nowMS))
	} else {
		title = biz + ": reviews waiting for a reply"
		body = fmt.Sprintf("%d reviews of %d stars or fewer have waited over %d days for a reply.", len(due), pricedeskLowStars, pricedeskRemindAfter)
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
