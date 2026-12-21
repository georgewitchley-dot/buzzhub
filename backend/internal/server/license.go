package server

// Watchkeel licence check: the Go port of server/src/license.js (the contract is watchkeel-site
// docs/license-kit.md). It answers exactly like the Node module and keeps its last answer in the same file
// (DATA_DIR/.watchkeel-license.json), so a switch-over keeps the licence state.
//
// Settings: WATCHKEEL_URL, WATCHKEEL_LICENSE_KEY (secret; WATCHKEEL_LINK_KEY is sent instead when it is not set)
// and WATCHKEEL_LICENSE_PUBKEY (base64 Ed25519 public key). With no key at all nothing happens: no calls, no file,
// every request passes as before.
//
// At start-up and once a day at a random minute: GET {WATCHKEEL_URL}/api/license/v1/check. Only an answer whose
// Ed25519 signature over the exact bytes of "license" verifies is used. It is trusted until its "expires"; after
// that, or with no answer ever, the mode is full. Network errors, timeouts, non-200 answers and 401 never change the
// mode (fail open). Handed-over systems (model "handover") are always full.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"math"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

const (
	licReadonlyReason  = "This system is read-only. Everything can still be viewed and exported."
	licSuspendedReason = "This service is paused. Please contact the business."
)

var licModes = map[string]bool{"full": true, "readonly": true, "suspended": true}

// Requests that never count as a change, whatever the mode (same list as license.js WRITE_OK).
var licWriteOK = map[string]bool{
	"/api/auth/login": true, "/api/auth/logout": true, "/api/auth/password": true, "/api/auth/2fa": true,
	"/api/c/login": true, "/api/c/logout": true,
	"/api/staff/locations/switch": true, "/api/staff/license/check": true,
	"/api/stripe/webhook": true, "/api/square/webhook": true,
}

// While suspended, what someone who isn't signed in may still read (license.js SUSPENDED_READ_OK).
var licSuspendedReadOK = map[string]bool{
	"/api/setup/status": true, "/api/auth/me": true, "/api/public/business": true, "/api/public/logo": true,
	"/api/public/locations": true, "/api/public/vapid": true, "/api/watchkeel/v1/status": true, "/api/link/overview": true,
}

// Guest-facing pages (client/src/main.tsx routes before the staff app's "/*"); keep in step with license.js.
var licPublicPages = []string{"/b/", "/join", "/account", "/f/", "/p/", "/order", "/t/", "/gift", "/pay/", "/r/", "/kiosk", "/i/", "/w/", "/go",
	"/screen", "/display", "/catering-order", "/timeclock", "/allergens", "/rate/", "/kds", "/print-agent", "/menuboard", "/event-rooms",
	"/event-room/", "/events", "/ticket/", "/sds", "/c/", "/spot/"}

func licIsPublicPage(p string) bool {
	for _, x := range licPublicPages {
		if strings.HasSuffix(x, "/") {
			if strings.HasPrefix(p, x) {
				return true
			}
		} else if p == x || strings.HasPrefix(p, x+"/") {
			return true
		}
	}
	return false
}

/* ---------- settings ---------- */

type licConfig struct{ key, url, pub string }

func licSettings() licConfig {
	key := strings.TrimSpace(os.Getenv("WATCHKEEL_LICENSE_KEY"))
	if key == "" {
		key = strings.TrimSpace(os.Getenv("WATCHKEEL_LINK_KEY"))
	}
	return licConfig{key: key, url: strings.TrimRight(strings.TrimSpace(os.Getenv("WATCHKEEL_URL")), "/"), pub: strings.TrimSpace(os.Getenv("WATCHKEEL_LICENSE_PUBKEY"))}
}

func licStateFile() string {
	dir := os.Getenv("DATA_DIR")
	if dir == "" {
		dir, _ = filepath.Abs("data")
	}
	return filepath.Join(dir, ".watchkeel-license.json")
}

var spkiPrefix = []byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}

