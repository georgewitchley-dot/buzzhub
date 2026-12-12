package server

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of menuplus.js (round 36): spend per guest, delivery app prices with margin after the app's fee, prix fixe and
// tasting menus rung in at the register and fired by course, and recurring theme nights with their sales lift.
// (The tables are created by migrations/0016_round36.sql.)

func init() { modules = append(modules, (*App).registerMenuPlus) }

var (
	menuplusDOW      = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}
	menuplusDayparts = []struct {
		name string
		a, b int
	}{{"breakfast", 0, 11}, {"lunch", 11, 15}, {"afternoon", 15, 17}, {"dinner", 17, 22}, {"late", 22, 24}}
	menuplusCSVFormula = regexp.MustCompile(`^[=+\-@]`)
	menuplusCSVQuote   = regexp.MustCompile(`[",\n]`)
	menuplusFileName   = regexp.MustCompile(`[^A-Za-z0-9]+`)
)

const menuplusHM = `^([01]\d|2[0-3]):[0-5]\d$`

func menuplusDaypart(hr int) (string, int) {
	for i, d := range menuplusDayparts {
		if hr >= d.a && hr < d.b {
			return d.name, i
		}
	}
	return "late", len(menuplusDayparts) - 1
}

func menuplusMins(hm string) int64 {
	h, _ := strconv.Atoi(hm[:2])
	m, _ := strconv.Atoi(hm[3:])
	return int64(h*60 + m)
}

// menuplusPlusMin is plusMin(ts, m): a UTC timestamp m minutes later.
func menuplusPlusMin(ts string, m int64) string {
	return opsFmtSQL(time.UnixMilli(opsMs(ts) + m*60000))
}

// menuplusRange is rangeQ(req.query, days): to no later than today, at most 365 days back.
func (c *C) menuplusRange(days int) (from, to, start, end string) {
	today := opsToday(c)
	to = today
	if d, ok := sectionQDay(c, "to"); ok && d <= today {
		to = d
	}
	from = addDays(to, -(days - 1))
	if d, ok := sectionQDay(c, "from"); ok && d <= to {
		from = d
	}
	if lim := addDays(to, -365); from < lim {
		from = lim
	}
	tz := opsTZ(c)
	start, _ = opsDayBounds(from, tz)
	_, end = opsDayBounds(to, tz)
	return
}

/* ---------- spend per guest ---------- */

type menuplusBucket struct {
	key                     any
	sortKey                 string
	sortNum                 int
	label                   string
	parties, guests, salesC int64
}

func (b *menuplusBucket) fin() M {
	var pg, pp int64
	if b.guests != 0 {
		pg = roundJS(float64(b.salesC) / float64(b.guests))
	}
	if b.parties != 0 {
		pp = roundJS(float64(b.salesC) / float64(b.parties))
	}
	return M{"key": b.key, "label": b.label, "parties": b.parties, "guests": b.guests, "salesCents": b.salesC, "perGuestCents": pg, "perPartyCents": pp}
}

type menuplusBuckets struct {
	list []*menuplusBucket
	idx  map[string]*menuplusBucket
}

func (m *menuplusBuckets) add(id string, mk func() *menuplusBucket, guests, sales int64) {
	if m.idx == nil {
		m.idx = map[string]*menuplusBucket{}
	}
	b := m.idx[id]
	if b == nil {
		b = mk()
		m.idx[id] = b
		m.list = append(m.list, b)
	}
	b.parties++
	b.guests += guests
	b.salesC += sales
}

