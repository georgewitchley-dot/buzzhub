package server

// Port of equipcare.js (round 59): repair or replace, and warranty claims (migrations/0077).
//   - Equipment answers add repairs12mCents, repairs12mCount (repair and service logs in the last 365 days), replaceHint
//     (once those reach equipment_replace_pct percent of purchase_cents, or the machine is equipment_life_years old)
//     and openClaims. Owners are told once per machine (equipment.replace_warned_at, push tag eq-replace-<id>, audited
//     equipment.replace_hint): after a repair or service is logged, after the machine is saved, by the hourly
//     "equipment warranty" job, and by POST /equipment/replace-check.
//   - Warranty claims (equipment_claims): POST /equipment/{id}/claims, PUT /equipment-claims/{id} (not /equipment/claims/{id}: that clashes with PUT /equipment/{id}/items in the Go router),
//     GET /equipment/claims?status=; claims open or waiting with no change for more than 14 days are a Needs you item.

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerEquipCare) }

var equipcareStatuses = []string{"open", "waiting", "approved", "denied", "closed"}

const equipcareQuietDays = 14

var equipcareDateRx = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// equipcareWhole: "$1,240", whole dollars with thousands commas.
func equipcareWhole(cents int64) string {
	s := strconv.FormatInt(roundJS(float64(cents)/100), 10)
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	var b strings.Builder
	for i, ch := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(ch)
	}
	if neg {
		return "$-" + b.String()
	}
	return "$" + b.String()
}

func equipcareNum(v string) float64 {
	f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
	if err != nil {
		return 0
	}
	return f
}

// equipcareYears: full years from the purchase day to today.
func equipcareYears(from, today string) int64 {
	fy, _ := strconv.Atoi(from[:4])
	ty, _ := strconv.Atoi(today[:4])
	n := int64(ty - fy)
	if today[5:] < from[5:] {
		n--
	}
	return n
}

// equipcareFields is equipReplaceFields(): repairs12mCents, repairs12mCount, replaceHint and openClaims.
func (c *C) equipcareFields(e store.Row, today string) (M, error) {
	r, err := c.Get(`SELECT COALESCE(SUM(cost_cents),0) c, COUNT(*) n FROM equipment_events WHERE equipment_id = ? AND kind IN ('repair','service') AND at > datetime('now','-365 days')`, e["id"])
	if err != nil {
		return nil, err
	}
	open, err := c.Val(`SELECT COUNT(*) n FROM equipment_claims WHERE equipment_id = ? AND status IN ('open','waiting')`, e["id"])
	if err != nil {
		return nil, err
	}
	s := c.S()
	pctSet, life := equipcareNum(s["equipment_replace_pct"]), equipcareNum(s["equipment_life_years"])
	price := f64(e["purchase_cents"])
	spent := i64(r["c"])
	pctHit := pctSet > 0 && price > 0 && spent > 0 && float64(spent)*100 >= pctSet*price
	var age int64
	hasAge := false
	if p := str(e["purchased_on"]); equipcareDateRx.MatchString(p) && p <= today {
		age, hasAge = equipcareYears(p, today), true
	}
	ageHit := life > 0 && hasAge && float64(age) >= life
	var hint any
	if pctHit {
		pct := roundJS(float64(spent) * 100 / price)
		t := fmt.Sprintf("Repairs in the last 12 months cost %s, %d%% of what it cost new", equipcareWhole(spent), pct)
		if ageHit {
			t += fmt.Sprintf(", and it is %d years old", age)
		}
		hint = t + ". Think about replacing it."
	} else if ageHit {
		unit := "years"
		if life == 1 {
			unit = "year"
		}
		t := fmt.Sprintf("It is %d years old, past the %s %s you expect a machine to last", age, strconv.FormatFloat(life, 'f', -1, 64), unit)
		if spent > 0 {
			t += ", and repairs in the last 12 months cost " + equipcareWhole(spent)
		}
		hint = t + ". Think about replacing it."
	}
	return M{"repairs12mCents": spent, "repairs12mCount": i64(r["n"]), "replaceHint": hint, "openClaims": i64(open)}, nil
}

