package server

import "sort"

// Port of staffWeeks in watchreports.js: voids, refunds and comps by person, week by week. The same records and the
// same "stood out" rule as watchStaff (at least twice the team's share of sales and at least watchMinEvents times),
// for voids, refunds and comps only, worked out for each week on its own (weeks start on payroll_week_start, the
// current week so far) and for the whole period, with each person's top reasons.

func init() { modules = append(modules, (*App).registerWatchWeeks) }

var watchWeekMetrics = []string{"void", "refund", "comp"}

type watchWeekReason struct {
	kind, reason string
	count, cents int64
}

func watchWeekReasonM(r watchWeekReason) M {
	return M{"kind": r.kind, "reason": r.reason, "count": r.count, "cents": r.cents}
}

func watchWeekSort(list []watchWeekReason) {
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.count != b.count {
			return a.count > b.count
		}
		if a.cents != b.cents {
			return a.cents > b.cents
		}
		if a.kind != b.kind {
			return a.kind < b.kind
		}
		return a.reason < b.reason
	})
}

func watchWeekTotal(p M) int64 {
	var t int64
	for _, k := range watchWeekMetrics {
		t += i64(p[k].(M)["cents"])
	}
	return t
}

func (c *C) watchWeekBlock(from, to string) (M, []M, error) {
	team, people, err := c.watchStaff(from, to)
	if err != nil {
		return nil, nil, err
	}
	reasons := map[int64][]watchWeekReason{}
	uids := []int64{}
	put := func(uid int64, r watchWeekReason) {
		if _, ok := reasons[uid]; !ok {
			uids = append(uids, uid)
		}
		reasons[uid] = append(reasons[uid], r)
	}
	rows, err := c.All(`SELECT user_id uid, kind, COALESCE(NULLIF(reason,''),'none') reason, COUNT(*)::bigint n, COALESCE(SUM(amount_cents),0)::bigint cents FROM void_log
		WHERE user_id IS NOT NULL AND kind IN ('void','comp') AND localdate(at) BETWEEN ? AND ? GROUP BY user_id, kind, COALESCE(NULLIF(reason,''),'none')`, from, to)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		put(i64(r["uid"]), watchWeekReason{str(r["kind"]), str(r["reason"]), i64(r["n"]), i64(r["cents"])})
	}
	rows, err = c.All(`SELECT user_id uid, TRIM(COALESCE(reason,'')) reason, COUNT(*)::bigint n, COALESCE(SUM(amount_cents),0)::bigint cents FROM refunds
		WHERE user_id IS NOT NULL AND localdate(at) BETWEEN ? AND ? GROUP BY user_id, TRIM(COALESCE(reason,''))`, from, to)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		put(i64(r["uid"]), watchWeekReason{"refund", str(r["reason"]), i64(r["n"]), i64(r["cents"])})
	}
	teamR := map[string]*watchWeekReason{}
	teamOrder := []string{}
	for _, uid := range uids {
		for _, r := range reasons[uid] {
			k := r.kind + "|" + r.reason
			x := teamR[k]
			if x == nil {
				x = &watchWeekReason{kind: r.kind, reason: r.reason}
				teamR[k] = x
				teamOrder = append(teamOrder, k)
			}
			x.count += r.count
			x.cents += r.cents
		}
	}
	tl := []watchWeekReason{}
	for _, k := range teamOrder {
		tl = append(tl, *teamR[k])
	}
	watchWeekSort(tl)
	tReasons := []M{}
	for i, r := range tl {
		if i >= 5 {
			break
		}
		tReasons = append(tReasons, watchWeekReasonM(r))
	}
	tm := M{"salesCents": team["salesCents"], "checks": team["checks"], "reasons": tReasons}
	for _, k := range watchWeekMetrics {
		tm[k] = team[k]
	}
	list := []M{}
	for _, p := range people {
		any0 := false
		for _, k := range watchWeekMetrics {
			if i64(p[k].(M)["count"]) > 0 {
				any0 = true
			}
		}
		if !any0 {
			continue
		}
		uid := i64(p["userId"])
		o := M{"userId": uid, "name": p["name"], "role": p["role"], "salesCents": p["salesCents"]}
		flags := 0
		for _, k := range watchWeekMetrics {
			o[k] = p[k]
			if p[k].(M)["flag"].(bool) {
				flags++
			}
		}
		o["flags"] = flags
		rs := append([]watchWeekReason{}, reasons[uid]...)
		watchWeekSort(rs)
		top := []M{}
		for i, r := range rs {
			if i >= 3 {
				break
			}
			top = append(top, watchWeekReasonM(r))
		}
		o["reasons"] = top
		list = append(list, o)
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a["flags"].(int) != b["flags"].(int) {
			return a["flags"].(int) > b["flags"].(int)
		}
		if ta, tb := watchWeekTotal(a), watchWeekTotal(b); ta != tb {
			return ta > tb
		}
		if na, nb := str(a["name"]), str(b["name"]); na != nb {
			return na < nb
		}
		return i64(a["userId"]) < i64(b["userId"])
	})
	return tm, list, nil
}

func (c *C) watchWeeks(n int) (M, error) {
	v, err := c.Val(`SELECT localtoday() d`)
	if err != nil {
		return nil, err
	}
	t := str(v)
	startDow := 1
	if s, ok := c.S()["payroll_week_start"]; ok {
		startDow = int(teamJSNumber(s))
	}
	cur := addDays(t, -(((dow(t)-startDow)%7 + 7) % 7))
	weeks := []M{}
	weekPeople := [][]M{}
	for i := n - 1; i >= 0; i-- {
		start := addDays(cur, -7*i)
		end := addDays(start, 6)
		to := end
		if end >= t {
			to = t
		}
		tm, ps, err := c.watchWeekBlock(start, to)
		if err != nil {
			return nil, err
		}
		weeks = append(weeks, M{"start": start, "end": end, "to": to, "partial": end > t, "team": tm, "people": ps})
		weekPeople = append(weekPeople, ps)
	}
	tm, ps, err := c.watchWeekBlock(str(weeks[0]["start"]), t)
	if err != nil {
		return nil, err
	}
	for _, p := range ps {
		uid := i64(p["userId"])
		by := []M{}
		flagged := 0
		for wi, w := range weeks {
			var x M
			for _, y := range weekPeople[wi] {
				if i64(y["userId"]) == uid {
					x = y
					break
				}
			}
			row := M{"start": w["start"], "void": int64(0), "refund": int64(0), "comp": int64(0), "cents": int64(0), "flags": 0}
			if x != nil {
				row["void"], row["refund"], row["comp"] = x["void"].(M)["count"], x["refund"].(M)["count"], x["comp"].(M)["count"]
				row["cents"], row["flags"] = watchWeekTotal(x), x["flags"]
				if x["flags"].(int) > 0 {
					flagged++
				}
			}
			by = append(by, row)
		}
		p["byWeek"] = by
		p["flaggedWeeks"] = flagged
	}
	rev := []M{}
	for i := len(weeks) - 1; i >= 0; i-- {
		rev = append(rev, weeks[i])
	}
	return M{"weeks": n, "weekStartsOn": startDow, "from": weeks[0]["start"], "to": t, "minEvents": watchMinEvents,
		"period": M{"team": tm, "people": ps}, "byWeek": rev}, nil
}

func (a *App) registerWatchWeeks(rt *router) {
	// Voids, refunds and comps by person, week by week (?weeks=1..12, default 4).
	rt.staff("GET /watch-reports/weeks", "manager", func(c *C) error {
		v, err := c.watchWeeks(watchQInt(c, "weeks", 4, 1, 12))
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
}
