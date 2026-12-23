// Price desk: a price increase planner (preview a raise across the whole menu, a category or picked dishes, see what it
// does to sales and food cost, apply it as one batch, and undo a batch), and a Google reviews desk (read your Google
// reviews with your own Places API key, get a suggested reply, and keep track of which ones you answered).
// Menu price history (price_changes) and the single-dish what-if already exist in office.js and Huddle; this adds the
// bulk planner on top, writing to the same price_changes table with a batch id.
// Replies are posted on Google by the owner: BuzzHub has no Google Business account access, so it only drafts and tracks.
import crypto from 'node:crypto';
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, currentSlug, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  const cols = db.prepare('PRAGMA table_info(price_changes)').all().map((c) => c.name);
  if (cols.length) {
    if (!cols.includes('batch')) db.exec('ALTER TABLE price_changes ADD COLUMN batch TEXT');
    if (!cols.includes('user_id')) db.exec('ALTER TABLE price_changes ADD COLUMN user_id INTEGER');
    if (!cols.includes('undone_at')) db.exec('ALTER TABLE price_changes ADD COLUMN undone_at TEXT');
    if (!cols.includes('put_back_of')) db.exec('ALTER TABLE price_changes ADD COLUMN put_back_of INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_price_changes_batch ON price_changes(batch)');
  }
  db.exec(`
  CREATE TABLE IF NOT EXISTS pricedesk_secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS google_review_replies (review_key TEXT PRIMARY KEY, reply TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS google_rating_days (day TEXT PRIMARY KEY, rating REAL NOT NULL, count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS google_reviews_seen (review_key TEXT PRIMARY KEY, author TEXT NOT NULL DEFAULT '', rating INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '',
    posted_at TEXT NOT NULL, first_seen TEXT NOT NULL, reminded_at TEXT);`);
  // Round 45: when a new 1 or 2 star review was pushed right away
  if (!db.prepare('PRAGMA table_info(google_reviews_seen)').all().some((c) => c.name === 'alerted_at')) db.exec('ALTER TABLE google_reviews_seen ADD COLUMN alerted_at TEXT');
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const r1 = (x) => Math.round(x * 10) / 10;
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
const BATCH = /^[a-f0-9]{12}$/;

/* ================= price planner ================= */
export const ROUNDS = ['none', '0.05', '0.25', '0.99'];
/** The new price for one dish: the change, then the rounding, never below zero. */
export function planPrice(cents, mode, amount, round) {
  const raw = mode === 'pct' ? (cents * (100 + amount)) / 100 : cents + amount;
  let v;
  if (round === '0.05') v = Math.round(raw / 5) * 5;
  else if (round === '0.25') v = Math.round(raw / 25) * 25;
  else if (round === '0.99') v = Math.round((raw + 1) / 100) * 100 - 1;
  else v = Math.round(raw);
  return Math.max(0, v);
}

const planSchema = z.object({
  scope: z.enum(['all', 'category', 'items']),
  category: z.string().trim().max(60).default(''),
  itemIds: z.array(z.number().int().min(1)).max(500).default([]),
  mode: z.enum(['pct', 'cents']),
  amount: z.number(),
  round: z.enum(ROUNDS).default('none'),
});

export function readPlan(body, parse) {
  const b = parse(planSchema, body);
  if (b.mode === 'pct' && (b.amount < -50 || b.amount > 50)) throw err('Keep the change between -50% and +50%');
  if (b.mode === 'cents' && (!Number.isInteger(b.amount) || b.amount < -1000 || b.amount > 1000)) throw err('Keep the change between -$10.00 and +$10.00');
  if (b.amount === 0) throw err('Enter how much to change prices by');
  if (b.scope === 'category' && !b.category) throw err('Pick a category');
  if (b.scope === 'items' && !b.itemIds.length) throw err('Pick at least one dish');
  return b;
}

