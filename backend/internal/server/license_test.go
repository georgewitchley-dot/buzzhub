package server

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeWatchkeel answers /api/license/v1/check with whatever licence JSON (exact bytes) it is given, signed with its
// own key unless forged.
type fakeWatchkeel struct {
	mu     sync.Mutex
	pub    ed25519.PublicKey
	priv   ed25519.PrivateKey
	raw    string
	status int
	forge  bool
	bearer string
	calls  int
	srv    *httptest.Server
}

func newFakeWatchkeel(t *testing.T) *fakeWatchkeel {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	f := &fakeWatchkeel{pub: pub, priv: priv, status: 200}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.calls++
		f.bearer = r.Header.Get("Authorization")
		if r.URL.Path != "/api/license/v1/check" {
			w.WriteHeader(404)
			return
		}
		if f.status != 200 {
			w.WriteHeader(f.status)
			_, _ = w.Write([]byte(`{"error":"no"}`))
			return
		}
		key := f.priv
		if f.forge {
			_, key, _ = ed25519.GenerateKey(rand.Reader)
		}
		sig := base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(f.raw)))
		// the licence bytes are placed exactly as signed, with spacing a re-serialiser would lose
		fmt.Fprintf(w, `{"license": %s , "sig":"%s","alg":"ed25519"}`, f.raw, sig)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeWatchkeel) set(raw string) {
	f.mu.Lock()
	f.raw = raw
	f.status = 200
	f.forge = false
	f.mu.Unlock()
}

func licRaw(mode, model string, expires time.Time, extra string) string {
	return fmt.Sprintf(`{"v":1, "holder":"Corner Cafe \u003c\u0026\u003e","mode":%q,"model":%q,"expires":%d%s}`, mode, model, expires.Unix(), extra)
}

func licSetup(t *testing.T, f *fakeWatchkeel) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("DATA_DIR", dir)
	t.Setenv("WATCHKEEL_LINK_KEY", "")
	t.Setenv("WATCHKEEL_LICENSE_KEY", "wkl_test")
	t.Setenv("WATCHKEEL_URL", f.srv.URL+"/")
	t.Setenv("WATCHKEEL_LICENSE_PUBKEY", base64.StdEncoding.EncodeToString(f.pub))
	licResetForTests()
	theLicense.started = true // tests run checks themselves; no background timers
	t.Cleanup(licResetForTests)
	return dir
}

var okHandler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(299) })

func gateDo(method, path, body string, staff bool) int {
	h := licenseGate(func(*http.Request) bool { return staff }, okHandler)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
	return w.Code
}

func TestLicenseNoKeyDoesNothing(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("DATA_DIR", dir)
	for _, k := range []string{"WATCHKEEL_LICENSE_KEY", "WATCHKEEL_LINK_KEY", "WATCHKEEL_URL", "WATCHKEEL_LICENSE_PUBKEY"} {
		t.Setenv(k, "")
	}
	licResetForTests()
	if n := theLicense.check(context.Background()); n.Mode != "full" || n.Configured {
		t.Fatalf("no key: %+v", n)
	}
	for _, c := range [][2]string{{"POST", "/api/staff/orders"}, {"GET", "/b/abc"}, {"DELETE", "/api/x"}} {
		if code := gateDo(c[0], c[1], "", false); code != 299 {
			t.Fatalf("%v passed with %d", c, code)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, ".watchkeel-license.json")); err == nil {
		t.Fatal("a state file was written without a key")
	}
}

func TestLicenseKeyWithoutPubKeyStaysFull(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	t.Setenv("WATCHKEEL_LICENSE_PUBKEY", "")
	f.set(licRaw("suspended", "hosted", time.Now().Add(48*time.Hour), ""))
	if n := theLicense.check(context.Background()); n.Mode != "full" || f.calls != 0 {
		t.Fatalf("without a public key: %+v calls=%d", n, f.calls)
	}
}

