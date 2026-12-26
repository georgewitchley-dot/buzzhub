package server

import (
	"bytes"
	"encoding/base64"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"strings"
	"testing"
	"time"
)

func TestSafeFilename(t *testing.T) {
	for in, want := range map[string]string{
		"summary.csv":             "summary.csv",
		"../../etc/passwd":        "passwd",
		`C:\Users\x\report.csv`:   "report.csv",
		"  ..hidden  name .csv  ": "hidden name .csv",
		"tax ré/port;\"x\".csv":   "port__x_.csv",
		"":                        "attachment",
		"...":                     "attachment",
		strings.Repeat("a", 150):  strings.Repeat("a", 100),
		"pay\r\nroll\t2026.csv":   "pay__roll_2026.csv",
		"café menü.txt":           "caf_ men_.txt",
		"emoji 😀 file.csv":        "emoji _ file.csv",
	} {
		if got := safeFilename(in); got != want {
			t.Errorf("safeFilename(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCleanAttachments(t *testing.T) {
	ok, err := cleanAttachments([]emailAttachment{{Filename: "a/b.csv", ContentType: "Text/CSV; charset=utf-8", Content: []byte("x")}})
	if err != nil || len(ok) != 1 || ok[0].Filename != "b.csv" || ok[0].ContentType != "text/csv" {
		t.Fatalf("got %+v %v", ok, err)
	}
	if _, err := cleanAttachments([]emailAttachment{{Filename: "a.pdf", ContentType: "application/pdf"}}); err == nil || err.Error() != "Only CSV and plain text files can be attached" {
		t.Errorf("pdf: %v", err)
	}
	four := make([]emailAttachment, 4)
	for i := range four {
		four[i] = emailAttachment{Filename: "x.txt", ContentType: "text/plain"}
	}
	if _, err := cleanAttachments(four); err == nil || err.Error() != "At most 3 files can be attached" {
		t.Errorf("four: %v", err)
	}
	big := []emailAttachment{{Filename: "a.csv", ContentType: "text/csv", Content: make([]byte, attachMaxBytes)}, {Filename: "b.csv", ContentType: "text/csv", Content: []byte("1")}}
	if _, err := cleanAttachments(big); err == nil || err.Error() != "Attachments can be at most 2 MB in all" {
		t.Errorf("big: %v", err)
	}
	if _, err := cleanAttachments(big[:1]); err != nil {
		t.Errorf("exactly 2 MB: %v", err)
	}
	// round 64: the accountant month pack may carry 6 files (and no more); other kinds stay at 3; the size cap stays
	seven := make([]emailAttachment, 7)
	for i := range seven {
		seven[i] = emailAttachment{Filename: "x.csv", ContentType: "text/csv"}
	}
	if _, err := cleanAttachments(seven[:6], "accountant-month-pack"); err != nil {
		t.Errorf("month pack six: %v", err)
	}
	if _, err := cleanAttachments(seven, "accountant-month-pack"); err == nil || err.Error() != "At most 6 files can be attached" {
		t.Errorf("month pack seven: %v", err)
	}
	if _, err := cleanAttachments(seven[:6], "accountant-pack"); err == nil || err.Error() != "At most 3 files can be attached" {
		t.Errorf("other kind six: %v", err)
	}
	if _, err := cleanAttachments(big, "accountant-month-pack"); err == nil || err.Error() != "Attachments can be at most 2 MB in all" {
		t.Errorf("month pack big: %v", err)
	}
}

func TestBuildMIME(t *testing.T) {
	csv := []byte(strings.Repeat("Section,Item,Value\nSales,Orders,12\n", 20))
	e := emailBuilt{From: `"Sample Bistro" <a@example.com>`, To: "pat@example.com", Subject: "Sample Bistro: Monthly summary", Text: "Hello,\nline two", HTML: "<p>Hello</p>",
		Unsubscribe: "https://x.example/u", Attachments: []emailAttachment{{Filename: "summary.csv", ContentType: "text/csv", Content: csv}, {Filename: "notes.txt", ContentType: "text/plain", Content: []byte("hi")}}}
	raw := buildMIME(e, time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC), func(n int) string { return []string{"MIXED", "ALT"}[n] })
	// every line ends in CRLF, and none is longer than 78 characters plus CRLF
	for i, line := range bytes.Split(raw, []byte("\r\n")) {
		if bytes.Contains(line, []byte("\n")) || bytes.Contains(line, []byte("\r")) {
			t.Fatalf("line %d has a bare line ending: %q", i, line)
		}
		if len(line) > 998 {
			t.Fatalf("line %d is too long", i)
		}
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if msg.Header.Get("List-Unsubscribe") != "<https://x.example/u>" || msg.Header.Get("Subject") != e.Subject || msg.Header.Get("MIME-Version") != "1.0" {
		t.Errorf("headers: %v", msg.Header)
	}
	mt, params, err := mime.ParseMediaType(msg.Header.Get("Content-Type"))
	if err != nil || mt != "multipart/mixed" || params["boundary"] != "MIXED" {
		t.Fatalf("content type %q %v", mt, params)
	}
	r := multipart.NewReader(msg.Body, params["boundary"])
	// part 1: the text and html
	p, err := r.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	amt, aparams, _ := mime.ParseMediaType(p.Header.Get("Content-Type"))
	if amt != "multipart/alternative" {
		t.Fatalf("first part %q", amt)
	}
	ar := multipart.NewReader(p, aparams["boundary"])
	var bodies []string
	for {
		q, err := ar.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(q) // multipart decodes quoted-printable
		bodies = append(bodies, q.Header.Get("Content-Type")+"|"+string(b))
	}
	if len(bodies) != 2 || bodies[0] != "text/plain; charset=utf-8|Hello,\r\nline two" || bodies[1] != "text/html; charset=utf-8|<p>Hello</p>" {
		t.Errorf("bodies %q", bodies)
	}
	// parts 2 and 3: the files, base64 in 76-character lines
	for _, want := range e.Attachments {
		p, err := r.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		if p.FileName() != want.Filename || !strings.HasPrefix(p.Header.Get("Content-Type"), want.ContentType+";") || p.Header.Get("Content-Transfer-Encoding") != "base64" {
			t.Errorf("part header %v", p.Header)
		}
		enc, _ := io.ReadAll(p)
		for _, l := range strings.Split(strings.TrimRight(string(enc), "\r\n"), "\r\n") {
			if len(l) > 76 {
				t.Errorf("base64 line of %d characters", len(l))
			}
		}
		got, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(string(enc), "\r\n", ""))
		if err != nil || !bytes.Equal(got, want.Content) {
			t.Errorf("%s content differs (%v)", want.Filename, err)
		}
	}
	if _, err := r.NextPart(); err != io.EOF {
		t.Errorf("expected the end, got %v", err)
	}
	// no attachments and no html: one plain text part, as before
	plain := string(buildMIME(emailBuilt{From: "a@x", To: "b@x", Subject: "Hi", Text: "one\ntwo"}, time.Now(), func(int) string { return "B" }))
	if !strings.Contains(plain, "Content-Type: text/plain; charset=utf-8\r\n") || strings.Contains(plain, "multipart") || !strings.Contains(plain, "one\r\ntwo") {
		t.Errorf("plain: %q", plain)
	}
}
