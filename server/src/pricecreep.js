// Supplier price creep (Purchasing > Price watch): per supplier, which items cost more now than at the start of the
// period, from what was paid on received supplier orders (purchase_orders status 'received', po_lines.cost_cents per
// unit and received_qty). Price watch (plus.js, ingredient_costs) lists every cost change per ingredient; this adds them
// up per supplier. Ported to Go in backend/internal/server/pricecreep.go.
// GET /suppliers/price-creep?days=90 (managers; 7-365 days, default 90). For each supplier with deliveries in the period:
//   - per item: the unit cost on the first and the last delivery in the period, how many deliveries, how many times the
//     cost went up from one delivery to the next, the change in percent, how much a month is bought (what was received
//     in the period, scaled to 30 days) and what the change costs a month at that volume;
//   - items with two or more deliveries are compared; upCount of them cost more on the last delivery than the first;
//   - avgPct: the supplier's average change weighted by what is spent on each item (sum of monthly qty x change over
//     sum of monthly qty x first cost), and extraCentsPerMonth: the sum of monthly qty x change;
//   - flagged when avgPct is more than the price_creep_pct setting (default 5, 0 = off), with plain text such as
//     "Fresh Farms: 6 of 9 items cost more than 90 days ago, about 7% on average, about $85 more a month."
import { db, getSettings } from './db.js';

const EPS = 0.005;
const round1 = (x) => Math.round(x * 10) / 10;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Higher first; null last. */
const desc = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : b - a);

export function creepPct() {
  const n = Number(getSettings().price_creep_pct ?? 5);
  return Number.isFinite(n) && n >= 0 ? n : 5;
}

/** The per-supplier report for the last `days` days, worked out from now. */
export function priceCreep(days, now = Date.now()) {
  const since = new Date(now - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
  const rows = db.prepare(`SELECT p.supplier_id, s.name supplier, l.ingredient_id, g.name, g.unit, l.cost_cents, COALESCE(l.received_qty, l.qty) qty
    FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id JOIN suppliers s ON s.id = p.supplier_id JOIN ingredients g ON g.id = l.ingredient_id
    WHERE p.status = 'received' AND p.received_at >= ? AND COALESCE(l.received_qty, l.qty) > 0 AND l.cost_cents > 0
    ORDER BY p.supplier_id, l.ingredient_id, p.received_at, p.id, l.id`).all(since);
  const limit = creepPct();
  const sups = new Map();
  for (const r of rows) {
    if (!sups.has(r.supplier_id)) sups.set(r.supplier_id, { supplierId: r.supplier_id, name: r.supplier, items: new Map() });
    const its = sups.get(r.supplier_id).items;
    if (!its.has(r.ingredient_id)) its.set(r.ingredient_id, { ingredientId: r.ingredient_id, name: r.name, unit: r.unit, costs: [], qty: 0 });
    const it = its.get(r.ingredient_id);
    it.costs.push(r.cost_cents); it.qty += r.qty;
  }
  const out = [];
  for (const s of sups.values()) {
    let upCount = 0; let compared = 0; let extra = 0; let base = 0;
    const lines = [...s.items.values()].map((it) => {
      const first = it.costs[0]; const last = it.costs[it.costs.length - 1];
      let rises = 0;
      for (let i = 1; i < it.costs.length; i += 1) if (it.costs[i] > it.costs[i - 1] + EPS) rises += 1;
      const monthly = (it.qty * 30) / days;
      const both = it.costs.length >= 2;
      const up = both && last > first + EPS;
      if (both) { compared += 1; extra += monthly * (last - first); base += monthly * first; if (up) upCount += 1; }
      return { ingredientId: it.ingredientId, name: it.name, unit: it.unit, firstCents: first, lastCents: last, deliveries: it.costs.length, rises,
        pct: both ? round1(((last - first) / first) * 100) : null, up, monthlyQty: round1(monthly), extraCentsPerMonth: both ? Math.round(monthly * (last - first)) : 0 };
    });
    lines.sort((a, b) => desc(a.pct, b.pct) || cmp(a.name, b.name) || a.ingredientId - b.ingredientId);
    const avgPct = compared && base > 0 ? round1((extra / base) * 100) : null;
    const extraCents = Math.round(extra);
    const flagged = limit > 0 && avgPct !== null && avgPct > limit;
    let text = null;
    if (compared) {
      const about = (p) => (Math.round(p) >= 1 ? `about ${Math.round(p)}%` : 'less than 1%');
      const dollars = Math.round(Math.abs(extraCents) / 100);
      const usdT = dollars >= 1 ? `about $${dollars}` : 'less than $1';
      const less = avgPct < 0 ? `you pay ${about(-avgPct)} less overall` : '';
      text = !upCount ? `${s.name}: no items cost more than ${days} days ago${less ? `, and ${less}` : ''}.`
        : `${s.name}: ${upCount} of ${compared} item${compared === 1 ? '' : 's'} cost more than ${days} days ago`
          + (avgPct > 0 ? `, ${about(avgPct)} on average, ${usdT} more a month.` : less ? `, but ${less}.` : ', but about the same overall.');
    }
    out.push({ supplierId: s.supplierId, name: s.name, items: lines.length, compared, upCount, avgPct, extraCentsPerMonth: extraCents, flagged, text, lines });
  }
  out.sort((a, b) => Number(b.flagged) - Number(a.flagged) || desc(a.avgPct, b.avgPct) || cmp(a.name, b.name) || a.supplierId - b.supplierId);
  return { days, thresholdPct: limit, flagged: out.filter((s) => s.flagged).map((s) => s.text), suppliers: out };
}

export function registerPriceCreep({ staff, h }) {
  const mgr = h.requireAuth('manager');
  staff.get('/suppliers/price-creep', mgr, (req, res) => {
    let days = Math.floor(Number(req.query.days));
    if (!Number.isFinite(days) || days <= 0) days = 90;
    days = Math.min(365, Math.max(7, days));
    res.json(priceCreep(days));
  });
}
