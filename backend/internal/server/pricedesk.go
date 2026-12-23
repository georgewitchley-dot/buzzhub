package server

import (
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of pricedesk.js: the price increase planner (preview, apply as a batch, history, undo a batch) on top of the
// existing menu price history (price_changes), and the Google reviews desk (Places API reviews with the owner's key,
// suggested replies, and which reviews were answered).
// (Tables and columns come from migrations/0024_pricedesk.sql.)

func init() { modules = append(modules, (*App).registerPriceDesk) }

var (
	pricedeskBatchRE = regexp.MustCompile(`^[a-f0-9]{12}$`)
	pricedeskKeyRE   = regexp.MustCompile(`^[A-Za-z0-9_-]{20,}$`)
)

/* ================= price planner ================= */

// pricedeskPlanPrice is planPrice: the change, then the rounding, never below zero.
func pricedeskPlanPrice(cents int64, mode string, amount float64, round string) int64 {
	var raw float64
	if mode == "pct" {
		raw = float64(cents) * (100 + amount) / 100
	} else {
		raw = float64(cents) + amount
	}
	var v int64
	switch round {
	case "0.05":
		v = roundJS(raw/5) * 5
	case "0.25":
		v = roundJS(raw/25) * 25
	case "0.99":
		v = roundJS((raw+1)/100)*100 - 1
	default:
		v = roundJS(raw)
	}
	if v < 0 {
		return 0
	}
	return v
}

type pricedeskPlanBody struct {
	scope, category, mode, round string
	itemIDs                      []int64
	amount                       float64
}

func (c *C) pricedeskReadPlan() (*pricedeskPlanBody, error) {
	b, err := c.Body(valid.Ordered("scope", valid.Enum("all", "category", "items"), "category", valid.String().Trim().Max(60).Default(""),
		"itemIds", valid.Array(valid.Int().Min(1)).Max(500).Default([]any{}), "mode", valid.Enum("pct", "cents"), "amount", valid.Number(),
		"round", valid.Enum("none", "0.05", "0.25", "0.99").Default("none")))
	if err != nil {
		return nil, err
	}
	p := &pricedeskPlanBody{scope: str(b["scope"]), category: str(b["category"]), mode: str(b["mode"]), round: str(b["round"]), amount: f64(b["amount"])}
	if arr, ok := b["itemIds"].([]any); ok {
		for _, v := range arr {
			p.itemIDs = append(p.itemIDs, i64(v))
		}
	}
	if p.mode == "pct" && (p.amount < -50 || p.amount > 50) {
		return nil, bad("Keep the change between -50% and +50%")
	}
	if p.mode == "cents" && (p.amount != math.Trunc(p.amount) || p.amount < -1000 || p.amount > 1000) {
		return nil, bad("Keep the change between -$10.00 and +$10.00")
	}
	if p.amount == 0 {
		return nil, bad("Enter how much to change prices by")
	}
	if p.scope == "category" && p.category == "" {
		return nil, bad("Pick a category")
	}
	if p.scope == "items" && len(p.itemIDs) == 0 {
		return nil, bad("Pick at least one dish")
	}
	return p, nil
}

func pricedeskNum(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

func pricedeskDescribe(b *pricedeskPlanBody) string {
	var s string
	if b.mode == "pct" {
		sign := ""
		if b.amount > 0 {
			sign = "+"
		}
		s = sign + pricedeskNum(b.amount) + "%"
	} else {
		sign := "-"
		if b.amount > 0 {
			sign = "+"
		}
		s = fmt.Sprintf("%s$%.2f", sign, math.Abs(b.amount)/100)
	}
	switch b.scope {
	case "all":
		s += " on the whole menu"
	case "category":
		s += " on " + b.category
	default:
		s += fmt.Sprintf(" on %d picked dishes", len(b.itemIDs))
	}
	if b.round != "none" {
		s += ", rounded to " + b.round
	}
	return s
}

type pricedeskRow struct {
	id                                       int64
	name                                     any
	category                                 string
	current, newC, units, revenue, projected int64
	cost                                     *int64
}

func (r pricedeskRow) change() int64 { return r.newC - r.current }

func pricedeskPct(cost *int64, price int64) any {
	if cost == nil || price <= 0 {
		return nil
	}
	return round1(float64(*cost) * 100 / float64(price))
}

func (r pricedeskRow) json() M {
	var cost any
	if r.cost != nil {
		cost = *r.cost
	}
	return M{"id": r.id, "name": r.name, "category": r.category, "currentCents": r.current, "newCents": r.newC, "changeCents": r.change(), "units": r.units,
		"revenueCents": r.revenue, "projectedCents": r.projected, "costCents": cost, "foodCostPct": pricedeskPct(r.cost, r.current), "newFoodCostPct": pricedeskPct(r.cost, r.newC)}
}

// pricedeskPlan is pricePlan: every dish in scope with its price now and after, its last 30 days and its food cost.
func (c *C) pricedeskPlan(b *pricedeskPlanBody) ([]pricedeskRow, M, error) {
	all, err := c.All(`SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY id`)
	if err != nil {
		return nil, nil, err
	}
	want := map[int64]bool{}
	for _, id := range b.itemIDs {
		want[id] = true
	}
	items := []store.Row{}
	for _, m := range all {
		if b.scope == "category" && str(m["category"]) != b.category {
			continue
		}
		if b.scope == "items" && !want[i64(m["id"])] {
			continue
		}
		items = append(items, m)
	}
	if len(items) == 0 {
		return nil, nil, bad("No dishes on the menu match that")
	}
	sold, err := c.All(`SELECT oi.item_id id, SUM(oi.qty)::bigint qty, SUM(oi.qty * oi.price_cents)::bigint rev FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at > datetime('now', '-30 days') AND o.status <> 'void' GROUP BY oi.item_id`)
	if err != nil {
		return nil, nil, err
	}
	soldMap := map[int64]store.Row{}
	for _, r := range sold {
		soldMap[i64(r["id"])] = r
	}
	costs, err := c.All(`SELECT r.item_id id, SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id GROUP BY r.item_id`)
	if err != nil {
		return nil, nil, err
	}
	costMap := map[int64]int64{}
	for _, r := range costs {
		if r["c"] != nil {
			costMap[i64(r["id"])] = roundJS(f64(r["c"]))
		}
	}
	rows := []pricedeskRow{}
	for _, m := range items {
		id, price := i64(m["id"]), i64(m["price_cents"])
		r := pricedeskRow{id: id, name: m["name"], category: str(m["category"]), current: price, newC: pricedeskPlanPrice(price, b.mode, b.amount, b.round)}
		if s, ok := soldMap[id]; ok {
			r.units, r.revenue = i64(s["qty"]), i64(s["rev"])
		}
		r.projected = max(0, r.revenue+r.units*r.change())
		if v, ok := costMap[id]; ok {
			cv := v
			r.cost = &cv
		}
		rows = append(rows, r)
	}
	var changing, units, revenue, projected, lift, costed, costSum, before, after int64
	for _, r := range rows {
		if r.change() != 0 {
			changing++
		}
		units += r.units
		revenue += r.revenue
		projected += r.projected
		lift += r.projected - r.revenue
		if r.cost != nil {
			costed++
			if r.units > 0 {
				costSum += *r.cost * r.units
				before += r.current * r.units
				after += r.newC * r.units
			}
		}
	}
	var fcBefore, fcAfter any
	if before > 0 {
		fcBefore = round1(float64(costSum) * 100 / float64(before))
	}
	if after > 0 {
		fcAfter = round1(float64(costSum) * 100 / float64(after))
	}
	return rows, M{"dishes": len(rows), "changing": changing, "units": units, "revenueCents": revenue, "projectedCents": projected, "liftCents": lift,
		"costedDishes": costed, "foodCostPct": fcBefore, "newFoodCostPct": fcAfter}, nil
}

func pricedeskBatchID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

/* ================= Google reviews ================= */

// pricedeskPlacesFetch is the call to Google, swappable for tests. Returns the Place Details JSON or a *pricedeskHTTPErr.
var pricedeskPlacesFetch = func(ctx context.Context, placeID, key string) (map[string]any, error) {
	base := strings.TrimRight(os.Getenv("PLACES_API_BASE"), "/")
	if base == "" {
		base = "https://places.googleapis.com/v1"
	}
	cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, "GET", base+"/places/"+url.PathEscape(placeID), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Goog-Api-Key", key)
	req.Header.Set("X-Goog-FieldMask", "rating,userRatingCount,reviews")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, &pricedeskHTTPErr{res.StatusCode}
	}
	out := map[string]any{}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

type pricedeskHTTPErr struct{ status int }

func (e *pricedeskHTTPErr) Error() string { return fmt.Sprintf("google %d", e.status) }

type pricedeskHit struct {
	at   time.Time
	data map[string]any
}

var (
	pricedeskCacheMu sync.Mutex
	pricedeskCache   = map[string]pricedeskHit{}
)

const pricedeskCacheFor = 30 * time.Minute

func (c *C) pricedeskSecret(name string) (string, error) {
	r, err := c.One(`SELECT value FROM pricedesk_secrets WHERE name = ?`, name)
	if err != nil || r == nil {
		return "", err
	}
	return str(r["value"]), nil
}

func pricedeskSHA(s string) string { h := sha1.Sum([]byte(s)); return hex.EncodeToString(h[:]) }

func pricedeskObj(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

// pricedeskReviewKey is reviewKeyOf: Google's review name, else a hash of author and time.
func pricedeskReviewKey(rv map[string]any) string {
	if n := str(rv["name"]); n != "" {
		return n
	}
	return "r:" + pricedeskSHA(str(pricedeskObj(rv["authorAttribution"])["displayName"]) + "|" + str(rv["publishTime"]))[:20]
}

// pricedeskDraft is draftReply: a ready-to-edit reply for a review, from the star rating.
func pricedeskDraft(s map[string]string, author string, rating int64) M {
	first := ""
	if f := strings.Fields(author); len(f) > 0 {
		first = f[0]
	}
	if first == "" {
		first = "there"
	}
	hi := "Hi " + first + ","
	biz := s["business_name"]
	if biz == "" {
		biz = "us"
	}
	call := "please get in touch with us directly"
	if s["business_phone"] != "" {
		call = "please call us at " + s["business_phone"]
	}
	sign := ""
	if s["business_name"] != "" {
		sign = "\n\nThe " + s["business_name"] + " team"
	}
	switch {
	case rating >= 5:
		return M{"tone": "thanks", "reply": hi + " thank you so much for the 5-star review! We're really glad you enjoyed your visit to " + biz + ". The whole team will love reading this, and we can't wait to see you again soon." + sign}
	case rating == 4:
		return M{"tone": "thanks", "reply": hi + " thank you for the kind words and the 4 stars! We're glad you had a good time at " + biz + ". If there's anything that would have made it a 5, we'd love to hear it. Hope to see you again soon." + sign}
	case rating == 3:
		return M{"tone": "mixed", "reply": hi + " thank you for taking the time to share this. We're glad parts of your visit went well, and sorry it wasn't better all round. We've passed your comments on to the team so we can do better. We hope you'll give us another try soon." + sign}
	}
	return M{"tone": "sorry", "reply": hi + " we're really sorry your visit to " + biz + " didn't go the way it should have. Thank you for telling us, and we've shared it with the team. We'd like to make it right, so " + call + " and ask for a manager. We hope you'll give us another chance." + sign}
}

func (c *C) pricedeskUpsertSeen(id, cents int64) error {
	_, err := c.Run(`INSERT INTO price_seen (item_id, cents) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents`, id, cents)
	return err
}

// pricedeskApply is applyPrices: changes menu prices as one batch (the new price, a price_changes row with the batch id,
// price_seen, the audit and the menu refresh). Used by the planner's apply and by planned price changes when they come
// due (priceschedule.go). Only id, name, current and newC of each row are used. Gives the batch id.
func (c *C) pricedeskApply(change []pricedeskRow, u *auth.User, ip, summary string) (string, error) {
	batch, at := pricedeskBatchID(), store.Now()
	var uid any
	if u != nil {
		uid = u.ID
	}
	for _, r := range change {
		if _, err := c.Run(`UPDATE menu_items SET price_cents = ? WHERE id = ?`, r.newC, r.id); err != nil {
			return "", err
		}
		if _, err := c.Run(`INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, batch, user_id) VALUES (?,?,?,?,?,?,?)`, r.id, r.name, r.current, r.newC, at, batch, uid); err != nil {
			return "", err
		}
		if err := c.pricedeskUpsertSeen(r.id, r.newC); err != nil {
			return "", err
		}
	}
	if err := c.AuditAs(u, "menu.price_plan", fmt.Sprintf("%d prices: %s", len(change), summary), ip); err != nil {
		return "", err
	}
	c.Notify("menu")
	return batch, nil
}

func (a *App) registerPriceDesk(rt *router) {
	/* ----- planner ----- */
	rt.staff("POST /price-plan/preview", "manager", func(c *C) error {
		b, err := c.pricedeskReadPlan()
		if err != nil {
			return err
		}
		rows, totals, err := c.pricedeskPlan(b)
		if err != nil {
			return err
		}
		items := []M{}
		for _, r := range rows {
			items = append(items, r.json())
		}
		return c.JSON(M{"items": items, "totals": totals, "summary": pricedeskDescribe(b)})
	})
	rt.staff("POST /price-plan/apply", "owner", func(c *C) error {
		b, err := c.pricedeskReadPlan()
		if err != nil {
			return err
		}
		if _, err := c.officePriceSweep(); err != nil {
			return err
		}
		rows, _, err := c.pricedeskPlan(b)
		if err != nil {
			return err
		}
		change := []pricedeskRow{}
		for _, r := range rows {
			if r.change() != 0 {
				change = append(change, r)
			}
		}
		if len(change) == 0 {
			return bad("None of these prices would change")
		}
		batch, err := c.pricedeskApply(change, c.U, c.IP(), pricedeskDescribe(b))
		if err != nil {
			return err
		}
		return c.JSON(M{"batch": batch, "changed": len(change), "unchanged": len(rows) - len(change)})
	})
	rt.staff("GET /price-plan/history", "manager", func(c *C) error {
		rows, err := c.All(`SELECT c.*, m.price_cents now_cents FROM price_changes c LEFT JOIN menu_items m ON m.id = c.item_id WHERE c.batch IS NOT NULL ORDER BY c.id DESC LIMIT 3000`)
		if err != nil {
			return err
		}
		type group struct {
			m     M
			items []M
		}
		order := []*group{}
		by := map[string]*group{}
		for _, r := range rows {
			k := str(r["batch"])
			g := by[k]
			if g == nil {
				if len(order) >= 20 {
					continue
				}
				name, err := c.crewpathName(r["user_id"])
				if err != nil {
					return err
				}
				g = &group{m: M{"batch": k, "at": r["at"], "by": name, "undoneAt": orNil(r["undone_at"])}}
				by[k] = g
				order = append(order, g)
			}
			changed := r["now_cents"] == nil || i64(r["now_cents"]) != i64(r["new_cents"])
			it := M{"itemId": i64(r["item_id"]), "name": r["name"], "oldCents": i64(r["old_cents"]), "newCents": i64(r["new_cents"]), "nowCents": nil, "changedSince": changed}
			if r["now_cents"] != nil {
				it["nowCents"] = i64(r["now_cents"])
			}
			g.items = append([]M{it}, g.items...)
		}
		out := []M{}
		for _, g := range order {
			var up int64
			for _, it := range g.items {
				up += it["newCents"].(int64) - it["oldCents"].(int64)
			}
			g.m["items"] = g.items
			g.m["count"] = len(g.items)
			g.m["upCents"] = up
			g.m["undone"] = g.m["undoneAt"] != nil
			out = append(out, g.m)
		}
		return c.JSON(M{"batches": out})
	})
	rt.staff("POST /price-plan/undo/{batch}", "owner", func(c *C) error {
		batch := c.Param("batch")
		rows := []store.Row{}
		if pricedeskBatchRE.MatchString(batch) {
			var err error
			if rows, err = c.All(`SELECT * FROM price_changes WHERE batch = ? ORDER BY id`, batch); err != nil {
				return err
			}
		}
		if len(rows) == 0 {
			return notFound("Not found")
		}
		if truthy(rows[0]["undone_at"]) {
			return conflict("That change was already undone")
		}
		if _, err := c.officePriceSweep(); err != nil {
			return err
		}
		at := store.Now()
		var restored, skipped int64
		for _, r := range rows {
			m, err := c.One(`SELECT price_cents FROM menu_items WHERE id = ?`, r["item_id"])
			if err != nil {
				return err
			}
			if m == nil || i64(m["price_cents"]) != i64(r["new_cents"]) {
				skipped++
				continue
			}
			if _, err := c.Run(`UPDATE menu_items SET price_cents = ? WHERE id = ?`, r["old_cents"], r["item_id"]); err != nil {
				return err
			}
			if _, err := c.Run(`INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, user_id) VALUES (?,?,?,?,?,?)`, r["item_id"], r["name"], r["new_cents"], r["old_cents"], at, c.U.ID); err != nil {
				return err
			}
			if err := c.pricedeskUpsertSeen(i64(r["item_id"]), i64(r["old_cents"])); err != nil {
				return err
			}
			restored++
		}
		if _, err := c.Run(`UPDATE price_changes SET undone_at = ? WHERE batch = ?`, at, batch); err != nil {
			return err
		}
		detail := fmt.Sprintf("%d prices put back", restored)
		if skipped > 0 {
			detail += fmt.Sprintf(", %d skipped (changed since)", skipped)
		}
		if err := c.Audit("menu.price_undo", detail); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"restored": restored, "skipped": skipped})
	})

	/* ----- Google reviews desk ----- */
	rt.staff("GET /reviews-desk/setup", "manager", func(c *C) error {
		key, err := c.pricedeskSecret("google_places_key")
		if err != nil {
			return err
		}
		return c.JSON(M{"placeIdSet": c.S()["google_place_id"] != "", "keySet": key != ""})
	})
	rt.staff("PUT /reviews-desk/key", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("key", valid.String().Trim().Max(200).Refine(func(k string) bool { return k == "" || pricedeskKeyRE.MatchString(k) }, "That does not look like a Google API key")))
		if err != nil {
			return err
		}
		key := str(b["key"])
		detail := "Google key removed"
		if key != "" {
			detail = "Google key saved"
			if _, err := c.Run(`INSERT INTO pricedesk_secrets (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`, "google_places_key", key); err != nil {
				return err
			}
		} else if _, err := c.Run(`DELETE FROM pricedesk_secrets WHERE name = 'google_places_key'`); err != nil {
			return err
		}
		if err := c.Audit("reviews.key", detail); err != nil {
			return err
		}
		c.Notify("reviews")
		return c.JSON(M{"ok": true, "keySet": key != ""})
	})
	rt.staff("GET /reviews-desk", "manager", func(c *C) error {
		placeID := c.S()["google_place_id"]
		key, err := c.pricedeskSecret("google_places_key")
		if err != nil {
			return err
		}
		if placeID == "" || key == "" {
			return c.JSON(M{"configured": false, "placeIdSet": placeID != "", "keySet": key != ""})
		}
		ck := c.Slug() + "|" + placeID + "|" + pricedeskSHA(key)
		pricedeskCacheMu.Lock()
		hit, ok := pricedeskCache[ck]
		pricedeskCacheMu.Unlock()
		age := time.Since(hit.at)
		if !ok || age > pricedeskCacheFor || (c.Q("refresh") == "1" && age > time.Minute) {
			data, err := pricedeskPlacesFetch(c.Ctx, placeID, key)
			if err != nil {
				msg := "Could not reach Google right now. Try again in a few minutes."
				if he, ok := err.(*pricedeskHTTPErr); ok && (he.status == 400 || he.status == 401 || he.status == 403 || he.status == 404) {
					msg = "Google turned down the place ID or key. Check both in Settings."
				}
				return c.JSON(M{"configured": true, "error": msg})
			}
			hit = pricedeskHit{at: time.Now(), data: data}
			pricedeskCacheMu.Lock()
			pricedeskCache[ck] = hit
			pricedeskCacheMu.Unlock()
			if err := c.pricedeskSaveRatingDay(data); err != nil {
				return err
			}
			if err := c.pricedeskSaveSeenReviews(data); err != nil {
				return err
			}
		}
		reps, err := c.All(`SELECT * FROM google_review_replies`)
		if err != nil {
			return err
		}
		replies := map[string]store.Row{}
		for _, r := range reps {
			replies[str(r["review_key"])] = r
		}
		reviews := []M{}
		list, _ := hit.data["reviews"].([]any)
		for _, x := range list {
			rv := pricedeskObj(x)
			k := pricedeskReviewKey(rv)
			who := pricedeskObj(rv["authorAttribution"])
			author := str(who["displayName"])
			if author == "" {
				author = "A Google user"
			}
			text := str(pricedeskObj(rv["text"])["text"])
			if text == "" {
				text = str(pricedeskObj(rv["originalText"])["text"])
			}
			link := orNil(rv["googleMapsUri"])
			if link == nil {
				link = orNil(who["uri"])
			}
			it := M{"key": k, "author": author, "rating": roundJS(f64(rv["rating"])), "text": text, "time": orNil(rv["publishTime"]), "ago": str(rv["relativePublishTimeDescription"]),
				"link": link, "replied": false, "reply": "", "repliedAt": nil, "repliedBy": nil}
			if rp, ok := replies[k]; ok {
				name, err := c.crewpathName(rp["user_id"])
				if err != nil {
					return err
				}
				it["replied"], it["reply"], it["repliedAt"], it["repliedBy"] = true, str(rp["reply"]), rp["at"], name
			}
			reviews = append(reviews, it)
		}
		count := hit.data["userRatingCount"]
		if count == nil {
			count = 0
		}
		return c.JSON(M{"configured": true, "rating": hit.data["rating"], "count": count, "reviews": reviews, "fetchedAt": hit.at.UTC().Format("2006-01-02T15:04:05.000Z")})
	})
	rt.staff("POST /reviews-desk/draft", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("author", valid.String().Trim().Max(80).Default(""), "rating", valid.Int().MinMsg(1, "Pick 1 to 5 stars").MaxMsg(5, "Pick 1 to 5 stars"),
			"text", valid.String().Max(4000).Default("")))
		if err != nil {
			return err
		}
		return c.JSON(pricedeskDraft(c.S(), str(b["author"]), i64(b["rating"])))
	})
	rt.staff("POST /reviews-desk/replied", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("reviewKey", valid.String().Trim().MinMsg(1, "Missing review").Max(300), "reply", valid.String().Trim().Max(4000).Default(""),
			"replied", valid.Bool().Default(true)))
		if err != nil {
			return err
		}
		if b["replied"] == true {
			if _, err := c.Run(`INSERT INTO google_review_replies (review_key, reply, user_id, at) VALUES (?,?,?,?) ON CONFLICT(review_key) DO UPDATE SET reply = excluded.reply, user_id = excluded.user_id, at = excluded.at`,
				b["reviewKey"], b["reply"], c.U.ID, store.Now()); err != nil {
				return err
			}
		} else if _, err := c.Run(`DELETE FROM google_review_replies WHERE review_key = ?`, b["reviewKey"]); err != nil {
			return err
		}
		c.Notify("reviews")
		return c.JSON(M{"ok": true, "replied": b["replied"] == true})
	})
	rt.staff("GET /reviews-desk/replied", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM google_review_replies ORDER BY at DESC, review_key LIMIT 200`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			name, err := c.crewpathName(r["user_id"])
			if err != nil {
				return err
			}
			out = append(out, M{"reviewKey": r["review_key"], "reply": r["reply"], "at": r["at"], "by": name})
		}
		return c.JSON(out)
	})
}