// equipcareSweep is replaceSweep(): tells owners once per machine when it first may be worth replacing.
func (c *C) equipcareSweep() ([]M, error) {
	today := c.ownerToday()
	rows, err := c.All(`SELECT * FROM equipment WHERE active = 1 AND replace_warned_at IS NULL ORDER BY id`)
	if err != nil {
		return nil, err
	}
	biz := c.S()["business_name"]
	out := []M{}
	for _, e := range rows {
		f, err := c.equipcareFields(e, today)
		if err != nil {
			return nil, err
		}
		hint, ok := f["replaceHint"].(string)
		if !ok {
			continue
		}
		if _, err := c.Run(`UPDATE equipment SET replace_warned_at = datetime('now') WHERE id = ?`, e["id"]); err != nil {
			return nil, err
		}
		if err := c.AuditAs(nil, "equipment.replace_hint", str(e["name"])+": "+hint, ""); err != nil {
			return nil, err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, M{"title": biz + ": replace " + str(e["name"]) + "?", "body": hint, "tag": fmt.Sprintf("eq-replace-%d", i64(e["id"])), "url": "/equipment"}, 0)
		out = append(out, M{"id": e["id"], "name": e["name"], "text": hint})
	}
	return out, nil
}

const equipcareClaimSQL = `SELECT c.*, e.name equipment_name, e.warranty_until, u.name by_name FROM equipment_claims c LEFT JOIN equipment e ON e.id = c.equipment_id
  LEFT JOIN users u ON u.id = c.by_id`

func equipcareView(r store.Row, today string) M {
	last := str(r["changed_on"])
	if last == "" {
		last = str(r["opened_on"])
	}
	quiet := ownerDaysBetween(last, today)
	st := str(r["status"])
	active := st == "open" || st == "waiting"
	wu := str(r["warranty_until"])
	return M{
		"id": r["id"], "equipmentId": r["equipment_id"], "equipment": orNil(r["equipment_name"]), "issue": r["issue"], "claimNumber": orNil(r["claim_number"]),
		"vendorContact": orNil(r["vendor_contact"]), "openedOn": r["opened_on"], "status": st, "outcome": orNil(r["outcome"]), "refundCents": r["refund_cents"],
		"note": orNil(r["note"]), "byName": orNil(r["by_name"]), "lastChangeOn": last, "quietDays": quiet, "stale": active && quiet > equipcareQuietDays,
		"afterWarranty": wu != "" && str(r["opened_on"]) > wu, "createdAt": r["created_at"], "updatedAt": r["updated_at"],
	}
}

func (c *C) equipcareClaims(where string, args ...any) ([]M, error) {
	rows, err := c.All(equipcareClaimSQL+where, args...)
	if err != nil {
		return nil, err
	}
	today := c.ownerToday()
	out := []M{}
	for _, r := range rows {
		out = append(out, equipcareView(r, today))
	}
	return out, nil
}

// equipcareClaimsFor is claimsFor(): a machine's claims, newest first.
func (c *C) equipcareClaimsFor(id any) ([]M, error) {
	return c.equipcareClaims(` WHERE c.equipment_id = ? ORDER BY c.id DESC`, id)
}

// equipcareStale is claimsStale(): open or waiting claims with no change for more than 14 days (Needs you).
func (c *C) equipcareStale() ([]M, error) {
	list, err := c.equipcareClaims(` WHERE c.status IN ('open','waiting') ORDER BY c.id`)
	if err != nil {
		return nil, err
	}
	out := []M{}
	for _, x := range list {
		if x["stale"] != true {
			continue
		}
		name := str(x["equipment"])
		if name == "" {
			name = "a machine"
		}
		detail := "Opened on " + warrantyDay(str(x["openedOn"]))
		if v := str(x["vendorContact"]); v != "" {
			detail += " with " + v
		}
		out = append(out, M{"id": x["id"], "title": fmt.Sprintf("Warranty claim for %s has had no answer for %d days", name, i64(x["quietDays"])),
			"detail": detail + ". Chase it up, then update the claim on the Equipment page."})
	}
	return out, nil
}

