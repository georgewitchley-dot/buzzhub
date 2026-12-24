package server

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Port of custimport.js: adding a business's existing customers in bulk (a list from their old
// system). It only ever adds: a customer who is already here is left exactly as they are. Nobody
// added here gets a login, an email, a text or a welcome gift, and offers stay off unless their row
// says yes.

func init() { modules = append(modules, (*App).registerCustImport) }

const (
	custImportMax = 200 // rows per request; send the list in batches
	custNoLogin   = "!" // not a password hash, so no password can ever match it
)

var custOdd = regexp.MustCompile(`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`)

func custDigits(v any) string {
	d := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, str(v))
	if len(d) < 7 {
		return ""
	}
	return d[max(0, len(d)-10):]
}

var custImportFields = []struct {
	key    string
	schema valid.Schema
	reason string
}{
	{"name", valid.String().Trim().Min(1).Max(40), "No name, or it is longer than 40 characters"},
	{"email", valid.String().Trim().Lower().Max(120).Email(), "Email looks wrong"},
	{"phone", valid.String().Trim().Max(20).Regex(phoneRE).Nullable().Optional(), "Phone looks wrong"},
	{"birthday", valid.String().Regex(crmBirthdayRE).Nullable().Optional().Or(valid.Literal("")), "Birthday looks wrong"},
	{"notes", valid.String().Trim().Max(500).Nullable().Optional(), "Notes are longer than 500 characters"},
	{"marketing", valid.Bool().Nullable().Optional(), "The yes or no for offers looks wrong"},
}

func custImportRow(raw any) (M, string) {
	in, ok := raw.(map[string]any)
	if !ok {
		return nil, "This row is empty"
	}
	if e, _ := in["email"].(string); strings.TrimSpace(e) == "" {
		return nil, "No email. Customers are kept by their email address."
	}
	for _, k := range []string{"name", "email", "phone", "notes"} {
		if v, _ := in[k].(string); custOdd.MatchString(v) {
			return nil, "It has characters that can't be kept"
		}
	}
	out := M{}
	for _, f := range custImportFields {
		one := map[string]any{}
		if v, ok := in[f.key]; ok {
			one[f.key] = v
		}
		got, err := valid.Obj(valid.Object(map[string]valid.Schema{f.key: f.schema}), one)
		if err != nil {
			return nil, f.reason
		}
		out[f.key] = got[f.key]
	}
	return out, ""
}

// custClaim takes over an imported row when that person makes their own account. Only a row nobody
// has used: no sign-in and no history, because an email typed on the sign-up page isn't proof of who
// is typing. What the list said about them (phone, birthday, offers) is replaced by what they typed,
// so sign-up never shows a stranger someone else's details. 0 means there is nothing to take over.
func (c *C) custClaim(b M, pwHash string) (int64, error) {
	var has []string
	for _, t := range []string{"orders", "bookings", "guests", "memberships", "punch_cards", "rewards", "feedback", "booking_wishes"} {
		has = append(has, "EXISTS (SELECT 1 FROM "+t+" x WHERE x.customer_id = customers.id)")
	}
	r, err := c.One(`SELECT id FROM customers WHERE email = ? AND pw_hash = ? AND last_login_at IS NULL AND visits = 0 AND card_token IS NULL
		AND NOT (`+strings.Join(has, " OR ")+`)`, b["email"], custNoLogin)
	if err != nil || r == nil {
		return 0, err
	}
	res, err := c.Run(`UPDATE customers SET name = ?, phone = ?, pw_hash = ?, birthday = NULL, marketing_opt_in = 0 WHERE id = ? AND pw_hash = ?`,
		b["name"], orNil(b["phone"]), pwHash, r["id"], custNoLogin)
	if err != nil || res.Changes == 0 {
		return 0, err
	}
	return i64(r["id"]), nil
}

func (c *C) custNoLoginYet(email any) (bool, error) {
	n, err := c.N(`SELECT COUNT(*) FROM customers WHERE email = ? AND pw_hash = ?`, email, custNoLogin)
	return n > 0, err
}

func (a *App) registerCustImport(rt *router) {
	schema := valid.Object(map[string]valid.Schema{"dryRun": valid.Bool().Optional(), "rows": valid.Array(valid.Any()).Min(1).Max(custImportMax)})
	rt.staff("POST /customers/import", "manager", func(c *C) error {
		b, err := c.Body(schema)
		if err != nil {
			return err
		}
		dry := truthy(b["dryRun"])
		have, err := c.All(`SELECT email, phone FROM customers`)
		if err != nil {
			return err
		}
		emails, phones := map[string]bool{}, map[string]bool{}
		for _, r := range have {
			emails[strings.ToLower(str(r["email"]))] = true
			if d := custDigits(r["phone"]); d != "" {
				phones[d] = true
			}
		}
		added, there, notUsed, results := 0, 0, 0, []any{}
		for i, raw := range b["rows"].([]any) {
			row, reason := custImportRow(raw)
			if reason != "" {
				notUsed++
				results = append(results, M{"i": i, "status": "bad", "reason": reason})
				continue
			}
			email, d, match := str(row["email"]), custDigits(row["phone"]), ""
			if emails[email] {
				match = "email"
			} else if d != "" && phones[d] {
				match = "phone"
			}
			if match == "" && !dry {
				offers := 0
				if truthy(row["marketing"]) {
					offers = 1
				}
				res, err := c.Run(`INSERT OR IGNORE INTO customers (name, email, phone, pw_hash, birthday, notes, marketing_opt_in) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					row["name"], email, orNil(row["phone"]), custNoLogin, orNil(row["birthday"]), orNil(row["notes"]), offers)
				if err != nil {
					return err
				}
				if res.Changes == 0 { // someone added them this very moment
					match = "email"
				}
			}
			if match != "" {
				there++
				results = append(results, M{"i": i, "status": "there", "match": match})
				continue
			}
			emails[email] = true
			if d != "" {
				phones[d] = true
			}
			added++
			results = append(results, M{"i": i, "status": "new"})
		}
		if !dry { // numbers only: the activity log never repeats the list
			if err := c.Audit("customer.import", fmt.Sprintf("%d added, %d already here, %d not used", added, there, notUsed)); err != nil {
				return err
			}
			if added > 0 {
				c.Notify("customers")
			}
		}
		return c.JSON(M{"dryRun": dry, "added": added, "there": there, "bad": notUsed, "results": results})
	})
}
