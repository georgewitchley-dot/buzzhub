package server

// Port of refundstuck.js: stuck refunds. A refund sent to Stripe, Square or PayPal (refund_attempts, payments.go) is
// stuck when its attempt is still 'pending' more than 2 minutes after it was last sent, or it failed with no clear answer
// (unsure = 1) and nothing was tried for that payment since.
// GET /refunds/stuck (owners and managers): {stuck: [{id, ref, what, amountCents, provider, since, minutes, unsure,
// error}], count, text}. POST /refunds/stuck/:id/resolve {outcome: refunded | not_refunded, note?} (owners): 'refunded'
// marks the attempt done and records the refund the way a successful one would have (a catering refund row when that
// much is left to refund, a booking deposit marked refunded); 'not_refunded' marks it failed with a clear answer, so the
// next try gets a new idempotency key. Audited refund.resolve. While any refund is stuck it shows in Needs you.

import (
	"fmt"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerRefundStuck) }

var refundStuckWhere = `((a.status = 'pending' AND a.updated_at < datetime('now', '-` + fmt.Sprint(paymentsRefundStaleMinutes) + ` minutes'))
  OR (a.status = 'failed' AND a.unsure = 1 AND a.id = (SELECT MAX(b.id) FROM refund_attempts b WHERE b.ref = a.ref)))`

type refundFor struct {
	kind, what string
	row        M
}

// refundStuckFor says what the refunded payment was for, with the row to record a confirmed refund on.
func (c *C) refundStuckFor(ref string) (refundFor, error) {
	r, err := c.One(`SELECT hp.id, hp.hold_id, hp.amount_cents, h.name, (SELECT MIN(x.id) FROM catering_hold_payments x WHERE x.hold_id = hp.hold_id) first_id
    FROM catering_hold_payments hp JOIN payments p ON p.id = hp.payment_id JOIN catering_holds h ON h.id = hp.hold_id WHERE p.refund_ref = ? ORDER BY hp.id LIMIT 1`, ref)
	if err != nil {
		return refundFor{}, err
	}
	if r != nil {
		w := "payment"
		if i64(r["id"]) == i64(r["first_id"]) {
			w = "deposit"
		}
		return refundFor{"catering", "Catering " + w + " for " + str(r["name"]), r}, nil
	}
	if r, err = c.One(`SELECT t.id, e.title FROM tickets t JOIN payments p ON p.id = t.payment_id LEFT JOIN events e ON e.id = t.event_id WHERE p.refund_ref = ? ORDER BY t.id LIMIT 1`, ref); err != nil {
		return refundFor{}, err
	}
	if r != nil {
		w := fmt.Sprintf("Ticket #%d", i64(r["id"]))
		if t := str(r["title"]); t != "" {
			w += " for " + t
		}
		return refundFor{"ticket", w, r}, nil
	}
	if r, err = c.One(`SELECT id, start_local FROM bookings WHERE deposit_pi = ? ORDER BY id LIMIT 1`, ref); err != nil {
		return refundFor{}, err
	}
	if r != nil {
		return refundFor{"booking", "Booking deposit for " + str(r["start_local"]), r}, nil
	}
	d, err := c.Val(`SELECT descr FROM payments WHERE refund_ref = ? AND descr IS NOT NULL AND descr <> '' ORDER BY id LIMIT 1`, ref)
	if err != nil {
		return refundFor{}, err
	}
	if d != nil {
		return refundFor{"other", str(d), nil}, nil
	}
	return refundFor{"other", "Card payment", nil}, nil
}

func (c *C) refundsStuck() (M, error) {
	rows, err := c.All(`SELECT a.* FROM refund_attempts a WHERE ` + refundStuckWhere + ` ORDER BY a.updated_at, a.id`)
	if err != nil {
		return nil, err
	}
	stuck := []M{}
	for _, a := range rows {
		ref := str(a["ref"])
		pf, err := c.refundStuckFor(ref)
		if err != nil {
			return nil, err
		}
		prov, _, _ := strings.Cut(ref, ":")
		if prov != "stripe" && prov != "square" && prov != "paypal" {
			prov = ""
		}
		since := str(a["updated_at"])
		minutes := int64(0)
		if t, e := time.Parse("2006-01-02 15:04:05", since); e == nil {
			if m := int64(time.Since(t) / time.Minute); m > 0 {
				minutes = m
			}
		}
		var errV any
		if a["error"] != nil {
			errV = str(a["error"])
		}
		stuck = append(stuck, M{"id": i64(a["id"]), "ref": ref, "what": pf.what, "amountCents": i64(a["amount_cents"]), "provider": prov, "since": since,
			"minutes": minutes, "unsure": i64(a["unsure"]) == 1, "error": errV})
	}
	n := len(stuck)
	text := "No refunds are stuck."
	switch {
	case n == 1:
		text = "1 refund has no clear answer from the card company yet. Check it in the provider's dashboard before trying again."
	case n > 1:
		text = fmt.Sprintf("%d refunds have no clear answer from the card company yet. Check them in the provider's dashboard before trying again.", n)
	}
	return M{"stuck": stuck, "count": n, "text": text}, nil
}

