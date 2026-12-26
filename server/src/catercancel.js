// Catering cancellation policy (round 64). The setting catering_cancel_policy is a small list of rules (JSON, '' = no
// policy, the default): [{"daysBefore": 30, "keepPct": 0}, {"daysBefore": 14, "keepPct": 50}, {"daysBefore": 0, "keepPct": 100}]
// with 1 to 5 rules, daysBefore whole days 0-365 (no repeats) and keepPct a whole percent 0-100 (validPolicy). A rule
// applies when the event is daysBefore or more days away; the rule with the most days that applies wins. Closer than
// every rule (or after the event day): the whole deposit is kept.
// The policy text ("Cancel 30+ days before: full refund of the deposit. 14–29 days: half kept. Under 14 days: deposit
// kept.") shows on the client's quote page (catering events) and the invoice page (catering invoices, and invoices with a
// deposit in club.js).
// Cancelling (POST /catering-holds/:id/cancel in caterhold.js, POST /invoices/:id/cancel in club.js): what is kept is the
// rule's percent of the deposit paid (the smaller of what is paid, less refunds, and the deposit; for an event the
// deposit is its first payment), rounded to the cent; everything else paid is to be refunded. Without a policy nothing is
// kept. Nothing is refunded automatically: staff give the money back with the existing refund (owners, per payment).
// Port: backend/internal/server/catercancel.go.
import { getSettings } from './db.js';

const MAX_RULES = 5;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const usd = (c) => `$${(c / 100).toFixed(2)}`;
export const CANCEL_POLICY_MSG = 'Up to 5 rules, each with days before (0 to 365, no repeats) and a percent kept (0 to 100)';

/** Whether a catering_cancel_policy value is valid ('' is: no policy). */
export function validPolicy(v) {
  if (v === '') return true;
  let a;
  try { a = JSON.parse(v); } catch { return false; }
  if (!Array.isArray(a) || a.length < 1 || a.length > MAX_RULES) return false;
  const seen = new Set();
  for (const r of a) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
    const d = r.daysBefore; const p = r.keepPct;
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 365) return false;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > 100) return false;
    if (seen.has(d)) return false;
    seen.add(d);
  }
  return true;
}

/** The rules, most days first ([] without a policy). */
export function cancelRules(raw = getSettings().catering_cancel_policy) {
  const v = String(raw ?? '');
  if (!v || !validPolicy(v)) return [];
  return JSON.parse(v).map((r) => ({ daysBefore: r.daysBefore, keepPct: r.keepPct })).sort((a, b) => b.daysBefore - a.daysBefore);
}

const keepWords = (p) => (p === 0 ? 'full refund of the deposit' : p === 100 ? 'deposit kept' : p === 50 ? 'half kept' : `${p}% of the deposit kept`);
const daysWord = (n) => (n === 1 ? '1 day' : `${n} days`);

/** "Cancel 30+ days before: full refund of the deposit. 14–29 days: half kept. Under 14 days: deposit kept." (null without a policy) */
export function policyText(rules = cancelRules()) {
  if (!rules.length) return null;
  const out = [];
  rules.forEach((r, i) => {
    let when;
    if (i === 0) when = r.daysBefore === 0 ? 'Cancel any time' : `Cancel ${r.daysBefore}+ days before`;
    else {
      const top = rules[i - 1].daysBefore - 1;
      when = r.daysBefore === 0 ? `Under ${rules[i - 1].daysBefore} days` : r.daysBefore === top ? daysWord(r.daysBefore) : `${r.daysBefore}–${top} days`;
    }
    out.push(`${when}: ${keepWords(r.keepPct)}.`);
  });
  const low = rules[rules.length - 1].daysBefore;
  if (low > 0) out.push(`Under ${daysWord(low)}: deposit kept.`);
  return out.join(' ');
}

/** Whole days from today to the event day (negative after it). */
export const daysUntil = (today, eventDate) => Math.round((Date.parse(`${eventDate}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000);

/** What a cancellation keeps and refunds. paidCents: paid less refunds; depositCents: the deposit. */
export function cancelSplit(paidCents, depositCents, daysBefore, rules = cancelRules()) {
  const paid = Math.max(0, paidCents);
  let keepPct = 0;
  if (rules.length) {
    const r = rules.find((x) => daysBefore >= x.daysBefore);
    keepPct = r ? r.keepPct : 100;
  }
  const basis = Math.max(0, Math.min(paid, depositCents));
  const kept = Math.round((basis * keepPct) / 100);
  return { daysBefore, keepPct, policy: rules.length > 0, paidCents: paid, depositCents: Math.max(0, depositCents), keptCents: kept, refundCents: paid - kept };
}

const shortDay = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** "Cancelled Mar 3: $200.00 kept, $300.00 to refund". refundLeft: what is still to give back (null: not tracked). */
export function cancelledText(on, kept, refund, refundLeft = null) {
  const head = `Cancelled ${shortDay(on)}`;
  if (!kept && !refund) return `${head}: nothing was paid`;
  const left = refundLeft === null ? refund : refundLeft;
  const tail = !refund ? 'nothing to refund' : left <= 0 ? `${usd(refund)} refunded` : left < refund ? `${usd(left)} of ${usd(refund)} still to refund` : `${usd(refund)} to refund`;
  return `${head}: ${usd(kept)} kept, ${tail}`;
}
