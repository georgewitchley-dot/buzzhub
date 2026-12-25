package server

import (
	"os"
	"strings"
	"testing"
)

// The test-only payment server address must never be used outside a test run.
func TestFakeProvidersRefused(t *testing.T) {
	for _, kv := range os.Environ() {
		if k, _, _ := strings.Cut(kv, "="); strings.HasPrefix(k, "RAILWAY_") {
			t.Setenv(k, "")
			os.Unsetenv(k)
		}
	}
	t.Setenv("NODE_ENV", "")
	t.Setenv("APP_ENV", "")
	t.Setenv("BUZZHUB_TEST_PROVIDERS", "")
	local := "http://127.0.0.1:8129"
	if why := fakeProvidersRefusal(true, local); why != "BUZZHUB_TEST_PROVIDERS=1 is not set" {
		t.Fatalf("no flag: %q", why)
	}
	t.Setenv("BUZZHUB_TEST_PROVIDERS", "1")
	if why := fakeProvidersRefusal(true, local); why != "" {
		t.Fatalf("all checks pass but refused: %q", why)
	}
	for _, c := range []struct{ raw, want string }{
		{"http://localhost:9000/v1", ""},
		{"https://evil.example.com", "it must be on localhost or 127.0.0.1"},
		{"http://127.0.0.1.example.com", "it must be on localhost or 127.0.0.1"},
		{"http://10.0.0.5:8129", "it must be on localhost or 127.0.0.1"},
		{"ftp://127.0.0.1", "it must be on localhost or 127.0.0.1"},
		{"127.0.0.1:8129", "it is not a web address"},
	} {
		if why := fakeProvidersRefusal(true, c.raw); why != c.want {
			t.Errorf("%s: %q, want %q", c.raw, why, c.want)
		}
	}
	if why := fakeProvidersRefusal(false, local); why != "the provider is not in test (sandbox) mode" {
		t.Errorf("live keys: %q", why)
	}
	t.Setenv("NODE_ENV", "production")
	if why := fakeProvidersRefusal(true, local); why != "this is a production server" {
		t.Errorf("production: %q", why)
	}
	t.Setenv("NODE_ENV", "")
	t.Setenv("RAILWAY_PROJECT_ID", "x")
	if why := fakeProvidersRefusal(true, local); why != "this server runs on Railway" {
		t.Errorf("railway: %q", why)
	}
}