// licPublicKey reads base64 of the raw 32 bytes (or of the 44-byte SPKI DER).
func licPublicKey(b64 string) ed25519.PublicKey {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return nil
	}
	if len(raw) == ed25519.PublicKeySize {
		return ed25519.PublicKey(raw)
	}
	if len(raw) == 44 && bytes.Equal(raw[:12], spkiPrefix) {
		return ed25519.PublicKey(raw[12:])
	}
	return nil
}

/* ---------- the answer ---------- */

type licAnswer struct {
	Mode         string  `json:"mode"`
	Reason       string  `json:"reason"`
	Warning      string  `json:"warning"`
	Holder       string  `json:"holder"`
	Model        string  `json:"model"`
	Updates      string  `json:"updates"`
	UpdatesUntil string  `json:"updatesUntil"`
	Expires      float64 `json:"expires"`
}

// licVerified returns the licence from its exact bytes and signature, or nil.
func licVerified(raw, sigB64 string, pub ed25519.PublicKey) *licAnswer {
	if raw == "" || sigB64 == "" || pub == nil {
		return nil
	}
	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil || !ed25519.Verify(pub, []byte(raw), sig) {
		return nil
	}
	var probe map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &probe) != nil || probe == nil {
		return nil
	}
	var L licAnswer
	if json.Unmarshal([]byte(raw), &L) != nil || !licModes[L.Mode] || probe["expires"] == nil || math.IsInf(L.Expires, 0) || math.IsNaN(L.Expires) {
		return nil
	}
	return &L
}

/* ---------- state ---------- */

type licState struct {
	raw, sig  string
	license   *licAnswer
	checkedAt string
}

type licLast struct {
	at    string
	ok    *bool
	error string
}

type licenser struct {
	mu      sync.Mutex
	state   *licState
	last    licLast
	loaded  bool
	started bool
	client  *http.Client
}

var theLicense = &licenser{client: &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
	return errors.New("redirects are not followed")
}}}

type licFile struct {
	Raw       string `json:"raw"`
	Sig       string `json:"sig"`
	CheckedAt string `json:"checkedAt"`
}

func (l *licenser) load(pub ed25519.PublicKey) {
	l.loaded, l.state = true, nil
	b, err := os.ReadFile(licStateFile())
	if err != nil {
		return
	}
	var f licFile
	if json.Unmarshal(b, &f) != nil {
		return
	}
	if L := licVerified(f.Raw, f.Sig, pub); L != nil { // checked again, so a hand-edited file is ignored
		l.state = &licState{raw: f.Raw, sig: f.Sig, license: L, checkedAt: f.CheckedAt}
	}
}

func (l *licenser) save() {
	f := licStateFile()
	b, _ := json.Marshal(licFile{Raw: l.state.raw, Sig: l.state.sig, CheckedAt: l.state.checkedAt})
	_ = os.MkdirAll(filepath.Dir(f), 0o700)
	tmp := f + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		fmt.Fprintln(os.Stderr, "licence: could not save the answer:", err)
		return
	}
	if err := os.Rename(tmp, f); err != nil {
		fmt.Fprintln(os.Stderr, "licence: could not save the answer:", err)
	}
}

// licNow is what the system does right now (license.js licenseNow).
type licNow struct {
	Configured   bool
	Mode         string
	Reason       string
	Warning      string
	Holder       string
	Model        string
	Updates      string
	UpdatesUntil string
	CheckedAt    any
	Expires      any
	LastTry      any
	LastTryOK    any
	LastError    string
}

func (l *licenser) now(t time.Time) licNow {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.nowLocked(t)
}

