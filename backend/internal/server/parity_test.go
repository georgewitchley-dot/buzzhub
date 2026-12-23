package server

// Keeps the Node server (server/src, live today) and this Go server in step, so a fix or a new feature can't land
// on one and be forgotten on the other. These read the Node source directly; they need no database.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

func readTree(t *testing.T, root, ext string) map[string]string {
	t.Helper()
	if _, err := os.Stat(root); err != nil {
		t.Skip("no " + root + " here (the Node source is only in the full repository)")
	}
	out := map[string]string{}
	err := filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() && info.Name() == "node_modules" {
			return filepath.SkipDir
		}
		if !info.IsDir() && strings.HasSuffix(p, ext) && !strings.HasSuffix(p, "_test.go") {
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			out[p] = string(b)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

var (
	nodeRouteRe = regexp.MustCompile("\\b(app|staff|cc|command|router|r)\\.(get|post|put|patch|delete)\\(\\s*['\"`]([^'\"`]+)['\"`]")
	nodeParamRe = regexp.MustCompile(`:(\w+)`)
	goRouteRe   = regexp.MustCompile(`(rt\.pub|rt\.staff|mux\.Handle(?:Func)?|\.pub|\.staff)\(\s*"(GET|POST|PUT|PATCH|DELETE) ([^"]+)"`)
	goParamRe   = regexp.MustCompile(`\{[^}]+\}`)
)

// TestRoutesMatchNode: every API route the Node server answers, the Go server answers too, and no more.
func TestRoutesMatchNode(t *testing.T) {
	node := map[string]string{}
	for f, s := range readTree(t, filepath.Join("..", "..", "..", "server", "src"), ".js") {
		for _, m := range nodeRouteRe.FindAllStringSubmatch(s, -1) {
			p := m[3]
			if m[1] == "staff" {
				p = "/api/staff" + p
			} else if !strings.HasPrefix(p, "/") {
				continue
			}
			node[strings.ToUpper(m[2])+" "+nodeParamRe.ReplaceAllString(p, "{}")] = filepath.Base(f)
		}
	}
	gor := map[string]string{}
	for f, s := range readTree(t, ".", ".go") {
		for _, m := range goRouteRe.FindAllStringSubmatch(s, -1) {
			p := m[3]
			if strings.Contains(m[1], "staff") {
				p = "/api/staff" + p
			}
			gor[m[2]+" "+goParamRe.ReplaceAllString(p, "{}")] = filepath.Base(f)
		}
	}
	if len(node) < 500 {
		t.Fatalf("only found %d Node routes; has server/src moved?", len(node))
	}
	var missing, extra []string
	for r, f := range node {
		if _, ok := gor[r]; !ok {
			missing = append(missing, r+"  (Node "+f+")")
		}
	}
	for r, f := range gor {
		if _, ok := node[r]; !ok {
			extra = append(extra, r+"  (Go "+f+")")
		}
	}
	sort.Strings(missing)
	sort.Strings(extra)
	for _, r := range missing {
		t.Errorf("only on the Node server: %s", r)
	}
	for _, r := range extra {
		t.Errorf("only on the Go server: %s", r)
	}
}

// TestLicenseListsMatchNode: license.go uses exactly the lists in server/src/license.js.
func TestLicenseListsMatchNode(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "server", "src", "license.js"))
	if err != nil {
		t.Skip("no server/src/license.js here (the Node source is only in the full repository)")
	}
	js := string(b)
	strs := regexp.MustCompile(`'([^']*)'`)
	list := func(name string) []string {
		m := regexp.MustCompile(`(?s)const ` + name + ` = (?:new Set\()?\[(.*?)\]`).FindStringSubmatch(js)
		if m == nil {
			t.Fatalf("license.js has no %s list", name)
		}
		var out []string
		for _, s := range strs.FindAllStringSubmatch(m[1], -1) {
			out = append(out, s[1])
		}
		sort.Strings(out)
		return out
	}
	keys := func(m map[string]bool) []string {
		var out []string
		for k := range m {
			out = append(out, k)
		}
		sort.Strings(out)
		return out
	}
	pages := append([]string{}, licPublicPages...)
	sort.Strings(pages)
	for _, c := range []struct {
		name      string
		node, go_ []string
	}{
		{"WRITE_OK", list("WRITE_OK"), keys(licWriteOK)},
		{"SUSPENDED_READ_OK", list("SUSPENDED_READ_OK"), keys(licSuspendedReadOK)},
		{"PUBLIC_PAGES", list("PUBLIC_PAGES"), pages},
	} {
		if strings.Join(c.node, "|") != strings.Join(c.go_, "|") {
			t.Errorf("%s differs:\n  license.js: %v\n  license.go: %v", c.name, c.node, c.go_)
		}
	}
	for _, s := range []string{licReadonlyReason, licSuspendedReason} {
		if !strings.Contains(js, s) {
			t.Errorf("license.js does not use the message %q", s)
		}
	}
}
