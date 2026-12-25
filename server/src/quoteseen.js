// "What changed" on the client's catering quote page (round 59). Ported to Go in backend/internal/server/quoteseen.go.
// Every time the client opens their quote page (public GET /api/catering-quote/:token, not signed-in staff), what they
// saw is kept per event in catering_quote_views: the date, the lines, the price, the service charge, the sales tax and
// the total (a snapshot), the day they last looked (viewed_on) and how many times (views).
//   - When something changed since what they last saw, the answer lists it: changes [{what, was, now}] (Date, Price,
//     Service charge, Sales tax, Total; money as $1,350.00) and changesText ("Total: was $1,200.00, now $1,350.00."),
//     and the page shows "What changed since you last looked" above Accept. The list keeps showing for 7 days after
//     the client first saw it (or until something else changes, or they accept).
//   - Accepting counts as seeing the quote as it is, so the next change is measured from what they accepted.
//   - Signed-in staff opening the link see the same list but are not recorded.
//   - Staff see quoteViewedOn (the day the client last looked, or null) and quoteViews on the event.
// Round 60: the guest count is compared too ("Guests: was 60, now 75"). It is only kept in the snapshot when the event has
// one, so snapshots taken before (or of events without guests) stay the same and show no false change.
// Round 61: the dietary needs too, one line per count ("Vegetarian: was 4, now 6") or the other text; kept in the snapshot
// only when the event has some, for the same reason.
import { db, registerSchema, localToday } from './db.js';
import { dietDiff } from './caterdiet.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS catering_quote_views (hold_id INTEGER PRIMARY KEY, base TEXT NOT NULL, last TEXT NOT NULL, viewed_on TEXT, viewed_at TEXT,
    changed_at TEXT, views INTEGER NOT NULL DEFAULT 0)`);
});

/** How long the "What changed" box keeps showing after the client first saw it. */
export const CHANGES_SHOWN_DAYS = 7;
/** $1,234.56 */
const usdc = (c) => { const [i, d] = (Math.abs(c) / 100).toFixed(2).split('.'); return `${c < 0 ? '-' : ''}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${d}`; };
const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d) => `${DOW[new Date(`${d}T12:00:00Z`).getUTCDay()]}, ${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`;

/** What the client sees that is compared, from the quote page answer. */
export function quoteSnap(v) {
  return { eventDate: v.event.eventDate, lines: (v.lines || []).map((l) => ({ label: l.label, amountCents: l.amountCents })), subtotalCents: v.subtotalCents || 0,
    servicePct: v.servicePct || 0, serviceCents: v.serviceCents || 0, taxCents: v.taxCents || 0, totalCents: v.totalCents || 0, ...(v.guests ? { guests: v.guests } : {}),
    ...(v.dietary ? { dietary: v.dietary } : {}) };
}

const money = (c) => (c ? usdc(c) : 'None');
const service = (s) => (s.serviceCents ? `${usdc(s.serviceCents)} (${s.servicePct}%)` : 'None');
/** The differences between two snapshots, in the order the client reads them. */
export function quoteDiff(a, b) {
  const out = [];
  if (a.eventDate !== b.eventDate) out.push({ what: 'Date', was: dayLabel(a.eventDate), now: dayLabel(b.eventDate) });
  if ((a.guests || null) !== (b.guests || null)) out.push({ what: 'Guests', was: a.guests ? String(a.guests) : 'None', now: b.guests ? String(b.guests) : 'None' });
  out.push(...dietDiff(a.dietary || null, b.dietary || null));
  if (a.subtotalCents !== b.subtotalCents) out.push({ what: 'Price', was: money(a.subtotalCents), now: money(b.subtotalCents) });
  if (a.serviceCents !== b.serviceCents || a.servicePct !== b.servicePct) out.push({ what: 'Service charge', was: service(a), now: service(b) });
  if (a.taxCents !== b.taxCents) out.push({ what: 'Sales tax', was: money(a.taxCents), now: money(b.taxCents) });
  if (a.totalCents !== b.totalCents) out.push({ what: 'Total', was: money(a.totalCents), now: money(b.totalCents) });
  return out;
}
export const changesText = (list) => (list.length ? list.map((c) => `${c.what}: was ${c.was}, now ${c.now}.`).join(' ') : null);

/** Adds changes / changesText to the quote page answer v, and records the view unless `record` is false. */
export function quoteSeen(holdId, v, record, now = Date.now()) {
  const snap = quoteSnap(v); const cur = JSON.stringify(snap);
  const row = db.prepare('SELECT * FROM catering_quote_views WHERE hold_id = ?').get(holdId);
  let changes = [];
  if (!row) {
    if (record) db.prepare('INSERT INTO catering_quote_views (hold_id, base, last, viewed_on, viewed_at, views) VALUES (?,?,?,?,?,1)').run(holdId, cur, cur, localToday(), sqlTs(now));
  } else if (row.last !== cur) {
    changes = quoteDiff(JSON.parse(row.last), snap);
    if (record) {
      db.prepare('UPDATE catering_quote_views SET base = last, last = ?, changed_at = ?, viewed_on = ?, viewed_at = ?, views = views + 1 WHERE hold_id = ?')
        .run(cur, sqlTs(now), localToday(), sqlTs(now), holdId);
    }
  } else {
    if (row.changed_at && row.changed_at >= sqlTs(now - CHANGES_SHOWN_DAYS * 86400000)) changes = quoteDiff(JSON.parse(row.base), snap);
    if (record) db.prepare('UPDATE catering_quote_views SET viewed_on = ?, viewed_at = ?, views = views + 1 WHERE hold_id = ?').run(localToday(), sqlTs(now), holdId);
  }
  v.changes = changes; v.changesText = changesText(changes);
  return v;
}

/** After the client accepts: what they accepted is what they saw, so nothing shows as changed until it changes again. */
export function quoteAcceptedSeen(holdId, v, now = Date.now()) {
  const cur = JSON.stringify(quoteSnap(v));
  db.prepare(`INSERT INTO catering_quote_views (hold_id, base, last, viewed_on, viewed_at, views) VALUES (?,?,?,?,?,0)
    ON CONFLICT(hold_id) DO UPDATE SET base = excluded.base, last = excluded.last, changed_at = NULL, viewed_on = excluded.viewed_on, viewed_at = excluded.viewed_at`)
    .run(holdId, cur, cur, localToday(), sqlTs(now));
  v.changes = []; v.changesText = null;
  return v;
}

/** For the event view: the day the client last looked at the quote (or null) and how many times. */
export function quoteViewOf(holdId) {
  const r = db.prepare('SELECT viewed_on, views FROM catering_quote_views WHERE hold_id = ?').get(holdId);
  return { quoteViewedOn: r?.viewed_on || null, quoteViews: r?.views || 0 };
}
