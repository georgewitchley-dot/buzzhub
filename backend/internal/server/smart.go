package server

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of smart.js (round 11): pay by bank, dish photos, online catering orders, auto-built schedules,
// barcode stock counts, cook timers, supplier price comparison, supplier bills in the accounting
// export (h.apJournal), review themes, safe log.

func init() { modules = append(modules, (*App).registerSmart) }

/* ---------- Stripe (commerce.js's stripe()/stripeEnabled(), kept here until commerce moves over) ---------- */

var smartStripeKeyRE = regexp.MustCompile(`^sk_(live|test)_`)

func smartStripeEnabled() bool { return smartStripeKeyRE.MatchString(os.Getenv("STRIPE_SECRET_KEY")) }

var smartStripeClient = &http.Client{Timeout: 20 * time.Second}

// smartStripe calls the Stripe API with a form body (pairs keep their order, like URLSearchParams).
func smartStripe(method, path string, form [][2]string) (map[string]any, error) {
	var body io.Reader
	if form != nil {
		var b strings.Builder
		for i, kv := range form {
			if i > 0 {
				b.WriteByte('&')
			}
			b.WriteString(url.QueryEscape(kv[0]) + "=" + url.QueryEscape(kv[1]))
		}
		body = strings.NewReader(b.String())
	}
	req, err := http.NewRequest(method, stripeAPIBase()+"/v1"+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+os.Getenv("STRIPE_SECRET_KEY"))
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	req.Header.Set("Stripe-Version", "2024-06-20")
	res, err := smartStripeClient.Do(req)
	if err != nil {
		return nil, fail(502, "Couldn't reach the card processor. Please try again or pay your server.")
	}
	defer res.Body.Close()
	var data map[string]any
	if err := json.NewDecoder(res.Body).Decode(&data); err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		msg := "Card payments are not available right now"
		if e, ok := data["error"].(map[string]any); ok && truthy(e["message"]) {
			msg = str(e["message"])
		}
		return nil, fail(502, msg)
	}
	return data, nil
}

/* ---------- helpers ---------- */

func smartPad(n int) string { return fmt.Sprintf("%02d", n) }

// smartLocalStamp is localStampNow(offsetMin): "YYYY-MM-DD HH:MM" in business time.
func (c *C) smartLocalStamp(offsetMin float64) string {
	return time.Now().Add(time.Duration(offsetMin * float64(time.Minute))).In(c.ownerTZ()).Format("2006-01-02 15:04")
}

func smartHrsOf(a, b string) float64 {
	ta, _ := time.Parse("2006-01-02 15:04", a)
	tb, _ := time.Parse("2006-01-02 15:04", b)
	h := tb.Sub(ta).Hours()
	if h <= 0 { // ends the next morning
		h += 24
	}
	return h
}

// smartOvernight: a shift whose end is not after its start ends the next morning.
func smartOvernight(e store.Row) bool {
	sl, el := str(e["start_local"]), str(e["end_local"])
	return len(sl) >= 16 && len(el) >= 16 && el[11:16] <= sl[11:16]
}

func smartAtoi(s string) int {
	var n int
	fmt.Sscanf(s, "%d", &n)
	return n
}

/* ---------- review themes (keyword groups) ---------- */

var smartThemes = []struct {
	name string
	re   *regexp.Regexp
}{
	{"Food quality", regexp.MustCompile(`(?i)\b(delicious|tasty|flavou?r|fresh|bland|salty|greasy|soggy|dry|overcooked|undercooked|raw|burnt|stale|amazing food|great food|good food|bad food)\b`)},
	{"Temperature", regexp.MustCompile(`(?i)\b(cold|lukewarm|warm|hot food|not hot|room temp)`)},
	{"Wait and speed", regexp.MustCompile(`(?i)\b(slow|wait|waited|waiting|forever|took long|long time|quick|fast|prompt|minutes late)\b`)},
	{"Staff and service", regexp.MustCompile(`(?i)\b(rude|friendly|server|waiter|waitress|staff|service|attentive|ignored|helpful|nice|kind|manager)\b`)},
	{"Order accuracy", regexp.MustCompile(`(?i)\b(wrong|missing|forgot|forgotten|incorrect|mixed up|not what i ordered|left out)\b`)},
	{"Price and value", regexp.MustCompile(`(?i)\b(price|pricey|expensive|overpriced|value|worth|cheap|portion|small portion|big portion)\b`)},
	{"Cleanliness", regexp.MustCompile(`(?i)\b(dirty|clean|sticky|bathroom|restroom|hair|smell|smelled|gross)\b`)},
	{"Atmosphere", regexp.MustCompile(`(?i)\b(loud|noisy|music|vibe|atmosphere|cozy|crowded|decor|seating|parking)\b`)},
}

func (c *C) smartReviewThemes(days float64) (M, error) {
	mod := "-" + fmtJSNum(days) + " days"
	rows, err := c.All(`SELECT rating, comment, responded_at FROM feedback WHERE comment IS NOT NULL AND TRIM(comment) <> '' AND responded_at > datetime('now', ?) ORDER BY responded_at DESC`, mod)
	if err != nil {
		return nil, err
	}
	type theme struct {
		name                         string
		praise, complaints, mentions int
		samples                      []any
	}
	out := make([]*theme, len(smartThemes))
	for i, t := range smartThemes {
		out[i] = &theme{name: t.name, samples: []any{}}
	}
	for _, r := range rows {
		cm := str(r["comment"])
		for i, t := range smartThemes {
			if !t.re.MatchString(cm) {
				continue
			}
			th := out[i]
			th.mentions++
			rt := i64(r["rating"])
			if r["rating"] != nil && rt >= 4 {
				th.praise++
			} else if r["rating"] != nil && rt <= 2 {
				th.complaints++
			}
			if len(th.samples) < 3 {
				th.samples = append(th.samples, M{"rating": r["rating"], "text": growthSlice(cm, 160)})
			}
		}
	}
	avg, err := c.Get(`SELECT ROUND(AVG(rating),2) a, COUNT(*) n FROM feedback WHERE rating IS NOT NULL AND responded_at > datetime('now', ?)`, mod)
	if err != nil {
		return nil, err
	}
	var kept []*theme
	for _, t := range out {
		if t.mentions > 0 {
			kept = append(kept, t)
		}
	}
	sort.SliceStable(kept, func(i, j int) bool {
		if kept[i].complaints != kept[j].complaints {
			return kept[i].complaints > kept[j].complaints
		}
		return kept[i].mentions > kept[j].mentions
	})
	themes := []any{}
	for _, t := range kept {
		themes = append(themes, M{"name": t.name, "praise": t.praise, "complaints": t.complaints, "mentions": t.mentions, "samples": t.samples})
	}
	return M{"days": days, "comments": len(rows), "ratings": avg["n"], "average": avg["a"], "themes": themes}, nil
}

