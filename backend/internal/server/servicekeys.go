package server

// Port of the required-services part of owner.js and the "who still has keys or codes" part of office.js:
// hood cleaning, grease trap pumping and fire suppression inspections as equipment rows with a required_kind,
// with the vendor's certificate on each visit; and gear still held by people who left.

import (
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// requiredKinds: label and default days between visits (same order as REQUIRED_KINDS in owner.js).
var (
	requiredKindOrder = []string{"hood", "grease_trap", "fire_suppression", "other"}
	requiredKinds     = map[string]struct {
		label string
		days  int64
	}{"hood": {"Hood cleaning", 90}, "grease_trap": {"Grease trap pumping", 30}, "fire_suppression": {"Fire suppression inspection", 180}, "other": {"Other required service", 90}}
	requiredDefaults = []string{"hood", "grease_trap", "fire_suppression"}
	alarmDigitsRx    = regexp.MustCompile(`\d{4,}`)
)

const noAlarmCode = "Don't type the alarm code itself. Just say which panel and slot, like: Front door panel, user slot 4"

func requiredKindIndex(k string) int {
	for i, x := range requiredKindOrder {
		if x == k {
			return i
		}
	}
	return -1
}

func (c *C) requiredView(e store.Row) (M, error) {
	if _, err := c.ownerEqView(e); err != nil {
		return nil, err
	}
	cert, err := c.One(`SELECT v.id, v.cert_number, v.has_photo, v.at, u.name by_name FROM equipment_events v LEFT JOIN users u ON u.id = v.user_id WHERE v.equipment_id = ? AND v.kind = 'service' AND (v.cert_number IS NOT NULL OR v.has_photo = 1) ORDER BY v.id DESC LIMIT 1`, e["id"])
	if err != nil {
		return nil, err
	}
	d := e["dueInDays"]
	status := "ok"
	switch {
	case !truthy(e["last_service"]):
		status = "never"
	case d == nil:
	case i64(d) < 0:
		status = "overdue"
	case i64(d) <= 7:
		status = "due_soon"
	}
	kind := str(e["required_kind"])
	k, ok := requiredKinds[kind]
	if !ok {
		k = requiredKinds["other"]
	}
	var lc any
	if cert != nil {
		lc = M{"eventId": cert["id"], "number": cert["cert_number"], "hasPhoto": i64(cert["has_photo"]) == 1, "at": cert["at"], "byName": cert["by_name"]}
	}
	return M{"id": e["id"], "kind": kind, "kindLabel": k.label, "name": e["name"], "vendor": e["vendor"], "vendorPhone": e["vendor_phone"], "everyDays": e["service_every_days"],
		"lastVisit": e["last_service"], "nextDue": e["nextService"], "daysLeft": d, "overdue": d != nil && i64(d) < 0, "status": status, "lastCertificate": lc}, nil
}

func (c *C) requiredList() ([]M, error) {
	rows, err := c.All(`SELECT * FROM equipment WHERE active = 1 AND required_kind IS NOT NULL ORDER BY id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, e := range rows {
		v, err := c.requiredView(e)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return requiredKindIndex(str(out[i]["kind"])) < requiredKindIndex(str(out[j]["kind"]))
	})
	return out, nil
}

func (a *App) registerRequiredServices(rt *router) {
	rt.staff("GET /required-services", "staff", func(c *C) error {
		list, err := c.requiredList()
		if err != nil {
			return err
		}
		count := func(st string) int {
			n := 0
			for _, x := range list {
				if x["status"] == st {
					n++
				}
			}
			return n
		}
		missing := []string{}
		for _, k := range requiredDefaults {
			found := false
			for _, x := range list {
				found = found || x["kind"] == k
			}
			if !found {
				missing = append(missing, k)
			}
		}
		return c.JSON(M{"services": list, "overdue": count("overdue"), "dueSoon": count("due_soon"), "never": count("never"), "missing": missing})
	})
	rt.staff("POST /required-services/setup", "manager", func(c *C) error {
		rows, err := c.All(`SELECT required_kind k FROM equipment WHERE active = 1 AND required_kind IS NOT NULL`)
		if err != nil {
			return err
		}
		have := map[string]bool{}
		for _, r := range rows {
			have[str(r["k"])] = true
		}
		added := []string{}
		for _, k := range requiredDefaults {
			if have[k] {
				continue
			}
			d := requiredKinds[k]
			if _, err := c.Run(`INSERT INTO equipment (name, service_every_days, required_kind) VALUES (?,?,?)`, d.label, d.days, k); err != nil {
				return err
			}
			added = append(added, d.label)
		}
		if len(added) > 0 {
			if err := c.Audit("equipment.required_setup", strings.Join(added, ", ")); err != nil {
				return err
			}
			c.Notify("equipment")
		}
		return c.JSON(M{"added": added})
	})
	rt.staff("POST /required-services", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("kind", valid.Enum(requiredKindOrder...), "name", valid.String().Trim().Max(60).Optional(), "vendor", valid.String().Trim().Max(60).Optional(),
			"vendorPhone", valid.String().Trim().Max(30).Optional(), "everyDays", valid.Int().Min(1).Max(1095).Optional(),
			"lastVisit", valid.String().Regex(ownerDateRE).Optional().Or(valid.Literal(""))))
		if err != nil {
			return err
		}
		kind := str(b["kind"])
		d := requiredKinds[kind]
		if kind != "other" {
			ex, err := c.One(`SELECT 1 FROM equipment WHERE active = 1 AND required_kind = ?`, kind)
			if err != nil {
				return err
			}
			if ex != nil {
				return conflict(d.label + " is already on your list")
			}
		}
		name := d.label
		if v := str(b["name"]); v != "" {
			name = v
		}
		every := any(d.days)
		if b["everyDays"] != nil {
			every = b["everyDays"]
		}
		r, err := c.Run(`INSERT INTO equipment (name, vendor, vendor_phone, service_every_days, last_service, required_kind) VALUES (?,?,?,?,?,?)`, name, orNil(b["vendor"]), orNil(b["vendorPhone"]), every, orNil(b["lastVisit"]), kind)
		if err != nil {
			return err
		}
		if err := c.Audit("equipment.add", name); err != nil {
			return err
		}
		c.Notify("equipment")
		return c.JSON(M{"id": r.LastID})
	})
}

/* ---------- keys, fobs and alarm codes ---------- */

// leftWithGear: what a person who was just turned off still holds, plus a heads-up to owners and managers.
func (c *C) leftWithGear(userID any, name string) ([]store.Row, error) {
	held, err := c.All(`SELECT g.id, g.name, g.kind, g.tag FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL AND g.active = 1 ORDER BY g.id`, userID)
	if err != nil || len(held) == 0 {
		return held, err
	}
	var parts []string
	code := ""
	for _, g := range held {
		if str(g["kind"]) == "alarm_code" {
			parts = append(parts, str(g["name"])+" (alarm code)")
			code = " Delete their alarm code at the panel."
		} else {
			parts = append(parts, str(g["name"]))
		}
	}
	// a task to change the lock, reprogram the fob or change the code
	if err := c.lockchangeForLeaver(userID); err != nil {
		return nil, err
	}
	c.alertOwners(fmt.Sprintf("%s: %s still has keys or codes", c.S()["business_name"], name), fmt.Sprintf("%s left and still has: %s.%s", name, strings.Join(parts, ", "), code), "gear")
	return held, nil
}

func (a *App) registerGearCollect(rt *router) {
	rt.staff("GET /office/gear/collect", "manager", func(c *C) error {
		rows, err := c.All(`SELECT g.id, g.name, g.kind, g.tag, l.user_id, u.name user_name, l.out_at FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.back_at IS NULL AND g.active = 1 AND u.active = 0 ORDER BY u.id, g.id`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			out = append(out, M{"gearId": r["id"], "name": r["name"], "kind": r["kind"], "tag": r["tag"], "userId": r["user_id"], "userName": r["user_name"], "outAt": r["out_at"], "hours": officeHoursSince(str(r["out_at"]))})
		}
		return c.JSON(out)
	})
}
