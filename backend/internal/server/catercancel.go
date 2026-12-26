package server

// Port of catercancel.js (round 64): the catering cancellation policy (setting catering_cancel_policy, a JSON list of
// up to 5 rules {daysBefore 0-365 unique, keepPct 0-100}, '' = no policy), its text for the quote and invoice pages, and
// what a cancellation keeps (the rule's percent of the deposit paid) and refunds (the rest of what is paid).

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

const catercancelPolicyMsg = "Up to 5 rules, each with days before (0 to 365, no repeats) and a percent kept (0 to 100)"

type catercancelRule struct{ days, pct int64 }

func catercancelWhole(v any, lo, hi float64) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < lo || f > hi {
		return 0, false
	}
	return int64(f), true
}

// catercancelParse: the rules as written, or ok=false when the value is not a valid policy (an empty value is valid: no rules).
func catercancelParse(v string) ([]catercancelRule, bool) {
	if v == "" {
		return nil, true
	}
	var a []any
	if err := json.Unmarshal([]byte(v), &a); err != nil || a == nil || len(a) < 1 || len(a) > 5 {
		return nil, false
	}
	seen := map[int64]bool{}
	out := []catercancelRule{}
	for _, x := range a {
		r, ok := x.(map[string]any)
		if !ok {
			return nil, false
		}
		d, ok1 := catercancelWhole(r["daysBefore"], 0, 365)
		p, ok2 := catercancelWhole(r["keepPct"], 0, 100)
		if !ok1 || !ok2 || seen[d] {
			return nil, false
		}
		seen[d] = true
		out = append(out, catercancelRule{d, p})
	}
	return out, true
}

func catercancelValid(v string) bool { _, ok := catercancelParse(v); return ok }

// catercancelRules: the policy, most days first.
func (c *C) catercancelRules() []catercancelRule {
	rs, ok := catercancelParse(c.S()["catering_cancel_policy"])
	if !ok {
		return nil
	}
	sort.SliceStable(rs, func(i, j int) bool { return rs[i].days > rs[j].days })
	return rs
}

func catercancelKeepWords(p int64) string {
	switch p {
	case 0:
		return "full refund of the deposit"
	case 100:
		return "deposit kept"
	case 50:
		return "half kept"
	}
	return fmt.Sprintf("%d%% of the deposit kept", p)
}

func catercancelDaysWord(n int64) string {
	if n == 1 {
		return "1 day"
	}
	return fmt.Sprintf("%d days", n)
}

// catercancelText is policyText(rules): nil without a policy.
func catercancelText(rules []catercancelRule) any {
	if len(rules) == 0 {
		return nil
	}
	out := []string{}
	for i, r := range rules {
		var when string
		if i == 0 {
			if r.days == 0 {
				when = "Cancel any time"
			} else {
				when = fmt.Sprintf("Cancel %d+ days before", r.days)
			}
		} else {
			top := rules[i-1].days - 1
			switch {
			case r.days == 0:
				when = fmt.Sprintf("Under %d days", rules[i-1].days)
			case r.days == top:
				when = catercancelDaysWord(r.days)
			default:
				when = fmt.Sprintf("%d–%d days", r.days, top)
			}
		}
		out = append(out, when+": "+catercancelKeepWords(r.pct)+".")
	}
	if low := rules[len(rules)-1].days; low > 0 {
		out = append(out, "Under "+catercancelDaysWord(low)+": deposit kept.")
	}
	return strings.Join(out, " ")
}

// catercancelDaysUntil: whole days from today to the event day (negative after it).
func catercancelDaysUntil(today, ev string) int64 {
	a, err1 := time.Parse("2006-01-02", today)
	b, err2 := time.Parse("2006-01-02", ev)
	if err1 != nil || err2 != nil {
		return 0
	}
	return int64(math.Round(b.Sub(a).Hours() / 24))
}

type catercancelSplitT struct {
	days, pct, paid, deposit, kept, refund int64
	policy                                 bool
}

// catercancelSplit is cancelSplit(paid, deposit, daysBefore, rules).
func catercancelSplit(paid, deposit, days int64, rules []catercancelRule) catercancelSplitT {
	if paid < 0 {
		paid = 0
	}
	var pct int64
	if len(rules) > 0 {
		pct = 100
		for _, r := range rules {
			if days >= r.days {
				pct = r.pct
				break
			}
		}
	}
	basis := paid
	if deposit < basis {
		basis = deposit
	}
	if basis < 0 {
		basis = 0
	}
	if deposit < 0 {
		deposit = 0
	}
	kept := roundJS(float64(basis*pct) / 100)
	return catercancelSplitT{days: days, pct: pct, paid: paid, deposit: deposit, kept: kept, refund: paid - kept, policy: len(rules) > 0}
}

func (s catercancelSplitT) out(rules []catercancelRule) M {
	return M{"daysBefore": s.days, "keepPct": s.pct, "policy": s.policy, "paidCents": s.paid, "depositCents": s.deposit, "keptCents": s.kept, "refundCents": s.refund,
		"policyText": catercancelText(rules)}
}

var catercancelMon = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

// catercancelCancelled is cancelledText(on, kept, refund, refundLeft); refundLeft < 0 means not tracked.
func catercancelCancelled(on string, kept, refund, left int64) string {
	var m, d int
	fmt.Sscanf(on[5:7], "%d", &m)
	fmt.Sscanf(on[8:10], "%d", &d)
	head := fmt.Sprintf("Cancelled %s %d", catercancelMon[m-1], d)
	if kept == 0 && refund == 0 {
		return head + ": nothing was paid"
	}
	if left < 0 {
		left = refund
	}
	var tail string
	switch {
	case refund == 0:
		tail = "nothing to refund"
	case left <= 0:
		tail = watchMoney(refund) + " refunded"
	case left < refund:
		tail = fmt.Sprintf("%s of %s still to refund", watchMoney(left), watchMoney(refund))
	default:
		tail = watchMoney(refund) + " to refund"
	}
	return fmt.Sprintf("%s: %s kept, %s", head, watchMoney(kept), tail)
}
