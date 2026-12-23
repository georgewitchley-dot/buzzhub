package server

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of nudges.js:
//   - "Send someone home": when, for the last few full hours of today, every hour had at least 2 people on the clock
//     and sales per person on the clock stayed under the owner's target, managers get one push a day (settings
//     sendhome_per_person_cents, 0 is off, and sendhome_hours). People on the clock come from commandStaffByHour.
//     The push names who could go home by the labor screen's rule (morePickSendHome), or keeps "Someone could go home."
//   - "Price change result": once a price change's 14-day "Did it work?" window is complete, the owner gets one push
//     about it. Only windows completed in the last 3 days are pushed, so old changes never flood in.
//   - Review reply speed: per month, how quickly low Google reviews got a reply marked.
// Tables: migrations/0033_owner_nudges.sql.

func init() { modules = append(modules, (*App).registerNudges) }

const (
	nudgesMinStaff      = 2
	nudgesPriceDays     = 14
	nudgesPriceRecent   = 3
	nudgesHourMS        = int64(3600000)
	nudgesTitleSendHome = ": quiet for the team on"
)

// nudgesNum is Number(v) with a fallback when it is not a number ("" is 0).
func nudgesNum(v string, d float64) float64 {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return d
	}
	return f
}

// nudgesCash is $14 for whole dollars, $14.50 otherwise.
func nudgesCash(c int64) string {
	if c%100 == 0 {
		return "$" + strconv.FormatInt(c/100, 10)
	}
	return "$" + dollars(c)
}

func nudgesR1(x float64) float64 { return float64(roundJS(x*10)) / 10 }

func nudgesMS(ts any) (int64, bool) {
	a := strings.Replace(str(ts), "T", " ", 1)
	if len(a) > 19 {
		a = a[:19]
	}
	t, err := time.Parse("2006-01-02 15:04:05", a)
	if err != nil {
		return 0, false
	}
	return t.UnixMilli(), true
}

/* ================= send someone home ================= */

func (c *C) nudgesSendHomeView(nowMS int64) (M, error) {
	s := c.S()
	target := int64(nudgesNum(s["sendhome_per_person_cents"], 0))
	if target < 0 {
		target = 0
	}
	nf := nudgesNum(s["sendhome_hours"], 2)
	n := int(nf)
	if !(nf >= 1) {
		n = 2
	}
	if n > 12 {
		n = 12
	}
	loc := loadTZ(opsTZ(c))
	today := time.UnixMilli(nowMS).In(loc).Format("2006-01-02")
	hourNow := time.UnixMilli(nowMS).In(loc).Hour()
	cents := make([]int64, 24)
	rows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, today)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		cents[parseTS(strings.Replace(str(r["paid_at"]), "T", " ", 1)).In(loc).Hour()] += i64(r["total_cents"])
	}
	onClock, err := c.commandStaffByHour(today, loc)
	if err != nil {
		return nil, err
	}
	hours := []M{}
	var sumC, sumS int64
	allStaffed, allUnder := true, true
	for h := hourNow - n; h < hourNow; h++ {
		if h < 0 {
			continue
		}
		staff := int64(len(onClock[h]))
		var per any
		if staff > 0 {
			per = roundJS(float64(cents[h]) / float64(staff))
		}
		under := staff >= nudgesMinStaff && cents[h] < target*staff
		if staff < nudgesMinStaff {
			allStaffed = false
		}
		if !under {
			allUnder = false
		}
		sumC += cents[h]
		sumS += staff
		hours = append(hours, M{"h": h, "cents": cents[h], "staff": staff, "perPersonCents": per, "under": under})
	}
	onNow, err := c.Val(`SELECT COUNT(DISTINCT user_id) n FROM shifts WHERE clock_out IS NULL AND clock_in >= ?`, pricedeskSQLAt(nowMS-36*nudgesHourMS))
	if err != nil {
		return nil, err
	}
	on := i64(onNow)
	var perPerson any
	perVal := int64(0)
	if sumS > 0 {
		perVal = roundJS(float64(sumC) / float64(sumS))
		perPerson = perVal
	}
	var note any
	switch {
	case target == 0:
		note = "Turned off"
	case len(hours) < n:
		note = "Not enough full hours yet today"
	case !allStaffed:
		note = fmt.Sprintf("Fewer than %d people were on the clock in one of those hours", nudgesMinStaff)
	case !allUnder:
		note = "Sales per person reached the target in one of those hours"
	case on < nudgesMinStaff:
		note = fmt.Sprintf("Fewer than %d people are on the clock now", nudgesMinStaff)
	}
	// who could go home, by the labor screen's rule (longest on first, keeping the minimum crew); none means the old text
	suggest := []M{}
	if target > 0 {
		l, err := c.moreLaborNow()
		if err != nil {
			return nil, err
		}
		people, _ := l["people"].([]M)
		suggest = morePickSendHome(people, s["staff_min"])
	}
	who := "Someone could go home."
	if len(suggest) > 0 {
		names := []string{}
		for _, p := range suggest {
			names = append(names, fmt.Sprintf("%s (%s h)", str(p["name"]), strconv.FormatFloat(f64(p["hours"]), 'f', -1, 64)))
		}
		who = strings.Join(names, " or ") + " could go home."
	}
	var text any
	if target > 0 {
		word := "hours"
		if n == 1 {
			word = "hour"
		}
		text = fmt.Sprintf("Sales per person on the clock have been under %s for %d %s (%d on, %s an hour). %s", nudgesCash(target), n, word, on, nudgesCash(perVal), who)
	}
	sent, err := c.One(`SELECT text, at FROM sendhome_nudges WHERE day = ?`, today)
	if err != nil {
		return nil, err
	}
	var sentText, sentAt any
	if sent != nil {
		sentText, sentAt = sent["text"], sent["at"]
	}
	return M{"enabled": target > 0, "targetCents": target, "hours": n, "today": today, "hourNow": hourNow, "checked": hours, "onNow": on,
		"perPersonCents": perPerson, "wouldSend": note == nil, "note": note, "text": text, "suggest": suggest,
		"sentToday": sent != nil, "sentText": sentText, "sentAt": sentAt}, nil
}

