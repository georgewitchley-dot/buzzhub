package server

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of plus.js (round 8): happy hour pricing, combos, daily specials, customer display, recipe
// cards and training, supplier price watch, table timers, course firing, sales goals and contests.
// The small plus* helpers here are also used by more.go and extras.go.

func init() { modules = append(modules, (*App).registerPlus) }

/* ---------- shared helpers (plus/more/extras) ---------- */

// plusJSON is JSON.stringify (no HTML escaping).
func plusJSON(v any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimRight(b.String(), "\n")
}

// plusIDs reads a JSON list of numbers stored as text.
func plusIDs(v any) []int64 {
	out := []int64{}
	if l, ok := jparse(v, []any{}).([]any); ok {
		for _, x := range l {
			if f, ok := x.(float64); ok {
				out = append(out, int64(f))
			}
		}
	}
	return out
}
func plusStrs(v any) []string {
	out := []string{}
	if l, ok := jparse(v, []any{}).([]any); ok {
		for _, x := range l {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
	}
	return out
}
func plusHasID(l []int64, id int64) bool {
	for _, x := range l {
		if x == id {
			return true
		}
	}
	return false
}
func plusHasStr(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

// valid lists → Go lists
func plusVIDs(v any) []int64 {
	out := []int64{}
	if l, ok := v.([]any); ok {
		for _, x := range l {
			out = append(out, i64(x))
		}
	}
	return out
}
func plusVStrs(v any) []string {
	out := []string{}
	if l, ok := v.([]any); ok {
		for _, x := range l {
			out = append(out, str(x))
		}
	}
	return out
}

// plusNumber is JavaScript's Number() for a string ("" → 0, junk → NaN).
func plusNumber(s string) float64 {
	t := strings.TrimSpace(s)
	if t == "" {
		return 0
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil {
		return math.NaN()
	}
	return f
}

// plusNumOr is Number(s || def).
func plusNumOr(s string, def float64) float64 {
	if s == "" {
		return def
	}
	return plusNumber(s)
}

// plusNum gives a JSON-safe number (NaN → null, integers as int64).
func plusNum(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	if f == math.Trunc(f) && math.Abs(f) < 1<<53 {
		return int64(f)
	}
	return f
}

// plusOrNum is Number(s || def) || fallback.
func plusOrNum(s string, def, fallback float64) float64 {
	f := plusNumOr(s, def)
	if math.IsNaN(f) || f == 0 {
		return fallback
	}
	return f
}

func plusToday(c *C) string { return localNow(c.S()["timezone"]).Date }

type plusDH struct {
	dow int
	hm  string
}

func plusLocalDH(c *C) plusDH {
	t := time.Now().In(loadTZ(c.S()["timezone"]))
	return plusDH{int(t.Weekday()), t.Format("15:04")}
}

// plusDayBounds is ops.js dayBounds: the UTC start/end of a local business day.
func plusDayBounds(date, tz string) (string, string) {
	mid, _ := time.Parse("2006-01-02 15:04:05", date+" 12:00:00")
	_, off := mid.In(loadTZ(tz)).Zone()
	d0, _ := time.Parse("2006-01-02", date)
	start := d0.Add(-time.Duration(off) * time.Second)
	f := "2006-01-02 15:04:05"
	return start.Format(f), start.Add(24 * time.Hour).Format(f)
}

func plusNowSQL() string { return store.Now() }

func plusFirstWord(n string) string { return strings.Split(n, " ")[0] }

func plusRandInt(lo, hi int64) int64 {
	v, _ := rand.Int(rand.Reader, big.NewInt(hi-lo))
	return lo + v.Int64()
}

// plusOnce records a one-time alert key (true the first time).
func (c *C) plusOnce(key string) (bool, error) {
	r, err := c.Run(`INSERT OR IGNORE INTO plus_alerts (key) VALUES (?)`, key)
	return r.Changes > 0, err
}

func plusInWindow(r store.Row, now plusDH) bool {
	days := plusIDs(r["days"])
	st, en := str(r["start_time"]), str(r["end_time"])
	if en > st {
		return plusHasID(days, int64(now.dow)) && now.hm >= st && now.hm < en
	}
	return (plusHasID(days, int64(now.dow)) && now.hm >= st) || (plusHasID(days, int64((now.dow+6)%7)) && now.hm < en)
}

func plusActiveFlag(b valid.M) any {
	v, ok := b["active"]
	if !ok {
		return nil
	}
	if truthy(v) {
		return int64(1)
	}
	return int64(0)
}

func plusB01(v any) int64 {
	if truthy(v) {
		return 1
	}
	return 0
}

/* ---------- specials + happy hour ---------- */

func (c *C) plusTodaysSpecials() ([]store.Row, error) {
	today := plusToday(c)
	return c.All(`SELECT * FROM specials WHERE day = ? OR (day IS NULL AND dow = ?) ORDER BY id`, today, dow(today))
}

func (c *C) plusActiveRules() ([]store.Row, error) {
	now := plusLocalDH(c)
	rows, err := c.All(`SELECT * FROM price_rules WHERE active = 1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	out := []store.Row{}
	for _, r := range rows {
		if plusInWindow(r, now) {
			out = append(out, r)
		}
	}
	return out, nil
}

func plusAdjust(c *C, items []M) ([]M, error) {
	specials, err := c.plusTodaysSpecials()
	if err != nil {
		return nil, err
	}
	sp := map[int64]store.Row{}
	for _, s := range specials {
		sp[i64(s["item_id"])] = s
	}
	rules, err := c.plusActiveRules()
	if err != nil {
		return nil, err
	}
	out := make([]M, 0, len(items))
	for _, i := range items {
		id := i64(i["id"])
		if truthy(i["special_only"]) && sp[id] == nil {
			continue
		}
		n := M{}
		for k, v := range i {
			n[k] = v
		}
		regular := i64(i["price_cents"])
		price := regular
		deal := ""
		var special any
		if s := sp[id]; s != nil {
			special = M{"note": str(s["note"])}
			if s["price_cents"] != nil {
				price = i64(s["price_cents"])
			}
		}
		for _, r := range rules {
			if !plusHasID(plusIDs(r["item_ids"]), id) && !plusHasStr(plusStrs(r["categories"]), str(i["category"])) {
				continue
			}
			v := i64(r["value"])
			var p int64
			switch str(r["kind"]) {
			case "pct":
				p = roundJS(float64(price*(100-v)) / 100)
			case "amount":
				p = price - v
				if p < 0 {
					p = 0
				}
			default:
				p = price
				if v < p {
					p = v
				}
			}
			if p < price {
				price, deal = p, str(r["name"])
			}
		}
		n["price_cents"] = price
		delete(n, "regularCents")
		delete(n, "deal")
		delete(n, "special")
		if price != regular {
			n["regularCents"] = regular
		}
		if deal != "" {
			n["deal"] = deal
		}
		if special != nil {
			n["special"] = special
		}
		out = append(out, n)
	}
	return out, nil
}

/* ---------- combos ---------- */

func plusComboView(r store.Row) M {
	return M{"id": r["id"], "name": r["name"], "description": r["description"], "priceCents": r["price_cents"], "slots": jparse(r["slots"], []any{}), "active": truthy(r["active"]), "online": truthy(r["online"])}
}

func plusSlotHas(s map[string]any, m M) bool {
	return plusHasID(plusVIDsF(s["itemIds"]), i64(m["id"])) || plusHasStr(plusVStrs(s["categories"]), str(m["category"]))
}

// plusVIDsF reads ids from decoded JSON (float64) lists.
func plusVIDsF(v any) []int64 {
	out := []int64{}
	if l, ok := v.([]any); ok {
		for _, x := range l {
			if f, ok := x.(float64); ok {
				out = append(out, int64(f))
			} else if n, ok := x.(int64); ok {
				out = append(out, n)
			}
		}
	}
	return out
}

func (c *C) plusCombosFor(menu []M, online bool) ([]M, error) {
	q := `SELECT * FROM combos WHERE active = 1 ORDER BY sort, id`
	if online {
		q = `SELECT * FROM combos WHERE active = 1 AND online = 1 ORDER BY sort, id`
	}
	rows, err := c.All(q)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, r := range rows {
		v := plusComboView(r)
		slots, _ := v["slots"].([]any)
		ns := []any{}
		ok := len(slots) > 0
		for _, raw := range slots {
			s, _ := raw.(map[string]any)
			ids := []int64{}
			for _, m := range menu {
				if s != nil && plusSlotHas(s, m) && !truthy(m["soldOut"]) {
					ids = append(ids, i64(m["id"]))
				}
			}
			if len(ids) == 0 {
				ok = false
			}
			slot := M{"itemIds": ids}
			if s != nil {
				if l, has := s["label"]; has {
					slot["label"] = l
				}
			}
			ns = append(ns, slot)
		}
		if !ok {
			continue
		}
		v["slots"] = ns
		out = append(out, v)
	}
	return out, nil
}

func plusCombo(c *C, l valid.M, menu map[int64]M, pick func(m M, ids []any) ([]modOpt, error)) ([]M, error) {
	co, err := c.One(`SELECT * FROM combos WHERE id = ? AND active = 1`, l["comboId"])
	if err != nil {
		return nil, err
	}
	if co == nil {
		return nil, bad("That combo is no longer available")
	}
	slots, _ := jparse(co["slots"], []any{}).([]any)
	picks, _ := l["picks"].([]any)
	name := str(co["name"])
	if len(picks) != len(slots) {
		return nil, bad("Choose one item for each part of the " + name)
	}
	type part struct {
		m    M
		mods []modOpt
		base int64
	}
	parts := []part{}
	for i, raw := range picks {
		p := raw.(valid.M)
		m := menu[i64(p["itemId"])]
		s, _ := slots[i].(map[string]any)
		if m == nil || s == nil || !plusSlotHas(s, m) {
			return nil, bad("That choice isn't part of the " + name)
		}
		ids, _ := p["mods"].([]any)
		mods, err := pick(m, ids)
		if err != nil {
			return nil, err
		}
		base := i64(m["price_cents"])
		if rc, ok := m["regularCents"]; ok && rc != nil {
			base = i64(rc)
		}
		parts = append(parts, part{m, mods, base})
	}
	var sumBase int64
	for _, p := range parts {
		sumBase += p.base
	}
	if sumBase == 0 {
		sumBase = 1
	}
	price := i64(co["price_cents"])
	left := price
	out := []M{}
	for i, p := range parts {
		share := left
		if i != len(parts)-1 {
			share = roundJS(float64(price) * float64(p.base) / float64(sumBase))
		}
		left -= share
		for _, o := range p.mods {
			share += o.PriceCents
		}
		var note any
		if i == 0 {
			note = orNil(l["note"])
		}
		out = append(out, M{"item_id": p.m["id"], "name": str(p.m["name"]) + " (" + name + ")", "qty": i64(l["qty"]), "price_cents": share, "note": note, "mods": p.mods})
	}
	return out, nil
}

/* ---------- customer display (long-poll, in memory like Node) ---------- */

type plusDisp struct {
	v     int64
	state M
}

var plusDisplays = struct {
	sync.Mutex
	m    map[string]plusDisp
	subs map[string][]chan plusDisp
}{m: map[string]plusDisp{}, subs: map[string][]chan plusDisp{}}

func plusDispGet(key string) (plusDisp, bool) {
	plusDisplays.Lock()
	defer plusDisplays.Unlock()
	d, ok := plusDisplays.m[key]
	return d, ok
}

// plusDispUpdate changes a display's state and wakes its waiting long-polls.
func plusDispUpdate(key string, fn func(cur plusDisp, ok bool) (plusDisp, bool)) {
	plusDisplays.Lock()
	defer plusDisplays.Unlock()
	cur, ok := plusDisplays.m[key]
	next, set := fn(cur, ok)
	if !set {
		return
	}
	plusDisplays.m[key] = next
	for _, ch := range plusDisplays.subs[key] {
		select {
		case ch <- next:
		default:
		}
	}
	delete(plusDisplays.subs, key)
}

func plusDispWatch(key string) chan plusDisp {
	ch := make(chan plusDisp, 1)
	plusDisplays.Lock()
	plusDisplays.subs[key] = append(plusDisplays.subs[key], ch)
	plusDisplays.Unlock()
	return ch
}
func plusDispUnwatch(key string, ch chan plusDisp) {
	plusDisplays.Lock()
	defer plusDisplays.Unlock()
	l := plusDisplays.subs[key]
	for i, x := range l {
		if x == ch {
			plusDisplays.subs[key] = append(l[:i], l[i+1:]...)
			break
		}
	}
}

func plusVer(s map[string]string, k string) string {
	if s[k] == "" {
		return "1"
	}
	return s[k]
}

func (c *C) plusDispAuth() (jwt.MapClaims, error) {
	cl, ok := c.a.sess.VerifyDevice("display", c.R.Header.Get("X-Display"))
	if ok && str(cl["loc"]) == c.Slug() && fmt.Sprint(cl["v"]) == plusVer(c.S(), "display_version") {
		return cl, nil
	}
	return nil, fail(401, "This display is signed out. A manager needs to start it again.")
}

/* ---------- sales goals + contests ---------- */

func (c *C) plusGoalToday() (any, error) {
	s := c.S()
	goals, _ := jparse(s["sales_goals"], []any{}).([]any)
	today := plusToday(c)
	d := dow(today)
	var g float64
	if d < len(goals) && truthy(goals[d]) {
		switch x := goals[d].(type) {
		case string:
			g = plusNumber(x)
		default:
			g = f64(x)
		}
	}
	if g == 0 || math.IsNaN(g) {
		return nil, nil
	}
	start, end := plusDayBounds(today, s["timezone"])
	sold, err := c.N(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
	if err != nil {
		return nil, err
	}
	return M{"goalCents": plusNum(g), "soldCents": sold, "pct": int64(math.Min(100, float64(roundJS(float64(sold)*100/g))))}, nil
}

func (c *C) plusLeaderboard(ct store.Row) ([]M, error) {
	tz := c.S()["timezone"]
	a, _ := plusDayBounds(str(ct["starts"]), tz)
	_, z2 := plusDayBounds(str(ct["ends"]), tz)
	base := "FROM orders o JOIN users u ON u.id = o.created_by WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void'"
	var rows []store.Row
	var err error
	switch str(ct["metric"]) {
	case "items":
		ids := plusIDs(ct["item_ids"])
		cats := plusStrs(ct["categories"])
		seen := map[int64]bool{}
		all := []string{}
		add := func(id int64) {
			if !seen[id] {
				seen[id] = true
				all = append(all, itoa(id))
			}
		}
		for _, id := range ids {
			add(id)
		}
		if len(cats) > 0 {
			args := []any{}
			for _, x := range cats {
				args = append(args, x)
			}
			rs, err := c.All(`SELECT id FROM menu_items WHERE category IN (`+strings.TrimSuffix(strings.Repeat("?,", len(cats)), ",")+`) ORDER BY id`, args...)
			if err != nil {
				return nil, err
			}
			for _, r := range rs {
				add(i64(r["id"]))
			}
		}
		if len(all) == 0 {
			return []M{}, nil
		}
		rows, err = c.All(`SELECT u.id, u.name, SUM(oi.qty) score FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN users u ON u.id = o.created_by WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND oi.item_id IN (`+strings.Join(all, ",")+`) GROUP BY u.id ORDER BY score DESC`, a, z2)
	case "sales":
		rows, err = c.All(`SELECT u.id, u.name, SUM(o.subtotal_cents - o.discount_cents) score `+base+` GROUP BY u.id ORDER BY score DESC`, a, z2)
	case "orders":
		rows, err = c.All(`SELECT u.id, u.name, COUNT(*) score `+base+` GROUP BY u.id ORDER BY score DESC`, a, z2)
	default:
		rows, err = c.All(`SELECT u.id, u.name, CAST(TRUNC(AVG(o.subtotal_cents - o.discount_cents)) AS BIGINT) score, COUNT(*) n `+base+` GROUP BY u.id HAVING COUNT(*) >= 3 ORDER BY score DESC`, a, z2)
	}
	if err != nil {
		return nil, err
	}
	out := []M{}
	for i, r := range rows {
		out = append(out, M{"rank": i + 1, "userId": r["id"], "name": plusFirstWord(str(r["name"])), "score": r["score"]})
	}
	return out, nil
}

/* ---------- price watch ---------- */

// plusKeepMarginPrice: the menu price that brings a dish's margin back to what it was before the cost went up
// (price x cost now / cost before, the same as cost now / (1 - margin before)), rounded UP to the next 25 cents so the
// margin is never less than it was. ok is false when the cost did not go up, the dish had no margin to keep, or today's
// price already covers it.
func plusKeepMarginPrice(price, before, now int64) (int64, bool) {
	if price <= 0 || before <= 0 || now <= before || before >= price {
		return 0, false
	}
	d := before * 25
	k := (now*price + d - 1) / d * 25
	return k, k > price
}

func (c *C) plusDishesFor(ingID any, oldC, newC float64) ([]M, error) {
	rows, err := c.All(`SELECT m.id, m.name, m.price_cents, r.qty FROM item_recipes r JOIN menu_items m ON m.id = r.item_id WHERE r.ingredient_id = ? AND m.active = 1 ORDER BY m.id`, ingID)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, d := range rows {
		cv, err := c.Val(`SELECT SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?`, d["id"])
		if err != nil {
			return nil, err
		}
		cost := f64(cv)
		before := cost - f64(d["qty"])*(newC-oldC)
		price := f64(d["price_cents"])
		var mb, mn int64
		if price != 0 {
			mb, mn = roundJS((1-before/price)*100), roundJS((1-cost/price)*100)
		}
		var keep, up any
		if k, ok := plusKeepMarginPrice(i64(d["price_cents"]), roundJS(before), roundJS(cost)); ok {
			keep, up = k, k-i64(d["price_cents"])
		}
		out = append(out, M{"id": d["id"], "name": d["name"], "priceCents": d["price_cents"], "costBefore": roundJS(before), "costNow": roundJS(cost), "lostCents": roundJS(cost - before), "marginPctBefore": mb, "marginPctNow": mn,
			"suggestCents": keep, "suggestUpCents": up})
	}
	return out, nil
}

func (c *C) plusTellManagers(title, body, url, tag string) {
	if tag == "" {
		tag = "plus"
	}
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": title, "body": body, "tag": tag, "url": url}, 0)
}

// plusFixed2 is JavaScript's x.toFixed(2): the exact value of x rounded to 2 decimals, ties away from zero.
func plusFixed2(x float64) string {
	neg := x < 0
	if neg {
		x = -x
	}
	e := strconv.FormatFloat(x, 'f', 1100, 64) // exact decimal expansion of the double
	dot := strings.IndexByte(e, '.')
	whole, frac := e[:dot], e[dot+1:]
	keep := whole + frac[:2]
	if frac[2] >= '5' {
		b := []byte(keep)
		i := len(b) - 1
		for ; i >= 0; i-- {
			if b[i] == '9' {
				b[i] = '0'
				continue
			}
			b[i]++
			break
		}
		keep = string(b)
		if i < 0 {
			keep = "1" + keep
		}
	}
	out := keep[:len(keep)-2] + "." + keep[len(keep)-2:]
	if neg && strings.Trim(out, "0.") != "" {
		out = "-" + out
	}
	return out
}

// plusUSD: "$" + (cents / 100).toFixed(2).
func plusUSD(cents float64) string { return "$" + plusFixed2(cents/100) }

func (c *C) plusScanCosts() error {
	s := c.S()
	pct := plusNumOr(s["price_watch_pct"], 5)
	ings, err := c.All(`SELECT id, name, unit, cost_cents FROM ingredients ORDER BY id`)
	if err != nil {
		return err
	}
	for _, g := range ings {
		last, err := c.One(`SELECT new_cents FROM ingredient_costs WHERE ingredient_id = ? ORDER BY id DESC LIMIT 1`, g["id"])
		if err != nil {
			return err
		}
		cost := f64(g["cost_cents"])
		if last == nil {
			if _, err := c.Run(`INSERT INTO ingredient_costs (ingredient_id, old_cents, new_cents, alerted) VALUES (?, NULL, ?, 1)`, g["id"], cost); err != nil {
				return err
			}
			continue
		}
		lc := f64(last["new_cents"])
		if math.Abs(lc-cost) < 0.005 {
			continue
		}
		up := 0.0
		if lc > 0 {
			up = (cost - lc) / lc * 100
		}
		hit := up >= pct
		if _, err := c.Run(`INSERT INTO ingredient_costs (ingredient_id, old_cents, new_cents, alerted) VALUES (?, ?, ?, ?)`, g["id"], lc, cost, plusB01(hit)); err != nil {
			return err
		}
		if hit {
			// "Chicken thighs went up 12%: $3.10 → $3.47 per lb. Affects: Wings (now $2.15 a plate), Chicken sandwich (now $3.40 a plate)."
			dishes, err := c.plusDishesFor(g["id"], lc, cost)
			if err != nil {
				return err
			}
			affects := "No dishes use it yet."
			if len(dishes) > 0 {
				names := []string{}
				for i, d := range dishes {
					if i < 3 {
						names = append(names, fmt.Sprintf("%s (now %s a plate)", str(d["name"]), plusUSD(float64(i64(d["costNow"])))))
					}
				}
				more := ""
				if len(dishes) > 3 {
					more = fmt.Sprintf(" and %d more", len(dishes)-3)
				}
				affects = "Affects: " + strings.Join(names, ", ") + more + "."
			}
			// "To keep Wings at a 68% margin: $14.25, up $0.50."
			for _, d := range dishes {
				if d["suggestCents"] != nil {
					affects += fmt.Sprintf(" To keep %s at a %d%% margin: %s, up %s.", str(d["name"]), i64(d["marginPctBefore"]), plusUSD(float64(i64(d["suggestCents"]))), plusUSD(float64(i64(d["suggestUpCents"]))))
					break
				}
			}
			c.plusTellManagers(fmt.Sprintf("%s: %s went up %d%%", s["business_name"], str(g["name"]), roundJS(up)),
				fmt.Sprintf("%s → %s per %s. %s See Price watch in Purchasing.", plusUSD(lc), plusUSD(cost), str(g["unit"]), affects), "/purchasing", "cost-"+str(g["id"]))
		}
	}
	return nil
}

/* ---------- routes ---------- */

var plusDateRE = `^\d{4}-\d{2}-\d{2}$`

func (a *App) registerPlus(rt *router) {
	a.menu.adjust = append(a.menu.adjust, plusAdjust)
	a.menu.combo = plusCombo

	a.G["specialsLine"] = func(c *C, args ...any) (any, error) {
		sp, err := c.plusTodaysSpecials()
		if err != nil {
			return nil, err
		}
		out := []string{}
		for _, s := range sp {
			n, err := c.Val(`SELECT name FROM menu_items WHERE id = ? AND active = 1`, s["item_id"])
			if err != nil {
				return nil, err
			}
			if truthy(n) {
				out = append(out, str(n))
			}
		}
		return out, nil
	}
	a.G["scanCosts"] = func(c *C, args ...any) (any, error) { return nil, c.plusScanCosts() }

	/* ===== happy hour rules ===== */
	ruleSchema := valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(40),
		"days", valid.Array(valid.Int().Min(0).Max(6)).Min(1),
		"start", valid.String().Regex(`^\d{2}:\d{2}$`),
		"end", valid.String().Regex(`^\d{2}:\d{2}$`),
		"kind", valid.Enum("pct", "amount", "price"),
		"value", valid.Int().Min(1).Max(1_000_000),
		"itemIds", valid.Array(valid.Int()).Max(200).Default([]any{}),
		"categories", valid.Array(valid.String().Max(24)).Max(30).Default([]any{}),
		"active", valid.Bool().Optional(),
	)
	rt.staff("GET /price-rules", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM price_rules ORDER BY active DESC, start_time, id`)
		if err != nil {
			return err
		}
		for _, r := range rows {
			r["days"], r["item_ids"], r["categories"] = jparse(r["days"], []any{}), jparse(r["item_ids"], []any{}), jparse(r["categories"], []any{})
		}
		live, err := c.plusActiveRules()
		if err != nil {
			return err
		}
		ids := []any{}
		for _, r := range live {
			ids = append(ids, r["id"])
		}
		return c.JSON(M{"rules": rows, "live": ids})
	})
	saveRule := func(c *C, b valid.M, id int64) error {
		if str(b["kind"]) == "pct" && i64(b["value"]) > 100 {
			return bad("A percent off must be 100 or less")
		}
		if len(plusVIDs(b["itemIds"])) == 0 && len(plusVStrs(b["categories"])) == 0 {
			return bad("Pick the items or categories this applies to")
		}
		if str(b["start"]) == str(b["end"]) {
			return bad("Start and end times must be different")
		}
		args := []any{b["name"], plusJSON(b["days"]), b["start"], b["end"], b["kind"], b["value"], plusJSON(b["itemIds"]), plusJSON(b["categories"])}
		var err error
		if id > 0 {
			_, err = c.Run(`UPDATE price_rules SET name=?, days=?, start_time=?, end_time=?, kind=?, value=?, item_ids=?, categories=?, active=COALESCE(?, active) WHERE id=?`, append(args, plusActiveFlag(b), id)...)
		} else {
			_, err = c.Run(`INSERT INTO price_rules (name, days, start_time, end_time, kind, value, item_ids, categories) VALUES (?,?,?,?,?,?,?,?)`, args...)
		}
		return err
	}
	rt.staff("POST /price-rules", "manager", func(c *C) error {
		b, err := c.Body(ruleSchema)
		if err != nil {
			return err
		}
		if err := saveRule(c, b, 0); err != nil {
			return err
		}
		if err := c.Audit("pricing.rule", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("PUT /price-rules/{id}", "manager", func(c *C) error {
		b, err := c.Body(ruleSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if err := saveRule(c, b, id); err != nil {
			return err
		}
		if err := c.Audit("pricing.rule", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /price-rules/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM price_rules WHERE id = ?`, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== daily specials ===== */
	specialView := func(c *C, s store.Row) (M, error) {
		m, err := c.One(`SELECT name, price_cents, special_only FROM menu_items WHERE id = ?`, s["item_id"])
		if err != nil || m == nil {
			return nil, err
		}
		out := M{}
		for k, v := range s {
			out[k] = v
		}
		out["name"], out["regularCents"], out["specialOnly"] = m["name"], m["price_cents"], truthy(m["special_only"])
		return out, nil
	}
	views := func(c *C, rows []store.Row) ([]M, error) {
		out := []M{}
		for _, r := range rows {
			v, err := specialView(c, r)
			if err != nil {
				return nil, err
			}
			if v != nil {
				out = append(out, v)
			}
		}
		return out, nil
	}
	rt.staff("GET /specials", "manager", func(c *C) error {
		today, err := c.plusTodaysSpecials()
		if err != nil {
			return err
		}
		up, err := c.All(`SELECT * FROM specials WHERE day >= ? OR dow IS NOT NULL ORDER BY day NULLS FIRST, dow NULLS FIRST, id`, plusToday(c))
		if err != nil {
			return err
		}
		t, err := views(c, today)
		if err != nil {
			return err
		}
		u, err := views(c, up)
		if err != nil {
			return err
		}
		return c.JSON(M{"today": t, "upcoming": u})
	})
	specialSchema := valid.Ordered(
		"itemId", valid.Int(),
		"day", valid.String().Regex(plusDateRE).Optional(),
		"dow", valid.Int().Min(0).Max(6).Optional(),
		"priceCents", valid.Int().Min(0).Max(1_000_000).Nullable().Optional(),
		"note", valid.String().Trim().Max(120).Optional(),
		"specialOnly", valid.Bool().Optional(),
	)
	rt.staff("POST /specials", "manager", func(c *C) error {
		b, err := c.Body(specialSchema)
		if err != nil {
			return err
		}
		_, hasDow := b["dow"]
		if !truthy(b["day"]) && !hasDow {
			return bad("Pick a date, or a day of the week")
		}
		if m, err := c.One(`SELECT 1 FROM menu_items WHERE id = ?`, b["itemId"]); err != nil {
			return err
		} else if m == nil {
			return notFound("Item not found")
		}
		var dw any
		if !truthy(b["day"]) {
			dw = b["dow"]
		}
		if _, err := c.Run(`INSERT INTO specials (item_id, day, dow, price_cents, note) VALUES (?,?,?,?,?)`, b["itemId"], orNil(b["day"]), dw, b["priceCents"], orNil(b["note"])); err != nil {
			return err
		}
		if v, ok := b["specialOnly"]; ok {
			if _, err := c.Run(`UPDATE menu_items SET special_only = ? WHERE id = ?`, plusB01(v), b["itemId"]); err != nil {
				return err
			}
		}
		when := str(b["day"])
		if when == "" {
			when = fmt.Sprintf("dow %v", b["dow"])
		}
		if err := c.Audit("special.add", fmt.Sprintf("item %v %s", b["itemId"], when)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /specials/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM specials WHERE id = ?`, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.pub("GET /api/public/specials", func(c *C) error {
		sp, err := c.plusTodaysSpecials()
		if err != nil {
			return err
		}
		out := []M{}
		for _, s := range sp {
			m, err := c.One(`SELECT id, name, price_cents, description FROM menu_items WHERE id = ? AND active = 1`, s["item_id"])
			if err != nil {
				return err
			}
			if m == nil {
				continue
			}
			price := s["price_cents"]
			if price == nil {
				price = m["price_cents"]
			}
			out = append(out, M{"id": m["id"], "name": m["name"], "description": m["description"], "note": s["note"], "priceCents": price})
		}
		return c.JSON(out)
	}, a.publicLim())

	/* ===== combos ===== */
	comboSchema := valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(40),
		"description", valid.String().Trim().Max(200).Optional(),
		"priceCents", valid.Int().Min(0).Max(1_000_000),
		"slots", valid.Array(valid.Ordered(
			"label", valid.String().Trim().Min(1).Max(30),
			"itemIds", valid.Array(valid.Int()).Max(100).Default([]any{}),
			"categories", valid.Array(valid.String().Max(24)).Max(20).Default([]any{}),
		)).Min(2).Max(6),
		"online", valid.Bool().Default(true),
		"active", valid.Bool().Optional(),
	)
	checkSlots := func(b valid.M) error {
		for _, raw := range b["slots"].([]any) {
			s := raw.(valid.M)
			if len(plusVIDs(s["itemIds"])) == 0 && len(plusVStrs(s["categories"])) == 0 {
				return bad(`Pick items or a category for "` + str(s["label"]) + `"`)
			}
		}
		return nil
	}
	rt.staff("GET /combos", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM combos ORDER BY active DESC, sort, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			out = append(out, plusComboView(r))
		}
		return c.JSON(out)
	})
	rt.staff("POST /combos", "manager", func(c *C) error {
		b, err := c.Body(comboSchema)
		if err != nil {
			return err
		}
		if err := checkSlots(b); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO combos (name, description, price_cents, slots, online) VALUES (?,?,?,?,?)`, b["name"], orNil(b["description"]), b["priceCents"], plusJSON(b["slots"]), plusB01(b["online"])); err != nil {
			return err
		}
		if err := c.Audit("combo.create", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("PUT /combos/{id}", "manager", func(c *C) error {
		b, err := c.Body(comboSchema)
		if err != nil {
			return err
		}
		if err := checkSlots(b); err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE combos SET name=?, description=?, price_cents=?, slots=?, online=?, active=COALESCE(?, active) WHERE id=?`, b["name"], orNil(b["description"]), b["priceCents"], plusJSON(b["slots"]), plusB01(b["online"]), plusActiveFlag(b), id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	combosRoute := func(where string, online bool) Fn {
		return func(c *C) error {
			menu, err := c.menuWithMods(where)
			if err != nil {
				return err
			}
			out, err := c.plusCombosFor(menu, online)
			if err != nil {
				return err
			}
			return c.JSON(out)
		}
	}
	rt.staff("GET /combos/live", "staff", combosRoute("", false))
	rt.pub("GET /api/public/combos", combosRoute("active = 1 AND guest_orderable = 1", true), a.publicLim())
	rt.pub("GET /api/public/combos/all", combosRoute("", true), a.publicLim())

	/* ===== customer display ===== */
	rt.staff("POST /display/start", "manager", func(c *C) error {
		code := strconv.FormatInt(plusRandInt(1000, 10000), 10)
		now := time.Now()
		tok, err := c.a.sess.SignDevice("display", jwt.MapClaims{"kind": "display", "code": code, "loc": c.Slug(), "v": plusVer(c.S(), "display_version"), "iat": now.Unix(), "exp": now.Add(365 * 24 * time.Hour).Unix()})
		if err != nil {
			return err
		}
		if err := c.Audit("display.start", code); err != nil {
			return err
		}
		return c.JSON(M{"token": tok, "code": code, "loc": c.Slug()})
	})
	rt.staff("POST /display/signout-all", "manager", func(c *C) error {
		v := fmtJSNum(plusNumber(plusVer(c.S(), "display_version")) + 1)
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"display_version": v}); err != nil {
			return err
		}
		c.Refresh()
		return c.OK()
	})
	pushSchema := valid.Ordered(
		"code", valid.String().Regex(`^\d{4}$`),
		"stage", valid.Enum("idle", "cart", "tip", "paid"),
		"lines", valid.Array(valid.Ordered("name", valid.String().Max(80), "qty", valid.Int(), "cents", valid.Int())).Max(60).Default([]any{}),
		"subtotalCents", valid.Int().Default(0),
		"discountCents", valid.Int().Default(0),
		"taxCents", valid.Int().Default(0),
		"totalCents", valid.Int().Default(0),
		"tipBaseCents", valid.Int().Optional(),
		"message", valid.String().Max(80).Optional(),
	)
	rt.staff("POST /display/push", "staff", func(c *C) error {
		b, err := c.Body(pushSchema)
		if err != nil {
			return err
		}
		key := c.Slug() + ":" + str(b["code"])
		state := M{}
		for k, v := range b {
			state[k] = v
		}
		state["cashier"], state["at"] = plusFirstWord(c.U.Name), nowMs()
		c.Tx.AfterCommit(func() {
			plusDispUpdate(key, func(cur plusDisp, _ bool) (plusDisp, bool) { return plusDisp{cur.v + 1, state}, true })
		})
		return c.OK()
	})
	// GET /api/display long-polls outside the database transaction.
	rt.mux.Handle("GET /api/display", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var code, key string
		var info M
		err := a.db.In(r.Context(), slugOf(r), func(tx *store.Tx) error {
			c := &C{a: a, W: newBuf(), R: r, Tx: tx, Ctx: r.Context()}
			cl, err := c.plusDispAuth()
			if err != nil {
				return err
			}
			code = str(cl["code"])
			key = c.Slug() + ":" + code
			s := c.S()
			info = M{"business": M{"name": s["business_name"], "accent": s["accent"], "logo": c.logoURL()}, "currency": s["currency"], "tips": []int{15, 18, 20, 25}}
			return nil
		})
		if err != nil {
			if he, ok := err.(*HTTPError); ok {
				writeJSON(w, he.Status, M{"error": he.Msg})
			} else {
				writeJSON(w, 500, M{"error": "Server error"})
			}
			return
		}
		since := -1.0
		if q := r.URL.Query().Get("v"); q != "" {
			since = plusNumber(q)
		}
		send := func(d plusDisp, ok bool) {
			out := M{"v": int64(0), "code": code, "state": M{"stage": "idle"}}
			for k, v := range info {
				out[k] = v
			}
			if ok {
				out["v"] = d.v
				if d.state != nil {
					out["state"] = d.state
				}
			}
			writeJSON(w, 200, out)
		}
		ch := plusDispWatch(key)
		defer plusDispUnwatch(key, ch)
		cur, ok := plusDispGet(key)
		if float64(cur.v) != since {
			send(cur, ok)
			return
		}
		t := time.NewTimer(25 * time.Second)
		defer t.Stop()
		select {
		case d := <-ch:
			send(d, true)
		case <-t.C:
			d, ok := plusDispGet(key)
			send(d, ok)
		case <-r.Context().Done():
		}
	}))
	rt.pub("GET /api/display/idle", func(c *C) error {
		if _, err := c.plusDispAuth(); err != nil {
			return err
		}
		if c.S()["display_idle"] == "0" {
			return c.JSON(M{"slides": []any{}})
		}
		all, err := c.menuWithMods("")
		if err != nil {
			return err
		}
		items := []M{}
		for _, i := range all {
			if !truthy(i["soldOut"]) && !(i["active"] != nil && i64(i["active"]) == 0) {
				items = append(items, i)
			}
		}
		hot := func(i M) bool { return truthy(i["special"]) || truthy(i["deal"]) }
		pick := []M{}
		for _, i := range items {
			if hot(i) {
				pick = append(pick, i)
			}
		}
		for _, i := range items {
			if truthy(i["photo"]) && !hot(i) {
				pick = append(pick, i)
			}
		}
		if len(pick) > 10 {
			pick = pick[:10]
		}
		if len(pick) < 3 {
			rows, err := c.All(`SELECT oi.item_id id, SUM(oi.qty) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at > datetime('now','-30 days') AND o.status <> 'void' GROUP BY oi.item_id`)
			if err != nil {
				return err
			}
			pop := map[int64]int64{}
			for _, r := range rows {
				if r["id"] != nil {
					pop[i64(r["id"])] = i64(r["n"])
				}
			}
			in := map[int64]bool{}
			for _, p := range pick {
				in[i64(p["id"])] = true
			}
			rest := []M{}
			for _, i := range items {
				if !in[i64(i["id"])] {
					rest = append(rest, i)
				}
			}
			sort.SliceStable(rest, func(x, y int) bool { return pop[i64(rest[x]["id"])] > pop[i64(rest[y]["id"])] })
			n := 6 - len(pick)
			if n > len(rest) {
				n = len(rest)
			}
			for _, i := range rest[:n] {
				j := M{}
				for k, v := range i {
					j[k] = v
				}
				if !truthy(j["deal"]) {
					j["deal"] = "Guest favourite"
				}
				pick = append(pick, j)
			}
		}
		slides := []M{}
		for _, i := range pick {
			var tag any
			if truthy(i["special"]) {
				tag = "Today"
			} else if truthy(i["deal"]) {
				tag = i["deal"]
			}
			slides = append(slides, M{"name": i["name"], "description": orNil(i["description"]), "priceCents": i["price_cents"], "regularCents": orNil(i["regularCents"]), "photo": orNil(i["photo"]), "tag": tag})
		}
		return c.JSON(M{"seconds": 8, "slides": slides})
	})
	tipSchema := valid.Ordered("pct", valid.Int().Min(0).Max(50).Optional(), "cents", valid.Int().Min(0).Max(100000).Optional())
	rt.pub("POST /api/display/tip", func(c *C) error {
		cl, err := c.plusDispAuth()
		if err != nil {
			return err
		}
		b, err := c.Body(tipSchema)
		if err != nil {
			return err
		}
		code := str(cl["code"])
		c.Emit("staff", "display:tip", M{"code": code, "pct": b["pct"], "cents": b["cents"]})
		key := c.Slug() + ":" + code
		chosen := M{}
		for k, v := range b {
			chosen[k] = v
		}
		c.Tx.AfterCommit(func() {
			plusDispUpdate(key, func(cur plusDisp, ok bool) (plusDisp, bool) {
				if !ok {
					return cur, false
				}
				st := M{}
				for k, v := range cur.state {
					st[k] = v
				}
				st["tipChosen"] = chosen
				return plusDisp{cur.v + 1, st}, true
			})
		})
		return c.OK()
	}, a.publicLim())

	/* ===== recipe cards ===== */
	rt.staff("GET /menu/{id}/card", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		m, err := c.One(`SELECT * FROM menu_items WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if m == nil {
			return notFound("Not found")
		}
		recipe, err := c.All(`SELECT g.name, r.qty, g.unit FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ? ORDER BY g.name`, id)
		if err != nil {
			return err
		}
		show := true
		if v, ok := m["show_photo"]; ok {
			show = truthy(v)
		}
		var photo any
		if str(m["photo_version"]) != "0" {
			photo = fmt.Sprintf("/api/staff/menu/%d/photo?v=%s", id, str(m["photo_version"]))
		}
		return c.JSON(M{"cookMinutes": m["cook_minutes"], "showPhoto": show, "id": m["id"], "name": m["name"], "category": m["category"], "description": m["description"],
			"allergens": jparse(m["allergens"], []any{}), "steps": jparse(m["build_steps"], []any{}), "photo": photo, "recipe": recipe})
	})
	cardSchema := valid.Ordered("steps", valid.Array(valid.String().Trim().Min(1).Max(240)).Max(30), "photo", valid.String().Max(900_000).Nullable().Optional())
	rt.staff("PUT /menu/{id}/card", "manager", func(c *C) error {
		b, err := c.Body(cardSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if m, err := c.One(`SELECT 1 FROM menu_items WHERE id = ?`, id); err != nil {
			return err
		} else if m == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE menu_items SET build_steps = ? WHERE id = ?`, plusJSON(b["steps"]), id); err != nil {
			return err
		}
		key := fmt.Sprintf("item:%d", id)
		if v, ok := b["photo"]; ok && v == nil {
			if _, err := c.Run(`DELETE FROM assets WHERE key = ?`, key); err != nil {
				return err
			}
			if _, err := c.Run(`UPDATE menu_items SET photo_version = '0' WHERE id = ?`, id); err != nil {
				return err
			}
		} else if truthy(v) {
			m := dataURLRE.FindStringSubmatch(str(v))
			if m == nil {
				return bad("Upload a PNG, JPG or WebP image")
			}
			buf, derr := base64.StdEncoding.DecodeString(m[3])
			if derr != nil {
				buf, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(m[3], "="))
			}
			sig := map[string][]byte{"png": {0x89, 0x50, 0x4e, 0x47}, "jpeg": {0xff, 0xd8, 0xff}, "webp": {0x52, 0x49, 0x46, 0x46}}[m[2]]
			if len(buf) > 600_000 || !bytes.HasPrefix(buf, sig) {
				return bad("That file is not a valid image (max 600 KB)")
			}
			if _, err := c.Run(`INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`, key, m[1], buf); err != nil {
				return err
			}
			if _, err := c.Run(`UPDATE menu_items SET photo_version = ? WHERE id = ?`, itoa(nowMs()), id); err != nil {
				return err
			}
		}
		if err := c.Audit("menu.card", fmt.Sprintf("item %d", id)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("GET /menu/{id}/photo", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		var mime string
		var data []byte
		if err := c.Tx.QueryRow(c.Ctx, `SELECT mime, data FROM assets WHERE key = $1`, fmt.Sprintf("item:%d", id)).Scan(&mime, &data); err != nil {
			c.W.WriteHeader(http.StatusNotFound)
			return nil
		}
		c.W.Header().Set("Content-Type", mime)
		c.W.Header().Set("Cache-Control", "private, max-age=86400")
		_, _ = c.W.Write(data)
		return nil
	})

	/* ===== training ===== */
	rt.staff("GET /training/me", "staff", func(c *C) error {
		prog, err := c.All(`SELECT * FROM training_progress WHERE user_id = ?`, c.U.ID)
		if err != nil {
			return err
		}
		pm := map[int64]store.Row{}
		for _, p := range prog {
			pm[i64(p["module_id"])] = p
		}
		mods, err := c.All(`SELECT * FROM training_modules WHERE active = 1 ORDER BY sort, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, m := range mods {
			if c.U.Role != "owner" && !plusHasStr(plusStrs(m["roles"]), c.U.Role) {
				continue
			}
			p := pm[i64(m["id"])]
			var readAt, signedAt any
			if p != nil {
				readAt, signedAt = orNil(p["read_at"]), orNil(p["signed_at"])
			}
			out = append(out, M{"id": m["id"], "title": m["title"], "body": m["body"], "itemId": m["item_id"], "required": truthy(m["required"]), "readAt": readAt, "signedAt": signedAt})
		}
		return c.JSON(out)
	})
	rt.staff("POST /training/{id}/read", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO training_progress (user_id, module_id, read_at) VALUES (?, ?, datetime('now')) ON CONFLICT(user_id, module_id) DO UPDATE SET read_at = COALESCE(training_progress.read_at, excluded.read_at)`, c.U.ID, id); err != nil {
			return err
		}
		c.Notify("training")
		return c.OK()
	})
	rt.staff("GET /training", "manager", func(c *C) error {
		modules, err := c.All(`SELECT * FROM training_modules ORDER BY active DESC, sort, id`)
		if err != nil {
			return err
		}
		roles := map[int64][]string{}
		for _, m := range modules {
			roles[i64(m["id"])] = plusStrs(m["roles"])
			m["roles"] = jparse(m["roles"], []any{})
		}
		users, err := c.All(`SELECT id, name, role, created_at FROM users WHERE active = 1 ORDER BY name, id`)
		if err != nil {
			return err
		}
		prog, err := c.All(`SELECT * FROM training_progress`)
		if err != nil {
			return err
		}
		people := []M{}
		for _, u := range users {
			mine := []store.Row{}
			for _, m := range modules {
				if truthy(m["active"]) && plusHasStr(roles[i64(m["id"])], str(u["role"])) {
					mine = append(mine, m)
				}
			}
			find := func(mid int64) store.Row {
				for _, x := range prog {
					if i64(x["user_id"]) == i64(u["id"]) && i64(x["module_id"]) == mid {
						return x
					}
				}
				return nil
			}
			total, signed := 0, 0
			items := []M{}
			for _, m := range mine {
				x := find(i64(m["id"]))
				if truthy(m["required"]) {
					total++
					if x != nil && truthy(x["signed_at"]) {
						signed++
					}
				}
				var readAt, signedAt any
				if x != nil {
					readAt, signedAt = orNil(x["read_at"]), orNil(x["signed_at"])
				}
				items = append(items, M{"moduleId": m["id"], "title": m["title"], "readAt": readAt, "signedAt": signedAt})
			}
			people = append(people, M{"id": u["id"], "name": u["name"], "role": u["role"], "total": total, "signed": signed, "items": items})
		}
		return c.JSON(M{"modules": modules, "people": people})
	})
	modSchema := valid.Ordered(
		"title", valid.String().Trim().Min(1).Max(80),
		"body", valid.String().Max(8000).Default(""),
		"roles", valid.Array(valid.Enum("staff", "manager", "owner")).Min(1),
		"itemId", valid.Int().Nullable().Optional(),
		"required", valid.Bool().Default(true),
		"active", valid.Bool().Optional(),
	)
	rt.staff("POST /training", "manager", func(c *C) error {
		b, err := c.Body(modSchema)
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO training_modules (title, body, roles, item_id, required) VALUES (?,?,?,?,?)`, b["title"], b["body"], plusJSON(b["roles"]), b["itemId"], plusB01(b["required"])); err != nil {
			return err
		}
		c.Notify("training")
		return c.OK()
	})
	rt.staff("PUT /training/{id}", "manager", func(c *C) error {
		b, err := c.Body(modSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE training_modules SET title=?, body=?, roles=?, item_id=?, required=?, active=COALESCE(?, active) WHERE id=?`, b["title"], b["body"], plusJSON(b["roles"]), b["itemId"], plusB01(b["required"]), plusActiveFlag(b), id); err != nil {
			return err
		}
		c.Notify("training")
		return c.OK()
	})
	signSchema := valid.Ordered("userId", valid.Int(), "undo", valid.Bool().Optional())
	rt.staff("POST /training/{id}/signoff", "manager", func(c *C) error {
		b, err := c.Body(signSchema)
		if err != nil {
			return err
		}
		if i64(b["userId"]) == c.U.ID && c.U.Role != "owner" {
			return forbidden("Another manager needs to sign off your own training")
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		undo := truthy(b["undo"])
		if undo {
			_, err = c.Run(`UPDATE training_progress SET signed_by = NULL, signed_at = NULL WHERE user_id = ? AND module_id = ?`, b["userId"], id)
		} else {
			_, err = c.Run(`INSERT INTO training_progress (user_id, module_id, read_at, signed_by, signed_at) VALUES (?, ?, datetime('now'), ?, datetime('now')) ON CONFLICT(user_id, module_id) DO UPDATE SET signed_by = excluded.signed_by, signed_at = excluded.signed_at`, b["userId"], id, c.U.ID)
		}
		if err != nil {
			return err
		}
		action := "training.signoff"
		if undo {
			action = "training.unsign"
		}
		if err := c.Audit(action, fmt.Sprintf("user %v module %s", b["userId"], c.Param("id"))); err != nil {
			return err
		}
		c.Notify("training")
		return c.OK()
	})
	rt.staff("POST /training/from-menu", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, name, build_steps FROM menu_items WHERE active = 1 AND build_steps <> '[]' ORDER BY id`)
		if err != nil {
			return err
		}
		n := 0
		for _, m := range rows {
			if ex, err := c.One(`SELECT 1 FROM training_modules WHERE item_id = ?`, m["id"]); err != nil {
				return err
			} else if ex != nil {
				continue
			}
			steps, _ := jparse(m["build_steps"], []any{}).([]any)
			lines := []string{}
			for i, s := range steps {
				lines = append(lines, fmt.Sprintf("%d. %s", i+1, plusJSString(s)))
			}
			if _, err := c.Run(`INSERT INTO training_modules (title, body, roles, item_id, required) VALUES (?,?,?,?,1)`, "How to make: "+str(m["name"]), strings.Join(lines, "\n"), `["staff","manager"]`, m["id"]); err != nil {
				return err
			}
			n++
		}
		c.Notify("training")
		return c.JSON(M{"added": n})
	})

	/* ===== supplier price watch ===== */
	rt.staff("GET /price-watch", "manager", func(c *C) error {
		if err := c.plusScanCosts(); err != nil {
			return err
		}
		days := plusNumber(c.Q("days"))
		if math.IsNaN(days) || days == 0 {
			days = 90
		}
		days = math.Min(365, math.Max(7, days))
		rows, err := c.All(`SELECT c.*, g.name, g.unit, s.name supplier FROM ingredient_costs c JOIN ingredients g ON g.id = c.ingredient_id LEFT JOIN suppliers s ON s.id = g.supplier_id
      WHERE c.old_cents IS NOT NULL AND c.at > datetime('now', ?) ORDER BY c.id DESC`, "-"+fmtJSNum(days)+" days")
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			oc, nc := f64(r["old_cents"]), f64(r["new_cents"])
			var p any
			if oc != 0 {
				p = plusNum(float64(roundJS((nc-oc)/oc*1000)) / 10)
			}
			dishes := []M{}
			if nc > oc {
				if dishes, err = c.plusDishesFor(r["ingredient_id"], oc, nc); err != nil {
					return err
				}
			}
			out = append(out, M{"id": r["id"], "ingredientId": r["ingredient_id"], "name": r["name"], "unit": r["unit"], "supplier": orNil(r["supplier"]), "oldCents": r["old_cents"], "newCents": r["new_cents"], "pct": p, "at": r["at"], "alerted": i64(r["alerted"]) == 1, "dishes": dishes})
		}
		return c.JSON(M{"thresholdPct": plusNum(plusNumOr(c.S()["price_watch_pct"], 5)), "changes": out})
	})

	/* ===== table timers + course firing ===== */
	rt.staff("GET /table-timers", "staff", func(c *C) error {
		s := c.S()
		rows, err := c.All(`SELECT t.id, t.label, t.seated_at, (SELECT MAX(COALESCE(oi.fired_at, o.created_at)) FROM orders o JOIN order_items oi ON oi.order_id = o.id WHERE o.table_id = t.id AND o.created_at >= t.seated_at) last_food, (SELECT COUNT(*) FROM orders o JOIN order_items oi ON oi.order_id = o.id WHERE o.table_id = t.id AND o.created_at >= t.seated_at AND oi.course > 1 AND oi.fired_at IS NULL) held, (SELECT COUNT(*) FROM orders o WHERE o.table_id = t.id AND o.created_at >= t.seated_at AND o.status IN ('open','sent')) cooking FROM tables t WHERE t.status = 'seated' AND t.seated_at IS NOT NULL ORDER BY t.id`)
		if err != nil {
			return err
		}
		tables := []M{}
		for _, r := range rows {
			tables = append(tables, M{"id": r["id"], "label": r["label"], "seatedAt": r["seated_at"], "lastFoodAt": r["last_food"], "held": r["held"], "cooking": r["cooking"]})
		}
		return c.JSON(M{"longMinutes": plusNum(plusNumOr(s["table_long_minutes"], 90)), "slowMinutes": plusNum(plusNumOr(s["kitchen_slow_minutes"], 20)), "tables": tables})
	})
	fireSchema := valid.Ordered("course", valid.Int().Min(2).Max(3).Optional())
	rt.staff("POST /orders/{id}/fire-course", "staff", func(c *C) error {
		b, err := c.Body(fireSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Not found")
		}
		course, hasCourse := b["course"]
		var r store.Result
		if hasCourse {
			r, err = c.Run(`UPDATE order_items SET fired_at = datetime('now') WHERE order_id = ? AND fired_at IS NULL AND course = ?`, o["id"], course)
		} else {
			r, err = c.Run(`UPDATE order_items SET fired_at = datetime('now') WHERE order_id = ? AND fired_at IS NULL`, o["id"])
		}
		if err != nil {
			return err
		}
		if r.Changes == 0 {
			return conflict("Nothing is waiting to be fired")
		}
		if str(o["status"]) == "ready" {
			if _, err := c.Run(`UPDATE orders SET status = 'sent', ready_at = NULL WHERE id = ?`, o["id"]); err != nil {
				return err
			}
		}
		detail := fmt.Sprintf("#%v", o["number"])
		if hasCourse {
			detail += fmt.Sprintf(" course %v", course)
		}
		if err := c.Audit("order.fire", detail); err != nil {
			return err
		}
		c.Notify("orders")
		if c.Has("printTickets") {
			pc := int64(2)
			if hasCourse {
				pc = i64(course)
			}
			_ = c.Tx.Savepoint(c.Ctx, func() error { _, e := c.G("printTickets", o["id"], false, pc); return e })
		}
		msg := fmt.Sprintf("Fire: order #%v", o["number"])
		if truthy(o["table_id"]) {
			lab, err := c.Val(`SELECT label FROM tables WHERE id = ?`, o["table_id"])
			if err != nil {
				return err
			}
			msg += " (table " + str(lab) + ")"
		}
		c.Emit("staff", "security", M{"type": "fire", "detail": msg})
		return c.JSON(M{"fired": r.Changes})
	})

	/* ===== sales goals + contests ===== */
	rt.staff("GET /goals", "staff", func(c *C) error {
		today := plusToday(c)
		live, err := c.All(`SELECT * FROM contests WHERE active = 1 AND starts <= ? AND ends >= ? ORDER BY ends, id`, today, today)
		if err != nil {
			return err
		}
		goal, err := c.plusGoalToday()
		if err != nil {
			return err
		}
		out := []M{}
		for _, ct := range live {
			board, err := c.plusLeaderboard(ct)
			if err != nil {
				return err
			}
			var me any
			for _, x := range board {
				if i64(x["userId"]) == c.U.ID {
					me = x
					break
				}
			}
			top := board
			if len(top) > 3 {
				top = top[:3]
			}
			out = append(out, M{"id": ct["id"], "name": ct["name"], "metric": ct["metric"], "prize": ct["prize"], "ends": ct["ends"], "top": top, "me": me})
		}
		return c.JSON(M{"goal": goal, "contests": out})
	})
	contestSchema := valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(60),
		"metric", valid.Enum("items", "sales", "avg_ticket", "orders"),
		"itemIds", valid.Array(valid.Int()).Max(100).Default([]any{}),
		"categories", valid.Array(valid.String().Max(24)).Max(20).Default([]any{}),
		"starts", valid.String().Regex(plusDateRE),
		"ends", valid.String().Regex(plusDateRE),
		"prize", valid.String().Trim().Max(80).Optional(),
		"active", valid.Bool().Optional(),
	)
	rt.staff("GET /contests", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM contests ORDER BY ends DESC, id LIMIT 50`)
		if err != nil {
			return err
		}
		for _, r := range rows {
			board, err := c.plusLeaderboard(r)
			if err != nil {
				return err
			}
			r["item_ids"], r["categories"], r["board"] = jparse(r["item_ids"], []any{}), jparse(r["categories"], []any{}), board
		}
		return c.JSON(rows)
	})
	rt.staff("POST /contests", "manager", func(c *C) error {
		b, err := c.Body(contestSchema)
		if err != nil {
			return err
		}
		if str(b["ends"]) < str(b["starts"]) {
			return bad("The end date is before the start")
		}
		if str(b["metric"]) == "items" && len(plusVIDs(b["itemIds"])) == 0 && len(plusVStrs(b["categories"])) == 0 {
			return bad("Pick the items or categories to count")
		}
		if _, err := c.Run(`INSERT INTO contests (name, metric, item_ids, categories, starts, ends, prize) VALUES (?,?,?,?,?,?,?)`, b["name"], b["metric"], plusJSON(b["itemIds"]), plusJSON(b["categories"]), b["starts"], b["ends"], orNil(b["prize"])); err != nil {
			return err
		}
		if err := c.Audit("contest.create", str(b["name"])); err != nil {
			return err
		}
		c.Notify("goals")
		return c.OK()
	})
	rt.staff("PUT /contests/{id}", "manager", func(c *C) error {
		b, err := c.Body(contestSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE contests SET name=?, metric=?, item_ids=?, categories=?, starts=?, ends=?, prize=?, active=COALESCE(?, active) WHERE id=?`, b["name"], b["metric"], plusJSON(b["itemIds"]), plusJSON(b["categories"]), b["starts"], b["ends"], orNil(b["prize"]), plusActiveFlag(b), id); err != nil {
			return err
		}
		c.Notify("goals")
		return c.OK()
	})

	/* ===== jobs: long tables, slow tickets, goal hit, cost scan ===== */
	a.every("plus-alerts", time.Minute, func(c *C) error {
		s := c.S()
		name, today := s["business_name"], plusToday(c)
		longM, slowM := plusNumOr(s["table_long_minutes"], 0), plusNumOr(s["kitchen_slow_minutes"], 0)
		if longM != 0 && !math.IsNaN(longM) {
			rows, err := c.All(`SELECT id, label, seated_at FROM tables WHERE status = 'seated' AND seated_at IS NOT NULL AND seated_at < datetime('now', ?) ORDER BY id`, "-"+fmtJSNum(longM)+" minutes")
			if err != nil {
				return err
			}
			for _, t := range rows {
				first, err := c.plusOnce(fmt.Sprintf("tl:%v:%v", t["id"], t["seated_at"]))
				if err != nil {
					return err
				}
				if first {
					c.Emit("staff", "security", M{"type": "table", "detail": fmt.Sprintf("Table %v has been seated over %s minutes", t["label"], fmtJSNum(longM))})
					c.plusTellManagers(fmt.Sprintf("%s: table %v seated %s+ min", name, t["label"], fmtJSNum(longM)), "Check in on them: dessert, the check, or a quick hello.", "/floor", fmt.Sprintf("table-%v", t["id"]))
				}
			}
		}
		if slowM != 0 && !math.IsNaN(slowM) {
			rows, err := c.All(`SELECT o.id, o.number, t.label FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.status = 'sent' AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.fired_at IS NOT NULL AND oi.fired_at < datetime('now', ?)) AND o.created_at > datetime('now','-6 hours') ORDER BY o.id`, "-"+fmtJSNum(slowM)+" minutes")
			if err != nil {
				return err
			}
			for _, o := range rows {
				first, err := c.plusOnce(fmt.Sprintf("slow:%v", o["id"]))
				if err != nil {
					return err
				}
				if first {
					tbl, forT := "", ""
					if truthy(o["label"]) {
						tbl, forT = fmt.Sprintf(" (table %v)", o["label"]), fmt.Sprintf(" for table %v", o["label"])
					}
					c.Emit("staff", "security", M{"type": "slow", "detail": fmt.Sprintf("Order #%v%s has been cooking over %s minutes", o["number"], tbl, fmtJSNum(slowM))})
					c.plusTellManagers(fmt.Sprintf("%s: order #%v is slow", name, o["number"]), fmt.Sprintf("Cooking over %s minutes%s.", fmtJSNum(slowM), forT), "/kitchen", fmt.Sprintf("slow-%v", o["id"]))
				}
			}
		}
		g, err := c.plusGoalToday()
		if err != nil {
			return err
		}
		if gm, ok := g.(M); ok && f64(gm["soldCents"]) >= f64(gm["goalCents"]) {
			first, err := c.plusOnce("goal:" + today)
			if err != nil {
				return err
			}
			if first {
				c.Emit("staff", "security", M{"type": "goal", "detail": "Today's sales goal is hit. Nice work, team!"})
				c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": name + ": goal hit!", "body": "Today's sales goal is done. Nice work, team!", "tag": "goal", "url": "/register"}, 0)
			}
		}
		return c.plusScanCosts()
	})
}

// plusJSString is a value as JS template literals print it.
func plusJSString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case float64:
		return fmtJSNum(x)
	case string:
		return x
	}
	return str(v)
}
