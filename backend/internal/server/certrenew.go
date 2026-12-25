package server

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of certrenew.js (round 57): staff send a photo of a renewed certificate from their phone. POST
// /me/certificates/renewal {certificateId or kind, expires, photo (a data URL, the same types and 1 MB limit as a
// certificate photo)}. Managers and owners get an alert (tag cert-renew-<id>) and see it in "Needs you" and on the
// Certificates page, with the photo. Approving it updates the certificate's expiry (or adds the certificate when there
// is none of that kind on file), marks it checked, makes the photo the certificate's photo and restarts its expiry
// reminders; rejecting it needs a reason, and the person is told either way.
// Round 58: the expiry reminders (deskCertReminderSweep) open the send form for that certificate
// (/certificates?renew=<id>), or say the renewal is waiting for a manager when one is.

func init() { modules = append(modules, (*App).registerCertRenew) }

func certrenewPhotoPath(id any) string {
	return fmt.Sprintf("/api/staff/certificates/renewals/%v/photo", id)
}

// certrenewPending is pendingRenewals(): renewals waiting for a manager, of people still on the team, oldest first.
func (c *C) certrenewPending() ([]store.Row, error) {
	return c.All(`SELECT r.*, u.name, c.expires old_expires FROM cert_renewals r JOIN users u ON u.id = r.user_id LEFT JOIN certificates c ON c.id = r.certificate_id
    WHERE r.status = 'pending' AND u.active = 1 ORDER BY r.id`)
}