func (c *C) menuplusSpendPerGuest() error {
	from, to, start, end := c.menuplusRange(28)
	orders, err := c.All(`SELECT o.id, o.created_at, o.created_by, o.subtotal_cents - o.discount_cents sales, u.name server,
        COALESCE((SELECT g.id FROM guests g WHERE g.id = o.guest_id AND g.kind = 'table'),
          (SELECT g.id FROM guests g WHERE o.table_id IS NOT NULL AND g.table_id = o.table_id AND g.kind = 'table' AND g.seated_at IS NOT NULL AND g.seated_at COLLATE "C" <= o.created_at
             AND (g.closed_at IS NULL OR g.closed_at COLLATE "C" >= o.created_at) ORDER BY g.seated_at COLLATE "C" DESC, g.id DESC LIMIT 1)) party
      FROM orders o LEFT JOIN users u ON u.id = o.created_by
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ? ORDER BY o.created_at COLLATE "C", o.id`, start, end)
	if err != nil {
		return err
	}
	type party struct {
		id                    int64
		first, server         string
		serverID              any
		sales, orders, guests int64
	}
	parties := []*party{}
	byID := map[int64]*party{}
	var unOrders, unSales int64
	for _, o := range orders {
		sales := i64(o["sales"])
		if o["party"] == nil {
			unOrders++
			unSales += sales
			continue
		}
		pid := i64(o["party"])
		if p := byID[pid]; p != nil {
			p.sales += sales
			p.orders++
			continue
		}
		server := "Unknown"
		if truthy(o["server"]) {
			server = str(o["server"])
		}
		p := &party{id: pid, first: str(o["created_at"]), server: server, serverID: o["created_by"], sales: sales, orders: 1}
		byID[pid] = p
		parties = append(parties, p)
	}
	tz := opsTZ(c)
	var dp, wd, sv, wk menuplusBuckets
	var tot menuplusBucket
	for _, p := range parties {
		size, err := c.One(`SELECT party_size FROM guests WHERE id = ?`, p.id)
		if err != nil {
			return err
		}
		p.guests = 1
		if size != nil && i64(size["party_size"]) > 1 {
			p.guests = i64(size["party_size"])
		}
		day := str(sideworkLocalDateOf(p.first, tz))
		hr := opsLocalHour(p.first, tz) % 24
		part, pi := menuplusDaypart(hr)
		dp.add(part, func() *menuplusBucket { return &menuplusBucket{key: part, label: part, sortNum: pi} }, p.guests, p.sales)
		dw := dow(day)
		wd.add(strconv.Itoa(dw), func() *menuplusBucket { return &menuplusBucket{key: dw, label: menuplusDOW[dw], sortNum: dw} }, p.guests, p.sales)
		var sid int64
		if p.serverID != nil {
			sid = i64(p.serverID)
		}
		sv.add(strconv.FormatInt(sid, 10), func() *menuplusBucket { return &menuplusBucket{key: sid, label: p.server} }, p.guests, p.sales)
		mon := addDays(day, -((dw + 6) % 7))
		wk.add(mon, func() *menuplusBucket { return &menuplusBucket{key: mon, label: mon, sortKey: mon} }, p.guests, p.sales)
		tot.parties++
		tot.guests += p.guests
		tot.salesC += p.sales
	}
	byNum := func(l []*menuplusBucket) []*menuplusBucket {
		sort.SliceStable(l, func(i, j int) bool { return l[i].sortNum < l[j].sortNum })
		return l
	}
	fins := func(l []*menuplusBucket) []M {
		out := []M{}
		for _, b := range l {
			out = append(out, b.fin())
		}
		return out
	}
	weeks := wk.list
	sort.SliceStable(weeks, func(i, j int) bool { return weeks[i].sortKey < weeks[j].sortKey })
	servers := sv.list
	sort.SliceStable(servers, func(i, j int) bool {
		if servers[i].salesC != servers[j].salesC {
			return servers[i].salesC > servers[j].salesC
		}
		return sectionCmp(servers[i].label, servers[j].label) < 0
	})
	ov := tot.fin()
	overall := M{"parties": ov["parties"], "guests": ov["guests"], "salesCents": ov["salesCents"], "perGuestCents": ov["perGuestCents"], "perPartyCents": ov["perPartyCents"]}
	opg := i64(ov["perGuestCents"])
	byServer := []M{}
	for _, b := range servers {
		m := b.fin()
		delete(m, "key")
		m["userId"] = orNil(b.key)
		m["vsAvgPct"] = nil
		if opg != 0 {
			m["vsAvgPct"] = ledgerR1(float64((i64(m["perGuestCents"])-opg)*100) / float64(opg))
		}
		byServer = append(byServer, m)
	}
	byWeek := fins(weeks)
	var trend any
	if len(byWeek) >= 2 {
		if f := i64(byWeek[0]["perGuestCents"]); f != 0 {
			trend = ledgerR1(float64((i64(byWeek[len(byWeek)-1]["perGuestCents"])-f)*100) / float64(f))
		}
	}
	return c.JSON(M{"from": from, "to": to, "overall": overall, "byDaypart": fins(byNum(dp.list)), "byWeekday": fins(byNum(wd.list)), "byServer": byServer,
		"byWeek": byWeek, "trendPct": trend, "unmatched": M{"orders": unOrders, "salesCents": unSales}})
}

