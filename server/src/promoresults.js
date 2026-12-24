// Promo code results: for a period (default the last 30 days, 7 to 365), per promo code: orders, sales, discount given,
// average check, guests, new guests and guests who came back within 30 days. Managers and owners, on the Marketing page
// next to the promo codes.
//
// Where the numbers come from:
//  - An order counts for a code when orders.promo_code is that code (any case), the order is not void, and it was made on
//    a local day inside the period. Sales are orders.total_cents, discount given is orders.discount_cents (the same as
//    the promo list's own totals), average check is sales / orders.
//  - Guests are the customers the orders are linked to (orders.customer_id, the same guest identity the guest return
//    report uses). Orders with no customer attached are counted as orders but not as guests (unknownOrders).
//  - A new guest is one whose first order ever (not void, earliest by time) is one of that code's orders in the period.
//  - A guest came back when they placed another order (not void, any kind) within 30 days after their first order with
//    that code in the period. Guests whose 30 days are not over yet and who have not come back are "still waiting".
import { db, localToday } from './db.js';

export const PROMO_REPEAT_DAYS = 30;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const plusDaysTs = (ts, n) => new Date(Date.parse(`${ts.replace(' ', 'T')}Z`) + n * 86400000).toISOString().replace('T', ' ').slice(0, 19);
const nowTs = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

export function promoResults(daysIn) {
  const raw = String(daysIn ?? '');
  const days = /^\d+$/.test(raw) ? Math.min(365, Math.max(7, Number(raw))) : 30;
  const to = localToday(); const from = addDays(to, -(days - 1)); const now = nowTs();
  const promos = new Map(db.prepare('SELECT * FROM promos ORDER BY id').all().map((p) => [String(p.code).toUpperCase(), p]));
  const orders = db.prepare(`SELECT id, customer_id, promo_code, total_cents, discount_cents, created_at FROM orders WHERE promo_code IS NOT NULL AND promo_code <> ''
    AND status <> 'void' AND localdate(created_at) >= ? AND localdate(created_at) <= ? ORDER BY created_at, id`).all(from, to);
  const firstOrder = db.prepare("SELECT id FROM orders WHERE customer_id = ? AND status <> 'void' ORDER BY created_at, id LIMIT 1");
  const cameBack = db.prepare("SELECT 1 FROM orders WHERE customer_id = ? AND status <> 'void' AND id <> ? AND created_at > ? AND created_at <= ? LIMIT 1");
  const groups = new Map();
  for (const o of orders) {
    const key = String(o.promo_code).trim().toUpperCase();
    const g = groups.get(key) || { key, orders: 0, sales: 0, given: 0, unknown: 0, guests: new Map(), ids: new Set() };
    g.orders += 1; g.sales += o.total_cents; g.given += o.discount_cents; g.ids.add(o.id);
    if (o.customer_id === null || o.customer_id === undefined) g.unknown += 1;
    else if (!g.guests.has(o.customer_id)) g.guests.set(o.customer_id, o);
    groups.set(key, g);
  }
  const all = { orders: 0, sales: 0, given: 0, unknown: 0, guests: new Set(), fresh: new Set(), back: new Set() };
  const codes = [...groups.values()].map((g) => {
    let fresh = 0; let back = 0; let waiting = 0;
    for (const [cid, o] of g.guests) {
      const first = firstOrder.get(cid);
      if (first && g.ids.has(first.id)) { fresh += 1; all.fresh.add(cid); }
      const until = plusDaysTs(o.created_at, PROMO_REPEAT_DAYS);
      if (cameBack.get(cid, o.id, o.created_at, until)) { back += 1; all.back.add(cid); } else if (until > now) waiting += 1;
      all.guests.add(cid);
    }
    all.orders += g.orders; all.sales += g.sales; all.given += g.given; all.unknown += g.unknown;
    const p = promos.get(g.key);
    return { code: p ? p.code : g.key, promoId: p ? p.id : null, kind: p ? p.kind : null, value: p ? p.value : null, note: p ? p.note || null : null, active: p ? p.active === 1 : false,
      orders: g.orders, salesCents: g.sales, discountCents: g.given, avgCheckCents: Math.round(g.sales / g.orders), guests: g.guests.size, newGuests: fresh,
      repeatGuests: back, repeatWaiting: waiting, unknownOrders: g.unknown };
  }).sort((a, b) => b.salesCents - a.salesCents || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return { days, from, to, repeatDays: PROMO_REPEAT_DAYS, codes,
    totals: { orders: all.orders, salesCents: all.sales, discountCents: all.given, avgCheckCents: all.orders ? Math.round(all.sales / all.orders) : 0,
      guests: all.guests.size, newGuests: all.fresh.size, repeatGuests: all.back.size, unknownOrders: all.unknown } };
}

export function registerPromoResults({ staff, h }) {
  staff.get('/promos/results', h.requireAuth('manager'), (req, res) => res.json(promoResults(req.query.days)));
}