func (a *App) registerRefundStuck(rt *router) {
	rt.staff("GET /refunds/stuck", "manager", func(c *C) error {
		v, err := c.refundsStuck()
		if err != nil {
			return err
		}
		return c.JSON(v)
	})
	rt.staff("POST /refunds/stuck/{id}/resolve", "owner", func(c *C) error {
		b, err := c.Body(valid.Ordered("outcome", valid.Enum("refunded", "not_refunded"), "note", valid.String().Max(300).Default("")))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		a, err := c.One(`SELECT * FROM refund_attempts WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if a == nil {
			return notFound("Not found")
		}
		ok, err := c.Val(`SELECT 1 FROM refund_attempts a WHERE a.id = ? AND `+refundStuckWhere, id)
		if err != nil {
			return err
		}
		if ok == nil {
			if str(a["status"]) == "pending" {
				return conflict("This refund is still going. Wait a couple of minutes.")
			}
			return conflict("This refund already has an answer.")
		}
		outcome := str(b["outcome"])
		note := strings.TrimSpace(str(b["note"]))
		ref := str(a["ref"])
		amount := i64(a["amount_cents"])
		pf, err := c.refundStuckFor(ref)
		if err != nil {
			return err
		}
		prov, _, _ := strings.Cut(ref, ":")
		recorded := false
		var message string
		if outcome == "not_refunded" {
			if _, err := c.Run(`UPDATE refund_attempts SET status = 'failed', unsure = 0, error = 'Checked: not refunded', updated_at = datetime('now') WHERE id = ?`, id); err != nil {
				return err
			}
			message = fmt.Sprintf("Marked as not refunded. You can try the %s refund again.", watchMoney(amount))
		} else {
			if _, err := c.Run(`UPDATE refund_attempts SET status = 'done', error = NULL, updated_at = datetime('now') WHERE id = ?`, id); err != nil {
				return err
			}
			switch pf.kind {
			case "catering":
				done, err := c.Val(`SELECT COALESCE(SUM(amount_cents), 0) c FROM catering_hold_refunds WHERE payment_id = ?`, pf.row["id"])
				if err != nil {
					return err
				}
				if i64(pf.row["amount_cents"])-i64(done) >= amount {
					how := "card"
					if prov == "paypal" {
						how = "paypal"
					}
					reason := note
					if reason == "" {
						reason = "Checked with the card company after no clear answer"
					}
					if _, err := c.Run(`INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, reason, how, refunded_on, user_id) VALUES (?,?,?,?,?,?,?)`,
						pf.row["hold_id"], pf.row["id"], amount, reason, how, opsToday(c), c.U.ID); err != nil {
						return err
					}
					recorded = true
				}
			case "booking":
				r, err := c.Run(`UPDATE bookings SET deposit_status = 'refunded' WHERE id = ? AND deposit_status IN ('paid', 'refund_due')`, pf.row["id"])
				if err != nil {
					return err
				}
				recorded = r.Changes > 0
			}
			if recorded {
				message = fmt.Sprintf("Marked as refunded. The %s refund is recorded for %s.", watchMoney(amount), pf.what)
			} else {
				message = "Marked as refunded. Nothing else to record for " + pf.what + "."
			}
		}
		word := "refunded"
		if outcome != "refunded" {
			word = "not refunded"
		}
		detail := fmt.Sprintf("%s: %s %s, checked with the card company", pf.what, watchMoney(amount), word)
		if note != "" {
			detail += ": " + note
		}
		if err := c.Audit("refund.resolve", detail); err != nil {
			return err
		}
		c.Notify("payments")
		if pf.kind == "catering" {
			c.Notify("menu")
		}
		v, err := c.refundsStuck()
		if err != nil {
			return err
		}
		v["ok"], v["outcome"], v["recorded"], v["message"] = true, outcome, recorded, message
		return c.JSON(v)
	})
}
