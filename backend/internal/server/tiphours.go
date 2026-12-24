package server

// Port of tiphours.js: tips per hour worked (on the Tips page, managers and owners). Over the last N weeks (default 4,
// 1 to 12) up to today: per person (tips, hours worked, tips per hour) and by weekday (the team's tips per hour on each
// weekday: all the tips of those days / all the hours worked on them). Which tips count for a person:
//   - tip pool on (tip_pool_enabled): their share of the pool, worked out exactly like a tip payout for the same dates
//     (teamTipPool: hours worked x tip points; managers only when tip_pool_managers is on). By weekday uses each day's
//     pool: that day's tips / the pool's hours that day.
//   - tip pool off: the tips on the paid orders they took (orders.created_by). Hours are from clock-ins minus breaks,
//     for everyone. Tips on orders nobody on the team took are shown apart as "not linked".

import (
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerTipHours) }

var tiphoursDays = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}

type tiphoursPerson struct {
	userID     any
	name, role any
	hours      float64
	cents      int64
}

func tiphoursPer(cents int64, hours float64) any {
	if hours > 0 {
		return roundJS(float64(cents) / hours)
	}
	return nil
}

// tiphoursHours: hours worked per person between two UTC stamps (shifts clipped to the window, minus breaks).
func (c *C) tiphoursHours(a, z string) ([]*tiphoursPerson, error) {
	now := store.Now()
	rows, err := c.All(`SELECT s.user_id, s.clock_in, s.clock_out, s.break_minutes, u.name, u.role FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in < ? AND COALESCE(s.clock_out, ?) > ? ORDER BY s.id`, z, now, a)
	if err != nil {
		return nil, err
	}
	by := map[int64]*tiphoursPerson{}
	var out []*tiphoursPerson
	for _, r := range rows {
		st := str(r["clock_in"])
		if st < a {
			st = a
		}
		en := str(r["clock_out"])
		if en == "" {
			en = now
		}
		if en > z {
			en = z
		}
		hrs := math.Max(0, (teamMs(en)-teamMs(st))/3600000-f64(r["break_minutes"])/60)
		uid := i64(r["user_id"])
		p := by[uid]
		if p == nil {
			p = &tiphoursPerson{userID: uid, name: r["name"], role: r["role"]}
			by[uid] = p
			out = append(out, p)
		}
		p.hours += hrs
	}
	return out, nil
}

// tiphoursTips: tips on paid orders between two UTC stamps, by who took the order (userID nil: nobody on the team).
func (c *C) tiphoursTips(a, z string) ([]*tiphoursPerson, error) {
	rows, err := c.All(`SELECT o.created_by u, u.name, u.role, SUM(o.tip_cents) c FROM orders o LEFT JOIN users u ON u.id = o.created_by WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND o.tip_cents > 0 GROUP BY o.created_by, u.name, u.role ORDER BY o.created_by`, a, z)
	if err != nil {
		return nil, err
	}
	var out []*tiphoursPerson
	var none *tiphoursPerson
	for _, r := range rows {
		if r["name"] == nil {
			if none == nil {
				none = &tiphoursPerson{}
				out = append(out, none)
			}
			none.cents += i64(r["c"])
			continue
		}
		out = append(out, &tiphoursPerson{userID: i64(r["u"]), name: r["name"], role: r["role"], cents: i64(r["c"])})
	}
	return out, nil
}

