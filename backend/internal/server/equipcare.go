package server

// Port of equipcare.js (round 59): repair or replace, and warranty claims (migrations/0077).
//   - Equipment answers add repairs12mCents, repairs12mCount (repair and service logs in the last 365 days), replaceHint
//     (once those reach equipment_replace_pct percent of purchase_cents, or the machine is equipment_life_years old)
//     and openClaims. Owners are told once per machine (equipment.replace_warned_at, push tag eq-replace-<id>, audited
//     equipment.replace_hint): after a repair or service is logged, after the machine is saved, by the hourly
//     "equipment warranty" job, and by POST /equipment/replace-check.
//   - Warranty claims (equipment_claims): POST /equipment/{id}/claims, PUT /equipment-claims/{id} (not /equipment/claims/{id}: that clashes with PUT /equipment/{id}/items in the Go router),
//     GET /equipment/claims?status=; claims open or waiting with no change for more than 14 days are a Needs you item.
//   - Round 60 (migrations/0079): GET /equipment/replace-plan?year= (the replacement plan for a year), and warranty claim
//     reminders: vendor_email and remind on a claim; job "warranty claim reminders" (hourly, acts from 9:00) emails the
//     vendor every 7 days after the last change or reminder while the claim is open or waiting, at most 4 times
//     (reminders_sent, last_reminder_on), kind "warranty-claim"; POST /equipment-claims/remind-check runs it now.

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerEquipCare) }

var equipcareStatuses = []string{"open", "waiting", "approved", "denied", "closed"}

const equipcareQuietDays = 14

const (
	equipcareRemindDays = 7
	equipcareRemindMax  = 4
)

var equipcareMonthNames = []string{"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"}

func equipcareAddDays(d string, n int) string {
	t, _ := time.Parse("2006-01-02", d)
	return t.AddDate(0, 0, n).Format("2006-01-02")
}

// equipcareShortDay: "Mar 3".
func equipcareShortDay(d string) string {
	t, _ := time.Parse("2006-01-02", d)
	return fmt.Sprintf("%s %d", equipcareMonthNames[t.Month()-1][:3], t.Day())
}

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

