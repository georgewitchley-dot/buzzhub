package server

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of extras.js (round 7, batch L): lobby screen, smart add-ons, referrals, unhappy-guest
// recovery, menu sync across locations.

func init() { modules = append(modules, (*App).registerExtras) }

// extrasSlugs lists locations like db.js allSlugs (main first, then by creation).
// The shared allSlugs orders by a missing "id" column and returns only "main".
func (c *C) extrasSlugs() []string {
	out := []string{"main"}
	rows, err := c.All(`SELECT slug FROM public.locations ORDER BY created_at, slug`)
	if err != nil {
		return out
	}
	for _, r := range rows {
		if s := str(r["slug"]); s != "main" {
			out = append(out, s)
		}
	}
	return out
}

func extrasFmt(cents int64) string { return "$" + dollars(cents) }

// extrasOneTimeCode makes a single-use promo code (retrying on a clash).
func (c *C) extrasOneTimeCode(prefix, kind string, value int64, days int, minCents int64, note string) (string, error) {
	today := plusToday(c)
	for i := 0; i < 6; i++ {
		b := make([]byte, 3)
		_, _ = rand.Read(b)
		code := prefix + "-" + strings.ToUpper(hex.EncodeToString(b))
		err := c.Tx.Savepoint(c.Ctx, func() error {
			_, e := c.Run(`INSERT INTO promos (code, kind, value, min_cents, starts_on, ends_on, max_uses, note) VALUES (?,?,?,?,?,?,1,?)`, code, kind, value, minCents, today, addDays(today, days), note)
			return e
		})
		if err == nil {
			return code, nil
		}
	}
	return "", errors.New("code")
}

/* ---------- smart add-ons ---------- */

type extrasPairs struct {
	at time.Time
	v  map[string][]int64
}

var extrasPairCache = struct {
	sync.Mutex
	m map[string]extrasPairs
}{m: map[string]extrasPairs{}}

func (c *C) extrasPairsMap() (map[string][]int64, error) {
	key := c.Slug()
	extrasPairCache.Lock()
	hit, ok := extrasPairCache.m[key]
	extrasPairCache.Unlock()
	if ok && time.Since(hit.at) < time.Hour {
		return hit.v, nil
	}
	total, err := c.N(`SELECT COUNT(*) n FROM orders WHERE created_at > datetime('now','-60 days') AND status <> 'void'`)
	if err != nil {
		return nil, err
	}
	if total == 0 {
		total = 1
	}
	cr, err := c.All(`SELECT oi.item_id, COUNT(DISTINCT oi.order_id) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at > datetime('now','-60 days') AND o.status <> 'void' GROUP BY oi.item_id`)
	if err != nil {
		return nil, err
	}
	cnt := map[int64]float64{}
	for _, r := range cr {
		if r["item_id"] != nil {
			cnt[i64(r["item_id"])] = f64(r["n"])
		}
	}
	cats, err := c.All(`SELECT id, category FROM menu_items WHERE active = 1`)
	if err != nil {
		return nil, err
	}
	cat := map[int64]string{}
	for _, r := range cats {
		cat[i64(r["id"])] = str(r["category"])
	}
	rows, err := c.All(`SELECT a.item_id x, b.item_id y, COUNT(DISTINCT a.order_id) n FROM order_items a JOIN order_items b ON a.order_id = b.order_id AND a.item_id <> b.item_id
    JOIN orders o ON o.id = a.order_id WHERE o.created_at > datetime('now','-60 days') AND o.status <> 'void' GROUP BY a.item_id, b.item_id HAVING COUNT(DISTINCT a.order_id) >= 3 ORDER BY a.item_id, b.item_id`)
	if err != nil {
		return nil, err
	}
	type sc struct {
		id    int64
		score float64
	}
	by := map[int64][]sc{}
	for _, r := range rows {
		x, y := i64(r["x"]), i64(r["y"])
		if cat[y] == "" || cat[x] == "" || cat[x] == cat[y] {
			continue
		}
		cy := cnt[y]
		if cy == 0 {
			cy = 1
		}
		n := f64(r["n"])
		lift := (n / cnt[x]) / (cy / float64(total))
		if lift < 1.1 {
			continue
		}
		by[x] = append(by[x], sc{y, n * lift})
	}
	v := map[string][]int64{}
	for k, list := range by {
		sort.SliceStable(list, func(i, j int) bool { return list[i].score > list[j].score })
		ids := []int64{}
		for i, x := range list {
			if i < 2 {
				ids = append(ids, x.id)
			}
		}
		v[itoa(k)] = ids
	}
	extrasPairCache.Lock()
	extrasPairCache.m[key] = extrasPairs{time.Now(), v}
	extrasPairCache.Unlock()
	return v, nil
}