func (l *licenser) nowLocked(t time.Time) licNow {
	c := licSettings()
	full := licNow{Mode: "full"}
	if c.key == "" {
		return full
	}
	pub := licPublicKey(c.pub)
	if c.url == "" || pub == nil {
		return full
	}
	if !l.loaded {
		l.load(pub)
	}
	n := licNow{Configured: true, Mode: "full", LastError: l.last.error}
	if l.last.at != "" {
		n.LastTry = l.last.at
	}
	if l.last.ok != nil {
		n.LastTryOK = *l.last.ok
	}
	if l.state == nil {
		return n
	}
	L := l.state.license
	n.Holder, n.Model, n.Updates, n.UpdatesUntil = L.Holder, L.Model, L.Updates, L.UpdatesUntil
	if l.state.checkedAt != "" {
		n.CheckedAt = l.state.checkedAt
	}
	n.Expires = time.UnixMilli(int64(L.Expires * 1000)).UTC().Format("2006-01-02T15:04:05.000Z")
	if L.Expires*1000 <= float64(t.UnixMilli()) {
		return n
	}
	mode := L.Mode
	if L.Model == "handover" {
		mode = "full"
	}
	n.Mode = mode
	if mode != "full" {
		n.Reason = strings.TrimSpace(L.Reason)
		if n.Reason == "" {
			n.Reason = licSuspendedReason
			if mode == "readonly" {
				n.Reason = licReadonlyReason
			}
		}
	}
	n.Warning = strings.TrimSpace(L.Warning)
	return n
}

// check asks Watchkeel now. It never fails; only a verified answer changes anything.
func (l *licenser) check(ctx context.Context) licNow {
	c := licSettings()
	pub := licPublicKey(c.pub)
	if c.key == "" {
		return l.now(time.Now())
	}
	if c.url == "" || pub == nil {
		fmt.Fprintln(os.Stderr, "licence: WATCHKEEL_URL and a valid WATCHKEEL_LICENSE_PUBKEY are needed for the licence check")
		return l.now(time.Now())
	}
	l.mu.Lock()
	if !l.loaded {
		l.load(pub)
	}
	no := false
	l.last = licLast{at: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), ok: &no}
	l.mu.Unlock()

	problem := func(msg string) licNow {
		l.mu.Lock()
		l.last.error = msg
		l.mu.Unlock()
		fmt.Fprintln(os.Stderr, "licence: "+msg)
		return l.now(time.Now())
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url+"/api/license/v1/check", nil)
	if err != nil {
		return problem(fmt.Sprintf("could not reach Watchkeel (%v)", err))
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Accept", "application/json")
	res, err := l.client.Do(req)
	if err != nil {
		var ne interface{ Timeout() bool }
		if errors.As(err, &ne) && ne.Timeout() {
			return problem("Watchkeel did not answer in time")
		}
		return problem(fmt.Sprintf("could not reach Watchkeel (%v)", err))
	}
	defer res.Body.Close()
	text, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return problem(fmt.Sprintf("could not reach Watchkeel (%v)", err))
	}
	if res.StatusCode == http.StatusUnauthorized {
		return problem("Watchkeel does not know this licence key (401)")
	}
	if res.StatusCode != http.StatusOK {
		return problem(fmt.Sprintf("Watchkeel answered %d", res.StatusCode))
	}
	// json.RawMessage keeps the exact bytes of "license": never re-serialised before verifying.
	var body struct {
		License json.RawMessage `json:"license"`
		Sig     string          `json:"sig"`
		Alg     string          `json:"alg"`
	}
	var L *licAnswer
	if json.Unmarshal(text, &body) == nil && body.Alg == "ed25519" && len(body.License) > 0 {
		L = licVerified(string(body.License), body.Sig, pub)
	}
	if L == nil {
		return problem("the answer was not signed by Watchkeel, so it was ignored")
	}
	l.mu.Lock()
	l.state = &licState{raw: string(body.License), sig: body.Sig, license: L, checkedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z")}
	l.save()
	yes := true
	l.last.ok = &yes
	l.mu.Unlock()
	return l.now(time.Now())
}

// start checks at start-up, then once a day at a random minute. Does nothing without a key.
func (l *licenser) start() {
	if licSettings().key == "" {
		return
	}
	l.mu.Lock()
	if l.started {
		l.mu.Unlock()
		return
	}
	l.started = true
	l.mu.Unlock()
	run := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		l.check(ctx)
	}
	go func() {
		time.Sleep(2 * time.Second)
		run()
	}()
	go func() {
		time.Sleep(time.Duration(rand.Int63n(int64(24 * time.Hour))))
		for {
			run()
			time.Sleep(24 * time.Hour)
		}
	}()
}

