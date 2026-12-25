package server

// Port of server/src/team.js: promo codes, marketing campaigns, tip pooling + payouts, staffing forecast.

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerTeam) }

/* ---------- business-time helpers shared by team/people/timeclock (Node's ops.js dayBounds etc.) ---------- */

// teamDayBounds is ops.js dayBounds: UTC 'YYYY-MM-DD HH:MM:SS' bounds of a local business day
// (the offset is taken at noon of that day, as Node does).
func teamDayBounds(date, tz string) (string, string) {
	d, err := time.Parse("2006-01-02", date)
	if err != nil {
		return "", ""
	}
	noon := d.Add(12 * time.Hour)
	_, off := noon.In(loadTZ(tz)).Zone()
	start := d.Add(-time.Duration(off) * time.Second)
	end := start.Add(24 * time.Hour)
	f := "2006-01-02 15:04:05"
	return start.Format(f), end.Format(f)
}

func (c *C) teamTZ() string    { return c.S()["timezone"] }
func (c *C) teamToday() string { return localNow(c.teamTZ()).Date }

// teamMs is Date.parse(`${sql.replace(' ', 'T')}Z`) in milliseconds.
func teamMs(sql string) float64 {
	t, err := time.Parse("2006-01-02 15:04:05", strings.Replace(sql, "T", " ", 1))
	if err != nil {
		t2, err2 := time.Parse("2006-01-02 15:04", sql)
		if err2 != nil {
			return math.NaN()
		}
		t = t2
	}
	return float64(t.UnixMilli())
}

func teamR(x float64, places float64) float64 { return float64(roundJS(x*places)) / places }

var teamDateRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// teamJSNumber is JavaScript's Number(s) for settings ("" -> 0, junk -> NaN).
func teamJSNumber(s string) float64 {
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

// teamOr is `Number(x) || def`.
func teamOr(s string, def float64) float64 {
	f := teamJSNumber(s)
	if f == 0 || math.IsNaN(f) {
		return def
	}
	return f
}

/* ================= Promo codes ================= */

func (c *C) teamPromoDiscount(code string, subtotal int64) (M, error) {
	p, err := c.One(`SELECT * FROM promos WHERE lower(code) = lower(?)`, strings.TrimSpace(code))
	if err != nil {
		return nil, err
	}
	if p == nil || !truthy(p["active"]) {
		return nil, bad(fmt.Sprintf("Promo code %s isn't valid", code))
	}
	pc := str(p["code"])
	today := c.teamToday()
	if truthy(p["starts_on"]) && today < str(p["starts_on"]) {
		return nil, bad(fmt.Sprintf("Promo code %s starts %s", pc, str(p["starts_on"])))
	}
	if truthy(p["ends_on"]) && today > str(p["ends_on"]) {
		return nil, bad(fmt.Sprintf("Promo code %s has ended", pc))
	}
	if truthy(p["min_cents"]) && subtotal < i64(p["min_cents"]) {
		return nil, bad(fmt.Sprintf("Promo code %s needs an order of at least %s", pc, dollars(i64(p["min_cents"]))))
	}
	if truthy(p["max_uses"]) {
		n, err := c.N(`SELECT COUNT(*) n FROM orders WHERE lower(promo_code) = lower(?) AND status <> 'void'`, pc)
		if err != nil {
			return nil, err
		}
		if n >= i64(p["max_uses"]) {
			return nil, bad(fmt.Sprintf("Promo code %s has been fully used", pc))
		}
	}
	var cents int64
	if str(p["kind"]) == "pct" {
		cents = roundJS(float64(subtotal) * f64(p["value"]) / 100)
	} else {
		cents = i64(p["value"])
		if subtotal < cents {
			cents = subtotal
		}
	}
	return M{"code": pc, "cents": cents}, nil
}

func (c *C) teamPromoRow(p store.Row) (store.Row, error) {
	r, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(total_cents),0) sales, COALESCE(SUM(discount_cents),0) given FROM orders WHERE lower(promo_code) = lower(?) AND status <> 'void'`, p["code"])
	if err != nil {
		return nil, err
	}
	out := store.Row{}
	for k, v := range p {
		out[k] = v
	}
	out["uses"], out["salesCents"], out["discountCents"] = r["n"], r["sales"], r["given"]
	return out, nil
}

func (a *App) teamUnsubSig(id int64, slug string) string {
	m := hmac.New(sha256.New, a.sess.Secret)
	m.Write([]byte(fmt.Sprintf("unsub:%s:%d", slug, id)))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))[:22]
}

var teamAudienceSQL = map[string]string{
	"all":      "",
	"regulars": "AND visits >= 3",
	"lapsed":   "AND COALESCE(last_login_at, created_at) < datetime('now','-30 days')",
	"new":      "AND created_at >= datetime('now','-30 days')",
}

func (c *C) teamAudience(a string) ([]store.Row, error) {
	return c.All(`SELECT id, name, email FROM customers WHERE marketing_opt_in = 1 ` + teamAudienceSQL[a] + ` ORDER BY id`)
}

func (c *C) teamCampaignRow(cr store.Row) (store.Row, error) {
	out := store.Row{}
	for k, v := range cr {
		out[k] = v
	}
	out["promo"] = nil
	if truthy(cr["promo_id"]) {
		p, err := c.One(`SELECT * FROM promos WHERE id = ?`, cr["promo_id"])
		if err != nil {
			return nil, err
		}
		if p != nil {
			pr, err := c.teamPromoRow(p)
			if err != nil {
				return nil, err
			}
			out["promo"] = pr
		}
	}
	return out, nil
}

/* ================= Tip pool ================= */

func (c *C) teamTipPool(from, to string) (M, error) {
	a, _ := teamDayBounds(from, c.teamTZ())
	_, z2 := teamDayBounds(to, c.teamTZ())
	tips, err := c.Get(`SELECT COALESCE(SUM(tip_cents),0) c, COUNT(*) n FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void' AND tip_cents > 0`, a, z2)
	if err != nil {
		return nil, err
	}
	s := c.S()
	now := store.Now()
	rows, err := c.All(`SELECT s.user_id, s.clock_in, s.clock_out, s.break_minutes, u.name, u.role, u.tip_points FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in < ? AND COALESCE(s.clock_out, ?) > ? ORDER BY s.id`, z2, now, a)
	if err != nil {
		return nil, err
	}
	type person struct {
		userID        int64
		name, role    string
		points, hours float64
		cents         int64
	}
	by := map[int64]*person{}
	var order []*person
	for _, r := range rows {
		if s["tip_pool_managers"] != "1" && str(r["role"]) != "staff" {
			continue
		}
		st := str(r["clock_in"])
		if st < a {
			st = a
		}
		en := str(r["clock_out"])
		if en == "" {
			en = now
		}
		if en > z2 {
			en = z2
		}
		hrs := math.Max(0, (teamMs(en)-teamMs(st))/3600000-f64(r["break_minutes"])/60)
		uid := i64(r["user_id"])
		p := by[uid]
		if p == nil {
			p = &person{userID: uid, name: str(r["name"]), role: str(r["role"]), points: f64(r["tip_points"])}
			by[uid] = p
			order = append(order, p)
		}
		p.hours += hrs
	}
	var people []*person
	for _, p := range order {
		if p.hours > 0.01 {
			people = append(people, p)
		}
	}
	weight := 0.0
	for _, p := range people {
		weight += p.hours * p.points
	}
	if weight == 0 {
		weight = 1
	}
	total := i64(tips["c"])
	left := total
	sort.SliceStable(people, func(i, j int) bool { return people[i].hours*people[i].points > people[j].hours*people[j].points })
	out := []M{}
	for i, p := range people {
		p.hours = teamR(p.hours, 100)
		if i == len(people)-1 {
			p.cents = left
		} else {
			p.cents = int64(math.Floor(float64(total) * (p.hours * p.points) / weight))
		}
		left -= p.cents
		var per int64
		if p.hours != 0 {
			per = roundJS(float64(p.cents) / p.hours)
		}
		out = append(out, M{"userId": p.userID, "name": p.name, "role": p.role, "points": p.points, "hours": p.hours, "cents": p.cents, "perHourCents": per})
	}
	return M{"from": from, "to": to, "tipsCents": total, "tippedOrders": tips["n"], "people": out}, nil
}

/* ================= Staffing forecast: weather ================= */

type teamWeather struct {
	Place    string
	Days     map[string]teamWeatherDay
	PastRain map[string]any
}
type teamWeatherDay struct{ Code, MaxC, RainPct, RainMm any }

var teamWeatherCache = struct {
	sync.Mutex
	m map[string]teamWeatherHit
}{m: map[string]teamWeatherHit{}}

type teamWeatherHit struct {
	at time.Time
	v  *teamWeather
}