/* ---------- delivery app prices ---------- */

func (c *C) menuplusApp() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	a, err := c.One(`SELECT * FROM delivery_apps WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, notFound("Not found")
	}
	return a, nil
}

func (c *C) menuplusAppPrices(a store.Row) (M, []M, error) {
	mk, err := c.One(`SELECT * FROM app_markups WHERE app_id = ?`, a["id"])
	if err != nil {
		return nil, nil, err
	}
	markup, roundTo := 0.0, int64(0)
	if mk != nil {
		markup, roundTo = f64(mk["markup_pct"]), i64(mk["round_to"])
	}
	orows, err := c.All(`SELECT item_id, price_cents FROM app_item_prices WHERE app_id = ?`, a["id"])
	if err != nil {
		return nil, nil, err
	}
	over := map[int64]int64{}
	for _, o := range orows {
		over[i64(o["item_id"])] = i64(o["price_cents"])
	}
	crows, err := c.All(`SELECT r.item_id id, SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id GROUP BY r.item_id`)
	if err != nil {
		return nil, nil, err
	}
	cost := map[int64]float64{}
	for _, r := range crows {
		cost[i64(r["id"])] = f64(r["c"])
	}
	rows, err := c.All(`SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY category COLLATE "C", sort, id`)
	if err != nil {
		return nil, nil, err
	}
	comm := f64(a["commission_pct"])
	items := []M{}
	below := 0
	markSum := 0.0
	for _, m := range rows {
		id, inHouse := i64(m["id"]), i64(m["price_cents"])
		auto := roundJS(float64(inHouse) * (100 + markup) / 100)
		if roundTo > 0 {
			auto = int64(ceilDiv(auto, roundTo)) * roundTo
		}
		price, custom := auto, false
		if v, ok := over[id]; ok {
			price, custom = v, true
		}
		fee := roundJS(float64(price) * comm / 100)
		net := price - fee
		var costC, margin, marginPct, inMargin any
		if v, ok := cost[id]; ok {
			cc := roundJS(v)
			costC, margin, inMargin = cc, net-cc, inHouse-cc
			if price != 0 {
				marginPct = ledgerR1(float64((net-cc)*100) / float64(price))
			}
		}
		if net < inHouse {
			below++
		}
		if inHouse != 0 {
			markSum += float64((price-inHouse)*100) / float64(inHouse)
		}
		items = append(items, M{"itemId": id, "name": m["name"], "category": m["category"], "inHouseCents": inHouse, "appCents": price, "custom": custom, "feeCents": fee,
			"netCents": net, "costCents": costC, "marginCents": margin, "marginPct": marginPct, "inHouseMarginCents": inMargin, "vsInHouseCents": net - inHouse})
	}
	avg := 0.0
	if len(items) > 0 {
		avg = ledgerR1(markSum / float64(len(items)))
	}
	return M{"app": M{"id": a["id"], "name": a["name"], "commissionPct": comm}, "markupPct": markup, "roundTo": roundTo, "items": items,
		"summary": M{"items": len(items), "belowInHouse": below, "avgMarkupPct": avg}}, items, nil
}

// ceilDiv is Math.ceil(a / b) for positive b.
func ceilDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && (a > 0) == (b > 0) {
		q++
	}
	return q
}

func menuplusCSVCell(v any) string {
	s := ""
	if v != nil {
		s = str(v)
	}
	if menuplusCSVFormula.MatchString(s) {
		return "'" + s
	}
	if menuplusCSVQuote.MatchString(s) {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
	return s
}

/* ---------- prix fixe ---------- */

type menuplusCourse struct {
	Name    string  `json:"name"`
	Fire    int64   `json:"fire"`
	ItemIDs []int64 `json:"itemIds"`
}

func menuplusPFSchema() *valid.ObjectS {
	course := valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name each course").Max(40), "fire", valid.Int().Min(1).Max(3),
		"itemIds", valid.Array(valid.Int()).MinMsg(1, "Give each course at least one dish").Max(30))
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name the menu").Max(60), "description", valid.String().Trim().Max(300).Default(""),
		"priceCents", valid.Int().Min(100).Max(10_000_000), "courses", valid.Array(course).MinMsg(2, "A set menu needs at least two courses").Max(8),
		"active", valid.Bool().Default(true))
}

func menuplusCourses(v any) []menuplusCourse {
	out := []menuplusCourse{}
	list, _ := v.([]any)
	for _, x := range list {
		m, _ := x.(valid.M)
		co := menuplusCourse{Name: str(m["name"]), Fire: i64(m["fire"]), ItemIDs: []int64{}}
		ids, _ := m["itemIds"].([]any)
		for _, id := range ids {
			co.ItemIDs = append(co.ItemIDs, i64(id))
		}
		out = append(out, co)
	}
	return out
}

func (c *C) menuplusCheckItems(courses []menuplusCourse) error {
	seen := map[int64]bool{}
	ids := []any{}
	for _, co := range courses {
		for _, id := range co.ItemIDs {
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	n, err := c.N(`SELECT COUNT(*) n FROM menu_items WHERE id IN (`+ph+`)`, ids...)
	if err != nil {
		return err
	}
	if n != int64(len(ids)) {
		return bad("A dish on that menu is not on the menu list")
	}
	return nil
}

func menuplusParseCourses(s string) []menuplusCourse {
	out := []menuplusCourse{}
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return []menuplusCourse{}
	}
	return out
}

func (c *C) menuplusPFView(p store.Row) (M, error) {
	courses := menuplusParseCourses(str(p["courses"]))
	mrows, err := c.All(`SELECT id, name, active FROM menu_items`)
	if err != nil {
		return nil, err
	}
	names := map[int64]store.Row{}
	for _, m := range mrows {
		names[i64(m["id"])] = m
	}
	since := opsFmtSQL(time.UnixMilli(nowMs() - 30*86400000))
	s, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(guests),0)::bigint g, COALESCE(SUM(cents),0)::bigint c FROM prix_fixe_sales WHERE menu_id = ? AND at >= ?`, p["id"], since)
	if err != nil {
		return nil, err
	}
	cs := []M{}
	for _, co := range courses {
		items := []M{}
		for _, id := range co.ItemIDs {
			name, avail := any("(removed)"), false
			if m := names[id]; m != nil {
				if truthy(m["name"]) {
					name = m["name"]
				}
				avail = truthy(m["active"])
			}
			items = append(items, M{"id": id, "name": name, "available": avail})
		}
		cs = append(cs, M{"name": co.Name, "fire": co.Fire, "itemIds": co.ItemIDs, "items": items})
	}
	return M{"id": p["id"], "name": p["name"], "description": p["description"], "priceCents": i64(p["price_cents"]), "active": truthy(p["active"]),
		"courses": cs, "last30": M{"orders": i64(s["n"]), "guests": i64(s["g"]), "salesCents": i64(s["c"])}}, nil
}

