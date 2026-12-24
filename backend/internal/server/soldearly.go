package server

// Port of soldearly.js: "Sold out too early" on the 86 history page. Dishes that ran out at least twice in the last 4
// weeks before that weekday's usual busiest hour (the hour with the most paid sales on that weekday over the 8 weeks
// before today, in the business time zone). For each dish: when it ran out, how early on average (before the busy hour,
// and before closing when opening hours are set), the sales it likely cost (the 86 history's own estimate,
// floorUsualIn) and a suggestion: "Make about N more", N = what it sells in an average open hour x the hours it was gone
// before close (without opening hours: how long it stayed sold out), rounded up; "Raise par from X to Y" when the dish
// has a prep par. Monday mornings managers get the top 3 (autopilot job "sold out early"), only when there are any.
// Managers can raise the par in one tap: POST /eighty-six/too-early/{itemId}/raise-par {par} (flowSetPrepPar, the par
// editor's update; 404 when the dish is gone, 409 when the new par isn't higher).

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerSoldEarly) }

const soldearlyMin = 2

type soldearlyParts struct {
	day  string
	wd   int
	hour int
	time string
	at   float64
}

func soldearlyLocal(ts string, loc *time.Location) (soldearlyParts, bool) {
	t, ok := upkeepParseTS(ts)
	if !ok {
		return soldearlyParts{}, false
	}
	l := t.In(loc)
	return soldearlyParts{day: l.Format("2006-01-02"), wd: int(l.Weekday()), hour: l.Hour(), time: l.Format("15:04"), at: float64(l.Hour()) + float64(l.Minute())/60}, true
}

func soldearlyHoursOf(hm string) float64 {
	h, _ := strconv.Atoi(hm[0:2])
	m, _ := strconv.Atoi(hm[3:5])
	return float64(h) + float64(m)/60
}

func soldearlyPad(n int) string { return fmt.Sprintf("%02d", n) }

func soldearlyAvg(xs []float64) float64 {
	s := 0.0
	for _, x := range xs {
		s += x
	}
	return s / float64(len(xs))
}

type soldearlyRun struct {
	view      M
	busy, out float64
	close     float64
	hasClose  bool
	lost      int64
}