/** The plan for a body: every dish in scope with its price now and after, its last 30 days and its food cost. */
export function pricePlan(b) {
  let items = db.prepare('SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY id').all();
  if (b.scope === 'category') items = items.filter((m) => (m.category || '') === b.category);
  if (b.scope === 'items') { const want = new Set(b.itemIds); items = items.filter((m) => want.has(m.id)); }
  if (!items.length) throw err('No dishes on the menu match that');
  const sold = Object.fromEntries(db.prepare("SELECT oi.item_id id, SUM(oi.qty) qty, SUM(oi.qty * oi.price_cents) rev FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at > datetime('now', '-30 days') AND o.status <> 'void' GROUP BY oi.item_id").all().map((r) => [r.id, r]));
  const cost = Object.fromEntries(db.prepare('SELECT r.item_id id, SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id GROUP BY r.item_id').all().map((r) => [r.id, r.c]));
  const pct = (c, p) => (c === null || p <= 0 ? null : r1((c * 100) / p));
  const rows = items.map((m) => {
    const newCents = planPrice(m.price_cents, b.mode, b.amount, b.round);
    const units = Number(sold[m.id]?.qty || 0); const revenue = Number(sold[m.id]?.rev || 0);
    const c = cost[m.id] !== undefined && cost[m.id] !== null ? Math.round(cost[m.id]) : null;
    return { id: m.id, name: m.name, category: m.category || '', currentCents: m.price_cents, newCents, changeCents: newCents - m.price_cents, units, revenueCents: revenue,
      projectedCents: Math.max(0, revenue + units * (newCents - m.price_cents)), costCents: c, foodCostPct: pct(c, m.price_cents), newFoodCostPct: pct(c, newCents) };
  });
  const costed = rows.filter((r) => r.costCents !== null && r.units > 0);
  const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
  const costSum = sum(costed, (r) => r.costCents * r.units); const before = sum(costed, (r) => r.currentCents * r.units); const after = sum(costed, (r) => r.newCents * r.units);
  return { items: rows, totals: { dishes: rows.length, changing: rows.filter((r) => r.changeCents !== 0).length, units: sum(rows, (r) => r.units), revenueCents: sum(rows, (r) => r.revenueCents),
    projectedCents: sum(rows, (r) => r.projectedCents), liftCents: sum(rows, (r) => r.projectedCents - r.revenueCents), costedDishes: rows.filter((r) => r.costCents !== null).length,
    foodCostPct: before > 0 ? r1((costSum * 100) / before) : null, newFoodCostPct: after > 0 ? r1((costSum * 100) / after) : null } };
}

/* ================= did the price change work? ================= */
// For each price change in the last 90 days (not undone): units sold and sales of that dish in the N days before the
// change against the N days after it (sales counted the same way as the planner: paid orders that are not void).
// While fewer than N whole days have passed, the after side covers only the days so far and the changes are per-day
// rates, so a partial week can still be compared fairly; complete says when the after side is full.
export const RESULT_LOOKBACK_DAYS = 90;
const DAY_MS = 86400000;
const sqlAt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const qDays = (v, def, lo, hi) => { const n = Number(v); if (!Number.isFinite(n) || n === 0) return def; return Math.min(hi, Math.max(lo, Math.floor(n))); };
/** The change between two per-day rates, in % to one decimal, or null when there was nothing before to compare to. */
export const rateChangePct = (before, beforeDays, after, afterDays) => (before > 0 && afterDays > 0 ? Math.round((after * beforeDays * 1000) / (afterDays * before) - 1000) / 10 : null);

// A change whose old price was put back (POST /price-desk/put-back/:id) stays in the list with putBackAt; the put-back
// itself (a price change with put_back_of set) is not listed. A change can be put back while the dish is still at the
// new price and nothing changed its price after it.
export const PUT_BACK_MIN_DAYS = 7;
/** Why a change can't be put back now (null when it can): the dish is gone, or its price moved on since. */
function putBackBlock(r) {
  const m = db.prepare('SELECT price_cents FROM menu_items WHERE id = ?').get(r.item_id);
  if (!m) return { nowCents: null, note: 'This dish is no longer on the menu' };
  const later = db.prepare('SELECT 1 x FROM price_changes WHERE item_id = ? AND (at > ? OR (at = ? AND id > ?)) LIMIT 1').get(r.item_id, r.at, r.at, r.id);
  return { nowCents: m.price_cents, note: m.price_cents !== r.new_cents || later ? 'The price has changed since' : null };
}