// nudgesSendHomeSweep is h.sendHomeSweep(): one push a day to managers and owners when there are more people on than
// sales need.
func (c *C) nudgesSendHomeSweep() (bool, error) {
	v, err := c.nudgesSendHomeView(time.Now().UnixMilli())
	if err != nil || v["wouldSend"] != true || v["sentToday"] == true {
		return false, err
	}
	per := int64(0)
	if v["perPersonCents"] != nil {
		per = i64(v["perPersonCents"])
	}
	r, err := c.Run(`INSERT OR IGNORE INTO sendhome_nudges (day, per_person_cents, staff, text, at) VALUES (?, ?, ?, ?, ?)`, v["today"], per, v["onNow"], v["text"], store.Now())
	if err != nil {
		return false, err
	}
	if r.Changes == 0 {
		return false, nil
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + nudgesTitleSendHome, "body": v["text"], "tag": "sendhome", "url": "/watch-alerts"}, 0)
	c.Notify("watchalerts")
	return true, nil
}

/* ================= price change result ================= */

func nudgesPctWord(p any) string {
	f, ok := p.(float64)
	if !ok {
		return "no sales before"
	}
	sign := ""
	if f > 0 {
		sign = "+"
	} else if f < 0 {
		sign = "\u2212"
	}
	n := roundJS(f)
	if n < 0 {
		n = -n
	}
	return fmt.Sprintf("%s%d%%", sign, n)
}

func nudgesPriceText(ch M) string {
	head := fmt.Sprintf("Price change result: %s %s\u2192%s:", str(ch["name"]), nudgesCash(i64(ch["oldCents"])), nudgesCash(i64(ch["newCents"])))
	if ch["unitsPct"] == nil && ch["salesPct"] == nil {
		return fmt.Sprintf("%s it was not selling in the %d days before, so there is nothing to compare. Tap to see.", head, nudgesPriceDays)
	}
	nums := fmt.Sprintf("%s units/day %s, sales/day %s.", head, nudgesPctWord(ch["unitsPct"]), nudgesPctWord(ch["salesPct"]))
	if ch["worse"] == true {
		if ch["canPutBack"] == true {
			return nums + " Tap to see or put the old price back."
		}
		return nums + " Tap to see."
	}
	return nums + " It is working. Tap to see."
}

