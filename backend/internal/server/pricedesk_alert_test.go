package server

import "testing"

// The instant 1-2 star review push text (same cases as reviewAlertText in pricedesk.js).
func TestPricedeskReviewAlertText(t *testing.T) {
	long := "Cold food and   a very long wait.\nThe server forgot our drinks twice, and the fries came out soggy and late. Never again."
	cases := []struct {
		author string
		rating int64
		text   string
		want   string
	}{
		{"Pat Example", 1, long, "New 1-star Google review from Pat: 'Cold food and a very long wait. The server forgot our drinks twice, and the…' Tap to reply."},
		{"", 2, "", "New 2-star Google review from a Google user. Tap to reply."},
		{"  Jo  Q Example ", 2, " Short\tand sad ", "New 2-star Google review from Jo: 'Short and sad' Tap to reply."},
		{"Ann", 1, "ééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé", "New 1-star Google review from Ann: '" + "ééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé" + "…' Tap to reply."},
	}
	for _, c := range cases {
		if got := pricedeskReviewAlertText(c.author, c.rating, c.text); got != c.want {
			t.Errorf("%q: got %q, want %q", c.author, got, c.want)
		}
	}
}
