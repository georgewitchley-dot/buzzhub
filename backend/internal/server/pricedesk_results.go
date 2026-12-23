package server

import (
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of the "did the price change work?" results and the Google rating trend in pricedesk.js.
//   - Results: for each price change in the last 90 days (not undone), units sold and sales of that dish in the N days
//     before the change against the N days after it (paid orders that are not void, as the planner counts sales).
//     While fewer than N whole days have passed, the after side covers the days so far and the changes are per-day
//     rates; complete says when the after side is full.
//   - Rating trend: one snapshot of the Google rating and review count a day (google_rating_days, from
//     migrations/0028_google_rating.sql), saved whenever the reviews desk fetches from Google.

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

// A change whose old price was put back (POST /price-desk/put-back/{id}) stays in the list with putBackAt; the put-back
// itself (a price change with put_back_of set) is not listed. A change can be put back while the dish is still at the
// new price and nothing changed its price after it.
const pricedeskPutBackMinDays = 7

// pricedeskPutBackBlock is putBackBlock: the dish's price now, and why the change can't be put back ("" when it can).
func (c *C) pricedeskPutBackBlock(r map[string]any) (any, string, error) {
	m, err := c.One(`SELECT price_cents FROM menu_items WHERE id = ?`, r["item_id"])
	if err != nil {
		return nil, "", err
	}
	if m == nil {
		return nil, "This dish is no longer on the menu", nil
	}
	later, err := c.One(`SELECT 1 x FROM price_changes WHERE item_id = ? AND (at > ? OR (at = ? AND id > ?)) LIMIT 1`, r["item_id"], r["at"], r["at"], r["id"])
	if err != nil {
		return nil, "", err
	}
	now := i64(m["price_cents"])
	if now != i64(r["new_cents"]) || later != nil {
		return now, "The price has changed since", nil
	}
	return now, "", nil
}

func (c *C) pricedeskResults(days int, nowMS int64) ([]M, error) {
	rows, err := c.All(`SELECT id, item_id, name, old_cents, new_cents, at, batch FROM price_changes WHERE at >= ? AND undone_at IS NULL AND put_back_of IS NULL AND old_cents <> new_cents ORDER BY at DESC, id DESC LIMIT 200`,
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
		unitsPct, salesPct := pricedeskRateChange(bu, days, au, da), pricedeskRateChange(bs, days, as, da)
		fell := func(v any) bool { f, ok := v.(float64); return ok && f < 0 }
		back, err := c.One(`SELECT at FROM price_changes WHERE put_back_of = ? ORDER BY id DESC LIMIT 1`, r["id"])
		if err != nil {
			return nil, err
		}
		nowC, note, err := c.pricedeskPutBackBlock(r)
		if err != nil {
			return nil, err
		}
		var putBackAt, putBackNote any
		if back != nil {
			putBackAt = back["at"]
		} else if note != "" {
			putBackNote = note
		}
		out = append(out, M{"id": r["id"], "itemId": r["item_id"], "name": r["name"], "at": r["at"], "batch": orNil(r["batch"]), "oldCents": oldC, "newCents": newC,
			"pricePct": pricePct, "daysAfter": da, "complete": da >= days,
			"before": M{"units": bu, "salesCents": bs}, "after": M{"units": au, "salesCents": as},
			"unitsPct": unitsPct, "salesPct": salesPct,
			// fewer sold or less taken per day, with at least a week after the change to go on (every window is 7 days or more)
			"worse":    da >= pricedeskPutBackMinDays && (fell(unitsPct) || fell(salesPct)),
			"nowCents": nowC, "putBackAt": putBackAt, "canPutBack": back == nil && note == "", "putBackNote": putBackNote})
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
	// Put the old price back for one dish of a change (also one dish out of a planned batch, leaving the others as they are).
	rt.staff("POST /price-desk/put-back/{id}", "owner", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.officePriceSweep(); err != nil {
			return err
		}
		r, err := c.One(`SELECT * FROM price_changes WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		if truthy(r["undone_at"]) {
			return conflict("That change was already undone")
		}
		done, err := c.One(`SELECT 1 x FROM price_changes WHERE put_back_of = ?`, r["id"])
		if err != nil {
			return err
		}
		if r["put_back_of"] != nil || done != nil {
			return conflict("The old price was already put back")
		}
		oldC, newC := i64(r["old_cents"]), i64(r["new_cents"])
		if oldC == newC {
			return conflict("That change did not move the price")
		}
		_, note, err := c.pricedeskPutBackBlock(r)
		if err != nil {
			return err
		}
		if note != "" {
			return conflict(note + ", so the old price was not put back")
		}
		if _, err := c.Run(`UPDATE menu_items SET price_cents = ? WHERE id = ?`, oldC, r["item_id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, user_id, put_back_of) VALUES (?,?,?,?,?,?,?)`, r["item_id"], r["name"], newC, oldC, store.Now(), c.U.ID, r["id"]); err != nil {
			return err
		}
		if err := c.pricedeskUpsertSeen(i64(r["item_id"]), oldC); err != nil {
			return err
		}
		if err := c.Audit("menu.price_put_back", fmt.Sprintf("%s: $%s back to $%s", str(r["name"]), dollars(newC), dollars(oldC))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"ok": true, "itemId": r["item_id"], "name": r["name"], "priceCents": oldC})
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