/* ---------- theme nights ---------- */

func menuplusTNSchema() *valid.ObjectS {
	return valid.Ordered("name", valid.String().Trim().MinMsg(1, "Name the night").Max(60), "dow", valid.Int().Min(0).Max(6),
		"start", valid.String().RegexMsg(menuplusHM, "Pick a start time"), "end", valid.String().RegexMsg(menuplusHM, "Pick an end time"),
		"startsOn", safetyDayField("Pick a valid first night"), "endsOn", safetyDayField("Pick a valid last night").Nullable().Default(""),
		"note", valid.String().Trim().Max(200).Default(""))
}

func (c *C) menuplusTNBody() (valid.M, error) {
	isNullOrStr := func(k string) bool {
		v, ok := zodRaw(c, k)
		if !ok || v == nil {
			return true
		}
		_, isS := v.(string)
		return isS
	}
	return zodBody(c, menuplusTNSchema(), func() bool {
		return zodIsStr(c, "name", false) && zodIsNum(c, "dow", true, false) && zodIsStr(c, "start", false) && zodIsStr(c, "end", false) &&
			zodIsStr(c, "startsOn", false) && isNullOrStr("endsOn") && zodIsStr(c, "note", true)
	}, func(b valid.M) []string {
		start, end, startsOn, endsOn := zodRawStr(c, "start", ""), zodRawStr(c, "end", ""), zodRawStr(c, "startsOn", ""), zodRawStr(c, "endsOn", "")
		if b != nil {
			start, end, startsOn, endsOn = str(b["start"]), str(b["end"]), str(b["startsOn"]), str(b["endsOn"])
		}
		out := []string{}
		if !(end > start) {
			out = append(out, "end: The end time is before the start time")
		}
		if endsOn != "" && !(endsOn >= startsOn) {
			out = append(out, "endsOn: The last night is before the first")
		}
		return out
	})
}