func (c *C) tiphoursReport(weeks int) (M, error) {
	s := c.S()
	pooled := s["tip_pool_enabled"] == "1"
	tz := c.teamTZ()
	to := c.teamToday()
	from := addDays(to, -(weeks*7 - 1))
	a, _ := teamDayBounds(from, tz)
	_, z := teamDayBounds(to, tz)
	people := []M{}
	var unlinked int64
	if pooled {
		pool, err := c.teamTipPool(from, to)
		if err != nil {
			return nil, err
		}
		for _, p := range pool["people"].([]M) {
			people = append(people, M{"userId": p["userId"], "name": p["name"], "role": p["role"], "hours": p["hours"], "tipsCents": p["cents"],
				"perHourCents": tiphoursPer(i64(p["cents"]), f64(p["hours"]))})
		}
	} else {
		hrs, err := c.tiphoursHours(a, z)
		if err != nil {
			return nil, err
		}
		tips, err := c.tiphoursTips(a, z)
		if err != nil {
			return nil, err
		}
		by := map[int64]*tiphoursPerson{}
		var order []*tiphoursPerson
		for _, p := range hrs {
			q := &tiphoursPerson{userID: p.userID, name: p.name, role: p.role, hours: teamR(p.hours, 100)}
			by[i64(p.userID)] = q
			order = append(order, q)
		}
		for _, t := range tips {
			if t.userID == nil {
				unlinked += t.cents
				continue
			}
			p := by[i64(t.userID)]
			if p == nil {
				p = &tiphoursPerson{userID: t.userID, name: t.name, role: t.role}
				by[i64(t.userID)] = p
				order = append(order, p)
			}
			p.cents += t.cents
		}
		for _, p := range order {
			if p.hours > 0.01 || p.cents > 0 {
				people = append(people, M{"userId": p.userID, "name": p.name, "role": p.role, "hours": p.hours, "tipsCents": p.cents, "perHourCents": tiphoursPer(p.cents, p.hours)})
			}
		}
	}
	key := func(m M) int64 {
		if m["perHourCents"] == nil {
			return -1
		}
		return i64(m["perHourCents"])
	}
	sort.SliceStable(people, func(i, j int) bool {
		if key(people[i]) != key(people[j]) {
			return key(people[i]) > key(people[j])
		}
		return str(people[i]["name"]) < str(people[j]["name"])
	})
	type wk struct {
		days, tips int64
		hours      float64
	}
	week := make([]wk, 7)
	for d := from; d <= to; d = addDays(d, 1) {
		t, _ := time.Parse("2006-01-02", d)
		w := &week[int(t.Weekday())]
		w.days++
		if pooled {
			p, err := c.teamTipPool(d, d)
			if err != nil {
				return nil, err
			}
			w.tips += i64(p["tipsCents"])
			for _, x := range p["people"].([]M) {
				w.hours += f64(x["hours"])
			}
		} else {
			da, dz := teamDayBounds(d, tz)
			hs, err := c.tiphoursHours(da, dz)
			if err != nil {
				return nil, err
			}
			for _, x := range hs {
				w.hours += x.hours
			}
			ts, err := c.tiphoursTips(da, dz)
			if err != nil {
				return nil, err
			}
			for _, x := range ts {
				if x.userID != nil {
					w.tips += x.cents
				}
			}
		}
	}
	weekdays := []M{}
	for _, i := range []int{1, 2, 3, 4, 5, 6, 0} {
		w := week[i]
		h := teamR(w.hours, 100)
		weekdays = append(weekdays, M{"weekday": tiphoursDays[i], "days": w.days, "hours": h, "tipsCents": w.tips, "perHourCents": tiphoursPer(w.tips, h)})
	}
	hours := 0.0
	var tipsCents int64
	for _, p := range people {
		hours += f64(p["hours"])
		tipsCents += i64(p["tipsCents"])
	}
	hours = teamR(hours, 100)
	return M{"weeks": weeks, "from": from, "to": to, "pooled": pooled, "includeManagers": s["tip_pool_managers"] == "1", "people": people,
		"totals": M{"hours": hours, "tipsCents": tipsCents, "perHourCents": tiphoursPer(tipsCents, hours)}, "unlinkedCents": unlinked, "weekdays": weekdays}, nil
}

func (a *App) registerTipHours(rt *router) {
	rt.staff("GET /tips/per-hour", "manager", func(c *C) error {
		weeks := 4
		if raw := c.Q("weeks"); raw != "" {
			f, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
			if err != nil || f != math.Trunc(f) || f < 1 || f > 12 {
				return bad("Pick between 1 and 12 weeks")
			}
			weeks = int(f)
		}
		r, err := c.tiphoursReport(weeks)
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
}
