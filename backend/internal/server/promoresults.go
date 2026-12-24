package server

// Port of promoresults.js: promo code results. For a period (default the last 30 days, 7 to 365), per promo code:
// orders, sales, discount given, average check, guests, new guests (first order ever) and guests who came back within
// 30 days. Managers and owners, on the Marketing page next to the promo codes. See promoresults.js for where each
// number comes from.

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

func init() { modules = append(modules, (*App).registerPromoResults) }

const promoresultsRepeatDays = 30

var promoresultsDigits = regexp.MustCompile(`^\d+$`)

func promoresultsPlusDays(ts string, n int) string {
	t, err := time.Parse("2006-01-02 15:04:05", ts)
	if err != nil {
		return ts
	}
	return t.AddDate(0, 0, n).Format("2006-01-02 15:04:05")
}

type promoresultsGroup struct {
	key                          string
	orders, sales, given, unknwn int64
	guestOrder                   map[int64]M
	guestSeq                     []int64
	ids                          map[int64]bool
}

func (c *C) promoresults(raw string) (M, error) {
	days := 30
	if promoresultsDigits.MatchString(raw) {
		n, err := strconv.Atoi(raw)
		if err != nil || n > 365 {
			n = 365
		}
		if n < 7 {
			n = 7
		}
		days = n
	}
	to := opsToday(c)
	from := addDays(to, -(days - 1))
	now := time.Now().UTC().Format("2006-01-02 15:04:05")
	prows, err := c.All(`SELECT * FROM promos ORDER BY id`)
	if err != nil {
		return nil, err
	}
	promos := map[string]M{}
	for _, p := range prows {
		promos[strings.ToUpper(str(p["code"]))] = M(p)
	}
	orders, err := c.All(`SELECT id, customer_id, promo_code, total_cents, discount_cents, created_at FROM orders WHERE promo_code IS NOT NULL AND promo_code <> ''
    AND status <> 'void' AND localdate(created_at) >= ? AND localdate(created_at) <= ? ORDER BY created_at, id`, from, to)
	if err != nil {
		return nil, err
	}
	groups := map[string]*promoresultsGroup{}
	seq := []string{}
	for _, o := range orders {
		key := strings.ToUpper(strings.TrimSpace(str(o["promo_code"])))
		g := groups[key]
		if g == nil {
			g = &promoresultsGroup{key: key, guestOrder: map[int64]M{}, ids: map[int64]bool{}}
			groups[key] = g
			seq = append(seq, key)
		}
		g.orders++
		g.sales += i64(o["total_cents"])
		g.given += i64(o["discount_cents"])
		g.ids[i64(o["id"])] = true
		if o["customer_id"] == nil {
			g.unknwn++
		} else if cid := i64(o["customer_id"]); g.guestOrder[cid] == nil {
			g.guestOrder[cid] = M(o)
			g.guestSeq = append(g.guestSeq, cid)
		}
	}
	var tOrders, tSales, tGiven, tUnknown int64
	allGuests, allNew, allBack := map[int64]bool{}, map[int64]bool{}, map[int64]bool{}
	codes := []M{}
	for _, key := range seq {
		g := groups[key]
		fresh, back, waiting := 0, 0, 0
		for _, cid := range g.guestSeq {
			o := g.guestOrder[cid]
			first, err := c.One(`SELECT id FROM orders WHERE customer_id = ? AND status <> 'void' ORDER BY created_at, id LIMIT 1`, cid)
			if err != nil {
				return nil, err
			}
			if first != nil && g.ids[i64(first["id"])] {
				fresh++
				allNew[cid] = true
			}
			at := str(o["created_at"])
			until := promoresultsPlusDays(at, promoresultsRepeatDays)
			again, err := c.One(`SELECT 1 x FROM orders WHERE customer_id = ? AND status <> 'void' AND id <> ? AND created_at > ? AND created_at <= ? LIMIT 1`, cid, o["id"], at, until)
			if err != nil {
				return nil, err
			}
			if again != nil {
				back++
				allBack[cid] = true
			} else if until > now {
				waiting++
			}
			allGuests[cid] = true
		}
		tOrders += g.orders
		tSales += g.sales
		tGiven += g.given
		tUnknown += g.unknwn
		row := M{"code": key, "promoId": nil, "kind": nil, "value": nil, "note": nil, "active": false,
			"orders": g.orders, "salesCents": g.sales, "discountCents": g.given, "avgCheckCents": roundJS(float64(g.sales) / float64(g.orders)),
			"guests": len(g.guestSeq), "newGuests": fresh, "repeatGuests": back, "repeatWaiting": waiting, "unknownOrders": g.unknwn}
		if p := promos[key]; p != nil {
			row["code"], row["promoId"], row["kind"], row["value"], row["note"], row["active"] = p["code"], p["id"], p["kind"], i64(p["value"]), orNil(p["note"]), i64(p["active"]) == 1
		}
		codes = append(codes, row)
	}
	sort.SliceStable(codes, func(i, j int) bool {
		a, b := codes[i], codes[j]
		if a["salesCents"].(int64) != b["salesCents"].(int64) {
			return a["salesCents"].(int64) > b["salesCents"].(int64)
		}
		return str(a["code"]) < str(b["code"])
	})
	var avg int64
	if tOrders > 0 {
		avg = roundJS(float64(tSales) / float64(tOrders))
	}
	return M{"days": days, "from": from, "to": to, "repeatDays": promoresultsRepeatDays, "codes": codes,
		"totals": M{"orders": tOrders, "salesCents": tSales, "discountCents": tGiven, "avgCheckCents": avg,
			"guests": len(allGuests), "newGuests": len(allNew), "repeatGuests": len(allBack), "unknownOrders": tUnknown}}, nil
}

func (a *App) registerPromoResults(rt *router) {
	rt.staff("GET /promos/results", "manager", func(c *C) error {
		v, err := c.promoresults(c.Q("days"))
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
