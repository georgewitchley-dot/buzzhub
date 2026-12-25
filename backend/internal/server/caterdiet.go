package server

// Port of caterdiet.js (round 61, migrations/0083): dietary needs on catering events. Counts for vegetarian, vegan,
// gluten-free, dairy-free and nut allergy (whole numbers 0-10000) plus a free text "other" (up to 300 characters), kept
// as one JSON column (catering_holds.dietary, null when nothing is set). Sent as `dietary` on create, PUT /client (the
// whole set is replaced; null clears it) and Book again (carried over unless the copy sends its own). With a guest
// count the counts together can't be more than the guests. The event, invoice, quote page and kitchen prep groups add
// dietary, dietaryText and dietaryAllergy; the quote email and calendar notes add "Dietary needs: ..." only when set.

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
)

// caterdietKeys: [key, label, word used in the text], in the order they are shown.
var caterdietKeys = [][3]string{{"vegetarian", "Vegetarian", "vegetarian"}, {"vegan", "Vegan", "vegan"}, {"glutenFree", "Gluten-free", "gluten-free"},
	{"dairyFree", "Dairy-free", "dairy-free"}, {"nutAllergy", "Nut allergy", "nut allergy"}}

const caterdietOtherMax = 300

// caterdiet is a full set of dietary needs.
type caterdiet struct {
	Vegetarian int64  `json:"vegetarian"`
	Vegan      int64  `json:"vegan"`
	GlutenFree int64  `json:"glutenFree"`
	DairyFree  int64  `json:"dairyFree"`
	NutAllergy int64  `json:"nutAllergy"`
	Other      string `json:"other"`
}

func (d *caterdiet) count(k string) int64 {
	switch k {
	case "vegetarian":
		return d.Vegetarian
	case "vegan":
		return d.Vegan
	case "glutenFree":
		return d.GlutenFree
	case "dairyFree":
		return d.DairyFree
	case "nutAllergy":
		return d.NutAllergy
	}
	return 0
}

func (d *caterdiet) set(k string, n int64) {
	switch k {
	case "vegetarian":
		d.Vegetarian = n
	case "vegan":
		d.Vegan = n
	case "glutenFree":
		d.GlutenFree = n
	case "dairyFree":
		d.DairyFree = n
	case "nutAllergy":
		d.NutAllergy = n
	}
}

func (d *caterdiet) empty() bool {
	return d.Vegetarian == 0 && d.Vegan == 0 && d.GlutenFree == 0 && d.DairyFree == 0 && d.NutAllergy == 0 && d.Other == ""
}

// M: the answer shape {vegetarian, vegan, glutenFree, dairyFree, nutAllergy, other}.
func (d *caterdiet) M() M {
	return M{"vegetarian": d.Vegetarian, "vegan": d.Vegan, "glutenFree": d.GlutenFree, "dairyFree": d.DairyFree, "nutAllergy": d.NutAllergy, "other": d.Other}
}

// caterdietTidy: a full set from a map (counts that aren't positive whole numbers count as 0), nil when nothing is set.
func caterdietTidy(m map[string]any) *caterdiet {
	d := &caterdiet{}
	for _, k := range caterdietKeys {
		if f, ok := m[k[0]].(float64); ok && f > 0 && f == math.Trunc(f) {
			d.set(k[0], int64(f))
		}
	}
	if s, ok := m["other"].(string); ok {
		d.Other = caterdietTrim(s)
	}
	if d.empty() {
		return nil
	}
	return d
}

// caterdietOf: the event's dietary needs (nil when none).
func caterdietOf(h store.Row) *caterdiet {
	raw := str(h["dietary"])
	if raw == "" {
		return nil
	}
	var m map[string]any
	if json.Unmarshal([]byte(raw), &m) != nil {
		return nil
	}
	return caterdietTidy(m)
}

// caterdietJSON: what to store in catering_holds.dietary.
func caterdietJSON(d *caterdiet) any {
	if d == nil {
		return nil
	}
	b, _ := json.Marshal(d)
	return string(b)
}

