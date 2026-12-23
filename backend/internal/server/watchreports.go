package server

import (
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of watchreports.js: staff and guest watch (read-only reports, no tables of its own).
//   - Discounts, comps, voids and refunds by employee, each as a share of the sales they rang, with flags for anyone
//     well above the team.
//   - Guest return rate: guests grouped by the month of their first visit, and how many came back within 30/60/90 days.
//
// Where the numbers come from (the most reliable record for each):
//   - Sales: orders.subtotal_cents (before discounts) of orders that are not void, credited to orders.created_by
//     (the person who rang the order), by the local day the order was made.
//   - Comps: void_log rows with kind 'comp' (written by POST /orders/:id/comp with who did it and the amount),
//     credited to void_log.user_id. Comps are also added into orders.discount_cents, so they are taken back out below.
//   - Discounts: orders.discount_cents on orders that are not void, minus the comps logged on that order, credited to
//     the person who rang the order (discounts at order entry, promo codes, member and employee discounts, the cash
//     discount, punch cards and make-goods all land in discount_cents).
//   - Voids: void_log rows with kind 'void' (whole orders voided, with the amount and who voided it). The app voids
//     whole orders only; there is no separate record of single items taken off, so voids are counted per order.
//   - Refunds: the refunds table (amount and who refunded it), credited to refunds.user_id.

func init() { modules = append(modules, (*App).registerWatchReports) }

var (
	watchMetrics       = []string{"discount", "comp", "void", "refund"}
	watchReturnWindows = []int{30, 60, 90}
)

const watchMinEvents = 3

// watchQInt is the Node qInt: missing, not a number or 0 gives the default; otherwise floored and clamped.
func watchQInt(c *C, name string, def, lo, hi int) int {
	n := safetyQNum(c, name)
	if math.IsNaN(n) || math.IsInf(n, 0) || n == 0 {
		return def
	}
	return int(math.Min(float64(hi), math.Max(float64(lo), math.Floor(n))))
}

// watchPct is Math.round(part * 1000 / whole) / 10, or null when there is nothing to divide by.
func watchPct(part, whole int64) any {
	if whole <= 0 {
		return nil
	}
	return math.Floor(float64(part*1000)/float64(whole)+0.5) / 10
}

type watchTally struct{ cents, count int64 }

type watchPerson struct {
	uid, sales, checks int64
	m                  map[string]*watchTally
}

// watchStaff is staffWatch(from, to): discounts, comps, voids and refunds per person between two local days (inclusive),
// with the team totals.
func (c *C) watchStaff(from, to string) (M, []M, error) {
	people := map[int64]*watchPerson{}
	order := []*watchPerson{}
	person := func(uid int64) *watchPerson {
		p := people[uid]
		if p == nil {
			p = &watchPerson{uid: uid, m: map[string]*watchTally{}}
			for _, k := range watchMetrics {
				p.m[k] = &watchTally{}
			}
			people[uid] = p
			order = append(order, p)
		}
		return p
	}
	rows, err := c.All(`SELECT created_by uid, COUNT(*)::bigint checks, COALESCE(SUM(subtotal_cents),0)::bigint sales FROM orders WHERE status <> 'void' AND created_by IS NOT NULL
		AND localdate(created_at) BETWEEN ? AND ? GROUP BY created_by`, from, to)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		p := person(i64(r["uid"]))
		p.sales, p.checks = i64(r["sales"]), i64(r["checks"])
	}
	rows, err = c.All(`SELECT o.created_by uid, o.discount_cents d, (SELECT COALESCE(SUM(v.amount_cents),0)::bigint FROM void_log v WHERE v.order_id = o.id AND v.kind = 'comp') c
		FROM orders o WHERE o.status <> 'void' AND o.created_by IS NOT NULL AND o.discount_cents > 0 AND localdate(o.created_at) BETWEEN ? AND ?`, from, to)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		d := i64(r["d"]) - i64(r["c"])
		if d <= 0 {
			continue
		}
		t := person(i64(r["uid"])).m["discount"]
		t.cents += d
		t.count++
	}
	rows, err = c.All(`SELECT user_id uid, kind, COUNT(*)::bigint n, COALESCE(SUM(amount_cents),0)::bigint cents FROM void_log WHERE user_id IS NOT NULL AND kind IN ('void','comp')
		AND localdate(at) BETWEEN ? AND ? GROUP BY user_id, kind`, from, to)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		t := person(i64(r["uid"])).m[str(r["kind"])]
		t.cents += i64(r["cents"])
		t.count += i64(r["n"])
	}
	rows, err = c.All(`SELECT user_id uid, COUNT(*)::bigint n, COALESCE(SUM(amount_cents),0)::bigint cents FROM refunds WHERE user_id IS NOT NULL AND localdate(at) BETWEEN ? AND ? GROUP BY user_id`, from, to)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		t := person(i64(r["uid"])).m["refund"]
		t.cents += i64(r["cents"])
		t.count += i64(r["n"])
	}
	var teamSales, teamChecks int64
	for _, p := range order {
		teamSales += p.sales
		teamChecks += p.checks
	}
	team := M{"salesCents": teamSales, "checks": teamChecks}
	teamCents := map[string]int64{}
	for _, k := range watchMetrics {
		var cents, count int64
		for _, p := range order {
			cents += p.m[k].cents
			count += p.m[k].count
		}
		teamCents[k] = cents
		team[k] = M{"cents": cents, "count": count, "pct": watchPct(cents, teamSales)}
	}
	names := map[int64]store.Row{}
	if len(order) > 0 {
		args := []any{}
		for _, p := range order {
			args = append(args, p.uid)
		}
		us, err := c.All(fmt.Sprintf(`SELECT id, name, role FROM users WHERE id IN (%s)`, strings.TrimSuffix(strings.Repeat("?,", len(args)), ",")), args...)
		if err != nil {
			return nil, nil, err
		}
		for _, u := range us {
			names[i64(u["id"])] = u
		}
	}
	type row struct {
		m     M
		name  string
		uid   int64
		sales int64
		flags int
	}
	list := []row{}
	for _, p := range order {
		name := "Unknown"
		var role any
		if u := names[p.uid]; u != nil {
			name, role = str(u["name"]), u["role"]
		}
		out := M{"userId": p.uid, "name": name, "role": role, "salesCents": p.sales, "checks": p.checks}
		flags := 0
		for _, k := range watchMetrics {
			t := p.m[k]
			// At least twice the team's share of sales, and enough times that it is not a one-off.
			flag := t.count >= watchMinEvents && p.sales > 0 && teamSales > 0 && teamCents[k] > 0 &&
				float64(t.cents)/float64(p.sales) >= 2*(float64(teamCents[k])/float64(teamSales))
			out[k] = M{"cents": t.cents, "count": t.count, "pct": watchPct(t.cents, p.sales), "flag": flag}
			if flag {
				flags++
			}
		}
		out["flags"] = flags
		list = append(list, row{m: out, name: name, uid: p.uid, sales: p.sales, flags: flags})
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.flags != b.flags {
			return a.flags > b.flags
		}
		if a.sales != b.sales {
			return a.sales > b.sales
		}
		if a.name != b.name {
			return a.name < b.name
		}
		return a.uid < b.uid
	})
	ps := []M{}
	for _, r := range list {
		ps = append(ps, r.m)
	}
	return team, ps, nil
}

