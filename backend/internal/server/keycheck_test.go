package server

import (
	"context"
	"net/http"
	"net/http/cookiejar"
	"testing"
)

// The key check-in job: opens a round once the oldest item has been out 90 days, then reminds managers once
// after 7 days without an answer. Needs TEST_DATABASE_URL like the other database tests.
func TestGearCheckSweep(t *testing.T) {
	a, srv := testApp(t)
	ctx := context.Background()
	jar, _ := cookiejar.New(nil)
	hc := &http.Client{Jar: jar}
	if code, _, raw := call(t, hc, "POST", srv.URL+"/api/setup", "", M{"setupCode": "135790", "businessName": "Test Grill", "businessType": "restaurant", "ownerName": "Pat Owner", "pin": "482916"}, "X-BuzzHub", "1"); code != 200 {
		t.Fatalf("setup: %d %s", code, raw)
	}
	run := func(fn func(c *C) error) {
		t.Helper()
		if err := a.inMain(ctx, fn); err != nil {
			t.Fatal(err)
		}
	}
	var loan int64
	run(func(c *C) error {
		u, err := c.Run(`INSERT INTO users (name, role, pin_hash, active) VALUES ('Ann Sample', 'staff', 'x', 1)`)
		if err != nil {
			return err
		}
		g, err := c.Run(`INSERT INTO gear (name, kind) VALUES ('Front door key', 'key')`)
		if err != nil {
			return err
		}
		l, err := c.Run(`INSERT INTO gear_loans (gear_id, user_id, out_at) VALUES (?, ?, datetime('now', '-30 days'))`, g.LastID, u.LastID)
		loan = l.LastID
		return err
	})
	sweep := func() int {
		t.Helper()
		n := 0
		run(func(c *C) error { var err error; n, err = c.keycheckSweep(); return err })
		return n
	}
	if n := sweep(); n != 0 {
		t.Fatalf("out 30 days: sweep did %d things, want nothing", n)
	}
	run(func(c *C) error {
		_, err := c.Run(`UPDATE gear_loans SET out_at = datetime('now', '-91 days') WHERE id = ?`, loan)
		return err
	})
	if n := sweep(); n != 1 {
		t.Fatalf("out 91 days: sweep asked %d, want 1", n)
	}
	if n := sweep(); n != 0 {
		t.Fatalf("second sweep the same day: %d, want 0", n)
	}
	run(func(c *C) error {
		_, err := c.Run(`UPDATE gear_check_rounds SET opened_at = datetime('now', '-8 days')`)
		return err
	})
	if n := sweep(); n != 1 {
		t.Fatalf("8 days without an answer: %d, want one reminder", n)
	}
	if n := sweep(); n != 0 {
		t.Fatalf("reminder again: %d, want 0", n)
	}
	run(func(c *C) error {
		if _, err := c.Run(`UPDATE gear_check_rounds SET opened_at = datetime('now', '-91 days')`); err != nil {
			return err
		}
		_, err := c.Run(`UPDATE gear_loans SET check_pending = 0, confirmed_at = datetime('now', '-80 days') WHERE id = ?`, loan)
		return err
	})
	run(func(c *C) error { return c.Tx.SetSettings(c.Ctx, map[string]string{"gear_checkin": "0"}) })
	if n := sweep(); n != 0 {
		t.Fatalf("switched off: %d, want 0", n)
	}
	run(func(c *C) error { return c.Tx.SetSettings(c.Ctx, map[string]string{"gear_checkin": "1"}) })
	if n := sweep(); n != 1 {
		t.Fatalf("next round after 90 days: %d, want 1", n)
	}
}
