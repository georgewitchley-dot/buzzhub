package server

// Port of supdelivery.js (round 61): supplier delivery days and the supplier order as a spreadsheet (migrations/0084).
//   - suppliers.delivery_days ("" or "1,4"), lead_days (0-14, default 1) and attach_csv (default 1), set on POST/PUT
//     /suppliers {deliveryDays, leadDays, attachCsv} (back.go; left out on PUT = kept).
//   - An order made without an expected day (POST /purchase-orders, catering, standing orders, auto reorder) or sent without
//     one (expectedOn left out) gets the first delivery day at least lead_days after today; no delivery days = no change.
//   - Supplier answers add deliveryDays, leadDays, nextDelivery, attachCsv; standing orders add arrivesOn.
//   - The supplier order email carries order-<id>.csv (Item, Supplier code, Quantity, Unit, Price) when attach_csv is on.

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

const (
	supdeliveryDaysMsg = "Pick delivery days from Sunday to Saturday"
	supdeliveryLeadMsg = "Lead time is 0 to 14 days"
)

var supdeliveryDaysRx = regexp.MustCompile(`^\s*\d(\s*,\s*\d)*\s*$`)

// supdeliveryDaysArg is deliveryDaysArg(): an array of weekdays 0-6 or "1,4"; "" for none. Sorted, each once.
func supdeliveryDaysArg(v any) (string, error) {
	var xs []float64
	switch t := v.(type) {
	case nil:
		return "", nil
	case string:
		if t == "" {
			return "", nil
		}
		if !supdeliveryDaysRx.MatchString(t) {
			return "", bad(supdeliveryDaysMsg)
		}
		for _, p := range strings.Split(t, ",") {
			n, _ := strconv.Atoi(strings.TrimSpace(p))
			xs = append(xs, float64(n))
		}
	case []any:
		for _, x := range t {
			f, ok := x.(float64)
			if !ok {
				return "", bad(supdeliveryDaysMsg)
			}
			xs = append(xs, f)
		}
	default:
		return "", bad(supdeliveryDaysMsg)
	}
	if len(xs) > 7 {
		return "", bad(supdeliveryDaysMsg)
	}
	seen := map[int]bool{}
	days := []int{}
	for _, f := range xs {
		if f != math.Trunc(f) || f < 0 || f > 6 {
			return "", bad(supdeliveryDaysMsg)
		}
		if !seen[int(f)] {
			seen[int(f)] = true
			days = append(days, int(f))
		}
	}
	sort.Ints(days)
	parts := []string{}
	for _, d := range days {
		parts = append(parts, strconv.Itoa(d))
	}
	return strings.Join(parts, ","), nil
}

// supdeliveryLeadArg is leadDaysArg(): a whole number 0-14.
func supdeliveryLeadArg(v any) (int64, error) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < 0 || f > 14 {
		return 0, bad(supdeliveryLeadMsg)
	}
	return int64(f), nil
}

func supdeliveryDaysOf(sup map[string]any) []int {
	out := []int{}
	if sup == nil {
		return out
	}
	for _, p := range strings.Split(str(sup["delivery_days"]), ",") {
		if len(p) == 1 && p[0] >= '0' && p[0] <= '6' {
			out = append(out, int(p[0]-'0'))
		}
	}
	return out
}

func supdeliveryLeadOf(sup map[string]any) int {
	if sup == nil || sup["lead_days"] == nil {
		return 1
	}
	n := f64(sup["lead_days"])
	if n < 0 || n != math.Trunc(n) {
		return 1
	}
	return int(n)
}

// supdeliveryFrom is deliveryFrom(): the first delivery day at least lead days after orderDay; nil without delivery days.
func supdeliveryFrom(sup map[string]any, orderDay string) any {
	days := supdeliveryDaysOf(sup)
	if sup == nil || len(days) == 0 {
		return nil
	}
	start := addDays(orderDay, supdeliveryLeadOf(sup))
	for i := 0; i < 7; i++ {
		d := addDays(start, i)
		w := dow(d)
		for _, x := range days {
			if x == w {
				return d
			}
		}
	}
	return nil
}

// supdeliveryFields is supplierDeliveryFields(): what every supplier answer adds.
func supdeliveryFields(sup map[string]any, today string) M {
	attach := true
	if sup != nil && sup["attach_csv"] != nil {
		attach = i64(sup["attach_csv"]) != 0
	}
	return M{"deliveryDays": supdeliveryDaysOf(sup), "leadDays": supdeliveryLeadOf(sup), "nextDelivery": supdeliveryFrom(sup, today), "attachCsv": attach}
}

// supdeliverySetDefault is setDefaultExpected(): an order without an expected day gets its supplier's next delivery day.
func (c *C) supdeliverySetDefault(poID any) (any, error) {
	po, err := c.One(`SELECT id, supplier_id, expected_on FROM purchase_orders WHERE id = ?`, poID)
	if err != nil || po == nil {
		return nil, err
	}
	if str(po["expected_on"]) != "" {
		return po["expected_on"], nil
	}
	sup, err := c.One(`SELECT * FROM suppliers WHERE id = ?`, po["supplier_id"])
	if err != nil {
		return nil, err
	}
	d := supdeliveryFrom(sup, c.ownerToday())
	if d != nil {
		if _, err := c.Run(`UPDATE purchase_orders SET expected_on = ? WHERE id = ?`, d, po["id"]); err != nil {
			return nil, err
		}
	}
	return d, nil
}

// supdeliveryCSV is supplierOrderCsv(): Item, Supplier code, Quantity, Unit, Price (per unit).
func (c *C) supdeliveryCSV(poID any) (string, error) {
	lines, err := c.All(`SELECT l.qty, l.cost_cents, g.name, g.unit, g.supplier_code FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id`, poID)
	if err != nil {
		return "", err
	}
	rows := []string{"Item,Supplier code,Quantity,Unit,Price"}
	for _, l := range lines {
		cells := []any{l["name"], str(l["supplier_code"]), fmtJSNum(backRound(f64(l["qty"]), 2)), l["unit"], fmt.Sprintf("%.2f", float64(roundJS(f64(l["cost_cents"])))/100)}
		out := make([]string, len(cells))
		for i, v := range cells {
			out[i] = backCSVCell(v)
		}
		rows = append(rows, strings.Join(out, ","))
	}
	return strings.Join(rows, "\n"), nil
}