func extrasFirst(n any) string {
	f := strings.Fields(str(n))
	if len(f) == 0 {
		return ""
	}
	r := []rune(f[0])
	if len(r) > 14 {
		r = r[:14]
	}
	return string(r)
}

var extrasLetters = regexp.MustCompile(`[^A-Za-z]`)

func (c *C) extrasRefOn() bool { return c.S()["referral_enabled"] == "1" }

func (c *C) extrasRefCode(id int64) (any, error) {
	cu, err := c.One(`SELECT ref_code, name FROM customers WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if cu != nil && truthy(cu["ref_code"]) {
		return cu["ref_code"], nil
	}
	base := "FRIEND"
	if cu != nil && truthy(cu["name"]) {
		base = str(cu["name"])
	}
	base = extrasLetters.ReplaceAllString(base, "")
	if len(base) > 6 {
		base = base[:6]
	}
	base = strings.ToUpper(base)
	if base == "" {
		base = "FRIEND"
	}
	for i := 0; i < 6; i++ {
		code := fmt.Sprintf("%s%d", base, plusRandInt(100, 999))
		if err := c.Tx.Savepoint(c.Ctx, func() error {
			_, e := c.Run(`UPDATE customers SET ref_code = ? WHERE id = ?`, code, id)
			return e
		}); err == nil {
			return code, nil
		}
	}
	return nil, nil
}

func (c *C) extrasRewardReferrals() error {
	if !c.extrasRefOn() {
		return nil
	}
	s := c.S()
	cents := int64(plusOrNum(s["referral_reward_cents"], 0, 500))
	if cents < 100 {
		cents = 100
	}
	min := int64(plusOrNum(s["referral_min_cents"], 0, 0))
	due, err := c.All(`SELECT c.*, r.name ref_name FROM customers c JOIN customers r ON r.id = c.referred_by WHERE c.referral_rewarded = 0 AND (c.visits >= 1 OR EXISTS (SELECT 1 FROM orders o LEFT JOIN guests g ON g.id = o.guest_id WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND (o.customer_id = c.id OR g.customer_id = c.id OR (o.contact_email IS NOT NULL AND lower(o.contact_email) = lower(c.email))))) ORDER BY c.id`)
	if err != nil {
		return err
	}
	link := os.Getenv("PUBLIC_URL")
	for _, cu := range due {
		if _, err := c.Run(`UPDATE customers SET referral_rewarded = 1 WHERE id = ?`, cu["id"]); err != nil {
			return err
		}
		friend, err := c.extrasOneTimeCode("THANKS", "amount", cents, 60, min, "Referral reward for "+str(cu["name"]))
		if err != nil {
			return err
		}
		giver, err := c.extrasOneTimeCode("THANKS", "amount", cents, 60, min, "Referral reward for "+str(cu["ref_name"]))
		if err != nil {
			return err
		}
		off := extrasFmt(cents)
		first := plusFirstWord(str(cu["name"]))
		c.a.pushToCustomer(c.Ctx, c.Tx, i64(cu["id"]), M{"title": s["business_name"] + ": a thank-you", "body": fmt.Sprintf("Thanks for visiting! Here's %s off your next order: code %s.", off, friend), "tag": "referral", "url": "/account"})
		c.a.pushToCustomer(c.Ctx, c.Tx, i64(cu["referred_by"]), M{"title": s["business_name"] + ": your friend came in", "body": fmt.Sprintf("%s joined from your link. Here's %s off: code %s.", first, off, giver), "tag": "referral", "url": "/account"})
		if emailEnabled() {
			rEmail, err := c.Val(`SELECT email FROM customers WHERE id = ?`, cu["referred_by"])
			if err != nil {
				return err
			}
			if e := str(cu["email"]); e != "" {
				m := emailMsg{BusinessName: s["business_name"], Subject: off + " off your next visit", Message: fmt.Sprintf("Thanks for visiting %s! Use code %s for %s off within 60 days.", s["business_name"], friend, off), Link: link, Accent: s["accent"], Button: "Visit us"}
				c.Tx.AfterCommit(func() { go func() { _, _ = emailGuest(e, m) }() })
			}
			if e := str(rEmail); e != "" {
				m := emailMsg{BusinessName: s["business_name"], Subject: "Your friend came in", Message: fmt.Sprintf("%s joined from your link. Use code %s for %s off within 60 days.", first, giver, off), Link: link, Accent: s["accent"], Button: "Visit us"}
				c.Tx.AfterCommit(func() { go func() { _, _ = emailGuest(e, m) }() })
			}
		}
		if err := c.AuditAs(nil, "referral.reward", fmt.Sprintf("%s → %s: %s each", str(cu["ref_name"]), str(cu["name"]), off), ""); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) registerExtras(rt *router) {
	/* ===== lobby screen ===== */
	rt.staff("POST /screen/start", "manager", func(c *C) error {
		now := time.Now()
		tok, err := c.a.sess.SignDevice("screen", jwt.MapClaims{"kind": "screen", "loc": c.Slug(), "v": plusVer(c.S(), "screen_version"), "iat": now.Unix(), "exp": now.Add(365 * 24 * time.Hour).Unix()})
		if err != nil {
			return err
		}
		if err := c.Audit("screen.start", ""); err != nil {
			return err
		}
		return c.JSON(M{"token": tok, "loc": c.Slug()})
	})
	rt.staff("POST /screen/signout-all", "manager", func(c *C) error {
		v := fmtJSNum(plusNumber(plusVer(c.S(), "screen_version")) + 1)
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"screen_version": v}); err != nil {
			return err
		}
		c.Refresh()
		if err := c.Audit("screen.signout_all", ""); err != nil {
			return err
		}
		return c.OK()
	})
	rt.pub("GET /api/screen", func(c *C) error {
		cl, ok := c.a.sess.VerifyDevice("screen", c.R.Header.Get("X-Screen"))
		if !ok || str(cl["loc"]) != c.Slug() || fmt.Sprint(cl["v"]) != plusVer(c.S(), "screen_version") {
			return fail(401, "This screen is signed out. A manager needs to start it again.")
		}
		s := c.S()
		preparing, err := c.All(`SELECT o.number, COALESCE(o.customer_name, g.name) name FROM orders o LEFT JOIN guests g ON g.id = o.guest_id WHERE o.status IN ('open','sent') AND o.created_at > datetime('now','-4 hours') AND (o.fulfillment IN ('pickup','delivery') OR o.table_id IS NULL) ORDER BY o.id LIMIT 24`)
		if err != nil {
			return err
		}
		ready, err := c.All(`SELECT o.number, o.shelf, COALESCE(o.customer_name, g.name) name FROM orders o LEFT JOIN guests g ON g.id = o.guest_id WHERE o.ready_at > datetime('now','-12 minutes') AND o.status IN ('ready','paid') AND o.fulfillment <> 'delivery' AND (o.fulfillment = 'pickup' OR o.table_id IS NULL) ORDER BY o.ready_at DESC, o.id LIMIT 12`)
		if err != nil {
			return err
		}
		wait, err := c.All(`SELECT name, party_size FROM guests WHERE kind = 'table' AND status IN ('waiting','buzzed','acknowledged') ORDER BY created_at, id`)
		if err != nil {
			return err
		}
		buzzed, err := c.All(`SELECT g.name, t.label FROM guests g LEFT JOIN tables t ON t.id = g.table_id WHERE g.kind = 'table' AND g.status IN ('buzzed','acknowledged') ORDER BY g.buzzed_at DESC NULLS LAST, g.id LIMIT 6`)
		if err != nil {
			return err
		}
		prep := []M{}
		for _, o := range preparing {
			prep = append(prep, M{"number": o["number"], "name": extrasFirst(o["name"])})
		}
		rd := []M{}
		for _, o := range ready {
			rd = append(rd, M{"number": o["number"], "name": extrasFirst(o["name"]), "shelf": orNil(o["shelf"])})
		}
		next := []M{}
		for i, g := range wait {
			if i < 8 {
				next = append(next, M{"name": extrasFirst(g["name"]), "party": g["party_size"]})
			}
		}
		bz := []M{}
		for _, g := range buzzed {
			bz = append(bz, M{"name": extrasFirst(g["name"]), "table": g["label"]})
		}
		var specials any = []string{}
		if sp, err := c.G("specialsLine"); err != nil {
			return err
		} else if sp != nil {
			specials = sp
		}
		join := c.PublicBase() + "/join"
		if c.Slug() != "main" {
			join += "?l=" + c.Slug()
		}
		return c.JSON(M{"business": M{"name": s["business_name"], "accent": s["accent"], "logo": c.logoURL(), "unit": s["unit_label"], "type": s["business_type"]},
			"preparing": prep, "ready": rd,
			"waitlist": M{"count": len(wait), "next": next, "ready": bz, "minutes": c.estimate(len(wait)+1, 2)},
			"specials": specials, "message": s["screen_message"], "joinUrl": join})
	}, a.publicLim())

	/* ===== smart add-ons ===== */
	rt.pub("GET /api/public/pairs", func(c *C) error {
		if c.S()["upsell_enabled"] != "1" {
			return c.JSON(M{})
		}
		v, err := c.extrasPairsMap()
		if err != nil {
			return err
		}
		return c.JSON(v)
	}, a.publicLim())

	/* ===== referrals ===== */
	a.G["onCustomerJoined"] = func(c *C, args ...any) (any, error) {
		ref := fmt.Sprint(args[1])
		if !c.extrasRefOn() || len(args) < 2 || !truthy(args[1]) {
			return nil, nil
		}
		if r := []rune(ref); len(r) > 20 {
			ref = string(r[:20])
		}
		by, err := c.One(`SELECT id FROM customers WHERE lower(ref_code) = lower(?) ORDER BY id LIMIT 1`, ref)
		if err != nil || by == nil {
			return nil, err
		}
		id := i64(args[0])
		if i64(by["id"]) != id {
			_, err = c.Run(`UPDATE customers SET referred_by = ? WHERE id = ? AND referred_by IS NULL`, by["id"], id)
		}
		return nil, err
	}
	rt.pub("GET /api/c/referral", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		s := c.S()
		if !c.extrasRefOn() {
			return c.JSON(M{"enabled": false})
		}
		code, err := c.extrasRefCode(cu.ID)
		if err != nil {
			return err
		}
		l := ""
		if c.Slug() != "main" {
			l = "&l=" + c.Slug()
		}
		st, err := c.Get(`SELECT COUNT(*) joined, SUM(referral_rewarded) rewarded FROM customers WHERE referred_by = ?`, cu.ID)
		if err != nil {
			return err
		}
		rewarded := st["rewarded"]
		if !truthy(rewarded) {
			rewarded = int64(0)
		}
		return c.JSON(M{"enabled": true, "code": code, "link": c.PublicBase() + "/account?ref=" + str(code) + l, "rewardCents": plusNum(plusNumber(s["referral_reward_cents"])), "minCents": plusNum(plusNumber(s["referral_min_cents"])),
			"joined": st["joined"], "rewarded": rewarded, "currency": s["currency"]})
	})
	a.every("extras-referrals", 30*time.Minute, func(c *C) error { return c.extrasRewardReferrals() })
	rt.staff("GET /referrals", "manager", func(c *C) error {
		rows, err := c.All(`SELECT c.name, c.created_at, c.referral_rewarded, r.name ref_name FROM customers c JOIN customers r ON r.id = c.referred_by ORDER BY c.id DESC LIMIT 100`)
		if err != nil {
			return err
		}
		top, err := c.All(`SELECT r.name, COUNT(*) n, SUM(c.referral_rewarded) done FROM customers c JOIN customers r ON r.id = c.referred_by GROUP BY r.id ORDER BY n DESC, r.id LIMIT 10`)
		if err != nil {
			return err
		}
		used, err := c.Get(`SELECT COUNT(*) n, COALESCE(SUM(total_cents),0) c FROM orders WHERE promo_code LIKE 'THANKS-%' AND status <> 'void'`)
		if err != nil {
			return err
		}
		return c.JSON(M{"enabled": c.extrasRefOn(), "rows": rows, "top": top, "used": used["n"], "salesCents": used["c"]})
	})
	rt.staff("POST /referrals/run", "manager", func(c *C) error {
		if err := c.extrasRewardReferrals(); err != nil {
			return err
		}
		return c.OK()
	})

	/* ===== unhappy guest recovery ===== */
	a.G["onLowRating"] = func(c *C, args ...any) (any, error) {
		f, _ := args[0].(map[string]any)
		rating := f64(args[1])
		s := c.S()
		if s["recovery_enabled"] != "1" || rating > plusOrNum(s["recovery_max_rating"], 0, 2) {
			return nil, nil
		}
		if ex, err := c.One(`SELECT 1 FROM recoveries WHERE feedback_id = ?`, f["id"]); err != nil || ex != nil {
			return nil, err
		}
		kind := "pct"
		if s["recovery_kind"] == "amount" {
			kind = "amount"
		}
		value := int64(plusOrNum(s["recovery_value"], 0, 20))
		if value < 1 {
			value = 1
		}
		cv := value
		if kind == "amount" {
			cv = value * 100
		}
		code, err := c.extrasOneTimeCode("SORRY", kind, cv, int(plusOrNum(s["recovery_days"], 0, 30)), 0, "Recovery for "+str(f["name"]))
		if err != nil {
			return nil, err
		}
		off := fmt.Sprintf("%d%% off", value)
		if kind == "amount" {
			off = extrasFmt(value * 100)
		}
		lead := s["recovery_message"]
		if lead == "" {
			lead = "We're sorry your visit wasn't great. We'd love the chance to make it right."
		}
		text := fmt.Sprintf("%s Here's %s your next visit: code %s.", strings.TrimSpace(lead), off, code)
		var email any
		if truthy(f["customer_id"]) {
			email, err = c.Val(`SELECT email FROM customers WHERE id = ?`, f["customer_id"])
		} else {
			email, err = c.Val(`SELECT email FROM guests WHERE id = ?`, f["guest_id"])
		}
		if err != nil {
			return nil, err
		}
		reached := 0
		if e := str(email); e != "" && emailEnabled() {
			m := emailMsg{BusinessName: s["business_name"], Subject: "We're sorry", Message: text, Link: os.Getenv("PUBLIC_URL"), Accent: s["accent"], Button: "Visit " + s["business_name"]}
			c.Tx.AfterCommit(func() { go func() { _, _ = emailGuest(e, m) }() })
			reached = 1
		}
		if _, err := c.Run(`INSERT INTO recoveries (feedback_id, code, reached) VALUES (?, ?, ?)`, f["id"], code, reached); err != nil {
			return nil, err
		}
		if r := c.a.pushToGuest(c.Ctx, c.Tx, i64(f["guest_id"]), M{"title": s["business_name"] + ": we're sorry", "body": text, "tag": "recovery", "url": "/account"}); r.Sent > 0 {
			if _, err := c.Run(`UPDATE recoveries SET reached = 1 WHERE feedback_id = ?`, f["id"]); err != nil {
				return nil, err
			}
		}
		if err := c.AuditAs(nil, "recovery.sent", fmt.Sprintf("%s (%s/5): %s", str(f["name"]), fmtJSNum(rating), off), ""); err != nil {
			return nil, err
		}
		return M{"code": code, "text": text}, nil
	}
	rt.staff("GET /recoveries", "manager", func(c *C) error {
		rows, err := c.All(`SELECT r.code, r.at, f.rating, f.comment, g.name, (SELECT COUNT(*) FROM orders o WHERE lower(o.promo_code) = lower(r.code) AND o.status <> 'void') came_back
      FROM recoveries r JOIN feedback f ON f.id = r.feedback_id JOIN guests g ON g.id = f.guest_id ORDER BY r.id DESC LIMIT 100`)
		if err != nil {
			return err
		}
		back := 0
		for _, r := range rows {
			if truthy(r["came_back"]) {
				back++
			}
		}
		return c.JSON(M{"rows": rows, "sent": len(rows), "cameBack": back})
	})

	/* ===== menu sync to other locations ===== */
	syncSchema := valid.Ordered(
		"targets", valid.Array(valid.String()).Min(1).Max(50),
		"itemIds", valid.Array(valid.Int()).Max(500).Optional(),
		"prices", valid.Bool().Default(true),
		"details", valid.Bool().Default(true),
		"availability", valid.Bool().Default(false),
		"addMissing", valid.Bool().Default(true),
	)
	rt.staff("POST /menu/sync", "owner", func(c *C) error {
		b, err := c.Body(syncSchema)
		if err != nil {
			return err
		}
		from := c.Slug()
		q := `SELECT * FROM menu_items WHERE active = 1`
		if ids := plusVIDs(b["itemIds"]); len(ids) > 0 {
			parts := []string{}
			for _, id := range ids {
				parts = append(parts, itoa(id))
			}
			q += ` AND id IN (` + strings.Join(parts, ",") + `)`
		}
		src, err := c.All(q + ` ORDER BY id`)
		if err != nil {
			return err
		}
		if len(src) == 0 {
			return bad("No items to send")
		}
		out := []M{}
		for _, slug := range plusVStrs(b["targets"]) {
			if slug == from || !c.a.db.LocationExists(c.Ctx, slug) {
				continue
			}
			var updated, added int
			err := c.a.db.In(c.Ctx, slug, func(tx *store.Tx) error {
				updated, added = 0, 0
				c2 := &C{a: c.a, W: newBuf(), R: c.R, Tx: tx, Ctx: c.Ctx, U: c.U}
				for _, it := range src {
					t, err := c2.One(`SELECT * FROM menu_items WHERE lower(name) = lower(?) ORDER BY active DESC, id LIMIT 1`, it["name"])
					if err != nil {
						return err
					}
					if t != nil {
						sets, vals := []string{}, []any{}
						if truthy(b["prices"]) {
							sets, vals = append(sets, "price_cents = ?"), append(vals, it["price_cents"])
						}
						if truthy(b["details"]) {
							sets = append(sets, "category = ?", "description = ?", "allergens = ?", "diet = ?", "i18n = ?", "color = ?")
							vals = append(vals, it["category"], it["description"], it["allergens"], it["diet"], it["i18n"], it["color"])
						}
						if truthy(b["availability"]) {
							sets = append(sets, "active = ?", "guest_orderable = ?")
							vals = append(vals, it["active"], it["guest_orderable"])
						}
						if len(sets) > 0 {
							if _, err := c2.Run(`UPDATE menu_items SET `+strings.Join(sets, ", ")+` WHERE id = ?`, append(vals, t["id"])...); err != nil {
								return err
							}
							updated++
						}
					} else if truthy(b["addMissing"]) {
						if _, err := c2.Run(`INSERT INTO menu_items (name, category, price_cents, color, active, guest_orderable, sort, description, allergens, diet, i18n) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
							it["name"], it["category"], it["price_cents"], it["color"], 1, it["guest_orderable"], it["sort"], it["description"], it["allergens"], it["diet"], it["i18n"]); err != nil {
							return err
						}
						added++
					}
				}
				if err := c2.Audit("menu.sync_in", fmt.Sprintf("from %s: %d updated, %d added", from, updated, added)); err != nil {
					return err
				}
				c2.Notify("menu")
				return nil
			})
			if err != nil {
				return err
			}
			out = append(out, M{"slug": slug, "updated": updated, "added": added})
		}
		parts := []string{}
		for _, x := range out {
			parts = append(parts, fmt.Sprintf("%s: %d updated, %d added", x["slug"], x["updated"], x["added"]))
		}
		if err := c.Audit("menu.sync_out", strings.Join(parts, "; ")); err != nil {
			return err
		}
		return c.JSON(M{"results": out, "locations": c.extrasSlugs()})
	})
}