// licenseAllowsWrites: background jobs skip their scheduled runs while read-only or suspended.
func licenseAllowsWrites() bool { return theLicense.now(time.Now()).Mode == "full" }

/* ---------- the gate ---------- */

func licPlainPage(reason string) string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Unavailable</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f6f6f4;color:#222}main{max-width:32rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}</style></head>
<body><main><h1>This service is unavailable</h1><p>` + html.EscapeString(reason) + `</p></main></body></html>`
}

// licenseGate wraps every route. isStaff says whether the request has a signed-in staff session. With no licence
// key it passes every request straight through.
func licenseGate(isStaff func(*http.Request) bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if licSettings().key == "" {
			next.ServeHTTP(w, r)
			return
		}
		L := theLicense.now(time.Now())
		if L.Mode == "full" {
			next.ServeHTTP(w, r)
			return
		}
		p := r.URL.Path
		read := r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions
		api := strings.HasPrefix(p, "/api/")
		if L.Mode == "suspended" && !api {
			if read && licIsPublicPage(p) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(w, licPlainPage(L.Reason))
				return
			}
			next.ServeHTTP(w, r) // the staff app, its files and /healthz
			return
		}
		if !api {
			next.ServeHTTP(w, r)
			return
		}
		refuse := func(status int) { writeJSON(w, status, M{"error": L.Reason, "license": L.Mode}) }
		if read {
			if L.Mode == "readonly" || licSuspendedReadOK[p] || strings.HasPrefix(p, "/api/staff/") || isStaff(r) {
				next.ServeHTTP(w, r)
				return
			}
			refuse(http.StatusServiceUnavailable)
			return
		}
		if licWriteOK[p] {
			next.ServeHTTP(w, r)
			return
		}
		if p == "/api/auth/timecard" {
			// the lock screen time card may look ("check"), not clock in or out
			b, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
			r.Body = io.NopCloser(bytes.NewReader(b))
			var body struct {
				Action *string `json:"action"`
			}
			_ = json.Unmarshal(b, &body)
			if body.Action == nil || *body.Action == "check" {
				next.ServeHTTP(w, r)
				return
			}
		}
		if L.Mode == "suspended" && !isStaff(r) {
			refuse(http.StatusServiceUnavailable)
			return
		}
		refuse(http.StatusLocked)
	})
}

// isStaffRequest: a valid staff session cookie for an active user.
func (a *App) isStaffRequest(r *http.Request) bool {
	tok := cookie(r, auth.SessionCookie)
	if tok == "" || a.sess.LocOf(tok) == "" {
		return false
	}
	ok := false
	_ = a.db.In(r.Context(), slugOf(r), func(tx *store.Tx) error {
		u, err := a.sess.UserFromToken(r.Context(), tx, tok)
		ok = err == nil && u != nil
		return nil
	})
	return ok
}

/* ---------- staff routes ---------- */

func licView(L licNow) M {
	banner := L.Warning
	if L.Mode != "full" {
		banner = L.Reason
	}
	return M{
		"configured": L.Configured, "mode": L.Mode, "reason": L.Reason, "warning": L.Warning, "holder": L.Holder, "model": L.Model,
		"updates": L.Updates, "updatesUntil": L.UpdatesUntil, "checkedAt": L.CheckedAt, "expires": L.Expires,
		"lastTry": L.LastTry, "lastTryOk": L.LastTryOK, "lastError": L.LastError, "banner": banner,
	}
}

func init() {
	modules = append(modules, func(a *App, rt *router) {
		rt.staff("GET /license", "staff", func(c *C) error { return c.JSON(licView(theLicense.now(time.Now()))) })
		rt.staff("POST /license/check", "manager", func(c *C) error { return c.JSON(licView(theLicense.check(c.Ctx))) })
	})
}

// licResetForTests forgets what was loaded so the next call reads the file again.
func licResetForTests() {
	theLicense.mu.Lock()
	theLicense.state, theLicense.loaded, theLicense.last = nil, false, licLast{}
	theLicense.mu.Unlock()
}