const equipcareClaimSQL = `SELECT c.*, e.name equipment_name, e.warranty_until, e.serial equipment_serial, u.name by_name FROM equipment_claims c LEFT JOIN equipment e ON e.id = c.equipment_id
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
	sent := i64(r["reminders_sent"])
	remind := r["remind"] == nil || i64(r["remind"]) == 1
	base := last
	if lr := str(r["last_reminder_on"]); lr != "" && lr > last {
		base = lr
	}
	var next, remText any
	if active && remind && str(r["vendor_email"]) != "" && sent < equipcareRemindMax {
		next = equipcareAddDays(base, equipcareRemindDays)
	}
	if lr := str(r["last_reminder_on"]); lr != "" {
		remText = fmt.Sprintf("Last reminder sent %s (%d of %d)", equipcareShortDay(lr), sent, equipcareRemindMax)
	}
	return M{
		"vendorEmail": orNil(r["vendor_email"]), "remind": remind, "remindersSent": sent, "remindMax": equipcareRemindMax, "lastReminderOn": orNil(r["last_reminder_on"]),
		"nextReminderOn": next, "reminderText": remText,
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

/* ================= replacement plan ================= */

// equipcarePlan is replacePlan(): machines to plan to replace in a year (a replace hint today, or the expected life ends
// that year), with why, the price new (nil when unknown), a suggested month and the total budget of the known prices.
func (c *C) equipcarePlan(year int, today string) (M, error) {
	s := c.S()
	life, pct := equipcareNum(s["equipment_life_years"]), equipcareNum(s["equipment_replace_pct"])
	cy, _ := strconv.Atoi(today[:4])
	cm, _ := strconv.Atoi(today[5:7])
	rows, err := c.All(`SELECT * FROM equipment WHERE active = 1 ORDER BY name, id`)
	if err != nil {
		return nil, err
	}
	items := []M{}
	for _, e := range rows {
		f, err := c.equipcareFields(e, today)
		if err != nil {
			return nil, err
		}
		bought := str(e["purchased_on"])
		if t, err := time.Parse("2006-01-02", bought); !equipcareDateRx.MatchString(bought) || err != nil || t.Format("2006-01-02") != bought {
			bought = ""
		}
		hint, hasHint := f["replaceHint"].(string)
		endsThisYear := false
		if life > 0 && bought != "" {
			by, _ := strconv.Atoi(bought[:4])
			endsThisYear = float64(by)+life == float64(year)
		}
		if !hasHint && !endsThisYear {
			continue
		}
		var month int
		if hasHint {
			month = 1
			if year == cy {
				month = cm + 1
				if month > 12 {
					month = 12
				}
			}
		} else {
			month, _ = strconv.Atoi(bought[5:7])
		}
		why := hint
		if !hasHint {
			unit := "years"
			if life == 1 {
				unit = "year"
			}
			why = fmt.Sprintf("Its expected life of %s %s ends in %s %d.", strconv.FormatFloat(life, 'f', -1, 64), unit, equipcareMonthNames[month-1], year)
		}
		var price any
		if f64(e["purchase_cents"]) > 0 {
			price = e["purchase_cents"]
		}
		items = append(items, M{"id": e["id"], "name": e["name"], "location": orNil(e["location"]), "why": why, "purchaseCents": price, "needsPrice": price == nil,
			"purchasedOn": orNil(bought), "repairs12mCents": f["repairs12mCents"], "month": month, "monthName": equipcareMonthNames[month-1]})
	}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if a["month"].(int) != b["month"].(int) {
			return a["month"].(int) < b["month"].(int)
		}
		if str(a["name"]) != str(b["name"]) {
			return str(a["name"]) < str(b["name"])
		}
		return i64(a["id"]) < i64(b["id"])
	})
	total, noPrice := int64(0), 0
	for _, x := range items {
		if x["purchaseCents"] == nil {
			noPrice++
		} else {
			total += i64(x["purchaseCents"])
		}
	}
	n := len(items)
	text := fmt.Sprintf("Nothing to replace in %d.", year)
	if n > 0 {
		word := "machines"
		if n == 1 {
			word = "machine"
		}
		extra := ""
		if noPrice > 0 {
			extra = fmt.Sprintf(" (%d without a price yet)", noPrice)
		}
		text = fmt.Sprintf("%d %s to replace in %d, %s in all%s.", n, word, year, equipcareWhole(total), extra)
	}
	return M{"year": year, "lifeYears": life, "replacePct": pct, "count": n, "totalCents": total, "noPriceCount": noPrice, "items": items, "text": text}, nil
}

/* ================= warranty claim reminders ================= */

// equipcareReminderEmail is claimReminderEmail(): subject and message of the reminder to the vendor.
func equipcareReminderEmail(r store.Row, n int64, biz string) (string, string) {
	machine := str(r["equipment_name"])
	if machine == "" {
		machine = "machine"
	}
	num := ""
	if cn := str(r["claim_number"]); cn != "" {
		num = cn + " "
	}
	serial := str(r["equipment_serial"])
	if serial == "" {
		serial = "not on file"
	}
	claimNo := str(r["claim_number"])
	if claimNo == "" {
		claimNo = "not given yet"
	}
	more := ""
	if n > 1 {
		more = fmt.Sprintf(" This is reminder %d of %d.", n, equipcareRemindMax)
	}
	return "Warranty claim " + num + "for our " + machine,
		fmt.Sprintf("Hello,\n\nWe are following up on our warranty claim for the %s.\n\nSerial number: %s\nClaim number: %s\nThe issue: %s\nOpened on: %s\n\nCould you let us know where the claim stands and what happens next?%s\n\nThank you,\n%s",
			machine, serial, claimNo, str(r["issue"]), warrantyDay(str(r["opened_on"])), more, biz)
}

// equipcareRemindSweep is claimReminderSweep(): emails each vendor whose claim is due a reminder.
func (c *C) equipcareRemindSweep() ([]M, error) {
	today := c.ownerToday()
	rows, err := c.All(equipcareClaimSQL+` WHERE c.status IN ('open','waiting') AND c.remind = 1 AND c.reminders_sent < ? AND c.vendor_email IS NOT NULL AND c.vendor_email <> '' ORDER BY c.id`, equipcareRemindMax)
	if err != nil {
		return nil, err
	}
	s := c.S()
	out := []M{}
	for _, r := range rows {
		v := equipcareView(r, today)
		next := str(v["nextReminderOn"])
		if next == "" || next > today {
			continue
		}
		n := i64(r["reminders_sent"]) + 1
		subject, message := equipcareReminderEmail(r, n, s["business_name"])
		ok, sendErr := emailGuest(str(r["vendor_email"]), emailMsg{Kind: "warranty-claim", Slug: c.Slug(), BusinessName: s["business_name"], Subject: subject, Message: message,
			Link: c.a.cfg.PublicURL, Accent: s["accent"], Button: s["business_name"]})
		if sendErr != nil || !ok {
			continue
		}
		if _, err := c.Run(`UPDATE equipment_claims SET reminders_sent = ?, last_reminder_on = ? WHERE id = ?`, n, today, r["id"]); err != nil {
			return nil, err
		}
		name := str(r["equipment_name"])
		if err := c.AuditAs(nil, "equipment.claim_reminder", fmt.Sprintf("%s: reminder %d of %d sent", map[bool]string{true: "Machine", false: name}[name == ""], n, equipcareRemindMax), ""); err != nil {
			return nil, err
		}
		shown := name
		if shown == "" {
			shown = "machine"
		}
		out = append(out, M{"id": r["id"], "equipment": orNil(r["equipment_name"]), "n": n, "text": fmt.Sprintf("Reminder %d of %d sent about the %s", n, equipcareRemindMax, shown)})
	}
	return out, nil
}

func (a *App) registerEquipCare(rt *router) {
	rt.staff("GET /equipment/replace-plan", "manager", func(c *C) error {
		today := c.ownerToday()
		cy, _ := strconv.Atoi(today[:4])
		y := c.Q("year")
		if y == "" {
			y = strconv.Itoa(cy)
		}
		yr, _ := strconv.Atoi(y)
		if !regexp.MustCompile(`^\d{4}$`).MatchString(y) || yr < cy || yr > cy+10 {
			return bad("Pick a year from this year up to 10 years ahead")
		}
		plan, err := c.equipcarePlan(yr, today)
		if err != nil {
			return err
		}
		return c.JSON(plan)
	})
	rt.staff("POST /equipment-claims/remind-check", "manager", func(c *C) error {
		sent, err := c.equipcareRemindSweep()
		if err != nil {
			return err
		}
		if len(sent) > 0 {
			c.Notify("equipment")
		}
		return c.JSON(M{"count": len(sent), "sent": sent, "emailEnabled": emailEnabled()})
	})
	a.every("warranty claim reminders", time.Hour, func(c *C) error {
		if c.ownerHM() < "09:00" {
			return nil
		}
		sent, err := c.equipcareRemindSweep()
		if err == nil && len(sent) > 0 {
			c.Notify("equipment")
		}
		return err
	})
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
			"vendorContact", valid.String().Trim().Max(120).Optional(), "openedOn", valid.String().Regex(`^\d{4}-\d{2}-\d{2}$`).Optional().Or(valid.Literal("")),
			"vendorEmail", valid.String().Trim().Email().Max(120).Optional().Or(valid.Literal("")), "remind", valid.Bool().Optional()))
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
		remind := 1
		if b["remind"] == false {
			remind = 0
		}
		res, err := c.Run(`INSERT INTO equipment_claims (equipment_id, issue, claim_number, vendor_contact, opened_on, by_id, vendor_email, remind) VALUES (?,?,?,?,?,?,?,?)`,
			e["id"], b["issue"], orNil(b["claimNumber"]), orNil(b["vendorContact"]), opened, c.U.ID, orNil(b["vendorEmail"]), remind)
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
		b, err := c.Body(valid.Ordered("status", valid.Enum(equipcareStatuses...).Optional(), "outcome", valid.String().Trim().Max(300).Optional(),
			"refundCents", valid.Int().Min(0).Max(100_000_000).Nullable().Optional(), "note", valid.String().Trim().Max(500).Optional(),
			"vendorEmail", valid.String().Trim().Email().Max(120).Optional().Or(valid.Literal("")), "remind", valid.Bool().Optional()))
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
		status := r["status"]
		if v, ok := b["status"]; ok && v != nil {
			status = v
		}
		vendorEmail, remind := r["vendor_email"], r["remind"]
		if v, ok := b["vendorEmail"]; ok {
			vendorEmail = orNil(v)
		}
		rv, remindGiven := b["remind"].(bool)
		if remindGiven {
			remind = map[bool]int64{true: 1, false: 0}[rv]
		}
		if _, err := c.Run(`UPDATE equipment_claims SET status = ?, outcome = ?, refund_cents = ?, note = ?, vendor_email = ?, remind = ?, changed_on = ?, updated_at = datetime('now') WHERE id = ?`,
			status, outcome, refund, note, vendorEmail, remind, c.ownerToday(), r["id"]); err != nil {
			return err
		}
		name := str(r["equipment_name"])
		if name == "" {
			name = "Machine"
		}
		detail := name + ": " + str(status)
		if i64(refund) != 0 {
			detail += " ($" + dollars(i64(refund)) + " back)"
		}
		if remindGiven && map[bool]int64{true: 1, false: 0}[rv] != i64(r["remind"]) {
			detail += ", reminders " + map[bool]string{true: "on", false: "off"}[rv]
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
