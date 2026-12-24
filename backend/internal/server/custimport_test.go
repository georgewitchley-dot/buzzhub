package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestCustImportRows(t *testing.T) {
	good := map[string]any{"name": " Ann Sample ", "email": "Ann@Sample.example ", "phone": "(717) 555-0101", "birthday": "03-14", "marketing": true}
	row, reason := custImportRow(good)
	if reason != "" || row["name"] != "Ann Sample" || row["email"] != "ann@sample.example" || row["marketing"] != true {
		t.Fatalf("%v %q", row, reason)
	}
	for _, bad := range []any{nil, "x", map[string]any{"name": "Ann"}, map[string]any{"name": "", "email": "a@b.example"}, map[string]any{"name": "Ann", "email": "nope"},
		map[string]any{"name": "Ann\x00", "email": "a@b.example"}, map[string]any{"name": strings.Repeat("a", 41), "email": "a@b.example"},
		map[string]any{"name": "Ann", "email": "a@b.example", "phone": "call me"}, map[string]any{"name": "Ann", "email": "a@b.example", "birthday": "13-01"},
		map[string]any{"name": "Ann", "email": "a@b.example", "marketing": "yes"}} {
		if _, reason := custImportRow(bad); reason == "" {
			t.Errorf("%v was taken", bad)
		} else if strings.Contains(reason, "a@b") || strings.Contains(reason, "Ann") {
			t.Errorf("a reason repeats the row: %q", reason)
		}
	}
	if custDigits("+1 (717) 555-0101") != custDigits("717.555.0101") || custDigits("911") != "" {
		t.Error("phone digits")
	}
}

// Needs TEST_DATABASE_URL, like the Link tests.
func TestCustImportAddsOnceAndNeverSignsIn(t *testing.T) {
	_, srv := testApp(t)
	jar, _ := cookiejar.New(nil)
	owner, anon := &http.Client{Jar: jar}, &http.Client{}
	hub := []string{"X-BuzzHub", "1"}
	if code, _, raw := call(t, owner, "POST", srv.URL+"/api/setup", "", map[string]any{"setupCode": "135790", "businessName": "Test Grill", "businessType": "restaurant", "ownerName": "Pat Owner", "pin": "482916", "seed": true}, hub...); code != 200 {
		t.Fatal(code, raw)
	}
	rows := []any{
		map[string]any{"name": "Ann Sample", "email": "Ann@Sample.example", "phone": "(717) 555-0101", "birthday": "03-14", "marketing": true},
		map[string]any{"name": "Pat Example", "email": "pat@example.example", "phone": "717-555-0102"},
		map[string]any{"name": "Same Phone", "email": "other@example.example", "phone": "+1 717 555 0102"},
		map[string]any{"name": "Ann Again", "email": "ann@sample.example"},
		map[string]any{"name": "No Email"},
	}
	load := func(c *http.Client, dry bool) (int, string) {
		code, m, _ := call(t, c, "POST", srv.URL+"/api/staff/customers/import", "", map[string]any{"dryRun": dry, "rows": rows}, hub...)
		return code, fmt.Sprint(m["added"], m["there"], m["bad"])
	}
	if code, _ := load(anon, true); code != 401 {
		t.Error("signed out:", code)
	}
	for i, want := range []string{"2 2 1", "2 2 1", "0 4 1"} { // dry run, first load, pressed again
		if code, got := load(owner, i == 0); code != 200 || got != want {
			t.Errorf("load %d: %d %q, want %q", i, code, got, want)
		}
	}
	u, _ := url.Parse(os.Getenv("TEST_DATABASE_URL"))
	u.Path = fmt.Sprintf("/buzzhub_linktest_%d", os.Getpid())
	db, err := pgx.Connect(context.Background(), u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(context.Background())
	var schema string
	if err := db.QueryRow(context.Background(), `SELECT table_schema FROM information_schema.tables WHERE table_name = 'customers' AND table_schema NOT IN ('information_schema','pg_catalog') ORDER BY (table_schema = 'public') LIMIT 1`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	q, err := db.Query(context.Background(), `SELECT email || ' ' || marketing_opt_in || ' ' || pw_hash FROM `+pgx.Identifier{schema, "customers"}.Sanitize()+` ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pgx.CollectRows(q, pgx.RowTo[string])
	if want := []string{"ann@sample.example 1 !", "pat@example.example 0 !"}; err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("stored %v %v", got, err)
	}
	if code, _, _ := call(t, anon, "POST", srv.URL+"/api/c/login", "", map[string]any{"email": "ann@sample.example", "password": "!"}, hub...); code != 401 {
		t.Error("an added customer could sign in:", code)
	}
	code, m, raw := call(t, anon, "POST", srv.URL+"/api/c/register", "", map[string]any{"name": "Ann S", "email": "ann@sample.example", "password": "long-enough-pass-1"}, hub...)
	if cu, _ := m["customer"].(map[string]any); code != 200 || cu["name"] != "Ann S" || cu["phone"] != nil {
		t.Error("making an account shows the list's details:", code, raw)
	}
}
