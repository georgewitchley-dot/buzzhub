package server

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// The phone alert kinds are one list, shared by both servers.
func TestPushKindListsMatch(t *testing.T) {
	node, err := os.ReadFile(filepath.Join("..", "..", "..", "server", "src", "push-kinds.json"))
	if err != nil {
		t.Skip("Node server not next to the backend:", err)
	}
	if !bytes.Equal(node, pushKindsJSON) {
		t.Fatal("server/src/push-kinds.json and backend/internal/server/push_kinds.json differ")
	}
	keys, tags := map[string]bool{}, map[string]string{}
	always := 0
	for _, k := range pushKinds {
		if k.Key == "" || k.Label == "" || k.Help == "" {
			t.Errorf("incomplete kind %+v", k)
		}
		if keys[k.Key] {
			t.Errorf("duplicate kind %s", k.Key)
		}
		keys[k.Key] = true
		if k.Always {
			always++
		}
		for _, tg := range k.Tags {
			if other, ok := tags[tg]; ok {
				t.Errorf("tag %q is in both %s and %s", tg, other, k.Key)
			}
			tags[tg] = k.Key
		}
	}
	if !keys["other"] || pushKindAlways("other") {
		t.Error(`there must be an "other" kind people can turn off`)
	}
	if always != 1 || !pushKindAlways("safety") {
		t.Error("safety and security must be the one kind that is always on")
	}
	for tag, want := range map[string]string{"sendhome": "sendhome", "price-result-12": "prices", "goal-2026-12-23": "goal", "pest-4": "safety",
		"pest-due": "pest", "ot:3:2026-12-21": "sendhome", "watch-note-9": "notes", "binder-open-2": "binder", "safety-due": "checks", "nope": "other"} {
		if got := pushKindOf(tag); got != want {
			t.Errorf("pushKindOf(%q) = %s, want %s", tag, got, want)
		}
	}
}

// pushTagScanner finds the tag of every push to the team in one server's source: a literal tag ("x"), the fixed start
// of a built tag ("x-*"), from the payload of each push call or the tag argument of a helper that pushes.
type pushTagScanner struct {
	push   map[string]int                    // push call name -> index of its payload argument
	tagKey *regexp.Regexp                    // the tag field inside a payload
	defOf  func(string) string               // a variable name -> the pattern that starts its definition
	helper map[string]int                    // helper call name -> index of its tag argument
	deflt  map[string]string                 // helper (or "file:helper") -> tag used when the argument is left out
	file   map[string]int                    // "file:helper" -> index of the tag argument there (-1: that helper fixes its own tag)
	lit    func(string) (string, bool, bool) // argument text -> tag, is a start, ok
}

var pushIdent = regexp.MustCompile(`^[A-Za-z_]\w*`)

func (s pushTagScanner) calls(src, name string) [][]int {
	out := [][]int{}
	pre := `(?:^|[^\w])`              // also h.pushToUsers?.( and G.alertOwners?.(
	if strings.HasPrefix(name, ".") { // a Go method: c.a.pushToUsers(
		pre = ""
	}
	for _, loc := range regexp.MustCompile(pre+regexp.QuoteMeta(name)+`(?:\?\.)?\(`).FindAllStringIndex(src, -1) {
		line := src[strings.LastIndex(src[:loc[0]+1], "\n")+1 : loc[1]]
		if strings.Contains(line, "func ") || strings.Contains(line, "const "+strings.TrimPrefix(name, ".")+" =") || strings.Contains(line, "function ") || strings.Contains(line, "import ") {
			continue // the helper itself
		}
		out = append(out, loc)
	}
	return out
}