func (a *App) registerEquipCare(rt *router) {
	rt.staff("POST /equipment/replace-check", "manager", func(c *C) error {
		warned, err := c.equipcareSweep()
		if err != nil {
			return err
		}
		if len(warned) > 0 {
			c.Notify("equipment")
		}
		s := c.S()
		return c.JSON(M{"pct": equipcareNum(s["equipment_replace_pct"]), "years": equipcareNum(s["equipment_life_years"]), "count": len(warned), "warned": warned})
	})
	rt.staff("GET /equipment/claims", "manager", func(c *C) error {
		st := c.Q("status")
		known := st == "" || st == "active"
		for _, s := range equipcareStatuses {
			known = known || s == st
		}
		if !known {
			return bad("Unknown status")
		}
		var claims []M
		var err error
		switch st {
		case "":
			claims, err = c.equipcareClaims(` ORDER BY c.id DESC`)
		case "active":
			claims, err = c.equipcareClaims(` WHERE c.status IN ('open','waiting') ORDER BY c.id DESC`)
		default:
			claims, err = c.equipcareClaims(` WHERE c.status = ? ORDER BY c.id DESC`, st)
		}
		if err != nil {
			return err
		}
		all, err := c.equipcareClaims(` WHERE c.status IN ('open','waiting')`)
		if err != nil {
			return err
		}
		stale := 0
		for _, x := range all {
			if x["stale"] == true {
				stale++
			}
		}
		return c.JSON(M{"claims": claims, "count": len(claims), "openCount": len(all), "staleCount": stale})
	})
	rt.staff("POST /equipment/{id}/claims", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("issue", valid.String().Trim().Min(1).Max(500), "claimNumber", valid.String().Trim().Max(60).Optional(),
			"vendorContact", valid.String().Trim().Max(120).Optional(), "openedOn", valid.String().Regex(`^\d{4}-\d{2}-\d{2}$`).Optional().Or(valid.Literal(""))))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		e, err := c.One(`SELECT * FROM equipment WHERE id = ? AND active = 1`, id)
		if err != nil {
			return err
		}
		if e == nil {
			return notFound("Not found")
		}
		today := c.ownerToday()
		opened := str(b["openedOn"])
		if opened == "" {
			opened = today
		}
		if t, err := time.Parse("2006-01-02", opened); err != nil || t.Format("2006-01-02") != opened {
			return bad("That date is not a real day")
		}
		if opened > today {
			return bad("The claim can't start in the future")
		}
		if ownerDaysBetween(opened, today) > 730 {
			return bad("That date is more than 2 years ago")
		}
		res, err := c.Run(`INSERT INTO equipment_claims (equipment_id, issue, claim_number, vendor_contact, opened_on, by_id) VALUES (?,?,?,?,?,?)`,
			e["id"], b["issue"], orNil(b["claimNumber"]), orNil(b["vendorContact"]), opened, c.U.ID)
		if err != nil {
			return err
		}
		var warning any
		name := str(e["name"])
		if wu := str(e["warranty_until"]); wu == "" {
			warning = "There is no warranty end date on file for " + name + ". Check with the vendor that it is still covered."
		} else if opened > wu {
			warning = "The warranty on " + name + " ended on " + warrantyDay(wu) + ", before this claim was opened. The vendor may still say no."
		}
		if err := c.Audit("equipment.claim_open", name+": "+str(b["issue"])); err != nil {
			return err
		}
		c.Notify("equipment")
		list, err := c.equipcareClaims(` WHERE c.id = ?`, res.LastID)
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "id": res.LastID, "warning": warning, "claim": list[0]})
	})
	rt.staff("PUT /equipment-claims/{id}", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("status", valid.Enum(equipcareStatuses...), "outcome", valid.String().Trim().Max(300).Optional(),
			"refundCents", valid.Int().Min(0).Max(100_000_000).Nullable().Optional(), "note", valid.String().Trim().Max(500).Optional()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(equipcareClaimSQL+` WHERE c.id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		outcome, refund, note := r["outcome"], r["refund_cents"], r["note"]
		if v, ok := b["outcome"]; ok {
			outcome = orNil(v)
		}
		if v, ok := b["refundCents"]; ok {
			refund = v
		}
		if v, ok := b["note"]; ok {
			note = orNil(v)
		}
		if _, err := c.Run(`UPDATE equipment_claims SET status = ?, outcome = ?, refund_cents = ?, note = ?, changed_on = ?, updated_at = datetime('now') WHERE id = ?`,
			b["status"], outcome, refund, note, c.ownerToday(), r["id"]); err != nil {
			return err
		}
		name := str(r["equipment_name"])
		if name == "" {
			name = "Machine"
		}
		detail := name + ": " + str(b["status"])
		if i64(refund) != 0 {
			detail += " ($" + dollars(i64(refund)) + " back)"
		}
		if err := c.Audit("equipment.claim_update", detail); err != nil {
			return err
		}
		c.Notify("equipment")
		list, err := c.equipcareClaims(` WHERE c.id = ?`, r["id"])
		if err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "claim": list[0]})
	})
}
