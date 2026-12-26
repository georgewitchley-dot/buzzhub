package server

// Round 60: email attachments (notify.js cleanAttachments / safeFilename) and the MIME message the SMTP path sends.
// Only CSV and plain text files, at most 3, 2 MB in all, names made safe. With attachments the message is
// multipart/mixed: the text (and html, as multipart/alternative) first, then one base64 part per file. CRLF line
// endings everywhere, base64 in 76-character lines, text and html as quoted-printable.

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"regexp"
	"strings"
	"time"
)

const (
	attachMaxFiles = 3
	attachMaxBytes = 2 * 1024 * 1024
)

var attachTypes = []string{"text/csv", "text/plain"}

// attachMaxFilesByKind (round 64): email kinds allowed more files than attachMaxFiles (same size cap). The accountant
// month pack (monthpack.go) carries six CSVs: one per report, so the accountant opens each as its own spreadsheet.
var attachMaxFilesByKind = map[string]int{"accountant-month-pack": 6}

// emailAttachment is one file on an email.
type emailAttachment struct {
	Filename, ContentType string
	Content               []byte
}

var (
	safeNameBad    = regexp.MustCompile(`[^A-Za-z0-9._ -]`)
	safeNameSpaces = regexp.MustCompile(` {2,}`)
	safeNameLead   = regexp.MustCompile(`^[. ]+`)
	safeNameTrail  = regexp.MustCompile(` +$`)
)

// safeFilename: no folders, only letters, digits, dot, dash, underscore and spaces, at most 100 characters.
func safeFilename(name string) string {
	if i := strings.LastIndexAny(name, `\/`); i >= 0 {
		name = name[i+1:]
	}
	s := safeNameBad.ReplaceAllString(name, "_")
	s = safeNameSpaces.ReplaceAllString(s, " ")
	s = safeNameLead.ReplaceAllString(s, "")
	s = safeNameTrail.ReplaceAllString(s, "")
	if len(s) > 100 {
		s = s[:100]
	}
	if s == "" {
		return "attachment"
	}
	return s
}

// cleanAttachments checks the files and makes their names and types safe. kind (optional): the email's kind, for
// the kinds in attachMaxFilesByKind.
func cleanAttachments(list []emailAttachment, kind ...string) ([]emailAttachment, error) {
	max := attachMaxFiles
	if len(kind) > 0 && attachMaxFilesByKind[kind[0]] > 0 {
		max = attachMaxFilesByKind[kind[0]]
	}
	if len(list) > max {
		return nil, bad(fmt.Sprintf("At most %d files can be attached", max))
	}
	out := []emailAttachment{}
	total := 0
	for _, a := range list {
		t := strings.ToLower(strings.TrimSpace(strings.SplitN(a.ContentType, ";", 2)[0]))
		ok := false
		for _, x := range attachTypes {
			ok = ok || x == t
		}
		if !ok {
			return nil, bad("Only CSV and plain text files can be attached")
		}
		total += len(a.Content)
		out = append(out, emailAttachment{Filename: safeFilename(a.Filename), ContentType: t, Content: a.Content})
	}
	if total > attachMaxBytes {
		return nil, bad("Attachments can be at most 2 MB in all")
	}
	return out, nil
}

// crlf turns every line ending into CRLF.
func crlf(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\n", "\r\n")
}

// mimeBase64 is base64 in 76-character lines, each ending in CRLF.
func mimeBase64(b []byte) string {
	enc := base64.StdEncoding.EncodeToString(b)
	var sb strings.Builder
	for len(enc) > 76 {
		sb.WriteString(enc[:76] + "\r\n")
		enc = enc[76:]
	}
	if enc != "" {
		sb.WriteString(enc + "\r\n")
	}
	return sb.String()
}

func mimeQP(s string) string {
	var buf bytes.Buffer
	w := quotedprintable.NewWriter(&buf)
	_, _ = w.Write([]byte(crlf(s)))
	_ = w.Close()
	return crlf(buf.String())
}

// buildMIME builds the whole message (headers and body). boundary(n) names the n-th multipart boundary; date is the
// Date header. Kept apart from the sending so a test can check it.
func buildMIME(e emailBuilt, date time.Time, boundary func(n int) string) []byte {
	var b strings.Builder
	fmt.Fprintf(&b, "From: %s\r\nTo: %s\r\nSubject: %s\r\nMIME-Version: 1.0\r\nDate: %s\r\n", e.From, e.To, mimeHeader(e.Subject), date.Format(time.RFC1123Z))
	if e.Unsubscribe != "" {
		fmt.Fprintf(&b, "List-Unsubscribe: <%s>\r\n", e.Unsubscribe)
	}
	textPart := "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n" + mimeQP(e.Text)
	body := textPart
	if e.HTML != "" {
		alt := boundary(1)
		body = fmt.Sprintf("Content-Type: multipart/alternative; boundary=\"%s\"\r\n\r\n--%s\r\n%s\r\n--%s\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n%s\r\n--%s--\r\n",
			alt, alt, textPart, alt, mimeQP(e.HTML), alt)
	}
	if len(e.Attachments) == 0 {
		b.WriteString(body)
		return []byte(b.String())
	}
	mixed := boundary(0)
	fmt.Fprintf(&b, "Content-Type: multipart/mixed; boundary=\"%s\"\r\n\r\n--%s\r\n%s", mixed, mixed, body)
	for _, a := range e.Attachments {
		name := mime.QEncoding.Encode("utf-8", a.Filename)
		fmt.Fprintf(&b, "\r\n--%s\r\nContent-Type: %s; name=\"%s\"\r\nContent-Disposition: attachment; filename=\"%s\"\r\nContent-Transfer-Encoding: base64\r\n\r\n%s", mixed, a.ContentType, name, name, mimeBase64(a.Content))
	}
	fmt.Fprintf(&b, "\r\n--%s--\r\n", mixed)
	return []byte(b.String())
}
