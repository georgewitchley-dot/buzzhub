package server

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The accountant allowlist is one file, shared by both servers, and lists only GET routes that exist.
func TestAccountantRoutesMatchNode(t *testing.T) {
	node, err := os.ReadFile(filepath.Join("..", "..", "..", "server", "src", "accountant-routes.json"))
	if err != nil {
		t.Skip("Node server not next to the backend:", err)
	}
	if !bytes.Equal(node, accountantRoutesJSON) {
		t.Fatal("server/src/accountant-routes.json and backend/internal/server/accountant_routes.json differ")
	}
	if accountantList.Message != "Accountants can only look at reports." || len(accountantList.Routes) < 10 {
		t.Fatalf("unexpected list: %q, %d routes", accountantList.Message, len(accountantList.Routes))
	}
	gor := map[string]bool{}
	for _, s := range readTree(t, ".", ".go") {
		for _, m := range goRouteRe.FindAllStringSubmatch(s, -1) {
			p := m[3]
			if strings.Contains(m[1], "staff") {
				p = "/api/staff" + p
			}
			gor[m[2]+" "+goParamRe.ReplaceAllString(p, "{}")] = true
		}
	}
	seen := map[string]bool{}
	for _, r := range accountantList.Routes {
		if seen[r] {
			t.Errorf("listed twice: %s", r)
		}
		seen[r] = true
		if !strings.HasPrefix(r, "GET /api/staff/") {
			t.Errorf("accountants may only read staff pages: %s", r)
		}
		m, p, _ := strings.Cut(r, " ")
		segs := strings.Split(p, "/")
		for i, s := range segs {
			if strings.HasPrefix(s, ":") {
				segs[i] = "{}"
			}
		}
		if !gor[m+" "+strings.Join(segs, "/")] {
			t.Errorf("no such route: %s", r)
		}
	}
}

func TestAccountantMay(t *testing.T) {
	for _, c := range []struct {
		m, p string
		ok   bool
	}{
		{"GET", "/api/staff/reports/sales-tax", true},
		{"HEAD", "/api/staff/reports/sales-tax", true},
		{"GET", "/api/staff/reports/sales-tax/periods", true},
		{"GET", "/api/staff/emails", true},
		{"GET", "/api/staff/emails/4", false},
		{"POST", "/api/staff/reports/sales-tax/filed", false},
		{"POST", "/api/staff/accountant-pack", false},
		{"GET", "/api/staff/users", false},
		{"GET", "/api/staff/reports/sales-tax/", false},
		{"PUT", "/api/staff/settings", false},
		{"GET", "/api/staff/command/today", false},
	} {
		if got := accountantMay(c.m, c.p); got != c.ok {
			t.Errorf("%s %s: got %v", c.m, c.p, got)
		}
	}
}
