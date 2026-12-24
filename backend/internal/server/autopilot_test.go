package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// The job list is shared with the Node server: both copies must match.
func TestAutopilotJobListsMatch(t *testing.T) {
	node, err := os.ReadFile(filepath.Join("..", "..", "..", "server", "src", "autopilot-jobs.json"))
	if err != nil {
		t.Skip("Node server not next to the backend:", err)
	}
	if !bytes.Equal(node, autopilotJSON) {
		t.Fatal("server/src/autopilot-jobs.json and backend/internal/server/autopilot_jobs.json differ")
	}
	keys := map[string]bool{}
	for _, m := range jobMetas {
		if m.Key == "" || m.Name == "" || m.Desc == "" || EveryOK(m.Every) == false {
			t.Errorf("incomplete job %+v", m)
		}
		if keys[m.Key] {
			t.Errorf("duplicate key %s", m.Key)
		}
		keys[m.Key] = true
	}
}

func EveryOK(s string) bool { return regexp.MustCompile(`^\d+[smh]$`).MatchString(s) }

// Every background job in the Go code (a.every) and the Node code (every()) is listed, and nothing extra is.
func TestEveryJobIsListed(t *testing.T) {
	used := map[string]bool{}
	scan := func(glob string, re *regexp.Regexp) {
		files, _ := filepath.Glob(glob)
		for _, f := range files {
			b, _ := os.ReadFile(f)
			for _, m := range re.FindAllStringSubmatch(string(b), -1) {
				used[m[1]] = true
				if _, ok := jobMetaRun[m[1]]; !ok {
					t.Errorf("%s: job %q is not in autopilot_jobs.json", f, m[1])
				}
			}
		}
	}
	scan("*.go", regexp.MustCompile(`a\.every\("([^"]+)"`))
	goCount := len(used)
	scan(filepath.Join("..", "..", "..", "server", "src", "*.js"), regexp.MustCompile(`\bevery\('([^']+)'`))
	if goCount != len(jobMetas) || len(used) != len(jobMetas) {
		t.Errorf("jobs in code: go %d, go+node %d; listed %d", goCount, len(used), len(jobMetas))
	}
}

// The Command Center is its own page at /command/; the old owner addresses lead there.
func TestCommandCenterRoutes(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "command"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "index.html"), []byte("store app"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "command", "index.html"), []byte("command center"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "command", "manifest.webmanifest"), []byte(`{"scope":"/command/"}`), 0o644)
	h := spa(dir)
	get := func(p string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", p, nil))
		return w
	}
	for _, p := range []string{"/command", "/admin", "/admin/", "/owner", "/dashboard", "/command/old/deep/link"} {
		w := get(p)
		if w.Code != 302 || w.Header().Get("Location") != "/command/" {
			t.Errorf("%s: %d %q, want 302 /command/", p, w.Code, w.Header().Get("Location"))
		}
	}
	w := get("/command/")
	if w.Code != 200 || !strings.Contains(w.Body.String(), "command center") || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Header().Get("X-Robots-Tag"), "noindex") {
		t.Errorf("/command/: %d %q %v", w.Code, w.Body.String(), w.Header())
	}
	if w := get("/command/manifest.webmanifest"); w.Code != 200 || !strings.Contains(w.Body.String(), "/command/") {
		t.Errorf("manifest: %d", w.Code)
	}
	for _, p := range []string{"/", "/waitlist", "/order", "/b/sometoken"} { // the store app and guest pages stay where they are
		if w := get(p); w.Code != 200 || w.Body.String() != "store app" {
			t.Errorf("%s: %d %q", p, w.Code, w.Body.String())
		}
	}
}

/* ---------- Link v1 against a real database ---------- */

