package server

import (
	"math"
	"strings"
	"time"
)

// Port of the "did the price change work?" results and the Google rating trend in pricedesk.js.
//   - Results: for each price change in the last 90 days (not undone), units sold and sales of that dish in the N days
//     before the change against the N days after it (paid orders that are not void, as the planner counts sales).
//     While fewer than N whole days have passed, the after side covers the days so far and the changes are per-day
//     rates; complete says when the after side is full.
//   - Rating trend: one snapshot of the Google rating and review count a day (google_rating_days, from
//     migrations/0026_google_rating.sql), saved whenever the reviews desk fetches from Google.

func init() { modules = append(modules, (*App).registerPriceDeskResults) }

const (
	pricedeskResultLookback = 90
	pricedeskTrendDays      = 90
	pricedeskDayMS          = int64(86400000)
)

func pricedeskSQLAt(ms int64) string { return time.UnixMilli(ms).UTC().Format("2006-01-02 15:04:05") }

// pricedeskRateChange is rateChangePct: the change between two per-day rates in % to one decimal, or null.
func pricedeskRateChange(before int64, beforeDays int, after int64, afterDays int) any {
	if before <= 0 || afterDays <= 0 {
		return nil
	}
	return float64(roundJS(float64(after*int64(beforeDays)*1000)/float64(int64(afterDays)*before)-1000)) / 10
}

func (c *C) pricedeskResults(days int, nowMS int64) ([]M, error) {
	rows, err := c.All(`SELECT id, item_id, name, old_cents, new_cents, at, batch FROM price_changes WHERE at >= ? AND undone_at IS NULL AND old_cents <> new_cents ORDER BY at DESC, id DESC LIMIT 200`,
		pricedeskSQLAt(nowMS-pricedeskResultLookback*pricedeskDayMS))
	if err != nil {
		return nil, err
	}
	sold := func(item any, from, to string) (int64, int64, error) {
		r, err := c.Get(`SELECT COALESCE(SUM(oi.qty),0)::bigint units, COALESCE(SUM(oi.qty * oi.price_cents),0)::bigint sales FROM order_items oi JOIN orders o ON o.id = oi.order_id
			WHERE oi.item_id = ? AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ?`, item, from, to)
		if err != nil {
			return 0, 0, err
		}
		return i64(r["units"]), i64(r["sales"]), nil
	}
	out := []M{}
	for _, r := range rows {
		at := strings.Replace(str(r["at"]), "T", " ", 1)
		if len(at) > 19 {
			at = at[:19]
		}
		tt, err := time.Parse("2006-01-02 15:04:05", at)
		if err != nil {
			continue
		}
		t := tt.UnixMilli()
		da := int(math.Floor(float64(nowMS-t) / float64(pricedeskDayMS)))
		if da > days {
			da = days
		}
		if da < 0 {
			da = 0
		}
		bu, bs, err := sold(r["item_id"], pricedeskSQLAt(t-int64(days)*pricedeskDayMS), pricedeskSQLAt(t))
		if err != nil {
			return nil, err
		}
		var au, as int64
		if da > 0 {
			if au, as, err = sold(r["item_id"], pricedeskSQLAt(t), pricedeskSQLAt(t+int64(da)*pricedeskDayMS)); err != nil {
				return nil, err
			}
		}
		oldC, newC := i64(r["old_cents"]), i64(r["new_cents"])
		var pricePct any
		if oldC > 0 {
			pricePct = float64(roundJS(float64((newC-oldC)*1000)/float64(oldC))) / 10
		}
		out = append(out, M{"id": r["id"], "itemId": r["item_id"], "name": r["name"], "at": r["at"], "batch": orNil(r["batch"]), "oldCents": oldC, "newCents": newC,
			"pricePct": pricePct, "daysAfter": da, "complete": da >= days,
			"before": M{"units": bu, "salesCents": bs}, "after": M{"units": au, "salesCents": as},
			"unitsPct": pricedeskRateChange(bu, days, au, da), "salesPct": pricedeskRateChange(bs, days, as, da)})
	}
	return out, nil
}

// pricedeskSaveRatingDay saves today's rating and review count (one row a day, the latest fetch wins).
func (c *C) pricedeskSaveRatingDay(d map[string]any) error {
	rv, ok := d["rating"]
	if !ok || rv == nil {
		return nil
	}
	rating, ok := rv.(float64)
	if !ok || math.IsNaN(rating) || math.IsInf(rating, 0) {
		return nil
	}
	count := roundJS(f64(d["userRatingCount"]))
	if count < 0 {
		count = 0
	}
	_, err := c.Run(`INSERT INTO google_rating_days (day, rating, count) VALUES (localtoday(), ?, ?) ON CONFLICT(day) DO UPDATE SET rating = excluded.rating, count = excluded.count`, rating, count)
	return err
}

// pricedeskRatingChange is ratingChange: the latest snapshot and the change against the one about 30 days earlier
// (or the oldest there is).
func pricedeskRatingChange(days []M) (any, any) {
	if len(days) == 0 {
		return nil, nil
	}
	last := days[len(days)-1]
	if len(days) < 2 {
		return last, nil
	}
	cut := addDays(str(last["day"]), -30)
	base := days[0]
	for _, d := range days {
		if str(d["day"]) <= cut {
			base = d
		}
	}
	return last, M{"since": base["day"], "rating": float64(roundJS((f64(last["rating"])-f64(base["rating"]))*100)) / 100,
		"count": i64(last["count"]) - i64(base["count"])}
}

func (a *App) registerPriceDeskResults(rt *router) {
	rt.staff("GET /price-desk/results", "manager", func(c *C) error {
		if _, err := c.officePriceSweep(); err != nil {
			return err
		}
		days := watchQInt(c, "days", 14, 7, 30)
		list, err := c.pricedeskResults(days, time.Now().UnixMilli())
		if err != nil {
			return err
		}
		return c.JSON(M{"days": days, "lookbackDays": pricedeskResultLookback, "changes": list})
	})
	rt.staff("GET /reviews-desk/trend", "manager", func(c *C) error {
		today, err := c.Val(`SELECT localtoday() d`)
		if err != nil {
			return err
		}
		t := str(today)
		rows, err := c.All(`SELECT day, rating, count FROM google_rating_days WHERE day >= ? AND day <= ? ORDER BY day`, addDays(t, -(pricedeskTrendDays-1)), t)
		if err != nil {
			return err
		}
		days := []M{}
		for _, r := range rows {
			days = append(days, M{"day": r["day"], "rating": f64(r["rating"]), "count": i64(r["count"])})
		}
		latest, change := pricedeskRatingChange(days)
		return c.JSON(M{"days": days, "today": t, "latest": latest, "change30": change})
	})
}
