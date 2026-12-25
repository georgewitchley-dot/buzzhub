package server

// Round 60: the read-only accountant role. accountant_routes.json (the same file as server/src/accountant-routes.json,
// TestAccountantRoutesMatchNode) lists the ONLY requests an accountant may make: method and full path, a segment
// starting with ':' matching any one segment. a.staff checks it for every staff route (requireAuth in security.js),
// whatever role the route asks for; everything else answers 403 "Accountants can only look at reports.". Owners add
// and remove accountants (POST /users, PUT /users/{id}), at most 3 active.

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
)

//go:embed accountant_routes.json
var accountantRoutesJSON []byte

const accountantMax = 3

type accountantPattern struct {
	method string
	segs   []string
}

var accountantList = func() (out struct {
	Message  string   `json:"message"`
	Routes   []string `json:"routes"`
	patterns []accountantPattern
}) {
	if err := json.Unmarshal(accountantRoutesJSON, &out); err != nil {
		panic("accountant_routes.json: " + err.Error())
	}
	for _, r := range out.Routes {
		m, p, _ := strings.Cut(r, " ")
		out.patterns = append(out.patterns, accountantPattern{m, strings.Split(p, "/")})
	}
	return out
}()

// accountantMay: an accountant may make this request (HEAD counts as GET).
func accountantMay(method, path string) bool {
	if method == "HEAD" {
		method = "GET"
	}
	segs := strings.Split(path, "/")
	for _, x := range accountantList.patterns {
		if x.method != method || len(x.segs) != len(segs) {
			continue
		}
		ok := true
		for i, s := range x.segs {
			if strings.HasPrefix(s, ":") {
				if segs[i] == "" {
					ok = false
					break
				}
			} else if s != segs[i] {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

// accountantRule: only owners add or change accountants, and at most accountantMax are active (exceptID: the person
// being changed).
func (c *C) accountantRule(exceptID int64) error {
	if c.U.Role != "owner" {
		return forbidden("Only the owner can add an accountant")
	}
	if exceptID == 0 {
		exceptID = -1
	}
	n, err := c.N(`SELECT COUNT(*) c FROM users WHERE role = 'accountant' AND active = 1 AND id <> ?`, exceptID)
	if err != nil {
		return err
	}
	if n >= accountantMax {
		return conflict(fmt.Sprintf("You can have up to %d accountants. Turn one off first.", accountantMax))
	}
	return nil
}
