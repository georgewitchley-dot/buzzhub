package server

import (
	"testing"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

func TestQuietAt(t *testing.T) {
	for _, c := range []struct {
		start, end, hm string
		want           bool
	}{
		{"23:00", "07:00", "23:00", true}, {"23:00", "07:00", "02:30", true}, {"23:00", "07:00", "06:59", true},
		{"23:00", "07:00", "07:00", false}, {"23:00", "07:00", "12:00", false}, {"23:00", "07:00", "22:59", false},
		{"13:00", "15:00", "13:00", true}, {"13:00", "15:00", "14:59", true}, {"13:00", "15:00", "15:00", false}, {"13:00", "15:00", "00:00", false},
	} {
		if got := quietAt(c.start, c.end, c.hm); got != c.want {
			t.Errorf("quietAt(%s, %s, %s) = %v", c.start, c.end, c.hm, got)
		}
	}
	for s, ok := range map[string]bool{"00:00": true, "23:59": true, "07:30": true, "24:00": false, "7:30": false, "07:60": false, "07:30 ": false, "": false} {
		if quietHM.MatchString(s) != ok {
			t.Errorf("time %q: valid should be %v", s, ok)
		}
	}
}

func TestQuietSummary(t *testing.T) {
	one := quietSummary([]store.Row{{"kind": "goal", "url": "/owner"}})
	if one["title"] != "While you were off: 1 alert" || one["body"] != "Sales goal and daily numbers. See them under Security, Notifications." || one["url"] != "/owner" || one["tag"] != "quiet-summary" {
		t.Errorf("one: %v", one)
	}
	many := quietSummary([]store.Row{{"kind": "goal", "url": "/a"}, {"kind": "stock", "url": "/b"}, {"kind": "goal", "url": "/a"}, {"kind": "notes", "url": ""}, {"kind": "money", "url": ""}, {"kind": "nope", "url": ""}})
	if many["title"] != "While you were off: 6 alerts" || many["url"] != "/command/" ||
		many["body"] != "Sales goal and daily numbers, Stock and orders, Staff notes follow-ups and 2 more. See them under Security, Notifications." {
		t.Errorf("many: %v", many)
	}
	if pushKindOf("quiet-summary") == "safety" {
		t.Error("the summary is not a safety alert")
	}
}