// Needs a Postgres the tests may create databases in (the same TEST_DATABASE_URL as the store tests):
// TEST_DATABASE_URL=postgres://... go test ./internal/server -run Link
// It makes its own fresh database and drops it afterwards.
func testApp(t *testing.T) (*App, *httptest.Server) {
	t.Helper()
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	name := fmt.Sprintf("buzzhub_linktest_%d", os.Getpid())
	_, _ = conn.Exec(ctx, `DROP DATABASE IF EXISTS `+name)
	if _, err := conn.Exec(ctx, `CREATE DATABASE `+name); err != nil {
		conn.Close(ctx)
		t.Skip("can't create a test database:", err)
	}
	u, _ := url.Parse(base)
	u.Path = "/" + name
	dbURL := u.String()
	t.Cleanup(func() {
		_, _ = conn.Exec(context.Background(), `DROP DATABASE IF EXISTS `+name+` WITH (FORCE)`)
		conn.Close(context.Background())
	})
	migrations, _ := filepath.Abs(filepath.Join("..", "..", "migrations"))
	a, err := newApp(ctx, Config{DatabaseURL: dbURL, MigrationsDir: migrations, StaticDir: t.TempDir(), SetupCode: "135790", JWTSecret: strings.Repeat("k", 40)},
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(a.routes())
	t.Cleanup(srv.Close)
	return a, srv
}

func call(t *testing.T, c *http.Client, method, u, key string, body any, hdr ...string) (int, map[string]any, string) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, u, rd)
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	if strings.HasPrefix(u, "/api/watchkeel") || strings.Contains(u, "/api/watchkeel/") {
		if cc := res.Header.Get("Cache-Control"); cc != "no-store" {
			t.Errorf("%s %s: Cache-Control %q", method, u, cc)
		}
	}
	return res.StatusCode, m, string(raw)
}

