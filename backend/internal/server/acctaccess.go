package server

// Port of acctaccess.js (round 62): what accountants looked at.
//   - Every request an accountant makes that the allowlist lets through (a.staff, server.go; requireAuth in Node) is
//     recorded in accountant_access (migrations/0088): who, when, method and path, IP. The query is dropped except
//     month, from and to (dates only). Repeats of the same request by the same person within 10 minutes of the first
//     one are folded into that row (hits, last_at). The entry is kept even when the route answers an error.
//   - Kept 180 days (job "accountant access cleanup", daily).
//   - Sign-ins and sign-outs come from the existing audit entries (auth.login, auth.lock).
//   - GET /accountant-access?days=30 (owner only; 1 to 180 days): the list, and per accountant the last sign-in.

import (
	"context"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func init() { modules = append(modules, (*App).registerAcctAccess) }

const acctaccessKeepDays = 180

var acctaccessDateish = regexp.MustCompile(`^\d{4}-\d{2}(-\d{2})?$`)

// acctaccessPath: the path to record, plus only month/from/to when they look like dates (at most 300 characters).
func acctaccessPath(path, rawQuery string) string {
	q, _ := url.ParseQuery(rawQuery)
	kept := []string{}
	for _, k := range []string{"month", "from", "to"} {
		if v := q.Get(k); acctaccessDateish.MatchString(v) {
			kept = append(kept, k+"="+v)
		}
	}
	if len(kept) > 0 {
		path += "?" + strings.Join(kept, "&")
	}
	if u := utf16.Encode([]rune(path)); len(u) > 300 {
		path = string(utf16.Decode(u[:300]))
	}
	return path
}

// acctaccessLog records one accountant request (folded into the same person's same request from the last 10 minutes).
func acctaccessLog(ctx context.Context, tx *store.Tx, u *auth.User, method, path, rawQuery, ip string) error {
	if method == "HEAD" {
		method = "GET"
	}
	p := acctaccessPath(path, rawQuery)
	r, err := tx.All(ctx, `SELECT id FROM accountant_access WHERE user_id = ? AND method = ? AND path = ? AND at >= datetime('now', '-10 minutes') ORDER BY id DESC LIMIT 1`, u.ID, method, p)
	if err != nil {
		return err
	}
	if len(r) > 0 {
		_, err = tx.Run(ctx, `UPDATE accountant_access SET hits = hits + 1, last_at = datetime('now') WHERE id = ?`, r[0]["id"])
		return err
	}
	var ipv any
	if ip != "" {
		ipv = ip
	}
	_, err = tx.Run(ctx, `INSERT INTO accountant_access (user_id, user_name, method, path, ip) VALUES (?, ?, ?, ?, ?)`, u.ID, u.Name, method, p, ipv)
	return err
}

// acctaccessDays: ?days like Node's Number(x), a whole number from 1 to 180, else 30.
func acctaccessDays(q string) int {
	s := strings.TrimSpace(q)
	if s == "" {
		return 30
	}
	n, err := strconv.ParseFloat(s, 64)
	if err != nil || n != math.Trunc(n) || n < 1 || n > acctaccessKeepDays {
		return 30
	}
	return int(n)
}

func (a *App) registerAcctAccess(rt *router) {
	rt.staff("GET /accountant-access", "owner", func(c *C) error {
		days := acctaccessDays(c.Q("days"))
		since := fmt.Sprintf("-%d days", days)
		rows, err := c.All(`SELECT * FROM accountant_access WHERE last_at >= datetime('now', ?) ORDER BY last_at DESC, id DESC LIMIT 500`, since)
		if err != nil {
			return err
		}
		list := []M{}
		for _, r := range rows {
			list = append(list, M{"id": r["id"], "userId": r["user_id"], "name": str(r["user_name"]), "method": r["method"], "path": r["path"], "ip": str(r["ip"]),
				"at": r["at"], "lastAt": r["last_at"], "hits": r["hits"]})
		}
		signs, err := c.All(`SELECT a.user_id, a.action, a.ts, a.ip FROM audit a JOIN users u ON u.id = a.user_id
      WHERE u.role = 'accountant' AND a.action IN ('auth.login', 'auth.lock') AND a.ts >= datetime('now', ?) ORDER BY a.ts DESC, a.id DESC LIMIT 200`, since)
		if err != nil {
			return err
		}
		users, err := c.All(`SELECT id, name, active FROM users WHERE role = 'accountant' ORDER BY active DESC, name, id`)
		if err != nil {
			return err
		}
		accountants := []M{}
		names := map[int64]string{}
		for _, u := range users {
			last := func(action string) (any, error) {
				r, err := c.One(`SELECT ts FROM audit WHERE user_id = ? AND action = ? ORDER BY ts DESC, id DESC LIMIT 1`, u["id"], action)
				if err != nil || r == nil {
					return nil, err
				}
				return orNil(r["ts"]), nil
			}
			in, err := last("auth.login")
			if err != nil {
				return err
			}
			out, err := last("auth.lock")
			if err != nil {
				return err
			}
			var requests int64
			var lastSeen any
			seen := ""
			for _, x := range list {
				if i64(x["userId"]) == i64(u["id"]) {
					requests += i64(x["hits"])
					if s := str(x["lastAt"]); s > seen {
						seen = s
					}
					lastSeen = seen
				}
			}
			names[i64(u["id"])] = str(u["name"])
			accountants = append(accountants, M{"id": u["id"], "name": u["name"], "active": truthy(u["active"]), "lastSignIn": in, "lastSignOut": out, "requests": requests, "lastSeen": lastSeen})
		}
		signIns := []M{}
		for _, s := range signs {
			what := "out"
			if str(s["action"]) == "auth.login" {
				what = "in"
			}
			signIns = append(signIns, M{"userId": s["user_id"], "name": names[i64(s["user_id"])], "what": what, "at": s["ts"], "ip": str(s["ip"])})
		}
		return c.JSON(M{"days": days, "keepDays": acctaccessKeepDays, "accountants": accountants, "list": list, "signIns": signIns})
	})
	a.every("accountant access cleanup", 24*time.Hour, func(c *C) error {
		_, err := c.Run(`DELETE FROM accountant_access WHERE last_at < datetime('now', ?)`, fmt.Sprintf("-%d days", acctaccessKeepDays))
		return err
	})
}
