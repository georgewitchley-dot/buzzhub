package server

// Port of server/src/locations.js routes: list, add, switch between and see every location.
// (Picking the location per request and per socket is already done in server.go / realtime.go.)
// Each location is a Postgres schema; public.locations lists the extra ones.

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerLocations) }

// locationsAllSlugs is db.js allSlugs(): main first, then public.locations by created_at.
func (a *App) locationsAllSlugs(ctx context.Context, tx *store.Tx) ([]string, error) {
	out := []string{"main"}
	rows, err := tx.All(ctx, `SELECT slug FROM public.locations ORDER BY created_at, slug`)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		if s := str(r["slug"]); s != "main" {
			out = append(out, s)
		}
	}
	return out, nil
}

// locationsIn runs fn for another location in its own transaction (the current one uses c).
func (c *C) locationsIn(slug string, fn func(lc *C) error) error {
	if slug == c.Slug() {
		return fn(c)
	}
	return c.a.db.In(c.Ctx, slug, func(tx *store.Tx) error {
		return fn(&C{a: c.a, W: newBuf(), R: c.R, Tx: tx, Ctx: c.Ctx})
	})
}

// locationsSwitchSchema points the request's own transaction at another location's schema, so a
// new location is filled in the same transaction that registers it (all or nothing).
func (c *C) locationsSwitchSchema(slug, tz string) error {
	_, err := c.Tx.Exec(c.Ctx, `SELECT set_config('search_path', $1, true), set_config('buzzhub.tz', $2, true)`, store.SchemaFor(slug)+", public", tz)
	return err
}

var locationsFold = func() map[rune]string {
	m := map[rune]string{}
	add := func(base string, chars string) {
		for _, r := range chars {
			m[r] = base
		}
	}
	add("a", "àáâãäåāăą")
	add("A", "ÀÁÂÃÄÅĀĂĄ")
	add("c", "çćĉċč")
	add("C", "ÇĆĈĊČ")
	add("d", "ď")
	add("D", "Ď")
	add("e", "èéêëēĕėęě")
	add("E", "ÈÉÊËĒĔĖĘĚ")
	add("g", "ĝğġģ")
	add("G", "ĜĞĠĢ")
	add("h", "ĥ")
	add("H", "Ĥ")
	add("i", "ìíîïĩīĭįı")
	add("I", "ÌÍÎÏĨĪĬĮİ")
	add("j", "ĵ")
	add("J", "Ĵ")
	add("k", "ķ")
	add("K", "Ķ")
	add("l", "ĺļľ")
	add("L", "ĹĻĽ")
	add("n", "ñńņňǹ")
	add("N", "ÑŃŅŇǸ")
	add("o", "òóôõöōŏőơ")
	add("O", "ÒÓÔÕÖŌŎŐƠ")
	add("r", "ŕŗř")
	add("R", "ŔŖŘ")
	add("s", "śŝşšș")
	add("S", "ŚŜŞŠȘ")
	add("t", "ţťț")
	add("T", "ŢŤȚ")
	add("u", "ùúûüũūŭůűųư")
	add("U", "ÙÚÛÜŨŪŬŮŰŲƯ")
	add("w", "ŵ")
	add("W", "Ŵ")
	add("y", "ýÿŷ")
	add("Y", "ÝŸŶ")
	add("z", "źżž")
	add("Z", "ŹŻŽ")
	m['ﬁ'], m['ﬂ'], m['ﬀ'] = "fi", "fl", "ff"
	return m
}()

var (
	locationsNonWord = regexp.MustCompile(`[^A-Za-z0-9_\s-]`)
	locationsSpace   = regexp.MustCompile(`[\s_]+`)
	locationsDashes  = regexp.MustCompile(`-+`)
)

