package server

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of backbar.js (round 30): the wine cellar (bins, vintages, open bottles by the glass), draft kegs (on
// tap, swaps, yield), CO2 and propane tanks, rules for staff under 18, standing supplier orders, event order
// sheets for private rooms and catering, and the manager on duty.
// (The tables are created by migrations/0010_backbar.sql.)

func init() {
	modules = append(modules, (*App).registerBackbar)
	// backbar.js wraps h.shiftConflicts after people.js has set it; the Go files register in file name order,
	// so the wrap runs once every module is in.
	afterModules = append(afterModules, (*App).backbarWrapShiftConflicts)
}

var (
	backbarDayRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	backbarHMRE    = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	backbarColors  = []string{"red", "white", "rose", "sparkling", "dessert", "other"}
	backbarTimePat = `^(([01]\d|2[0-3]):[0-5]\d)?$`
)

/* ---------- JS-like helpers ---------- */

func backbarR1(x float64) float64 { return huddleR1(x) }

// backbarValidDay is validDay(d): a real YYYY-MM-DD calendar day.
func backbarValidDay(d string) bool {
	if !backbarDayRE.MatchString(d) {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

func backbarDow(d string) int { return dow(d) }

func backbarHmMin(t string) int {
	p := strings.SplitN(t, ":", 2)
	a, _ := strconv.Atoi(p[0])
	b := 0
	if len(p) > 1 {
		b, _ = strconv.Atoi(p[1])
	}
	return a*60 + b
}

// backbarAgeOn is ageOn(birth, day): whole years from a birth date to a day.
func backbarAgeOn(birth, day string) int {
	num := func(s string) []int {
		out := []int{}
		for _, p := range strings.Split(s, "-") {
			n, _ := strconv.Atoi(p)
			out = append(out, n)
		}
		for len(out) < 3 {
			out = append(out, 0)
		}
		return out
	}
	b, d := num(birth), num(day)
	age := d[0] - b[0]
	if d[1] < b[1] || (d[1] == b[1] && d[2] < b[2]) {
		age--
	}
	return age
}

// backbarSlice is str.slice(0, n) in UTF-16 code units.
func backbarSlice(s string, n int) string {
	u := utf16.Encode([]rune(s))
	if len(u) <= n {
		return s
	}
	return string(utf16.Decode(u[:n]))
}

// backbarNumber is Number(v) for a JSON value (NaN for things that do not convert).
func backbarNumber(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int64:
		return float64(x)
	case bool:
		if x {
			return 1
		}
		return 0
	case nil:
		return 0
	case string:
		if f, ok := huddleJSNumber(x); ok {
			return f
		}
	case []any:
		if len(x) == 0 {
			return 0
		}
		if len(x) == 1 {
			switch y := x[0].(type) {
			case []any, map[string]any:
				_ = y
			default:
				return backbarNumber(y)
			}
		}
	}
	return math.NaN()
}

func backbarIsInt(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) && f == math.Trunc(f) }

func backbarPlural(n int64, word string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func (c *C) backbarHM() string { return localNow(opsTZ(c)).Stamp[11:16] }

func (c *C) backbarBiz() string { return c.S()["business_name"] }

func (c *C) backbarSoldSince(itemID any, from string, to string) (int64, error) {
	q := `SELECT COALESCE(SUM(oi.qty),0) q FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND o.status <> 'void' AND o.paid_at > ?`
	args := []any{itemID, from}
	if to != "" {
		q += ` AND o.paid_at <= ?`
		args = append(args, to)
	}
	r, err := c.One(q, args...)
	if err != nil {
		return 0, err
	}
	return i64(r["q"]), nil
}

func (c *C) backbarCheckItem(id any) error {
	if id == nil {
		return nil
	}
	r, err := c.One(`SELECT 1 x FROM menu_items WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if r == nil {
		return notFound("That menu item is not on the menu")
	}
	return nil
}

func (c *C) backbarActive(table string, id any) (store.Row, error) {
	r, err := c.One(`SELECT * FROM `+table+` WHERE id = ? AND active = 1`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	return r, nil
}

/* ---------- wine cellar ---------- */

func backbarWineFields() []any {
	year := time.Now().UTC().Year()
	return []any{"bin", valid.String().Trim().Max(12).Default(""), "name", valid.String().Trim().Min(1).Max(80), "producer", valid.String().Trim().Max(80).Default(""),
		"vintage", valid.Int().Min(1900).Max(float64(year + 1)).Nullable().Optional(),
		"region", valid.String().Trim().Max(80).Default(""), "color", valid.Enum(backbarColors...).Default("red"), "sizeMl", valid.Int().Min(100).Max(6000).Default(750),
		"costCents", valid.Int().Min(0).Max(10_000_000).Default(0), "priceCents", valid.Int().Min(0).Max(10_000_000).Default(0),
		"glassPriceCents", valid.Int().Min(0).Max(1_000_000).Nullable().Optional(), "par", valid.Int().Min(0).Max(10_000).Default(0)}
}

func backbarColorIdx(s string) int {
	for i, c := range backbarColors {
		if c == s {
			return i
		}
	}
	return -1
}

func backbarWineView(w store.Row, m bool) M {
	par, on := i64(w["par"]), i64(w["on_hand"])
	v := M{"id": w["id"], "bin": str(w["bin"]), "name": w["name"], "producer": str(w["producer"]), "vintage": w["vintage"], "region": str(w["region"]), "color": w["color"],
		"sizeMl": w["size_ml"], "priceCents": w["price_cents"], "glassPriceCents": w["glass_price_cents"], "onHand": on, "par": par, "low": par > 0 && on < par}
	if m {
		v["costCents"] = w["cost_cents"]
		price, cost := i64(w["price_cents"]), i64(w["cost_cents"])
		if price > 0 {
			v["marginPct"] = backbarR1(float64((price-cost)*100) / float64(price))
		} else {
			v["marginPct"] = nil
		}
	}
	return v
}

/* ---------- draft kegs ---------- */

func backbarBeerFields() []any {
	return []any{"name", valid.String().Trim().Min(1).Max(80), "style", valid.String().Trim().Max(60).Default(""), "sizeL", valid.Number().Min(5).Max(200),
		"costCents", valid.Int().Min(0).Max(10_000_000).Default(0), "pourMl", valid.Number().Min(50).Max(1500).Default(473),
		"itemId", valid.Int().Positive().Nullable().Optional(), "par", valid.Int().Min(0).Max(1000).Default(0)}
}

func backbarPerKeg(b store.Row) int64 {
	return int64(math.Floor((f64(b["size_l"]) * 1000) / f64(b["pour_ml"])))
}

func (c *C) backbarCloseTap(t, b store.Row, now string) error {
	var sold any
	if truthy(b["item_id"]) {
		n, err := c.backbarSoldSince(b["item_id"], str(t["tapped_at"]), now)
		if err != nil {
			return err
		}
		sold = n
	}
	_, err := c.Run(`UPDATE keg_taps SET emptied_at = ?, sold_pours = ? WHERE id = ?`, now, sold, t["id"])
	return err
}

/* ---------- tanks ---------- */

func backbarTankFields() []any {
	return []any{"name", valid.String().Trim().Min(1).Max(60), "kind", valid.Enum("co2", "propane", "nitrogen", "beer_gas", "other"),
		"location", valid.String().Trim().Max(60).Default(""), "par", valid.Int().Min(0).Max(100).Default(0)}
}

/* ---------- staff under 18 ---------- */

type backbarRules struct {
	dayHours, weekHours float64
	latestEnd           string
}

func (c *C) backbarRules() backbarRules {
	s := c.S()
	r := backbarRules{sideworkNumOr(s["minor_day_hours"], 8), sideworkNumOr(s["minor_week_hours"], 40), "22:00"}
	if backbarHMRE.MatchString(s["minor_latest_end"]) {
		r.latestEnd = s["minor_latest_end"]
	}
	return r
}

func (c *C) backbarWeekStart(d string) string {
	s := payWeekStartDow(c.S())
	return addDays(d, -((backbarDow(d) - s + 7) % 7))
}

func (c *C) backbarMinorOn(uid any, day string) (bool, error) {
	m, err := c.One(`SELECT birth_date FROM minor_staff WHERE user_id = ?`, uid)
	if err != nil || m == nil {
		return false, err
	}
	return backbarAgeOn(str(m["birth_date"]), day) < 18, nil
}

func backbarSpanH(s, e string) float64 {
	d := backbarHmMin(e) - backbarHmMin(s)
	if e <= s {
		d += 1440 // an end not after the start is the next morning
	}
	return float64(d) / 60
}

func (c *C) backbarShiftsOf(uid any, from, to string) ([]store.Row, error) {
	return c.All(`SELECT id, start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ? ORDER BY start_local COLLATE "C", id`, uid, from, to)
}

func backbarHM(local any) string {
	s := str(local)
	if len(s) <= 11 {
		return ""
	}
	return s[11:]
}

// backbarMinorIssues is minorIssues(): what breaks the under-18 rules on this shift (extra = count it on top of
// what is saved).
func (c *C) backbarMinorIssues(uid any, date, start, end string, extra bool) ([]string, error) {
	out := []string{}
	minor, err := c.backbarMinorOn(uid, date)
	if err != nil || !minor {
		return out, err
	}
	r := c.backbarRules()
	sum := func(rows []store.Row) float64 {
		t := 0.0
		for _, s := range rows {
			t += backbarSpanH(backbarHM(s["start_local"]), backbarHM(s["end_local"]))
		}
		if extra {
			t += backbarSpanH(start, end)
		}
		return t
	}
	dayRows, err := c.backbarShiftsOf(uid, date, date)
	if err != nil {
		return nil, err
	}
	day := sum(dayRows)
	ws := c.backbarWeekStart(date)
	weekRows, err := c.backbarShiftsOf(uid, ws, addDays(ws, 6))
	if err != nil {
		return nil, err
	}
	week := sum(weekRows)
	if end > r.latestEnd || end <= start {
		out = append(out, "under 18: ends after "+r.latestEnd)
	}
	if day > r.dayHours {
		out = append(out, fmt.Sprintf("under 18: %s hours that day (limit %s)", fmtJSNum(backbarR1(day)), fmtJSNum(r.dayHours)))
	}
	if week > r.weekHours {
		out = append(out, fmt.Sprintf("under 18: %s hours that week (limit %s)", fmtJSNum(backbarR1(week)), fmtJSNum(r.weekHours)))
	}
	return out, nil
}

func (a *App) backbarWrapShiftConflicts() {
	base := a.G["shiftConflicts"]
	a.G["shiftConflicts"] = func(c *C, args ...any) (any, error) {
		out := []string{}
		if base != nil {
			v, err := base(c, args...)
			if err != nil {
				return nil, err
			}
			switch x := v.(type) {
			case []string:
				out = append(out, x...)
			case []any:
				for _, s := range x {
					out = append(out, str(s))
				}
			}
		}
		// the schedule row is saved before this runs
		extra, err := c.backbarMinorIssues(args[0], str(args[1]), str(args[2]), str(args[3]), false)
		if err != nil {
			return nil, err
		}
		return append(out, extra...), nil
	}
}

/* ---------- standing supplier orders ---------- */

func backbarSoSchema() *valid.ObjectS {
	return valid.Ordered("supplierId", valid.Int().Positive(), "name", valid.String().Trim().Min(1).Max(60), "dow", valid.Int().Min(0).Max(6),
		"mode", valid.Enum("fixed", "par").Default("fixed"),
		"lines", valid.Array(valid.Ordered("ingredientId", valid.Int().Positive(), "qty", valid.Number().Min(0).Max(1e6))).MinMsg(1, "Add at least one item").Max(100),
		"notes", valid.String().Trim().Max(300).Default(""))
}

func (c *C) backbarCheckSo(b valid.M) error {
	s, err := c.One(`SELECT 1 x FROM suppliers WHERE id = ? AND active = 1`, b["supplierId"])
	if err != nil {
		return err
	}
	if s == nil {
		return bad("Pick a supplier")
	}
	lines, _ := b["lines"].([]any)
	seen := map[int64]bool{}
	for _, l := range lines {
		seen[i64(l.(valid.M)["ingredientId"])] = true
	}
	if len(seen) != len(lines) {
		return bad("Each item once")
	}
	for _, l := range lines {
		g, err := c.One(`SELECT 1 x FROM ingredients WHERE id = ? AND active = 1`, l.(valid.M)["ingredientId"])
		if err != nil {
			return err
		}
		if g == nil {
			return notFound("That ingredient is not on the list")
		}
	}
	return nil
}

func backbarNextRun(x store.Row, today string) string {
	for i := 0; i < 7; i++ {
		d := addDays(today, i)
		if int64(backbarDow(d)) == i64(x["dow"]) && !(i == 0 && x["last_run"] != nil && str(x["last_run"]) == today) {
			return d
		}
	}
	return addDays(today, 7)
}

type backbarLine struct {
	ingredientID any
	name, unit   any
	setQty, qty  float64
	costCents    any
}

func (l backbarLine) view() M {
	return M{"ingredientId": l.ingredientID, "name": l.name, "unit": l.unit, "setQty": l.setQty, "qty": l.qty, "costCents": l.costCents}
}

func (c *C) backbarLinesFor(x store.Row) ([]backbarLine, error) {
	raw, ok := kdsPJ(x["lines"], []any{}).([]any)
	if !ok {
		raw = []any{}
	}
	out := []backbarLine{}
	for _, it := range raw {
		l, _ := it.(map[string]any)
		g, err := c.One(`SELECT id, name, unit, cost_cents, stock, par FROM ingredients WHERE id = ?`, l["ingredientId"])
		if err != nil {
			return nil, err
		}
		if g == nil {
			continue
		}
		setQty := f64(l["qty"])
		qty := setQty
		if str(x["mode"]) == "par" && g["par"] != nil {
			// up to par: from what is available (stock less what catering holds set aside)
			hq, err := c.caterholdQty(i64(g["id"]))
			if err != nil {
				return nil, err
			}
			qty = math.Max(0, backbarR1(f64(g["par"])-(f64(g["stock"])-hq)))
		}
		out = append(out, backbarLine{g["id"], g["name"], g["unit"], setQty, qty, g["cost_cents"]})
	}
	return out, nil
}

// backbarRunSo is runSo(x, userId): a draft purchase order from a standing order.
func (c *C) backbarRunSo(x store.Row, userID any) (int64, int, error) {
	all, err := c.backbarLinesFor(x)
	if err != nil {
		return 0, 0, err
	}
	lines := []backbarLine{}
	for _, l := range all {
		if l.qty > 0 {
			lines = append(lines, l)
		}
	}
	if len(lines) == 0 {
		return 0, 0, conflict("Everything is at par, nothing to order")
	}
	notes := str(x["name"])
	if truthy(x["notes"]) {
		notes += " · " + str(x["notes"])
	}
	r, err := c.Run(`INSERT INTO purchase_orders (supplier_id, notes, created_by, created_at) VALUES (?,?,?,?)`, x["supplier_id"], backbarSlice(notes, 300), userID, store.Now())
	if err != nil {
		return 0, 0, err
	}
	for _, l := range lines {
		if _, err := c.Run(`INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents) VALUES (?,?,?,?)`, r.LastID, l.ingredientID, l.qty, l.costCents); err != nil {
			return 0, 0, err
		}
	}
	if _, err := c.Run(`UPDATE standing_orders SET last_run = ? WHERE id = ?`, opsToday(c), x["id"]); err != nil {
		return 0, 0, err
	}
	// round 61: the supplier's next delivery day (supdelivery.go)
	if _, err := c.supdeliverySetDefault(r.LastID); err != nil {
		return 0, 0, err
	}
	c.Notify("purchasing")
	return r.LastID, len(lines), nil
}

// backbarStandingSweep is h.standingSweep: today's standing orders become draft purchase orders after 06:00.
func (c *C) backbarStandingSweep() error {
	today := opsToday(c)
	if c.backbarHM() < "06:00" {
		return nil
	}
	rows, err := c.All(`SELECT * FROM standing_orders WHERE active = 1 AND dow = ? AND (last_run IS NULL OR last_run <> ?) ORDER BY id`, backbarDow(today), today)
	if err != nil {
		return err
	}
	for _, x := range rows {
		_, n, err := c.backbarRunSo(x, nil)
		if err != nil {
			if _, e := c.Run(`UPDATE standing_orders SET last_run = ? WHERE id = ?`, today, x["id"]); e != nil {
				return e
			}
			continue
		}
		c.upkeepTellManagers(fmt.Sprintf("%s: %s is ready to send", c.backbarBiz(), str(x["name"])),
			fmt.Sprintf("A draft order with %s is waiting in Purchasing.", backbarPlural(int64(n), "item")), "/purchasing", fmt.Sprintf("standing-%v", x["id"]))
	}
	return nil
}

/* ---------- event order sheets ---------- */

func backbarTxt(n int) *valid.StringS { return valid.String().Trim().Max(n).Default("") }

func backbarSheetSchema() *valid.ObjectS {
	return valid.Ordered("title", valid.String().Trim().MinMsg(1, "Name the event").Max(120), "date", valid.String().Refine(backbarValidDay, "Pick a real date"),
		"startTime", valid.String().RegexMsg(backbarTimePat, "Use a time like 18:30").Default(""), "endTime", valid.String().RegexMsg(backbarTimePat, "Use a time like 18:30").Default(""),
		"guests", valid.Int().Min(0).Max(5000).Default(0), "contact", backbarTxt(80), "phone", backbarTxt(30),
		"menu", valid.Array(valid.Ordered("course", backbarTxt(40), "item", valid.String().Trim().Min(1).Max(120), "qty", valid.Int().Min(0).Max(5000).Default(0), "note", backbarTxt(200))).Max(60).Default([]any{}),
		"timeline", valid.Array(valid.Ordered("time", valid.String().RegexMsg(`^([01]\d|2[0-3]):[0-5]\d$`, "Use a time like 18:30"), "what", valid.String().Trim().Min(1).Max(200))).Max(40).Default([]any{}),
		"setup", backbarTxt(2000), "staffing", backbarTxt(1000), "bar", backbarTxt(1000), "allergies", backbarTxt(1000), "notes", backbarTxt(2000))
}

func backbarJSON(v any) string {
	if v == nil {
		v = []any{}
	}
	b, _ := json.Marshal(v)
	return string(b)
}

func backbarSortedTimeline(v any) string {
	l, _ := v.([]any)
	cp := append([]any{}, l...)
	sort.SliceStable(cp, func(i, j int) bool {
		return str(cp[i].(valid.M)["time"]) < str(cp[j].(valid.M)["time"])
	})
	return backbarJSON(cp)
}

func backbarSheetView(x store.Row) M {
	return M{"id": x["id"], "roomBookingId": orNil(x["room_booking_id"]), "title": x["title"], "date": x["date"], "startTime": x["start_time"], "endTime": x["end_time"],
		"guests": x["guests"], "contact": x["contact"], "phone": x["phone"], "menu": kdsPJ(x["menu"], []any{}), "timeline": kdsPJ(x["timeline"], []any{}), "setup": x["setup"],
		"staffing": x["staffing"], "bar": x["bar"], "allergies": x["allergies"], "notes": x["notes"], "status": x["status"], "updatedBy": orNil(x["by_name"]), "updatedAt": orNil(x["updated_at"])}
}

const backbarSheetSQL = `SELECT x.*, u.name by_name FROM event_sheets x LEFT JOIN users u ON u.id = x.updated_by`

func (c *C) backbarSheet(id any) (store.Row, error) {
	x, err := c.One(backbarSheetSQL+` WHERE x.id = ?`, id)
	if err != nil {
		return nil, err
	}
	if x == nil {
		return nil, notFound("Not found")
	}
	return x, nil
}

/* ---------- manager on duty ---------- */

func (c *C) backbarSplit() string {
	if s := c.S()["mod_split"]; backbarHMRE.MatchString(s) {
		return s
	}
	return "15:00"
}

func (c *C) backbarModDay(day string) (M, error) {
	set := map[string]M{}
	rows, err := c.All(`SELECT d.slot, d.user_id, u.name FROM mod_days d JOIN users u ON u.id = d.user_id WHERE d.day = ?`, day)
	if err != nil {
		return nil, err
	}
	for _, x := range rows {
		set[str(x["slot"])] = M{"userId": x["user_id"], "name": x["name"], "auto": false}
	}
	mgrs, err := c.All(`SELECT s.user_id, s.start_local, s.end_local, u.name FROM schedule s JOIN users u ON u.id = s.user_id WHERE substr(s.start_local,1,10) = ? AND u.active = 1 AND u.role IN ('manager','owner') ORDER BY s.start_local COLLATE "C", s.id`, day)
	if err != nil {
		return nil, err
	}
	sp := c.backbarSplit()
	// A shift whose end is not after its start ends the next morning, so it is the latest close.
	endAt := func(m store.Row) string {
		if backbarHM(m["end_local"]) <= backbarHM(m["start_local"]) {
			return addDays(day, 1) + " " + backbarHM(m["end_local"])
		}
		return str(m["end_local"])
	}
	open, closeL := []store.Row{}, []store.Row{}
	for _, m := range mgrs {
		if backbarHM(m["start_local"]) < sp {
			open = append(open, m)
		}
		if endAt(m) > day+" "+sp {
			closeL = append(closeL, m)
		}
	}
	sort.SliceStable(closeL, func(i, j int) bool {
		a, b := closeL[i], closeL[j]
		if x := upkeepCmp(endAt(b), endAt(a)); x != 0 {
			return x < 0
		}
		return upkeepCmp(str(a["start_local"]), str(b["start_local"])) < 0
	})
	auto := func(l []store.Row) any {
		if len(l) == 0 {
			return nil
		}
		return M{"userId": l[0]["user_id"], "name": l[0]["name"], "auto": true}
	}
	out := M{"day": day}
	if s, ok := set["open"]; ok {
		out["open"] = s
	} else {
		out["open"] = auto(open)
	}
	if s, ok := set["close"]; ok {
		out["close"] = s
	} else {
		out["close"] = auto(closeL)
	}
	return out, nil
}

func backbarSlotName(v any) any {
	if m, ok := v.(M); ok {
		return orNil(m["name"])
	}
	return nil
}

func (a *App) registerBackbar(rt *router) {
	/* ================= wine cellar ================= */
	rt.staff("GET /wines", "staff", func(c *C) error {
		m := officeIsMgr(c)
		rows, err := c.All(`SELECT * FROM wines WHERE active = 1`)
		if err != nil {
			return err
		}
		sort.SliceStable(rows, func(i, j int) bool {
			a, b := rows[i], rows[j]
			if x, y := backbarColorIdx(str(a["color"])), backbarColorIdx(str(b["color"])); x != y {
				return x < y
			}
			if x := upkeepCmp(str(a["bin"]), str(b["bin"])); x != 0 {
				return x < 0
			}
			if x := upkeepCmp(str(a["name"]), str(b["name"])); x != 0 {
				return x < 0
			}
			return i64(a["id"]) < i64(b["id"])
		})
		list, reorder := []M{}, []M{}
		var bottles, value int64
		for _, w := range rows {
			list = append(list, backbarWineView(w, m))
			par, on := i64(w["par"]), i64(w["on_hand"])
			if par > 0 && on < par {
				reorder = append(reorder, M{"id": w["id"], "name": w["name"], "vintage": w["vintage"], "need": par - on})
			}
			bottles += on
			value += on * i64(w["cost_cents"])
		}
		out := M{"list": list, "reorder": reorder}
		if m {
			out["totals"] = M{"bottles": bottles, "valueCents": value}
		}
		return c.JSON(out)
	})
	rt.staff("POST /wines", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(append(backbarWineFields(), "onHand", valid.Int().Min(0).Max(10_000).Default(0))...))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO wines (bin, name, producer, vintage, region, color, size_ml, cost_cents, price_cents, glass_price_cents, on_hand, par) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
			b["bin"], b["name"], b["producer"], b["vintage"], b["region"], b["color"], b["sizeMl"], b["costCents"], b["priceCents"], b["glassPriceCents"], b["onHand"], b["par"])
		if err != nil {
			return err
		}
		if i64(b["onHand"]) != 0 {
			if _, err := c.Run(`INSERT INTO wine_moves (wine_id, kind, qty, user_id, at) VALUES (?, 'received', ?, ?, ?)`, r.LastID, b["onHand"], c.U.ID, store.Now()); err != nil {
				return err
			}
		}
		if err := c.Audit("wine.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("wine")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /wines/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.backbarActive("wines", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered(backbarWineFields()...))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE wines SET bin = ?, name = ?, producer = ?, vintage = ?, region = ?, color = ?, size_ml = ?, cost_cents = ?, price_cents = ?, glass_price_cents = ?, par = ? WHERE id = ?`,
			b["bin"], b["name"], b["producer"], b["vintage"], b["region"], b["color"], b["sizeMl"], b["costCents"], b["priceCents"], b["glassPriceCents"], b["par"], w["id"]); err != nil {
			return err
		}
		c.Notify("wine")
		return c.OK()
	})
	rt.staff("DELETE /wines/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.backbarActive("wines", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE wines SET active = 0 WHERE id = ?`, w["id"]); err != nil {
			return err
		}
		c.Notify("wine")
		return c.OK()
	})
	rt.staff("POST /wines/{id}/move", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.backbarActive("wines", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("kind", valid.Enum("received", "sold", "comp", "broken", "count"), "qty", valid.Int().Min(0).Max(10_000), "note", valid.String().Trim().Max(200).Optional()))
		if err != nil {
			return err
		}
		kind := str(b["kind"])
		if (kind == "received" || kind == "comp" || kind == "count") && !officeIsMgr(c) {
			return forbidden("Not allowed for your role")
		}
		bq := i64(b["qty"])
		if kind != "count" && bq < 1 {
			return bad("qty: Too small: expected number to be >=1")
		}
		was, par := i64(w["on_hand"]), i64(w["par"])
		next, qty := was, bq
		switch kind {
		case "received":
			next += bq
		case "count":
			qty, next = bq-was, bq
		default:
			if bq > was {
				return conflict(fmt.Sprintf("Only %d on hand", was))
			}
			next -= bq
			qty = -bq
		}
		if _, err := c.Run(`UPDATE wines SET on_hand = ? WHERE id = ?`, next, w["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO wine_moves (wine_id, kind, qty, note, user_id, at) VALUES (?,?,?,?,?,?)`, w["id"], kind, qty, orNil(b["note"]), c.U.ID, store.Now()); err != nil {
			return err
		}
		if par > 0 && next < par && !(was < par) {
			c.upkeepTellManagers(fmt.Sprintf("%s: reorder %s", c.backbarBiz(), str(w["name"])), fmt.Sprintf("%s left, par is %d.", backbarPlural(next, "bottle"), par), "/wine", fmt.Sprintf("wine-%v", w["id"]))
		}
		sign := ""
		if qty > 0 {
			sign = "+"
		}
		if err := c.Audit("wine."+kind, fmt.Sprintf("%s: %s%d", str(w["name"]), sign, qty)); err != nil {
			return err
		}
		c.Notify("wine")
		return c.JSON(M{"ok": true, "onHand": next, "change": qty})
	})
	rt.staff("GET /wines/{id}/moves", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.backbarActive("wines", id)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT m.*, u.name by_name FROM wine_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.wine_id = ? ORDER BY m.at DESC, m.id DESC LIMIT 50`, w["id"])
		if err != nil {
			return err
		}
		out := []M{}
		for _, m := range rows {
			out = append(out, M{"id": m["id"], "kind": m["kind"], "qty": m["qty"], "note": str(m["note"]), "by": orNil(m["by_name"]), "at": m["at"]})
		}
		return c.JSON(out)
	})
	rt.staff("POST /wines/{id}/open", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		w, err := c.backbarActive("wines", id)
		if err != nil {
			return err
		}
		if i64(w["on_hand"]) < 1 {
			return conflict("None left to open")
		}
		now := store.Now()
		if _, err := c.Run(`UPDATE wines SET on_hand = on_hand - 1 WHERE id = ?`, w["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO wine_moves (wine_id, kind, qty, user_id, at) VALUES (?, 'opened', -1, ?, ?)`, w["id"], c.U.ID, now); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO wine_open (wine_id, opened_at, user_id) VALUES (?,?,?)`, w["id"], now, c.U.ID)
		if err != nil {
			return err
		}
		c.Notify("wine")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("GET /wines-open", "staff", func(c *C) error {
		now := store.Now()
		rows, err := c.All(`SELECT o.*, w.name, w.vintage, w.glass_price_cents FROM wine_open o JOIN wines w ON w.id = o.wine_id WHERE o.closed_at IS NULL ORDER BY o.opened_at, o.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, o := range rows {
			days := math.Floor(math.Max(0, upkeepMinutesBetween(str(o["opened_at"]), now)) / 1440)
			out = append(out, M{"id": o["id"], "wineId": o["wine_id"], "name": o["name"], "vintage": o["vintage"], "glassPriceCents": o["glass_price_cents"], "openedAt": o["opened_at"], "days": int64(days)})
		}
		return c.JSON(out)
	})
	rt.staff("POST /wines-open/{id}/finish", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM wine_open WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Not found")
		}
		if truthy(o["closed_at"]) {
			return conflict("Already finished")
		}
		if _, err := c.Run(`UPDATE wine_open SET closed_at = ? WHERE id = ?`, store.Now(), o["id"]); err != nil {
			return err
		}
		c.Notify("wine")
		return c.OK()
	})

	/* ================= draft kegs ================= */
	rt.staff("GET /kegs", "staff", func(c *C) error {
		m := officeIsMgr(c)
		beers, err := c.All(`SELECT * FROM keg_beers WHERE active = 1 ORDER BY name, id`)
		if err != nil {
			return err
		}
		all, err := c.All(`SELECT * FROM keg_beers`)
		if err != nil {
			return err
		}
		byID := map[int64]store.Row{}
		for _, b := range all {
			byID[i64(b["id"])] = b
		}
		tapRows, err := c.All(`SELECT * FROM keg_taps WHERE emptied_at IS NULL ORDER BY line, id`)
		if err != nil {
			return err
		}
		taps := []M{}
		for _, t := range tapRows {
			b := byID[i64(t["beer_id"])]
			var sold, pct any
			if truthy(b["item_id"]) {
				n, err := c.backbarSoldSince(b["item_id"], str(t["tapped_at"]), "")
				if err != nil {
					return err
				}
				sold = n
				pct = int64(math.Max(0, float64(roundJS(100-(float64(n)*f64(b["pour_ml"])*100)/(f64(b["size_l"])*1000)))))
			}
			taps = append(taps, M{"id": t["id"], "beerId": b["id"], "name": b["name"], "line": t["line"], "tappedAt": t["tapped_at"], "soldPours": sold, "poursPerKeg": backbarPerKeg(b), "pctLeft": pct})
		}
		sort.SliceStable(taps, func(i, j int) bool {
			if x := upkeepCmp(str(taps[i]["line"]), str(taps[j]["line"])); x != 0 {
				return x < 0
			}
			return i64(taps[i]["id"]) < i64(taps[j]["id"])
		})
		histRows, err := c.All(`SELECT * FROM keg_taps WHERE emptied_at IS NOT NULL ORDER BY emptied_at DESC, id DESC LIMIT 20`)
		if err != nil {
			return err
		}
		history := []M{}
		for _, t := range histRows {
			b := byID[i64(t["beer_id"])]
			var yield any
			if t["sold_pours"] != nil {
				yield = roundJS(float64(i64(t["sold_pours"])*100) / float64(backbarPerKeg(b)))
			}
			history = append(history, M{"id": t["id"], "beerId": b["id"], "name": b["name"], "line": t["line"], "tappedAt": t["tapped_at"], "emptiedAt": t["emptied_at"],
				"days": backbarR1(math.Max(0, upkeepMinutesBetween(str(t["tapped_at"]), str(t["emptied_at"]))) / 1440), "soldPours": t["sold_pours"], "poursPerKeg": backbarPerKeg(b), "yieldPct": yield})
		}
		list, reorder := []M{}, []M{}
		for _, b := range beers {
			par, full := i64(b["par"]), i64(b["full_on_hand"])
			onTap := []any{}
			for _, t := range taps {
				if i64(t["beerId"]) == i64(b["id"]) {
					onTap = append(onTap, t["line"])
				}
			}
			v := M{"id": b["id"], "name": b["name"], "style": str(b["style"]), "sizeL": b["size_l"], "pourMl": b["pour_ml"], "itemId": orNil(b["item_id"]), "fullOnHand": full, "par": par,
				"low": par > 0 && full < par, "poursPerKeg": backbarPerKeg(b), "onTap": onTap}
			if m {
				v["costCents"] = b["cost_cents"]
				v["pourCostCents"] = roundJS(f64(b["cost_cents"]) / float64(backbarPerKeg(b)))
			}
			list = append(list, v)
			if par > 0 && full < par {
				reorder = append(reorder, M{"id": b["id"], "name": b["name"], "need": par - full})
			}
		}
		return c.JSON(M{"beers": list, "taps": taps, "history": history, "reorder": reorder})
	})
	rt.staff("POST /kegs", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(append(backbarBeerFields(), "fullOnHand", valid.Int().Min(0).Max(1000).Default(0))...))
		if err != nil {
			return err
		}
		if err := c.backbarCheckItem(b["itemId"]); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO keg_beers (name, style, size_l, cost_cents, pour_ml, item_id, full_on_hand, par) VALUES (?,?,?,?,?,?,?,?)`,
			b["name"], b["style"], valid.ToFloat(b["sizeL"]), b["costCents"], valid.ToFloat(b["pourMl"]), b["itemId"], b["fullOnHand"], b["par"])
		if err != nil {
			return err
		}
		if err := c.Audit("keg.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("kegs")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /kegs/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("keg_beers", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered(backbarBeerFields()...))
		if err != nil {
			return err
		}
		if err := c.backbarCheckItem(b["itemId"]); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE keg_beers SET name = ?, style = ?, size_l = ?, cost_cents = ?, pour_ml = ?, item_id = ?, par = ? WHERE id = ?`,
			b["name"], b["style"], valid.ToFloat(b["sizeL"]), b["costCents"], valid.ToFloat(b["pourMl"]), b["itemId"], b["par"], x["id"]); err != nil {
			return err
		}
		c.Notify("kegs")
		return c.OK()
	})
	rt.staff("DELETE /kegs/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("keg_beers", id)
		if err != nil {
			return err
		}
		on, err := c.One(`SELECT 1 x FROM keg_taps WHERE beer_id = ? AND emptied_at IS NULL`, x["id"])
		if err != nil {
			return err
		}
		if on != nil {
			return conflict("It is still on tap")
		}
		if _, err := c.Run(`UPDATE keg_beers SET active = 0 WHERE id = ?`, x["id"]); err != nil {
			return err
		}
		c.Notify("kegs")
		return c.OK()
	})
	rt.staff("POST /kegs/{id}/received", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("keg_beers", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("qty", valid.Int().Min(1).Max(1000)))
		if err != nil {
			return err
		}
		qty := i64(b["qty"])
		if _, err := c.Run(`UPDATE keg_beers SET full_on_hand = full_on_hand + ? WHERE id = ?`, qty, x["id"]); err != nil {
			return err
		}
		if err := c.Audit("keg.received", fmt.Sprintf("%d × %s", qty, str(x["name"]))); err != nil {
			return err
		}
		c.Notify("kegs")
		return c.JSON(M{"ok": true, "fullOnHand": i64(x["full_on_hand"]) + qty})
	})
	rt.staff("POST /kegs/{id}/tap", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("keg_beers", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("line", valid.String().Trim().MinMsg(1, "Say which tap line").Max(20)))
		if err != nil {
			return err
		}
		line := str(b["line"])
		full, par := i64(x["full_on_hand"]), i64(x["par"])
		if full < 1 {
			return conflict(fmt.Sprintf("No full kegs of %s left", str(x["name"])))
		}
		now := store.Now()
		var replaced any
		open, err := c.All(`SELECT * FROM keg_taps WHERE line = ? AND emptied_at IS NULL ORDER BY id`, line)
		if err != nil {
			return err
		}
		for _, t := range open {
			ob, err := c.One(`SELECT * FROM keg_beers WHERE id = ?`, t["beer_id"])
			if err != nil {
				return err
			}
			if err := c.backbarCloseTap(t, ob, now); err != nil {
				return err
			}
			replaced = ob["name"]
		}
		if _, err := c.Run(`UPDATE keg_beers SET full_on_hand = full_on_hand - 1 WHERE id = ?`, x["id"]); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO keg_taps (beer_id, line, tapped_at, user_id) VALUES (?,?,?,?)`, x["id"], line, now, c.U.ID)
		if err != nil {
			return err
		}
		left := full - 1
		if par > 0 && left < par && !(full < par) {
			c.upkeepTellManagers(fmt.Sprintf("%s: order more %s", c.backbarBiz(), str(x["name"])), fmt.Sprintf("%s left, par is %d.", backbarPlural(left, "full keg"), par), "/kegs", fmt.Sprintf("keg-%v", x["id"]))
		}
		if err := c.Audit("keg.tap", fmt.Sprintf("%s on %s", str(x["name"]), line)); err != nil {
			return err
		}
		c.Notify("kegs")
		return c.JSON(M{"ok": true, "id": r.LastID, "replaced": replaced, "fullOnHand": left})
	})
	rt.staff("POST /kegs/taps/{id}/empty", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.One(`SELECT * FROM keg_taps WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if t == nil {
			return notFound("Not found")
		}
		if truthy(t["emptied_at"]) {
			return conflict("Already empty")
		}
		b, err := c.One(`SELECT * FROM keg_beers WHERE id = ?`, t["beer_id"])
		if err != nil {
			return err
		}
		if err := c.backbarCloseTap(t, b, store.Now()); err != nil {
			return err
		}
		c.Notify("kegs")
		return c.OK()
	})

	/* ================= CO2 and propane tanks ================= */
	rt.staff("GET /tanks", "staff", func(c *C) error {
		since, now := sideworkAgo(90), store.Now()
		rows, err := c.All(`SELECT * FROM tanks WHERE active = 1 ORDER BY kind, name, id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, t := range rows {
			sw, err := c.All(`SELECT at FROM tank_swaps WHERE tank_id = ? AND at >= ? ORDER BY at, id`, t["id"], since)
			if err != nil {
				return err
			}
			l, err := c.One(`SELECT at FROM tank_swaps WHERE tank_id = ? ORDER BY at DESC, id DESC LIMIT 1`, t["id"])
			if err != nil {
				return err
			}
			var last any
			if l != nil {
				last = orNil(l["at"])
			}
			var avgOut, next any
			if len(sw) >= 2 {
				avg := upkeepMinutesBetween(str(sw[0]["at"]), str(sw[len(sw)-1]["at"])) / 1440 / float64(len(sw)-1)
				avgOut = backbarR1(avg)
				if last != nil {
					next = backbarR1(math.Max(0, avg-upkeepMinutesBetween(str(last), now)/1440))
				}
			}
			par, full := i64(t["par"]), i64(t["full_on_hand"])
			out = append(out, M{"id": t["id"], "name": t["name"], "kind": t["kind"], "location": str(t["location"]), "fullOnHand": full, "par": par, "low": par > 0 && full < par,
				"levelPct": t["level_pct"], "levelAt": orNil(t["level_at"]), "lastSwap": last, "swaps90": len(sw), "avgDays": avgOut, "nextSwapIn": next})
		}
		return c.JSON(out)
	})
	rt.staff("POST /tanks", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered(append(backbarTankFields(), "fullOnHand", valid.Int().Min(0).Max(100).Default(0))...))
		if err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO tanks (name, kind, location, full_on_hand, par) VALUES (?,?,?,?,?)`, b["name"], b["kind"], b["location"], b["fullOnHand"], b["par"])
		if err != nil {
			return err
		}
		c.Notify("tanks")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /tanks/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.backbarActive("tanks", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered(backbarTankFields()...))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE tanks SET name = ?, kind = ?, location = ?, par = ? WHERE id = ?`, b["name"], b["kind"], b["location"], b["par"], t["id"]); err != nil {
			return err
		}
		c.Notify("tanks")
		return c.OK()
	})
	rt.staff("DELETE /tanks/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.backbarActive("tanks", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE tanks SET active = 0 WHERE id = ?`, t["id"]); err != nil {
			return err
		}
		c.Notify("tanks")
		return c.OK()
	})
	rt.staff("POST /tanks/{id}/swap", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.backbarActive("tanks", id)
		if err != nil {
			return err
		}
		full, par := i64(t["full_on_hand"]), i64(t["par"])
		if full < 1 {
			return conflict("No full tanks left")
		}
		now := store.Now()
		if _, err := c.Run(`UPDATE tanks SET full_on_hand = full_on_hand - 1, level_pct = 100, level_at = ? WHERE id = ?`, now, t["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO tank_swaps (tank_id, user_id, at) VALUES (?,?,?)`, t["id"], c.U.ID, now); err != nil {
			return err
		}
		left := full - 1
		if par > 0 && left < par && !(full < par) {
			c.upkeepTellManagers(fmt.Sprintf("%s: order %s", c.backbarBiz(), str(t["name"])), fmt.Sprintf("%s left, par is %d.", backbarPlural(left, "full tank"), par), "/tanks", fmt.Sprintf("tank-%v", t["id"]))
		}
		if err := c.Audit("tank.swap", str(t["name"])); err != nil {
			return err
		}
		c.Notify("tanks")
		return c.JSON(M{"ok": true, "fullOnHand": left})
	})
	rt.staff("POST /tanks/{id}/level", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.backbarActive("tanks", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("pct", valid.Int().Min(0).Max(100)))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE tanks SET level_pct = ?, level_at = ? WHERE id = ?`, b["pct"], store.Now(), t["id"]); err != nil {
			return err
		}
		c.Notify("tanks")
		return c.OK()
	})
	rt.staff("POST /tanks/{id}/received", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		t, err := c.backbarActive("tanks", id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("qty", valid.Int().Min(1).Max(100)))
		if err != nil {
			return err
		}
		qty := i64(b["qty"])
		if _, err := c.Run(`UPDATE tanks SET full_on_hand = full_on_hand + ? WHERE id = ?`, qty, t["id"]); err != nil {
			return err
		}
		c.Notify("tanks")
		return c.JSON(M{"ok": true, "fullOnHand": i64(t["full_on_hand"]) + qty})
	})

	/* ================= staff under 18 ================= */
	rt.staff("GET /minors", "manager", func(c *C) error {
		today, r := opsToday(c), c.backbarRules()
		rows, err := c.All(`SELECT u.id, u.name, m.birth_date FROM minor_staff m JOIN users u ON u.id = m.user_id WHERE u.active = 1 ORDER BY u.name COLLATE "C", u.id`)
		if err != nil {
			return err
		}
		people, warnings := []M{}, []M{}
		for _, p := range rows {
			birth := str(p["birth_date"])
			age := backbarAgeOn(birth, today)
			if age >= 18 {
				continue
			}
			y, _ := strconv.Atoi(birth[:4])
			turns18 := strconv.Itoa(y+18) + birth[4:]
			people = append(people, M{"userId": p["id"], "name": p["name"], "birthDate": birth, "age": age, "turns18": turns18})
		}
		for _, p := range people {
			shifts, err := c.backbarShiftsOf(p["userId"], today, addDays(today, 13))
			if err != nil {
				return err
			}
			for _, s := range shifts {
				d := str(s["start_local"])[:10]
				if d >= str(p["turns18"]) {
					continue
				}
				st, en := backbarHM(s["start_local"]), backbarHM(s["end_local"])
				iss, err := c.backbarMinorIssues(p["userId"], d, st, en, false)
				if err != nil {
					return err
				}
				if len(iss) > 0 {
					warnings = append(warnings, M{"userId": p["userId"], "name": p["name"], "date": d, "start": st, "end": en, "problems": iss})
				}
			}
		}
		return c.JSON(M{"rules": M{"dayHours": r.dayHours, "weekHours": r.weekHours, "latestEnd": r.latestEnd}, "people": people, "warnings": warnings})
	})
	rt.staff("PUT /minors/{userId}", "manager", func(c *C) error {
		n, ok := huddleJSNumber(c.Param("userId"))
		if !ok || !backbarIsInt(n) || n <= 0 {
			return notFound("Not found")
		}
		uid := int64(n)
		b, err := c.Body(valid.Ordered("birthDate", valid.String().Nullable()))
		if err != nil {
			return err
		}
		u, err := c.One(`SELECT id, name FROM users WHERE id = ? AND active = 1`, uid)
		if err != nil {
			return err
		}
		if u == nil {
			return notFound("Not found")
		}
		if b["birthDate"] == nil {
			if _, err := c.Run(`DELETE FROM minor_staff WHERE user_id = ?`, uid); err != nil {
				return err
			}
			c.Notify("staff")
			return c.OK()
		}
		birth := str(b["birthDate"])
		if !backbarValidDay(birth) {
			return bad("Pick a real birth date")
		}
		age := backbarAgeOn(birth, opsToday(c))
		if age < 12 {
			return bad("That makes them younger than 12")
		}
		if age >= 18 {
			return bad("They are 18 or older, so these rules do not apply")
		}
		if _, err := c.Run(`INSERT INTO minor_staff (user_id, birth_date) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET birth_date = excluded.birth_date`, uid, birth); err != nil {
			return err
		}
		if err := c.Audit("staff.minor", str(u["name"])); err != nil {
			return err
		}
		c.Notify("staff")
		return c.JSON(M{"ok": true, "age": age})
	})

	/* ================= standing supplier orders ================= */
	rt.staff("GET /standing-orders", "manager", func(c *C) error {
		today := opsToday(c)
		rows, err := c.All(`SELECT x.*, s.name supplier FROM standing_orders x LEFT JOIN suppliers s ON s.id = x.supplier_id WHERE x.active = 1 ORDER BY x.dow, x.name, x.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, x := range rows {
			ls, err := c.backbarLinesFor(x)
			if err != nil {
				return err
			}
			lines := []M{}
			for _, l := range ls {
				lines = append(lines, l.view())
			}
			// round 61: the delivery day an order placed on the next run arrives (supdelivery.go)
			sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, x["supplier_id"])
			if err != nil {
				return err
			}
			next := backbarNextRun(x, today)
			out = append(out, M{"id": x["id"], "supplierId": x["supplier_id"], "supplier": str(x["supplier"]), "name": x["name"], "dow": x["dow"], "mode": x["mode"], "notes": str(x["notes"]),
				"lastRun": orNil(x["last_run"]), "nextRun": next, "lines": lines, "arrivesOn": supdeliveryFrom(sup, str(next))})
		}
		return c.JSON(out)
	})
	rt.staff("POST /standing-orders", "manager", func(c *C) error {
		b, err := c.Body(backbarSoSchema())
		if err != nil {
			return err
		}
		if err := c.backbarCheckSo(b); err != nil {
			return err
		}
		r, err := c.Run(`INSERT INTO standing_orders (supplier_id, name, dow, mode, lines, notes, created_by) VALUES (?,?,?,?,?,?,?)`, b["supplierId"], b["name"], b["dow"], b["mode"], backbarJSON(b["lines"]), b["notes"], c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("standing.add", str(b["name"])); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /standing-orders/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("standing_orders", id)
		if err != nil {
			return err
		}
		b, err := c.Body(backbarSoSchema())
		if err != nil {
			return err
		}
		if err := c.backbarCheckSo(b); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE standing_orders SET supplier_id = ?, name = ?, dow = ?, mode = ?, lines = ?, notes = ? WHERE id = ?`, b["supplierId"], b["name"], b["dow"], b["mode"], backbarJSON(b["lines"]), b["notes"], x["id"]); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.OK()
	})
	rt.staff("DELETE /standing-orders/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("standing_orders", id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE standing_orders SET active = 0 WHERE id = ?`, x["id"]); err != nil {
			return err
		}
		c.Notify("purchasing")
		return c.OK()
	})
	rt.staff("POST /standing-orders/{id}/run", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarActive("standing_orders", id)
		if err != nil {
			return err
		}
		po, n, err := c.backbarRunSo(x, c.U.ID)
		if err != nil {
			return err
		}
		if err := c.Audit("standing.run", str(x["name"])); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "poId": po, "lines": n})
	})
	a.G["standingSweep"] = func(c *C, args ...any) (any, error) { return nil, c.backbarStandingSweep() }
	// round 60: the same run tells managers once about each supplier order past its expected day, from 8:00 (poexpect.go)
	a.every("standing orders", 15*time.Minute, func(c *C) error {
		if err := c.backbarStandingSweep(); err != nil {
			return err
		}
		if c.backbarHM() < "08:00" {
			return nil
		}
		_, err := c.poexpectLateSweep()
		return err
	})

	/* ================= event order sheets ================= */
	rt.staff("GET /event-sheets", "staff", func(c *C) error {
		var rows []store.Row
		var err error
		if c.Q("all") == "1" {
			rows, err = c.All(backbarSheetSQL + ` ORDER BY x.date DESC, x.start_time DESC, x.id DESC LIMIT 100`)
		} else {
			rows, err = c.All(backbarSheetSQL+` WHERE x.date >= ? ORDER BY x.date, x.start_time, x.id`, opsToday(c))
		}
		if err != nil {
			return err
		}
		out := []M{}
		for _, x := range rows {
			out = append(out, M{"id": x["id"], "title": x["title"], "date": x["date"], "startTime": x["start_time"], "endTime": x["end_time"], "guests": x["guests"], "status": x["status"],
				"roomBookingId": orNil(x["room_booking_id"])})
		}
		return c.JSON(out)
	})
	rt.staff("GET /event-sheets/{id}", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarSheet(id)
		if err != nil {
			return err
		}
		return c.JSON(backbarSheetView(x))
	})
	rt.staff("POST /event-sheets", "manager", func(c *C) error {
		raw := c.Raw()
		var body any = raw
		if raw == nil {
			body = map[string]any{}
		}
		var rb any
		if obj, ok := body.(map[string]any); ok {
			rb = obj["roomBookingId"]
			if rb != nil {
				n := backbarNumber(rb)
				var bk store.Row
				if backbarIsInt(n) && math.Abs(n) < 1<<62 {
					var err error
					bk, err = c.One(`SELECT b.*, r.name room FROM room_bookings b LEFT JOIN rooms r ON r.id = b.room_id WHERE b.id = ?`, int64(n))
					if err != nil {
						return err
					}
				}
				if bk == nil {
					return notFound("Not found")
				}
				rb = int64(n)
				dup, err := c.One(`SELECT 1 x FROM event_sheets WHERE room_booking_id = ?`, rb)
				if err != nil {
					return err
				}
				if dup != nil {
					return conflict("That booking already has an event sheet")
				}
				title := str(bk["name"])
				if truthy(bk["occasion"]) {
					title += " · " + str(bk["occasion"])
				}
				if truthy(bk["room"]) {
					title += " (" + str(bk["room"]) + ")"
				}
				merged := map[string]any{"title": backbarSlice(title, 120), "date": bk["date"], "startTime": bk["start_time"], "endTime": bk["end_time"], "guests": bk["guests"],
					"contact": backbarSlice(str(bk["name"]), 80), "phone": backbarSlice(str(bk["phone"]), 30), "notes": backbarSlice(str(bk["notes"]), 2000)}
				for k, v := range obj {
					merged[k] = v
				}
				delete(merged, "roomBookingId")
				body = merged
			}
		}
		b, err := valid.Obj(backbarSheetSchema(), body)
		if err != nil {
			return bad(err.Error())
		}
		now := store.Now()
		r, err := c.Run(`INSERT INTO event_sheets (room_booking_id, title, date, start_time, end_time, guests, contact, phone, menu, timeline, setup, staffing, bar, allergies, notes, updated_by, updated_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, rb, b["title"], b["date"], b["startTime"], b["endTime"], b["guests"], b["contact"], b["phone"], backbarJSON(b["menu"]),
			backbarSortedTimeline(b["timeline"]), b["setup"], b["staffing"], b["bar"], b["allergies"], b["notes"], c.U.ID, now, now)
		if err != nil {
			return err
		}
		if err := c.Audit("event.sheet", str(b["title"])); err != nil {
			return err
		}
		c.Notify("events")
		return c.JSON(M{"ok": true, "id": r.LastID})
	})
	rt.staff("PUT /event-sheets/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarSheet(id)
		if err != nil {
			return err
		}
		b, err := c.Body(backbarSheetSchema())
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE event_sheets SET title = ?, date = ?, start_time = ?, end_time = ?, guests = ?, contact = ?, phone = ?, menu = ?, timeline = ?, setup = ?, staffing = ?, bar = ?, allergies = ?, notes = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
			b["title"], b["date"], b["startTime"], b["endTime"], b["guests"], b["contact"], b["phone"], backbarJSON(b["menu"]), backbarSortedTimeline(b["timeline"]), b["setup"], b["staffing"],
			b["bar"], b["allergies"], b["notes"], c.U.ID, store.Now(), x["id"]); err != nil {
			return err
		}
		c.Notify("events")
		return c.OK()
	})
	rt.staff("POST /event-sheets/{id}/status", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarSheet(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("status", valid.Enum("draft", "final")))
		if err != nil {
			return err
		}
		status := str(b["status"])
		if _, err := c.Run(`UPDATE event_sheets SET status = ?, updated_by = ?, updated_at = ? WHERE id = ?`, status, c.U.ID, store.Now(), x["id"]); err != nil {
			return err
		}
		if status == "final" && str(x["status"]) != "final" && str(x["date"]) <= addDays(opsToday(c), 7) {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": c.backbarBiz() + ": event sheet ready",
				"body": fmt.Sprintf("%s on %s. Read it before the shift.", str(x["title"]), str(x["date"])), "tag": fmt.Sprintf("event-%v", x["id"]), "url": "/event-sheets"}, 0)
		}
		c.Notify("events")
		return c.OK()
	})
	rt.staff("DELETE /event-sheets/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		x, err := c.backbarSheet(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM event_sheets WHERE id = ?`, x["id"]); err != nil {
			return err
		}
		c.Notify("events")
		return c.OK()
	})
	a.G["eventsOn"] = func(c *C, args ...any) (any, error) {
		rows, err := c.All(`SELECT title, start_time, guests, status FROM event_sheets WHERE date = ? ORDER BY start_time, id`, str(args[0]))
		if err != nil {
			return nil, err
		}
		out := []M{}
		for _, x := range rows {
			out = append(out, M{"title": x["title"], "start": x["start_time"], "guests": x["guests"], "final": str(x["status"]) == "final"})
		}
		return out, nil
	}

	/* ================= manager on duty ================= */
	a.G["modFor"] = func(c *C, args ...any) (any, error) {
		m, err := c.backbarModDay(str(args[0]))
		if err != nil {
			return nil, err
		}
		if m["open"] == nil && m["close"] == nil {
			return nil, nil
		}
		return M{"open": backbarSlotName(m["open"]), "close": backbarSlotName(m["close"])}, nil
	}
	rt.staff("GET /mod", "staff", func(c *C) error {
		today := opsToday(c)
		from := c.Q("from")
		if !backbarValidDay(from) {
			from = today
		}
		days := 14
		if n, ok := huddleJSNumber(c.Q("days")); ok && c.R.URL.Query().Has("days") && backbarIsInt(n) && n >= 1 && n <= 31 {
			days = int(n)
		}
		t, err := c.backbarModDay(today)
		if err != nil {
			return err
		}
		sp := c.backbarSplit()
		list := []M{}
		for i := 0; i < days; i++ {
			d, err := c.backbarModDay(addDays(from, i))
			if err != nil {
				return err
			}
			list = append(list, d)
		}
		slot := "close"
		if c.backbarHM() < sp {
			slot = "open"
		}
		var now any
		if s, ok := t[slot].(M); ok {
			now = M{"slot": slot, "name": s["name"]}
		}
		return c.JSON(M{"split": sp, "days": list, "now": now})
	})
	rt.staff("PUT /mod/{day}", "manager", func(c *C) error {
		day := c.Param("day")
		if !backbarValidDay(day) {
			return bad("Pick a real day")
		}
		b, err := c.Body(valid.Ordered("open", valid.Int().Positive().Nullable().Optional(), "close", valid.Int().Positive().Nullable().Optional()))
		if err != nil {
			return err
		}
		wrote := false
		for _, slot := range []string{"open", "close"} {
			v, has := b[slot]
			if !has {
				continue
			}
			if v == nil {
				if _, err := c.Run(`DELETE FROM mod_days WHERE day = ? AND slot = ?`, day, slot); err != nil {
					return err
				}
				wrote = true
				continue
			}
			u, err := c.One(`SELECT 1 x FROM users WHERE id = ? AND active = 1`, v)
			if err != nil {
				return err
			}
			if u == nil {
				if wrote { // Node has already saved the first slot
					return &committedError{HTTPError{Status: http.StatusNotFound, Msg: "Not found"}}
				}
				return notFound("Not found")
			}
			if _, err := c.Run(`INSERT INTO mod_days (day, slot, user_id) VALUES (?,?,?) ON CONFLICT(day, slot) DO UPDATE SET user_id = excluded.user_id`, day, slot, v); err != nil {
				return err
			}
			wrote = true
		}
		if err := c.Audit("mod.set", day); err != nil {
			return err
		}
		c.Notify("mod")
		c.Notify("lineup")
		m, err := c.backbarModDay(day)
		if err != nil {
			return err
		}
		return c.JSON(m)
	})
}