/* ---------- auto-built schedule ---------- */

type smartSales = [7][24]float64

// smartToSales reads one area's [dow][hour] sales grid from the areaSalesByDow hook.
func smartToSales(v any) smartSales {
	var out smartSales
	switch x := v.(type) {
	case smartSales:
		return x
	case *smartSales:
		return *x
	case [][]int64:
		for d := 0; d < 7 && d < len(x); d++ {
			for h := 0; h < 24 && h < len(x[d]); h++ {
				out[d][h] = float64(x[d][h])
			}
		}
	case [][]float64:
		for d := 0; d < 7 && d < len(x); d++ {
			for h := 0; h < 24 && h < len(x[d]); h++ {
				out[d][h] = x[d][h]
			}
		}
	case []any:
		for d := 0; d < 7 && d < len(x); d++ {
			row, _ := x[d].([]any)
			for h := 0; h < 24 && h < len(row); h++ {
				out[d][h] = f64(row[h])
			}
		}
	}
	return out
}

func (c *C) smartProposeSchedule(weekStart string) (M, error) {
	s := c.S()
	today := c.ownerToday()
	perStaff := math.Max(1000, smartNumOr(s["staff_sales_per_hour_cents"], 15000))
	minStaff := math.Max(0, smartNumOr(s["staff_min"], 1))
	maxWeek := smartNumOr(s["ot_weekly_hours"], 40)
	const minShift, maxShift = 4, 9
	histFrom := ownerAddDays(today, -56)
	histStart, _ := c.ownerDayBounds(histFrom)
	tzOff := c.ownerTzOffsetMin()
	mod := fmt.Sprintf("'%d minutes'", tzOff)
	sales, err := c.All(`SELECT substr(datetime(paid_at, `+mod+`),1,10) d, CAST(substr(datetime(paid_at, `+mod+`),12,2) AS INTEGER) h, SUM(subtotal_cents - discount_cents) c FROM orders WHERE paid_at >= ? AND status <> 'void' GROUP BY substr(datetime(paid_at, `+mod+`),1,10), CAST(substr(datetime(paid_at, `+mod+`),12,2) AS INTEGER)`, histStart)
	if err != nil {
		return nil, err
	}
	var byDow smartSales
	seen := make([]map[string]bool, 7)
	for i := range seen {
		seen[i] = map[string]bool{}
	}
	for _, r := range sales {
		d := str(r["d"])
		if d >= today {
			continue
		}
		dw := dow(d)
		h := int(i64(r["h"]))
		if h >= 0 && h < 24 {
			byDow[dw][h] += f64(r["c"])
		}
		seen[dw][d] = true
	}
	allStaff, err := c.All(`SELECT id, name, role, area FROM users WHERE active = 1 AND role = 'staff' ORDER BY id`)
	if err != nil {
		return nil, err
	}
	var byArea map[string]any
	if s["schedule_by_area"] == "1" && c.Has("areaSalesByDow") {
		v, err := c.G("areaSalesByDow", histStart, tzOff, today)
		if err != nil {
			return nil, err
		}
		switch m := v.(type) {
		case map[string]any:
			byArea = m
		case map[string][][]int64:
			byArea = map[string]any{}
			for k, g := range m {
				byArea[k] = g
			}
		}
	}
	var areaNames []string
	if byArea != nil {
		var keys []string
		for _, k := range c.kdsStationList() { // Node keeps the station list order (Object.keys)
			if _, ok := byArea[k]; ok {
				keys = append(keys, k)
			}
		}
		for _, k := range keys {
			for _, u := range allStaff {
				if str(u["area"]) == k {
					areaNames = append(areaNames, k)
					break
				}
			}
		}
	}
	avail, err := c.All(`SELECT * FROM availability`)
	if err != nil {
		return nil, err
	}
	weekEnd := ownerAddDays(weekStart, 6)
	off, err := c.All(`SELECT * FROM time_off WHERE status IN ('approved','pending') AND end_date >= ? AND start_date <= ?`, weekStart, weekEnd)
	if err != nil {
		return nil, err
	}
	existing, err := c.All(`SELECT user_id, start_local, end_local FROM schedule WHERE substr(start_local,1,10) BETWEEN ? AND ?`, weekStart, weekEnd)
	if err != nil {
		return nil, err
	}
	nightRows, err := c.All(`SELECT user_id, start_local, end_local FROM schedule WHERE substr(start_local,1,10) = ?`, addDays(weekStart, -1))
	if err != nil {
		return nil, err
	}
	nightBefore := []store.Row{}
	for _, e := range nightRows {
		if smartOvernight(e) {
			nightBefore = append(nightBefore, e)
		}
	}
	weekHours := map[int64]float64{}
	for _, u := range allStaff {
		weekHours[i64(u["id"])] = 0
	}
	for _, e := range existing {
		if _, ok := weekHours[i64(e["user_id"])]; ok {
			weekHours[i64(e["user_id"])] += smartHrsOf(str(e["start_local"]), str(e["end_local"]))
		}
	}
	type group struct {
		area   any
		people []store.Row
		sales  smartSales
		per    float64
		min    float64
	}
	var groups []group
	if byArea != nil {
		inArea := map[string]bool{}
		for _, a := range areaNames {
			var ppl []store.Row
			for _, u := range allStaff {
				if str(u["area"]) == a {
					ppl = append(ppl, u)
				}
			}
			inArea[a] = true
			groups = append(groups, group{a, ppl, smartToSales(byArea[a]), math.Max(1000, smartNumOr(s["area_sales_per_hour_cents"], 20000)), 1})
		}
		var rest []store.Row
		for _, u := range allStaff {
			if !inArea[str(u["area"])] {
				rest = append(rest, u)
			}
		}
		groups = append(groups, group{"Front of house", rest, byDow, perStaff, minStaff})
	} else {
		groups = []group{{nil, allStaff, byDow, perStaff, minStaff}}
	}
	shifts, gaps := []any{}, []any{}
	type picked struct {
		user int64
		date string
	}
	var taken []picked
	for _, grp := range groups {
		groupIDs := map[int64]bool{}
		for _, u := range grp.people {
			groupIDs[i64(u["id"])] = true
		}
		for i := 0; i < 7; i++ {
			date := ownerAddDays(weekStart, float64(i))
			dw := dow(date)
			n := math.Max(1, float64(len(seen[dw])))
			var need, already [24]int
			peak := 0
			for h := 0; h < 24; h++ {
				if c := grp.sales[dw][h]; c != 0 {
					need[h] = int(math.Max(grp.min, math.Ceil(c/n/grp.per)))
				}
				if need[h] > peak {
					peak = need[h]
				}
			}
			for _, e := range existing {
				sl := str(e["start_local"])
				if !strings.HasPrefix(sl, date) || (grp.area != nil && !groupIDs[i64(e["user_id"])]) {
					continue
				}
				el := str(e["end_local"])
				top := int(math.Ceil(float64(smartAtoi(el[11:13])) + float64(smartAtoi(el[14:16]))/60))
				if smartOvernight(e) {
					top = 24
				}
				for h := smartAtoi(sl[11:13]); h < top; h++ {
					if h < 24 {
						already[h]++
					}
				}
			}
			// Overnight shifts from the day before still cover the early hours of this day.
			prev := addDays(date, -1)
			for _, e := range append(append([]store.Row{}, existing...), nightBefore...) {
				if !strings.HasPrefix(str(e["start_local"]), prev) || !smartOvernight(e) || (grp.area != nil && !groupIDs[i64(e["user_id"])]) {
					continue
				}
				el := str(e["end_local"])
				top := int(math.Ceil(float64(smartAtoi(el[11:13])) + float64(smartAtoi(el[14:16]))/60))
				for h := 0; h < top; h++ {
					if h < 24 {
						already[h]++
					}
				}
			}
			for k := 1; k <= peak; k++ {
				var hrs []int
				for h := 0; h < 24; h++ {
					if need[h]-already[h] >= k {
						hrs = append(hrs, h)
					}
				}
				if len(hrs) == 0 {
					continue
				}
				start, end := hrs[0], hrs[len(hrs)-1]+1
				if end-start < minShift {
					end = int(math.Min(24, float64(start+minShift)))
				}
				blocks := [][2]int{{start, end}}
				if end-start > maxShift {
					mid := start + int(math.Ceil(float64(end-start)/2))
					blocks = [][2]int{{start, mid}, {mid, end}}
				}
				for _, bl := range blocks {
					a, b := bl[0], bl[1]
					ln := float64(b - a)
					st := smartPad(a) + ":00"
					en := smartPad(b) + ":00"
					if b >= 24 {
						en = "23:59"
					}
					var free []store.Row
					for _, u := range grp.people {
						uid := i64(u["id"])
						blocked := false
						for _, t := range off {
							if i64(t["user_id"]) == uid && str(t["start_date"]) <= date && str(t["end_date"]) >= date {
								blocked = true
								break
							}
						}
						if blocked {
							continue
						}
						var av store.Row
						for _, x := range avail {
							if i64(x["user_id"]) == uid && i64(x["dow"]) == int64(dw) {
								av = x
								break
							}
						}
						if av != nil && !truthy(av["available"]) {
							continue
						}
						if av != nil && truthy(av["start_time"]) && str(av["start_time"]) > st {
							continue
						}
						if av != nil && truthy(av["end_time"]) && str(av["end_time"]) < en {
							continue
						}
						dup := false
						for _, x := range taken {
							if x.user == uid && x.date == date {
								dup = true
							}
						}
						for _, x := range existing {
							if i64(x["user_id"]) == uid && strings.HasPrefix(str(x["start_local"]), date) {
								dup = true
							}
						}
						if dup || weekHours[uid]+ln > maxWeek {
							continue
						}
						free = append(free, u)
					}
					sort.SliceStable(free, func(x, y int) bool { return weekHours[i64(free[x]["id"])] < weekHours[i64(free[y]["id"])] })
					if len(free) > 0 {
						pick := free[0]
						pid := i64(pick["id"])
						weekHours[pid] += ln
						taken = append(taken, picked{pid, date})
						shifts = append(shifts, M{"userId": pid, "name": pick["name"], "date": date, "start": st, "end": en, "hours": ln, "area": grp.area})
					} else {
						gaps = append(gaps, M{"date": date, "start": st, "end": en, "area": grp.area})
					}
				}
			}
		}
	}
	var ids []int64
	for id := range weekHours {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	hours := []any{}
	for _, id := range ids {
		if weekHours[id] > 0 {
			var name any
			for _, u := range allStaff {
				if i64(u["id"]) == id {
					name = u["name"]
				}
			}
			hours = append(hours, M{"name": name, "hours": weekHours[id]})
		}
	}
	hist := 0
	for _, x := range seen {
		hist += len(x)
	}
	return M{"weekStart": weekStart, "byArea": byArea != nil, "shifts": shifts, "gaps": gaps, "hours": hours, "historyDays": hist}, nil
}

// smartNumOr is Number(v) || def.
func smartNumOr(v string, def float64) float64 {
	f := ownerNum(v)
	if math.IsNaN(f) || f == 0 {
		return def
	}
	return f
}

/* ---------- supplier bills for the accounting export ---------- */

var smartAPDefault = map[string]string{"ap": "Accounts Payable", "bank": "Checking", "cash": "Cash on Hand", "food": "Cost of Goods Sold", "drinks": "Cost of Goods Sold", "supplies": "Supplies", "equipment": "Equipment", "rent": "Rent", "utilities": "Utilities", "services": "Professional Services", "other": "Other Expenses"}

// smartAPJournal is apJournal(from, to): journal entries {no, date, name, memo, lines: [[account, debitCents, creditCents, text]...]}.
func (c *C) smartAPJournal(from, to string) ([]M, error) {
	var bills, pays []store.Row
	failed := false
	c.ownerTry(func() error {
		var err error
		if bills, err = c.All(`SELECT b.*, s.name supplier FROM supplier_bills b JOIN suppliers s ON s.id = b.supplier_id WHERE b.status <> 'void' AND b.bill_date BETWEEN ? AND ?`, from, to); err != nil {
			failed = true
			return err
		}
		if pays, err = c.All(`SELECT p.*, b.number, b.category, s.name supplier FROM bill_payments p JOIN supplier_bills b ON b.id = p.bill_id JOIN suppliers s ON s.id = b.supplier_id WHERE p.paid_on BETWEEN ? AND ?`, from, to); err != nil {
			failed = true
		}
		return err
	})
	if failed {
		return []M{}, nil
	}
	acct := map[string]string{}
	for k, v := range smartAPDefault {
		acct[k] = v
	}
	if m, ok := jparse(c.S()["acct_map"], map[string]any{}).(map[string]any); ok {
		for k, v := range m {
			acct[k] = str(v)
		}
	}
	pick := func(k, def string) string {
		if v, ok := acct[k]; ok && v != "" {
			return v
		}
		return acct[def]
	}
	out := []M{}
	for _, b := range bills {
		ref := str(b["number"])
		if !truthy(b["number"]) {
			ref = str(b["id"])
		}
		t := fmt.Sprintf("%s bill %s", str(b["supplier"]), ref)
		amt := i64(b["amount_cents"])
		out = append(out, M{"no": fmt.Sprintf("BHB%v", b["id"]), "date": b["bill_date"], "name": b["supplier"], "memo": "Bill " + ref,
			"lines": []any{[]any{pick(str(b["category"]), "other"), amt, int64(0), t}, []any{acct["ap"], int64(0), amt, t}}})
	}
	for _, p := range pays {
		credit := str(p["method"]) == "credit"
		word, lead := "Payment", "Paid"
		if credit {
			word, lead = "Credit", "Credit from"
		}
		other := acct["bank"]
		if credit {
			other = pick(str(p["category"]), "food")
		} else if str(p["method"]) == "cash" {
			other = acct["cash"]
		}
		amt := i64(p["amount_cents"])
		out = append(out, M{"no": fmt.Sprintf("BHP%v", p["id"]), "date": p["paid_on"], "name": p["supplier"], "memo": strings.TrimSpace(word + " " + str(p["reference"])),
			"lines": []any{[]any{acct["ap"], amt, int64(0), lead + " " + str(p["supplier"])}, []any{other, int64(0), amt, fmt.Sprintf("%s %s (%s)", lead, str(p["supplier"]), str(p["method"]))}}})
	}
	sort.SliceStable(out, func(i, j int) bool { return str(out[i]["date"]) < str(out[j]["date"]) })
	return out, nil
}

/* ---------- safe ---------- */

func (c *C) smartSafeBalance() (M, error) {
	last, err := c.One(`SELECT * FROM safe_log WHERE kind = 'count' ORDER BY id DESC LIMIT 1`)
	if err != nil {
		return nil, err
	}
	since := int64(0)
	if last != nil {
		since = i64(last["id"])
	}
	moves, err := c.All(`SELECT kind, SUM(amount_cents) c FROM safe_log WHERE id > ? AND kind <> 'count' GROUP BY kind`, since)
	if err != nil {
		return nil, err
	}
	m := map[string]int64{}
	for _, x := range moves {
		m[str(x["kind"])] = i64(x["c"])
	}
	var lc any
	exp := m["drop"] - m["to_bank"] + m["adjust"]
	if last != nil {
		lc = last
		exp += i64(last["amount_cents"])
	}
	return M{"lastCount": lc, "expectedCents": exp}, nil
}

var smartBankKinds = map[string]bool{"invoice": true, "ticket": true, "deposit": true}
var smartPayTokRE = regexp.MustCompile(`^[A-Za-z0-9_-]{20,30}$`)
var smartBarcodeStrip = regexp.MustCompile(`[^\w-]`)

// smartBankOption is h.bankOption(p).
func (c *C) smartBankOption(p store.Row) any {
	s := c.S()
	if s["pay_bank_enabled"] != "1" || !smartStripeEnabled() {
		return nil
	}
	if !smartBankKinds[str(p["kind"])] || float64(i64(p["amount_cents"])+i64(p["tip_cents"])) < smartNumOr(s["pay_bank_min_cents"], 10000) {
		return nil
	}
	return M{"kind": "bank", "label": "Pay from your bank account", "note": "Lowest fee. Takes 3–5 business days to clear."}
}

func smartRow(v any) store.Row { r, _ := v.(map[string]any); return r }

func (a *App) registerSmart(rt *router) {
	/* ---------- dish photos on customer menus ---------- */
	a.menu.adjust = append(a.menu.adjust, func(c *C, items []M) ([]M, error) {
		if c.S()["menu_photos"] != "1" {
			return items, nil
		}
		rows, err := c.All(`SELECT id, photo_version, show_photo FROM menu_items WHERE photo_version <> '0' AND show_photo = 1`)
		if err != nil {
			return nil, err
		}
		ver := map[int64]string{}
		for _, r := range rows {
			ver[i64(r["id"])] = str(r["photo_version"])
		}
		out := make([]M, len(items))
		for i, it := range items {
			if v, ok := ver[i64(it["id"])]; ok && v != "" {
				n := M{}
				for k, x := range it {
					n[k] = x
				}
				n["photo"] = fmt.Sprintf("/api/public/item-photo/%v?l=%s&v=%s", it["id"], c.Slug(), v)
				it = n
			}
			out[i] = it
		}
		return out, nil
	})

	/* ===== pay by bank (Stripe ACH) ===== */
	a.G["bankOption"] = func(c *C, args ...any) (any, error) {
		if len(args) == 0 {
			return nil, nil
		}
		return c.smartBankOption(smartRow(args[0])), nil
	}
	rt.pub("POST /api/pay/{token}/bank", func(c *C) error {
		var p store.Row
		var err error
		if tok := c.Param("token"); smartPayTokRE.MatchString(tok) {
			if p, err = c.One(`SELECT * FROM payments WHERE pay_token = ?`, tok); err != nil {
				return err
			}
		}
		if p == nil {
			return notFound("This payment link is not valid.")
		}
		if str(p["status"]) == "paid" {
			return c.JSON(M{"paid": true, "next": p["success_url"]})
		}
		if c.smartBankOption(p) == nil {
			return conflict("Bank payment is not available for this amount.")
		}
		s := c.S()
		base := c.PublicBase()
		l := ""
		if c.Slug() != "main" {
			l = "l=" + c.Slug() + "&"
		}
		cancel := base + "/pay/" + str(p["pay_token"])
		if l != "" {
			cancel += "?" + l[:len(l)-1]
		}
		total := i64(p["amount_cents"]) + i64(p["tip_cents"])
		name := s["business_name"]
		if truthy(p["descr"]) {
			name += ": " + str(p["descr"])
		}
		form := [][2]string{{"mode", "payment"}, {"payment_method_types[0]", "us_bank_account"}, {"success_url", base + "/pay/" + str(p["pay_token"]) + "?" + l + "back=1&ref={CHECKOUT_SESSION_ID}"},
			{"cancel_url", cancel}, {"metadata[payment_id]", str(p["id"])}, {"metadata[loc]", c.Slug()}, {"payment_intent_data[metadata][loc]", c.Slug()}, {"line_items[0][quantity]", "1"},
			{"line_items[0][price_data][currency]", strings.ToLower(s["currency"])}, {"line_items[0][price_data][unit_amount]", itoa(total)},
			{"line_items[0][price_data][product_data][name]", growthSlice(name, 120)}}
		if truthy(p["email"]) {
			form = append(form, [2]string{"customer_email", str(p["email"])})
		}
		sess, err := smartStripe("POST", "/checkout/sessions", form)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE payments SET provider = 'stripe', provider_ref = ?, stripe_session = ?, method = 'bank' WHERE id = ?`, sess["id"], sess["id"], p["id"]); err != nil {
			return err
		}
		return c.JSON(M{"url": sess["url"]})
	}, a.publicLim())
	// a returning bank payment is "processing" until Stripe says the money arrived
	a.G["bankCheck"] = func(c *C, args ...any) (any, error) {
		if len(args) == 0 {
			return nil, nil
		}
		p := smartRow(args[0])
		if p == nil || str(p["method"]) != "bank" || !truthy(p["provider_ref"]) || !smartStripeEnabled() {
			return nil, nil
		}
		sess, err := smartStripe("GET", "/checkout/sessions/"+str(p["provider_ref"]), nil)
		if err != nil {
			return nil, nil
		}
		if str(sess["status"]) == "complete" && str(sess["payment_status"]) == "unpaid" {
			if str(p["bank_status"]) != "processing" {
				if _, err := c.Run(`UPDATE payments SET bank_status = 'processing' WHERE id = ?`, p["id"]); err != nil {
					return nil, err
				}
				if err := c.AuditAs(nil, "pay.bank_started", fmt.Sprintf("%s %s", ownerFmt(p["amount_cents"]), str(p["descr"])), ""); err != nil {
					return nil, err
				}
				what := str(p["descr"])
				if what == "" {
					what = "a payment"
				}
				c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": bank payment started", "body": fmt.Sprintf("%s for %s. It clears in 3–5 business days.", ownerFmt(p["amount_cents"]), what), "tag": fmt.Sprintf("bank-%v", p["id"]), "url": "/"}, 0)
			}
			return "processing", nil
		}
		return nil, nil
	}
	a.G["bankFailed"] = func(c *C, args ...any) (any, error) {
		if len(args) == 0 {
			return nil, nil
		}
		p := smartRow(args[0])
		if _, err := c.Run(`UPDATE payments SET bank_status = 'failed' WHERE id = ?`, p["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "pay.bank_failed", fmt.Sprintf("%s %s", ownerFmt(p["amount_cents"]), str(p["descr"])), ""); err != nil {
			return nil, err
		}
		what := str(p["descr"])
		if what == "" {
			what = "a payment"
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": bank payment failed", "body": fmt.Sprintf("%s for %s did not go through. Contact the customer.", ownerFmt(p["amount_cents"]), what), "tag": fmt.Sprintf("bank-%v", p["id"]), "url": "/"}, 0)
		return nil, nil
	}
	rt.staff("GET /bank-payments", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, amount_cents, descr, bank_status, status, created_at, paid_at FROM payments WHERE method = 'bank' ORDER BY id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== dish photos ===== */
	rt.pub("GET /api/public/item-photo/{id}", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		notShown := c.S()["menu_photos"] != "1"
		if !notShown {
			r, err := c.One(`SELECT 1 FROM menu_items WHERE id = ? AND show_photo = 1`, id)
			if err != nil {
				return err
			}
			notShown = r == nil
		}
		var asset store.Row
		if !notShown {
			if asset, err = c.One(`SELECT mime, data FROM assets WHERE key = ?`, fmt.Sprintf("item:%d", id)); err != nil {
				return err
			}
		}
		if asset == nil {
			c.W.WriteHeader(404)
			return nil
		}
		c.W.Header().Set("Content-Type", str(asset["mime"]))
		c.W.Header().Set("Cache-Control", "public, max-age=604800, immutable")
		data, _ := asset["data"].([]byte)
		_, _ = c.W.Write(data)
		return nil
	}, a.publicLim())
	rt.staff("PUT /menu/{id}/show-photo", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("show", valid.Bool()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		v := 0
		if truthy(b["show"]) {
			v = 1
		}
		if _, err := c.Run(`UPDATE menu_items SET show_photo = ? WHERE id = ?`, v, id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== online catering orders ===== */
	pkgSchema := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Min(1).Max(60), "description", valid.String().Trim().Max(400).Optional(), "priceCents", valid.Int().Min(0).Max(10_000_000),
			"unit", valid.Enum("each", "person"), "minQty", valid.Int().Min(1).Max(10000).Default(1), "serves", valid.Int().Min(1).Max(10000).Nullable().Optional(), "active", valid.Bool().Optional())
	}
	rt.staff("GET /catering-packages", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM catering_packages ORDER BY active DESC, sort, id`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /catering-packages", "manager", func(c *C) error {
		b, err := c.Body(pkgSchema())
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO catering_packages (name, description, price_cents, unit, min_qty, serves) VALUES (?,?,?,?,?,?)`, b["name"], orNil(b["description"]), b["priceCents"], b["unit"], b["minQty"], b["serves"]); err != nil {
			return err
		}
		if err := c.Audit("catering.package", str(b["name"])); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("PUT /catering-packages/{id}", "manager", func(c *C) error {
		b, err := c.Body(pkgSchema())
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		var active any
		if v, ok := b["active"]; ok {
			active = 0
			if truthy(v) {
				active = 1
			}
		}
		if _, err := c.Run(`UPDATE catering_packages SET name=?, description=?, price_cents=?, unit=?, min_qty=?, serves=?, active=COALESCE(?, active) WHERE id=?`, b["name"], orNil(b["description"]), b["priceCents"], b["unit"], b["minQty"], b["serves"], active, id); err != nil {
			return err
		}
		return c.OK()
	})
	rt.pub("GET /api/public/catering", func(c *C) error {
		s := c.S()
		pk, err := c.All(`SELECT id, name, description, price_cents, unit, min_qty, serves FROM catering_packages WHERE active = 1 ORDER BY sort, id`)
		if err != nil {
			return err
		}
		return c.JSON(M{"enabled": s["catering_online"] == "1", "business": M{"name": s["business_name"], "accent": s["accent"], "logo": c.logoURL(), "phone": s["business_phone"]},
			"currency": s["currency"], "leadHours": smartNumOr(s["catering_lead_hours"], 48), "depositPct": smartNumOr(s["catering_deposit_pct"], 50), "delivery": s["online_delivery"] == "1",
			"deliveryFeeCents": smartNumOr(s["catering_delivery_cents"], 0), "minCents": smartNumOr(s["catering_min_cents"], 0), "packages": pk})
	}, a.publicLim())
	rt.pub("POST /api/public/catering", func(c *C) error {
		s := c.S()
		if s["catering_online"] != "1" {
			return forbidden("Online catering orders are closed. Please call us.")
		}
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().Min(1).Max(80), "email", valid.String().Trim().Email().Max(120), "phone", valid.String().Trim().Min(7).Max(30),
			"when", valid.String().Regex(`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$`), "fulfillment", valid.Enum("pickup", "delivery"), "address", valid.String().Trim().Max(200).Optional(),
			"notes", valid.String().Trim().Max(500).Optional(), "items", valid.Array(valid.Ordered("id", valid.Int(), "qty", valid.Int().Min(1).Max(10000))).Min(1).Max(30)))
		if err != nil {
			return err
		}
		lead := smartNumOr(s["catering_lead_hours"], 48)
		when := str(b["when"])
		if when < c.smartLocalStamp(lead*60) {
			h := s["catering_lead_hours"]
			if h == "" {
				h = "48"
			}
			return bad("Please order at least " + h + " hours ahead")
		}
		delivery := str(b["fulfillment"]) == "delivery"
		if delivery && len([]rune(str(b["address"]))) < 8 {
			return bad("Enter the delivery address")
		}
		type line struct {
			Name  string `json:"name"`
			Qty   int64  `json:"qty"`
			Cents int64  `json:"cents"`
		}
		var lines []line
		sub := int64(0)
		for _, it := range ownerList(b["items"]) {
			m := smartRow(it)
			pk, err := c.One(`SELECT * FROM catering_packages WHERE id = ? AND active = 1`, m["id"])
			if err != nil {
				return err
			}
			if pk == nil {
				return bad("A package is no longer available")
			}
			qty := i64(m["qty"])
			person := str(pk["unit"]) == "person"
			if qty < i64(pk["min_qty"]) {
				people := ""
				if person {
					people = " people"
				}
				return bad(fmt.Sprintf("%s: at least %d%s", str(pk["name"]), i64(pk["min_qty"]), people))
			}
			name := str(pk["name"])
			if person {
				name += " (per person)"
			}
			lines = append(lines, line{name, qty, i64(pk["price_cents"])})
			sub += qty * i64(pk["price_cents"])
		}
		if float64(sub) < smartNumOr(s["catering_min_cents"], 0) {
			return bad("Catering orders start at " + ownerFmt(ownerNum(s["catering_min_cents"])))
		}
		fee := 0.0
		if delivery {
			fee = smartNumOr(s["catering_delivery_cents"], 0)
		}
		token := newToken(15)
		where := "Pickup at " + when[11:]
		if delivery {
			where = "Delivery to " + when[11:] + ": " + str(b["address"])
		}
		notes := where
		if truthy(b["notes"]) {
			notes += "\n" + str(b["notes"])
		}
		lj, _ := json.Marshal(lines)
		res, err := c.Run(`INSERT INTO invoices (token, title, customer_name, email, phone, event_date, event_notes, lines, tax_rate, deposit_pct, fee_cents, status, source, due_date) VALUES (?,?,?,?,?,?,?,?,?,?,?, 'sent', 'online', ?)`,
			token, "Catering, "+when[:10], b["name"], b["email"], b["phone"], when[:10], notes, string(lj), f64(num(s["tax_rate"])), smartNumOr(s["catering_deposit_pct"], 50), fee, when[:10])
		if err != nil {
			return err
		}
		if err := c.AuditAs(nil, "catering.online", fmt.Sprintf("%s %s for %s", str(b["name"]), ownerFmt(sub), when), c.IP()); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": s["business_name"] + ": new catering order", "body": fmt.Sprintf("%s, %s for %s. Waiting for the deposit.", str(b["name"]), ownerFmt(sub), when), "tag": fmt.Sprintf("cat-%d", res.LastID), "url": "/catering"}, 0)
		link := c.PublicBase() + "/i/" + token
		if c.Slug() != "main" {
			link += "?l=" + c.Slug()
		}
		if emailEnabled() {
			_, _ = emailGuest(str(b["email"]), emailMsg{Kind: "catering-order", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "Your catering order", Message: fmt.Sprintf("Hi %s,\n\nThanks for your catering order for %s. Open the link to review it and pay the deposit to lock in your date.", growthSplitFirst(str(b["name"])), when), Link: link, Accent: s["accent"], Button: "Review and pay the deposit"})
		}
		c.Notify("invoices")
		return c.JSON(M{"link": link})
	}, a.orderLim())

	/* ===== auto-built schedule ===== */
	rt.staff("GET /schedule/auto", "manager", func(c *C) error {
		w := c.Q("week")
		if !ownerDateRx.MatchString(w) {
			t := c.ownerToday()
			n := (8 - dow(t)) % 7
			if n == 0 {
				n = 7
			}
			w = ownerAddDays(t, float64(n))
		}
		r, err := c.smartProposeSchedule(w)
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	rt.staff("POST /schedule/auto", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("shifts", valid.Array(valid.Ordered("userId", valid.Int(), "date", valid.String().Regex(ownerDateRE), "start", valid.String().Regex(`^\d{2}:\d{2}$`),
			"end", valid.String().Regex(`^\d{2}:\d{2}$`), "area", valid.String().Max(24).Nullable().Optional())).Min(1).Max(300)))
		if err != nil {
			return err
		}
		list := ownerList(b["shifts"])
		for _, x := range list {
			m := smartRow(x)
			if str(m["end"]) <= str(m["start"]) {
				continue
			}
			u, err := c.One(`SELECT 1 FROM users WHERE id = ? AND active = 1`, m["userId"])
			if err != nil {
				return err
			}
			if u == nil {
				continue
			}
			area := str(m["area"])
			if area == "" {
				area = "Auto"
			}
			if _, err := c.Run(`INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)`, m["userId"], str(m["date"])+" "+str(m["start"]), str(m["date"])+" "+str(m["end"]), area); err != nil {
				return err
			}
		}
		if err := c.Audit("schedule.auto", fmt.Sprintf("%d shifts", len(list))); err != nil {
			return err
		}
		c.Notify("shifts")
		return c.JSON(M{"ok": true, "added": len(list)})
	})

	/* ===== barcode stock counts ===== */
	rt.staff("GET /ingredients/by-barcode/{code}", "manager", func(c *C) error {
		code := smartBarcodeStrip.ReplaceAllString(c.Param("code"), "")
		if len(code) > 64 {
			code = code[:64]
		}
		g, err := c.One(`SELECT id, name, unit, stock, low, par FROM ingredients WHERE barcode = ? AND active = 1`, code)
		if err != nil {
			return err
		}
		if g == nil {
			return failX(404, "No ingredient has that barcode yet", M{"code": code})
		}
		return c.JSON(g)
	})
	rt.staff("PUT /ingredients/{id}/barcode", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("code", valid.String().Trim().Regex(`^[\w-]{3,64}$`).Nullable()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if truthy(b["code"]) {
			o, err := c.One(`SELECT name FROM ingredients WHERE barcode = ? AND id <> ?`, b["code"], id)
			if err != nil {
				return err
			}
			if o != nil {
				return conflict("That barcode is already on " + str(o["name"]))
			}
		}
		if _, err := c.Run(`UPDATE ingredients SET barcode = ? WHERE id = ?`, b["code"], id); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("GET /count-list", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, name, unit, stock, barcode FROM ingredients WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== cook timers ===== */
	rt.staff("PUT /menu/{id}/cook", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("minutes", valid.Int().Min(0).Max(240).Nullable()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE menu_items SET cook_minutes = ? WHERE id = ?`, b["minutes"], id); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("GET /cook-times", "staff", func(c *C) error {
		rows, err := c.All(`SELECT id, cook_minutes FROM menu_items WHERE cook_minutes IS NOT NULL`)
		if err != nil {
			return err
		}
		out := M{}
		for _, r := range rows {
			out[str(r["id"])] = r["cook_minutes"]
		}
		return c.JSON(out)
	})

	/* ===== supplier price comparison ===== */
	notePrice := func(c *C, ing, sup, cents any, source string) error {
		if !truthy(ing) || !truthy(sup) || cents == nil || !(f64(cents) >= 0) {
			return nil
		}
		_, err := c.Run(`INSERT INTO ingredient_prices (ingredient_id, supplier_id, cost_cents, source, at) VALUES (?,?,?,?, datetime('now')) ON CONFLICT(ingredient_id, supplier_id) DO UPDATE SET cost_cents = excluded.cost_cents, source = excluded.source, at = excluded.at`, ing, sup, f64(cents), source)
		return err
	}
	a.G["notePrice"] = func(c *C, args ...any) (any, error) {
		for len(args) < 3 {
			args = append(args, nil)
		}
		source := "delivery"
		if len(args) > 3 && truthy(args[3]) {
			source = str(args[3])
		}
		return nil, notePrice(c, args[0], args[1], args[2], source)
	}
	rt.staff("GET /price-compare", "manager", func(c *C) error {
		// learn from every received delivery
		recv, err := c.All(`SELECT l.ingredient_id, p.supplier_id, l.cost_cents, p.received_at FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id WHERE p.status = 'received' ORDER BY p.received_at`)
		if err != nil {
			return err
		}
		for _, r := range recv {
			cur, err := c.One(`SELECT at FROM ingredient_prices WHERE ingredient_id = ? AND supplier_id = ?`, r["ingredient_id"], r["supplier_id"])
			if err != nil {
				return err
			}
			if cur == nil || (r["received_at"] != nil && str(cur["at"]) < str(r["received_at"])) {
				if err := notePrice(c, r["ingredient_id"], r["supplier_id"], r["cost_cents"], "delivery"); err != nil {
					return err
				}
			}
		}
		usedRows, err := c.All(`SELECT ingredient_id, -SUM(delta) q FROM ingredient_moves WHERE delta < 0 AND at > datetime('now','-30 days') GROUP BY ingredient_id`)
		if err != nil {
			return err
		}
		used := map[int64]float64{}
		for _, r := range usedRows {
			used[i64(r["ingredient_id"])] = f64(r["q"])
		}
		ings, err := c.All(`SELECT id, name, unit, cost_cents, supplier_id FROM ingredients WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		sups, err := c.All(`SELECT id, name FROM suppliers WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		rows := []any{}
		possible := int64(0)
		for _, g := range ings {
			quotes, err := c.All(`SELECT ip.*, s.name supplier FROM ingredient_prices ip JOIN suppliers s ON s.id = ip.supplier_id WHERE ip.ingredient_id = ? AND s.active = 1 ORDER BY ip.cost_cents, ip.id`, g["id"])
			if err != nil {
				return err
			}
			var best, curQ store.Row
			if len(quotes) > 0 {
				best = quotes[0]
			}
			for _, q := range quotes {
				if g["supplier_id"] != nil && i64(q["supplier_id"]) == i64(g["supplier_id"]) {
					curQ = q
					break
				}
			}
			u := used[i64(g["id"])]
			save := int64(0)
			if best != nil && curQ != nil && (g["supplier_id"] == nil || i64(best["supplier_id"]) != i64(g["supplier_id"])) {
				save = roundJS((f64(curQ["cost_cents"]) - f64(best["cost_cents"])) * u)
			}
			qs := []any{}
			for _, q := range quotes {
				qs = append(qs, M{"supplierId": q["supplier_id"], "supplier": q["supplier"], "cents": q["cost_cents"], "source": q["source"], "at": q["at"]})
			}
			var bo any
			if best != nil {
				bo = M{"supplierId": best["supplier_id"], "supplier": best["supplier"], "cents": best["cost_cents"]}
			}
			if save > 0 {
				possible += save
			}
			rows = append(rows, M{"id": g["id"], "name": g["name"], "unit": g["unit"], "supplierId": g["supplier_id"], "quotes": qs, "best": bo, "monthlyUse": math.Round(u*10) / 10, "saveMonthCents": save})
		}
		return c.JSON(M{"rows": rows, "suppliers": sups, "possibleSaveCents": possible})
	})
	rt.staff("POST /price-compare/quote", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("ingredientId", valid.Int(), "supplierId", valid.Int(), "cents", valid.Number().Min(0).Max(1e6), "note", valid.String().Trim().Max(80).Optional()))
		if err != nil {
			return err
		}
		if err := notePrice(c, b["ingredientId"], b["supplierId"], b["cents"], "quote"); err != nil {
			return err
		}
		if err := c.Audit("price.quote", fmt.Sprintf("ing %d sup %d %s", i64(b["ingredientId"]), i64(b["supplierId"]), fmtJSNum(f64(b["cents"])))); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /price-compare/switch", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("ingredientId", valid.Int(), "supplierId", valid.Int()))
		if err != nil {
			return err
		}
		q, err := c.One(`SELECT cost_cents FROM ingredient_prices WHERE ingredient_id = ? AND supplier_id = ?`, b["ingredientId"], b["supplierId"])
		if err != nil {
			return err
		}
		var cost any
		if q != nil {
			cost = q["cost_cents"]
		}
		if _, err := c.Run(`UPDATE ingredients SET supplier_id = ?, cost_cents = COALESCE(?, cost_cents) WHERE id = ?`, b["supplierId"], cost, b["ingredientId"]); err != nil {
			return err
		}
		if err := c.Audit("price.switch", fmt.Sprintf("ing %d → sup %d", i64(b["ingredientId"]), i64(b["supplierId"]))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== supplier bills in the accounting export ===== */
	a.G["apJournal"] = func(c *C, args ...any) (any, error) {
		for len(args) < 2 {
			args = append(args, "")
		}
		return c.smartAPJournal(str(args[0]), str(args[1]))
	}

	/* ===== review themes ===== */
	rt.staff("GET /review-themes", "manager", func(c *C) error {
		d := ownerNum(c.Q("days"))
		if math.IsNaN(d) || d == 0 {
			d = 90
		}
		r, err := c.smartReviewThemes(math.Min(365, math.Max(7, d)))
		if err != nil {
			return err
		}
		return c.JSON(r)
	})

	/* ===== safe log (optional) ===== */
	safeOn := func(c *C) error {
		if c.S()["safe_log_enabled"] != "1" {
			return forbidden("The safe log is turned off. An owner can turn it on in Settings.")
		}
		return nil
	}
	rt.staff("GET /safe", "manager", func(c *C) error {
		if err := safeOn(c); err != nil {
			return err
		}
		rows, err := c.All(`SELECT l.*, u.name by_name, w.name witness_name FROM safe_log l JOIN users u ON u.id = l.user_id LEFT JOIN users w ON w.id = l.witness_id ORDER BY l.id DESC LIMIT 100`)
		if err != nil {
			return err
		}
		bal, err := c.smartSafeBalance()
		if err != nil {
			return err
		}
		bal["rows"], bal["needWitness"] = rows, c.S()["safe_two_person"] == "1"
		return c.JSON(bal)
	})
	rt.staff("POST /safe", "manager", func(c *C) error {
		if err := safeOn(c); err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("kind", valid.Enum("count", "drop", "to_bank", "adjust"), "amountCents", valid.Int().Min(-10_000_000).Max(10_000_000),
			"note", valid.String().Trim().Max(200).Optional(), "witnessPin", valid.String().Regex(`^\d{4,8}$`).Optional()))
		if err != nil {
			return err
		}
		kind, amt := str(b["kind"]), i64(b["amountCents"])
		if kind != "adjust" && amt < 0 {
			return bad("Enter a positive amount")
		}
		if kind == "adjust" && !truthy(b["note"]) {
			return bad("Say why you are adjusting the safe")
		}
		var witness *auth.User
		if c.S()["safe_two_person"] == "1" {
			ip := c.IP()
			if a.lockout.Blocked(ip) > 0 {
				return fail(429, "Too many wrong PINs. Wait a minute.")
			}
			if !truthy(b["witnessPin"]) {
				return bad("A second person needs to enter their PIN")
			}
			if witness, _, err = auth.FindUserByPin(c.Ctx, c.Tx, str(b["witnessPin"])); err != nil {
				return err
			}
			if witness == nil {
				a.lockout.Fail(ip)
				return forbidden("That witness PIN is not right")
			}
			a.lockout.Clear(ip)
			if witness.ID == c.U.ID {
				return bad("The witness has to be someone else")
			}
		}
		bal, err := c.smartSafeBalance()
		if err != nil {
			return err
		}
		exp := i64(bal["expectedCents"])
		var expected, wid any
		if kind == "count" {
			expected = exp
		}
		if witness != nil {
			wid = witness.ID
		}
		if _, err := c.Run(`INSERT INTO safe_log (kind, amount_cents, expected_cents, note, user_id, witness_id) VALUES (?,?,?,?,?,?)`, kind, amt, expected, orNil(b["note"]), c.U.ID, wid); err != nil {
			return err
		}
		if kind == "drop" {
			cs, err := c.One(`SELECT id FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1`)
			if err != nil {
				return err
			}
			if cs != nil {
				if _, err := c.Run(`INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id) VALUES (?, 'out', ?, ?, ?)`, cs["id"], amt, "Drop to safe", c.U.ID); err != nil {
					return err
				}
			}
		}
		diff := int64(0)
		if kind == "count" {
			diff = amt - exp
		}
		word := "short"
		if diff > 0 {
			word = "over"
		}
		absd := diff
		if absd < 0 {
			absd = -absd
		}
		if kind == "count" && absd >= 100 {
			wt := ""
			if witness != nil {
				wt = ", witnessed by " + witness.Name
			}
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": fmt.Sprintf("%s: safe is %s %s", c.S()["business_name"], word, ownerFmt(absd)), "body": fmt.Sprintf("%s counted %s, expected %s%s.", c.U.Name, ownerFmt(amt), ownerFmt(exp), wt), "tag": "safe", "url": "/safe"}, 0)
		}
		detail := ownerFmt(amt)
		if witness != nil {
			detail += " witness " + witness.Name
		}
		if diff != 0 {
			detail += fmt.Sprintf(" (%s %s)", word, ownerFmt(absd))
		}
		if err := c.Audit("safe."+kind, detail); err != nil {
			return err
		}
		c.Notify("safe")
		c.Notify("cash")
		return c.JSON(M{"ok": true, "diffCents": diff})
	})
}