// soldearlyReport is soldEarly(usualIn).
func (c *C) soldearlyReport() (M, error) {
	tz := opsTZ(c)
	loc := loadTZ(tz)
	today := opsToday(c)
	now := store.Now()
	salesFrom, _ := opsDayBounds(addDays(today, -56), tz)
	salesTo, _ := opsDayBounds(today, tz)
	var sums [7][24]int64
	openHours := map[string]bool{}
	orders, err := c.All(`SELECT paid_at, total_cents FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at COLLATE "C" >= ? AND paid_at COLLATE "C" < ? ORDER BY id`, salesFrom, salesTo)
	if err != nil {
		return nil, err
	}
	for _, o := range orders {
		p, ok := soldearlyLocal(str(o["paid_at"]), loc)
		if !ok {
			continue
		}
		sums[p.wd][p.hour] += i64(o["total_cents"])
		openHours[p.day+" "+strconv.Itoa(p.hour)] = true
	}
	peak := [7]int{}
	for wd := 0; wd < 7; wd++ {
		best := -1
		for hr := 0; hr < 24; hr++ {
			if v := sums[wd][hr]; v > 0 && (best < 0 || v > sums[wd][best]) {
				best = hr
			}
		}
		peak[wd] = best
	}
	week := officeWeek(c.S())
	from := addDays(today, -27)
	fromStart, _ := opsDayBounds(from, tz)
	rows, err := c.All(`SELECT * FROM eightysix_log WHERE out_at COLLATE "C" >= ? ORDER BY out_at, id`, fromStart)
	if err != nil {
		return nil, err
	}
	type dish struct {
		itemID any
		name   any
		runs   []soldearlyRun
	}
	by := map[int64]*dish{}
	order := []int64{}
	for _, r := range rows {
		outAt := str(r["out_at"])
		p, ok := soldearlyLocal(outAt, loc)
		if !ok {
			continue
		}
		pk := peak[p.wd]
		if pk < 0 || p.at >= float64(pk) {
			continue
		}
		end := now
		if truthy(r["back_at"]) {
			end = str(r["back_at"])
		}
		missed, err := c.floorUsualIn(r["item_id"], outAt, floorSQLOf(min(opsMs(end), opsMs(outAt)+86400000)))
		if err != nil {
			return nil, err
		}
		run := soldearlyRun{busy: float64(pk) - p.at, out: float64(min(opsMs(end)-opsMs(outAt), 86400000)) / 3600000}
		var beforeClose any
		if len(week) == 7 {
			if hrs, ok := week[p.wd].(map[string]any); ok {
				open := soldearlyHoursOf(str(hrs["open"]))
				cl := soldearlyHoursOf(str(hrs["close"]))
				if cl <= open {
					cl += 24
				}
				run.close, run.hasClose = math.Max(0, cl-p.at), true
				beforeClose = huddleR1(run.close)
			}
		}
		run.lost = roundJS(missed * float64(i64(r["price_cents"])))
		run.view = M{"day": p.day, "weekday": houseWeekdays[p.wd], "time": p.time, "busyHour": soldearlyPad(pk) + ":00", "hoursBeforeBusy": huddleR1(run.busy),
			"hoursBeforeClose": beforeClose, "lostCents": run.lost, "stillOut": !truthy(r["back_at"])}
		k := i64(r["item_id"])
		d := by[k]
		if d == nil {
			d = &dish{itemID: r["item_id"]}
			by[k] = d
			order = append(order, k)
		}
		d.name = r["name"]
		d.runs = append(d.runs, run)
	}
	items := []M{}
	var lostAll int64
	for _, k := range order {
		d := by[k]
		if len(d.runs) < soldearlyMin {
			continue
		}
		sv, err := c.Val(`SELECT COALESCE(SUM(i.qty),0)::float8 q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id = ? AND o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at COLLATE "C" >= ? AND o.paid_at COLLATE "C" < ?`,
			d.itemID, salesFrom, salesTo)
		if err != nil {
			return nil, err
		}
		sold := f64(sv)
		perHour := 0.0
		if len(openHours) > 0 {
			perHour = sold / float64(len(openHours))
		}
		closes, outs, busys := []float64{}, []float64{}, []float64{}
		var lost int64
		views := []M{}
		for i := len(d.runs) - 1; i >= 0; i-- {
			views = append(views, d.runs[i].view)
		}
		for _, r := range d.runs {
			if r.hasClose {
				closes = append(closes, r.close)
			}
			outs = append(outs, r.out)
			busys = append(busys, r.busy)
			lost += r.lost
		}
		basis := "out"
		gap := 0.0
		var avgClose any
		if len(closes) > 0 {
			basis, gap = "close", soldearlyAvg(closes)
			avgClose = huddleR1(gap)
		} else {
			gap = soldearlyAvg(outs)
		}
		mk := int64(math.Max(1, math.Ceil(perHour*gap)))
		m, err := c.One(`SELECT prep_par FROM menu_items WHERE id = ?`, d.itemID)
		if err != nil {
			return nil, err
		}
		var par, parTo, parSug any
		if m != nil && i64(m["prep_par"]) > 0 {
			pv := i64(m["prep_par"])
			par, parTo, parSug = pv, pv+mk, fmt.Sprintf("Raise par from %d to %d", pv, pv+mk)
		}
		explain := fmt.Sprintf("It sells about %s an hour and runs out about %s hours before closing, so about %d more should last the day.", fmtJSNum(huddleR1(perHour)), fmtJSNum(huddleR1(gap)), mk)
		if basis == "out" {
			explain = fmt.Sprintf("It sells about %s an hour and stays sold out about %s hours each time, so about %d more should cover that. Add your opening hours in Settings for a closer number.", fmtJSNum(huddleR1(perHour)), fmtJSNum(huddleR1(gap)), mk)
		}
		lostAll += lost
		items = append(items, M{"itemId": d.itemID, "name": d.name, "times": len(d.runs), "avgHoursBeforeBusy": huddleR1(soldearlyAvg(busys)), "avgHoursBeforeClose": avgClose,
			"lostCents": lost, "soldIn8Weeks": sold, "perHour": huddleR1(perHour), "hoursGone": huddleR1(gap), "basis": basis, "make": mk,
			"suggestion": fmt.Sprintf("Make about %d more", mk), "par": par, "parTo": parTo, "parSuggestion": parSug, "explain": explain, "runs": views})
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
	busy := []M{}
	for wd := 0; wd < 7; wd++ {
		var h any
		if peak[wd] >= 0 {
			h = soldearlyPad(peak[wd]) + ":00"
		}
		busy = append(busy, M{"weekday": houseWeekdays[wd], "hour": h})
	}
	return M{"from": from, "to": today, "minTimes": soldearlyMin, "hoursSet": len(week) == 7, "openHours": len(openHours), "busyHours": busy, "lostCents": lostAll, "items": items}, nil
}

// soldearlyTell is soldEarlyTell: tells managers about the top 3 dishes. Returns them (none: nothing sent).
func (c *C) soldearlyTell() ([]M, error) {
	r, err := c.soldearlyReport()
	if err != nil {
		return nil, err
	}
	items := r["items"].([]M)
	if len(items) == 0 {
		return []M{}, nil
	}
	if len(items) > 3 {
		items = items[:3]
	}
	body := ""
	for i, it := range items {
		sug := it["suggestion"]
		if it["parSuggestion"] != nil {
			sug = it["parSuggestion"]
		}
		if i > 0 {
			body += " "
		}
		body += fmt.Sprintf("%s ran out %d times before the rush: %s.", str(it["name"]), it["times"].(int), str(sug))
	}
	c.upkeepTellManagers(c.S()["business_name"]+": sold out too early", body, "/eighty-six", "sold-out-early")
	return items, nil
}

func (a *App) registerSoldEarly(rt *router) {
	rt.staff("GET /eighty-six/too-early", "manager", func(c *C) error {
		if err := c.floorSync86(); err != nil {
			return err
		}
		r, err := c.soldearlyReport()
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	rt.staff("POST /eighty-six/too-early/send", "manager", func(c *C) error {
		if err := c.floorSync86(); err != nil {
			return err
		}
		top, err := c.soldearlyTell()
		if err != nil {
			return err
		}
		names := []any{}
		for _, it := range top {
			names = append(names, it["name"])
		}
		if len(top) > 0 {
			word := "dishes"
			if len(top) == 1 {
				word = "dish"
			}
			if err := c.Audit("eightysix.early_sent", fmt.Sprintf("%d %s", len(top), word)); err != nil {
				return err
			}
		}
		return c.JSON(M{"sent": len(top), "names": names})
	})
	rt.staff("POST /eighty-six/too-early/{itemId}/raise-par", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("par", valid.Int().Min(1).Max(999)))
		if err != nil {
			return err
		}
		par := i64(b["par"])
		var m M
		if id, e := strconv.Atoi(c.Param("itemId")); e == nil && id > 0 {
			if m, err = c.One(`SELECT id, name, prep_par FROM menu_items WHERE id = ?`, id); err != nil {
				return err
			}
		}
		if m == nil {
			return notFound("That dish is gone")
		}
		from := int64(0)
		if i64(m["prep_par"]) > 0 {
			from = i64(m["prep_par"])
		}
		name := str(m["name"])
		if par <= from {
			return conflict(fmt.Sprintf("The par for %s is already %d. Pick a higher number.", name, from))
		}
		if err := c.flowSetPrepPar(m["id"], par); err != nil {
			return err
		}
		if err := c.Audit("prep.par_raised", fmt.Sprintf("Raised par for %s from %d to %d (sold out too early)", name, from, par)); err != nil {
			return err
		}
		c.Notify("menu")
		return c.JSON(M{"ok": true, "itemId": m["id"], "name": name, "from": from, "par": par})
	})
	// Monday from 8am, once a day per location.
	a.every("sold out early", time.Hour, func(c *C) error {
		n := time.Now().In(loadTZ(opsTZ(c)))
		if n.Weekday() != time.Monday || n.Hour() < 8 {
			return nil
		}
		first, err := c.ownerOnce("soldearly:" + opsToday(c))
		if err != nil || !first {
			return err
		}
		if err := c.floorSync86(); err != nil {
			return err
		}
		_, err = c.soldearlyTell()
		return err
	})
}