export function priceResults(days, nowMs = Date.now()) {
  const rows = db.prepare('SELECT id, item_id, name, old_cents, new_cents, at, batch FROM price_changes WHERE at >= ? AND undone_at IS NULL AND put_back_of IS NULL AND old_cents <> new_cents ORDER BY at DESC, id DESC LIMIT 200')
    .all(sqlAt(nowMs - RESULT_LOOKBACK_DAYS * DAY_MS));
  const sold = db.prepare("SELECT COALESCE(SUM(oi.qty),0) units, COALESCE(SUM(oi.qty * oi.price_cents),0) sales FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ?");
  const out = [];
  for (const r of rows) {
    const t = Date.parse(`${String(r.at).replace(' ', 'T').slice(0, 19)}Z`);
    if (!Number.isFinite(t)) continue;
    const daysAfter = Math.max(0, Math.min(days, Math.floor((nowMs - t) / DAY_MS)));
    const b = sold.get(r.item_id, sqlAt(t - days * DAY_MS), sqlAt(t));
    const a = daysAfter > 0 ? sold.get(r.item_id, sqlAt(t), sqlAt(t + daysAfter * DAY_MS)) : { units: 0, sales: 0 };
    const unitsPct = rateChangePct(Number(b.units), days, Number(a.units), daysAfter); const salesPct = rateChangePct(Number(b.sales), days, Number(a.sales), daysAfter);
    const back = db.prepare('SELECT at FROM price_changes WHERE put_back_of = ? ORDER BY id DESC LIMIT 1').get(r.id);
    const blk = putBackBlock(r);
    out.push({ id: r.id, itemId: r.item_id, name: r.name, at: r.at, batch: r.batch || null, oldCents: r.old_cents, newCents: r.new_cents,
      pricePct: r.old_cents > 0 ? Math.round(((r.new_cents - r.old_cents) * 1000) / r.old_cents) / 10 : null,
      daysAfter, complete: daysAfter >= days,
      before: { units: Number(b.units), salesCents: Number(b.sales) }, after: { units: Number(a.units), salesCents: Number(a.sales) },
      unitsPct, salesPct,
      // fewer sold or less taken per day, with at least a week after the change to go on (every window is 7 days or more)
      worse: daysAfter >= PUT_BACK_MIN_DAYS && ((unitsPct !== null && unitsPct < 0) || (salesPct !== null && salesPct < 0)),
      nowCents: blk.nowCents, putBackAt: back ? back.at : null, canPutBack: !back && !blk.note, putBackNote: back ? null : blk.note });
  }
  return out;
}

/** Changes menu prices as one batch ({id, name, currentCents, newCents} each): the new price, a price_changes row with the
 * batch id (so it shows in history, can be undone and gets its "Did it work?" result), price_seen, the audit and the menu
 * refresh. Used by the planner's apply and by planned price changes when they come due (priceschedule.js). Gives the batch id. */
export function applyPrices(change, user, ip, summary, notifyStaff) {
  const batch = crypto.randomBytes(6).toString('hex'); const at = nowSql();
  db.transaction(() => {
    for (const r of change) {
      db.prepare('UPDATE menu_items SET price_cents = ? WHERE id = ?').run(r.newCents, r.id);
      db.prepare('INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, batch, user_id) VALUES (?,?,?,?,?,?,?)').run(r.id, r.name, r.currentCents, r.newCents, at, batch, user?.id ?? null);
      db.prepare('INSERT INTO price_seen (item_id, cents) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents').run(r.id, r.newCents);
    }
  })();
  audit(user, 'menu.price_plan', `${change.length} prices: ${summary}`, ip); notifyStaff('menu');
  return batch;
}

export const describe = (b) => `${b.mode === 'pct' ? `${b.amount > 0 ? '+' : ''}${b.amount}%` : `${b.amount > 0 ? '+' : '-'}$${(Math.abs(b.amount) / 100).toFixed(2)}`} on ${b.scope === 'all' ? 'the whole menu' : b.scope === 'category' ? b.category : `${b.itemIds.length} picked dishes`}${b.round === 'none' ? '' : `, rounded to ${b.round}`}`;