// caterdietField: the dietary needs sent with a create, a copy or PUT /client. has is false when left out; nil when
// cleared or empty.
func caterdietField(b map[string]any) (d *caterdiet, has bool, err error) {
	raw, ok := b["dietary"]
	if !ok {
		return nil, false, nil
	}
	if raw == nil {
		return nil, true, nil
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil, false, bad("Give the dietary needs as counts")
	}
	for _, k := range caterdietKeys {
		v, present := m[k[0]]
		if !present || v == nil {
			continue
		}
		f, isNum := v.(float64)
		if !isNum || f != math.Trunc(f) || f < 0 || f > 10000 {
			return nil, false, bad(fmt.Sprintf("Give the %s count as a whole number from 0 to 10000", k[2]))
		}
	}
	if v, present := m["other"]; present && v != nil {
		s, isStr := v.(string)
		if !isStr {
			return nil, false, bad("Write the other dietary needs as text")
		}
		if len(utf16.Encode([]rune(caterdietTrim(s)))) > caterdietOtherMax {
			return nil, false, bad(fmt.Sprintf("Keep the other dietary needs to %d characters or fewer", caterdietOtherMax))
		}
	}
	return caterdietTidy(m), true, nil
}

// caterdietTrim trims like JavaScript's String.prototype.trim (white space and line ends, including U+FEFF).
func caterdietTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case ' ', '\t', '\n', '\v', '\f', '\r', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
			return true
		}
		return r >= 0x2000 && r <= 0x200A
	})
}

func caterdietSum(d *caterdiet) int64 {
	if d == nil {
		return 0
	}
	var n int64
	for _, k := range caterdietKeys {
		n += d.count(k[0])
	}
	return n
}

// caterdietCheck refuses counts that add up to more than the guests (guests: nil or the count).
func caterdietCheck(d *caterdiet, guests any) error {
	n := caterdietSum(d)
	if guests == nil || i64(guests) <= 0 || n <= i64(guests) {
		return nil
	}
	g := i64(guests)
	s := "s"
	if g == 1 {
		s = ""
	}
	return bad(fmt.Sprintf("The dietary counts add up to %d, more than the %d guest%s. Lower the counts or change the guest count.", n, g, s))
}

// caterdietText: "4 vegetarian, 1 nut allergy. Other: no shellfish" (nil when nothing is set).
func caterdietText(d *caterdiet) any {
	if d == nil {
		return nil
	}
	counts := []string{}
	for _, k := range caterdietKeys {
		if n := d.count(k[0]); n > 0 {
			counts = append(counts, fmt.Sprintf("%d %s", n, k[2]))
		}
	}
	parts := []string{}
	if len(counts) > 0 {
		parts = append(parts, strings.Join(counts, ", "))
	}
	if d.Other != "" {
		parts = append(parts, "Other: "+d.Other)
	}
	return strings.Join(parts, ". ")
}

// caterdietAllergy: a nut allergy, or an allergy written in the other text.
func caterdietAllergy(d *caterdiet) bool {
	return d != nil && (d.NutAllergy > 0 || strings.Contains(strings.ToLower(d.Other), "allerg"))
}

// caterdietView adds dietary, dietaryText and dietaryAllergy to an answer.
func caterdietView(v M, h store.Row) {
	d := caterdietOf(h)
	if d == nil {
		v["dietary"] = nil
	} else {
		v["dietary"] = d.M()
	}
	v["dietaryText"], v["dietaryAllergy"] = caterdietText(d), caterdietAllergy(d)
}

// caterdietFromAny: the dietary needs from an answer's dietary (M or nil).
func caterdietFromAny(v any) *caterdiet {
	m, ok := v.(M)
	if !ok {
		return nil
	}
	conv := map[string]any{}
	for k, x := range m {
		switch n := x.(type) {
		case int64:
			conv[k] = float64(n)
		default:
			conv[k] = x
		}
	}
	return caterdietTidy(conv)
}

// caterdietDiff: "What changed" lines (quoteseen.go), one per count or the other text that differs.
func caterdietDiff(a, b *caterdiet) []M {
	out := []M{}
	if a == nil && b == nil {
		return out
	}
	x, y := &caterdiet{}, &caterdiet{}
	if a != nil {
		x = a
	}
	if b != nil {
		y = b
	}
	for _, k := range caterdietKeys {
		if was, now := x.count(k[0]), y.count(k[0]); was != now {
			out = append(out, M{"what": k[1], "was": strconv.FormatInt(was, 10), "now": strconv.FormatInt(now, 10)})
		}
	}
	if x.Other != y.Other {
		was, now := x.Other, y.Other
		if was == "" {
			was = "None"
		}
		if now == "" {
			now = "None"
		}
		out = append(out, M{"what": "Other dietary needs", "was": was, "now": now})
	}
	return out
}
