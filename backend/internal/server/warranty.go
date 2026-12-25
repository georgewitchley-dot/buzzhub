package server

// Port of warranty.js (round 58): equipment warranties. equipment.warranty_note says what it covers and
// warranty_warned_for remembers the end date owners and managers were last told about (migrations/0075).
//   - GET /equipment and /equipment/{id} add warrantyUntil, warrantyDaysLeft and underWarranty (ownerEqView).
//   - An issue or a repair logged on a machine still under warranty answers with `warranty`: "Still under warranty until
//     Mar 3, 2027 — call <vendor> before paying for a repair."
//   - Job "equipment warranty" (hourly, acts from 9:00 business time): a warranty ending within 30 days gets one alert to
//     owners and managers (push tag eq-warranty-<id>), audited equipment.warranty_soon, once per machine and end date.
//     POST /equipment/warranty-check runs it now (managers).

import (
	"fmt"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerWarranty) }

const warrantyWarnDays = 30

var warrantyMon = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

// warrantyDay: "Mar 3, 2027".
func warrantyDay(d string) string {
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return d
	}
	return fmt.Sprintf("%s %d, %d", warrantyMon[t.Month()-1], t.Day(), t.Year())
}

// warrantyFields: the fields the equipment answers add.
func warrantyFields(e store.Row, today string) M {
	until := str(e["warranty_until"])
	if until == "" {
		return M{"warrantyUntil": nil, "warrantyDaysLeft": nil, "underWarranty": false}
	}
	return M{"warrantyUntil": until, "warrantyDaysLeft": ownerDaysBetween(today, until), "underWarranty": until >= today}
}

// warrantyWho: "Cool Air Repair (555-0100)", or "the vendor".
func warrantyWho(e store.Row) string {
	who := "the vendor"
	if v := str(e["vendor"]); v != "" {
		who = v
	}
	if p := str(e["vendor_phone"]); p != "" {
		who += " (" + p + ")"
	}
	return who
}

// warrantyRepairText: the reminder when an issue or a repair is logged on a machine still under warranty, else "".
func warrantyRepairText(e store.Row, today string) string {
	if warrantyFields(e, today)["underWarranty"] != true {
		return ""
	}
	t := fmt.Sprintf("Still under warranty until %s — call %s before paying for a repair.", warrantyDay(str(e["warranty_until"])), warrantyWho(e))
	if n := str(e["warranty_note"]); n != "" {
		t += " Warranty note: " + n
	}
	return t
}

// warrantySweep tells owners and managers about warranties ending within warrantyWarnDays days, once per machine and end date.
func (c *C) warrantySweep() ([]M, error) {
	today := c.ownerToday()
	due, err := c.All(`SELECT * FROM equipment WHERE active = 1 AND warranty_until IS NOT NULL AND warranty_until COLLATE "C" >= ? AND warranty_until COLLATE "C" <= ?
    AND (warranty_warned_for IS NULL OR warranty_warned_for <> warranty_until) ORDER BY warranty_until COLLATE "C", id`, today, addDays(today, warrantyWarnDays))
	if err != nil {
		return nil, err
	}
	biz := c.S()["business_name"]
	out := []M{}
	for _, e := range due {
		until := str(e["warranty_until"])
		n := ownerDaysBetween(today, until)
		when := fmt.Sprintf("in %d days", n)
		switch n {
		case 0:
			when = "today"
		case 1:
			when = "tomorrow"
		}
		text := fmt.Sprintf("%s: the warranty ends on %s (%s). If anything isn't working right, call %s before then.", str(e["name"]), warrantyDay(until), when, warrantyWho(e))
		if _, err := c.Run(`UPDATE equipment SET warranty_warned_for = warranty_until WHERE id = ?`, e["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "equipment.warranty_soon", text, ""); err != nil {
			return nil, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": biz + ": a warranty ends soon", "body": text, "tag": fmt.Sprintf("eq-warranty-%d", i64(e["id"])), "url": "/equipment"}, 0)
		out = append(out, M{"id": e["id"], "name": e["name"], "warrantyUntil": until, "daysLeft": n, "text": text})
	}
	return out, nil
}

func (a *App) registerWarranty(rt *router) {
	rt.staff("POST /equipment/warranty-check", "manager", func(c *C) error {
		list, err := c.warrantySweep()
		if err != nil {
			return err
		}
		if len(list) > 0 {
			c.Notify("equipment")
		}
		return c.JSON(M{"days": warrantyWarnDays, "count": len(list), "warned": list})
	})
	a.every("equipment warranty", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		list, err := c.warrantySweep()
		if err != nil {
			return err
		}
		// round 59: the same run tells owners about machines that may be worth replacing (equipcare.go)
		more, err := c.equipcareSweep()
		if err == nil && len(list)+len(more) > 0 {
			c.Notify("equipment")
		}
		return err
	})
}
