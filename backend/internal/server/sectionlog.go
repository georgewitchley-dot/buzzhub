package server

import (
	"fmt"
	"slices"
	"sort"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// Port of sectionlog.js (round 34): server section history. Who worked which floor section and when, with sales and
// tips per section, how evenly the best sections are shared, and a suggested rotation for the people on the clock now.
// The log is kept by a sync (every minute and on each read) that compares each section's tables with who is assigned
// to them. (The table is created by migrations/0014_round34.sql.)

func init() { modules = append(modules, (*App).registerSectionLog) }

// sectionMinMinutes: shorter closed stints are treated as mis-taps and left out.
const sectionMinMinutes = 10

// sectionCmp is cmp(a, b): plain JS string comparison (UTF-16 code units).
func sectionCmp(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

// sectionQDay is validDay(req.query[name]) ? req.query[name] : "" (a repeated parameter is an array in Express).
func sectionQDay(c *C, name string) (string, bool) {
	v := c.R.URL.Query()[name]
	if len(v) != 1 || !backbarValidDay(v[0]) {
		return "", false
	}
	return v[0], true
}

// sectionSync is h.syncSections: close the open stints nobody holds any more and open one for each section and server
// newly paired.
func (c *C) sectionSync() error {
	now := store.Now()
	want, err := c.All(`SELECT DISTINCT s.id section_id, s.name, t.server_id user_id FROM floor_sections s JOIN floor_section_tables st ON st.section_id = s.id JOIN tables t ON t.id = st.table_id WHERE t.server_id IS NOT NULL`)
	if err != nil {
		return err
	}
	key := func(r store.Row) string { return fmt.Sprintf("%d:%d", i64(r["section_id"]), i64(r["user_id"])) }
	wanted := map[string]store.Row{}
	list := []store.Row{}
	for _, r := range want {
		k := key(r)
		if _, ok := wanted[k]; !ok {
			list = append(list, r)
		}
		wanted[k] = r
	}
	open, err := c.All(`SELECT * FROM section_log WHERE end_at IS NULL ORDER BY id`)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for _, o := range open {
		have[key(o)] = true
	}
	for _, o := range open {
		if _, ok := wanted[key(o)]; !ok {
			if _, err := c.Run(`UPDATE section_log SET end_at = ? WHERE id = ?`, now, o["id"]); err != nil {
				return err
			}
		}
	}
	for i, r := range list {
		list[i] = wanted[key(r)]
	}
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if x, y := i64(a["section_id"]), i64(b["section_id"]); x != y {
			return x < y
		}
		return i64(a["user_id"]) < i64(b["user_id"])
	})
	for _, w := range list {
		if have[key(w)] {
			continue
		}
		if _, err := c.Run(`INSERT INTO section_log (section_id, section_name, user_id, start_at) VALUES (?,?,?,?)`, w["section_id"], w["name"], w["user_id"], now); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) registerSectionLog(rt *router) {
	a.G["syncSections"] = func(c *C, args ...any) (any, error) { return nil, c.sectionSync() }
	a.every("section log", 60*time.Second, func(c *C) error { return c.sectionSync() })

	rt.staff("GET /section-history", "manager", func(c *C) error {
		if err := c.sectionSync(); err != nil {
			return err
		}
		today := opsToday(c)
		now := store.Now()
		tz := opsTZ(c)
		to := today
		if d, ok := sectionQDay(c, "to"); ok && d <= today {
			to = d
		}
		from := addDays(to, -27)
		if d, ok := sectionQDay(c, "from"); ok && d <= to {
			from = d
		}
		if lim := addDays(to, -91); from < lim {
			from = lim
		}
		start, _ := opsDayBounds(from, tz)
		_, end := opsDayBounds(to, tz)

		urows, err := c.All(`SELECT id, name FROM users`)
		if err != nil {
			return err
		}
		users := map[int64]string{}
		for _, u := range urows {
			users[i64(u["id"])] = str(u["name"])
		}
		nameOf := func(id int64) string {
			if n := users[id]; n != "" {
				return n
			}
			return "Unknown"
		}

		type sec struct {
			id      int64
			name    string
			color   any
			removed bool
		}
		srows, err := c.All(`SELECT id, name, color, sort FROM floor_sections ORDER BY sort, id`)
		if err != nil {
			return err
		}
		secs := []*sec{}
		secOf := map[int64]*sec{}
		for _, s := range srows {
			x := &sec{id: i64(s["id"]), name: str(s["name"]), color: s["color"]}
			secs = append(secs, x)
			secOf[x.id] = x
		}

		type stint struct {
			id, sectionID, userID int64
			sectionName, startAt  string
			endAt, stop           string
			orders, sales, tips   int64
		}
		lrows, err := c.All(`SELECT * FROM section_log WHERE start_at >= ? AND start_at < ? ORDER BY start_at, id`, start, end)
		if err != nil {
			return err
		}
		rows := []*stint{}
		for _, r := range lrows {
			s := &stint{id: i64(r["id"]), sectionID: i64(r["section_id"]), userID: i64(r["user_id"]), sectionName: str(r["section_name"]), startAt: str(r["start_at"]), endAt: str(r["end_at"])}
			s.stop = s.endAt
			if s.stop == "" {
				s.stop = now
			}
			if s.endAt != "" && floorMinsBetween(s.startAt, s.endAt) < sectionMinMinutes {
				continue
			}
			rows = append(rows, s)
		}
		// sections deleted since keep their history, under the name they last had
		for i := len(rows) - 1; i >= 0; i-- {
			r := rows[i]
			if secOf[r.sectionID] == nil {
				x := &sec{id: r.sectionID, name: r.sectionName, color: nil, removed: true}
				secs = append(secs, x)
				secOf[x.id] = x
			}
		}

		// each paid order on a sectioned table goes to the stint covering when it was opened (the stint of whoever rang
		// it in first, else the earliest)
		trows, err := c.All(`SELECT table_id, section_id FROM floor_section_tables`)
		if err != nil {
			return err
		}
		tableSec := map[int64]int64{}
		for _, t := range trows {
			tableSec[i64(t["table_id"])] = i64(t["section_id"])
		}
		orders, err := c.All(`SELECT id, table_id, created_by, created_at, subtotal_cents, tip_cents FROM orders WHERE status = 'paid' AND table_id IS NOT NULL AND created_at COLLATE "C" >= ? AND created_at COLLATE "C" < ? ORDER BY id`, start, end)
		if err != nil {
			return err
		}
		for _, o := range orders {
			sid := tableSec[i64(o["table_id"])]
			if sid == 0 {
				continue
			}
			at := str(o["created_at"])
			var pick *stint
			for _, r := range rows {
				if r.sectionID == sid && r.startAt <= at && at < r.stop {
					if pick == nil {
						pick = r
					}
					if o["created_by"] != nil && r.userID == i64(o["created_by"]) {
						pick = r
						break
					}
				}
			}
			if pick == nil {
				continue
			}
			pick.orders++
			pick.sales += i64(o["subtotal_cents"])
			pick.tips += i64(o["tip_cents"])
		}

		type shift struct {
			sectionID, userID, minutes, orders, sales, tips int64
			out                                             M
		}
		shifts := []*shift{}
		for _, r := range rows {
			s := secOf[r.sectionID]
			name := s.name
			if s.removed {
				name = r.sectionName
			}
			var endAt any
			if r.endAt != "" {
				endAt = r.endAt
			}
			mins := floorMinsBetween(r.startAt, r.stop)
			shifts = append(shifts, &shift{sectionID: r.sectionID, userID: r.userID, minutes: mins, orders: r.orders, sales: r.sales, tips: r.tips,
				out: M{"id": r.id, "day": sideworkLocalDateOf(r.startAt, tz), "sectionId": r.sectionID, "section": name, "color": s.color, "userId": r.userID, "name": nameOf(r.userID),
					"startAt": r.startAt, "endAt": endAt, "open": r.endAt == "", "minutes": mins, "orders": r.orders, "salesCents": r.sales, "tipsCents": r.tips}})
		}
		perHour := func(sales, minutes int64) int64 {
			if minutes > 0 {
				return roundJS(float64(sales*60) / float64(minutes))
			}
			return 0
		}

		type secSum struct {
			s                                     *sec
			shifts                                int
			minutes, orders, sales, tips, perHour int64
		}
		sums := []*secSum{}
		for _, s := range secs {
			x := &secSum{s: s}
			for _, y := range shifts {
				if y.sectionID == s.id {
					x.shifts++
					x.minutes += y.minutes
					x.orders += y.orders
					x.sales += y.sales
					x.tips += y.tips
				}
			}
			x.perHour = perHour(x.sales, x.minutes)
			sums = append(sums, x)
		}
		sort.SliceStable(sums, func(i, j int) bool {
			a, b := sums[i], sums[j]
			if a.perHour != b.perHour {
				return b.perHour < a.perHour
			}
			if d := sectionCmp(a.s.name, b.s.name); d != 0 {
				return d < 0
			}
			return a.s.id < b.s.id
		})
		sections := []M{}
		var top *secSum
		for _, x := range sums {
			if top == nil && x.shifts > 0 {
				top = x
			}
			sections = append(sections, M{"id": x.s.id, "name": x.s.name, "color": x.s.color, "removed": x.s.removed, "shifts": x.shifts, "minutes": x.minutes, "orders": x.orders,
				"salesCents": x.sales, "tipsCents": x.tips, "salesPerHourCents": x.perHour})
		}

		ids := []int64{}
		seen := map[int64]bool{}
		for _, y := range shifts {
			if !seen[y.userID] {
				seen[y.userID] = true
				ids = append(ids, y.userID)
			}
		}
		type srv struct {
			id     int64
			name   string
			shifts int
			out    M
		}
		srvs := []srv{}
		for _, uid := range ids {
			n := 0
			var minutes, sales, tips int64
			bySec := map[int64]int{}
			for _, y := range shifts {
				if y.userID == uid {
					n++
					minutes += y.minutes
					sales += y.sales
					tips += y.tips
					bySec[y.sectionID]++
				}
			}
			counts := []M{}
			for _, x := range sums {
				if k := bySec[x.s.id]; k > 0 {
					counts = append(counts, M{"sectionId": x.s.id, "section": x.s.name, "shifts": k})
				}
			}
			topShifts := 0
			if top != nil {
				topShifts = bySec[top.s.id]
			}
			var share int64
			if n > 0 {
				share = roundJS(float64(topShifts) / float64(n) * 100)
			}
			srvs = append(srvs, srv{id: uid, name: nameOf(uid), shifts: n, out: M{"userId": uid, "name": nameOf(uid), "shifts": n, "minutes": minutes, "salesCents": sales, "tipsCents": tips,
				"counts": counts, "topShifts": topShifts, "topShare": share}})
		}
		sort.SliceStable(srvs, func(i, j int) bool {
			a, b := srvs[i], srvs[j]
			if a.shifts != b.shifts {
				return b.shifts < a.shifts
			}
			if d := sectionCmp(a.name, b.name); d != 0 {
				return d < 0
			}
			return a.id < b.id
		})
		servers := []M{}
		for _, s := range srvs {
			servers = append(servers, s.out)
		}

		// suggested rotation for the people on the clock: best section first, to whoever has worked it least
		crows, err := c.All(`SELECT DISTINCT u.id, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL`)
		if err != nil {
			return err
		}
		type person struct {
			id   int64
			name string
		}
		onClock := []person{}
		for _, u := range crows {
			onClock = append(onClock, person{i64(u["id"]), str(u["name"])})
		}
		// ORDER BY u.name, u.id in SQLite: binary (UTF-8 byte) order
		sort.SliceStable(onClock, func(i, j int) bool {
			if onClock[i].name != onClock[j].name {
				return onClock[i].name < onClock[j].name
			}
			return onClock[i].id < onClock[j].id
		})
		used := map[int64]bool{}
		suggest := []M{}
		for _, x := range sums {
			if x.s.removed {
				continue
			}
			type cand struct {
				u         person
				here, all int
			}
			cands := []cand{}
			for _, u := range onClock {
				if used[u.id] {
					continue
				}
				k := cand{u: u}
				for _, y := range shifts {
					if y.userID == u.id {
						k.all++
						if y.sectionID == x.s.id {
							k.here++
						}
					}
				}
				cands = append(cands, k)
			}
			if len(cands) == 0 {
				break
			}
			sort.SliceStable(cands, func(i, j int) bool {
				a, b := cands[i], cands[j]
				if a.here != b.here {
					return a.here < b.here
				}
				if a.all != b.all {
					return a.all < b.all
				}
				if d := sectionCmp(a.u.name, b.u.name); d != 0 {
					return d < 0
				}
				return a.u.id < b.u.id
			})
			p := cands[0]
			used[p.u.id] = true
			suggest = append(suggest, M{"sectionId": x.s.id, "section": x.s.name, "userId": p.u.id, "name": p.u.name, "timesHere": p.here})
		}

		recent := []M{}
		for i := len(shifts) - 1; i >= 0 && len(recent) < 300; i-- {
			recent = append(recent, shifts[i].out)
		}
		return c.JSON(M{"from": from, "to": to, "minMinutes": sectionMinMinutes, "count": len(shifts), "sections": sections, "servers": servers, "suggest": suggest, "shifts": recent})
	})
}
