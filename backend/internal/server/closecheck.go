package server

// Port of closecheck.js (round 63): what is still open in a month before it is closed.
//   - GET /books/close-check?month=YYYY-MM (managers; accountants read it; no month = last month):
//     {month, label, over, closed, items: [{kind, id, text, link, blocking}], blocking, count, text}.
//     Blocking kinds: open-order, clocked-in, cash-out (driver or server, once the business uses that check-out).
//     Info kinds: supplier-bill, recurring-bill, no-deposit, invoice, not-reconciled. Details in closecheck.js.
//   - POST /books/close (monthclose.go) answers 409 "<Month> has N things still open. Close it anyway with force."
//     while there are blocking items, unless the body has force: true.

import (
	"fmt"
)

func init() { modules = append(modules, (*App).registerCloseCheck) }

var closecheckSrcLabel = map[string]string{"cash": "Cash", "card": "Card", "app": "Payment app"}

func (c *C) closecheckItems(month string) ([]M, error) {
	from, to := month+"-01", depmonthEnd(month)
	tz := c.deskTZ()
	start, _ := deskDayBounds(from, tz)
	_, end := deskDayBounds(to, tz)
	items := []M{}
	add := func(kind string, id any, text, link string, blocking bool) {
		items = append(items, M{"kind": kind, "id": id, "text": text, "link": link, "blocking": blocking})
	}

	orders, err := c.All(`SELECT id, number, customer_name, localdate(created_at) d FROM orders WHERE status IN ('open','sent','ready') AND created_at >= ? AND created_at < ? ORDER BY created_at, id`, start, end)
	if err != nil {
		return nil, err
	}
	for _, o := range orders {
		who := ""
		if n := str(o["customer_name"]); n != "" {
			who = " (" + n + ")"
		}
		add("open-order", o["id"], fmt.Sprintf("Order #%d%s from %s is still open", i64(o["number"]), who, depmonthShortDay(str(o["d"]))), "/orders", true)
	}
	shifts, err := c.All(`SELECT s.id, u.name, localdate(s.clock_in) d FROM shifts s LEFT JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL AND s.clock_in >= ? AND s.clock_in < ? ORDER BY s.clock_in, s.id`, start, end)
	if err != nil {
		return nil, err
	}
	for _, s := range shifts {
		name := str(s["name"])
		if name == "" {
			name = "Someone"
		}
		add("clocked-in", s["id"], name+" is still clocked in since "+depmonthShortDay(str(s["d"])), "/shifts", true)
	}
	settledSet := func(table string) (map[string]bool, error) {
		rows, err := c.All(`SELECT day, user_id FROM `+table+` WHERE day >= ? AND day <= ?`, from, to)
		if err != nil {
			return nil, err
		}
		out := map[string]bool{}
		for _, x := range rows {
			out[fmt.Sprintf("%s:%d", str(x["day"]), i64(x["user_id"]))] = true
		}
		return out, nil
	}
	if r, err := c.One(`SELECT 1 x FROM driver_settles WHERE day <= ? LIMIT 1`, to); err != nil {
		return nil, err
	} else if r != nil {
		settled, err := settledSet("driver_settles")
		if err != nil {
			return nil, err
		}
		rows, err := c.All(`SELECT localdate(o.delivered_at) d, o.driver_id uid, u.name FROM orders o JOIN users u ON u.id = o.driver_id
      WHERE o.fulfillment = 'delivery' AND o.payment_method = 'cash' AND o.status <> 'void' AND o.delivered_at >= ? AND o.delivered_at < ?
      GROUP BY localdate(o.delivered_at), o.driver_id, u.name ORDER BY localdate(o.delivered_at), u.name, o.driver_id`, start, end)
		if err != nil {
			return nil, err
		}
		for _, x := range rows {
			d, uid := str(x["d"]), i64(x["uid"])
			if !settled[fmt.Sprintf("%s:%d", d, uid)] {
				add("cash-out", fmt.Sprintf("driver-%d-%s", uid, d), fmt.Sprintf("%s's driver cash for %s is not checked out", str(x["name"]), depmonthShortDay(d)), "/driver-cash", true)
			}
		}
	}
	if r, err := c.One(`SELECT 1 x FROM server_settles WHERE day <= ? LIMIT 1`, to); err != nil {
		return nil, err
	} else if r != nil {
		settled, err := settledSet("server_settles")
		if err != nil {
			return nil, err
		}
		rows, err := c.All(`SELECT localdate(o.paid_at) d, o.created_by uid, u.name FROM orders o JOIN users u ON u.id = o.created_by
      WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND o.driver_id IS NULL
      GROUP BY localdate(o.paid_at), o.created_by, u.name ORDER BY localdate(o.paid_at), u.name, o.created_by`, start, end)
		if err != nil {
			return nil, err
		}
		for _, x := range rows {
			d, uid := str(x["d"]), i64(x["uid"])
			if !settled[fmt.Sprintf("%s:%d", d, uid)] {
				add("cash-out", fmt.Sprintf("server-%d-%s", uid, d), fmt.Sprintf("%s's cash-out for %s is not done", str(x["name"]), depmonthShortDay(d)), "/server-cashout", true)
			}
		}
	}
	bills, err := c.All(`SELECT b.id, b.number, b.bill_date, b.amount_cents - COALESCE((SELECT SUM(p.amount_cents) FROM bill_payments p WHERE p.bill_id = b.id), 0) owed, s.name supplier
      FROM supplier_bills b LEFT JOIN suppliers s ON s.id = b.supplier_id WHERE b.status = 'open' AND b.bill_date >= ? AND b.bill_date <= ? ORDER BY b.bill_date, b.id`, from, to)
	if err != nil {
		return nil, err
	}
	for _, b := range bills {
		sup := str(b["supplier"])
		if sup == "" {
			sup = "Supplier"
		}
		num := ""
		if n := str(b["number"]); n != "" {
			num = " " + n
		}
		owed := i64(b["owed"])
		if owed < 0 {
			owed = 0
		}
		add("supplier-bill", b["id"], fmt.Sprintf("%s bill%s from %s is not paid (%s owed)", sup, num, depmonthShortDay(str(b["bill_date"])), deskFmt(owed)), "/supplier-bills", false)
	}
	rec, err := c.All(`SELECT id, name, amount_cents, next_due FROM recurring_bills WHERE active = 1 AND autopay = 0 AND next_due <= ? ORDER BY next_due, name, id`, to)
	if err != nil {
		return nil, err
	}
	for _, b := range rec {
		add("recurring-bill", b["id"], fmt.Sprintf("%s (%s) due %s is not marked paid", str(b["name"]), deskFmt(i64(b["amount_cents"])), depmonthShortDay(str(b["next_due"]))), "/recurring-bills", false)
	}
	inUse, err := c.depmonthInUse()
	if err != nil {
		return nil, err
	}
	if inUse {
		today := opsToday(c)
		last := to
		if to >= today {
			last = addDays(today, -1)
		}
		unc, err := c.depmonthUncovered(from, last, depmonthSources)
		if err != nil {
			return nil, err
		}
		for _, s := range depmonthSources {
			n := 0
			var cents int64
			for _, u := range unc {
				if u["source"] == s {
					n++
					cents += i64(u["cents"])
				}
			}
			if n == 0 {
				continue
			}
			add("no-deposit", s, fmt.Sprintf("%s sales on %s have no bank deposit (%s)", closecheckSrcLabel[s], depmonthPlural(n, "day", "days"), deskFmt(cents)), "/deposits?month="+month, false)
		}
	}
	invs, err := c.All(`SELECT id, title, customer_name FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND sent_at >= ? AND sent_at < ? ORDER BY sent_at, id`, start, end)
	if err != nil {
		return nil, err
	}
	for _, i := range invs {
		add("invoice", i["id"], fmt.Sprintf("Invoice \"%s\" for %s is not paid in full", str(i["title"]), str(i["customer_name"])), "/catering", false)
	}
	if inUse {
		r, err := c.One(`SELECT month FROM deposit_reconciles WHERE month = ?`, month)
		if err != nil {
			return nil, err
		}
		if r == nil {
			add("not-reconciled", month, "Bank deposits for "+monthLabel(month)+" are not reconciled", "/deposits?month="+month, false)
		}
	}
	return items, nil
}