/* ================= Google reviews ================= */
const PLACES_BASE = () => (process.env.PLACES_API_BASE || 'https://places.googleapis.com/v1').replace(/\/$/, '');
/** The call to Google, swappable for tests. Resolves to the Place Details JSON or throws {status}. */
let placesFetch = async (placeId, key) => {
  const r = await fetch(`${PLACES_BASE()}/places/${encodeURIComponent(placeId)}`, { headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'rating,userRatingCount,reviews' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw Object.assign(new Error(`google ${r.status}`), { status: r.status });
  return r.json();
};
export const setPlacesFetch = (fn) => { placesFetch = fn; };
const cache = new Map(); // slug|place|key-hash -> { at, data }
const CACHE_MS = 30 * 60_000;
const secret = (name) => db.prepare('SELECT value FROM pricedesk_secrets WHERE name = ?').get(name)?.value || '';
export const reviewKeyOf = (rv) => rv.name || `r:${crypto.createHash('sha1').update(`${rv.authorAttribution?.displayName || ''}|${rv.publishTime || ''}`).digest('hex').slice(0, 20)}`;

/** A ready-to-edit reply for a review, from the star rating. */
export function draftReply(s, b) {
  const first = (b.author || '').trim().split(/\s+/)[0] || '';
  const hi = `Hi ${first || 'there'},`; const biz = s.business_name || 'us';
  const call = s.business_phone ? `please call us at ${s.business_phone}` : 'please get in touch with us directly';
  const sign = s.business_name ? `\n\nThe ${s.business_name} team` : '';
  if (b.rating >= 5) return { tone: 'thanks', reply: `${hi} thank you so much for the 5-star review! We're really glad you enjoyed your visit to ${biz}. The whole team will love reading this, and we can't wait to see you again soon.${sign}` };
  if (b.rating === 4) return { tone: 'thanks', reply: `${hi} thank you for the kind words and the 4 stars! We're glad you had a good time at ${biz}. If there's anything that would have made it a 5, we'd love to hear it. Hope to see you again soon.${sign}` };
  if (b.rating === 3) return { tone: 'mixed', reply: `${hi} thank you for taking the time to share this. We're glad parts of your visit went well, and sorry it wasn't better all round. We've passed your comments on to the team so we can do better. We hope you'll give us another try soon.${sign}` };
  return { tone: 'sorry', reply: `${hi} we're really sorry your visit to ${biz} didn't go the way it should have. Thank you for telling us, and we've shared it with the team. We'd like to make it right, so ${call} and ask for a manager. We hope you'll give us another chance.${sign}` };
}

/* ----- Google rating trend ----- */
export const TREND_DAYS = 90;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** Saves today's rating and review count (one row a day, the latest fetch wins). */
function saveRatingDay(d) {
  const rating = Number(d?.rating);
  if (d?.rating === undefined || d?.rating === null || !Number.isFinite(rating)) return;
  const count = Math.max(0, Math.round(Number(d.userRatingCount) || 0));
  db.prepare('INSERT INTO google_rating_days (day, rating, count) VALUES (localtoday(), ?, ?) ON CONFLICT(day) DO UPDATE SET rating = excluded.rating, count = excluded.count').run(rating, count);
}
/** The latest snapshot and the change against the one about 30 days earlier (or the oldest there is). */
export function ratingChange(days) {
  if (!days.length) return { latest: null, change30: null };
  const last = days[days.length - 1];
  if (days.length < 2) return { latest: last, change30: null };
  const cut = addDays(last.day, -30);
  let base = days[0];
  for (const d of days) if (d.day <= cut) base = d;
  return { latest: last, change30: { since: base.day, rating: Math.round((last.rating - base.rating) * 100) / 100, count: last.count - base.count } };
}

/* ----- low reviews waiting for a reply ----- */
// Each review fetched from Google is kept (google_reviews_seen) so reviews of 3 stars or fewer with no reply marked can
// be counted and, once, reminded about after they have waited REMIND_AFTER_DAYS. Reviews posted more than
// REMIND_MAX_DAYS ago are counted but never reminded about (Google's list can hold old reviews).
export const REMIND_AFTER_DAYS = 2;
export const REMIND_MAX_DAYS = 30;
export const LOW_STARS = 3;
/** Google's publishTime ("2026-12-01T18:04:05.123456Z") as a UTC database time, or null. */
export const postedAtOf = (t) => { const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(String(t || '')); return m ? `${m[1]} ${m[2]}` : null; };
// A review seen for the first time, posted in the last ALERT_MAX_DAYS days, with ALERT_STARS stars or fewer is pushed to
// managers and owners right away, once (alerted_at; setting review_alert_instant). The 2-day reminder still comes later
// if no reply is marked, and then says "Still no reply".
export const ALERT_STARS = 2;
export const ALERT_MAX_DAYS = 7;
export const ALERT_TEXT_MAX = 80;
/** The review text on one line, cut to about ALERT_TEXT_MAX characters (at a word end when it can) with "…". */
export const alertSnippet = (t) => {
  const one = String(t || '').split(/\s+/).filter(Boolean).join(' ');
  const cp = [...one];
  if (cp.length <= ALERT_TEXT_MAX) return one;
  let cut = cp.slice(0, ALERT_TEXT_MAX - 1);
  const sp = cut.lastIndexOf(' ');
  if (sp >= ALERT_TEXT_MAX / 2) cut = cut.slice(0, sp); // end on a whole word when there is one
  return `${cut.join('').trimEnd()}…`;
};
export function reviewAlertText(author, rating, text) {
  const who = String(author || '').trim().split(/\s+/)[0] || 'a Google user';
  const snip = alertSnippet(text);
  return `New ${rating}-star Google review from ${who}${snip ? `: '${snip}'` : '.'} Tap to reply.`;
}
function saveSeenReviews(list, nowMs = Date.now()) {
  const now = nowSql();
  const had = db.prepare('SELECT 1 x FROM google_reviews_seen WHERE review_key = ?');
  const put = db.prepare(`INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES (?,?,?,?,?,?)
    ON CONFLICT(review_key) DO UPDATE SET author = excluded.author, rating = excluded.rating, text = excluded.text`);
  const fresh = [];
  for (const rv of list) {
    const isNew = !had.get(rv.key);
    const posted = postedAtOf(rv.time) || now;
    put.run(rv.key, rv.author, rv.rating, rv.text, posted, now);
    if (isNew) fresh.push({ ...rv, posted });
  }
  const s = getSettings();
  if (s.review_alert_instant === '0') return;
  const since = sqlAt(nowMs - ALERT_MAX_DAYS * DAY_MS);
  for (const rv of fresh) {
    if (!(rv.rating >= 1 && rv.rating <= ALERT_STARS) || rv.posted < since) continue;
    if (!db.prepare('UPDATE google_reviews_seen SET alerted_at = ? WHERE review_key = ? AND alerted_at IS NULL').run(now, rv.key).changes) continue;
    pushToUsers(['manager', 'owner'], { title: `${s.business_name}: new ${rv.rating}-star review`, body: reviewAlertText(rv.author, rv.rating, rv.text), tag: `review-${rv.key}`, url: '/price-desk' }).catch(() => {});
  }
}
const WAITING = `FROM google_reviews_seen s WHERE s.rating BETWEEN 1 AND ${LOW_STARS} AND NOT EXISTS (SELECT 1 FROM google_review_replies r WHERE r.review_key = s.review_key)`;
const daysSince = (at, nowMs) => Math.max(0, Math.floor((nowMs - Date.parse(`${String(at).replace(' ', 'T').slice(0, 19)}Z`)) / DAY_MS));
export function waitingReviews(nowMs = Date.now()) {
  const count = db.prepare(`SELECT COUNT(*) n ${WAITING}`).get().n;
  const reviews = db.prepare(`SELECT s.* ${WAITING} ORDER BY s.posted_at DESC, s.review_key LIMIT 50`).all().map((r) => ({
    key: r.review_key, author: r.author || 'A Google user', rating: r.rating, text: r.text, postedAt: r.posted_at, days: daysSince(r.posted_at, nowMs), remindedAt: r.reminded_at || null, alertedAt: r.alerted_at || null }));
  return { count, afterDays: REMIND_AFTER_DAYS, stars: LOW_STARS, reviews };
}
/** Reminds managers and owners once about each low review that has waited long enough. Returns how many. */
export function reviewReminderSweep(nowMs = Date.now()) {
  const due = db.prepare(`SELECT s.* ${WAITING} AND s.reminded_at IS NULL AND s.posted_at <= ? AND s.posted_at >= ? ORDER BY s.posted_at, s.review_key`)
    .all(sqlAt(nowMs - REMIND_AFTER_DAYS * DAY_MS), sqlAt(nowMs - REMIND_MAX_DAYS * DAY_MS));
  if (!due.length) return 0;
  const at = nowSql();
  for (const r of due) db.prepare('UPDATE google_reviews_seen SET reminded_at = ? WHERE review_key = ?').run(at, r.review_key);
  const biz = getSettings().business_name; const one = due[0];
  // after an instant alert, the reminder says so: the team already heard about it once
  const still = due.some((r) => r.alerted_at) ? 'Still no reply. ' : '';
  const msg = due.length === 1
    ? { title: `${biz}: a review is waiting for a reply`, body: `${still}${one.author || 'A Google user'} gave ${one.rating} ${one.rating === 1 ? 'star' : 'stars'} ${daysSince(one.posted_at, nowMs)} days ago and nobody has replied yet.` }
    : { title: `${biz}: reviews waiting for a reply`, body: `${still}${due.length} reviews of ${LOW_STARS} stars or fewer have waited over ${REMIND_AFTER_DAYS} days for a reply.` };
  pushToUsers(['manager', 'owner'], { ...msg, tag: 'review-reminder', url: '/price-desk' }).catch(() => {});
  return due.length;
}

export function registerPriceDesk({ staff, h }) {
  const { wrap, parse, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');

  /* ----- planner ----- */
  staff.post('/price-plan/preview', mgr, (req, res) => {
    const b = readPlan(req.body, parse);
    res.json({ ...pricePlan(b), summary: describe(b) });
  });
  staff.post('/price-plan/apply', owner, (req, res) => {
    const b = readPlan(req.body, parse);
    if (h.priceSweep) h.priceSweep();
    const plan = pricePlan(b);
    const change = plan.items.filter((r) => r.changeCents !== 0);
    if (!change.length) throw err('None of these prices would change');
    const batch = applyPrices(change, req.user, clientIp(req), describe(b), notifyStaff);
    res.json({ batch, changed: change.length, unchanged: plan.items.length - change.length });
  });
  staff.get('/price-plan/history', mgr, (req, res) => {
    const rows = db.prepare('SELECT c.*, m.price_cents now_cents FROM price_changes c LEFT JOIN menu_items m ON m.id = c.item_id WHERE c.batch IS NOT NULL ORDER BY c.id DESC LIMIT 3000').all();
    const batches = []; const by = new Map();
    for (const r of rows) {
      let g = by.get(r.batch);
      if (!g) { if (batches.length >= 20) continue; g = { batch: r.batch, at: r.at, by: nameOf(r.user_id), undoneAt: r.undone_at || null, items: [] }; by.set(r.batch, g); batches.push(g); }
      g.items.unshift({ itemId: r.item_id, name: r.name, oldCents: r.old_cents, newCents: r.new_cents, nowCents: r.now_cents ?? null, changedSince: r.now_cents !== r.new_cents });
    }
    res.json({ batches: batches.map((g) => ({ ...g, count: g.items.length, upCents: g.items.reduce((a, i) => a + i.newCents - i.oldCents, 0), undone: Boolean(g.undoneAt) })) });
  });
  staff.post('/price-plan/undo/:batch', owner, (req, res) => {
    const batch = String(req.params.batch || '');
    const rows = BATCH.test(batch) ? db.prepare('SELECT * FROM price_changes WHERE batch = ? ORDER BY id').all(batch) : [];
    if (!rows.length) throw err('Not found', 404);
    if (rows[0].undone_at) throw err('That change was already undone', 409);
    if (h.priceSweep) h.priceSweep();
    const at = nowSql(); let restored = 0; let skipped = 0;
    db.transaction(() => {
      for (const r of rows) {
        const m = db.prepare('SELECT price_cents FROM menu_items WHERE id = ?').get(r.item_id);
        if (!m || m.price_cents !== r.new_cents) { skipped += 1; continue; }
        db.prepare('UPDATE menu_items SET price_cents = ? WHERE id = ?').run(r.old_cents, r.item_id);
        db.prepare('INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, user_id) VALUES (?,?,?,?,?,?)').run(r.item_id, r.name, r.new_cents, r.old_cents, at, req.user.id);
        db.prepare('INSERT INTO price_seen (item_id, cents) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents').run(r.item_id, r.old_cents);
        restored += 1;
      }
      db.prepare('UPDATE price_changes SET undone_at = ? WHERE batch = ?').run(at, batch);
    })();
    audit(req.user, 'menu.price_undo', `${restored} prices put back${skipped ? `, ${skipped} skipped (changed since)` : ''}`, clientIp(req)); notifyStaff('menu');
    res.json({ restored, skipped });
  });

  staff.get('/price-desk/results', mgr, (req, res) => {
    if (h.priceSweep) h.priceSweep();
    const days = qDays(req.query.days, 14, 7, 30);
    res.json({ days, lookbackDays: RESULT_LOOKBACK_DAYS, changes: priceResults(days) });
  });
  // Put the old price back for one dish of a change (also one dish out of a planned batch, leaving the others as they are).
  staff.post('/price-desk/put-back/:id', owner, (req, res) => {
    const id = h.idParam(req);
    if (h.priceSweep) h.priceSweep();
    const r = db.prepare('SELECT * FROM price_changes WHERE id = ?').get(id);
    if (!r) throw err('Not found', 404);
    if (r.undone_at) throw err('That change was already undone', 409);
    if (r.put_back_of || db.prepare('SELECT 1 x FROM price_changes WHERE put_back_of = ?').get(r.id)) throw err('The old price was already put back', 409);
    if (r.old_cents === r.new_cents) throw err('That change did not move the price', 409);
    const blk = putBackBlock(r);
    if (blk.note) throw err(`${blk.note}, so the old price was not put back`, 409);
    const at = nowSql();
    db.transaction(() => {
      db.prepare('UPDATE menu_items SET price_cents = ? WHERE id = ?').run(r.old_cents, r.item_id);
      db.prepare('INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, user_id, put_back_of) VALUES (?,?,?,?,?,?,?)').run(r.item_id, r.name, r.new_cents, r.old_cents, at, req.user.id, r.id);
      db.prepare('INSERT INTO price_seen (item_id, cents) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents').run(r.item_id, r.old_cents);
    })();
    audit(req.user, 'menu.price_put_back', `${r.name}: $${(r.new_cents / 100).toFixed(2)} back to $${(r.old_cents / 100).toFixed(2)}`, clientIp(req)); notifyStaff('menu');
    res.json({ ok: true, itemId: r.item_id, name: r.name, priceCents: r.old_cents });
  });

  /* ----- Google reviews desk ----- */
  const setup = () => ({ placeIdSet: Boolean(getSettings().google_place_id), keySet: Boolean(secret('google_places_key')) });
  staff.get('/reviews-desk/setup', mgr, (req, res) => res.json(setup()));
  staff.put('/reviews-desk/key', owner, (req, res) => {
    const b = parse(z.object({ key: z.string().trim().max(200).refine((k) => k === '' || /^[A-Za-z0-9_-]{20,}$/.test(k), 'That does not look like a Google API key') }), req.body);
    if (b.key) db.prepare('INSERT INTO pricedesk_secrets (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run('google_places_key', b.key);
    else db.prepare("DELETE FROM pricedesk_secrets WHERE name = 'google_places_key'").run();
    audit(req.user, 'reviews.key', b.key ? 'Google key saved' : 'Google key removed', clientIp(req)); notifyStaff('reviews');
    res.json({ ok: true, keySet: Boolean(b.key) });
  });
  staff.get('/reviews-desk', mgr, wrap(async (req, res) => {
    const placeId = getSettings().google_place_id || ''; const key = secret('google_places_key');
    if (!placeId || !key) return res.json({ configured: false, placeIdSet: Boolean(placeId), keySet: Boolean(key) });
    const ck = `${currentSlug()}|${placeId}|${crypto.createHash('sha1').update(key).digest('hex')}`;
    let hit = cache.get(ck);
    if (!hit || Date.now() - hit.at > CACHE_MS || (req.query.refresh === '1' && Date.now() - hit.at > 60_000)) {
      try { hit = { at: Date.now(), data: await placesFetch(placeId, key) }; cache.set(ck, hit); } catch (e) {
        const denied = [400, 401, 403, 404].includes(e.status);
        return res.json({ configured: true, error: denied ? 'Google turned down the place ID or key. Check both in Settings.' : 'Could not reach Google right now. Try again in a few minutes.' });
      }
      saveRatingDay(hit.data);
      saveSeenReviews((Array.isArray(hit.data?.reviews) ? hit.data.reviews : []).map((rv) => ({ key: reviewKeyOf(rv), author: rv.authorAttribution?.displayName || '',
        rating: Math.round(Number(rv.rating) || 0), text: rv.text?.text || rv.originalText?.text || '', time: rv.publishTime || null })));
    }
    const d = hit.data || {};
    const replies = Object.fromEntries(db.prepare('SELECT * FROM google_review_replies').all().map((r) => [r.review_key, r]));
    const reviews = (Array.isArray(d.reviews) ? d.reviews : []).map((rv) => {
      const k = reviewKeyOf(rv); const rp = replies[k];
      return { key: k, author: rv.authorAttribution?.displayName || 'A Google user', rating: Number(rv.rating) || 0, text: rv.text?.text || rv.originalText?.text || '',
        time: rv.publishTime || null, ago: rv.relativePublishTimeDescription || '', link: rv.googleMapsUri || rv.authorAttribution?.uri || null,
        replied: Boolean(rp), reply: rp?.reply || '', repliedAt: rp?.at || null, repliedBy: rp ? nameOf(rp.user_id) : null };
    });
    res.json({ configured: true, rating: d.rating ?? null, count: d.userRatingCount ?? 0, reviews, fetchedAt: new Date(hit.at).toISOString() });
  }));
  // The rating and review count over time: one snapshot a day, saved whenever the reviews are fetched from Google.
  staff.get('/reviews-desk/trend', mgr, (req, res) => {
    const today = db.prepare('SELECT localtoday() d').get().d;
    const days = db.prepare('SELECT day, rating, count FROM google_rating_days WHERE day >= ? AND day <= ? ORDER BY day').all(addDays(today, -(TREND_DAYS - 1)), today);
    res.json({ days, today, ...ratingChange(days) });
  });
  staff.post('/reviews-desk/draft', mgr, (req, res) => {
    const b = parse(z.object({ author: z.string().trim().max(80).default(''), rating: z.number().int().min(1, 'Pick 1 to 5 stars').max(5, 'Pick 1 to 5 stars'), text: z.string().max(4000).default('') }), req.body);
    res.json(draftReply(getSettings(), b));
  });
  staff.post('/reviews-desk/replied', mgr, (req, res) => {
    const b = parse(z.object({ reviewKey: z.string().trim().min(1, 'Missing review').max(300), reply: z.string().trim().max(4000).default(''), replied: z.boolean().default(true) }), req.body);
    if (b.replied) db.prepare('INSERT INTO google_review_replies (review_key, reply, user_id, at) VALUES (?,?,?,?) ON CONFLICT(review_key) DO UPDATE SET reply = excluded.reply, user_id = excluded.user_id, at = excluded.at').run(b.reviewKey, b.reply, req.user.id, nowSql());
    else db.prepare('DELETE FROM google_review_replies WHERE review_key = ?').run(b.reviewKey);
    notifyStaff('reviews'); res.json({ ok: true, replied: b.replied });
  });
  // Reviews of 3 stars or fewer with no reply marked yet, from every review fetched so far.
  staff.get('/reviews-desk/waiting', mgr, (req, res) => res.json(waitingReviews()));
  staff.post('/reviews-desk/waiting/check', mgr, (req, res) => {
    const sent = reviewReminderSweep();
    if (sent) notifyStaff('reviews');
    res.json({ sent, ...waitingReviews() });
  });
  every('review reminders', 60 * 60_000, () => forEachLocation(() => { if (reviewReminderSweep()) notifyStaff('reviews'); }).catch(() => {}));
  staff.get('/reviews-desk/replied', mgr, (req, res) => {
    res.json(db.prepare('SELECT * FROM google_review_replies ORDER BY at DESC, review_key LIMIT 200').all().map((r) => ({ reviewKey: r.review_key, reply: r.reply, at: r.at, by: nameOf(r.user_id) })));
  });
}
