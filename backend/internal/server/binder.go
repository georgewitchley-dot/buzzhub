package server

// Port of binder.js (round 43): the inspector binder. One page for a health or fire inspection, gathered from what
// BuzzHub already keeps: required service visits with the vendor's certificate, licenses and permits, fire and
// safety gear checks, temperature logs for the chosen period, and the team's food handler and other certificates.

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"
)

func init() { modules = append(modules, (*App).registerBinder) }

var binderDaysRx = regexp.MustCompile(`^\d{1,6}$`)

// binderDays is ?days=N: whole days back from today, 1 to 365; anything else means 30.
func binderDays(v string) int {
	if !binderDaysRx.MatchString(v) {
		return 30
	}
	n, _ := strconv.Atoi(v)
	if n < 1 {
		return 30
	}
	return min(365, n)
}

func (a *App) registerBinder(rt *router) {
	rt.staff("GET /inspector-binder", "manager", func(c *C) error {
		s := c.S()
		days := binderDays(c.Q("days"))
		to := opsToday(c)
		from := addDays(to, -(days - 1))
		start, _ := deskDayBounds(from, opsTZ(c))
		_, end := deskDayBounds(to, opsTZ(c))

		services, err := c.requiredList()
		if err != nil {
			return err
		}
		prows, err := c.All(`SELECT * FROM permits WHERE active = 1 ORDER BY expires_on IS NULL, expires_on, id`)
		if err != nil {
			return err
		}
		permits := []M{}
		for _, p := range prows {
			permits = append(permits, c.officePermitView(p, to))
		}
		safety, err := c.safetyAllGear()
		if err != nil {
			return err
		}

		units, err := c.All(`SELECT id, name, scale, min_temp, max_temp FROM temp_units WHERE active = 1 ORDER BY id`)
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT l.at, l.value, l.ok, l.note, l.corrective, l.unit_id, t.name unit, t.scale, t.min_temp, t.max_temp, u.name by_name
      FROM temp_logs l JOIN temp_units t ON t.id = l.unit_id LEFT JOIN users u ON u.id = l.user_id WHERE l.at >= ? AND l.at < ? ORDER BY l.at, l.id`, start, end)
		if err != nil {
			return err
		}
		readings := []M{}
		out, noAction := 0, 0
		for _, r := range rows {
			ok := i64(r["ok"]) == 1
			if !ok {
				out++
				if !truthy(r["corrective"]) {
					noAction++
				}
			}
			readings = append(readings, M{"at": r["at"], "unit": r["unit"], "value": r["value"], "scale": r["scale"], "min": r["min_temp"], "max": r["max_temp"], "ok": ok,
				"note": orNil(r["note"]), "corrective": orNil(r["corrective"]), "by": orNil(r["by_name"])})
		}
		unitList := []M{}
		for _, u := range units {
			n, bad := 0, 0
			for _, r := range rows {
				if i64(r["unit_id"]) == i64(u["id"]) {
					n++
					if i64(r["ok"]) != 1 {
						bad++
					}
				}
			}
			unitList = append(unitList, M{"name": u["name"], "scale": u["scale"], "min": u["min_temp"], "max": u["max_temp"], "readings": n, "outOfRange": bad})
		}

		crows, err := c.All(`SELECT c.id, c.kind, c.number, c.issued, c.expires, c.photo_version, c.verified_by, u.name FROM certificates c JOIN users u ON u.id = c.user_id WHERE u.active = 1`)
		if err != nil {
			return err
		}
		sort.SliceStable(crows, func(i, j int) bool {
			x, y := crows[i], crows[j]
			if a, b := str(x["name"]), str(y["name"]); a != b {
				return a < b
			}
			if a, b := str(x["kind"]), str(y["kind"]); a != b {
				return a < b
			}
			return i64(x["id"]) < i64(y["id"])
		})
		certs := []M{}
		certsExpired := 0
		for _, r := range crows {
			var left any
			status := "ok"
			if truthy(r["expires"]) {
				l := safetyDaysBetween(to, str(r["expires"]))
				left = l
				switch {
				case l < 0:
					status = "expired"
					certsExpired++
				case l <= 30:
					status = "soon"
				}
			}
			var photo any
			if v := str(r["photo_version"]); v != "0" {
				photo = fmt.Sprintf("/api/staff/certificates/%v/photo?v=%s", r["id"], v)
			}
			certs = append(certs, M{"name": r["name"], "kind": r["kind"], "number": orNil(r["number"]), "issued": orNil(r["issued"]), "expires": orNil(r["expires"]), "daysLeft": left,
				"status": status, "verified": r["verified_by"] != nil, "photo": photo})
		}

		servicesDue, permitsExpired, safetyProblems := 0, 0, 0
		for _, x := range services {
			if st := x["status"]; st == "overdue" || st == "never" {
				servicesDue++
			}
		}
		for _, p := range permits {
			if p["status"] == "expired" {
				permitsExpired++
			}
		}
		for _, g := range safety {
			if st := g["status"]; st == "problem" || st == "overdue" || st == "never" {
				safetyProblems++
			}
		}
		return c.JSON(M{
			"business": s["business_name"], "address": s["business_address"], "phone": s["business_phone"], "from": from, "to": to, "days": days,
			"summary": M{"servicesDue": servicesDue, "permitsExpired": permitsExpired, "safetyProblems": safetyProblems, "tempReadings": len(readings), "tempsOut": out,
				"tempsOutNoAction": noAction, "certsExpired": certsExpired},
			"services": services, "permits": permits, "safety": safety,
			"temps":        M{"units": unitList, "readings": readings},
			"certificates": certs,
		})
	})
}
