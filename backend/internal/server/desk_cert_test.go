package server

import "testing"

// The certificate reminder stages and wording, the same as desk.js certReminder.
func TestDeskCertReminder(t *testing.T) {
	cases := []struct {
		dl   int
		want deskCertNote
	}{
		{30, deskCertNote{"month", "expiring", "expires in 30 days", "expires in 30 days"}},
		{8, deskCertNote{"month", "expiring", "expires in 8 days", "expires in 8 days"}},
		{7, deskCertNote{"week", "expiring", "expires in 7 days", "expires in 7 days"}},
		{1, deskCertNote{"week", "expiring", "expires in 1 day", "expires in 1 day"}},
		{0, deskCertNote{"today", "expires today", "expires today", "expires today"}},
		{-1, deskCertNote{"expired", "expired", "expired 1 day ago", "has expired"}},
		{-12, deskCertNote{"expired", "expired", "expired 12 days ago", "has expired"}},
	}
	for _, c := range cases {
		if got := deskCertReminder(c.dl); got != c.want {
			t.Errorf("deskCertReminder(%d) = %+v, want %+v", c.dl, got, c.want)
		}
	}
}
