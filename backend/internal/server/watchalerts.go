package server

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of watchalerts.js: a push to owners and managers when today's sales run well behind a normal day for this
// weekday, and a push to the owner when something unusually large happens (a big order, a big refund or a cash
// drawer that is well off). (The tables are created by migrations/0022_watchalerts.sql.)

func init() { modules = append(modules, (*App).registerWatchAlerts) }

var (
	watchBigKinds  = []string{"order", "refund", "drawer"}
	watchBigTitles = map[string]string{"order": "big order", "refund": "big refund", "drawer": "drawer off"}
)

const watchPaid = `paid_at IS NOT NULL AND status <> 'void'`

// watchNum is Number(v) with a fallback when it is not a number.
func watchNum(v string, d int64) int64 {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return d
	}
	return int64(f)
}

func watchMoney(c int64) string { return "$" + dollars(c) }

// watchPaceView is paceView(): today's sales against the average of the same weekday over the last four weeks,
// counted up to the same local time of day.
func (c *C) watchPaceView() (M, error) {
	s := c.S()
	loc := loadTZ(opsTZ(c))
	nowT := time.Now().In(loc)
	today := nowT.Format("2006-01-02")
	clock := nowT.Format("15:04:05")
	pct := watchNum(s["pace_alert_pct"], 70)
	hour := watchNum(s["pace_alert_hour"], 13)
	t, err := c.Get(`SELECT COALESCE(SUM(total_cents),0)::bigint cents, COUNT(*)::bigint checks FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, today)
	if err != nil {
		return nil, err
	}
	weeks, sum := int64(0), int64(0)
	for k := 1; k <= 4; k++ {
		rows, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE `+watchPaid+` AND localdate(paid_at) = ?`, addDays(today, -7*k))
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			continue
		}
		weeks++
		for _, r := range rows {
			if parseTS(strings.Replace(str(r["paid_at"]), "T", " ", 1)).In(loc).Format("15:04:05") <= clock {
				sum += i64(r["total_cents"])
			}
		}
	}
	normal := int64(0)
	if weeks > 0 {
		normal = int64(math.Floor(float64(sum)/float64(weeks) + 0.5))
	}
	var ratio any
	behind := false
	if weeks >= 2 && normal > 0 {
		r := int64(math.Floor(float64(i64(t["cents"])*100)/float64(normal) + 0.5))
		ratio = r
		behind = int64(nowT.Hour()) >= hour && r < pct
	}
	alerted, err := c.One(`SELECT 1 x FROM pace_alerts WHERE day = ?`, today)
	if err != nil {
		return nil, err
	}
	day, _ := time.Parse("2006-01-02", today)
	return M{
		"enabled": s["pace_alert"] == "1", "pct": pct, "hour": hour, "today": today, "weekday": day.Weekday().String(),
		"now":    M{"cents": i64(t["cents"]), "checks": i64(t["checks"])},
		"normal": M{"cents": normal, "weeks": weeks}, "ratio": ratio, "behind": behind, "alertedToday": alerted != nil,
	}, nil
}

// watchPaceSweep is h.paceSweep(): push managers and owners once a day when sales are behind.
func (c *C) watchPaceSweep() (bool, error) {
	if c.S()["pace_alert"] != "1" {
		return false, nil
	}
	v, err := c.watchPaceView()
	if err != nil || v["behind"] != true {
		return false, err
	}
	r, err := c.Run(`INSERT OR IGNORE INTO pace_alerts (day, ratio, at) VALUES (?, ?, ?)`, v["today"], v["ratio"], store.Now())
	if err != nil {
		return false, err
	}
	if r.Changes == 0 {
		return false, nil
	}
	now, normal := v["now"].(M), v["normal"].(M)
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": slow day so far",
		"body": fmt.Sprintf("Sales are at %v%% of a normal %s (%s against %s).", v["ratio"], str(v["weekday"]), watchMoney(i64(now["cents"])), watchMoney(i64(normal["cents"]))),
		"tag":  "pace", "url": "/watch-alerts"}, 0)
	c.Notify("watchalerts")
	return true, nil
}

// watchBigTicket is h.bigTicket(kind, cents, detail): called where orders are paid, refunds made and drawers closed.
func (c *C) watchBigTicket(kind string, cents int64, detail string) error {
	limit := watchNum(c.S()["bigticket_"+kind+"_cents"], 0)
	if limit == 0 || cents < limit {
		return nil
	}
	if _, err := c.Run(`INSERT INTO bigticket_alerts (kind, cents, detail, at) VALUES (?, ?, ?, ?)`, kind, cents, detail, store.Now()); err != nil {
		return err
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": c.S()["business_name"] + ": " + watchBigTitles[kind],
		"body": watchMoney(cents) + ": " + detail, "tag": "big-" + kind, "url": "/watch-alerts"}, 0)
	c.Notify("watchalerts")
	return nil
}

func (c *C) watchLimits() M {
	s := c.S()
	out := M{}
	for _, k := range watchBigKinds {
		out[k] = watchNum(s["bigticket_"+k+"_cents"], 0)
	}
	return out
}

func (a *App) registerWatchAlerts(rt *router) {
	a.G["paceSweep"] = func(c *C, args ...any) (any, error) { return c.watchPaceSweep() }
	a.every("pace alert", 10*time.Minute, func(c *C) error { _, err := c.watchPaceSweep(); return err })

	rt.staff("GET /watch-alerts/pace", "manager", func(c *C) error {
		v, err := c.watchPaceView()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /watch-alerts/pace/check", "manager", func(c *C) error {
		sent, err := c.watchPaceSweep()
		if err != nil {
			return err
		}
		v, err := c.watchPaceView()
		if err != nil {
			return err
		}
		v["sent"] = sent
		return c.JSON(v)
	})

	rt.staff("GET /watch-alerts/big", "manager", func(c *C) error {
		rows, err := c.All(`SELECT kind, cents, detail, at FROM bigticket_alerts ORDER BY id DESC LIMIT 30`)
		if err != nil {
			return err
		}
		recent := []M{}
		for _, r := range rows {
			recent = append(recent, M{"kind": r["kind"], "cents": i64(r["cents"]), "detail": r["detail"], "at": r["at"]})
		}
		return c.JSON(M{"limits": c.watchLimits(), "recent": recent})
	})
	rt.staff("PUT /watch-alerts/big", "owner", func(c *C) error {
		cents := func() valid.Schema {
			return valid.Number().Int().MinMsg(0, "Use 0 or more").MaxMsg(100_000_000, "That is too much")
		}
		b, err := c.Body(valid.Ordered("order", cents(), "refund", cents(), "drawer", cents()))
		if err != nil {
			return err
		}
		kv := map[string]string{}
		parts := []string{}
		for _, k := range watchBigKinds {
			n := i64(b[k])
			kv["bigticket_"+k+"_cents"] = strconv.FormatInt(n, 10)
			if n > 0 {
				parts = append(parts, k+" "+watchMoney(n))
			} else {
				parts = append(parts, k+" off")
			}
		}
		if err := c.Tx.SetSettings(c.Ctx, kv); err != nil {
			return err
		}
		c.Refresh()
		if err := c.Audit("watchalerts.limits", strings.Join(parts, ", ")); err != nil {
			return err
		}
		c.Notify("watchalerts")
		return c.JSON(M{"ok": true, "limits": c.watchLimits()})
	})
}