func TestLicenseReadonly(t *testing.T) {
	f := newFakeWatchkeel(t)
	dir := licSetup(t, f)
	f.set(licRaw("readonly", "hosted", time.Now().Add(48*time.Hour), `,"reason":"Invoice 12 is 30 days late."`))
	n := theLicense.check(context.Background())
	if n.Mode != "readonly" || n.Reason != "Invoice 12 is 30 days late." || n.Holder != "Corner Cafe <&>" {
		t.Fatalf("readonly answer: %+v", n)
	}
	if f.bearer != "Bearer wkl_test" {
		t.Fatalf("bearer %q", f.bearer)
	}
	if _, err := os.Stat(filepath.Join(dir, ".watchkeel-license.json")); err != nil {
		t.Fatal("answer not kept:", err)
	}
	cases := []struct {
		m, p, body string
		want       int
	}{
		{"GET", "/api/staff/orders", "", 299},
		{"GET", "/api/staff/export.csv", "", 299},
		{"GET", "/b/tok", "", 299},
		{"POST", "/api/staff/orders", "{}", 423},
		{"DELETE", "/api/staff/menu/3", "", 423},
		{"POST", "/api/auth/login", "{}", 299},
		{"POST", "/api/auth/logout", "", 299},
		{"POST", "/api/staff/license/check", "", 299},
		{"POST", "/api/stripe/webhook", "{}", 299},
		{"POST", "/api/auth/timecard", `{"pin":"1234","action":"check"}`, 299},
		{"POST", "/api/auth/timecard", `{"pin":"1234"}`, 299},
		{"POST", "/api/auth/timecard", `{"pin":"1234","action":"in"}`, 423},
		{"POST", "/api/watchkeel/v1/jobs", "{}", 423},
	}
	for _, c := range cases {
		if got := gateDo(c.m, c.p, c.body, false); got != c.want {
			t.Errorf("%s %s %s: got %d want %d", c.m, c.p, c.body, got, c.want)
		}
	}
	if licenseAllowsWrites() {
		t.Fatal("background jobs would still run while read-only")
	}
}

func TestLicenseTimecardBodyStillReadable(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	f.set(licRaw("readonly", "hosted", time.Now().Add(48*time.Hour), ""))
	theLicense.check(context.Background())
	var got string
	h := licenseGate(func(*http.Request) bool { return false }, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b := make([]byte, 100)
		n, _ := r.Body.Read(b)
		got = string(b[:n])
	}))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/api/auth/timecard", strings.NewReader(`{"action":"check"}`)))
	if got != `{"action":"check"}` {
		t.Fatalf("handler saw %q", got)
	}
}

func TestLicenseSuspended(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	f.set(licRaw("suspended", "hosted", time.Now().Add(48*time.Hour), `,"reason":"Paused <for now>"`))
	theLicense.check(context.Background())
	h := licenseGate(func(*http.Request) bool { return false }, okHandler)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/b/abc123", nil))
	if w.Code != 503 || !strings.Contains(w.Body.String(), "Paused &lt;for now&gt;") {
		t.Fatalf("guest page: %d %s", w.Code, w.Body.String())
	}
	cases := []struct {
		m, p  string
		staff bool
		want  int
	}{
		{"GET", "/", false, 299},
		{"GET", "/healthz", false, 299},
		{"GET", "/assets/app.js", false, 299},
		{"GET", "/join", false, 503},
		{"GET", "/order/x", false, 503},
		{"GET", "/api/public/menu", false, 503},
		{"GET", "/api/public/business", false, 299},
		{"GET", "/api/auth/me", false, 299},
		{"GET", "/api/staff/orders", false, 299},
		{"GET", "/api/reports/x", true, 299},
		{"POST", "/api/public/join", false, 503},
		{"POST", "/api/staff/orders", true, 423},
		{"POST", "/api/auth/login", false, 299},
	}
	for _, c := range cases {
		if got := gateDo(c.m, c.p, "", c.staff); got != c.want {
			t.Errorf("%s %s staff=%v: got %d want %d", c.m, c.p, c.staff, got, c.want)
		}
	}
}