func (a *App) registerCertRenew(rt *router) {
	// Round 58: send the certificate reminders that are due now (the "desk-alerts" job does this from 9 am) and see them.
	rt.staff("POST /certificates/reminders/check", "manager", func(c *C) error {
		sent, err := c.deskCertReminderSweep(c.deskToday())
		if err != nil {
			return err
		}
		return c.JSON(M{"count": len(sent), "sent": sent})
	})
	sendBody := valid.Ordered(
		"certificateId", valid.Int().Optional(),
		"kind", valid.String().Trim().Max(40).Optional(),
		"expires", valid.String().Refine(backbarValidDay, "Pick the new expiry date"),
		"photo", valid.String().MinMsg(1, "Add a photo of the renewed certificate").Max(1_400_000),
	)
	rt.staff("POST /me/certificates/renewal", "staff", func(c *C) error {
		b, err := c.Body(sendBody)
		if err != nil {
			return err
		}
		var cert store.Row
		kind := str(b["kind"])
		if truthy(b["certificateId"]) {
			if cert, err = c.One(`SELECT * FROM certificates WHERE id = ? AND user_id = ?`, i64(b["certificateId"]), c.U.ID); err != nil {
				return err
			}
			if cert == nil {
				return notFound("That certificate is not on file for you")
			}
			kind = str(cert["kind"])
		} else {
			if kind == "" {
				return bad("Pick which certificate you renewed")
			}
			if cert, err = c.One(`SELECT * FROM certificates WHERE user_id = ? AND kind = ? ORDER BY COALESCE(expires, '') DESC, id DESC LIMIT 1`, c.U.ID, kind); err != nil {
				return err
			}
		}
		expires := str(b["expires"])
		if expires <= c.deskToday() {
			return bad("The new expiry date has to be after today")
		}
		m := deskCertDataRE.FindStringSubmatch(str(b["photo"]))
		if m == nil {
			return bad("Upload a photo or a PDF")
		}
		buf, err := base64.StdEncoding.DecodeString(m[3])
		if err != nil {
			buf, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(m[3], "="))
		}
		if len(buf) > 1_000_000 {
			return bad("Max 1 MB")
		}
		dup, err := c.One(`SELECT 1 FROM cert_renewals WHERE user_id = ? AND kind = ? AND status = 'pending'`, c.U.ID, kind)
		if err != nil {
			return err
		}
		if dup != nil {
			return conflict(fmt.Sprintf("You already sent a renewed %s. A manager will look at it soon.", kind))
		}
		var certID any
		if cert != nil {
			certID = cert["id"]
		}
		res, err := c.Run(`INSERT INTO cert_renewals (user_id, certificate_id, kind, expires, mime) VALUES (?, ?, ?, ?, ?)`, c.U.ID, certID, kind, expires, m[1])
		if err != nil {
			return err
		}
		id := res.LastID
		if _, err := c.Run(`INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`, fmt.Sprintf("certrenew:%d", id), m[1], buf); err != nil {
			return err
		}
		if err := c.Audit("cert.renewal_send", fmt.Sprintf("%s, new expiry %s", kind, expires)); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"manager", "owner"}, M{"title": c.S()["business_name"] + ": renewed certificate",
			"body": fmt.Sprintf("%s sent a renewed %s, good until %s. Check it on the Certificates page.", c.U.Name, kind, expires), "tag": fmt.Sprintf("cert-renew-%d", id), "url": "/certificates"}, 0)
		c.Notify("certs")
		return c.JSON(M{"id": id, "kind": kind, "text": "Sent. A manager will check it and update your certificate."})
	})
	rt.staff("GET /me/certificates/renewals", "staff", func(c *C) error {
		rows, err := c.All(`SELECT * FROM cert_renewals WHERE user_id = ? ORDER BY id DESC LIMIT 10`, c.U.ID)
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			out = append(out, M{"id": r["id"], "kind": r["kind"], "expires": r["expires"], "status": r["status"], "reason": orNil(r["reason"]), "sentAt": r["created_at"], "photo": certrenewPhotoPath(r["id"])})
		}
		return c.JSON(M{"renewals": out})
	})
	rt.staff("GET /certificates/renewals", "manager", func(c *C) error {
		rows, err := c.certrenewPending()
		if err != nil {
			return err
		}
		out := []M{}
		for _, r := range rows {
			var cid any
			if i64(r["certificate_id"]) != 0 {
				cid = r["certificate_id"]
			}
			out = append(out, M{"id": r["id"], "userId": r["user_id"], "name": r["name"], "certificateId": cid, "kind": r["kind"], "expires": r["expires"],
				"oldExpires": orNil(r["old_expires"]), "sentAt": r["created_at"], "photo": certrenewPhotoPath(r["id"]), "isPdf": str(r["mime"]) == "application/pdf"})
		}
		return c.JSON(M{"renewals": out})
	})
	rt.staff("GET /certificates/renewals/{id}/photo", "staff", func(c *C) error {
		id, _ := c.ID()
		r, err := c.One(`SELECT * FROM cert_renewals WHERE id = ?`, id)
		if err != nil {
			return err
		}
		if r == nil || (i64(r["user_id"]) != c.U.ID && !c.deskIsMgr()) {
			c.W.WriteHeader(http.StatusNotFound)
			return nil
		}
		var mime string
		var data []byte
		if err := c.Tx.QueryRow(c.Ctx, `SELECT mime, data FROM assets WHERE key = $1`, fmt.Sprintf("certrenew:%v", r["id"])).Scan(&mime, &data); err != nil {
			c.W.WriteHeader(http.StatusNotFound)
			return nil
		}
		c.W.Header().Set("Content-Type", mime)
		c.W.Header().Set("Cache-Control", "private, max-age=3600")
		_, _ = c.W.Write(data)
		return nil
	})
	getPending := func(c *C) (store.Row, error) {
		id, err := c.ID()
		if err != nil {
			return nil, err
		}
		r, err := c.One(`SELECT r.*, u.name FROM cert_renewals r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = ?`, id)
		if err != nil {
			return nil, err
		}
		if r == nil {
			return nil, notFound("That renewal is not there any more")
		}
		if st := str(r["status"]); st != "pending" {
			return nil, conflict("That renewal was already " + st)
		}
		return r, nil
	}
	nameOr := func(r store.Row) string {
		if n := str(r["name"]); n != "" {
			return n
		}
		return "Someone"
	}
	rt.staff("POST /certificates/renewals/{id}/approve", "manager", func(c *C) error {
		r, err := getPending(c)
		if err != nil {
			return err
		}
		certID := i64(r["certificate_id"])
		version := itoa(nowMs())
		var cert store.Row
		if certID != 0 {
			if cert, err = c.One(`SELECT * FROM certificates WHERE id = ? AND user_id = ?`, certID, r["user_id"]); err != nil {
				return err
			}
		}
		if cert != nil {
			if _, err := c.Run(`UPDATE certificates SET expires = ?, verified_by = ?, photo_version = ? WHERE id = ?`, r["expires"], c.U.ID, version, cert["id"]); err != nil {
				return err
			}
		} else {
			res, err := c.Run(`INSERT INTO certificates (user_id, kind, expires, verified_by, photo_version) VALUES (?, ?, ?, ?, ?)`, r["user_id"], r["kind"], r["expires"], c.U.ID, version)
			if err != nil {
				return err
			}
			certID = res.LastID
		}
		if _, err := c.Run(`INSERT INTO assets (key, mime, data) SELECT ?, mime, data FROM assets WHERE key = ? ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')`,
			fmt.Sprintf("cert:%d", certID), fmt.Sprintf("certrenew:%v", r["id"])); err != nil {
			return err
		}
		// the reminders start again for the new date
		if _, err := c.Run(`DELETE FROM desk_alerts WHERE key LIKE ?`, fmt.Sprintf("cert:%d:%%", certID)); err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE cert_renewals SET status = 'approved', certificate_id = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?`, certID, c.U.ID, r["id"]); err != nil {
			return err
		}
		name, kind, expires := nameOr(r), str(r["kind"]), str(r["expires"])
		if err := c.Audit("cert.renewal_approve", fmt.Sprintf("%s's %s, now good until %s", name, kind, expires)); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Your certificate", "body": fmt.Sprintf("Your renewed %s was approved. It is good until %s.", kind, expires),
			"tag": fmt.Sprintf("mycert-%d", certID), "url": "/certificates"}, i64(r["user_id"]))
		c.Notify("certs")
		return c.JSON(M{"ok": true, "certificateId": certID, "text": fmt.Sprintf("%s's %s is now good until %s.", name, kind, expires)})
	})
	rejectBody := valid.Ordered("reason", valid.String().Trim().MinMsg(1, "Say why, so they know what to fix").Max(200))
	rt.staff("POST /certificates/renewals/{id}/reject", "manager", func(c *C) error {
		r, err := getPending(c)
		if err != nil {
			return err
		}
		b, err := c.Body(rejectBody)
		if err != nil {
			return err
		}
		reason := str(b["reason"])
		if _, err := c.Run(`UPDATE cert_renewals SET status = 'rejected', reason = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?`, reason, c.U.ID, r["id"]); err != nil {
			return err
		}
		name, kind := nameOr(r), str(r["kind"])
		if err := c.Audit("cert.renewal_reject", fmt.Sprintf("%s's %s: %s", name, kind, reason)); err != nil {
			return err
		}
		c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "Your certificate", "body": fmt.Sprintf(`Your renewed %s was not accepted: "%s". Please send it again.`, kind, reason),
			"tag": fmt.Sprintf("mycert-renew-%v", r["id"]), "url": "/certificates"}, i64(r["user_id"]))
		c.Notify("certs")
		return c.JSON(M{"ok": true, "text": copyweekFirst(name) + " gets an alert with your reason."})
	})
}