// locationsSlugify is locations.js slugify (NFKD + strip marks, approximated with a fold table).
func locationsSlugify(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		if f, ok := locationsFold[r]; ok {
			b.WriteString(strings.ToLower(f))
		} else {
			b.WriteRune(r)
		}
	}
	s := locationsNonWord.ReplaceAllString(b.String(), "")
	s = strings.TrimSpace(s)
	s = locationsSpace.ReplaceAllString(s, "-")
	s = locationsDashes.ReplaceAllString(s, "-")
	if len(s) > 24 {
		s = s[:24]
	}
	if s == "" {
		return "location"
	}
	return s
}

func (c *C) locationsHubKey(uid int64) (string, error) {
	v, err := c.Val(`SELECT hub_key FROM users WHERE id = ?`, uid)
	if err != nil {
		return "", err
	}
	if k := str(v); k != "" {
		return k, nil
	}
	k := newToken(12)
	_, err = c.Run(`UPDATE users SET hub_key = ? WHERE id = ?`, k, uid)
	return k, err
}

type locationsMine struct {
	slug, role, name string
	userID           int64
}

// locationsMy: locations where this person (same hub key) is a manager or owner.
func (c *C) locationsMy(key string) ([]locationsMine, error) {
	slugs, err := c.a.locationsAllSlugs(c.Ctx, c.Tx)
	if err != nil {
		return nil, err
	}
	var out []locationsMine
	for _, slug := range slugs {
		err := c.locationsIn(slug, func(lc *C) error {
			u, err := lc.One(`SELECT id, role FROM users WHERE hub_key = ? AND active = 1 ORDER BY id LIMIT 1`, key)
			if err != nil || u == nil {
				return err
			}
			if auth.RoleRank[str(u["role"])] >= auth.RoleRank["manager"] {
				out = append(out, locationsMine{slug: slug, userID: i64(u["id"]), role: str(u["role"]), name: lc.S()["business_name"]})
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (c *C) locationsSnapshot() (M, error) {
	s := c.S()
	waiting, err := c.N(`SELECT COUNT(*) c FROM guests WHERE kind='table' AND status IN ('waiting','buzzed','acknowledged')`)
	if err != nil {
		return nil, err
	}
	sales, err := c.Get(`SELECT COALESCE(SUM(total_cents),0) t, COUNT(*) n FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND localdate(paid_at) = localtoday()`)
	if err != nil {
		return nil, err
	}
	open, err := c.N(`SELECT COUNT(*) c FROM orders WHERE status IN ('open','sent','ready','held')`)
	if err != nil {
		return nil, err
	}
	tables, err := c.Get(`SELECT COUNT(*) total, SUM(CASE WHEN status='seated' THEN 1 ELSE 0 END) seated FROM tables`)
	if err != nil {
		return nil, err
	}
	clock, err := c.N(`SELECT COUNT(*) c FROM shifts WHERE clock_out IS NULL`)
	if err != nil {
		return nil, err
	}
	rating, err := c.Val(`SELECT AVG(rating) a FROM feedback WHERE responded_at > datetime('now','-7 days')`)
	if err != nil {
		return nil, err
	}
	bookings, err := c.N(`SELECT COUNT(*) c FROM bookings WHERE substr(start_local,1,10) = ? AND status IN ('booked','checked_in')`, c.teamToday())
	if err != nil {
		return nil, err
	}
	var r7 any
	if truthy(rating) {
		r7 = teamR(f64(rating), 10)
	}
	return M{"name": s["business_name"], "type": s["business_type"], "currency": s["currency"], "accent": s["accent"], "waiting": waiting, "salesCents": sales["t"], "orders": sales["n"],
		"openOrders": open, "seated": i64(tables["seated"]), "tables": tables["total"], "onClock": clock, "rating7": r7, "bookingsToday": bookings}, nil
}

func (a *App) registerLocations(rt *router) {
	rt.pub("GET /api/public/locations", func(c *C) error {
		slugs, err := a.locationsAllSlugs(c.Ctx, c.Tx)
		if err != nil {
			return err
		}
		list := []M{}
		if len(slugs) > 1 {
			for _, slug := range slugs {
				if err := c.locationsIn(slug, func(lc *C) error {
					list = append(list, M{"slug": slug, "name": lc.S()["business_name"]})
					return nil
				}); err != nil {
					return err
				}
			}
		}
		return c.JSON(M{"current": c.Slug(), "locations": list})
	})

	rt.staff("GET /locations", "manager", func(c *C) error {
		key, err := c.locationsHubKey(c.U.ID)
		if err != nil {
			return err
		}
		mine, err := c.locationsMy(key)
		if err != nil {
			return err
		}
		list := []M{}
		for _, l := range mine {
			err := c.locationsIn(l.slug, func(lc *C) error {
				snap, err := lc.locationsSnapshot()
				if err != nil {
					return err
				}
				m := M{"slug": l.slug, "name": l.name, "role": l.role}
				for k, v := range snap {
					m[k] = v
				}
				list = append(list, m)
				return nil
			})
			if err != nil {
				return err
			}
		}
		return c.JSON(M{"current": c.Slug(), "canAdd": c.U.Role == "owner", "locations": list})
	})

	rt.staff("POST /locations", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered(
			"name", valid.String().Trim().Min(1).Max(60),
			"type", valid.Enum("restaurant", "cafe", "service"),
			"copyMenu", valid.Bool().Optional(),
			"copyTeam", valid.Bool().Optional(),
			"copyBrand", valid.Bool().Optional(),
		))
		if err != nil {
			return err
		}
		name, typ := str(b["name"]), str(b["type"])
		copyMenu, copyTeam, copyBrand := b["copyMenu"] == true, b["copyTeam"] == true, b["copyBrand"] == true
		base := locationsSlugify(name)
		slug := base
		for n := 2; ; n++ {
			taken, err := c.N(`SELECT COUNT(*) FROM public.locations WHERE slug = ?`, slug)
			if err != nil {
				return err
			}
			if taken == 0 && slug != "main" && store.SlugRE.MatchString(slug) {
				break
			}
			if n > 200 { // Node would loop forever on names like "-x"
				base = "location"
			}
			b20 := base
			if len(b20) > 20 {
				b20 = b20[:20]
			}
			slug = fmt.Sprintf("%s-%d", b20, n)
		}
		from := c.S()
		key, err := c.locationsHubKey(c.U.ID)
		if err != nil {
			return err
		}
		var users []store.Row
		if copyTeam {
			users, err = c.All(`SELECT * FROM users WHERE active = 1 ORDER BY id`)
		} else {
			users, err = c.All(`SELECT * FROM users WHERE active = 1 AND id = ? ORDER BY id`, c.U.ID)
		}
		if err != nil {
			return err
		}
		for _, u := range users {
			if i64(u["id"]) == c.U.ID {
				u["hub_key"] = key
			} else if !truthy(u["hub_key"]) {
				u["hub_key"] = newToken(12)
				if _, err := c.Run(`UPDATE users SET hub_key = ? WHERE id = ?`, u["hub_key"], u["id"]); err != nil {
					return err
				}
			}
		}
		var menu []store.Row
		if copyMenu {
			if menu, err = c.All(`SELECT * FROM menu_items ORDER BY id`); err != nil {
				return err
			}
		}
		hasLogo := false
		if copyBrand {
			n, err := c.N(`SELECT COUNT(*) FROM assets WHERE key = 'logo'`)
			if err != nil {
				return err
			}
			hasLogo = n > 0
		}
		// the new location's schema and tables (its own committed transaction; harmless if this request fails)
		if err := a.db.Migrate(c.Ctx, slug); err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO public.locations (slug, name) VALUES (?, ?)`, slug, name); err != nil {
			return err
		}
		srcSchema := pgx.Identifier{store.SchemaFor(c.Slug()), "assets"}.Sanitize()
		if err := c.locationsSwitchSchema(slug, from["timezone"]); err != nil {
			return err
		}
		lc := &C{a: a, W: newBuf(), R: c.R, Tx: &store.Tx{Tx: c.Tx.Tx, Slug: slug}, Ctx: c.Ctx}
		err = func() error {
			unit := map[string]string{"restaurant": "Table", "cafe": "Order", "service": "Appointment"}[typ]
			flag := func(v bool) string {
				if v {
					return "1"
				}
				return "0"
			}
			accent, review := "#ffb020", ""
			if copyBrand {
				accent, review = from["accent"], from["review_url"]
			}
			if err := lc.Tx.SetSettings(c.Ctx, map[string]string{"business_name": name, "business_type": typ, "unit_label": unit, "timezone": from["timezone"], "currency": from["currency"], "tax_rate": from["tax_rate"],
				"accent": accent, "booking_enabled": flag(typ == "service"), "preorder_enabled": flag(typ != "service"), "review_url": review}); err != nil {
				return err
			}
			for _, u := range users {
				if _, err := lc.Run(`INSERT INTO users (name, role, pin_hash, hub_key, totp_secret, totp_enabled, hourly_cents) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					u["name"], u["role"], u["pin_hash"], u["hub_key"], u["totp_secret"], u["totp_enabled"], i64(u["hourly_cents"])); err != nil {
					return err
				}
			}
			for _, m := range menu {
				if _, err := lc.Run(`INSERT INTO menu_items (name, category, price_cents, color, active, sort, guest_orderable) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					m["name"], m["category"], m["price_cents"], m["color"], m["active"], m["sort"], m["guest_orderable"]); err != nil {
					return err
				}
			}
			if hasLogo {
				if _, err := lc.Tx.Exec(c.Ctx, `INSERT INTO assets (key, mime, data) SELECT key, mime, data FROM `+srcSchema+` WHERE key = 'logo'`); err != nil {
					return err
				}
				if err := lc.Tx.SetSettings(c.Ctx, map[string]string{"logo_version": fmt.Sprint(time.Now().UnixMilli())}); err != nil {
					return err
				}
			}
			if err := lc.seedDemoData(typ); err != nil {
				return err
			}
			by := c.U.Name
			return lc.Tx.Audit(c.Ctx, nil, &by, "location.created", "from "+from["business_name"], c.IP())
		}()
		if err != nil {
			return err
		}
		if err := c.locationsSwitchSchema(c.Slug(), from["timezone"]); err != nil {
			return err
		}
		extra := ""
		if copyTeam {
			extra += ", with team"
		}
		if copyMenu {
			extra += ", with menu"
		}
		if err := c.Audit("location.add", fmt.Sprintf("%s (%s)%s", name, slug, extra)); err != nil {
			return err
		}
		return c.JSON(M{"ok": true, "slug": slug})
	})

	rt.staff("POST /locations/switch", "manager", func(c *C) error {
		b, err := c.Body(valid.Object(map[string]valid.Schema{"slug": valid.String().Max(40)}))
		if err != nil {
			return err
		}
		slug := str(b["slug"])
		key, err := c.locationsHubKey(c.U.ID)
		if err != nil {
			return err
		}
		mine, err := c.locationsMy(key)
		if err != nil {
			return err
		}
		var target *locationsMine
		for i := range mine {
			if mine[i].slug == slug {
				target = &mine[i]
			}
		}
		if target == nil {
			return forbidden("You are not a manager or owner there")
		}
		err = c.locationsIn(slug, func(lc *C) error {
			u, err := lc.Get(`SELECT * FROM users WHERE id = ?`, target.userID)
			if err != nil {
				return err
			}
			if err := a.sess.Issue(c.W, slug, i64(u["id"]), i64(u["session_version"])); err != nil {
				return err
			}
			return lc.AuditAs(&auth.User{ID: i64(u["id"]), Name: str(u["name"]), Role: str(u["role"])}, "auth.switch_location", "from "+c.U.Name+"'s session", c.IP())
		})
		if err != nil {
			return err
		}
		http.SetCookie(c.W, &http.Cookie{Name: "bh_loc", Value: slug, Path: "/", HttpOnly: false, Secure: a.sess.Secure, SameSite: http.SameSiteStrictMode, MaxAge: 400 * 86400,
			Expires: time.Now().Add(400 * 24 * time.Hour)})
		return c.JSON(M{"ok": true, "slug": slug})
	})
}
