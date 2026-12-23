package server

import "fmt"

// Port of GET /watch-reports/staff/:id/trend in watchreports.js: one person month by month (calendar months in the
// owner's local time, the current month so far): their sales and, for each kind, how many, how much and the share of
// their sales, next to the team's share that month, and whether they stood out that month (the same rule as the staff
// report, worked out on that month alone). A month with no sales has no share (null), not a share of zero.

func init() { modules = append(modules, (*App).registerWatchTrend) }

func (a *App) registerWatchTrend(rt *router) {
	rt.staff("GET /watch-reports/staff/{id}/trend", "manager", func(c *C) error {
		uid, err := c.ID()
		if err != nil {
			return err
		}
		months := watchQInt(c, "months", 12, 1, 24)
		tv, err := c.Val(`SELECT localtoday() d`)
		if err != nil {
			return err
		}
		t := str(tv)
		var y0, m0 int
		fmt.Sscanf(t[:4], "%d", &y0)
		fmt.Sscanf(t[5:7], "%d", &m0)
		u, err := c.One(`SELECT id, name, role FROM users WHERE id = ?`, uid)
		if err != nil {
			return err
		}
		// private notes per month (none when someone looks at their own months)
		noteCount, err := c.watchNoteCounts(uid)
		if err != nil {
			return err
		}
		list := []M{}
		flagged := 0
		for i := months - 1; i >= 0; i-- {
			idx := y0*12 + (m0 - 1) - i
			month := fmt.Sprintf("%d-%02d", idx/12, idx%12+1)
			from := month + "-01"
			nidx := idx + 1
			last := addDays(fmt.Sprintf("%d-%02d-01", nidx/12, nidx%12+1), -1)
			to := t
			if last < t {
				to = last
			}
			team, people, err := c.watchStaff(from, to)
			if err != nil {
				return err
			}
			var p M
			for _, x := range people {
				if i64(x["userId"]) == uid {
					p = x
				}
			}
			var sales, checks int64
			flags := 0
			if p != nil {
				sales, checks, flags = i64(p["salesCents"]), i64(p["checks"]), p["flags"].(int)
			}
			row := M{"month": month, "from": from, "to": to, "partial": last > t, "salesCents": sales, "checks": checks, "hasSales": sales > 0,
				"teamSalesCents": team["salesCents"], "flags": flags, "flagged": flags > 0, "notes": noteCount[month]}
			for _, k := range watchMetrics {
				tk := team[k].(M)
				if p != nil {
					pk := p[k].(M)
					row[k] = M{"count": pk["count"], "cents": pk["cents"], "pct": pk["pct"], "teamPct": tk["pct"], "flag": pk["flag"]}
				} else {
					row[k] = M{"count": 0, "cents": 0, "pct": nil, "teamPct": tk["pct"], "flag": false}
				}
			}
			if flags > 0 {
				flagged++
			}
			list = append(list, row)
		}
		name := "Unknown"
		var role any
		if u != nil {
			name, role = str(u["name"]), u["role"]
		}
		return c.JSON(M{"userId": uid, "name": name, "role": role, "months": months, "from": list[0]["from"], "to": t, "minEvents": watchMinEvents,
			"flaggedMonths": flagged, "trend": list})
	})
}
