package server

import (
	"fmt"
	"math"
	"sort"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of floorlog.js (round 33): the two-stage food cooling log, an online review tracker, high chairs and
// accessibility needs on bookings and the waitlist, and a history of every 86 with roughly what it cost in sales.
// (The tables are created by migrations/0013_round33.sql.)

func init() { modules = append(modules, (*App).registerFloorLog) }

// Cooked food: from 135°F down to 70°F within 2 hours, then to 41°F within 6 hours of the start.
const (
	floorHot    = 135
	floorMid    = 70
	floorCold   = 41
	floorStage1 = 120
	floorStage2 = 360
	floorEvery  = 30
)

var floorSources = []string{"google", "yelp", "tripadvisor", "facebook", "opentable", "other"}

/* ---------- JS-like helpers ---------- */

// floorSQLOf is sqlOf(t): epoch milliseconds as a stored UTC timestamp.
func floorSQLOf(ms int64) string { return opsFmtSQL(time.UnixMilli(ms)) }

// floorMinsBetween is minsBetween(a, b) = Math.floor((ms(b) - ms(a)) / 60000).
func floorMinsBetween(a, b string) int64 {
	return int64(math.Floor(float64(opsMs(b)-opsMs(a)) / 60000))
}

// floorDays is Math.min(max, Math.max(1, Math.floor(Number(req.query.days)) || def)).
func floorDays(c *C, def, max float64) int {
	n := math.Floor(safetyQNum(c, "days"))
	if math.IsNaN(n) || n == 0 {
		n = def
	}
	return int(math.Min(max, math.Max(1, n)))
}

// floorSlice16 is s.slice(0, n) counted in UTF-16 code units, as JS does.
func floorSlice16(s string, n int) string {
	u := utf16.Encode([]rune(s))
	if len(u) <= n {
		return s
	}
	return string(utf16.Decode(u[:n]))
}

func floorIn(v string, list []string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

/* ---------- food cooling log ---------- */

func (c *C) floorBatch(id any) (store.Row, error) {
	b, err := c.One(`SELECT * FROM cooling_batches WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if b == nil {
		return nil, notFound("Not found")
	}
	return b, nil
}

func (c *C) floorBatchView(b store.Row, now string) (M, error) {
	rows, err := c.All(`SELECT t.temp, t.at, u.name by_name FROM cooling_temps t LEFT JOIN users u ON u.id = t.user_id WHERE t.batch_id = ? ORDER BY t.at, t.id`, b["id"])
	if err != nil {
		return nil, err
	}
	tz := opsTZ(c)
	temps := []M{}
	for _, t := range rows {
		temps = append(temps, M{"temp": t["temp"], "at": t["at"], "time": teamcareLocalHMOf(str(t["at"]), tz), "by": orNil(t["by_name"])})
	}
	var last M
	if len(temps) > 0 {
		last = temps[len(temps)-1]
	}
	startAt := str(b["start_at"])
	elapsed := floorMinsBetween(startAt, now)
	stage1, stage2 := truthy(b["stage1_at"]), truthy(b["stage2_at"])
	status, problem := "", ""
	switch {
	case truthy(b["action"]):
		status = str(b["action"])
	case stage2:
		status = "done"
	case !stage1 && elapsed > floorStage1:
		status, problem = "failed", fmt.Sprintf("Not down to %d°F within 2 hours", floorMid)
	case stage1 && elapsed > floorStage2:
		status, problem = "failed", fmt.Sprintf("Not down to %d°F within 6 hours", floorCold)
	default:
		status = "cooling"
	}
	var deadline, nextCheck, minutesLeft any
	checkDue := false
	if status == "cooling" {
		lim := int64(floorStage1)
		if stage1 {
			lim = floorStage2
		}
		dl := floorSQLOf(opsMs(startAt) + lim*60000)
		from := startAt
		if last != nil {
			from = str(last["at"])
		}
		nc := floorSQLOf(min(opsMs(from)+floorEvery*60000, opsMs(dl)))
		deadline, nextCheck, minutesLeft = dl, nc, floorMinsBetween(now, dl)
		checkDue = nc <= now
	}
	stage := 0
	if stage2 {
		stage = 2
	} else if stage1 {
		stage = 1
	}
	lastTemp := b["start_temp"]
	if last != nil {
		lastTemp = last["temp"]
	}
	return M{"id": b["id"], "item": b["item"], "amount": b["amount"], "startTemp": b["start_temp"], "startAt": b["start_at"], "stage1At": orNil(b["stage1_at"]), "stage2At": orNil(b["stage2_at"]),
		"status": status, "problem": problem, "stage": stage, "elapsedMin": elapsed, "deadline": deadline, "minutesLeft": minutesLeft, "nextCheck": nextCheck, "checkDue": checkDue,
		"lastTemp": lastTemp, "temps": temps, "action": orNil(b["action"]), "actionNote": b["action_note"], "actionAt": orNil(b["action_at"])}, nil
}

// floorCoolingSweep is h.coolingSweep: tell everyone once when a batch is due a check, nearly out of time, or failed.
func (c *C) floorCoolingSweep() error {
	now := store.Now()
	rows, err := c.All(`SELECT * FROM cooling_batches WHERE stage2_at IS NULL AND action IS NULL ORDER BY id`)
	if err != nil {
		return err
	}
	biz := c.safetyBiz()
	fire := func(key, title, body string) error {
		r, err := c.Run(`INSERT INTO cooling_alerts (key, at) VALUES (?,?) ON CONFLICT DO NOTHING`, key, now)
		if err != nil {
			return err
		}
		if r.Changes > 0 {
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": title, "body": body, "tag": key, "url": "/cooling"}, 0)
		}
		return nil
	}
	for _, b := range rows {
		v, err := c.floorBatchView(b, now)
		if err != nil {
			return err
		}
		item, stage := str(b["item"]), v["stage"].(int)
		switch {
		case v["status"] == "failed":
			err = fire(fmt.Sprintf("cool-fail:%v:%d", b["id"], stage), fmt.Sprintf("%s: %s missed its cooling time", biz, item), str(v["problem"])+". Reheat to 165°F or throw it out.")
		case v["minutesLeft"] != nil && v["minutesLeft"].(int64) <= 15:
			under := floorMid
			if stage != 0 {
				under = floorCold
			}
			err = fire(fmt.Sprintf("cool-soon:%v:%d", b["id"], stage), fmt.Sprintf("%s: check %s", biz, item), fmt.Sprintf("%d minutes left to get it under %d°F.", v["minutesLeft"], under))
		case v["checkDue"] == true:
			err = fire(fmt.Sprintf("cool-check:%v:%d", b["id"], len(v["temps"].([]M))), biz+": temp check", fmt.Sprintf("Time to take the temperature of %s.", item))
		}
		if err != nil {
			return err
		}
	}
	return nil
}

/* ---------- online reviews ---------- */

func floorReviewSchema() *valid.ObjectS {
	return valid.Ordered("source", valid.Enum(floorSources...), "rating", valid.Int().MinMsg(1, "Pick 1 to 5 stars").MaxMsg(5, "Pick 1 to 5 stars"),
		"author", valid.String().Trim().Max(60).Default(""), "body", valid.String().Trim().Max(4000).Default(""), "day", safetyDayField("Pick the date"))
}

func (c *C) floorReview(id any) (store.Row, error) {
	r, err := c.One(`SELECT * FROM reviews WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	return r, nil
}

func floorReviewView(r store.Row) M {
	return M{"id": r["id"], "source": r["source"], "rating": r["rating"], "author": r["author"], "body": r["body"], "day": r["day"], "replied": truthy(r["replied_at"]),
		"repliedAt": orNil(r["replied_at"]), "replyNote": r["reply_note"]}
}

// floorAvg is avg(rows): the mean rating to one decimal, or nil for none.
func floorAvg(rows []store.Row) any {
	if len(rows) == 0 {
		return nil
	}
	var sum int64
	for _, r := range rows {
		sum += i64(r["rating"])
	}
	return huddleR1(float64(sum) / float64(len(rows)))
}

/* ---------- high chairs and accessibility ---------- */

func floorNeedSchema() *valid.ObjectS {
	return valid.Ordered("highChairs", valid.Int().Min(0).Max(10).Default(0), "boosters", valid.Int().Min(0).Max(10).Default(0), "wheelchair", valid.Bool().Default(false),
		"note", valid.String().Trim().Max(120).Default(""))
}

func (c *C) floorSetNeeds(kind string, id int64, b valid.M) error {
	if i64(b["highChairs"]) == 0 && i64(b["boosters"]) == 0 && b["wheelchair"] != true && str(b["note"]) == "" {
		_, err := c.Run(`DELETE FROM guest_needs WHERE kind = ? AND ref_id = ?`, kind, id)
		return err
	}
	wc := 0
	if b["wheelchair"] == true {
		wc = 1
	}
	_, err := c.Run(`INSERT INTO guest_needs (kind, ref_id, high_chairs, boosters, wheelchair, note) VALUES (?,?,?,?,?,?) ON CONFLICT(kind, ref_id) DO UPDATE SET high_chairs = excluded.high_chairs, boosters = excluded.boosters, wheelchair = excluded.wheelchair, note = excluded.note`,
		kind, id, b["highChairs"], b["boosters"], wc, b["note"])
	return err
}

func (c *C) floorNeedView(kind string, id any) (M, error) {
	n, err := c.One(`SELECT * FROM guest_needs WHERE kind = ? AND ref_id = ?`, kind, id)
	if err != nil {
		return nil, err
	}
	if n == nil {
		return M{"highChairs": int64(0), "boosters": int64(0), "wheelchair": false, "note": ""}, nil
	}
	return M{"highChairs": i64(n["high_chairs"]), "boosters": i64(n["boosters"]), "wheelchair": truthy(n["wheelchair"]), "note": str(n["note"])}, nil
}

/* ---------- 86 history ---------- */

// floorSync86 is h.sync86: anything sold out (stock at 0 or below) is logged when it's first seen, and closed when it
// comes back.
func (c *C) floorSync86() error {
	now := store.Now()
	outRows, err := c.All(`SELECT id, name, price_cents FROM menu_items WHERE stock IS NOT NULL AND stock <= 0 ORDER BY id`)
	if err != nil {
		return err
	}
	out := map[int64]bool{}
	for _, m := range outRows {
		out[i64(m["id"])] = true
	}
	open, err := c.All(`SELECT * FROM eightysix_log WHERE back_at IS NULL ORDER BY id`)
	if err != nil {
		return err
	}
	openIDs := map[int64]bool{}
	for _, o := range open {
		openIDs[i64(o["item_id"])] = true
		if !out[i64(o["item_id"])] {
			if _, err := c.Run(`UPDATE eightysix_log SET back_at = ? WHERE id = ?`, now, o["id"]); err != nil {
				return err
			}
		}
	}
	for _, m := range outRows {
		if openIDs[i64(m["id"])] {
			continue
		}
		if _, err := c.Run(`INSERT INTO eightysix_log (item_id, name, price_cents, out_at) VALUES (?,?,?,?)`, m["id"], m["name"], i64(m["price_cents"]), now); err != nil {
			return err
		}
	}
	return nil
}

// floorUsualIn is usualIn(itemId, from, to): what the item usually sells in the same window on the same weekday over
// the four weeks before.
func (c *C) floorUsualIn(itemID any, from, to string) (float64, error) {
	q := 0.0
	for _, n := range []int64{7, 14, 21, 28} {
		a, b := floorSQLOf(opsMs(from)-n*86400000), floorSQLOf(opsMs(to)-n*86400000)
		v, err := c.Val(`SELECT COALESCE(SUM(i.qty),0)::float8 q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id = ? AND o.status <> 'void' AND o.created_at COLLATE "C" >= ? AND o.created_at COLLATE "C" < ?`,
			itemID, a, b)
		if err != nil {
			return 0, err
		}
		q += f64(v)
	}
	return q / 4, nil
}

func (a *App) registerFloorLog(rt *router) {
	/* ================= food cooling log ================= */
	rt.staff("GET /cooling", "staff", func(c *C) error {
		days := floorDays(c, 7, 90)
		now := store.Now()
		since, _ := opsDayBounds(addDays(opsToday(c), -(days-1)), opsTZ(c))
		rows, err := c.All(`SELECT * FROM cooling_batches WHERE start_at >= ? OR (stage2_at IS NULL AND action IS NULL) ORDER BY start_at DESC, id DESC`, since)
		if err != nil {
			return err
		}
		active, recent := []M{}, []M{}
		counts := map[string]int{}
		for _, b := range rows {
			v, err := c.floorBatchView(b, now)
			if err != nil {
				return err
			}
			st := str(v["status"])
			counts[st]++
			if st == "cooling" || st == "failed" {
				active = append(active, v)
			} else {
				recent = append(recent, v)
			}
		}
		return c.JSON(M{"rules": M{"hot": floorHot, "mid": floorMid, "cold": floorCold, "stage1Min": floorStage1, "stage2Min": floorStage2, "everyMin": floorEvery},
			"active": active, "recent": recent, "counts": M{"cooling": counts["cooling"], "failed": counts["failed"], "done": counts["done"]}})
	})
	rt.staff("POST /cooling", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("item", valid.String().Trim().MinMsg(1, "What is cooling?").Max(60), "amount", valid.String().Trim().Max(40).Default(""),
			"temp", valid.Number().Min(0).Max(250)))
		if err != nil {
			return err
		}
		if valid.ToFloat(b["temp"]) < floorHot {
			return bad(fmt.Sprintf("Start the log while it's still at %d°F or hotter", floorHot))
		}
		r, err := c.Run(`INSERT INTO cooling_batches (item, amount, start_temp, start_at, user_id) VALUES (?,?,?,?,?)`, b["item"], b["amount"], valid.ToFloat(b["temp"]), store.Now(), c.U.ID)
		if err != nil {
			return err
		}
		c.Notify("cooling")
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("POST /cooling/{id}/temp", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		cb, err := c.floorBatch(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("temp", valid.Number().Min(-20).Max(250)))
		if err != nil {
			return err
		}
		now := store.Now()
		v, err := c.floorBatchView(cb, now)
		if err != nil {
			return err
		}
		if v["status"] != "cooling" {
			if v["status"] == "failed" {
				return conflict("Out of time. Reheat it to 165°F or throw it out.")
			}
			return conflict("This batch is finished")
		}
		temp := valid.ToFloat(b["temp"])
		if _, err := c.Run(`INSERT INTO cooling_temps (batch_id, temp, at, user_id) VALUES (?,?,?,?)`, cb["id"], temp, now, c.U.ID); err != nil {
			return err
		}
		if !truthy(cb["stage1_at"]) && temp <= floorMid {
			if _, err := c.Run(`UPDATE cooling_batches SET stage1_at = ? WHERE id = ?`, now, cb["id"]); err != nil {
				return err
			}
		}
		if temp <= floorCold {
			if _, err := c.Run(`UPDATE cooling_batches SET stage1_at = COALESCE(stage1_at, ?), stage2_at = ? WHERE id = ?`, now, now, cb["id"]); err != nil {
				return err
			}
		}
		c.Notify("cooling")
		nb, err := c.floorBatch(cb["id"])
		if err != nil {
			return err
		}
		out, err := c.floorBatchView(nb, now)
		if err != nil {
			return err
		}
		return c.JSON(out)
	})
	rt.staff("POST /cooling/{id}/action", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		cb, err := c.floorBatch(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("action", valid.Enum("reheated", "discarded"), "note", valid.String().Trim().Max(200).Default("")))
		if err != nil {
			return err
		}
		if truthy(cb["action"]) {
			return conflict("Already handled")
		}
		if truthy(cb["stage2_at"]) {
			return conflict("This batch cooled in time")
		}
		if _, err := c.Run(`UPDATE cooling_batches SET action = ?, action_note = ?, action_at = ? WHERE id = ?`, b["action"], b["note"], store.Now(), cb["id"]); err != nil {
			return err
		}
		detail := str(cb["item"])
		if n := str(b["note"]); n != "" {
			detail += ": " + n
		}
		if err := c.Audit("cooling."+str(b["action"]), detail); err != nil {
			return err
		}
		c.Notify("cooling")
		return c.OK()
	})
	a.G["coolingSweep"] = func(c *C, args ...any) (any, error) { return nil, c.floorCoolingSweep() }
	a.every("cooling log", 60*time.Second, func(c *C) error { return c.floorCoolingSweep() })

	/* ================= online reviews ================= */
	rt.staff("GET /reviews", "manager", func(c *C) error {
		days := floorDays(c, 90, 730)
		today := opsToday(c)
		from := addDays(today, -(days - 1))
		var source any
		if s, ok := safetyQ(c, "source"); ok && floorIn(s, floorSources) {
			source = s
		}
		all, err := c.All(`SELECT * FROM reviews WHERE day >= ? ORDER BY day DESC, id DESC`, from)
		if err != nil {
			return err
		}
		rows := all
		if source != nil {
			rows = []store.Row{}
			for _, r := range all {
				if str(r["source"]) == source {
					rows = append(rows, r)
				}
			}
		}
		bySource := []M{}
		for _, s := range floorSources {
			x := []store.Row{}
			un := 0
			for _, r := range all {
				if str(r["source"]) == s {
					x = append(x, r)
					if !truthy(r["replied_at"]) {
						un++
					}
				}
			}
			if len(x) > 0 {
				bySource = append(bySource, M{"source": s, "count": len(x), "avg": floorAvg(x), "unanswered": un})
			}
		}
		months := []M{}
		for i := 5; i >= 0; i-- {
			m := teamcareMonthBack(today[:7], i)
			var y []store.Row
			if source != nil {
				y, err = c.All(`SELECT rating FROM reviews WHERE substr(day,1,7) = ? AND source = ?`, m, source)
			} else {
				y, err = c.All(`SELECT rating FROM reviews WHERE substr(day,1,7) = ?`, m)
			}
			if err != nil {
				return err
			}
			months = append(months, M{"month": m, "count": len(y), "avg": floorAvg(y)})
		}
		stars := []M{}
		for n := int64(5); n >= 1; n-- {
			k := 0
			for _, r := range rows {
				if i64(r["rating"]) == n {
					k++
				}
			}
			stars = append(stars, M{"stars": n, "count": k})
		}
		un, unLow := 0, 0
		list := []M{}
		for i, r := range rows {
			if !truthy(r["replied_at"]) {
				un++
				if i64(r["rating"]) <= 3 {
					unLow++
				}
			}
			if i < 200 {
				list = append(list, floorReviewView(r))
			}
		}
		return c.JSON(M{"from": from, "to": today, "source": source, "count": len(rows), "avg": floorAvg(rows), "unanswered": un, "unansweredLow": unLow,
			"stars": stars, "bySource": bySource, "months": months, "list": list})
	})
	rt.staff("POST /reviews", "manager", func(c *C) error {
		b, err := c.Body(floorReviewSchema())
		if err != nil {
			return err
		}
		if str(b["day"]) > opsToday(c) {
			return bad("That date is in the future")
		}
		r, err := c.Run(`INSERT INTO reviews (source, rating, author, body, day, created_by, created_at) VALUES (?,?,?,?,?,?,?)`, b["source"], b["rating"], b["author"], b["body"], b["day"], c.U.ID, store.Now())
		if err != nil {
			return err
		}
		if i64(b["rating"]) <= 2 {
			body := str(b["body"])
			if body == "" {
				body = "No text"
			}
			c.upkeepTellManagers(fmt.Sprintf("%s: %d-star %s review", c.safetyBiz(), i64(b["rating"]), str(b["source"])), floorSlice16(body, 140), "/reviews", fmt.Sprintf("review-%d", r.LastID))
		}
		return c.JSON(M{"id": r.LastID})
	})
	rt.staff("PUT /reviews/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.floorReview(id)
		if err != nil {
			return err
		}
		b, err := c.Body(floorReviewSchema())
		if err != nil {
			return err
		}
		if str(b["day"]) > opsToday(c) {
			return bad("That date is in the future")
		}
		if _, err := c.Run(`UPDATE reviews SET source = ?, rating = ?, author = ?, body = ?, day = ? WHERE id = ?`, b["source"], b["rating"], b["author"], b["body"], b["day"], r["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("DELETE /reviews/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.floorReview(id)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM reviews WHERE id = ?`, r["id"]); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("POST /reviews/{id}/reply", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.floorReview(id)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("replied", valid.Bool().Default(true), "note", valid.String().Trim().Max(2000).Default("")))
		if err != nil {
			return err
		}
		var at any
		note := ""
		if b["replied"] == true {
			at, note = store.Now(), str(b["note"])
		}
		if _, err := c.Run(`UPDATE reviews SET replied_at = ?, reply_note = ? WHERE id = ?`, at, note, r["id"]); err != nil {
			return err
		}
		return c.OK()
	})

	/* ================= high chairs and accessibility ================= */
	putNeeds := func(kind, table, scope string) func(c *C) error {
		return func(c *C) error {
			id, err := c.ID()
			if err != nil {
				return err
			}
			r, err := c.One(`SELECT 1 x FROM `+table+` WHERE id = ?`, id)
			if err != nil {
				return err
			}
			if r == nil {
				return notFound("Not found")
			}
			b, err := c.Body(floorNeedSchema())
			if err != nil {
				return err
			}
			if err := c.floorSetNeeds(kind, id, b); err != nil {
				return err
			}
			c.Notify(scope)
			return c.OK()
		}
	}
	rt.staff("PUT /needs/booking/{id}", "staff", putNeeds("booking", "bookings", "bookings"))
	rt.staff("PUT /needs/guest/{id}", "staff", putNeeds("guest", "guests", "guests"))
	// Today's bookings and everyone on the floor or the waitlist, with what they need and when you'd run short.
	rt.staff("GET /needs", "staff", func(c *C) error {
		s := c.S()
		today := opsToday(c)
		date := today
		if d, ok := safetyQ(c, "date"); ok && backbarValidDay(d) {
			date = d
		}
		haveHC, haveB := int64(backNum(s["high_chairs"], 0)), int64(backNum(s["boosters"], 0))
		dur := int(backNum(s["booking_duration_minutes"], 90))
		type entry struct {
			m        M
			time     string
			kind     string
			id       int64
			from, to int
			hc, bo   int64
		}
		mins := func(hm string) int {
			var h, m int
			fmt.Sscanf(teamcareSlice(hm, 0, 2), "%d", &h)
			fmt.Sscanf(teamcareSlice(hm, 3, 5), "%d", &m)
			return h*60 + m
		}
		bookings := []entry{}
		brows, err := c.All(`SELECT b.id, b.party_size, b.start_local, b.status, c.name FROM bookings b LEFT JOIN customers c ON c.id = b.customer_id WHERE substr(b.start_local,1,10) = ? AND b.status IN ('booked','checked_in') ORDER BY b.start_local COLLATE "C", b.id`, date)
		if err != nil {
			return err
		}
		for _, b := range brows {
			v, err := c.floorNeedView("booking", b["id"])
			if err != nil {
				return err
			}
			name := b["name"]
			if !truthy(name) {
				name = "Guest"
			}
			st := str(b["start_local"])
			t := teamcareSlice(st, 11, len(st))
			v["kind"], v["id"], v["name"], v["partySize"], v["time"], v["status"] = "booking", b["id"], name, b["party_size"], t, b["status"]
			f := mins(t)
			bookings = append(bookings, entry{v, t, "booking", i64(b["id"]), f, f + dur, i64(v["highChairs"]), i64(v["boosters"])})
		}
		walkins := []entry{}
		if date == today {
			grows, err := c.All(`SELECT id, name, party_size, status, created_at FROM guests WHERE kind = 'table' AND status IN ('waiting','buzzed','acknowledged','seated') ORDER BY created_at COLLATE "C", id`)
			if err != nil {
				return err
			}
			nowM := mins(teamcareLocalHM(c))
			tz := opsTZ(c)
			for _, g := range grows {
				v, err := c.floorNeedView("guest", g["id"])
				if err != nil {
					return err
				}
				t := teamcareLocalHMOf(str(g["created_at"]), tz)
				v["kind"], v["id"], v["name"], v["partySize"], v["time"], v["status"] = "guest", g["id"], g["name"], g["party_size"], t, g["status"]
				f := mins(t)
				walkins = append(walkins, entry{v, t, "guest", i64(g["id"]), f, max(f, nowM) + dur, i64(v["highChairs"]), i64(v["boosters"])})
			}
		}
		// walk-ins count as in use from now for a normal table time; bookings from their time for the booking length
		spans := append(append([]entry{}, bookings...), walkins...)
		hmOf := func(m int) string { return fmt.Sprintf("%02d:%02d", (m/60)%24, m%60) }
		peak := func(get func(e entry) int64) M {
			var best int64
			var at any
			sorted := append([]entry{}, spans...)
			sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].from < sorted[j].from })
			for _, p := range sorted {
				var n int64
				for _, q := range spans {
					if q.from <= p.from && q.to > p.from {
						n += get(q)
					}
				}
				if n > best {
					best, at = n, hmOf(p.from)
				}
			}
			return M{"count": best, "at": at}
		}
		pkHC := peak(func(e entry) int64 { return e.hc })
		pkB := peak(func(e entry) int64 { return e.bo })
		all := append(append([]entry{}, bookings...), walkins...)
		sort.SliceStable(all, func(i, j int) bool {
			if x := upkeepCmp(all[i].time, all[j].time); x != 0 {
				return x < 0
			}
			if x := upkeepCmp(all[i].kind, all[j].kind); x != 0 {
				return x < 0
			}
			return all[i].id < all[j].id
		})
		list := []M{}
		wheel, withNeeds := 0, 0
		for _, e := range all {
			list = append(list, e.m)
			if e.m["wheelchair"] == true {
				wheel++
			}
			if e.hc != 0 || e.bo != 0 || e.m["wheelchair"] == true || str(e.m["note"]) != "" {
				withNeeds++
			}
		}
		return c.JSON(M{"date": date, "have": M{"highChairs": haveHC, "boosters": haveB}, "bookingMinutes": dur, "peak": M{"highChairs": pkHC, "boosters": pkB},
			"short":      M{"highChairs": haveHC > 0 && pkHC["count"].(int64) > haveHC, "boosters": haveB > 0 && pkB["count"].(int64) > haveB},
			"wheelchairs": wheel, "list": list, "withNeeds": withNeeds})
	})
	a.G["needsFor"] = func(c *C, args ...any) (any, error) {
		n, err := c.One(`SELECT high_chairs, boosters, wheelchair, note FROM guest_needs WHERE kind = ? AND ref_id = ?`, args[0], args[1])
		if err != nil || n == nil {
			return nil, err
		}
		return M{"high_chairs": n["high_chairs"], "boosters": n["boosters"], "wheelchair": n["wheelchair"], "note": n["note"]}, nil
	}

	/* ================= 86 history ================= */
	a.G["sync86"] = func(c *C, args ...any) (any, error) { return nil, c.floorSync86() }
	a.every("86 history", 60*time.Second, func(c *C) error { return c.floorSync86() })
	rt.staff("GET /eighty-six", "manager", func(c *C) error {
		if err := c.floorSync86(); err != nil {
			return err
		}
		days := floorDays(c, 30, 90)
		now := store.Now()
		today := opsToday(c)
		from := addDays(today, -(days - 1))
		start, _ := opsDayBounds(from, opsTZ(c))
		rows, err := c.All(`SELECT * FROM eightysix_log WHERE out_at >= ? ORDER BY out_at DESC, id DESC`, start)
		if err != nil {
			return err
		}
		tz := opsTZ(c)
		type agg struct {
			itemID              any
			name                any
			times               int
			minutes, lostCents  int64
			hours               map[string]int
		}
		list := []M{}
		by := map[int64]*agg{}
		order := []int64{}
		var lostTotal int64
		still := 0
		for _, r := range rows {
			outAt := str(r["out_at"])
			end := now
			if truthy(r["back_at"]) {
				end = str(r["back_at"])
			}
			minutes := floorMinsBetween(outAt, end)
			missed, err := c.floorUsualIn(r["item_id"], outAt, floorSQLOf(min(opsMs(end), opsMs(outAt)+86400000)))
			if err != nil {
				return err
			}
			lost := roundJS(missed * float64(i64(r["price_cents"])))
			tm := teamcareLocalHMOf(outAt, tz)
			stillOut := !truthy(r["back_at"])
			if stillOut {
				still++
			}
			lostTotal += lost
			list = append(list, M{"id": r["id"], "itemId": r["item_id"], "name": r["name"], "outAt": r["out_at"], "backAt": orNil(r["back_at"]), "day": sideworkLocalDateOf(outAt, tz),
				"time": tm, "minutes": minutes, "stillOut": stillOut, "missedQty": huddleR1(missed), "lostCents": lost})
			k := i64(r["item_id"])
			t := by[k]
			if t == nil {
				t = &agg{itemID: r["item_id"], name: r["name"], hours: map[string]int{}}
				by[k] = t
				order = append(order, k)
			}
			t.times++
			t.minutes += minutes
			t.lostCents += lost
			t.hours[teamcareSlice(tm, 0, 2)]++
		}
		items := []M{}
		for _, k := range order {
			t := by[k]
			var usual any
			bestH, bestN := "", -1
			for h, n := range t.hours {
				if n > bestN || (n == bestN && h < bestH) {
					bestH, bestN = h, n
				}
			}
			if bestN >= 0 {
				usual = bestH + ":00"
			}
			items = append(items, M{"itemId": t.itemID, "name": t.name, "times": t.times, "minutes": t.minutes, "lostCents": t.lostCents, "usualHour": usual})
		}
		sort.SliceStable(items, func(i, j int) bool {
			a, b := items[i], items[j]
			if a["times"].(int) != b["times"].(int) {
				return a["times"].(int) > b["times"].(int)
			}
			if a["lostCents"].(int64) != b["lostCents"].(int64) {
				return a["lostCents"].(int64) > b["lostCents"].(int64)
			}
			return upkeepCmp(str(a["name"]), str(b["name"])) < 0
		})
		if len(list) > 200 {
			list = list[:200]
		}
		return c.JSON(M{"from": from, "to": today, "count": len(rows), "stillOut": still, "lostCents": lostTotal, "items": items, "list": list})
	})
}