// menuplusFirstOn is firstOn(from, dow): the first given weekday on or after from.
func menuplusFirstOn(from string, d int) string { return addDays(from, (d-dow(from)+7)%7) }

func (c *C) menuplusWindowSales(t store.Row, d string) (int64, int64, error) {
	st, _ := opsDayBounds(d, opsTZ(c))
	r, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents - discount_cents),0)::bigint c FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND created_at COLLATE "C" >= ? AND created_at COLLATE "C" < ?`,
		menuplusPlusMin(st, menuplusMins(str(t["start_time"]))), menuplusPlusMin(st, menuplusMins(str(t["end_time"]))))
	if err != nil {
		return 0, 0, err
	}
	return i64(r["n"]), i64(r["c"]), nil
}

func (c *C) menuplusTNView(t store.Row) M {
	today := opsToday(c)
	next := []string{}
	from := str(t["starts_on"])
	if !(from > today) {
		from = today
	}
	endsOn := str(t["ends_on"])
	for d := menuplusFirstOn(from, int(i64(t["dow"]))); len(next) < 4 && (endsOn == "" || d <= endsOn); d = addDays(d, 7) {
		next = append(next, d)
	}
	if !truthy(t["active"]) {
		next = []string{}
	}
	dw := int(i64(t["dow"]))
	return M{"id": t["id"], "name": t["name"], "dow": i64(t["dow"]), "weekday": menuplusDOW[dw], "start": t["start_time"], "end": t["end_time"], "startsOn": t["starts_on"],
		"endsOn": t["ends_on"], "note": t["note"], "active": truthy(t["active"]), "next": next}
}

func (c *C) menuplusThemeNight() (store.Row, error) {
	id, err := c.ID()
	if err != nil {
		return nil, err
	}
	t, err := c.One(`SELECT * FROM theme_nights WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, notFound("Not found")
	}
	return t, nil
}

