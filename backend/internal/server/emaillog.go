package server

// Port of emaillog.js (round 59): the sent emails log. Every email goes through emailGuest / emailSendBuilt
// (notify.go), which records each attempt in email_log (migrations/0076): when, to, subject, kind (a short label from
// the caller; "email" when none), sent or failed with the error, and what is needed to send it again (a body over
// 100,000 characters is cut and its html left out). The row is written in its own transaction, so it is kept even when
// the request that sent the email fails, and an email sent after the request finished is recorded too.
// GET /emails?status=&kind=&days= (managers; to / subject / kind / status only), GET /emails/{id} (with the body and
// every try), POST /emails/{id}/retry (only failed ones, once a minute per email, audited email.retry). Needs you: 3 or
// more failed emails in the last 24 hours. Kept 90 days (job "sent emails cleanup").
// Round 60: attachments (migrations/0081): names, types and sizes on the list and detail (attachments, never the
// content); the content is kept when 500 KB or less in all so Retry sends them again, else Retry sends the email
// without them and says "Attachments were too big to keep; sent without them." (withoutAttachments).

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerEmailLog) }

const (
	emaillogBodyCap    = 100_000
	emaillogKeepDays   = 90
	emaillogFailAlert  = 3
	emaillogListMax    = 200
	emaillogAttachKeep = 500 * 1024
)

func emaillogTS(d time.Duration) string {
	return time.Now().UTC().Add(-d).Format("2006-01-02 15:04:05")
}

