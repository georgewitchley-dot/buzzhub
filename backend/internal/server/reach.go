package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of reach.js: allergens and diets, translated menus, accounting export, link hub with
// source tracking (and the server-rendered tags on /go).

func init() { modules = append(modules, (*App).registerReach) }

var reachAllergens = []string{"milk", "eggs", "fish", "shellfish", "tree nuts", "peanuts", "wheat", "soy", "sesame"}
var reachDiets = []string{"vegetarian", "vegan", "gluten free", "halal", "kosher", "spicy"}
var reachSources = []string{"instagram", "facebook", "tiktok", "google", "x", "website", "qr", "email", "other"}

var reachAcctDefault = [][2]string{{"sales", "Sales"}, {"tax", "Sales Tax Payable"}, {"tips", "Tips Payable"}, {"gift", "Gift Card Liability"}, {"delivery", "Delivery Income"},
	{"memberships", "Membership Income"}, {"catering", "Catering Income"}, {"deposits", "Customer Deposits"}, {"refunds", "Refunds"}, {"funds", "Undeposited Funds"}}

func reachMoney(c int64) string { return fmt.Sprintf("%.2f", float64(c)/100) }

var reachNumLead = regexp.MustCompile(`^-?\d`)

func reachCSV(rows [][]any) string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		cells := make([]string, 0, len(r))
		for _, v := range r {
			s := backJSStr(v)
			switch {
			case backCSVLead.MatchString(s) && !reachNumLead.MatchString(s):
				s = "'" + s
			case backCSVQuote.MatchString(s):
				s = `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
			}
			cells = append(cells, s)
		}
		out = append(out, strings.Join(cells, ","))
	}
	return strings.Join(out, "\n")
}

// reachDailyBooks is dailyBooks(from, to): one summary per local day.
func (c *C) reachDailyBooks(from, to string) ([]M, error) {
	d, _, err := c.reachDailyBooksOrd(from, to)
	return d, err
}

// reachDailyBooksOrd also returns each day's byMethod keys in JS insertion order.
func (c *C) reachDailyBooksOrd(from, to string) ([]M, [][]string, error) {
	tz := c.S()["timezone"]
	out := []M{}
	orders := [][]string{}
	for d := from; d <= to; d = addDays(d, 1) {
		start, end := backDayBounds(d, tz)
		o, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents),0) sub, COALESCE(SUM(discount_cents),0) disc, COALESCE(SUM(tax_cents),0) tax, COALESCE(SUM(fee_cents),0) fee,
      COALESCE(SUM(tip_cents),0) tip, COALESCE(SUM(gift_cents),0) gift FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
		if err != nil {
			return nil, nil, err
		}
		by := M{}
		keys := []string{}
		addM := func(k string, v int64) {
			if _, ok := by[k]; !ok {
				keys = append(keys, k)
			}
			by[k] = i64(by[k]) + v
		}
		rows, err := c.All(`SELECT payment_method m, subtotal_cents - discount_cents + tax_cents + COALESCE(fee_cents,0) + tip_cents - COALESCE(gift_cents,0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'`, start, end)
		if err != nil {
			return nil, nil, err
		}
		for _, r := range rows {
			m := str(r["m"])
			if m == "" {
				m = "other"
			}
			k := strings.Split(m, "+")[0]
			if k == "" {
				k = "other"
			}
			addM(k, i64(r["c"]))
		}
		extra, err := c.All(`SELECT kind, method, COALESCE(provider,'') provider, amount_cents + tip_cents c FROM payments WHERE status = 'paid' AND kind IN ('giftcard','membership','invoice','deposit') AND paid_at >= ? AND paid_at < ?`, start, end)
		if err != nil {
			return nil, nil, err
		}
		giftSold, err := c.Val(`SELECT COALESCE(SUM(delta_cents),0) c FROM gift_txns WHERE delta_cents > 0 AND at >= ? AND at < ?`, start, end)
		if err != nil {
			return nil, nil, err
		}
		sum := func(k string) int64 {
			t := int64(0)
			for _, x := range extra {
				if str(x["kind"]) == k {
					t += i64(x["c"])
				}
			}
			return t
		}
		for _, x := range extra {
			if str(x["kind"]) == "giftcard" {
				continue
			}
			p := str(x["provider"])
			k := str(x["method"])
			if strings.HasPrefix(p, "manual:") {
				k = p[7:]
			} else if k == "" {
				k = "card"
			}
			addM(k, i64(x["c"]))
		}
		gs, err := c.All(`SELECT method, SUM(delta_cents) c FROM gift_txns WHERE delta_cents > 0 AND order_id IS NULL AND at >= ? AND at < ? GROUP BY method`, start, end)
		if err != nil {
			return nil, nil, err
		}
		for _, g := range gs {
			k := str(g["method"])
			if k == "" {
				k = "card"
			}
			addM(k, i64(g["c"]))
		}
		refunds, err := c.Val(`SELECT COALESCE(SUM(amount_cents),0) c FROM refunds WHERE at >= ? AND at < ?`, start, end)
		if err != nil {
			return nil, nil, err
		}
		out = append(out, M{"date": d, "orders": i64(o["n"]), "grossCents": i64(o["sub"]), "discountCents": i64(o["disc"]), "netCents": i64(o["sub"]) - i64(o["disc"]),
			"taxCents": i64(o["tax"]), "deliveryCents": i64(o["fee"]), "tipsCents": i64(o["tip"]), "giftRedeemedCents": i64(o["gift"]), "giftSoldCents": i64(giftSold),
			"membershipCents": sum("membership"), "invoiceCents": sum("invoice"), "depositCents": sum("deposit"), "refundsCents": i64(refunds), "byMethod": by})
		orders = append(orders, keys)
	}
	return out, orders, nil
}

// reachList reads a hook's list result ([]M or []any of objects).
func reachList(v any) []M {
	switch x := v.(type) {
	case []M:
		return x
	case []any:
		out := []M{}
		for _, e := range x {
			if m, ok := e.(map[string]any); ok {
				out = append(out, m)
			}
		}
		return out
	}
	return nil
}
func reachAnyList(v any) []any {
	switch x := v.(type) {
	case []any:
		return x
	case [][]any:
		out := []any{}
		for _, e := range x {
			out = append(out, e)
		}
		return out
	}
	return nil
}

// reachJSON is JSON.stringify for pairs in order (no HTML escaping, like JS).
func reachJSON(v any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimRight(b.String(), "\n")
}

type reachKV struct {
	k string
	v any
}
type reachObj []reachKV

func (o reachObj) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, kv := range o {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(reachJSON(kv.k))
		b.WriteByte(':')
		b.WriteString(reachJSON(kv.v))
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

func (c *C) reachLinkSuffix(sep string) string {
	if c.Slug() == "main" {
		return ""
	}
	return sep + "l=" + c.Slug()
}

func (a *App) registerReach(rt *router) {
	a.G["dailyBooks"] = func(c *C, args ...any) (any, error) { return c.reachDailyBooks(str(args[0]), str(args[1])) }

	/* ===== allergens, diets, Spanish names ===== */
	// round 63: "Contains meat" (menu_items.contains_meat, migrations/0090) is kept apart from the allergens, so the public
	// allergen chart, the QR menu, online ordering and the allergen binder don't show it; the catering allergy check uses
	// it (caterallergy.go). A dish tagged vegetarian or vegan can't be marked as containing meat.
	rt.staff("GET /menu/details", "manager", func(c *C) error {
		rows, err := c.All(`SELECT id, name, category, description, allergens, diet, i18n, contains_meat FROM menu_items WHERE active = 1 ORDER BY category, sort, id`)
		if err != nil {
			return err
		}
		items := []M{}
		for _, m := range rows {
			m["allergens"], m["diet"], m["i18n"] = jparse(m["allergens"], []any{}), jparse(m["diet"], []any{}), jparse(m["i18n"], M{})
			m["containsMeat"] = i64(m["contains_meat"]) == 1
			delete(m, "contains_meat")
			items = append(items, m)
		}
		return c.JSON(M{"allergens": reachAllergens, "diets": reachDiets, "items": items})
	})
	lang := func() *valid.ObjectS {
		return valid.Ordered("name", valid.String().Trim().Max(60).Optional(), "description", valid.String().Trim().Max(200).Optional(), "category", valid.String().Trim().Max(40).Optional()).Optional()
	}
	detailSchema := valid.Ordered("description", valid.String().Trim().Max(200).Optional(), "allergens", valid.Array(valid.Enum(reachAllergens...)).Max(9),
		"diet", valid.Array(valid.Enum(reachDiets...)).Max(6), "containsMeat", valid.Bool().Optional(), "es", lang(), "fr", lang(), "zh", lang(), "vi", lang())
	rt.staff("PUT /menu/{id}/details", "manager", func(c *C) error {
		b, err := c.Body(detailSchema)
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		cur, err := c.One(`SELECT i18n, contains_meat FROM menu_items WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if cur == nil {
			return notFound("Not found")
		}
		meat := i64(cur["contains_meat"]) == 1 // left out: kept as it is
		if v, ok := b["containsMeat"].(bool); ok {
			meat = v
		}
		if meat {
			if diet, ok := b["diet"].([]any); ok {
				for _, t := range diet {
					if t == "vegetarian" || t == "vegan" {
						return bad("A vegetarian or vegan dish can't contain meat. Untick Contains meat or take off the vegetarian and vegan tags.")
					}
				}
			}
		}
		meatN := 0
		if meat {
			meatN = 1
		}
		i18n, _ := jparse(cur["i18n"], M{}).(map[string]any)
		if i18n == nil {
			i18n = M{}
		}
		for _, l := range []string{"es", "fr", "zh", "vi"} {
			if v, ok := b[l].(map[string]any); ok && v != nil {
				o := M{}
				for k, x := range v {
					if truthy(x) {
						o[k] = x
					}
				}
				i18n[l] = o
			}
		}
		if _, err := c.Run(`UPDATE menu_items SET description = ?, allergens = ?, diet = ?, i18n = ?, contains_meat = ? WHERE id = ?`, orNil(b["description"]), reachJSON(b["allergens"]), reachJSON(b["diet"]), reachJSON(i18n), meatN, id); err != nil {
			return err
		}
		if err := c.Audit("menu.details", fmt.Sprintf("item %d", id)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ===== accounting export ===== */
	rt.staff("GET /accounting", "owner", func(c *C) error {
		s := c.S()
		to := c.Q("to")
		if !backDateRE.MatchString(to) {
			to = addDays(localNow(s["timezone"]).Date, -1)
		}
		from := c.Q("from")
		if !backDateRE.MatchString(from) {
			from = addDays(to, -6)
		}
		if to < from {
			return bad("The end date is before the start date")
		}
		tt, e1 := time.Parse("2006-01-02", to)
		ft, e2 := time.Parse("2006-01-02", from)
		if e1 == nil && e2 == nil && tt.Sub(ft).Hours()/24 > 370 {
			return bad("Pick a year or less")
		}
		days, dayKeys, err := c.reachDailyBooksOrd(from, to)
		if err != nil {
			return err
		}
		acct := M{}
		for _, kv := range reachAcctDefault {
			acct[kv[0]] = kv[1]
		}
		if m, ok := jparse(s["acct_map"], M{}).(map[string]any); ok {
			for k, v := range m {
				acct[k] = v
			}
		}
		A := func(k string) string { return backJSStr(acct[k]) }
		format := c.Q("format")
		mset := map[string]bool{}
		for _, d := range days {
			for k := range d["byMethod"].(M) {
				mset[k] = true
			}
		}
		methods := []string{}
		for k := range mset {
			methods = append(methods, k)
		}
		sort.Strings(methods)
		send := func(name, body string) error {
			if err := c.Audit("accounting.export", fmt.Sprintf("%s %s..%s", format, from, to)); err != nil {
				return err
			}
			return c.backSendCSV(fmt.Sprintf("%s-%s-to-%s.csv", name, from, to), body)
		}
		type line struct {
			acct  string
			cents int64
			text  string
		}
		entry := func(i int) ([]line, []line) {
			d := days[i]
			debits := []line{}
			by := d["byMethod"].(M)
			for _, m := range dayKeys[i] {
				if v := i64(by[m]); v != 0 {
					debits = append(debits, line{A("funds"), v, m + " payments"})
				}
			}
			if g := i64(d["giftRedeemedCents"]); g != 0 {
				debits = append(debits, line{A("gift"), g, "Gift cards redeemed"})
			}
			all := []line{{A("sales"), i64(d["netCents"]), fmt.Sprintf("Net sales, %d orders", i64(d["orders"]))}, {A("tax"), i64(d["taxCents"]), "Sales tax collected"},
				{A("tips"), i64(d["tipsCents"]), "Tips collected"}, {A("delivery"), i64(d["deliveryCents"]), "Delivery fees"}, {A("gift"), i64(d["giftSoldCents"]), "Gift cards sold"},
				{A("memberships"), i64(d["membershipCents"]), "Memberships"}, {A("catering"), i64(d["invoiceCents"]), "Catering and invoices"}, {A("deposits"), i64(d["depositCents"]), "Booking deposits"}}
			credits := []line{}
			for _, x := range all {
				if x.cents != 0 {
					credits = append(credits, x)
				}
			}
			diff := int64(0)
			for _, x := range debits {
				diff += x.cents
			}
			for _, x := range credits {
				diff -= x.cents
			}
			if diff != 0 {
				credits = append(credits, line{A("sales"), diff, "Rounding and other"})
			}
			return debits, credits
		}
		bills := func() ([]M, error) {
			if c.Q("bills") != "1" {
				return nil, nil
			}
			v, err := c.G("apJournal", from, to)
			return reachList(v), err
		}
		switch format {
		case "quickbooks":
			rows := [][]any{{"*JournalNo", "*JournalDate", "*AccountName", "*Debits", "*Credits", "Description", "Name", "Memo"}}
			for i, d := range days {
				dr, cr := entry(i)
				no := "BH" + strings.ReplaceAll(str(d["date"]), "-", "")
				for _, x := range dr {
					rows = append(rows, []any{no, d["date"], x.acct, reachMoney(x.cents), "", x.text, "", "BuzzHub daily sales"})
				}
				for _, x := range cr {
					rows = append(rows, []any{no, d["date"], x.acct, "", reachMoney(x.cents), x.text, "", "BuzzHub daily sales"})
				}
			}
			js, err := bills()
			if err != nil {
				return err
			}
			for _, j := range js {
				for _, l := range reachAnyList(j["lines"]) {
					p := reachAnyList(l)
					if len(p) < 4 {
						continue
					}
					drs, crs := "", ""
					if truthy(p[1]) {
						drs = reachMoney(i64(p[1]))
					}
					if truthy(p[2]) {
						crs = reachMoney(i64(p[2]))
					}
					rows = append(rows, []any{j["no"], j["date"], p[0], drs, crs, p[3], j["name"], j["memo"]})
				}
			}
			return send("quickbooks-journal", reachCSV(rows))
		case "xero":
			rows := [][]any{{"*Narration", "*Date", "Description", "*AccountCode", "*TaxRate", "*Amount"}}
			for i, d := range days {
				dr, cr := entry(i)
				for _, x := range dr {
					rows = append(rows, []any{"BuzzHub sales " + str(d["date"]), d["date"], x.text, x.acct, "Tax Exempt", reachMoney(x.cents)})
				}
				for _, x := range cr {
					rows = append(rows, []any{"BuzzHub sales " + str(d["date"]), d["date"], x.text, x.acct, "Tax Exempt", reachMoney(-x.cents)})
				}
			}
			js, err := bills()
			if err != nil {
				return err
			}
			for _, j := range js {
				for _, l := range reachAnyList(j["lines"]) {
					p := reachAnyList(l)
					if len(p) < 4 {
						continue
					}
					amt := i64(p[1])
					if amt == 0 {
						amt = -i64(p[2])
					}
					rows = append(rows, []any{backJSStr(j["name"]) + " " + backJSStr(j["memo"]), j["date"], p[3], p[0], "Tax Exempt", reachMoney(amt)})
				}
			}
			return send("xero-manual-journal", reachCSV(rows))
		case "csv":
			head := []any{"Date", "Orders", "Gross sales", "Discounts", "Net sales", "Sales tax", "Delivery fees", "Tips", "Gift cards sold", "Gift cards redeemed", "Memberships", "Catering/invoices", "Deposits", "Refunds"}
			for _, m := range methods {
				head = append(head, "Paid by "+m)
			}
			rows := [][]any{head}
			for _, d := range days {
				r := []any{d["date"], d["orders"]}
				for _, k := range []string{"grossCents", "discountCents", "netCents", "taxCents", "deliveryCents", "tipsCents", "giftSoldCents", "giftRedeemedCents", "membershipCents", "invoiceCents", "depositCents", "refundsCents"} {
					r = append(r, reachMoney(i64(d[k])))
				}
				for _, m := range methods {
					r = append(r, reachMoney(i64(d["byMethod"].(M)[m])))
				}
				rows = append(rows, r)
			}
			return send("daily-sales", reachCSV(rows))
		}
		return c.JSON(M{"from": from, "to": to, "days": days, "methods": methods, "accounts": acct})
	})

	/* ===== link hub ===== */
	rt.pub("GET /api/public/links", func(c *C) error {
		s := c.S()
		l := ""
		if c.Slug() != "main" {
			l = "l=" + c.Slug()
		}
		q := func(p string) string {
			if l == "" {
				return p
			}
			if strings.Contains(p, "?") {
				return p + "&" + l
			}
			return p + "?" + l
		}
		links := []M{}
		if s["business_type"] != "service" {
			label := "Get in line"
			if s["business_type"] == "restaurant" {
				label = "Join the waitlist"
			}
			links = append(links, M{"key": "join", "label": label, "url": q("/join")})
		}
		if s["booking_enabled"] == "1" {
			label := "Book an appointment"
			if s["business_type"] == "restaurant" {
				label = "Book a table"
			}
			links = append(links, M{"key": "book", "label": label, "url": q("/account?book=1")})
		}
		if s["online_enabled"] == "1" {
			label := "Order for pickup"
			if s["online_delivery"] == "1" && s["online_pickup"] == "1" {
				label = "Order pickup or delivery"
			} else if s["online_delivery"] == "1" {
				label = "Order delivery"
			}
			links = append(links, M{"key": "order", "label": label, "url": q("/order")})
		}
		links = append(links, M{"key": "menu", "label": "See the menu", "url": q("/order?view=menu")})
		if p, err := c.One(`SELECT 1 FROM membership_plans WHERE active = 1`); err != nil {
			return err
		} else if p != nil {
			links = append(links, M{"key": "members", "label": "Memberships", "url": q("/account?plans=1")})
		}
		links = append(links, M{"key": "gift", "label": "Buy a gift card", "url": q("/gift")})
		if s["review_url"] != "" {
			links = append(links, M{"key": "review", "label": "Leave us a review", "url": s["review_url"]})
		}
		var logo any
		if s["logo_version"] != "0" {
			logo = fmt.Sprintf("/api/public/logo?l=%s&v=%s", c.Slug(), s["logo_version"])
		}
		return c.JSON(M{"business": M{"name": s["business_name"], "accent": s["accent"], "logo": logo, "welcome": s["welcome_message"], "address": s["business_address"], "phone": s["business_phone"]}, "links": links})
	}, a.publicLim())
	hitSchema := valid.Ordered("src", valid.String().Max(20), "target", valid.String().Max(20))
	nonLower := regexp.MustCompile(`[^a-z]`)
	rt.pub("POST /api/public/hit", func(c *C) error {
		b, err := valid.Obj(hitSchema, c.Raw())
		if err == nil {
			src := str(b["src"])
			known := false
			for _, x := range reachSources {
				if x == src {
					known = true
				}
			}
			if !known {
				src = "other"
			}
			t := nonLower.ReplaceAllString(str(b["target"]), "")
			if len(t) > 20 {
				t = t[:20]
			}
			if t == "" {
				t = "view"
			}
			if _, err := c.Run(`INSERT INTO link_hits (src, target) VALUES (?, ?)`, src, t); err != nil {
				return err
			}
		}
		return c.OK()
	}, a.publicLim())
	rt.staff("GET /links", "manager", func(c *C) error {
		base := c.PublicBase()
		l := c.reachLinkSuffix("&")
		days := int64(backNum(c.Q("days"), 30))
		if days < 1 {
			days = 1
		}
		if days > 90 {
			days = 90
		}
		rows, err := c.All(`SELECT src, target, COUNT(*) n FROM link_hits WHERE at > datetime('now', ?) GROUP BY src, target`, fmt.Sprintf("-%d days", days))
		if err != nil {
			return err
		}
		bySrc := map[string]M{}
		order := []string{}
		for _, r := range rows {
			src := str(r["src"])
			x := bySrc[src]
			if x == nil {
				x = M{"src": src, "visits": int64(0), "clicks": M{}}
				bySrc[src] = x
				order = append(order, src)
			}
			if str(r["target"]) == "view" {
				x["visits"] = i64(x["visits"]) + i64(r["n"])
			} else {
				cl := x["clicks"].(M)
				cl[str(r["target"])] = i64(cl[str(r["target"])]) + i64(r["n"])
			}
		}
		stats := []M{}
		for _, k := range order {
			stats = append(stats, bySrc[k])
		}
		sort.SliceStable(stats, func(i, j int) bool { return i64(stats[i]["visits"]) > i64(stats[j]["visits"]) })
		links := []M{}
		for _, src := range reachSources {
			if src == "other" {
				continue
			}
			url := fmt.Sprintf("%s/go?src=%s%s", base, src, l)
			var svg any
			if src == "qr" {
				q, err := qrSVG(url, 1, "", "", false)
				if err != nil {
					return err
				}
				svg = q
			}
			links = append(links, M{"src": src, "url": url, "svg": svg})
		}
		return c.JSON(M{"links": links, "stats": stats, "days": days})
	})

	/* server-rendered tags on the link hub so Google and social previews show the business */
	titleRE := regexp.MustCompile(`<title>[^<]*</title>`)
	esc := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	rt.pub("GET /go", func(c *C) error {
		s := c.S()
		base := c.PublicBase()
		raw, err := os.ReadFile(filepath.Join(c.a.cfg.StaticDir, "index.html"))
		if err != nil {
			// no built client next to the server: answer like every other page (Node skips the route then)
			spa(c.a.cfg.StaticDir).ServeHTTP(c.W, c.R)
			return nil
		}
		typ := "LocalBusiness"
		switch s["business_type"] {
		case "restaurant":
			typ = "Restaurant"
		case "cafe":
			typ = "CafeOrCoffeeShop"
		case "salon":
			typ = "BeautySalon"
		case "clinic":
			typ = "MedicalClinic"
		}
		ld := reachObj{{"@context", "https://schema.org"}, {"@type", typ}, {"name", s["business_name"]}, {"url", base + "/go"}}
		if s["business_address"] != "" {
			ld = append(ld, reachKV{"address", s["business_address"]})
		}
		if s["business_phone"] != "" {
			ld = append(ld, reachKV{"telephone", s["business_phone"]})
		}
		if s["logo_version"] != "0" {
			ld = append(ld, reachKV{"logo", base + "/api/public/logo?v=" + s["logo_version"]})
		}
		actions := []any{}
		if s["online_enabled"] == "1" {
			actions = append(actions, reachObj{{"@type", "OrderAction"}, {"target", base + "/order"}})
		}
		if s["booking_enabled"] == "1" {
			actions = append(actions, reachObj{{"@type", "ReserveAction"}, {"target", base + "/account?book=1"}})
		}
		ld = append(ld, reachKV{"potentialAction", actions})
		if s["business_type"] == "restaurant" || s["business_type"] == "cafe" {
			ld = append(ld, reachKV{"hasMenu", base + "/order?view=menu"})
		}
		desc := s["welcome_message"]
		if desc == "" {
			desc = "Order, book and join the line at " + s["business_name"] + "."
		}
		img := ""
		if s["logo_version"] != "0" {
			img = `<meta property="og:image" content="` + esc.Replace(base+"/api/public/logo?v="+s["logo_version"]) + `">`
		}
		tags := `<title>` + esc.Replace(s["business_name"]) + `</title><meta name="description" content="` + esc.Replace(desc) + `"><meta property="og:title" content="` + esc.Replace(s["business_name"]) +
			`"><meta property="og:description" content="` + esc.Replace(s["welcome_message"]) + `"><meta property="og:url" content="` + esc.Replace(base+"/go") + `">` + img +
			`<script type="application/ld+json">` + strings.ReplaceAll(reachJSON(ld), "<", `\u003c`) + `</script>`
		html := string(raw)
		if loc := titleRE.FindStringIndex(html); loc != nil {
			html = html[:loc[0]] + html[loc[1]:]
		}
		html = strings.Replace(html, "</head>", tags+"</head>", 1)
		c.W.Header().Set("Content-Type", "text/html; charset=utf-8")
		c.W.WriteHeader(200)
		_, _ = c.W.Write([]byte(html))
		return nil
	})
}