func (s pushTagScanner) scan(t *testing.T, glob string) map[string]bool {
	found := map[string]bool{}
	files, _ := filepath.Glob(glob)
	if len(files) == 0 {
		t.Skip("no sources at", glob)
	}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, _ := os.ReadFile(f)
		src, base := string(b), filepath.Base(f)
		add := func(arg, where string) {
			tag, start, ok := s.lit(arg)
			if !ok {
				t.Errorf("%s: %s: a tag the test cannot read: %.80s", base, where, arg)
				return
			}
			if start {
				tag += "*"
			}
			found[tag] = true
		}
		// value: the tag expression of a push at offset at; resolves the variable "key" to its literal(s)
		value := func(v string, at int, where string) {
			id := pushIdent.FindString(v)
			if id == "" || id == "fmt" || id != v {
				add(v, where)
				return
			}
			switch id {
			case "tag", "url": // a helper passing its own argument on; its calls are checked below
			case "key":
				before := src[:at]
				if i := strings.LastIndex(before, s.defOf("key")); i >= 0 && at-i < 1200 {
					add(strings.TrimSpace(strings.SplitN(before[i+len(s.defOf("key")):], "\n", 2)[0]), where)
					return
				}
				n := 0
				for _, loc := range s.calls(src, "fire") {
					if a := pushCallArgs(src[loc[1]:]); len(a) > 0 && a[0] != "key" {
						add(a[0], where+" fire()")
						n++
					}
				}
				if n == 0 {
					t.Errorf("%s: %s: tag key with no key to read", base, where)
				}
			default:
				t.Errorf("%s: %s: tag from %s, which the test cannot read", base, where, id)
			}
		}
		for name, pi := range s.push {
			for _, loc := range s.calls(src, name) {
				args := pushCallArgs(src[loc[1]:])
				if pi >= len(args) {
					t.Errorf("%s: %s call without a payload", base, name)
					continue
				}
				body, at := args[pi], loc[1]
				if id := pushIdent.FindString(body); id != "" && id != "M" {
					i := strings.LastIndex(src[:loc[0]], s.defOf(id))
					if i < 0 && strings.Contains(src[max(0, loc[0]-300):loc[0]], id+" M)") {
						continue // a helper's own payload argument (sideworkPush); its calls are scanned above
					}
					if i < 0 {
						t.Errorf("%s: %s payload %s not found", base, name, id)
						continue
					}
					body, at = src[i:min(len(src), i+900)], i
				}
				m := s.tagKey.FindStringIndex(body)
				if m == nil {
					if strings.Contains(body, "tag,") || strings.Contains(body, "tag }") {
						continue // { title, body, tag, url }: a helper; its calls are checked below
					}
					t.Errorf("%s: %s call without a tag: %.80s", base, name, body)
					continue
				}
				if v := pushCallArgs(body[m[1]:]); len(v) > 0 {
					value(v[0], at, name)
				}
			}
		}
		for name, idx := range s.helper {
			if v, ok := s.file[base+":"+name]; ok {
				idx = v
			}
			if idx < 0 {
				continue
			}
			for _, loc := range s.calls(src, name) {
				args := pushCallArgs(src[loc[1]:])
				d, hasD := s.deflt[base+":"+name]
				if !hasD {
					d, hasD = s.deflt[name]
				}
				if idx < len(args) && hasD && (args[idx] == `""` || args[idx] == "''") {
					found[d] = true // Go's alertOwners(…, "") is Node's alertOwners(…) with the default tag
				} else if idx < len(args) {
					value(args[idx], loc[1], name)
				} else if hasD {
					found[d] = true
				} else if d, ok := s.deflt[name]; ok {
					found[d] = true
				} else if d, ok := s.deflt[name]; ok {
					found[d] = true
				} else {
					t.Errorf("%s: %s call without a tag", base, name)
				}
			}
		}
	}
	return found
}

