// Dietary needs on catering events (round 61): how many guests are vegetarian, vegan, gluten-free, dairy-free or have a
// nut allergy, plus a free text "other" (up to 300 characters). Kept on the event as one JSON column
// (catering_holds.dietary, null when nothing is set). Sent as `dietary` {vegetarian, vegan, glutenFree, dairyFree,
// nutAllergy, other} on create, PUT /catering-holds/:id/client (the whole set is replaced; null clears it) and Book
// again (carried over unless the copy sends its own). Each count is a whole number from 0 to 10000; when the event has a
// guest count, the counts together can't be more than the guests (400). The event, the invoice, the quote page and the
// kitchen prep groups add dietary (null when empty), dietaryText ("4 vegetarian, 1 nut allergy. Other: no shellfish")
// and dietaryAllergy (a nut allergy, or "allerg" in the other text, so the prep sheet shows it in red). The quote email
// and the calendar feed notes add a "Dietary needs:" line only when something is set, so nothing else changes.
// Port: backend/internal/server/caterdiet.go.

/** The counts, in the order they are shown: [key, label, word used in the text]. */
export const DIET_KEYS = [['vegetarian', 'Vegetarian', 'vegetarian'], ['vegan', 'Vegan', 'vegan'], ['glutenFree', 'Gluten-free', 'gluten-free'],
  ['dairyFree', 'Dairy-free', 'dairy-free'], ['nutAllergy', 'Nut allergy', 'nut allergy']];
export const DIET_OTHER_MAX = 300;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** A full set (every count, other) or null when nothing is set. */
function tidy(d) {
  const out = {};
  for (const [k] of DIET_KEYS) out[k] = Number.isInteger(d?.[k]) && d[k] > 0 ? d[k] : 0;
  out.other = typeof d?.other === 'string' ? d.other.trim() : '';
  return DIET_KEYS.some(([k]) => out[k] > 0) || out.other ? out : null;
}

/** The event's dietary needs (null when none). */
export function dietOf(h) {
  if (!h?.dietary) return null;
  try { return tidy(JSON.parse(h.dietary)); } catch { return null; }
}
/** What to store in catering_holds.dietary. */
export const dietJson = (d) => (d ? JSON.stringify(d) : null);

/** The dietary needs sent with a create, a copy or PUT /client: undefined when left out, null when cleared or empty,
 * else the full set. */
export function dietField(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw err('Give the dietary needs as counts');
  for (const [k, , word] of DIET_KEYS) {
    const n = v[k];
    if (n === undefined || n === null) continue;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10000) throw err(`Give the ${word} count as a whole number from 0 to 10000`);
  }
  if (v.other !== undefined && v.other !== null) {
    if (typeof v.other !== 'string') throw err('Write the other dietary needs as text');
    if (v.other.trim().length > DIET_OTHER_MAX) throw err(`Keep the other dietary needs to ${DIET_OTHER_MAX} characters or fewer`);
  }
  return tidy(v);
}

/** How many people the counts add up to. */
export const dietSum = (d) => (d ? DIET_KEYS.reduce((a, [k]) => a + d[k], 0) : 0);
/** Refuses counts that add up to more than the guests (when the event has a guest count). */
export function dietCheck(d, guests) {
  const n = dietSum(d);
  if (guests && n > guests) throw err(`The dietary counts add up to ${n}, more than the ${guests} guest${guests === 1 ? '' : 's'}. Lower the counts or change the guest count.`);
}
/** "4 vegetarian, 1 nut allergy. Other: no shellfish" (null when nothing is set). */
export function dietText(d) {
  if (!d) return null;
  const counts = DIET_KEYS.filter(([k]) => d[k] > 0).map(([k, , word]) => `${d[k]} ${word}`).join(', ');
  return [counts, d.other ? `Other: ${d.other}` : ''].filter(Boolean).join('. ');
}
/** A nut allergy, or an allergy written in the other text. */
export const dietAllergy = (d) => Boolean(d && (d.nutAllergy > 0 || /allerg/i.test(d.other)));
/** The fields added to the event, the invoice, the quote page and the prep groups. */
export function dietView(h) {
  const d = dietOf(h);
  return { dietary: d, dietaryText: dietText(d), dietaryAllergy: dietAllergy(d) };
}
/** "What changed" on the quote page (quoteseen.js): one line per count or the other text that differs. */
export function dietDiff(a, b) {
  if (!a && !b) return [];
  const x = tidy(a) || {}; const y = tidy(b) || {};
  const out = [];
  for (const [k, label] of DIET_KEYS) {
    const was = x[k] || 0; const now = y[k] || 0;
    if (was !== now) out.push({ what: label, was: String(was), now: String(now) });
  }
  if ((x.other || '') !== (y.other || '')) out.push({ what: 'Other dietary needs', was: x.other || 'None', now: y.other || 'None' });
  return out;
}
