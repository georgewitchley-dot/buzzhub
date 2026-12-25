package server

// Port of poexpect.js (round 60): expected delivery days on supplier orders (migrations/0079).
//   - purchase_orders.expected_on: POST /purchase-orders {expectedOn}, POST /purchase-orders/{id}/send {expectedOn}
//     (back.go), PUT /purchase-orders/{id}/expected {expectedOn | null} (managers, audited po.expected). Round 61
//     (supdelivery.go): made or sent without a date, an order gets the supplier's next delivery day, if it has any.
//   - Order answers add expectedOn and late (draft or sent, expected day before today).
//   - Late orders: Needs you (autopilot.go) and one phone alert per order to managers and owners (tag stock-late-<id>,
//     late_warned_at) from 8:00 in the "standing orders" job (backbar.go), or now with POST /purchase-orders/late-check.

import (
	"fmt"
	"regexp"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerPoExpect) }

var poexpectMon = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}
var poexpectDayRx = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func poexpectValidDay(d string) bool {
	if !poexpectDayRx.MatchString(d) {
		return false
	}
	t, err := time.Parse("2006-01-02", d)
	return err == nil && t.Format("2006-01-02") == d
}

// poexpectDay: "Jan 5".
func poexpectDay(d string) string {
	t, _ := time.Parse("2006-01-02", d)
	return fmt.Sprintf("%s %d", poexpectMon[t.Month()-1], t.Day())
}

// poexpectDeliverBy: "Tuesday, Jan 5" (the supplier email).
func poexpectDeliverBy(d string) string {
	t, _ := time.Parse("2006-01-02", d)
	return t.Weekday().String() + ", " + poexpectDay(d)
}

// poexpectOf is expectedOnOf(): nil for nil, "" or missing; a 400 for anything that is not a real day.
func poexpectOf(v any) (any, error) {
	if v == nil {
		return nil, nil
	}
	s, ok := v.(string)
	if ok && s == "" {
		return nil, nil
	}
	if !ok || !poexpectValidDay(s) {
		return nil, bad("Pick a real delivery date")
	}
	return s, nil
}

func poexpectIsLate(po map[string]any, today string) bool {
	st := str(po["status"])
	exp := str(po["expected_on"])
	return (st == "draft" || st == "sent") && exp != "" && exp < today
}

// poexpectFields is poExpectFields(): what every order answer adds.
func poexpectFields(po map[string]any, today string) M {
	return M{"expectedOn": orNil(po["expected_on"]), "late": poexpectIsLate(po, today)}
}

// poexpectLateList is poLateList(): late open orders, oldest due first.
func (c *C) poexpectLateList() ([]M, error) {
	today := c.ownerToday()
	rows, err := c.All(`SELECT p.id, p.status, p.expected_on, p.late_warned_at, s.name FROM purchase_orders p LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status IN ('draft','sent') AND p.expected_on IS NOT NULL AND p.expected_on <> '' AND p.expected_on < ? ORDER BY p.expected_on, p.id`, today)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, p := range rows {
		exp := str(p["expected_on"])
		n := ownerDaysBetween(exp, today)
		name := str(p["name"])
		sup := name
		if sup == "" {
			sup = "a supplier"
		}
		when := fmt.Sprintf("%d days ago", n)
		if n == 1 {
			when = "yesterday"
		}
		title := fmt.Sprintf("Order #%d from %s was due %s", i64(p["id"]), sup, when)
		detail := "Expected " + poexpectDay(exp) + ". "
		if str(p["status"]) == "draft" {
			detail += "It was never sent. Send it, or change the expected date in Purchasing."
		} else {
			detail += "It is not marked received yet. Call the supplier, then mark it received or change the expected date in Purchasing."
		}
		out = append(out, M{"poId": p["id"], "supplier": orNil(name), "status": p["status"], "expectedOn": exp, "daysLate": n, "warned": truthy(p["late_warned_at"]),
			"title": title, "detail": detail})
	}
	return out, nil
}

// poexpectLateSweep is poLateSweep(): one phone alert to managers and owners per late order.
func (c *C) poexpectLateSweep() ([]M, error) {
	list, err := c.poexpectLateList()
	if err != nil {
		return nil, err
	}
	biz := c.S()["business_name"]
	out := []M{}
	for _, x := range list {
		if x["warned"] == true {
			continue
		}
		if _, err := c.Run(`UPDATE purchase_orders SET late_warned_at = datetime('now') WHERE id = ?`, x["poId"]); err != nil {
			return nil, err
		}
		id := i64(x["poId"])
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": fmt.Sprintf("%s: order #%d is late", biz, id), "body": str(x["title"]) + ". " + str(x["detail"]),
			"tag": fmt.Sprintf("stock-late-%d", id), "url": "/purchasing"}, 0)
		out = append(out, M{"poId": x["poId"], "supplier": x["supplier"], "expectedOn": x["expectedOn"], "text": x["title"]})
	}
	return out, nil
}

func (a *App) registerPoExpect(rt *router) {
	rt.staff("POST /purchase-orders/late-check", "manager", func(c *C) error {
		warned, err := c.poexpectLateSweep()
		if err != nil {
			return err
		}
		list, err := c.poexpectLateList()
		if err != nil {
			return err
		}
		return c.JSON(M{"count": len(warned), "warned": warned, "late": len(list)})
	})
	rt.staff("PUT /purchase-orders/{id}/expected", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("expectedOn", valid.String().Nullable()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		po, err := c.One(`SELECT * FROM purchase_orders WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if po == nil {
			return notFound("Not found")
		}
		if str(po["status"]) == "cancelled" {
			return conflict("This order was cancelled")
		}
		exp, err := poexpectOf(b["expectedOn"])
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE purchase_orders SET expected_on = ?, late_warned_at = NULL WHERE id = ?`, exp, po["id"]); err != nil {
			return err
		}
		detail := "no expected date"
		if exp != nil {
			detail = "expected " + poexpectDay(exp.(string))
		}
		if err := c.Audit("po.expected", fmt.Sprintf("PO %d: %s", i64(po["id"]), detail)); err != nil {
			return err
		}
		c.Notify("purchasing")
		row := store.Row{}
		for k, v := range po {
			row[k] = v
		}
		row["expected_on"] = exp
		out := M{"ok": true}
		for k, v := range poexpectFields(row, c.ownerToday()) {
			out[k] = v
		}
		return c.JSON(out)
	})
}