// pushCallArgs splits the arguments of a call (text just after its opening parenthesis) at top-level commas.
func pushCallArgs(s string) []string {
	args, depth, start := []string{}, 0, 0
	for i := 0; i < len(s); i++ {
		switch ch := s[i]; ch {
		case '\'', '"', '`':
			for i++; i < len(s) && s[i] != ch; i++ {
				if s[i] == '\\' {
					i++
				} else if ch == '`' && s[i] == '$' && i+1 < len(s) && s[i+1] == '{' {
					d := 0
					for ; i < len(s); i++ {
						if s[i] == '{' {
							d++
						} else if s[i] == '}' {
							if d--; d == 0 {
								break
							}
						}
					}
				}
			}
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			if depth == 0 {
				if a := strings.TrimSpace(s[start:i]); a != "" {
					args = append(args, a)
				}
				return args
			}
			depth--
		case ',':
			if depth == 0 {
				args = append(args, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
	}
	return args
}

var (
	jsTagLit  = regexp.MustCompile("^'([^']*)'$")
	jsTagTmpl = regexp.MustCompile("^`([^`$]*)(\\$\\{)?")
	goTagLit  = regexp.MustCompile(`^"([^"]*)"\s*(\+)?`)
	goTagFmt  = regexp.MustCompile(`^fmt\.Sprintf\("([^"%]*)(%)?`)
)

// Every push to the team, in both servers, has a tag listed in push_kinds.json, and both servers use the same tags.
func TestEveryPushHasAKind(t *testing.T) {
	node := pushTagScanner{
		push:   map[string]int{"pushToUsers": 1},
		tagKey: regexp.MustCompile(`\btag:\s*`),
		defOf:  func(id string) string { return "const " + id + " = " },
		helper: map[string]int{"tellManagers": 3, "alertOwners": 2, "tellMgrs": 2},
		deflt:  map[string]string{"alertOwners": "security", "plus.js:tellManagers": "plus", "upkeep.js:tellManagers": "upkeep"},
		file:   map[string]int{"keycheck.js:tellManagers": 2, "house.js:tellManagers": -1, "people.js:tellManagers": -1},
		lit: func(a string) (string, bool, bool) {
			if m := jsTagLit.FindStringSubmatch(a); m != nil {
				return m[1], false, true
			}
			if m := jsTagTmpl.FindStringSubmatch(a); m != nil && m[1] != "" {
				return m[1], m[2] != "", true
			}
			return "", false, false
		},
	}
	goS := pushTagScanner{
		push:   map[string]int{".pushToUsers": 3, ".sideworkPush": 1},
		tagKey: regexp.MustCompile(`"tag":\s*`),
		defOf:  func(id string) string { return id + " := " },
		deflt:  map[string]string{".alertOwners": "security"},
		helper: map[string]int{".plusTellManagers": 3, ".teamdeskTellManagers": 3, ".upkeepTellManagers": 3, ".keycheckTell": 2, ".alertOwners": 2, ".frontlineTellMgrs": 2},
		file:   map[string]int{"keycheck.go:.upkeepTellManagers": -1},
		lit: func(a string) (string, bool, bool) {
			if m := goTagFmt.FindStringSubmatch(a); m != nil && m[1] != "" {
				return m[1], m[2] != "", true
			}
			if m := goTagLit.FindStringSubmatch(a); m != nil {
				return m[1], m[2] != "", true
			}
			return "", false, false
		},
	}
	nodeTags := node.scan(t, filepath.Join("..", "..", "..", "server", "src", "*.js"))
	goTags := goS.scan(t, "*.go")
	listed := func(tag string) bool {
		for _, k := range pushKinds {
			for _, tg := range k.Tags {
				if tg == tag || (strings.HasSuffix(tg, "*") && strings.HasPrefix(strings.TrimSuffix(tag, "*"), strings.TrimSuffix(tg, "*"))) {
					return true
				}
			}
		}
		return false
	}
	for name, tags := range map[string]map[string]bool{"Node": nodeTags, "Go": goTags} {
		for tag := range tags {
			if !listed(tag) {
				t.Errorf("%s push tag %q is not in push_kinds.json", name, tag)
			}
		}
	}
	diff := func(a, b map[string]bool) []string {
		out := []string{}
		for k := range a {
			if !b[k] {
				out = append(out, k)
			}
		}
		sort.Strings(out)
		return out
	}
	if d := diff(nodeTags, goTags); len(d) > 0 {
		t.Errorf("tags only in the Node server: %v", d)
	}
	if d := diff(goTags, nodeTags); len(d) > 0 {
		t.Errorf("tags only in the Go server: %v", d)
	}
	if len(nodeTags) < 60 {
		t.Errorf("only %d tags found in the Node server; the scan is broken", len(nodeTags))
	}
}