func TestLinkV1(t *testing.T) {
	a, srv := testApp(t)
	ctx := context.Background()
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar}
	status, jobsURL := srv.URL+"/api/watchkeel/v1/status", srv.URL+"/api/watchkeel/v1/jobs/"

	// No key on the server: the link does not exist.
	t.Setenv("WATCHKEEL_LINK_KEY", "")
	if code, _, _ := call(t, c, "GET", status, "anything", nil); code != 404 {
		t.Fatalf("status without a key set: %d, want 404", code)
	}
	if code, _, _ := call(t, c, "POST", jobsURL+"tab-close", "anything", M{"enabled": false}); code != 404 {
		t.Fatalf("jobs without a key set: %d, want 404", code)
	}

	// First-run setup with demo data, a customer with personal details, an owner with an email sign-in.
	if code, _, raw := call(t, c, "POST", srv.URL+"/api/setup", "", M{"setupCode": "135790", "businessName": "Test Grill", "businessType": "restaurant", "ownerName": "Pat Owner", "pin": "482916", "seed": true}, "X-BuzzHub", "1"); code != 200 {
		t.Fatalf("setup: %d %s", code, raw)
	}
	if err := a.inMain(ctx, func(c *C) error {
		_, err := c.Run(`INSERT INTO customers (name, phone, email, pw_hash) VALUES ('Jordan Privateperson', '5550100123', 'jordan@private.example', 'x')`)
		if err != nil {
			return err
		}
		_, err = c.Run(`UPDATE menu_items SET stock = 0 WHERE id = (SELECT MIN(id) FROM menu_items)`)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	const key = "wk-test-key-0123456789abcdef"
	t.Setenv("WATCHKEEL_LINK_KEY", key)
	for _, k := range []string{"", "wrong", key + "x"} {
		if code, _, _ := call(t, c, "GET", status, k, nil); code != 401 {
			t.Errorf("status with key %q: %d, want 401", k, code)
		}
	}
	if code, _, _ := call(t, c, "POST", jobsURL+"tab-close", "wrong", M{"enabled": false}); code != 401 {
		t.Errorf("job switch with a wrong key: %d, want 401", code)
	}
	code, st, raw := call(t, c, "GET", status, key, nil)
	if code != 200 {
		t.Fatalf("status: %d %s", code, raw)
	}
	if st["app"] != "buzzhub" || st["name"] != "BuzzHub" || !strings.HasSuffix(str(st["command"]), "/command/") {
		t.Errorf("status head: %v %v %v", st["app"], st["name"], st["command"])
	}
	if h, _ := st["health"].(map[string]any); h == nil || h["status"] != "up" {
		t.Errorf("health: %v", st["health"])
	}
	if jobs, _ := st["jobs"].([]any); len(jobs) != len(jobMetas) {
		t.Errorf("jobs: %d, want %d", len(jobs), len(jobMetas))
	}
	if kpis, _ := st["kpis"].([]any); len(kpis) < 3 || len(kpis) > 6 {
		t.Errorf("kpis: %d", len(kpis))
	}
	needs, _ := st["needs"].([]any)
	found := false
	for _, n := range needs {
		if strings.HasSuffix(str(n.(map[string]any)["id"]), ":sold-out") {
			found = true
		}
	}
	if !found {
		t.Errorf("needs should list the sold-out item: %v", needs)
	}
	// nothing personal in the payload
	for _, bad := range []string{"@", "Jordan", "Privateperson", "5550100123", "Pat Owner"} {
		if strings.Contains(raw, bad) {
			t.Errorf("status payload contains %q", bad)
		}
	}

	for _, x := range st["jobs"].([]any) {
		m := x.(map[string]any)
		switch m["scope"] {
		case "account":
			if m["accountsOff"] != float64(0) {
				t.Errorf("%v: accountsOff %v", m["key"], m["accountsOff"])
			}
		case "platform":
			if _, has := m["accountsOff"]; has {
				t.Errorf("%v: platform job with accountsOff", m["key"])
			}
		default:
			t.Errorf("%v: scope %v", m["key"], m["scope"])
		}
	}

	// Switch a platform job off from Watchkeel (no X-BuzzHub header: the link is exempt from the browser check).
	code, j, raw := call(t, c, "POST", jobsURL+"device-cleanup", key, M{"enabled": false})
	if code != 200 || j["enabled"] != false || j["key"] != "device-cleanup" || j["scope"] != "platform" {
		t.Fatalf("switch off: %d %s", code, raw)
	}
	if code, _, _ := call(t, c, "POST", jobsURL+"no-such-job", key, M{"enabled": false}); code != 404 {
		t.Errorf("unknown job: %d, want 404", code)
	}
	if code, _, _ := call(t, c, "POST", jobsURL+"device-cleanup", key, M{}); code != 400 {
		t.Errorf("empty body: %d, want 400", code)
	}
	// persisted and respected: a scheduled run of a switched-off job does nothing
	if a.jobEnabled(ctx, "device-cleanup") {
		t.Fatal("switch was not saved")
	}
	jb := a.jobByKey("device-cleanup")
	a.runJob(ctx, jb, false)
	_, st, _ = call(t, c, "GET", status, key, nil)
	for _, x := range st["jobs"].([]any) {
		m := x.(map[string]any)
		if m["key"] == "device-cleanup" && (m["enabled"] != false || m["lastRun"] != nil) {
			t.Errorf("switched-off job ran or lost its switch: %v", m)
		}
	}
	// run now still works, and records the run
	code, j, raw = call(t, c, "POST", jobsURL+"device-cleanup", key, M{"run": true})
	if code != 200 || j["lastRun"] == nil || j["lastOk"] == nil || j["streak"] != float64(0) {
		t.Errorf("run now: %d %s", code, raw)
	}
	// back on
	if code, j, _ = call(t, c, "POST", jobsURL+"device-cleanup", key, M{"enabled": true}); code != 200 || j["enabled"] != true {
		t.Errorf("switch on: %d %v", code, j)
	}
	// Account jobs belong to each account: no switch and no run now from Watchkeel, and nothing changes.
	for _, body := range []M{{"enabled": false}, {"run": true}, {"enabled": true, "run": true}} {
		if code, j, raw := call(t, c, "POST", jobsURL+"tab-close", key, body); code != 409 || j["error"] != accountOwned || len(j) != 1 {
			t.Errorf("account job %v from Watchkeel: %d %s, want 409", body, code, raw)
		}
	}
	if !a.jobEnabled(ctx, "tab-close") {
		t.Error("refused switch changed something")
	}
	// a scheduled run of an account job goes ahead
	jb2 := a.jobByKey("auto-vip")
	a.runJob(ctx, jb2, false)
	_, st, _ = call(t, c, "GET", status, key, nil)
	for _, x := range st["jobs"].([]any) {
		m := x.(map[string]any)
		if m["key"] == "auto-vip" && m["lastRun"] == nil {
			t.Errorf("enabled job did not record its run: %v", m)
		}
		if m["key"] == "tab-close" && m["lastRun"] != nil {
			t.Errorf("refused run now ran: %v", m)
		}
	}

	// The Command Center's own endpoints need a signed-in owner.
	if code, _, _ := call(t, &http.Client{}, "GET", srv.URL+"/api/staff/command/autopilot", "", nil); code != 401 {
		t.Errorf("autopilot without sign-in: %d", code)
	}
	if code, _, raw := call(t, c, "POST", srv.URL+"/api/auth/login", "", M{"pin": "482916"}, "X-BuzzHub", "1"); code != 200 {
		t.Fatalf("login: %d %s", code, raw)
	}
	code, ap, raw := call(t, c, "GET", srv.URL+"/api/staff/command/autopilot", "", nil)
	if code != 200 || ap["link"] == nil || len(ap["jobs"].([]any)) != len(jobMetas) {
		t.Errorf("autopilot: %d %s", code, raw[:min(len(raw), 300)])
	}
	if code, j, _ = call(t, c, "POST", srv.URL+"/api/staff/command/jobs/device-cleanup", "", M{"enabled": false}, "X-BuzzHub", "1"); code != 200 || j["enabled"] != false {
		t.Errorf("owner switch: %d %v", code, j)
	}
	if code, _, _ := call(t, c, "POST", srv.URL+"/api/staff/command/jobs/device-cleanup", "", M{"enabled": true}); code != 403 {
		t.Errorf("owner switch without the browser header: %d, want 403", code)
	}
	if code, j, _ = call(t, c, "POST", srv.URL+"/api/staff/command/jobs/auto-vip", "", M{"enabled": false}, "X-BuzzHub", "1"); code != 409 || j["error"] != accountOwned {
		t.Errorf("Command Center switching an account job: %d %v, want 409", code, j)
	}
}

func TestJobScopes(t *testing.T) {
	for _, m := range jobMetas {
		if m.Scope != "platform" && m.Scope != "account" {
			t.Errorf("%s: scope %q", m.Key, m.Scope)
		}
	}
	for _, k := range []string{"booking-reminders", "certificates-and-catering", "punch-photo-cleanup", "plate-photo-cleanup", "push-cleanup", "owner-reminders", "quiet-hours"} {
		if !isAccountJob(k) {
			t.Errorf("%s should be an account job", k)
		}
	}
	if isAccountJob("device-cleanup") || isAccountJob("no-such-job") {
		t.Error("device-cleanup is a platform job")
	}
}

// Each location's owner switches account jobs for their own location; only owners can; runs skip that location;
// global pauses from before move to every location.
func TestAccountAutomations(t *testing.T) {
	a, srv := testApp(t)
	ctx := context.Background()
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar}
	const key = "wk-test-key-0123456789abcdef"
	t.Setenv("WATCHKEEL_LINK_KEY", key)
	H := []string{"X-BuzzHub", "1"}
	if code, _, raw := call(t, c, "POST", srv.URL+"/api/setup", "", M{"setupCode": "135790", "businessName": "Test Grill", "businessType": "restaurant", "ownerName": "Pat Owner", "pin": "482916", "seed": true}, H...); code != 200 {
		t.Fatalf("setup: %d %s", code, raw)
	}
	if err := a.db.Migrate(ctx, "second"); err != nil {
		t.Fatal(err)
	}
	if err := a.inMain(ctx, func(c *C) error {
		_, err := c.Run(`INSERT INTO public.locations (slug, name) VALUES ('second', 'Second')`)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	// the owner's list: every account job, all on, no platform jobs
	code, r, raw := call(t, c, "GET", srv.URL+"/api/staff/automations", "", nil)
	if code != 200 {
		t.Fatalf("automations: %d %s", code, raw)
	}
	n := 0
	for _, m := range jobMetas {
		if m.Scope == "account" {
			n++
		}
	}
	list := r["jobs"].([]any)
	if len(list) != n {
		t.Errorf("automations: %d, want %d", len(list), n)
	}
	for _, x := range list {
		m := x.(map[string]any)
		if m["enabled"] != true || m["name"] == "" || m["desc"] == "" || m["key"] == "device-cleanup" {
			t.Errorf("automation %v", m)
		}
	}
	// turn one off for the main location
	if code, r, raw = call(t, c, "PUT", srv.URL+"/api/staff/automations/auto-vip", "", M{"enabled": false}, H...); code != 200 || r["enabled"] != false || r["key"] != "auto-vip" {
		t.Fatalf("turn off: %d %s", code, raw)
	}
	if code, _, _ := call(t, c, "PUT", srv.URL+"/api/staff/automations/device-cleanup", "", M{"enabled": false}, H...); code != 404 {
		t.Errorf("platform job from Automations: %d, want 404", code)
	}
	if code, _, _ := call(t, c, "PUT", srv.URL+"/api/staff/automations/auto-vip", "", M{"enabled": "no"}, H...); code != 400 {
		t.Errorf("bad body: %d, want 400", code)
	}
	_, st, _ := call(t, c, "GET", srv.URL+"/api/watchkeel/v1/status", key, nil)
	for _, x := range st["jobs"].([]any) {
		if m := x.(map[string]any); m["key"] == "auto-vip" && (m["accountsOff"] != float64(1) || m["enabled"] != true) {
			t.Errorf("status after one location turned it off: %v", m)
		}
	}

	// a run leaves out the location that turned it off
	var seen []string
	jb := &job{name: "auto-vip", key: "auto-vip", every: time.Hour, fn: func(c *C) error { seen = append(seen, c.Slug()); return nil }}
	a.runJob(ctx, jb, false)
	if strings.Join(seen, ",") != "second" {
		t.Errorf("ran in %v, want only second", seen)
	}
	// a global switch row from before does not stop an account job
	if err := a.inMain(ctx, func(c *C) error {
		_, err := c.Run(`INSERT INTO autopilot_jobs (key, enabled) VALUES ('auto-vip', 0) ON CONFLICT (key) DO UPDATE SET enabled = 0`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// ... and is moved: off in every location that has no setting of its own yet, then cleared
	moved, err := a.moveGlobalPauses(ctx)
	if err != nil || moved != 1 {
		t.Fatalf("move: %d %v", moved, err)
	}
	if moved, _ = a.moveGlobalPauses(ctx); moved != 0 {
		t.Errorf("second move: %d, want 0", moved)
	}
	if !a.jobEnabled(ctx, "auto-vip") {
		t.Error("global pause not cleared")
	}
	seen = nil
	a.runJob(ctx, jb, false)
	if len(seen) != 0 {
		t.Errorf("ran in %v after the pause moved to every location", seen)
	}
	// main was already off by its owner and stays as it was; the owner can turn it back on
	if code, _, _ := call(t, c, "PUT", srv.URL+"/api/staff/automations/auto-vip", "", M{"enabled": true}, H...); code != 200 {
		t.Errorf("turn on: %d", code)
	}
	seen = nil
	a.runJob(ctx, jb, false)
	if strings.Join(seen, ",") != "main" {
		t.Errorf("ran in %v, want only main", seen)
	}
	// a platform job's pause stays where it is
	if err := a.inMain(ctx, func(c *C) error {
		_, err := c.Run(`INSERT INTO autopilot_jobs (key, enabled) VALUES ('device-cleanup', 0) ON CONFLICT (key) DO UPDATE SET enabled = 0`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if moved, _ = a.moveGlobalPauses(ctx); moved != 0 || a.jobEnabled(ctx, "device-cleanup") {
		t.Error("platform pause moved")
	}

	// managers and staff can't see or change them; nobody signed out can
	if code, _, raw := call(t, c, "POST", srv.URL+"/api/staff/users", "", M{"name": "Max Manager", "role": "manager", "pin": "730194"}, H...); code != 200 {
		t.Fatalf("add manager: %d %s", code, raw)
	}
	mjar, _ := cookiejar.New(nil)
	mc := &http.Client{Jar: mjar}
	if code, _, raw := call(t, mc, "POST", srv.URL+"/api/auth/login", "", M{"pin": "730194"}, H...); code != 200 {
		t.Fatalf("manager login: %d %s", code, raw)
	}
	if code, _, _ := call(t, mc, "GET", srv.URL+"/api/staff/automations", "", nil); code != 403 {
		t.Errorf("manager list: %d, want 403", code)
	}
	if code, _, _ := call(t, mc, "PUT", srv.URL+"/api/staff/automations/auto-vip", "", M{"enabled": false}, H...); code != 403 {
		t.Errorf("manager change: %d, want 403", code)
	}
	if code, _, _ := call(t, &http.Client{}, "GET", srv.URL+"/api/staff/automations", "", nil); code != 401 {
		t.Errorf("signed out: %d, want 401", code)
	}
}