func teamGetJSON(u string, out any) error {
	cl := &http.Client{Timeout: 6 * time.Second}
	r, err := cl.Get(u)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode < 200 || r.StatusCode > 299 {
		return fmt.Errorf("weather %d", r.StatusCode)
	}
	return json.NewDecoder(r.Body).Decode(out)
}

type teamDaily struct {
	Daily struct {
		Time    []string `json:"time"`
		Code    []any    `json:"weather_code"`
		MaxC    []any    `json:"temperature_2m_max"`
		RainPct []any    `json:"precipitation_probability_max"`
		RainSum []any    `json:"precipitation_sum"`
	} `json:"daily"`
}

func teamAt(a []any, i int) any {
	if i < len(a) {
		return a[i]
	}
	return nil
}

func (c *C) teamWeatherFor(city string) *teamWeather {
	if city == "" {
		return nil
	}
	key := c.Slug() + ":" + city
	teamWeatherCache.Lock()
	hit, ok := teamWeatherCache.m[key]
	teamWeatherCache.Unlock()
	if ok && time.Since(hit.at) < time.Hour {
		return hit.v
	}
	v, err := func() (*teamWeather, error) {
		var g struct {
			Results []struct {
				Name      string  `json:"name"`
				Admin1    string  `json:"admin1"`
				Latitude  float64 `json:"latitude"`
				Longitude float64 `json:"longitude"`
			} `json:"results"`
		}
		if err := teamGetJSON("https://geocoding-api.open-meteo.com/v1/search?count=1&name="+url.QueryEscape(strings.TrimSpace(strings.Split(city, ",")[0])), &g); err != nil {
			return nil, err
		}
		if len(g.Results) == 0 {
			return nil, fmt.Errorf("place not found")
		}
		pl := g.Results[0]
		la, lo := fmtJSNum(pl.Latitude), fmtJSNum(pl.Longitude)
		end := c.teamToday()
		start := addDays(end, -56)
		tz := url.QueryEscape(c.teamTZ())
		var fc, past teamDaily
		var wg sync.WaitGroup
		var ferr, perr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			ferr = teamGetJSON("https://api.open-meteo.com/v1/forecast?latitude="+la+"&longitude="+lo+"&daily=weather_code,temperature_2m_max,precipitation_probability_max,precipitation_sum&timezone="+tz+"&forecast_days=7", &fc)
		}()
		go func() {
			defer wg.Done()
			perr = teamGetJSON("https://archive-api.open-meteo.com/v1/archive?latitude="+la+"&longitude="+lo+"&start_date="+start+"&end_date="+addDays(end, -2)+"&daily=precipitation_sum&timezone="+tz, &past)
		}()
		wg.Wait()
		if ferr != nil {
			return nil, ferr
		}
		w := &teamWeather{Place: pl.Name, Days: map[string]teamWeatherDay{}, PastRain: map[string]any{}}
		if pl.Admin1 != "" {
			w.Place += ", " + pl.Admin1
		}
		for i, d := range fc.Daily.Time {
			w.Days[d] = teamWeatherDay{teamAt(fc.Daily.Code, i), teamAt(fc.Daily.MaxC, i), teamAt(fc.Daily.RainPct, i), teamAt(fc.Daily.RainSum, i)}
		}
		if perr == nil {
			for i, d := range past.Daily.Time {
				w.PastRain[d] = teamAt(past.Daily.RainSum, i)
			}
		}
		return w, nil
	}()
	teamWeatherCache.Lock()
	if err != nil {
		teamWeatherCache.m[key] = teamWeatherHit{time.Now().Add(-50 * time.Minute), nil}
		v = nil
	} else {
		teamWeatherCache.m[key] = teamWeatherHit{time.Now(), v}
	}
	teamWeatherCache.Unlock()
	return v
}

func teamSky(code any) string {
	if code == nil {
		return ""
	}
	n := f64(code)
	switch {
	case n == 0:
		return "Clear"
	case n <= 3:
		return "Partly cloudy"
	case n <= 48:
		return "Fog"
	case n <= 67:
		return "Rain"
	case n <= 77:
		return "Snow"
	case n <= 82:
		return "Showers"
	}
	return "Storms"
}

// teamGE is JS `x >= n` where x may be null (null >= n is 0 >= n).
func teamGE(x any, n float64) bool { return f64(x) >= n }

/* ================= routes ================= */

