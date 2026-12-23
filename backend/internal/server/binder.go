package server

// Port of binder.js (round 43): the inspector binder. One page for a health or fire inspection, gathered from what
// BuzzHub already keeps: required service visits with the vendor's certificate, licenses and permits, fire and
// safety gear checks, temperature logs for the chosen period, and the team's food handler and other certificates.
// Round 44: a read-only link for an inspector (/inspect/{token}); only a SHA-256 hash of the token is stored.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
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

const binderLinkGone = "This link has expired"

var (
	binderTokenRx = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	binderNumRx   = regexp.MustCompile(`^\d{1,15}$`)
)

func binderTokenHash(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func binderNum(v string) int64 {
	if !binderNumRx.MatchString(v) {
		return 0
	}
	n, _ := strconv.ParseInt(v, 10, 64)
	return n
}

// binderShortName: "Ann Sample" -> "Ann S."; a single name stays as it is.
func binderShortName(v any) any {
	parts := strings.Fields(str(v))
	if len(parts) == 0 {
		return nil
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return parts[0] + " " + string([]rune(parts[len(parts)-1])[0]) + "."
}

// binderBuild is the binder for the last `days` days. With pub (the link's token), the inspector's public copy.
func (c *C) binderBuild(days int, pub string) (M, error) {
	{
		s := c.S()
		to := opsToday(c)
		from := addDays(to, -(days - 1))
		start, _ := deskDayBounds(from, opsTZ(c))
		_, end := deskDayBounds(to, opsTZ(c))

		services, err := c.requiredList()
		if err != nil {
			return nil, err
		}
		prows, err := c.All(`SELECT * FROM permits WHERE active = 1 ORDER BY expires_on IS NULL, expires_on, id`)
		if err != nil {
			return nil, err
		}
		permits := []M{}
		for _, p := range prows {
			permits = append(permits, c.officePermitView(p, to))
		}
		safety, err := c.safetyAllGear()
		if err != nil {
			return nil, err
		}

		units, err := c.All(`SELECT id, name, scale, min_temp, max_temp FROM temp_units WHERE active = 1 ORDER BY id`)
		if err != nil {
			return nil, err
		}
		rows, err := c.All(`SELECT l.at, l.value, l.ok, l.note, l.corrective, l.unit_id, t.name unit, t.scale, t.min_temp, t.max_temp, u.name by_name
      FROM temp_logs l JOIN temp_units t ON t.id = l.unit_id LEFT JOIN users u ON u.id = l.user_id WHERE l.at >= ? AND l.at < ? ORDER BY l.at, l.id`, start, end)
		if err != nil {
			return nil, err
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
			return nil, err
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

		// Round 45: pest control. Sightings in the period plus any older one still open, and the pest control company's visits.
		pest, err := c.binderPest(from, to)
		if err != nil {
			return nil, err
		}
		pestStatus, err := c.backroomPestStatus()
		if err != nil {
			return nil, err
		}
		pest["nextDue"], pest["overdue"], pest["daysToNext"] = pestStatus["nextDue"], pestStatus["overdue"], pestStatus["daysToNext"]

		// Round 46: the allergens on the menu.
		allergens, err := c.binderAllergens()
		if err != nil {
			return nil, err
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
		body := M{
			"business": s["business_name"], "address": s["business_address"], "phone": s["business_phone"], "from": from, "to": to, "days": days,
			"summary": M{"servicesDue": servicesDue, "permitsExpired": permitsExpired, "safetyProblems": safetyProblems, "tempReadings": len(readings), "tempsOut": out,
				"tempsOutNoAction": noAction, "certsExpired": certsExpired, "pestOpen": pestStatus["open"], "allergensNoInfo": allergens["noInfo"]},
			"services": services, "permits": permits, "safety": safety,
			"temps":        M{"units": unitList, "readings": readings},
			"certificates": certs,
			"pest":         pest,
			"allergens":    allergens,
		}
		if pub == "" {
			return body, nil
		}
		// the inspector's copy: nothing private, staff as "Ann S.", photos only through the link
		q := sideworkSlugQ(c)
		base := "/api/public/binder/" + pub
		psvc := []M{}
		for _, x := range services {
			var lc any
			if l, ok := x["lastCertificate"].(M); ok {
				var photo any
				if l["hasPhoto"] == true {
					photo = fmt.Sprintf("%s/service/%v%s", base, l["eventId"], q)
				}
				lc = M{"number": orNil(l["number"]), "at": l["at"], "photo": photo}
			}
			psvc = append(psvc, M{"kind": x["kind"], "kindLabel": x["kindLabel"], "name": x["name"], "vendor": orNil(x["vendor"]), "everyDays": x["everyDays"], "lastVisit": x["lastVisit"],
				"nextDue": x["nextDue"], "daysLeft": x["daysLeft"], "overdue": x["overdue"], "status": x["status"], "lastCertificate": lc})
		}
		pperm := []M{}
		for _, p := range permits {
			pperm = append(pperm, M{"name": p["name"], "kind": p["kind"], "number": orNil(p["number"]), "issuer": orNil(p["issuer"]), "expires_on": p["expires_on"], "days_left": p["days_left"], "status": p["status"]})
		}
		psafe := []M{}
		for _, g := range safety {
			var lc any
			if l, ok := g["lastCheck"].(M); ok {
				lc = M{"at": l["at"], "by": binderShortName(l["by"]), "ok": l["ok"], "note": orNil(l["note"])}
			}
			psafe = append(psafe, M{"name": g["name"], "kind": g["kind"], "location": orNil(g["location"]), "everyDays": g["everyDays"], "expires": g["expires"], "expiresIn": g["expiresIn"],
				"expiring": g["expiring"], "lastCheck": lc, "nextDue": g["nextDue"], "status": g["status"]})
		}
		pread := []M{}
		for _, r := range readings {
			x := M{}
			for k, v := range r {
				x[k] = v
			}
			x["by"] = binderShortName(r["by"])
			pread = append(pread, x)
		}
		pcert := []M{}
		for i, ct := range certs {
			x := M{}
			for k, v := range ct {
				x[k] = v
			}
			x["name"] = binderShortName(ct["name"])
			if ct["photo"] != nil {
				x["photo"] = fmt.Sprintf("%s/cert/%v%s", base, crows[i]["id"], q)
			}
			pcert = append(pcert, x)
		}
		body["services"], body["permits"], body["safety"] = psvc, pperm, psafe
		body["temps"] = M{"units": unitList, "readings": pread}
		body["certificates"] = pcert
		psight := []M{}
		for _, x := range pest["sightings"].([]M) {
			y := binderCopy(x)
			y["by"], y["resolvedBy"] = binderShortName(x["by"]), binderShortName(x["resolvedBy"])
			psight = append(psight, y)
		}
		pvis := []M{}
		for _, v := range pest["visits"].([]M) {
			y := binderCopy(v)
			y["technician"] = binderShortName(v["technician"])
			pvis = append(pvis, y)
		}
		ppest := binderCopy(pest)
		ppest["sightings"], ppest["visits"] = psight, pvis
		if lv, ok := pest["lastVisit"].(M); ok {
			y := binderCopy(lv)
			y["technician"] = binderShortName(lv["technician"])
			ppest["lastVisit"] = y
		}
		body["pest"] = ppest
		return body, nil
	}
}

// binderAllergens is binderAllergens(): every active dish with the allergens marked on it, only the allergens that
// are used, the dishes with nothing marked at all (no allergens and no diet tags), and when allergen info last changed.
func (c *C) binderAllergens() (M, error) {
	rows, err := c.All(`SELECT id, name, category, sort, allergens, diet FROM menu_items WHERE active = 1`)
	if err != nil {
		return nil, err
	}
	strs := func(v any) []any {
		out := []any{}
		for _, x := range deskJList(v) {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if ca, cb := str(a["category"]), str(b["category"]); ca != cb {
			return ca < cb
		}
		if sa, sb := i64(a["sort"]), i64(b["sort"]); sa != sb {
			return sa < sb
		}
		if na, nb := str(a["name"]), str(b["name"]); na != nb {
			return na < nb
		}
		return i64(a["id"]) < i64(b["id"])
	})
	dishes := []M{}
	seen := map[string]bool{}
	extra := []any{}
	noInfo := 0
	for _, m := range rows {
		al := strs(m["allergens"])
		none := len(al) == 0 && len(strs(m["diet"])) == 0
		if none {
			noInfo++
		}
		for _, x := range al {
			k := x.(string)
			if !seen[k] {
				seen[k] = true
				known := false
				for _, a := range reachAllergens {
					known = known || a == k
				}
				if !known {
					extra = append(extra, k)
				}
			}
		}
		dishes = append(dishes, M{"name": m["name"], "category": str(m["category"]), "allergens": al, "noInfo": none})
	}
	used := []any{}
	for _, a := range reachAllergens {
		if seen[a] {
			used = append(used, a)
		}
	}
	used = append(used, extra...)
	last, err := c.Val(`SELECT MAX(ts) t FROM audit WHERE action = 'menu.details'`)
	if err != nil {
		return nil, err
	}
	return M{"used": used, "dishes": dishes, "noInfo": noInfo, "updatedAt": orNil(last)}, nil
}

func binderCopy(m M) M {
	x := M{}
	for k, v := range m {
		x[k] = v
	}
	return x
}

func binderPestVisit(v M) M {
	return M{"day": v["day"], "company": v["company"], "technician": orNil(v["technician"]), "reportNo": orNil(v["report_no"]), "findings": orNil(v["findings"]),
		"treatments": orNil(v["treatments"]), "areas": orNil(v["areas"]), "nextDue": orNil(v["next_due"])}
}

// binderPest is the pest control part of the binder: sightings in the period (and any older one still open), the
// company's visits in the period and its last visit ever.
func (c *C) binderPest(from, to string) (M, error) {
	rows, err := c.All(`SELECT s.day, s.area, s.pest, s.severity, s.note, s.resolution, s.resolved_at, u.name by_name, r.name resolved_by_name FROM pest_sightings s
        LEFT JOIN users u ON u.id = s.user_id LEFT JOIN users r ON r.id = s.resolved_by WHERE (s.day >= ? AND s.day <= ?) OR s.resolved_at IS NULL ORDER BY s.day, s.id`, from, to)
	if err != nil {
		return nil, err
	}
	sightings := []M{}
	for _, x := range rows {
		sightings = append(sightings, M{"day": x["day"], "area": x["area"], "pest": x["pest"], "severity": x["severity"], "note": orNil(x["note"]), "resolved": x["resolved_at"] != nil,
			"resolvedAt": orNil(x["resolved_at"]), "resolution": orNil(x["resolution"]), "by": orNil(x["by_name"]), "resolvedBy": orNil(x["resolved_by_name"])})
	}
	vrows, err := c.All(`SELECT * FROM pest_visits WHERE day >= ? AND day <= ? ORDER BY day, id`, from, to)
	if err != nil {
		return nil, err
	}
	visits := []M{}
	for _, v := range vrows {
		visits = append(visits, binderPestVisit(v))
	}
	last, err := c.One(`SELECT * FROM pest_visits ORDER BY day DESC, id DESC LIMIT 1`)
	if err != nil {
		return nil, err
	}
	var lastVisit any
	if last != nil {
		lastVisit = binderPestVisit(last)
	}
	return M{"sightings": sightings, "visits": visits, "lastVisit": lastVisit}, nil
}

func (a *App) registerBinder(rt *router) {
	rt.staff("GET /inspector-binder", "manager", func(c *C) error {
		b, err := c.binderBuild(binderDays(c.Q("days")), "")
		if err != nil {
			return err
		}
		return c.JSON(b)
	})

	/* ===== read-only links for an inspector ===== */
	rt.staff("GET /inspector-binder/links", "manager", func(c *C) error {
		rows, err := c.All(`SELECT l.*, u.name by_name FROM binder_links l LEFT JOIN users u ON u.id = l.created_by WHERE l.revoked_at IS NULL AND l.expires_at > datetime('now') ORDER BY l.id DESC`)
		if err != nil {
			return err
		}
		out := []M{}
		for _, l := range rows {
			out = append(out, M{"id": l["id"], "days": l["days"], "createdAt": l["created_at"], "expiresAt": l["expires_at"], "by": orNil(l["by_name"]), "views": l["views"], "lastViewedAt": l["last_viewed_at"], "firstViewedAt": orNil(l["first_viewed_at"])})
		}
		return c.JSON(out)
	})
	rt.staff("POST /inspector-binder/links", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("days", valid.Int().Min(1).Max(365).Default(30), "validDays", valid.Int().Min(1).Max(30).Default(7)))
		if err != nil {
			return err
		}
		days, open := i64(b["days"]), i64(b["validDays"])
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return err
		}
		token := base64.RawURLEncoding.EncodeToString(raw)
		id, err := c.N(`INSERT INTO binder_links (token_hash, days, expires_at, created_by) VALUES (?, ?, datetime('now', ?), ?) RETURNING id`, binderTokenHash(token), days, fmt.Sprintf("+%d days", open), c.U.ID)
		if err != nil {
			return err
		}
		l, err := c.Get(`SELECT * FROM binder_links WHERE id = ?`, id)
		if err != nil {
			return err
		}
		pl := func(n int64) string {
			if n == 1 {
				return ""
			}
			return "s"
		}
		if err := c.Audit("binder.share", fmt.Sprintf("last %d day%s, works for %d day%s", days, pl(days), open, pl(open))); err != nil {
			return err
		}
		c.Notify("binder")
		return c.JSON(M{"id": l["id"], "token": token, "link": c.PublicBase() + "/inspect/" + token + sideworkSlugQ(c), "days": days, "expiresAt": l["expires_at"]})
	})
	rt.staff("DELETE /inspector-binder/links/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		l, err := c.One(`SELECT * FROM binder_links WHERE id = ? AND revoked_at IS NULL AND expires_at > datetime('now')`, id)
		if err != nil {
			return err
		}
		if l == nil {
			return notFound("Not found")
		}
		if _, err := c.Run(`UPDATE binder_links SET revoked_at = datetime('now'), revoked_by = ? WHERE id = ?`, c.U.ID, l["id"]); err != nil {
			return err
		}
		if err := c.Audit("binder.unshare", fmt.Sprintf("link made %s", str(l["created_at"]))); err != nil {
			return err
		}
		c.Notify("binder")
		return c.OK()
	})

	// The link for a token, or nil: unknown, badly formed, turned off and expired all look the same.
	linkFor := func(c *C) (M, error) {
		h := c.W.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Robots-Tag", "noindex, nofollow")
		h.Set("Referrer-Policy", "no-referrer")
		t := c.Param("token")
		if !binderTokenRx.MatchString(t) {
			return nil, notFound(binderLinkGone)
		}
		l, err := c.One(`SELECT * FROM binder_links WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > datetime('now')`, binderTokenHash(t))
		if err != nil {
			return nil, err
		}
		if l == nil {
			return nil, notFound(binderLinkGone)
		}
		return M(l), nil
	}
	photo := func(c *C, key string) error {
		r, err := c.One(`SELECT mime, data FROM assets WHERE key = ?`, key)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound(binderLinkGone)
		}
		c.W.Header().Set("Content-Type", str(r["mime"]))
		c.W.Header().Set("X-Content-Type-Options", "nosniff")
		data, _ := r["data"].([]byte)
		_, _ = c.W.Write(data)
		return nil
	}
	rt.pub("GET /api/public/binder/{token}", func(c *C) error {
		l, err := linkFor(c)
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE binder_links SET views = views + 1, last_viewed_at = datetime('now') WHERE id = ?`, l["id"]); err != nil {
			return err
		}
		if err := c.binderOpenedPush(l); err != nil {
			return err
		}
		b, err := c.binderBuild(int(i64(l["days"])), c.Param("token"))
		if err != nil {
			return err
		}
		b["expiresAt"] = l["expires_at"]
		return c.JSON(b)
	}, a.publicLim())
	// a certificate photo only while the link works, and only one the binder shows
	rt.pub("GET /api/public/binder/{token}/service/{id}", func(c *C) error {
		if _, err := linkFor(c); err != nil {
			return err
		}
		id := binderNum(c.Param("id"))
		list, err := c.requiredList()
		if err != nil {
			return err
		}
		ok := false
		for _, x := range list {
			if l, isM := x["lastCertificate"].(M); isM && l["hasPhoto"] == true && i64(l["eventId"]) == id {
				ok = true
			}
		}
		if !ok {
			return notFound(binderLinkGone)
		}
		return photo(c, fmt.Sprintf("eqcert:%d", id))
	}, a.publicLim())
	rt.pub("GET /api/public/binder/{token}/cert/{id}", func(c *C) error {
		if _, err := linkFor(c); err != nil {
			return err
		}
		ct, err := c.One(`SELECT c.id FROM certificates c JOIN users u ON u.id = c.user_id WHERE c.id = ? AND u.active = 1 AND c.photo_version <> '0'`, binderNum(c.Param("id")))
		if err != nil {
			return err
		}
		if ct == nil {
			return notFound(binderLinkGone)
		}
		return photo(c, fmt.Sprintf("cert:%v", ct["id"]))
	}, a.publicLim())
}

// binderOpenedPush: the first time a link is opened, one push to the manager who made it and to the owners. Nothing
// about the viewer is kept or sent, and a failed push never changes the inspector's answer.
func (c *C) binderOpenedPush(l M) error {
	r, err := c.Run(`UPDATE binder_links SET first_viewed_at = datetime('now') WHERE id = ? AND first_viewed_at IS NULL`, l["id"])
	if err != nil || r.Changes == 0 {
		return err
	}
	c.Notify("binder")
	by, err := c.One(`SELECT id, role FROM users WHERE id = ?`, l["created_by"])
	if err != nil {
		return err
	}
	made := parseTS(str(l["created_at"])).In(loadTZ(opsTZ(c))).Format("Jan 2")
	msg := M{"title": c.S()["business_name"] + ": binder link opened", "body": "The inspector opened your binder link (made " + made + ").",
		"tag": fmt.Sprintf("binder-open-%d", i64(l["id"])), "url": "/inspector-binder"}
	defer func() { _ = recover() }()
	c.a.pushToUsers(c.Ctx, c.Tx, []string{"owner"}, msg, 0)
	if by != nil && str(by["role"]) != "owner" {
		c.a.pushToUsers(c.Ctx, c.Tx, []string{str(by["role"])}, msg, i64(by["id"]))
	}
	return nil
}