func (a *App) registerMenuPlus(rt *router) {
	/* ================= spend per guest ================= */
	rt.staff("GET /spend-per-guest", "manager", func(c *C) error { return c.menuplusSpendPerGuest() })

	/* ================= delivery app prices ================= */
	rt.staff("GET /delivery-apps/{id}/prices", "manager", func(c *C) error {
		ap, err := c.menuplusApp()
		if err != nil {
			return err
		}
		p, items, err := c.menuplusAppPrices(ap)
		if err != nil {
			return err
		}
		if c.Q("format") == "csv" {
			name := str(ap["name"])
			rows := [][]any{{"Item", "Category", "In-house price", name + " price"}}
			for _, i := range items {
				rows = append(rows, []any{i["name"], i["category"], dollars(i64(i["inHouseCents"])), dollars(i64(i["appCents"]))})
			}
			lines := []string{}
			for _, r := range rows {
				cells := []string{}
				for _, v := range r {
					cells = append(cells, menuplusCSVCell(v))
				}
				lines = append(lines, strings.Join(cells, ","))
			}
			return c.backSendCSV(strings.ToLower(menuplusFileName.ReplaceAllString(name, "-"))+"-prices.csv", strings.Join(lines, "\n")+"\n")
		}
		return c.JSON(p)
	})
	rt.staff("PUT /delivery-apps/{id}/markup", "manager", func(c *C) error {
		ap, err := c.menuplusApp()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("markupPct", valid.Number().Min(0).Max(100),
			"roundTo", valid.Union(valid.Literal(0.0), valid.Literal(5.0), valid.Literal(10.0), valid.Literal(25.0), valid.Literal(50.0), valid.Literal(100.0)).Default(0.0)))
		if err != nil {
			return err
		}
		markup, roundTo := valid.ToFloat(b["markupPct"]), int64(valid.ToFloat(b["roundTo"]))
		if _, err := c.Run(`INSERT INTO app_markups (app_id, markup_pct, round_to) VALUES (?,?,?) ON CONFLICT(app_id) DO UPDATE SET markup_pct = excluded.markup_pct, round_to = excluded.round_to`, ap["id"], markup, roundTo); err != nil {
			return err
		}
		if err := c.Audit("apps.markup", fmt.Sprintf("%s %s%%", str(ap["name"]), fmtJSNum(markup))); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("PUT /delivery-apps/{id}/prices/{itemId}", "manager", func(c *C) error {
		ap, err := c.menuplusApp()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("priceCents", valid.Int().Min(0).Max(1_000_000).Nullable()))
		if err != nil {
			return err
		}
		var m store.Row
		if n, ok := huddleJSNumber(c.Param("itemId")); ok && n == float64(int64(n)) && c.Param("itemId") != "" {
			if m, err = c.One(`SELECT id, name FROM menu_items WHERE id = ?`, int64(n)); err != nil {
				return err
			}
		}
		if m == nil {
			return notFound("Not found")
		}
		what := "markup"
		if b["priceCents"] == nil {
			if _, err := c.Run(`DELETE FROM app_item_prices WHERE app_id = ? AND item_id = ?`, ap["id"], m["id"]); err != nil {
				return err
			}
		} else {
			pc := i64(b["priceCents"])
			if _, err := c.Run(`INSERT INTO app_item_prices (app_id, item_id, price_cents) VALUES (?,?,?) ON CONFLICT(app_id, item_id) DO UPDATE SET price_cents = excluded.price_cents`, ap["id"], m["id"], pc); err != nil {
				return err
			}
			what = dollars(pc)
		}
		if err := c.Audit("apps.price", fmt.Sprintf("%s %s: %s", str(ap["name"]), str(m["name"]), what)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})

	/* ================= prix fixe and tasting menus ================= */
	rt.staff("GET /prix-fixe", "staff", func(c *C) error {
		where := "WHERE active = 1"
		if c.U.Role == "manager" || c.U.Role == "owner" {
			where = ""
		}
		rows, err := c.All(`SELECT * FROM prix_fixe ` + where + ` ORDER BY active DESC, name, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, p := range rows {
			v, err := c.menuplusPFView(p)
			if err != nil {
				return err
			}
			out = append(out, v)
		}
		return c.JSON(out)
	})
	rt.staff("POST /prix-fixe", "manager", func(c *C) error {
		b, err := c.Body(menuplusPFSchema())
		if err != nil {
			return err
		}
		courses := menuplusCourses(b["courses"])
		if err := c.menuplusCheckItems(courses); err != nil {
			return err
		}
		js, _ := json.Marshal(courses)
		active := int64(0)
		if b["active"] == true {
			active = 1
		}
		r, err := c.Run(`INSERT INTO prix_fixe (name, description, price_cents, courses, active, created_at) VALUES (?,?,?,?,?,?)`, b["name"], b["description"], i64(b["priceCents"]), string(js), active, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("prixfixe.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /prix-fixe/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM prix_fixe WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		b, err := c.Body(menuplusPFSchema())
		if err != nil {
			return err
		}
		courses := menuplusCourses(b["courses"])
		if err := c.menuplusCheckItems(courses); err != nil {
			return err
		}
		js, _ := json.Marshal(courses)
		active := int64(0)
		if b["active"] == true {
			active = 1
		}
		if _, err := c.Run(`UPDATE prix_fixe SET name = ?, description = ?, price_cents = ?, courses = ?, active = ? WHERE id = ?`, b["name"], b["description"], i64(b["priceCents"]), string(js), active, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("prixfixe.edit", str(b["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("DELETE /prix-fixe/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM prix_fixe WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE prix_fixe SET active = 0 WHERE id = ?`, p["id"]); err != nil {
			return err
		}
		if err := c.Audit("prixfixe.off", str(p["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("POST /prix-fixe/{id}/order", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		p, err := c.One(`SELECT * FROM prix_fixe WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("That set menu is not available")
		}
		b, err := c.Body(valid.Ordered("tableId", valid.Int().Nullable().Optional(), "customerName", valid.String().Trim().Max(40).Default(""),
			"guests", valid.Array(valid.Ordered("picks", valid.Array(valid.Int()).Min(1).Max(8), "note", valid.String().Trim().Max(80).Default(""))).MinMsg(1, "Add at least one guest").Max(20)))
		if err != nil {
			return err
		}
		courses := menuplusParseCourses(str(p["courses"]))
		tableID := b["tableId"]
		if truthy(tableID) {
			t, err := c.One(`SELECT 1 x FROM tables WHERE id = ?`, tableID)
			if err != nil {
				return err
			}
			if t == nil {
				return bad("Pick a table")
			}
		}
		type want struct {
			gi, ci int
			id     int64
		}
		wants := []want{}
		guests, _ := b["guests"].([]any)
		notes := []string{}
		for gi, gr := range guests {
			g := gr.(valid.M)
			notes = append(notes, str(g["note"]))
			picks, _ := g["picks"].([]any)
			if len(picks) != len(courses) {
				return bad(fmt.Sprintf("Choose one dish for each course for guest %d", gi+1))
			}
			for ci, pr := range picks {
				pid := i64(pr)
				found := false
				for _, x := range courses[ci].ItemIDs {
					if x == pid {
						found = true
						break
					}
				}
				if !found {
					return bad(fmt.Sprintf("That dish isn't part of the %s course", courses[ci].Name))
				}
				wants = append(wants, want{gi, ci, pid})
			}
		}
		req := []any{}
		for _, w := range wants {
			req = append(req, valid.M{"itemId": w.id, "qty": int64(1), "course": courses[w.ci].Fire})
		}
		priced, err := c.priceLines(req, false)
		if err != nil {
			return err
		}
		price := i64(p["price_cents"])
		lines := []M{}
		for gi := range guests {
			idx := []int{}
			var sum int64
			for i, w := range wants {
				if w.gi == gi {
					idx = append(idx, i)
					sum += i64(priced[i]["price_cents"])
				}
			}
			if sum == 0 {
				sum = 1
			}
			left := price
			for k, i := range idx {
				w, l := wants[i], priced[i]
				share := left
				if k != len(idx)-1 {
					share = roundJS(float64(price*i64(l["price_cents"])) / float64(sum))
				}
				left -= share
				var note any
				if k == 0 && notes[gi] != "" {
					note = notes[gi]
				}
				lines = append(lines, M{"item_id": w.id, "name": fmt.Sprintf("%s (%s)", str(l["name"]), str(p["name"])), "qty": int64(1), "price_cents": share, "note": note,
					"course": courses[w.ci].Fire, "seat": int64(gi + 1)})
			}
		}
		made, err := c.insertOrder(newOrder{Lines: lines, Status: "sent", Source: "staff", TableID: tableID, CustomerName: orNil(b["customerName"]), CreatedBy: c.U.ID})
		if err != nil {
			return err
		}
		n := int64(len(guests))
		if _, err := c.Run(`INSERT INTO prix_fixe_sales (order_id, menu_id, guests, cents, user_id, at) VALUES (?,?,?,?,?,?)`, made.ID, p["id"], n, price*n, c.U.ID, store.Now()); err != nil {
			return err
		}
		if truthy(tableID) {
			if _, err := c.G("applySeatAllergies", made.ID, tableID); err != nil {
				return err
			}
			if _, err := c.G("applySeatNames", made.ID, tableID); err != nil {
				return err
			}
		}
		if err := c.Audit("prixfixe.order", fmt.Sprintf("#%d %s x%d", made.Number, str(p["name"]), n)); err != nil {
			return err
		}
		c.Notify("orders")
		total, err := c.Val(`SELECT total_cents FROM orders WHERE id = ?`, made.ID)
		if err != nil {
			return err
		}
		return c.JSON(M{"id": made.ID, "number": made.Number, "totalCents": i64(total)})
	})

	/* ================= theme nights ================= */
	rt.staff("GET /theme-nights", "staff", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT * FROM theme_nights WHERE active = 1 AND (ends_on IS NULL OR ends_on >= ?) ORDER BY dow, start_time, id`, today)
		if err != nil {
			return err
		}
		list := []M{}
		for _, t := range rows {
			list = append(list, c.menuplusTNView(t))
		}
		cal := []M{}
		for i := 0; i < 28; i++ {
			d := addDays(today, i)
			ns := []M{}
			for _, t := range list {
				if slicesContainsStr(t["next"].([]string), d) {
					ns = append(ns, M{"id": t["id"], "name": t["name"], "start": t["start"], "end": t["end"]})
				}
			}
			if len(ns) > 0 {
				cal = append(cal, M{"day": d, "nights": ns})
			}
		}
		return c.JSON(M{"nights": list, "calendar": cal})
	})
	rt.staff("POST /theme-nights", "manager", func(c *C) error {
		b, err := c.menuplusTNBody()
		if err != nil {
			return err
		}
		endsOn, startsOn := str(b["endsOn"]), str(b["startsOn"])
		d := int(i64(b["dow"]))
		if endsOn != "" && endsOn < opsToday(c) {
			return bad("Those nights have passed")
		}
		limit := endsOn
		if limit == "" {
			limit = "9999-12-31"
		}
		if menuplusFirstOn(startsOn, d) > limit {
			return bad(fmt.Sprintf("There is no %s between those dates", menuplusDOW[d]))
		}
		r, err := c.Run(`INSERT INTO theme_nights (name, dow, start_time, end_time, starts_on, ends_on, note, created_by, at) VALUES (?,?,?,?,?,?,?,?,?)`,
			b["name"], int64(d), b["start"], b["end"], startsOn, orNil(endsOn), b["note"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if err := c.Audit("themenight.add", fmt.Sprintf("%s %s", str(b["name"]), menuplusDOW[d])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("DELETE /theme-nights/{id}", "manager", func(c *C) error {
		t, err := c.menuplusThemeNight()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE theme_nights SET active = 0 WHERE id = ?`, t["id"]); err != nil {
			return err
		}
		if err := c.Audit("themenight.off", str(t["name"])); err != nil {
			return err
		}
		c.Notify("menu")
		return c.OK()
	})
	rt.staff("GET /theme-nights/{id}/lift", "manager", func(c *C) error {
		t, err := c.menuplusThemeNight()
		if err != nil {
			return err
		}
		today := opsToday(c)
		first := menuplusFirstOn(str(t["starts_on"]), int(i64(t["dow"])))
		endsOn := str(t["ends_on"])
		occ := []string{}
		for d := first; d < today && (endsOn == "" || d <= endsOn); d = addDays(d, 7) {
			occ = append(occ, d)
		}
		if len(occ) > 12 {
			occ = occ[len(occ)-12:]
		}
		type night struct {
			day       string
			n, salesC int64
		}
		view := func(xs []night) []M {
			out := []M{}
			for _, x := range xs {
				out = append(out, M{"day": x.day, "orders": x.n, "salesCents": x.salesC})
			}
			return out
		}
		nights := []night{}
		for _, d := range occ {
			n, s, err := c.menuplusWindowSales(t, d)
			if err != nil {
				return err
			}
			nights = append(nights, night{d, n, s})
		}
		baseline := []night{}
		for k := 8; k >= 1; k-- {
			d := addDays(first, -7*k)
			n, s, err := c.menuplusWindowSales(t, d)
			if err != nil {
				return err
			}
			baseline = append(baseline, night{d, n, s})
		}
		base := []night{}
		for _, x := range baseline {
			if x.n > 0 {
				base = append(base, x)
			}
		}
		avg := func(xs []night) int64 {
			if len(xs) == 0 {
				return 0
			}
			var s int64
			for _, x := range xs {
				s += x.salesC
			}
			return roundJS(float64(s) / float64(len(xs)))
		}
		a, ba := avg(nights), avg(base)
		avgOrders := 0.0
		if len(nights) > 0 {
			var s int64
			for _, x := range nights {
				s += x.n
			}
			avgOrders = ledgerR1(float64(s) / float64(len(nights)))
		}
		var liftC, liftPct any
		if len(nights) > 0 && len(base) > 0 {
			liftC = a - ba
		}
		if len(nights) > 0 && ba != 0 {
			liftPct = ledgerR1(float64((a-ba)*100) / float64(ba))
		}
		return c.JSON(M{"night": c.menuplusTNView(t), "nights": view(nights), "baseline": view(baseline), "avgCents": a, "avgOrders": avgOrders, "baselineAvgCents": ba,
			"baselineNights": len(base), "liftCents": liftC, "liftPct": liftPct})
	})
}

func slicesContainsStr(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}
