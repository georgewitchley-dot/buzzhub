package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Printers and print helpers (print.js). The server runs in the cloud, so a "print helper" (the
// browser page /print-agent, or tools/print-agent.mjs) pairs with a token, pulls jobs and sends
// them to its printers.

func init() { modules = append(modules, (*App).registerPrint) }

// printJobKindKeys keeps JOB_KINDS in Node's order.
var printJobKindKeys = []string{"ticket", "receipt", "allergy", "label", "sticker", "checkout", "report", "test"}
var printJobKinds = map[string]string{"ticket": "Kitchen tickets", "receipt": "Receipts", "allergy": "Allergy slips", "label": "Prep and shelf labels", "sticker": "To-go bag stickers", "checkout": "Server and driver checkouts", "report": "Reports and full pages", "test": "Test prints"}
var printConnections = []string{"network", "usb", "bluetooth", "browser", "device"}

/* ---------- the wake-up bus for long-polling helpers ---------- */

var printBus = struct {
	sync.Mutex
	subs map[string]map[chan struct{}]bool
}{subs: map[string]map[chan struct{}]bool{}}

func printSubscribe(key string) (chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	printBus.Lock()
	if printBus.subs[key] == nil {
		printBus.subs[key] = map[chan struct{}]bool{}
	}
	printBus.subs[key][ch] = true
	printBus.Unlock()
	return ch, func() {
		printBus.Lock()
		delete(printBus.subs[key], ch)
		if len(printBus.subs[key]) == 0 {
			delete(printBus.subs, key)
		}
		printBus.Unlock()
	}
}

// printWake is bus.emit(`${slug}:${agentId}`), sent once the transaction commits.
func (c *C) printWake(agentID any) {
	key := c.Slug() + ":" + printAgentKey(agentID)
	c.Tx.AfterCommit(func() {
		printBus.Lock()
		for ch := range printBus.subs[key] {
			select {
			case ch <- struct{}{}:
			default:
			}
		}
		printBus.Unlock()
	})
}

func printAgentKey(v any) string {
	if v == nil {
		return "null"
	}
	return itoa(i64(v))
}

/* ---------- small helpers ---------- */

func printMoney(cents int64) string { return "$" + dollars(cents) }

// printJobsOf is pj(p.jobs, []) as a string list.
func printJobsOf(v any) []string {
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

func printHas(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

// printSeenWithin: last_seen is less than ms old.
func printSeenWithin(lastSeen any, ms int64) bool {
	s := str(lastSeen)
	if s == "" {
		return false
	}
	return time.Now().UnixMilli()-parseTS(s).UnixMilli() < ms
}

func printTZ(c *C) *time.Location {
	tz := c.S()["timezone"]
	if tz == "" {
		tz = "America/New_York"
	}
	return loadTZ(tz)
}

// printClock is toLocaleTimeString('en-US', {hour:'numeric', minute:'2-digit'}).
func printClock(c *C, t time.Time) string { return t.In(printTZ(c)).Format("3:04 PM") }

// printStamp is toLocaleString('en-US').
func printStamp(c *C, t time.Time) string { return t.In(printTZ(c)).Format("1/2/2006, 3:04:05 PM") }

// printStationList / printStationFor are kds.js stationList / stationFor.
func printStationList(c *C) []string {
	l := []string{}
	if a, ok := jparse(c.S()["kitchen_stations"], nil).([]any); ok {
		for _, x := range a {
			l = append(l, fmt.Sprint(x))
		}
	}
	if len(l) == 0 {
		return []string{"Kitchen"}
	}
	return l
}
func printStationFor(item store.Row, list []string, mp map[string]any) string {
	if st := str(item["station"]); st != "" && printHas(list, st) {
		return st
	}
	if st, ok := mp[str(item["category"])].(string); ok && st != "" && printHas(list, st) {
		return st
	}
	return list[0]
}

/* ---------- routing and queueing ---------- */

// printRoute: printers that take this kind of job (tickets also by area).
func (c *C) printRoute(kind, area string) ([]store.Row, error) {
	rows, err := c.All(`SELECT * FROM printers WHERE active = 1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	out := []store.Row{}
	for _, p := range rows {
		pa := str(p["area"])
		if printHas(printJobsOf(p["jobs"]), kind) && (kind != "ticket" || pa == "" || area == "" || pa == area || pa == "All areas") {
			out = append(out, p)
		}
	}
	return out, nil
}

func (c *C) printAgentOnline(p store.Row) (bool, error) {
	if !truthy(p["agent_id"]) {
		return false, nil
	}
	a, err := c.One(`SELECT last_seen FROM print_agents WHERE id = ? AND active = 1`, p["agent_id"])
	if err != nil || a == nil {
		return false, err
	}
	return printSeenWithin(a["last_seen"], 120_000), nil
}

// printEnqueue queues a job; returns how many printers took it (0 = nothing routed).
// job keys: kind, title, area, printerId, lines, html, drawer.
func (c *C) printEnqueue(job M, by any) (int, error) {
	kind := str(job["kind"])
	var targets []store.Row
	var err error
	if truthy(job["printerId"]) {
		targets, err = c.All(`SELECT * FROM printers WHERE id = ? AND active = 1`, i64(job["printerId"]))
	} else {
		targets, err = c.printRoute(kind, str(job["area"]))
	}
	if err != nil {
		return 0, err
	}
	title := str(job["title"])
	used := map[int64]bool{}
	for _, p := range targets {
		if !truthy(job["printerId"]) && truthy(p["backup_id"]) {
			on, err := c.printAgentOnline(p)
			if err != nil {
				return 0, err
			}
			if !on {
				b, err := c.One(`SELECT * FROM printers WHERE id = ? AND active = 1`, p["backup_id"])
				if err != nil {
					return 0, err
				}
				if b != nil {
					bon, err := c.printAgentOnline(b)
					if err != nil {
						return 0, err
					}
					if bon {
						p = b
						t := title
						if t == "" {
							t = printJobKinds[kind]
						}
						name := "another printer"
						for _, x := range targets {
							if i64(x["backup_id"]) == i64(b["id"]) {
								name = str(x["name"])
								break
							}
						}
						title = t + " (backup for " + name + ")"
					}
				}
			}
		}
		pid := i64(p["id"])
		if used[pid] {
			continue
		}
		used[pid] = true
		copies := i64(p["copies"])
		if copies == 0 {
			copies = 1
		}
		if copies > 5 {
			copies = 5
		}
		if copies < 1 {
			copies = 1
		}
		var lines, html any
		if job["lines"] != nil {
			lines = job["lines"]
		}
		if truthy(job["html"]) {
			html = job["html"]
		}
		payload, _ := json.Marshal(M{"lines": lines, "html": html, "drawer": truthy(job["drawer"]) && truthy(p["drawer"])})
		t := title
		if t == "" {
			t = printJobKinds[kind]
		}
		for n := int64(0); n < copies; n++ {
			if _, err := c.Run(`INSERT INTO print_jobs (printer_id, kind, title, payload, by_label) VALUES (?, ?, ?, ?, ?)`, pid, kind, t, string(payload), orNil(by)); err != nil {
				return 0, err
			}
		}
		c.printWake(p["agent_id"])
	}
	return len(targets), nil
}

// printSender: a KDS screen or a signed-in user may send a print.
func (c *C) printSender() (string, error) {
	if t := c.R.Header.Get("X-Kds"); t != "" {
		if p, ok := c.a.sess.VerifyDevice("kds", t); ok && locClaim(p) == c.Slug() {
			return fmt.Sprint(p["area"]) + " screen", nil
		}
		return "", fail(401, "This screen is signed out.")
	}
	var u *auth.User
	if tok := cookie(c.R, auth.SessionCookie); tok != "" {
		u, _ = c.a.sess.StaffFromToken(c.Ctx, c.Tx, tok)
	}
	if u == nil {
		return "", fail(401, "Sign in first")
	}
	return u.Name, nil
}

func (c *C) printOut(p store.Row) (M, error) {
	var a store.Row
	var err error
	if truthy(p["agent_id"]) {
		if a, err = c.One(`SELECT id, name, last_seen FROM print_agents WHERE id = ?`, p["agent_id"]); err != nil {
			return nil, err
		}
	}
	q, err := c.N(`SELECT COUNT(*) n FROM print_jobs WHERE printer_id = ? AND status IN ('queued','sent')`, p["id"])
	if err != nil {
		return nil, err
	}
	var agent any
	online := false
	if a != nil {
		agent = orNil(a["name"])
		online = printSeenWithin(a["last_seen"], 90_000)
	}
	return M{"id": p["id"], "name": p["name"], "agentId": p["agent_id"], "agent": agent, "agentOnline": online, "connection": p["connection"], "address": p["address"], "width": p["width"],
		"jobs": printJobsOf(p["jobs"]), "area": p["area"], "copies": p["copies"], "cut": truthy(p["cut"]), "drawer": truthy(p["drawer"]), "active": truthy(p["active"]), "backupId": orNil(p["backup_id"]),
		"lastOk": p["last_ok"], "lastError": p["last_error"], "waiting": q}, nil
}

func (c *C) printOutAll(rows []store.Row) ([]M, error) {
	out := []M{}
	for _, p := range rows {
		m, err := c.printOut(p)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

var printLineSchema = valid.Ordered(
	"qr", valid.String().Max(300).Optional(), "text", valid.String().Max(200).Default(""), "bold", valid.Bool().Optional(), "big", valid.Bool().Optional(),
	"center", valid.Bool().Optional(), "right", valid.String().Max(40).Optional(), "invert", valid.Bool().Optional())

var printJobSchema = valid.Ordered(
	"kind", valid.Enum(printJobKindKeys...), "title", valid.String().Max(80).Optional(), "area", valid.String().Max(40).Optional(), "printerId", valid.Int().Optional(),
	"lines", valid.Array(printLineSchema).Max(400).Optional(), "html", valid.String().Max(400000).Optional(), "drawer", valid.Bool().Optional())

func printerBodySchema() *valid.ObjectS {
	return valid.Ordered(
		"name", valid.String().Trim().Min(1).Max(40), "agentId", valid.Int().Nullable().Optional(), "connection", valid.Enum(printConnections...),
		"address", valid.String().Trim().Max(120).Optional().Nullable(),
		"width", valid.Int().Refine(func(w float64) bool { return w == 32 || w == 42 || w == 48 || w == 64 }, "Invalid input").Default(42),
		"jobs", valid.Array(valid.Enum(printJobKindKeys...)).Max(10), "area", valid.String().Max(40).Optional().Nullable(),
		"copies", valid.Int().Min(1).Max(5).Default(1), "cut", valid.Bool().Default(true), "drawer", valid.Bool().Default(false), "active", valid.Bool().Default(true),
		"backupId", valid.Int().Nullable().Optional())
}

func b01(v any) int {
	if truthy(v) {
		return 1
	}
	return 0
}

// printAgentFile finds tools/print-agent.mjs (PRINT_AGENT_FILE overrides).
func (a *App) printAgentFile() ([]byte, error) {
	cands := []string{os.Getenv("PRINT_AGENT_FILE"), "/app/tools/print-agent.mjs", filepath.Join(a.cfg.StaticDir, "..", "..", "tools", "print-agent.mjs"),
		filepath.Join(a.cfg.StaticDir, "..", "tools", "print-agent.mjs"), "../tools/print-agent.mjs", "tools/print-agent.mjs"}
	if exe, err := os.Executable(); err == nil {
		cands = append(cands, filepath.Join(filepath.Dir(exe), "tools", "print-agent.mjs"))
	}
	var last error
	for _, p := range cands {
		if p == "" {
			continue
		}
		b, err := os.ReadFile(p)
		if err == nil {
			return b, nil
		}
		last = err
	}
	return nil, last
}

/* ---------- the helper's side ---------- */

func (c *C) printAgentAuth() (store.Row, error) {
	p, ok := c.a.sess.VerifyDevice("print", c.R.Header.Get("X-Print"))
	if !ok {
		return nil, fail(401, "This print helper is not paired. Pair it again from Devices.")
	}
	v := c.S()["print_version"]
	if v == "" {
		v = "1"
	}
	if fmt.Sprint(p["loc"]) != c.Slug() || printClaimStr(p["v"]) != v {
		return nil, fail(401, "This print helper was signed out. Pair it again from Devices.")
	}
	a, err := c.One(`SELECT * FROM print_agents WHERE id = ? AND active = 1`, i64(p["agent"]))
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, fail(401, "This print helper was removed.")
	}
	if _, err := c.Run(`UPDATE print_agents SET last_seen = datetime('now') WHERE id = ?`, a["id"]); err != nil {
		return nil, err
	}
	return a, nil
}

// printClaimStr is String(x) for a JWT claim (numbers come back as float64).
func printClaimStr(v any) string {
	switch x := v.(type) {
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case nil:
		return "undefined"
	}
	return fmt.Sprint(v)
}

func (c *C) printClaim(a store.Row) ([]M, error) {
	if _, err := c.Run(`UPDATE print_jobs SET status = 'queued' WHERE status = 'sent' AND sent_at < datetime('now','-2 minutes') AND tries < 3`); err != nil {
		return nil, err
	}
	jobs, err := c.All(`SELECT j.*, p.connection, p.address, p.width, p.cut, p.name printer_name FROM print_jobs j JOIN printers p ON p.id = j.printer_id WHERE j.status = 'queued' AND p.agent_id = ? AND p.active = 1 ORDER BY j.id LIMIT 20`, a["id"])
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, j := range jobs {
		if _, err := c.Run(`UPDATE print_jobs SET status = 'sent', sent_at = datetime('now'), tries = tries + 1 WHERE id = ?`, j["id"]); err != nil {
			return nil, err
		}
		m := M{"id": j["id"], "kind": j["kind"], "title": j["title"], "printer": M{"id": j["printer_id"], "name": j["printer_name"], "connection": j["connection"], "address": j["address"], "width": j["width"], "cut": truthy(j["cut"])}}
		if pl, ok := jparse(j["payload"], M{}).(map[string]any); ok {
			for k, v := range pl {
				m[k] = v
			}
		}
		out = append(out, m)
	}
	return out, nil
}

// printJobsHandler is GET /api/print/jobs; with ?wait=1 it holds the request up to 25s until a job arrives.
func (a *App) printJobsHandler() http.Handler {
	first := a.h(a.do(func(c *C) error {
		ag, err := c.printAgentAuth()
		if err != nil {
			return err
		}
		jobs, err := c.printClaim(ag)
		if err != nil {
			return err
		}
		if len(jobs) == 0 && c.Q("wait") == "1" {
			c.W.Header().Set("X-Print-Wait", itoa(i64(ag["id"])))
		}
		return c.JSON(jobs)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := slugOf(r)
		var unsub func()
		var ch chan struct{}
		if r.URL.Query().Get("wait") == "1" {
			if p, ok := a.sess.VerifyDevice("print", r.Header.Get("X-Print")); ok {
				ch, unsub = printSubscribe(slug + ":" + itoa(i64(p["agent"])))
				defer unsub()
			}
		}
		bw := newBuf()
		first.ServeHTTP(bw, r)
		id := bw.h.Get("X-Print-Wait")
		bw.h.Del("X-Print-Wait")
		if id == "" || ch == nil {
			bw.flush(w)
			return
		}
		t := time.NewTimer(25 * time.Second)
		defer t.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-t.C:
			writeJSON(w, http.StatusOK, []M{})
		case <-ch:
			var jobs []M
			err := a.db.In(r.Context(), slug, func(tx *store.Tx) error {
				c := &C{a: a, Tx: tx, Ctx: r.Context(), R: r, W: newBuf()}
				var e error
				jobs, e = c.printClaim(store.Row{"id": i64(id)})
				return e
			})
			if err != nil || jobs == nil {
				jobs = []M{}
			}
			writeJSON(w, http.StatusOK, jobs)
		}
	})
}

/* ---------- kitchen tickets and receipts ---------- */

func (c *C) printTicketLines(orderID int64, area string, reprint bool, course int64) ([]M, error) {
	o, err := c.One(`SELECT o.*, t.label table_label FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?`, orderID)
	if err != nil || o == nil {
		return nil, err
	}
	list := printStationList(c)
	mp, _ := jparse(c.S()["station_map"], map[string]any{}).(map[string]any)
	// merchandise (opsbook) never prints on kitchen tickets
	rows, err := c.All(`SELECT oi.*, m.category, m.station FROM order_items oi LEFT JOIN menu_items m ON m.id = oi.item_id WHERE oi.order_id = ? AND (oi.item_id IS NULL OR oi.item_id NOT IN (SELECT item_id FROM merch_variants)) ORDER BY oi.seat NULLS FIRST, oi.id`, o["id"])
	if err != nil {
		return nil, err
	}
	items := []store.Row{}
	for _, i := range rows {
		ic := i64(i["course"])
		if ic == 0 {
			ic = 1
		}
		if course != 0 {
			if ic != course {
				continue
			}
		} else if !(ic <= 1 || truthy(i["fired_at"])) {
			continue
		}
		if area != "" && area != "All areas" && printStationFor(i, list, mp) != area {
			continue
		}
		items = append(items, i)
	}
	if len(items) == 0 {
		return nil, nil
	}
	s := c.S()
	pr := i64(o["priority"])
	tag := ""
	if pr == 2 {
		tag = "  VIP"
	} else if pr == 1 {
		tag = "  RUSH"
	}
	who := "To go"
	if truthy(o["table_label"]) {
		who = s["unit_label"] + " " + str(o["table_label"])
	} else if str(o["fulfillment"]) == "delivery" {
		who = "Delivery"
	} else if truthy(o["customer_name"]) {
		who = str(o["customer_name"])
	}
	head := area
	if head == "" {
		head = "Kitchen"
	}
	if course != 0 {
		head += fmt.Sprintf(" · course %d", course)
	}
	if reprint {
		head += " (reprint)"
	}
	lines := []M{{"text": fmt.Sprintf("#%v%s", o["number"], tag), "big": true, "invert": pr != 0}, {"text": who, "bold": true}, {"text": head, "right": printClock(c, time.Now())}}
	if truthy(o["allergy_note"]) {
		lines = append(lines, M{"text": "ALLERGY: " + str(o["allergy_note"]), "bold": true, "invert": true})
	}
	lines = append(lines, M{"text": ""})
	var seat int64
	for _, i := range items {
		if st := i64(i["seat"]); st != 0 && st != seat {
			seat = st
			t := fmt.Sprintf("Seat %d", st)
			if truthy(i["seat_name"]) {
				t += " " + str(i["seat_name"])
			}
			lines = append(lines, M{"text": t, "bold": true})
		}
		lines = append(lines, M{"text": fmt.Sprintf("%v x %s", i["qty"], str(i["name"])), "big": true})
		mods := i["mods"]
		if !truthy(mods) {
			mods = "[]"
		}
		if l, ok := jparse(mods, []any{}).([]any); ok {
			for _, m := range l {
				lines = append(lines, M{"text": "   " + printModName(m)})
			}
		}
		if truthy(i["note"]) {
			lines = append(lines, M{"text": "   ** " + str(i["note"]), "bold": true})
		}
	}
	if truthy(o["order_notes"]) {
		lines = append(lines, M{"text": ""}, M{"text": o["order_notes"]})
	}
	return lines, nil
}

// printModName is `${m.name || m}`.
func printModName(m any) string {
	if mm, ok := m.(map[string]any); ok {
		if truthy(mm["name"]) {
			return fmt.Sprint(mm["name"])
		}
		return "[object Object]"
	}
	switch x := m.(type) {
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case string:
		return x
	}
	return fmt.Sprint(m)
}

func (c *C) printTickets(orderID int64, reprint bool, course int64) (int, error) {
	if c.S()["print_tickets_auto"] == "0" {
		return 0, nil
	}
	rows, err := c.All(`SELECT * FROM printers WHERE active = 1 ORDER BY id`)
	if err != nil {
		return 0, err
	}
	areas := []string{}
	seen := map[string]bool{}
	for _, p := range rows {
		if !printHas(printJobsOf(p["jobs"]), "ticket") {
			continue
		}
		a := str(p["area"])
		if a == "" {
			a = "All areas"
		}
		if !seen[a] {
			seen[a] = true
			areas = append(areas, a)
		}
	}
	n := 0
	for _, a := range areas {
		lines, err := c.printTicketLines(orderID, a, reprint, course)
		if err != nil {
			return 0, err
		}
		if lines != nil {
			k, err := c.printEnqueue(M{"kind": "ticket", "area": a, "title": "Ticket " + a, "lines": lines}, "Auto")
			if err != nil {
				return 0, err
			}
			n += k
		}
	}
	return n, nil
}

func (c *C) printReceiptLines(r M, width int) []M {
	if width == 0 {
		width = 42
	}
	biz, _ := r["business"].(M)
	name := ""
	if truthy(r["name"]) {
		name = ", " + str(r["name"])
	}
	dash := strings.Repeat("-", width)
	lines := []M{{"text": biz["name"], "big": true, "center": true}, {"text": fmt.Sprintf("Order #%v%s", r["number"], name), "center": true}, {"text": printStamp(c, parseTS(str(r["at"]))), "center": true}, {"text": dash}}
	items, _ := r["items"].([]M)
	for _, i := range items {
		lines = append(lines, M{"text": fmt.Sprintf("%v x %s", i["qty"], str(i["name"])), "right": printMoney(i64(i["cents"]))})
		if ms, ok := i["mods"].([]string); ok {
			for _, m := range ms {
				lines = append(lines, M{"text": "   " + m})
			}
		}
	}
	lines = append(lines, M{"text": dash}, M{"text": "Subtotal", "right": printMoney(i64(r["subtotalCents"]))})
	if i64(r["discountCents"]) != 0 {
		lines = append(lines, M{"text": "Discount", "right": "-" + printMoney(i64(r["discountCents"]))})
	}
	lines = append(lines, M{"text": "Tax", "right": printMoney(i64(r["taxCents"]))})
	if d := i64(r["feeCents"]) - i64(r["surchargeCents"]); d != 0 {
		lines = append(lines, M{"text": "Delivery", "right": printMoney(d)})
	}
	if sc := i64(r["surchargeCents"]); sc != 0 {
		lines = append(lines, M{"text": "Card surcharge", "right": printMoney(sc)})
	}
	if i64(r["tipCents"]) != 0 {
		lines = append(lines, M{"text": "Tip", "right": printMoney(i64(r["tipCents"]))})
	}
	paid := "Not paid yet"
	if truthy(r["paid"]) {
		paid = "Paid"
		if truthy(r["method"]) {
			paid += " by " + str(r["method"])
		}
	}
	lines = append(lines, M{"text": "Total", "right": printMoney(i64(r["totalCents"])), "bold": true, "big": true}, M{"text": paid, "center": true}, M{"text": ""}, M{"text": "Thank you!", "center": true})
	if truthy(r["taxExempt"]) {
		lines = append(lines, M{"text": "Tax exempt", "center": true})
	}
	if f := str(r["footer"]); f != "" {
		for _, t := range strings.Split(f, "\n") {
			lines = append(lines, M{"text": t, "center": true})
		}
	}
	if truthy(r["qrUrl"]) {
		lines = append(lines, M{"text": ""}, M{"qr": r["qrUrl"], "text": ""}, M{"text": "Scan to rate your visit and join our rewards", "center": true})
	}
	return lines
}

func (c *C) printNumParam(name string) int64 {
	n, _ := strconv.ParseInt(c.Param(name), 10, 64)
	return n
}

func (a *App) registerPrint(rt *router) {
	a.G["printJob"] = func(c *C, args ...any) (any, error) {
		job, _ := args[0].(M)
		var by any
		if len(args) > 1 {
			by = args[1]
		}
		return c.printEnqueue(job, by)
	}
	a.G["printRoutes"] = func(c *C, args ...any) (any, error) {
		kind, area := "", ""
		if len(args) > 0 {
			kind = str(args[0])
		}
		if len(args) > 1 {
			area = str(args[1])
		}
		r, err := c.printRoute(kind, area)
		return len(r), err
	}
	a.G["ticketLines"] = func(c *C, args ...any) (any, error) {
		area, reprint, course := "", false, int64(0)
		if len(args) > 1 {
			area = str(args[1])
		}
		if len(args) > 2 {
			reprint = truthy(args[2])
		}
		if len(args) > 3 {
			course = i64(args[3])
		}
		l, err := c.printTicketLines(i64(args[0]), area, reprint, course)
		if l == nil {
			return nil, err
		}
		return l, err
	}
	a.G["printTickets"] = func(c *C, args ...any) (any, error) {
		reprint, course := false, int64(0)
		if len(args) > 1 {
			reprint = truthy(args[1])
		}
		if len(args) > 2 {
			course = i64(args[2])
		}
		return c.printTickets(i64(args[0]), reprint, course)
	}
	a.G["receiptLines"] = func(c *C, args ...any) (any, error) {
		r, _ := args[0].(M)
		w := 0
		if len(args) > 1 {
			w = int(i64(args[1]))
		}
		return c.printReceiptLines(r, w), nil
	}

	/* ----- staff / screens send a print ----- */
	rt.pub("POST /api/print", func(c *C) error {
		by, err := c.printSender()
		if err != nil {
			return err
		}
		b, err := c.Body(printJobSchema)
		if err != nil {
			return err
		}
		lines, _ := b["lines"].([]any)
		if len(lines) == 0 && !truthy(b["html"]) {
			return bad("Nothing to print")
		}
		n, err := c.printEnqueue(b, by)
		if err != nil {
			return err
		}
		return c.JSON(M{"queued": n})
	})
	rt.pub("GET /api/print/routes", func(c *C) error {
		if _, err := c.printSender(); err != nil {
			return err
		}
		out := M{}
		for _, k := range printJobKindKeys {
			rows, err := c.printRoute(k, "")
			if err != nil {
				return err
			}
			l := []M{}
			for _, p := range rows {
				l = append(l, M{"id": p["id"], "name": p["name"], "area": p["area"]})
			}
			out[k] = l
		}
		return c.JSON(out)
	})

	/* ----- printers (managers) ----- */
	rt.staff("GET /printers", "staff", func(c *C) error {
		areas := append(append([]string{"All areas"}, printStationList(c)...), "Expo", "Packing", "Runner")
		rows, err := c.All(`SELECT * FROM printers ORDER BY name`)
		if err != nil {
			return err
		}
		printers, err := c.printOutAll(rows)
		if err != nil {
			return err
		}
		ags, err := c.All(`SELECT id, name, kind, last_seen, info, active FROM print_agents WHERE active = 1 ORDER BY name`)
		if err != nil {
			return err
		}
		agents := []M{}
		for _, ag := range ags {
			m := M{}
			for k, v := range ag {
				m[k] = v
			}
			m["info"] = jparse(ag["info"], M{})
			m["online"] = printSeenWithin(ag["last_seen"], 90_000)
			agents = append(agents, m)
		}
		return c.JSON(M{"kinds": printJobKinds, "areas": areas, "printers": printers, "agents": agents})
	})
	rt.staff("POST /printers", "manager", func(c *C) error {
		b, err := c.Body(printerBodySchema())
		if err != nil {
			return err
		}
		jobs, _ := json.Marshal(b["jobs"])
		res, err := c.Run(`INSERT INTO printers (name, agent_id, connection, address, width, jobs, area, copies, cut, drawer, active) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			b["name"], orNil(b["agentId"]), b["connection"], orNil(b["address"]), b["width"], string(jobs), orNil(b["area"]), b["copies"], b01(b["cut"]), b01(b["drawer"]), b01(b["active"]))
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE printers SET backup_id = ? WHERE id = ?`, orNil(b["backupId"]), res.LastID); err != nil {
			return err
		}
		if err := c.Audit("printer.add", str(b["name"])); err != nil {
			return err
		}
		p, err := c.Get(`SELECT * FROM printers WHERE id = ?`, res.LastID)
		if err != nil {
			return err
		}
		out, err := c.printOut(p)
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	rt.staff("PUT /printers/{id}", "manager", func(c *C) error {
		b, err := c.Body(printerBodySchema())
		if err != nil {
			return err
		}
		id := c.printNumParam("id")
		jobs, _ := json.Marshal(b["jobs"])
		if _, err := c.Run(`UPDATE printers SET name=?, agent_id=?, connection=?, address=?, width=?, jobs=?, area=?, copies=?, cut=?, drawer=?, active=? WHERE id=?`,
			b["name"], orNil(b["agentId"]), b["connection"], orNil(b["address"]), b["width"], string(jobs), orNil(b["area"]), b["copies"], b01(b["cut"]), b01(b["drawer"]), b01(b["active"]), id); err != nil {
			return err
		}
		var backup any
		if truthy(b["backupId"]) && i64(b["backupId"]) != id {
			backup = b["backupId"]
		}
		if _, err := c.Run(`UPDATE printers SET backup_id = ? WHERE id = ?`, backup, id); err != nil {
			return err
		}
		if err := c.Audit("printer.edit", str(b["name"])); err != nil {
			return err
		}
		if b["agentId"] == nil {
			c.Tx.AfterCommit(func() {}) // bus.emit(`${slug}:undefined`) wakes nobody
		} else {
			c.printWake(b["agentId"])
		}
		return c.OK()
	})
	rt.staff("DELETE /printers/{id}", "manager", func(c *C) error {
		id := c.printNumParam("id")
		if _, err := c.Run(`UPDATE print_jobs SET status = 'cancelled' WHERE printer_id = ? AND status IN ('queued','sent')`, id); err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM printers WHERE id = ?`, id); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /printers/{id}/test", "staff", func(c *C) error {
		p, err := c.One(`SELECT * FROM printers WHERE id = ?`, c.printNumParam("id"))
		if err != nil {
			return err
		}
		if p == nil {
			return notFound("Not found")
		}
		takes := []string{}
		for _, k := range printJobsOf(p["jobs"]) {
			takes = append(takes, printJobKinds[k])
		}
		t := strings.Join(takes, ", ")
		if t == "" {
			t = "nothing yet"
		}
		w := int(i64(p["width"]))
		if w < 0 {
			w = 0
		}
		lines := []M{{"text": c.S()["business_name"], "big": true, "center": true}, {"text": "Printer: " + str(p["name"]), "center": true}, {"text": "Takes: " + t}, {"text": fmt.Sprintf("Width %d characters", w)}, {"text": strings.Repeat("-", w)}, {"text": "If you can read this, it works.", "bold": true, "center": true}}
		if _, err := c.printEnqueue(M{"kind": "test", "printerId": p["id"], "title": "Test print", "lines": lines}, c.U.Name); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("GET /print-jobs", "staff", func(c *C) error {
		rows, err := c.All(`SELECT j.id, j.kind, j.title, j.status, j.error, j.tries, j.by_label, j.created_at, j.done_at, p.name printer FROM print_jobs j LEFT JOIN printers p ON p.id = j.printer_id ORDER BY j.id DESC LIMIT 60`)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /print-jobs/{id}/retry", "staff", func(c *C) error {
		id := c.printNumParam("id")
		if _, err := c.Run(`UPDATE print_jobs SET status = 'queued', error = NULL WHERE id = ?`, id); err != nil {
			return err
		}
		j, err := c.One(`SELECT p.agent_id FROM print_jobs j JOIN printers p ON p.id = j.printer_id WHERE j.id = ?`, id)
		if err != nil {
			return err
		}
		if j != nil {
			c.printWake(j["agent_id"])
		}
		return c.OK()
	})

	/* ----- print helpers (pairing) ----- */
	rt.staff("POST /print-agents", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().Min(1).Max(40), "kind", valid.Enum("browser", "node").Default("browser")))
		if err != nil {
			return err
		}
		res, err := c.Run(`INSERT INTO print_agents (name, kind) VALUES (?, ?)`, b["name"], b["kind"])
		if err != nil {
			return err
		}
		v := c.S()["print_version"]
		if v == "" {
			v = "1"
		}
		now := time.Now()
		tok, err := c.a.sess.SignDevice("print", tokClaims{"kind": "print", "agent": res.LastID, "loc": c.Slug(), "v": v, "iat": now.Unix(), "exp": now.Add(3650 * 24 * time.Hour).Unix()})
		if err != nil {
			return err
		}
		if err := c.Audit("print.agent_pair", str(b["name"])); err != nil {
			return err
		}
		return c.JSON(M{"id": res.LastID, "token": tok, "loc": c.Slug()})
	})
	rt.staff("DELETE /print-agents/{id}", "manager", func(c *C) error {
		id := c.printNumParam("id")
		if _, err := c.Run(`UPDATE print_agents SET active = 0 WHERE id = ?`, id); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE printers SET agent_id = NULL WHERE agent_id = ?`, id); err != nil {
			return err
		}
		if err := c.Audit("print.agent_remove", c.Param("id")); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /print-agents/signout-all", "manager", func(c *C) error {
		v := c.S()["print_version"]
		if v == "" {
			v = "1"
		}
		n, _ := strconv.ParseFloat(v, 64)
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"print_version": strconv.FormatFloat(n+1, 'f', -1, 64)}); err != nil {
			return err
		}
		c.Refresh()
		return c.OK()
	})
	rt.staff("GET /print-agent.mjs", "manager", func(c *C) error {
		b, err := c.a.printAgentFile()
		if err != nil {
			return err
		}
		c.W.Header().Set("Content-Type", "text/javascript")
		c.W.Header().Set("Content-Disposition", `attachment; filename="buzzhub-print-agent.mjs"`)
		_, err = c.W.Write(b)
		return err
	})

	/* ----- the helper's side ----- */
	rt.pub("GET /api/print/agent", func(c *C) error {
		ag, err := c.printAgentAuth()
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT * FROM printers WHERE agent_id = ? AND active = 1 ORDER BY id`, ag["id"])
		if err != nil {
			return err
		}
		printers, err := c.printOutAll(rows)
		if err != nil {
			return err
		}
		return c.JSON(M{"agent": M{"id": ag["id"], "name": ag["name"], "kind": ag["kind"]}, "business": c.S()["business_name"], "printers": printers})
	})
	rt.pub("POST /api/print/agent/info", func(c *C) error {
		ag, err := c.printAgentAuth()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("version", valid.String().Max(20).Optional(), "host", valid.String().Max(80).Optional(), "platform", valid.String().Max(40).Optional()))
		if err != nil {
			return err
		}
		info := hardwareOrderedJSON([]string{"version", "host", "platform"}, b)
		if _, err := c.Run(`UPDATE print_agents SET info = ? WHERE id = ?`, info, ag["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.mux.Handle("GET /api/print/jobs", a.printJobsHandler())
	rt.pub("POST /api/print/jobs/{id}/result", func(c *C) error {
		ag, err := c.printAgentAuth()
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("ok", valid.Bool(), "error", valid.String().Max(300).Optional()))
		if err != nil {
			return err
		}
		j, err := c.One(`SELECT j.*, p.name pname FROM print_jobs j JOIN printers p ON p.id = j.printer_id WHERE j.id = ? AND p.agent_id = ?`, c.printNumParam("id"), ag["id"])
		if err != nil {
			return err
		}
		if j == nil {
			return notFound("Not found")
		}
		if truthy(b["ok"]) {
			if _, err := c.Run(`UPDATE print_jobs SET status = 'done', done_at = datetime('now'), error = NULL WHERE id = ?`, j["id"]); err != nil {
				return err
			}
			if _, err := c.Run(`UPDATE printers SET last_ok = datetime('now'), last_error = NULL WHERE id = ?`, j["printer_id"]); err != nil {
				return err
			}
			return c.OK()
		}
		msg := str(b["error"])
		if msg == "" {
			msg = "Failed"
		}
		st := "queued"
		if i64(j["tries"]) >= 3 {
			st = "failed"
		}
		if _, err := c.Run(`UPDATE print_jobs SET status = ?, error = ? WHERE id = ?`, st, msg, j["id"]); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE printers SET last_error = ? WHERE id = ?`, msg, j["printer_id"]); err != nil {
			return err
		}
		if i64(j["tries"]) >= 3 {
			pr, err := c.One(`SELECT backup_id FROM printers WHERE id = ?`, j["printer_id"])
			if err != nil {
				return err
			}
			if pr != nil && truthy(pr["backup_id"]) {
				bk, err := c.One(`SELECT * FROM printers WHERE id = ? AND active = 1`, pr["backup_id"])
				if err != nil {
					return err
				}
				if bk != nil {
					t := str(j["title"])
					if t == "" {
						t = str(j["kind"])
					}
					if _, err := c.Run(`INSERT INTO print_jobs (printer_id, kind, title, payload, by_label) VALUES (?, ?, ?, ?, ?)`, bk["id"], j["kind"], t+" (backup)", j["payload"], "Backup"); err != nil {
						return err
					}
					c.printWake(bk["agent_id"])
				}
			}
			t := str(j["title"])
			if t == "" {
				t = str(j["kind"])
			}
			e := str(b["error"])
			if e == "" {
				e = "failed"
			}
			c.Emit("staff", "security", M{"type": "printer", "detail": fmt.Sprintf(`Printer "%s" couldn't print %s: %s`, str(j["pname"]), t, e)})
			c.Notify("printers")
		} else {
			c.printWake(ag["id"])
		}
		return c.OK()
	})

	/* ----- kitchen tickets printed when an order goes in ----- */
	a.orders.inserted = append(a.orders.inserted, func(c *C, orderID int64, _ []M, _ any) error {
		st, err := c.Val(`SELECT status FROM orders WHERE id = ?`, orderID)
		if err != nil || str(st) != "sent" {
			return nil
		}
		if err := c.Tx.Savepoint(c.Ctx, func() error { _, e := c.printTickets(orderID, false, 0); return e }); err != nil {
			c.a.log.Error("auto print", "err", err)
		}
		return nil
	})
	rt.staff("POST /orders/{id}/print-tickets", "staff", func(c *C) error {
		n, err := c.printTickets(c.printNumParam("id"), true, 0)
		if err != nil {
			return err
		}
		return c.JSON(M{"queued": n})
	})

	/* ----- receipts ----- */
	rt.staff("POST /orders/{id}/print-receipt", "staff", func(c *C) error {
		o, err := c.One(`SELECT * FROM orders WHERE id = ?`, c.printNumParam("id"))
		if err != nil {
			return err
		}
		if o == nil {
			return notFound("Not found")
		}
		r, err := c.proReceiptData(o)
		if err != nil {
			return err
		}
		if c.S()["receipt_qr"] != "0" {
			tok, err := c.proReceiptToken(i64(o["id"]))
			if err != nil {
				return err
			}
			l := ""
			if c.Slug() != "main" {
				l = "?l=" + c.Slug()
			}
			r["qrUrl"] = c.PublicBase() + "/r/" + str(tok) + l
		}
		n, err := c.printEnqueue(M{"kind": "receipt", "title": fmt.Sprintf("Receipt #%v", o["number"]), "lines": c.printReceiptLines(r, 42), "drawer": str(o["payment_method"]) == "cash"}, c.U.Name)
		if err != nil {
			return err
		}
		return c.JSON(M{"queued": n})
	})

	// keep the queue small
	a.every("print.cleanup", 10*time.Minute, func(c *C) error {
		if _, err := c.Run(`DELETE FROM print_jobs WHERE created_at < datetime('now','-3 days')`); err != nil {
			return err
		}
		_, err := c.Run(`UPDATE print_jobs SET status = 'failed', error = COALESCE(error, 'No print helper picked it up') WHERE status = 'queued' AND created_at < datetime('now','-30 minutes')`)
		return err
	})
}