func (a *App) registerTeam(rt *router) {
	a.G["promoDiscount"] = func(c *C, args ...any) (any, error) {
		return c.teamPromoDiscount(str(args[0]), i64(args[1]))
	}

	ymd := func() *valid.StringS { return valid.String().Regex(`^\d{4}-\d{2}-\d{2}$`) }
	promoSchema := valid.Ordered(
		"code", valid.String().Trim().Upper().RegexMsg(`^[A-Z0-9-]{3,20}$`, "Codes are 3 to 20 letters, numbers or dashes"),
		"kind", valid.Enum("pct", "amount"),
		"value", valid.Coerce().Int().Min(1).Max(100000),
		"min_cents", valid.Coerce().Int().Min(0).Max(1000000).Default(0),
		"starts_on", ymd().Nullable().Optional(),
		"ends_on", ymd().Nullable().Optional(),
		"max_uses", valid.Coerce().Int().Min(1).Max(100000).Nullable().Optional(),
		"note", valid.String().Trim().Max(80).Optional(),
	)
	const pctMsg = "input: A percent off must be 100 or less"

	rt.staff("GET /promos", "manager", func(c *C) error {
		rows, err := c.All(`SELECT * FROM promos ORDER BY active DESC, id DESC`)
		if err != nil {
			return err
		}
		out := []store.Row{}
		for _, p := range rows {
			r, err := c.teamPromoRow(p)
			if err != nil {
				return err
			}
			out = append(out, r)
		}
		return c.JSON(out)
	})
	rt.staff("POST /promos", "manager", func(c *C) error {
		b, verr := valid.Obj(promoSchema, c.Raw())
		if verr != nil {
			// zod still runs the object refine when only field checks failed
			raw, _ := c.Raw().(map[string]any)
			if raw != nil && raw["kind"] == "pct" {
				if v, ok := raw["value"].(float64); ok && v > 100 && v <= 100000 && v == math.Trunc(v) {
					return bad(verr.Error() + "; " + pctMsg)
				}
			}
			return bad(verr.Error())
		}
		if str(b["kind"]) == "pct" && i64(b["value"]) > 100 {
			return bad(pctMsg)
		}
		code := str(b["code"])
		if n, err := c.N(`SELECT COUNT(*) FROM promos WHERE lower(code) = lower(?)`, code); err != nil {
			return err
		} else if n > 0 {
			return conflict("That code already exists")
		}
		res, err := c.Run(`INSERT INTO promos (code, kind, value, min_cents, starts_on, ends_on, max_uses, note) VALUES (?,?,?,?,?,?,?,?)`,
			code, b["kind"], b["value"], b["min_cents"], orNil(b["starts_on"]), orNil(b["ends_on"]), orNil(b["max_uses"]), orNil(b["note"]))
		if err != nil {
			return err
		}
		off := dollars(i64(b["value"]))
		if str(b["kind"]) == "pct" {
			off = fmt.Sprintf("%d%%", i64(b["value"]))
		}
		if err := c.Audit("promo.create", fmt.Sprintf("%s: %s off", code, off)); err != nil {
			return err
		}
		c.Notify("promos")
		p, err := c.Get(`SELECT * FROM promos WHERE id = ?`, res.LastID)
		if err != nil {
			return err
		}
		r, err := c.teamPromoRow(p)
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	rt.staff("POST /promos/{id}/active", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"active": valid.Bool()}))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		on := b["active"].(bool)
		if _, err := c.Run(`UPDATE promos SET active = ? WHERE id = ?`, on, id); err != nil {
			return err
		}
		act := "promo.off"
		if on {
			act = "promo.on"
		}
		if err := c.Audit(act, "#"+c.Param("id")); err != nil {
			return err
		}
		c.Notify("promos")
		return c.OK()
	})
	rt.pub("GET /api/public/promo", func(c *C) error {
		code := c.Q("code")
		if r := []rune(code); len(r) > 30 {
			code = string(r[:30])
		}
		sub := teamJSNumber(c.Q("subtotal"))
		if math.IsNaN(sub) || sub < 0 {
			sub = 0
		}
		p, err := c.teamPromoDiscount(code, int64(sub))
		if err != nil {
			var he *HTTPError
			if e, ok := err.(*HTTPError); ok {
				he = e
			}
			if he == nil {
				return err
			}
			return c.JSON(M{"ok": false, "error": he.Msg})
		}
		return c.JSON(M{"ok": true, "code": p["code"], "cents": p["cents"]})
	}, a.publicLim())

	/* ===== customers who said yes to offers ===== */
	rt.pub("GET /api/c/marketing", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		v, err := c.Val(`SELECT marketing_opt_in m FROM customers WHERE id = ?`, cu.ID)
		if err != nil {
			return err
		}
		return c.JSON(M{"optIn": truthy(v)})
	})
	rt.pub("PUT /api/c/marketing", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Object(map[string]valid.Schema{"optIn": valid.Bool()}))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE customers SET marketing_opt_in = ? WHERE id = ?`, b["optIn"], cu.ID); err != nil {
			return err
		}
		return c.JSON(M{"optIn": b["optIn"]})
	})
	rt.pub("GET /api/unsub/{slug}/{id}/{sig}", func(c *C) error {
		idf := teamJSNumber(c.Param("id"))
		if c.Param("id") == "" {
			idf = math.NaN()
		}
		sig := c.Param("sig")
		for len(sig) < 22 {
			sig += " "
		}
		sig = sig[:22]
		ok := c.Param("slug") == c.Slug() && !math.IsNaN(idf) && idf == math.Trunc(idf) &&
			subtle.ConstantTimeCompare([]byte(a.teamUnsubSig(int64(idf), c.Slug())), []byte(sig)) == 1
		if ok {
			if _, err := c.Run(`UPDATE customers SET marketing_opt_in = 0 WHERE id = ?`, int64(idf)); err != nil {
				return err
			}
		}
		h, p := "That link has expired", "Turn offers off from your account page instead."
		if ok {
			name := strings.NewReplacer("<", "", ">", "", "&", "").Replace(c.S()["business_name"])
			h, p = "You're unsubscribed", "You won't get offers from "+name+" anymore. Booking reminders and buzzes still work."
		}
		c.W.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = c.W.Write([]byte(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#111318;color:#eee;display:grid;place-items:center;min-height:90vh;text-align:center"><div><h2>` + h + `</h2><p>` + p + `</p></div></body>`))
		return nil
	})

	/* ===== campaigns ===== */
	rt.staff("GET /campaigns", "manager", func(c *C) error {
		counts := M{}
		for k := range teamAudienceSQL {
			r, err := c.teamAudience(k)
			if err != nil {
				return err
			}
			counts[k] = len(r)
		}
		total, err := c.N(`SELECT COUNT(*) n FROM customers`)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT * FROM campaigns ORDER BY id DESC LIMIT 50`)
		if err != nil {
			return err
		}
		list := []store.Row{}
		for _, r := range rows {
			x, err := c.teamCampaignRow(r)
			if err != nil {
				return err
			}
			list = append(list, x)
		}
		return c.JSON(M{"campaigns": list, "audiences": counts, "customers": total, "emailEnabled": emailEnabled()})
	})
	rt.staff("POST /campaigns", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(
			"title", valid.String().Trim().Min(1).Max(60),
			"message", valid.String().Trim().Min(1).Max(240),
			"audience", valid.Enum("all", "regulars", "lapsed", "new"),
			"promoId", valid.Int().Positive().Nullable().Optional(),
			"link", valid.Enum("order", "account", "gift").Default("order"),
			"email", valid.Bool().Default(true),
		))
		if err != nil {
			return err
		}
		var promo store.Row
		if truthy(b["promoId"]) {
			if promo, err = c.One(`SELECT * FROM promos WHERE id = ? AND active = 1`, b["promoId"]); err != nil {
				return err
			}
			if promo == nil {
				return bad("That promo code is turned off")
			}
		}
		people, err := c.teamAudience(str(b["audience"]))
		if err != nil {
			return err
		}
		if len(people) == 0 {
			return bad("Nobody in that group has said yes to offers yet")
		}
		recent, err := c.N(`SELECT COUNT(*) FROM campaigns WHERE sent_at > datetime('now','-12 hours')`)
		if err != nil {
			return err
		}
		if recent > 0 && c.R.Header.Get("X-Confirm-Repeat") != "1" {
			return fail(http.StatusTooManyRequests, "A campaign went out in the last 12 hours. Wait a bit so customers do not get too many messages.")
		}
		var promoID any
		if promo != nil {
			promoID = promo["id"]
		}
		link := str(b["link"])
		res, err := c.Run(`INSERT INTO campaigns (title, message, audience, promo_id, link, created_by) VALUES (?,?,?,?,?,?)`, b["title"], b["message"], b["audience"], promoID, link, c.U.ID)
		if err != nil {
			return err
		}
		id := res.LastID
		s := c.S()
		base := c.PublicBase()
		slug := c.Slug()
		path, button := "/account", "Book now"
		if link == "order" {
			path, button = "/order", "Order now"
		} else if link == "gift" {
			path, button = "/gift", "Buy a gift card"
		}
		var q []string
		if slug != "main" {
			q = append(q, "l="+url.QueryEscape(slug))
		}
		if promo != nil && link == "order" {
			q = append(q, "promo="+url.QueryEscape(str(promo["code"])))
		}
		u := path
		if len(q) > 0 {
			u += "?" + strings.Join(q, "&")
		}
		body := str(b["message"])
		if promo != nil {
			body = fmt.Sprintf("%s Use code %s.", body, str(promo["code"]))
		}
		pushed, emailed := 0, 0
		reached := map[int64]bool{}
		for _, cu := range people {
			cid := i64(cu["id"])
			if r := a.pushToCustomer(c.Ctx, c.Tx, cid, M{"title": s["business_name"] + ": " + str(b["title"]), "body": body, "tag": fmt.Sprintf("campaign-%d", id), "url": u}); r.Sent > 0 {
				pushed++
				reached[cid] = true
			}
			if b["email"] == true && emailEnabled() {
				sent, err := emailGuest(str(cu["email"]), emailMsg{Kind: "campaign", Slug: c.Slug(), BusinessName: s["business_name"], Subject: str(b["title"]), Message: body, Link: base + u, Accent: s["accent"], Button: button,
					Unsubscribe: fmt.Sprintf("%s/api/unsub/%s/%d/%s?l=%s", base, slug, cid, a.teamUnsubSig(cid, slug), slug)})
				if sent && err == nil {
					emailed++
					reached[cid] = true
				}
			}
		}
		if _, err := c.Run(`UPDATE campaigns SET sent_at = ?, pushed = ?, emailed = ?, reached = ? WHERE id = ?`, store.Now(), pushed, emailed, len(reached), id); err != nil {
			return err
		}
		if err := c.Audit("campaign.send", fmt.Sprintf(`"%s" to %s: %d of %d reached`, str(b["title"]), str(b["audience"]), len(reached), len(people))); err != nil {
			return err
		}
		row, err := c.Get(`SELECT * FROM campaigns WHERE id = ?`, id)
		if err != nil {
			return err
		}
		out, err := c.teamCampaignRow(row)
		if err != nil {
			return err
		}
		return c.JSON(out)
	})

	/* ===== tip pool ===== */
	rt.staff("GET /tips", "manager", func(c *C) error {
		lastV, err := c.Val(`SELECT MAX(period_to) d FROM tip_payouts`)
		if err != nil {
			return err
		}
		last := str(lastV)
		from := c.Q("from")
		if !teamDateRE.MatchString(from) {
			if last != "" {
				from = addDays(last, 1)
			} else {
				from = addDays(c.teamToday(), -13)
			}
		}
		to := c.Q("to")
		if !teamDateRE.MatchString(to) {
			to = c.teamToday()
		}
		if to < from {
			return bad("The end date is before the start date")
		}
		team, err := c.All(`SELECT id, name, role, tip_points FROM users WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		history, err := c.All(`SELECT p.period_from, p.period_to, MAX(p.paid_at) paid_at, SUM(p.cents) cents, COUNT(*) people, MAX(u.name) paid_by_name, MAX(p.method) method FROM tip_payouts p LEFT JOIN users u ON u.id = p.paid_by GROUP BY p.period_from, p.period_to ORDER BY p.period_to DESC LIMIT 20`)
		if err != nil {
			return err
		}
		pool, err := c.teamTipPool(from, to)
		if err != nil {
			return err
		}
		pool["lastPaidThrough"] = lastV
		pool["team"], pool["history"] = team, history
		pool["includeManagers"] = c.S()["tip_pool_managers"] == "1"
		return c.JSON(pool)
	})
	rt.staff("PUT /tips/points", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("userId", valid.Int().Positive(), "points", valid.Number().Min(0).Max(10)))
		if err != nil {
			return err
		}
		if c.U.Role != "owner" {
			if acc, err := accountantIs(c.Ctx, c.Tx, b["userId"]); err != nil {
				return err
			} else if acc {
				return forbidden(accountantOnlyOwner)
			}
		}
		if _, err := c.Run(`UPDATE users SET tip_points = ? WHERE id = ?`, f64(b["points"]), b["userId"]); err != nil {
			return err
		}
		if err := c.Audit("tips.points", fmt.Sprintf("user %d → %s", i64(b["userId"]), fmtJSNum(f64(b["points"])))); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /tips/payout", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("from", ymd(), "to", ymd(), "method", valid.Enum("payroll", "cash")))
		if err != nil {
			return err
		}
		from, to, method := str(b["from"]), str(b["to"]), str(b["method"])
		if to > c.teamToday() {
			return bad("You can only pay out days that have started")
		}
		clash, err := c.One(`SELECT period_from, period_to FROM tip_payouts WHERE period_from <= ? AND period_to >= ? LIMIT 1`, to, from)
		if err != nil {
			return err
		}
		if clash != nil {
			return conflict(fmt.Sprintf("Tips from %s to %s were already paid out. Pick days after %s.", str(clash["period_from"]), str(clash["period_to"]), str(clash["period_to"])))
		}
		pool, err := c.teamTipPool(from, to)
		if err != nil {
			return err
		}
		people := pool["people"].([]M)
		tipsC := i64(pool["tipsCents"])
		if tipsC == 0 || len(people) == 0 {
			return bad("There are no tips or hours to pay out for those days")
		}
		for _, p := range people {
			if _, err := c.Run(`INSERT INTO tip_payouts (period_from, period_to, user_id, hours, points, cents, method, paid_by) VALUES (?,?,?,?,?,?,?,?)`, from, to, p["userId"], p["hours"], p["points"], p["cents"], method, c.U.ID); err != nil {
				return err
			}
		}
		if method == "cash" {
			cs, err := c.One(`SELECT id FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1`)
			if err != nil {
				return err
			}
			if cs != nil {
				if _, err := c.Run(`INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id) VALUES (?, 'out', ?, ?, ?)`, cs["id"], tipsC, fmt.Sprintf("Tip payout %s to %s", from, to), c.U.ID); err != nil {
					return err
				}
			}
		}
		if err := c.Audit("tips.payout", fmt.Sprintf("%s..%s: %s to %d people (%s)", from, to, dollars(tipsC), len(people), method)); err != nil {
			return err
		}
		c.Notify("cash")
		c.Notify("shifts")
		return c.JSON(pool)
	})
	rt.staff("GET /tips/mine", "staff", func(c *C) error {
		rows, err := c.All(`SELECT period_from, period_to, hours, cents, method, paid_at FROM tip_payouts WHERE user_id = ? ORDER BY period_to DESC LIMIT 12`, c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})

	/* ===== staffing forecast ===== */
	rt.staff("GET /forecast", "manager", func(c *C) error {
		s := c.S()
		tz := c.teamTZ()
		loc := loadTZ(tz)
		today := c.teamToday()
		histFrom := addDays(today, -56)
		hs, _ := teamDayBounds(histFrom, tz)
		orders, err := c.All(`SELECT paid_at, total_cents - tip_cents AS c FROM orders WHERE paid_at >= ? AND status <> 'void' ORDER BY id`, hs)
		if err != nil {
			return err
		}
		type cn struct{ c, n float64 }
		byDayHour := map[string]*cn{}
		dayTotals := map[string]float64{}
		var daysSeen []string
		for _, o := range orders {
			t, err := time.Parse("2006-01-02 15:04:05", str(o["paid_at"]))
			if err != nil {
				continue
			}
			lt := t.In(loc)
			date := lt.Format("2006-01-02")
			if date >= today {
				continue
			}
			k := fmt.Sprintf("%s|%d", date, lt.Hour())
			cur := byDayHour[k]
			if cur == nil {
				cur = &cn{}
				byDayHour[k] = cur
			}
			cur.c += f64(o["c"])
			cur.n++
			if _, ok := dayTotals[date]; !ok {
				daysSeen = append(daysSeen, date)
			}
			dayTotals[date] += f64(o["c"])
		}
		weeksOf := func(d int) float64 {
			n := 0
			for i := 0; i < 8; i++ {
				if addDays(today, -7*(i+1)-((dow(today)-d+7)%7)) >= histFrom {
					n++
				}
			}
			if n < 1 {
				n = 1
			}
			return float64(n)
		}
		weather := c.teamWeatherFor(s["forecast_city"])
		rainEffect := teamJSNumber(s["forecast_rain_pct"]) / 100
		rainLearned := false
		if weather != nil && len(daysSeen) >= 14 {
			var avgDow [7]float64
			for d := 0; d < 7; d++ {
				sum, n := 0.0, 0
				for _, x := range daysSeen {
					if dow(x) == d {
						sum += dayTotals[x]
						n++
					}
				}
				if n > 0 {
					avgDow[d] = sum / float64(n)
				}
			}
			var ratios []float64
			for _, d := range daysSeen {
				if f64(weather.PastRain[d]) >= 2 && avgDow[dow(d)] > 0 {
					ratios = append(ratios, dayTotals[d]/avgDow[dow(d)])
				}
			}
			if len(ratios) >= 3 {
				sum := 0.0
				for _, r := range ratios {
					sum += r
				}
				rainEffect = math.Max(-0.6, math.Min(0.6, sum/float64(len(ratios))-1))
				rainLearned = true
			}
		}
		perStaff := math.Max(1000, teamOr(s["staff_sales_per_hour_cents"], 15000))
		minStaff := math.Max(0, teamOr(s["staff_min"], 1))
		// From the day before: a shift that ends after midnight also covers the early hours of the next day.
		sched, err := c.All(`SELECT start_local, end_local FROM schedule WHERE substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ?`, addDays(today, -1), addDays(today, 6))
		if err != nil {
			return err
		}
		days := []M{}
		for i := 0; i < 7; i++ {
			date := addDays(today, i)
			n := weeksOf(dow(date))
			var w *teamWeatherDay
			if weather != nil {
				if x, ok := weather.Days[date]; ok {
					w = &x
				}
			}
			rainy := w != nil && (teamGE(w.RainPct, 60) || teamGE(w.RainMm, 2))
			factor := 1.0
			if rainy {
				factor = 1 + rainEffect
			}
			hours := []M{}
			var daySales, peak, staffH, schedH int64
			short, over := []int{}, []int{}
			for hr := 0; hr < 24; hr++ {
				cc, cnt := 0.0, 0.0
				for k := 1; k <= 8; k++ {
					d := addDays(date, -7*k)
					if d < histFrom {
						break
					}
					if v := byDayHour[fmt.Sprintf("%s|%d", d, hr)]; v != nil {
						cc += v.c
						cnt += v.n
					}
				}
				sales := roundJS((cc / n) * factor)
				ordersN := teamR((cnt/n)*factor, 10)
				hh := fmt.Sprintf("%02d", hr)
				var onSched int64
				for _, x := range sched {
					sl, el := str(x["start_local"]), str(x["end_local"])
					night := teamSlice(el, 11, 16) <= teamSlice(sl, 11, 16)
					if (strings.HasPrefix(sl, date) && teamSlice(sl, 11, 13) <= hh && (night || teamSlice(el, 11, 16) > hh+":00")) ||
						(strings.HasPrefix(sl, addDays(date, -1)) && night && teamSlice(el, 11, 16) > hh+":00") {
						onSched++
					}
				}
				if sales == 0 && onSched == 0 {
					continue
				}
				var need int64
				if sales != 0 {
					need = int64(math.Max(minStaff, math.Ceil(float64(sales)/perStaff)))
				}
				gap := onSched - need
				hours = append(hours, M{"hour": hr, "salesCents": sales, "orders": ordersN, "need": need, "scheduled": onSched, "gap": gap})
				daySales += sales
				if need > peak {
					peak = need
				}
				staffH += need
				schedH += onSched
				if gap < 0 {
					short = append(short, hr)
				}
				if gap > 1 {
					over = append(over, hr)
				}
			}
			var wo any
			if w != nil {
				wo = M{"sky": teamSky(w.Code), "maxC": w.MaxC, "rainPct": w.RainPct, "rainy": rainy}
			}
			days = append(days, M{"date": date, "salesCents": daySales, "peakNeed": peak, "staffHours": staffH, "schedHours": schedH, "short": short, "over": over, "weather": wo, "hours": hours})
		}
		var place any
		if weather != nil {
			place = weather.Place
		}
		return c.JSON(M{"days": days, "historyDays": len(daysSeen), "weatherPlace": place, "weatherOn": s["forecast_city"] != "", "weatherReached": weather != nil,
			"rainEffectPct": roundJS(rainEffect * 100), "rainLearned": rainLearned, "perStaffCents": perStaff, "minStaff": minStaff})
	})
}

// teamSlice is JS str.slice(a, b) on ASCII text.
func teamSlice(s string, a, b int) string {
	if a > len(s) {
		return ""
	}
	if b > len(s) {
		b = len(s)
	}
	return s[a:b]
}