func (a *App) registerWatchReports(rt *router) {
	today := func(c *C) (string, error) {
		v, err := c.Val(`SELECT localtoday() d`)
		return str(v), err
	}

	rt.staff("GET /watch-reports/staff", "manager", func(c *C) error {
		days := watchQInt(c, "days", 30, 7, 90)
		to, err := today(c)
		if err != nil {
			return err
		}
		from := addDays(to, -(days - 1))
		team, ps, err := c.watchStaff(from, to)
		if err != nil {
			return err
		}
		return c.JSON(M{"days": days, "from": from, "to": to, "minEvents": watchMinEvents, "team": team, "people": ps})
	})

	// One person's discounts, comps, voids and refunds in the period, one line each, read from exactly the same records
	// (and with the same rules) as the totals above, so the lines add up to that person's totals.
	rt.staff("GET /watch-reports/staff/{id}", "manager", func(c *C) error {
		uid, err := c.ID()
		if err != nil {
			return err
		}
		days := watchQInt(c, "days", 30, 7, 90)
		to, err := today(c)
		if err != nil {
			return err
		}
		from := addDays(to, -(days - 1))
		u, err := c.One(`SELECT id, name, role FROM users WHERE id = ?`, uid)
		if err != nil {
			return err
		}
		type event struct {
			kind, at, reason, note string
			rid, orderID           int64
			orderNumber            any
			amount                 int64
			approvedBy             any
		}
		events := []event{}
		rows, err := c.All(`SELECT o.id oid, o.number, o.created_at at, o.discount_cents d, o.promo_code, (SELECT COALESCE(SUM(v.amount_cents),0)::bigint FROM void_log v WHERE v.order_id = o.id AND v.kind = 'comp') c
			FROM orders o WHERE o.status <> 'void' AND o.created_by = ? AND o.discount_cents > 0 AND localdate(o.created_at) BETWEEN ? AND ?`, uid, from, to)
		if err != nil {
			return err
		}
		for _, r := range rows {
			d := i64(r["d"]) - i64(r["c"])
			if d <= 0 {
				continue
			}
			note := ""
			if p := str(r["promo_code"]); p != "" {
				note = "Promo code " + p
			}
			events = append(events, event{kind: "discount", rid: i64(r["oid"]), at: str(r["at"]), orderID: i64(r["oid"]), orderNumber: r["number"], amount: d, note: note})
		}
		rows, err = c.All(`SELECT v.id, v.kind, v.order_id, o.number, v.amount_cents, v.reason, v.note, v.approved_by, v.at FROM void_log v LEFT JOIN orders o ON o.id = v.order_id
			WHERE v.user_id = ? AND v.kind IN ('void','comp') AND localdate(v.at) BETWEEN ? AND ?`, uid, from, to)
		if err != nil {
			return err
		}
		for _, r := range rows {
			events = append(events, event{kind: str(r["kind"]), rid: i64(r["id"]), at: str(r["at"]), orderID: i64(r["order_id"]), orderNumber: r["number"], amount: i64(r["amount_cents"]),
				reason: str(r["reason"]), note: str(r["note"]), approvedBy: r["approved_by"]})
		}
		rows, err = c.All(`SELECT f.id, f.order_id, o.number, f.amount_cents, f.reason, f.method, f.approved_by, f.at FROM refunds f LEFT JOIN orders o ON o.id = f.order_id
			WHERE f.user_id = ? AND localdate(f.at) BETWEEN ? AND ?`, uid, from, to)
		if err != nil {
			return err
		}
		for _, r := range rows {
			note := ""
			if m := str(r["method"]); m != "" {
				note = "Refunded by " + m
			}
			events = append(events, event{kind: "refund", rid: i64(r["id"]), at: str(r["at"]), orderID: i64(r["order_id"]), orderNumber: r["number"], amount: i64(r["amount_cents"]),
				reason: str(r["reason"]), note: note, approvedBy: r["approved_by"]})
		}
		sort.SliceStable(events, func(i, j int) bool {
			a, b := events[i], events[j]
			if a.at != b.at {
				return a.at > b.at
			}
			if a.kind != b.kind {
				return a.kind < b.kind
			}
			return a.rid > b.rid
		})
		totals := M{}
		tally := map[string]*watchTally{}
		for _, k := range watchMetrics {
			tally[k] = &watchTally{}
		}
		list := []M{}
		for _, e := range events {
			if t := tally[e.kind]; t != nil {
				t.cents += e.amount
				t.count++
			}
			its, err := c.All(`SELECT name, qty FROM order_items WHERE order_id = ? ORDER BY id`, e.orderID)
			if err != nil {
				return err
			}
			items := []M{}
			for _, it := range its {
				items = append(items, M{"name": it["name"], "qty": i64(it["qty"])})
			}
			var approved any
			if truthy(e.approvedBy) {
				n, err := c.crewpathName(e.approvedBy)
				if err != nil {
					return err
				}
				if n == nil {
					n = "Unknown"
				}
				approved = n
			}
			list = append(list, M{"kind": e.kind, "at": e.at, "orderId": e.orderID, "orderNumber": e.orderNumber, "amountCents": e.amount, "reason": e.reason, "note": e.note,
				"approvedBy": approved, "items": items})
		}
		for _, k := range watchMetrics {
			totals[k] = M{"cents": tally[k].cents, "count": tally[k].count}
		}
		name, role := any("Unknown"), any(nil)
		if u != nil {
			name, role = u["name"], u["role"]
		}
		return c.JSON(M{"userId": uid, "name": name, "role": role, "days": days, "from": from, "to": to, "totals": totals, "events": list})
	})

	rt.staff("GET /watch-reports/returns", "manager", func(c *C) error {
		months := watchQInt(c, "months", 6, 3, 12)
		t, err := today(c)
		if err != nil {
			return err
		}
		var y0, m0 int
		fmt.Sscanf(t, "%d-%d", &y0, &m0)
		type cohort struct {
			month, first, last string
			newGuests          int64
			back               []int64
		}
		rows := []*cohort{}
		for i := months - 1; i >= 0; i-- {
			idx := y0*12 + (m0 - 1) - i
			first := fmt.Sprintf("%d-%02d-01", idx/12, idx%12+1)
			nidx := idx + 1
			next := fmt.Sprintf("%d-%02d-01", nidx/12, nidx%12+1)
			rows = append(rows, &cohort{month: first[:7], first: first, last: addDays(next, -1), back: make([]int64, len(watchReturnWindows))})
		}
		// A visit is an order (not void) linked to the customer, or a booking they showed up for.
		visits, err := c.All(`SELECT customer_id cid, localdate(created_at) d FROM orders WHERE customer_id IS NOT NULL AND status <> 'void'
			UNION SELECT customer_id cid, substr(start_local, 1, 10) d FROM bookings WHERE customer_id IS NOT NULL AND status IN ('done','checked_in')`)
		if err != nil {
			return err
		}
		byCustomer := map[int64][]string{}
		for _, v := range visits {
			d := str(v["d"])
			if d == "" || d > t {
				continue
			}
			cid := i64(v["cid"])
			byCustomer[cid] = append(byCustomer[cid], d)
		}
		for _, ds := range byCustomer {
			first := ds[0]
			for _, d := range ds {
				if d < first {
					first = d
				}
			}
			var row *cohort
			for _, r := range rows {
				if first >= r.first && first <= r.last {
					row = r
					break
				}
			}
			if row == nil {
				continue
			}
			row.newGuests++
			for i, n := range watchReturnWindows {
				until := addDays(first, n)
				for _, d := range ds {
					if d > first && d <= until {
						row.back[i]++
						break
					}
				}
			}
		}
		out := []M{}
		for _, r := range rows {
			o := M{"month": r.month, "newGuests": r.newGuests}
			for i, n := range watchReturnWindows {
				// The window has fully passed only when the last guest of the month has had all n days (before today).
				if addDays(r.last, n) < t {
					o[fmt.Sprintf("back%d", n)] = r.back[i]
					o[fmt.Sprintf("pct%d", n)] = watchPct(r.back[i], r.newGuests)
				} else {
					o[fmt.Sprintf("back%d", n)] = nil
					o[fmt.Sprintf("pct%d", n)] = nil
				}
			}
			out = append(out, o)
		}
		var total int64
		for _, r := range rows {
			total += r.newGuests
		}
		overall := M{"newGuests": total}
		for i, n := range watchReturnWindows {
			var base, back int64
			done := 0
			for _, r := range rows {
				if addDays(r.last, n) < t {
					done++
					base += r.newGuests
					back += r.back[i]
				}
			}
			overall[fmt.Sprintf("base%d", n)] = base
			if done > 0 {
				overall[fmt.Sprintf("back%d", n)] = back
				overall[fmt.Sprintf("pct%d", n)] = watchPct(back, base)
			} else {
				overall[fmt.Sprintf("back%d", n)] = nil
				overall[fmt.Sprintf("pct%d", n)] = nil
			}
		}
		return c.JSON(M{"months": months, "today": t, "windows": watchReturnWindows, "cohorts": out, "overall": overall})
	})
}