// closecheckBlocking is G.closeCheckBlocking: how many blocking items the month has.
func (c *C) closecheckBlocking(month string) (int, error) {
	items, err := c.closecheckItems(month)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, x := range items {
		if x["blocking"] == true {
			n++
		}
	}
	return n, nil
}

func (a *App) registerCloseCheck(rt *router) {
	rt.staff("GET /books/close-check", "manager", func(c *C) error {
		m := c.Q("month")
		if m == "" {
			m = depmonthLast(c)
		} else if !monthcloseRx.MatchString(m) {
			return bad("Pick a month")
		} else if m > opsToday(c)[:7] {
			return bad("That month has not started yet.")
		}
		items, err := c.closecheckItems(m)
		if err != nil {
			return err
		}
		blocking := 0
		for _, x := range items {
			if x["blocking"] == true {
				blocking++
			}
		}
		label := monthLabel(m)
		text := "Nothing is still open in " + label + "."
		if blocking > 0 {
			text = label + " has " + depmonthPlural(blocking, "thing", "things") + " still open to finish before you close it."
		} else if len(items) > 0 {
			text = "Nothing stops you closing " + label + ". " + depmonthPlural(len(items), "thing", "things") + " to look at."
		}
		closed, err := c.monthcloseIsClosed(m)
		if err != nil {
			return err
		}
		return c.JSON(M{"month": m, "label": label, "over": m < opsToday(c)[:7], "closed": closed, "items": items, "blocking": blocking, "count": len(items), "text": text})
	})
}
