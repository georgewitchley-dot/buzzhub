package server

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of the monthly staff watch summary in watchreports.js: on the 1st of each month from 9am (the owner's local
// time) the owners get one notification about last month: how many people stood out and the top one with why, or
// "Nobody stood out". staff_watch_months (migrations/0031_price_putback_reviews_watch.sql) remembers the months sent.

func init() { modules = append(modules, (*App).registerWatchMonthly) }

const watchMonthlyHour = 9

var (
	watchMonthNames  = []string{"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"}
	watchMetricWords = map[string]string{"discount": "discounts", "comp": "comps", "void": "voids", "refund": "refunds"}
)

// watchMonthlySummary is monthlySummary(): last month's staff watch in one line.
func (c *C) watchMonthlySummary() (M, error) {
	tv, err := c.Val(`SELECT localtoday() d`)
	if err != nil {
		return nil, err
	}
	t := str(tv)
	ty, _ := strconv.Atoi(t[:4])
	tm, _ := strconv.Atoi(t[5:7])
	idx := ty*12 + tm - 2 // last month
	y, m := idx/12, idx%12+1
	month := fmt.Sprintf("%d-%02d", y, m)
	from, to := month+"-01", addDays(t[:7]+"-01", -1)
	label := fmt.Sprintf("%s %d", watchMonthNames[m-1], y)
	team, people, err := c.watchStaff(from, to)
	if err != nil {
		return nil, err
	}
	flagged := []M{}
	for _, p := range people {
		if p["flags"].(int) > 0 {
			flagged = append(flagged, p)
		}
	}
	n := len(flagged)
	text := "Nobody stood out in " + label + "."
	var top any
	if n > 0 {
		tp := flagged[0]
		why := []string{}
		teamSales := float64(i64(team["salesCents"]))
		sales := float64(i64(tp["salesCents"]))
		for _, k := range watchMetrics {
			mk := tp[k].(M)
			if mk["flag"] != true {
				continue
			}
			tc := float64(i64(team[k].(M)["cents"]))
			times := float64(roundJS((float64(i64(mk["cents"]))/sales)/(tc/teamSales)*10)) / 10
			why = append(why, watchMetricWords[k]+" "+strconv.FormatFloat(times, 'f', -1, 64)+"× the team rate")
		}
		word := "people"
		if n == 1 {
			word = "person"
		}
		text = fmt.Sprintf("%d %s stood out in %s. %s: %s.", n, word, label, str(tp["name"]), strings.Join(why, ", "))
		top = M{"userId": tp["userId"], "name": tp["name"], "why": why}
	}
	sent, err := c.One(`SELECT at FROM staff_watch_months WHERE month = ?`, month)
	if err != nil {
		return nil, err
	}
	var sentAt any
	if sent != nil {
		sentAt = sent["at"]
	}
	return M{"enabled": c.S()["staff_watch_monthly"] != "0", "month": month, "label": label, "from": from, "to": to, "flagged": n, "top": top,
		"text": text, "sent": sent != nil, "sentAt": sentAt}, nil
}

// watchSendMonthly is sendMonthly(): sends last month's summary to the owners, once a month.
func (c *C) watchSendMonthly() (bool, error) {
	v, err := c.watchMonthlySummary()
	if err != nil {
		return false, err
	}
	r, err := c.Run(`INSERT OR IGNORE INTO staff_watch_months (month, text, at) VALUES (?, ?, ?)`, v["month"], v["text"], store.Now())
	if err != nil || r.Changes == 0 {
		return false, err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": c.S()["business_name"] + ": staff watch for " + str(v["label"]), "body": v["text"],
		"tag": "staff-watch-month", "url": "/watch-reports"}, 0)
	return true, nil
}

// watchMonthlySweep is monthlySweep(): on the 1st of the month from 9am (local time), unless it is switched off.
func (c *C) watchMonthlySweep() (bool, error) {
	if c.S()["staff_watch_monthly"] == "0" {
		return false, nil
	}
	now := time.Now().In(loadTZ(opsTZ(c)))
	if now.Day() != 1 || now.Hour() < watchMonthlyHour {
		return false, nil
	}
	return c.watchSendMonthly()
}

func (a *App) registerWatchMonthly(rt *router) {
	// Last month's summary (what the 1st-of-the-month notification says), and "send it now" for the owner.
	rt.staff("GET /watch-reports/monthly", "manager", func(c *C) error {
		v, err := c.watchMonthlySummary()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /watch-reports/monthly/send", "owner", func(c *C) error {
		sent, err := c.watchSendMonthly()
		if err != nil {
			return err
		}
		if sent {
			c.Notify("watchreports")
		}
		v, err := c.watchMonthlySummary()
		if err != nil {
			return err
		}
		v["sentNow"] = sent
		return c.JSON(v)
	})
	a.every("staff watch month", 10*time.Minute, func(c *C) error {
		sent, err := c.watchMonthlySweep()
		if sent {
			c.Notify("watchreports")
		}
		return err
	})
}