// emaillogCut keeps at most n bytes, on a character boundary.
func emaillogCut(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func utf8RuneStart(b byte) bool { return b&0xC0 != 0x80 }

// emaillogWriter returns the logger notify.go calls for every attempt.
func emaillogWriter(a *App) func(slug, kind string, m emailBuilt, sendErr error, retryOf, userID any) int64 {
	return func(slug, kind string, m emailBuilt, sendErr error, retryOf, userID any) int64 {
		if slug == "" {
			slug = "main"
		}
		if len(kind) > 40 {
			kind = kind[:40]
		}
		status, errText := "sent", any(nil)
		if sendErr != nil {
			status = "failed"
			e := sendErr.Error()
			if e == "" {
				e = "The email could not be sent."
			}
			errText = emaillogCut(e, 500)
		}
		cut := len(m.Text) > emaillogBodyCap || len(m.HTML) > emaillogBodyCap
		html := any(nil)
		if m.HTML != "" && len(m.HTML) <= emaillogBodyCap {
			html = m.HTML
		}
		cutN := int64(0)
		if cut {
			cutN = 1
		}
		var meta, data any
		if len(m.Attachments) > 0 {
			files, kept, total := []M{}, []string{}, 0
			for _, a := range m.Attachments {
				files = append(files, M{"filename": a.Filename, "contentType": a.ContentType, "size": len(a.Content)})
				kept = append(kept, base64.StdEncoding.EncodeToString(a.Content))
				total += len(a.Content)
			}
			mb, _ := json.Marshal(files)
			meta = string(mb)
			if total <= emaillogAttachKeep {
				db, _ := json.Marshal(kept)
				data = string(db)
			}
		}
		var id int64
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		err := a.db.In(ctx, slug, func(tx *store.Tx) error {
			v, err := tx.Val(ctx, `INSERT INTO email_log (kind, to_addr, from_addr, subject, status, error, text_body, html_body, unsubscribe, body_cut, retry_of, user_id, attachments, attachments_data)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, kind, m.To, m.From, m.Subject, status, errText, emaillogCut(m.Text, emaillogBodyCap), html, orNil(m.Unsubscribe), cutN, retryOf, userID, meta, data)
			id = i64(v)
			return err
		})
		if err != nil {
			a.log.Error("email log failed", "err", err)
		}
		return id
	}
}

func emaillogRoot(r M) int64 {
	if r["retry_of"] != nil {
		return i64(r["retry_of"])
	}
	return i64(r["id"])
}

func (c *C) emaillogResent() (map[int64]bool, error) {
	rows, err := c.All(`SELECT DISTINCT retry_of r FROM email_log WHERE retry_of IS NOT NULL AND status = 'sent'`)
	out := map[int64]bool{}
	for _, r := range rows {
		out[i64(r["r"])] = true
	}
	return out, err
}

// emaillogFiles: the attachments of a log row, names, types and sizes (never the content).
func emaillogFiles(r M) []M {
	out := []M{}
	if s := str(r["attachments"]); s != "" {
		if json.Unmarshal([]byte(s), &out) != nil {
			return []M{}
		}
	}
	return out
}

func emaillogView(r M, resent map[int64]bool) M {
	done := str(r["status"]) == "failed" && resent[emaillogRoot(r)]
	return M{"id": r["id"], "at": r["at"], "to": r["to_addr"], "subject": r["subject"], "kind": r["kind"], "status": r["status"], "retryOf": r["retry_of"],
		"resent": done, "canRetry": str(r["status"]) == "failed" && !done, "attachments": emaillogFiles(r)}
}

// emaillogFailed24h: failed emails (once with their retries) in the last 24 hours that no later try sent.
func (c *C) emaillogFailed24h() (int64, error) {
	return c.N(`SELECT COUNT(DISTINCT COALESCE(e.retry_of, e.id)) FROM email_log e WHERE e.status = 'failed' AND e.at >= ?
    AND NOT EXISTS (SELECT 1 FROM email_log s WHERE s.status = 'sent' AND s.retry_of = COALESCE(e.retry_of, e.id))`, emaillogTS(24*time.Hour))
}

// emaillogFailing is the Needs you item (nil when fewer than 3 failed).
func (c *C) emaillogFailing() (M, error) {
	n, err := c.emaillogFailed24h()
	if err != nil || n < emaillogFailAlert {
		return nil, err
	}
	return M{"count": n, "title": fmt.Sprintf("%d emails could not be sent", n), "text": "In the last 24 hours. Open Settings, Sent emails, to see why and send them again."}, nil
}

func (c *C) emaillogList() (M, error) {
	status := c.Q("status")
	if status != "" && status != "sent" && status != "failed" {
		return nil, bad("Pick sent or failed")
	}
	kind := strings.TrimSpace(c.Q("kind"))
	if len(kind) > 40 {
		return nil, bad("That kind is too long")
	}
	days := 30
	if v := c.Q("days"); v != "" {
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || f != float64(int64(f)) || f < 1 || f > emaillogKeepDays {
			return nil, bad(fmt.Sprintf("Pick 1 to %d days", emaillogKeepDays))
		}
		days = int(f)
	}
	where := []string{"at >= ?"}
	args := []any{emaillogTS(time.Duration(days) * 24 * time.Hour)}
	if status != "" {
		where = append(where, "status = ?")
		args = append(args, status)
	}
	if kind != "" {
		where = append(where, "kind = ?")
		args = append(args, kind)
	}
	resent, err := c.emaillogResent()
	if err != nil {
		return nil, err
	}
	rows, err := c.All(`SELECT * FROM email_log WHERE `+strings.Join(where, " AND ")+fmt.Sprintf(` ORDER BY id DESC LIMIT %d`, emaillogListMax), args...)
	if err != nil {
		return nil, err
	}
	emails := []M{}
	for _, r := range rows {
		emails = append(emails, emaillogView(r, resent))
	}
	krows, err := c.All(`SELECT DISTINCT kind FROM email_log`)
	if err != nil {
		return nil, err
	}
	kinds := []string{}
	for _, r := range krows {
		kinds = append(kinds, str(r["kind"]))
	}
	sort.Strings(kinds)
	n, err := c.emaillogFailed24h()
	if err != nil {
		return nil, err
	}
	return M{"days": days, "status": status, "kind": kind, "emails": emails, "count": len(emails), "max": emaillogListMax, "kinds": kinds, "failed24h": n, "emailEnabled": emailEnabled()}, nil
}

func (c *C) emaillogDetail(id int64) (M, error) {
	r, err := c.One(`SELECT * FROM email_log WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	root := emaillogRoot(r)
	resent, err := c.emaillogResent()
	if err != nil {
		return nil, err
	}
	rows, err := c.All(`SELECT e.id, e.at, e.status, e.error, u.name FROM email_log e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ? OR e.retry_of = ? ORDER BY e.id`, root, root)
	if err != nil {
		return nil, err
	}
	attempts := []M{}
	for _, a := range rows {
		attempts = append(attempts, M{"id": a["id"], "at": a["at"], "status": a["status"], "error": a["error"], "by": a["name"]})
	}
	v := emaillogView(r, resent)
	v["from"], v["error"], v["text"], v["html"], v["bodyCut"], v["root"], v["attempts"] = r["from_addr"], r["error"], r["text_body"], r["html_body"], i64(r["body_cut"]) == 1, root, attempts
	v["attachmentsKept"] = str(r["attachments_data"]) != ""
	return v, nil
}

func (c *C) emaillogRetry(id int64) (M, error) {
	r, err := c.One(`SELECT * FROM email_log WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound("Not found")
	}
	if str(r["status"]) != "failed" {
		return nil, conflict("Only an email that failed can be sent again.")
	}
	root := emaillogRoot(r)
	resent, err := c.emaillogResent()
	if err != nil {
		return nil, err
	}
	if resent[root] {
		return nil, conflict("This email already went out on a later try.")
	}
	recent, err := c.One(`SELECT 1 x FROM email_log WHERE retry_of = ? AND at >= ?`, root, emaillogTS(time.Minute))
	if err != nil {
		return nil, err
	}
	if recent != nil {
		return nil, fail(429, "This email was just tried again. Wait a minute before trying once more.")
	}
	if !emailEnabled() {
		return nil, fail(503, "Email is not set up. Add SMTP settings in Railway.")
	}
	m := emailBuilt{From: str(r["from_addr"]), To: str(r["to_addr"]), Subject: str(r["subject"]), Text: str(r["text_body"]), HTML: str(r["html_body"]), Unsubscribe: str(r["unsubscribe"])}
	// attachments go again when their content was kept (500 KB or less), else the email goes without them
	files := emaillogFiles(r)
	kept := []string{}
	if s := str(r["attachments_data"]); s != "" {
		if json.Unmarshal([]byte(s), &kept) != nil {
			kept = []string{}
		}
	}
	withFiles := len(files) > 0 && len(kept) == len(files)
	dropped := len(files) > 0 && !withFiles
	if withFiles {
		for i, f := range files {
			b, _ := base64.StdEncoding.DecodeString(kept[i])
			m.Attachments = append(m.Attachments, emailAttachment{Filename: str(f["filename"]), ContentType: str(f["contentType"]), Content: b})
		}
	}
	newID, sendErr := emailSendBuilt(c.Slug(), str(r["kind"]), m, root, c.U.ID)
	res := "sent"
	if sendErr != nil {
		res = "failed again (" + sendErr.Error() + ")"
	}
	if dropped {
		res += " without its attachments"
	}
	if err := c.Audit("email.retry", fmt.Sprintf(`%s email to %s ("%s"): %s`, str(r["kind"]), m.To, m.Subject, res)); err != nil {
		return nil, err
	}
	note := ""
	if dropped {
		note = " Attachments were too big to keep; sent without them."
	}
	var newIDv any
	if newID != 0 {
		newIDv = newID
	}
	if sendErr != nil {
		return M{"ok": false, "status": "failed", "error": sendErr.Error(), "id": newIDv, "retryOf": root, "withoutAttachments": dropped, "text": "It didn't go out again: " + sendErr.Error()}, nil
	}
	return M{"ok": true, "status": "sent", "error": nil, "id": newIDv, "retryOf": root, "withoutAttachments": dropped, "text": "Sent." + note}, nil
}

func (a *App) registerEmailLog(rt *router) {
	emailLogger = emaillogWriter(a)
	rt.staff("GET /emails", "manager", func(c *C) error {
		r, err := c.emaillogList()
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	rt.staff("GET /emails/{id}", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.emaillogDetail(id)
		if err != nil {
			return err
		}
		return c.JSON(r)
	})
	rt.staff("POST /emails/{id}/retry", "manager", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.emaillogRetry(id)
		if err != nil {
			return err
		}
		c.Notify("emails")
		return c.JSON(r)
	})
	a.every("sent emails cleanup", 6*time.Hour, func(c *C) error {
		_, err := c.Run(`DELETE FROM email_log WHERE at < ?`, emaillogTS(emaillogKeepDays*24*time.Hour))
		return err
	})
}
