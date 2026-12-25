package server

import (
	"crypto/rand"
	"fmt"
	"math/big"
	"regexp"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of growth.js: loyalty rewards and post-visit feedback. The smart wait-time model of
// growth.js lives in guests.go (c.estimate, c.waitModel, c.waitModelInfo).

func init() { modules = append(modules, (*App).registerGrowth) }

var (
	growthDigitsRE  = regexp.MustCompile(`\D`)
	growthCodeRE    = regexp.MustCompile(`^\d{6}$`)
	growthFbTokenRE = regexp.MustCompile(`^[A-Za-z0-9_-]{20,30}$`)
)

// growthNewCode is crypto.randomInt(100000, 999999).
func growthNewCode() string {
	n, _ := rand.Int(rand.Reader, big.NewInt(899999))
	return itoa(n.Int64() + 100000)
}

// growthSlice16 is String.prototype.slice(0, n) (by UTF-16 code units, close enough with runes).
func growthSlice(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

// growthNow is the Node now(): UTC "YYYY-MM-DD HH:MM:SS".
func growthNow() string { return time.Now().UTC().Format("2006-01-02 15:04:05") }

// growthCountVisit is h.countVisit: count a finished visit and hand out a reward at the target.
func (c *C) growthCountVisit(customerID any) error {
	if !truthy(customerID) {
		return nil
	}
	s := c.S()
	if _, err := c.Run(`UPDATE customers SET visits = visits + 1 WHERE id = ?`, customerID); err != nil {
		return err
	}
	cu, err := c.One(`SELECT id, name, visits FROM customers WHERE id = ?`, customerID)
	if err != nil || cu == nil {
		return err
	}
	every := i64(num(s["loyalty_visits"]))
	if s["loyalty_enabled"] != "1" || every == 0 || i64(cu["visits"])%every != 0 {
		return nil
	}
	code := growthNewCode()
	if _, err := c.Run(`INSERT INTO rewards (customer_id, title, code) VALUES (?, ?, ?)`, cu["id"], s["loyalty_reward"], code); err != nil {
		return err
	}
	if err := c.AuditAs(nil, "loyalty.earned", fmt.Sprintf("%s: %s (visit %d)", str(cu["name"]), s["loyalty_reward"], i64(cu["visits"])), ""); err != nil {
		return err
	}
	c.a.pushToCustomer(c.Ctx, c.Tx, i64(cu["id"]), M{"title": s["business_name"] + ": you earned a reward",
		"body": fmt.Sprintf("Thanks for %d visits! %s is yours next time. Open your account to show it.", i64(cu["visits"]), s["loyalty_reward"]), "tag": "reward", "url": "/account"})
	c.Notify("customers")
	return nil
}

// growthScheduleFeedback is h.scheduleFeedback: queue the "how was your visit?" message.
func (c *C) growthScheduleFeedback(guestID any) error {
	s := c.S()
	if s["feedback_enabled"] != "1" {
		return nil
	}
	g, err := c.One(`SELECT * FROM guests WHERE id = ?`, guestID)
	if err != nil || g == nil {
		return err
	}
	delay := f64(num(s["feedback_delay_minutes"]))
	if delay == 0 {
		delay = 60
	}
	at := time.Now().UTC().Add(time.Duration(delay * float64(time.Minute))).Format("2006-01-02 15:04:05")
	_, err = c.Run(`INSERT OR IGNORE INTO feedback (guest_id, customer_id, token, send_after) VALUES (?, ?, ?, ?)`, g["id"], orNil(g["customer_id"]), newToken(16), at)
	return err
}

func (c *C) growthFbByToken(t string) (store.Row, error) {
	if !growthFbTokenRE.MatchString(t) {
		return nil, nil
	}
	return c.One(`SELECT f.*, g.name FROM feedback f JOIN guests g ON g.id = f.guest_id WHERE f.token = ?`, t)
}

func (a *App) registerGrowth(rt *router) {
	a.G["countVisit"] = func(c *C, args ...any) (any, error) {
		if len(args) == 0 {
			return nil, nil
		}
		return nil, c.growthCountVisit(args[0])
	}
	a.G["scheduleFeedback"] = func(c *C, args ...any) (any, error) {
		if len(args) == 0 {
			return nil, nil
		}
		return nil, c.growthScheduleFeedback(args[0])
	}

	/* ================= Loyalty ================= */
	rt.pub("GET /api/c/loyalty", func(c *C) error {
		cu, err := c.requireCustomer()
		if err != nil {
			return err
		}
		s := c.S()
		row, err := c.Get(`SELECT visits FROM customers WHERE id = ?`, cu.ID)
		if err != nil {
			return err
		}
		every := i64(num(s["loyalty_visits"]))
		var toNext any
		if every != 0 {
			toNext = every - i64(row["visits"])%every
		}
		rewards, err := c.All(`SELECT id, title, code, created_at FROM rewards WHERE customer_id = ? AND status = 'active' ORDER BY id`, cu.ID)
		if err != nil {
			return err
		}
		return c.JSON(M{"enabled": s["loyalty_enabled"] == "1", "visits": row["visits"], "every": every, "reward": s["loyalty_reward"], "toNext": toNext, "rewards": rewards})
	})

	rt.staff("GET /rewards/lookup", "staff", func(c *C) error {
		code := growthDigitsRE.ReplaceAllString(c.Q("code"), "")
		var r store.Row
		if growthCodeRE.MatchString(code) {
			var err error
			if r, err = c.One(`SELECT r.*, c.name FROM rewards r JOIN customers c ON c.id = r.customer_id WHERE r.code = ? AND r.status = 'active'`, code); err != nil {
				return err
			}
		}
		if r == nil {
			return notFound("No active reward with that code")
		}
		return c.JSON(M{"id": r["id"], "title": r["title"], "name": r["name"], "created_at": r["created_at"]})
	})
	rt.staff("GET /customers/{id}/rewards", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		rows, err := c.All(`SELECT id, title, code, created_at FROM rewards WHERE customer_id = ? AND status = 'active' ORDER BY id`, id)
		if err != nil {
			return err
		}
		return c.JSON(rows)
	})
	rt.staff("POST /rewards/{id}/redeem", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.One(`SELECT r.*, c.name FROM rewards r JOIN customers c ON c.id = r.customer_id WHERE r.id = ? AND r.status = 'active'`, id)
		if err != nil {
			return err
		}
		if r == nil {
			return conflict("That reward was already used")
		}
		if _, err := c.Run(`UPDATE rewards SET status = 'redeemed', redeemed_at = ?, redeemed_by = ? WHERE id = ?`, growthNow(), c.U.ID, r["id"]); err != nil {
			return err
		}
		if err := c.Audit("loyalty.redeem", str(r["name"])+": "+str(r["title"])); err != nil {
			return err
		}
		c.Notify("guests")
		c.Notify("customers")
		return c.JSON(M{"ok": true, "title": r["title"], "name": r["name"]})
	})

	/* ================= Feedback after the visit ================= */
	a.every("feedback", time.Minute, func(c *C) error {
		s := c.S()
		if s["feedback_enabled"] != "1" {
			return nil
		}
		due, err := c.All(`SELECT f.*, g.email, g.notify_email, g.name FROM feedback f JOIN guests g ON g.id = f.guest_id WHERE f.sent_at IS NULL AND f.send_after <= datetime('now') AND f.send_after > datetime('now','-1 day') LIMIT 20`)
		if err != nil {
			return err
		}
		for _, f := range due {
			if _, err := c.Run(`UPDATE feedback SET sent_at = ? WHERE id = ?`, growthNow(), f["id"]); err != nil {
				return err
			}
			body := fmt.Sprintf("Thanks for coming in, %s. How was everything? It takes 10 seconds.", growthSplitFirst(str(f["name"])))
			c.a.pushToGuest(c.Ctx, c.Tx, i64(f["guest_id"]), M{"title": s["business_name"], "body": body, "tag": "feedback", "url": "/f/" + str(f["token"])})
			if truthy(f["email"]) && emailEnabled() {
				_, _ = emailGuest(str(f["email"]), emailMsg{Kind: "visit-feedback", Slug: c.Slug(), BusinessName: s["business_name"], Subject: "How was your visit?", Message: body, Link: c.a.cfg.PublicURL + "/f/" + str(f["token"]), Accent: s["accent"]})
			}
		}
		return nil
	})

	rt.pub("GET /api/f/{token}", func(c *C) error {
		f, err := c.growthFbByToken(c.Param("token"))
		if err != nil {
			return err
		}
		if f == nil {
			return notFound("This link is not valid.")
		}
		s := c.S()
		var dishes any = []any{}
		if s["dish_ratings"] != "0" && c.Has("feedbackDishes") {
			d, err := c.G("feedbackDishes", f)
			if err != nil {
				return err
			}
			if d != nil {
				dishes = d
			}
		}
		threshold := num(s["feedback_review_threshold"])
		if !truthy(threshold) {
			threshold = int64(4)
		}
		return c.JSON(M{"name": growthSplitFirst(str(f["name"])), "rating": f["rating"], "done": f["responded_at"] != nil,
			"business":  M{"name": s["business_name"], "accent": s["accent"], "logo": c.logoURL()},
			"reviewUrl": orNil(s["review_url"]), "threshold": threshold, "dishes": dishes})
	}, a.publicLim())

	rt.pub("POST /api/f/{token}", func(c *C) error {
		f, err := c.growthFbByToken(c.Param("token"))
		if err != nil {
			return err
		}
		if f == nil {
			return notFound("This link is not valid.")
		}
		if f["responded_at"] != nil && time.Since(parseTS(str(f["responded_at"]))) > time.Hour {
			return conflict("Thanks, we already have your feedback.")
		}
		b, err := c.Body(valid.Ordered(
			"rating", valid.Int().Min(1).Max(5),
			"comment", valid.String().Trim().Max(600).Optional(),
			"dishes", valid.Array(valid.Ordered("name", valid.String().Max(80), "liked", valid.Int().Min(0).Max(1))).Max(20).Optional(),
		))
		if err != nil {
			return err
		}
		rating := i64(b["rating"])
		comment := str(b["comment"])
		if _, err := c.Run(`UPDATE feedback SET rating = ?, comment = ?, responded_at = ? WHERE id = ?`, rating, orNil(comment), growthNow(), f["id"]); err != nil {
			return err
		}
		if d, _ := b["dishes"].([]any); len(d) > 0 && c.S()["dish_ratings"] != "0" {
			if _, err := c.G("saveDishRatings", f, d); err != nil {
				return err
			}
		}
		detail := fmt.Sprintf("%s: %d/5", str(f["name"]), rating)
		if comment != "" {
			detail += " — " + growthSlice(comment, 80)
		}
		if err := c.AuditAs(nil, "feedback.received", detail, c.IP()); err != nil {
			return err
		}
		var recovery any
		if !truthy(f["rating"]) && c.Has("onLowRating") {
			if recovery, err = c.G("onLowRating", f, rating, b["comment"]); err != nil {
				return err
			}
		}
		rec := growthRecovery(recovery)
		if rating <= 2 && !truthy(f["rating"]) {
			msg := fmt.Sprintf("%s rated their visit %d/5", str(f["name"]), rating)
			if comment != "" {
				msg += `: "` + growthSlice(comment, 120) + `"`
			}
			if rec != nil {
				msg += ". An apology offer was sent automatically."
			}
			c.alertOwners(c.S()["business_name"]+": unhappy guest", msg, "feedback")
		}
		c.Notify("feedback")
		var out any
		if rec != nil {
			out = M{"code": rec["code"], "text": rec["text"]}
		}
		return c.JSON(M{"ok": true, "recovery": out})
	}, a.publicLim())

	rt.pub("POST /api/f/{token}/review", func(c *C) error {
		f, err := c.growthFbByToken(c.Param("token"))
		if err != nil {
			return err
		}
		if f != nil {
			if _, err := c.Run(`UPDATE feedback SET review_clicked = 1 WHERE id = ?`, f["id"]); err != nil {
				return err
			}
		}
		return c.OK()
	}, a.publicLim())

	rt.staff("GET /feedback", "manager", func(c *C) error {
		rows, err := c.All(`SELECT f.rating, f.comment, f.responded_at, f.review_clicked, g.name, g.party_size, t.label table_label
			FROM feedback f JOIN guests g ON g.id = f.guest_id LEFT JOIN tables t ON t.id = g.table_id WHERE f.responded_at IS NOT NULL ORDER BY f.responded_at DESC LIMIT 200`)
		if err != nil {
			return err
		}
		stats, err := c.Get(`SELECT COUNT(*) sent, SUM(responded_at IS NOT NULL) answered, AVG(rating) avg, SUM(review_clicked) reviews,
			AVG(CASE WHEN responded_at > datetime('now','-7 days') THEN rating END) avg7 FROM feedback WHERE sent_at IS NOT NULL`)
		if err != nil {
			return err
		}
		dist, err := c.All(`SELECT rating, COUNT(*) c FROM feedback WHERE rating IS NOT NULL GROUP BY rating`)
		if err != nil {
			return err
		}
		dm := M{}
		for _, d := range dist {
			dm[str(d["rating"])] = d["c"]
		}
		return c.JSON(M{"rows": rows, "stats": stats, "dist": dm, "wait": c.waitModelInfo()})
	})
}

// growthSplitFirst is name.split(' ')[0].
func growthSplitFirst(n string) string {
	for i := 0; i < len(n); i++ {
		if n[i] == ' ' {
			return n[:i]
		}
	}
	return n
}

// growthRecovery reads the {code, text} answer of the onLowRating hook (nil when none was made).
func growthRecovery(v any) map[string]any {
	switch x := v.(type) {
	case map[string]any:
		if len(x) == 0 {
			return nil
		}
		return x
	case nil:
		return nil
	}
	return nil
}