func (c *C) nudgesPriceReady(nowMS int64) (M, error) {
	sentRows, err := c.All(`SELECT change_id FROM price_result_pushes`)
	if err != nil {
		return nil, err
	}
	sent := map[int64]bool{}
	for _, r := range sentRows {
		sent[i64(r["change_id"])] = true
	}
	list, err := c.pricedeskResults(nudgesPriceDays, nowMS)
	if err != nil {
		return nil, err
	}
	due := []M{}
	for _, ch := range list {
		if ch["complete"] != true || ch["putBackAt"] != nil || sent[i64(ch["id"])] {
			continue
		}
		at, ok := nudgesMS(ch["at"])
		if !ok {
			continue
		}
		ready := at + nudgesPriceDays*pricedeskDayMS
		if ready < nowMS-nudgesPriceRecent*pricedeskDayMS {
			continue
		}
		due = append(due, M{"id": ch["id"], "name": ch["name"], "oldCents": ch["oldCents"], "newCents": ch["newCents"], "at": ch["at"], "readyAt": pricedeskSQLAt(ready),
			"unitsPct": ch["unitsPct"], "salesPct": ch["salesPct"], "worse": ch["worse"], "canPutBack": ch["canPutBack"], "text": nudgesPriceText(ch)})
	}
	rows, err := c.All(`SELECT change_id, name, text, at FROM price_result_pushes ORDER BY at DESC, change_id DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	recent := []M{}
	for _, r := range rows {
		recent = append(recent, M{"changeId": i64(r["change_id"]), "name": r["name"], "text": r["text"], "at": r["at"]})
	}
	return M{"days": nudgesPriceDays, "withinDays": nudgesPriceRecent, "due": due, "pushed": recent}, nil
}

// nudgesPriceSweep is h.priceResultSweep(): one push to the owner about each change whose result window just completed.
func (c *C) nudgesPriceSweep() (int, error) {
	if _, err := c.officePriceSweep(); err != nil {
		return 0, err
	}
	v, err := c.nudgesPriceReady(time.Now().UnixMilli())
	if err != nil {
		return 0, err
	}
	n := 0
	for _, ch := range v["due"].([]M) {
		r, err := c.Run(`INSERT OR IGNORE INTO price_result_pushes (change_id, name, text, at) VALUES (?, ?, ?, ?)`, ch["id"], ch["name"], ch["text"], store.Now())
		if err != nil {
			return 0, err
		}
		if r.Changes == 0 {
			continue
		}
		n++
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": c.S()["business_name"] + ": did the price change work?", "body": ch["text"],
			"tag": fmt.Sprintf("price-result-%v", ch["id"]), "url": "/price-desk"}, 0)
	}
	if n > 0 {
		c.Notify("menu")
	}
	return n, nil
}

/* ================= review reply speed ================= */

type nudgesReview struct {
	key, month, name, postedAt string
	stars                      int64
	replied                    bool
	repliedAt                  any
	hours                      any // float64 or nil
}

func nudgesFirstName(a string) string {
	f := strings.Fields(a)
	if len(f) == 0 {
		return "A Google user"
	}
	return f[0]
}

func nudgesYMBack(ym string, k int) string {
	y, _ := strconv.Atoi(ym[:4])
	m, _ := strconv.Atoi(ym[5:7])
	t := y*12 + (m - 1) - k
	return fmt.Sprintf("%d-%02d", t/12, t%12+1)
}

func nudgesSpeedStats(list []nudgesReview) M {
	times := []float64{}
	replied, waiting := 0, 0
	for _, x := range list {
		if x.replied {
			replied++
			if h, ok := x.hours.(float64); ok {
				times = append(times, h)
			}
		} else {
			waiting++
		}
	}
	sort.Float64s(times)
	k := len(times)
	var median, avg any
	if k > 0 {
		mid := k / 2
		if k%2 == 1 {
			median = nudgesR1(times[mid])
		} else {
			median = nudgesR1((times[mid-1] + times[mid]) / 2)
		}
		sum := 0.0
		for _, t := range times {
			sum += t
		}
		avg = nudgesR1(sum / float64(k))
	}
	return M{"low": len(list), "replied": replied, "waiting": waiting, "timed": k, "medianHours": median, "avgHours": avg}
}

func (c *C) nudgesReplySpeed(months int, nowMS int64) (M, error) {
	thisMonth := time.UnixMilli(nowMS).In(loadTZ(opsTZ(c))).Format("2006-01")
	from := nudgesYMBack(thisMonth, months-1) + "-01"
	rows, err := c.All(fmt.Sprintf(`SELECT s.review_key, s.author, s.rating, s.posted_at, localdate(s.posted_at) d, r.at replied_at
		FROM google_reviews_seen s LEFT JOIN google_review_replies r ON r.review_key = s.review_key
		WHERE s.rating BETWEEN 1 AND %d ORDER BY s.posted_at, s.review_key`, pricedeskLowStars))
	if err != nil {
		return nil, err
	}
	all := []nudgesReview{}
	for _, r := range rows {
		d := str(r["d"])
		if d < from || len(d) < 7 {
			continue
		}
		x := nudgesReview{key: str(r["review_key"]), month: d[:7], name: nudgesFirstName(str(r["author"])), postedAt: str(r["posted_at"]),
			stars: i64(r["rating"]), replied: str(r["replied_at"]) != "", repliedAt: orNil(r["replied_at"])}
		posted, ok := nudgesMS(r["posted_at"])
		end, ok2 := nowMS, true
		if x.replied {
			end, ok2 = nudgesMS(r["replied_at"])
		}
		// a reply mark from before the review's posted time can't be timed: counted as replied, left out of the hours
		if ok && ok2 && end >= posted {
			x.hours = nudgesR1(float64(end-posted) / float64(nudgesHourMS))
		}
		all = append(all, x)
	}
	list := []M{}
	for k := 0; k < months; k++ {
		month := nudgesYMBack(thisMonth, k)
		mine := []nudgesReview{}
		for _, x := range all {
			if x.month == month {
				mine = append(mine, x)
			}
		}
		timed := []nudgesReview{}
		for _, x := range mine {
			if x.hours != nil {
				timed = append(timed, x)
			}
		}
		sort.SliceStable(timed, func(i, j int) bool {
			a, b := timed[i].hours.(float64), timed[j].hours.(float64)
			if a != b {
				return a > b
			}
			return timed[i].key < timed[j].key
		})
		if len(timed) > 5 {
			timed = timed[:5]
		}
		slowest := []M{}
		for _, x := range timed {
			slowest = append(slowest, M{"name": x.name, "stars": x.stars, "postedAt": x.postedAt, "replied": x.replied, "hours": x.hours})
		}
		e := nudgesSpeedStats(mine)
		e["month"] = month
		e["slowest"] = slowest
		list = append(list, e)
	}
	return M{"months": months, "stars": pricedeskLowStars, "list": list, "total": nudgesSpeedStats(all)}, nil
}

func (a *App) registerNudges(rt *router) {
	a.G["sendHomeSweep"] = func(c *C, args ...any) (any, error) { return c.nudgesSendHomeSweep() }
	a.every("send home", 10*time.Minute, func(c *C) error { _, err := c.nudgesSendHomeSweep(); return err })
	rt.staff("GET /watch-alerts/send-home", "manager", func(c *C) error {
		v, err := c.nudgesSendHomeView(time.Now().UnixMilli())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /watch-alerts/send-home/check", "manager", func(c *C) error {
		sent, err := c.nudgesSendHomeSweep()
		if err != nil {
			return err
		}
		v, err := c.nudgesSendHomeView(time.Now().UnixMilli())
		if err != nil {
			return err
		}
		v["sent"] = sent
		return c.JSON(v)
	})

	a.G["priceResultSweep"] = func(c *C, args ...any) (any, error) { return c.nudgesPriceSweep() }
	a.every("price results", time.Hour, func(c *C) error { _, err := c.nudgesPriceSweep(); return err })
	rt.staff("GET /price-desk/results/ready", "manager", func(c *C) error {
		v, err := c.nudgesPriceReady(time.Now().UnixMilli())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /price-desk/results/ready/check", "manager", func(c *C) error {
		sent, err := c.nudgesPriceSweep()
		if err != nil {
			return err
		}
		v, err := c.nudgesPriceReady(time.Now().UnixMilli())
		if err != nil {
			return err
		}
		v["sent"] = sent
		return c.JSON(v)
	})

	rt.staff("GET /reviews-desk/reply-speed", "manager", func(c *C) error {
		v, err := c.nudgesReplySpeed(watchQInt(c, "months", 6, 1, 24), time.Now().UnixMilli())
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