func TestLicenseFailsOpenAndIgnoresForgeries(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	// never answered: full
	f.mu.Lock()
	f.status = 500
	f.mu.Unlock()
	if n := theLicense.check(context.Background()); n.Mode != "full" || n.LastError != "Watchkeel answered 500" {
		t.Fatalf("500: %+v", n)
	}
	// a good readonly answer, then errors and forgeries never change it
	f.set(licRaw("readonly", "hosted", time.Now().Add(48*time.Hour), ""))
	theLicense.check(context.Background())
	f.mu.Lock()
	f.status = 401
	f.mu.Unlock()
	if n := theLicense.check(context.Background()); n.Mode != "readonly" || !strings.Contains(n.LastError, "401") {
		t.Fatalf("401: %+v", n)
	}
	f.set(licRaw("full", "hosted", time.Now().Add(48*time.Hour), ""))
	f.mu.Lock()
	f.forge = true
	f.mu.Unlock()
	if n := theLicense.check(context.Background()); n.Mode != "readonly" || !strings.Contains(n.LastError, "not signed") {
		t.Fatalf("forged: %+v", n)
	}
	f.srv.Close()
	if n := theLicense.check(context.Background()); n.Mode != "readonly" || !strings.Contains(n.LastError, "could not reach") {
		t.Fatalf("down: %+v", n)
	}
}

func TestLicenseExpiredAndHandoverAreFull(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	f.set(licRaw("suspended", "hosted", time.Now().Add(-time.Minute), ""))
	if n := theLicense.check(context.Background()); n.Mode != "full" {
		t.Fatalf("expired: %+v", n)
	}
	f.set(licRaw("readonly", "handover", time.Now().Add(48*time.Hour), `,"warning":"Updates lapsed.","updates":"lapsed"`))
	n := theLicense.check(context.Background())
	if n.Mode != "full" || n.Warning != "Updates lapsed." || licView(n)["banner"] != "Updates lapsed." {
		t.Fatalf("handover: %+v", n)
	}
}

func TestLicenseSurvivesRestartAndRejectsEditedFile(t *testing.T) {
	f := newFakeWatchkeel(t)
	dir := licSetup(t, f)
	f.set(licRaw("readonly", "hosted", time.Now().Add(48*time.Hour), ""))
	theLicense.check(context.Background())
	f.srv.Close() // Watchkeel unreachable after the restart
	licResetForTests()
	if n := theLicense.now(time.Now()); n.Mode != "readonly" {
		t.Fatalf("after restart: %+v", n)
	}
	p := filepath.Join(dir, ".watchkeel-license.json")
	b, _ := os.ReadFile(p)
	_ = os.WriteFile(p, []byte(strings.Replace(string(b), "readonly", "full", 1)), 0o600)
	licResetForTests()
	if n := theLicense.now(time.Now()); n.Mode != "full" || n.Expires != nil {
		t.Fatalf("edited file was trusted: %+v", n)
	}
}

func TestLicenseLinkKeyFallback(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	t.Setenv("WATCHKEEL_LICENSE_KEY", "")
	t.Setenv("WATCHKEEL_LINK_KEY", "link_abc")
	f.set(licRaw("full", "hosted", time.Now().Add(48*time.Hour), ""))
	theLicense.check(context.Background())
	if f.bearer != "Bearer link_abc" {
		t.Fatalf("bearer %q", f.bearer)
	}
}

func TestLicensePublicKeyForms(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	raw := base64.StdEncoding.EncodeToString(pub)
	der := base64.StdEncoding.EncodeToString(append(append([]byte{}, spkiPrefix...), pub...))
	if !licPublicKey(raw).Equal(pub) || !licPublicKey(der).Equal(pub) || licPublicKey("nope") != nil {
		t.Fatal("public key forms")
	}
}

// Through the real app: the routes are registered, and the gate sits in front of every route.
func TestLicenseThroughApp(t *testing.T) {
	f := newFakeWatchkeel(t)
	licSetup(t, f)
	_, srv := testApp(t)
	do := func(method, path string) int {
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(`{}`))
		req.Header.Set("X-BuzzHub", "1")
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	if got := do("GET", "/api/staff/license"); got != 401 {
		t.Fatalf("licence route without sign-in: %d", got)
	}
	f.set(licRaw("readonly", "hosted", time.Now().Add(48*time.Hour), ""))
	theLicense.check(context.Background())
	if got := do("POST", "/api/setup"); got != 423 {
		t.Fatalf("write while read-only: %d", got)
	}
	if got := do("GET", "/api/setup/status"); got != 200 {
		t.Fatalf("read while read-only: %d", got)
	}
}
