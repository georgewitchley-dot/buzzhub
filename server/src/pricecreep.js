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
//   - alertedAt: when owners and managers were last told about this supplier (price_creep_alerts), or null.
// Alert (autopilot job "price creep", checked every hour, acts on Mondays from 9:00 in the business time zone): every
// supplier flagged over the last 90 days that nobody was told about in the last 30 days gets one phone alert to owners and
// managers with that plain text (push tag price-creep-<supplier id>, kind "Price changes"), audited
// (supplier.price_creep), and remembered in price_creep_alerts. POST /suppliers/price-creep/check runs it now, any day.
// While a supplier is flagged it also shows in the Command Center's Needs you (h.priceCreepFlagged).
import { db, getSettings, audit, registerSchema, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';

registerSchema((d) => {
  d.exec("CREATE TABLE IF NOT EXISTS price_creep_alerts (supplier_id INTEGER PRIMARY KEY, pct REAL, extra_cents INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', alerted_at TEXT NOT NULL)");
});

/** The period the alert and Needs you look at, and how long one supplier's alert is remembered. */
export const CREEP_ALERT_DAYS = 90;
export const CREEP_REPEAT_DAYS = 30;
const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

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
    const al = db.prepare('SELECT alerted_at FROM price_creep_alerts WHERE supplier_id = ?').get(s.supplierId);
    out.push({ supplierId: s.supplierId, name: s.name, items: lines.length, compared, upCount, avgPct, extraCentsPerMonth: extraCents, flagged, text, lines, alertedAt: al ? al.alerted_at : null });
  }
  out.sort((a, b) => Number(b.flagged) - Number(a.flagged) || desc(a.avgPct, b.avgPct) || cmp(a.name, b.name) || a.supplierId - b.supplierId);
  return { days, thresholdPct: limit, flagged: out.filter((s) => s.flagged).map((s) => s.text), suppliers: out };
}

/** Suppliers flagged over the last CREEP_ALERT_DAYS days (for the alert and Needs you). */
export function priceCreepFlagged(now = Date.now()) {
  return priceCreep(CREEP_ALERT_DAYS, now).suppliers.filter((s) => s.flagged)
    .map((s) => ({ supplierId: s.supplierId, name: s.name, avgPct: s.avgPct, extraCentsPerMonth: s.extraCentsPerMonth, text: s.text, alertedAt: s.alertedAt }));
}

/** One phone alert per newly flagged supplier (not told about in the last CREEP_REPEAT_DAYS days). Returns the alerts sent. */
export function priceCreepSweep(now = Date.now()) {
  const since = sqlTs(now - CREEP_REPEAT_DAYS * 86400000);
  const biz = getSettings().business_name;
  const sent = [];
  for (const s of priceCreepFlagged(now)) {
    if (s.alertedAt && s.alertedAt > since) continue;
    db.prepare(`INSERT INTO price_creep_alerts (supplier_id, pct, extra_cents, text, alerted_at) VALUES (?,?,?,?,?)
      ON CONFLICT(supplier_id) DO UPDATE SET pct = excluded.pct, extra_cents = excluded.extra_cents, text = excluded.text, alerted_at = excluded.alerted_at`)
      .run(s.supplierId, s.avgPct, s.extraCentsPerMonth, s.text, sqlTs(now));
    audit(null, 'supplier.price_creep', s.text, null);
    pushToUsers(['manager', 'owner'], { title: `${biz}: ${s.name} prices are creeping up`, body: `${s.text} See Purchasing, Price watch.`, tag: `price-creep-${s.supplierId}`, url: '/purchasing?tab=watch' }).catch(() => {});
    sent.push(s.text);
  }
  return sent;
}

const WEEKDAY = new Map();
/** Monday from 9:00 in the business time zone: when the weekly check runs. */
function creepDue(now = new Date()) {
  const tz = currentTz();
  if (!WEEKDAY.has(tz)) WEEKDAY.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', hour: 'numeric', hourCycle: 'h23' }));
  const parts = Object.fromEntries(WEEKDAY.get(tz).formatToParts(now).map((p) => [p.type, p.value]));
  return parts.weekday === 'Monday' && Number(parts.hour) % 24 >= 9;
}

export function registerPriceCreep({ staff, h }) {
  const mgr = h.requireAuth('manager');
  h.priceCreepFlagged = priceCreepFlagged;
  staff.post('/suppliers/price-creep/check', mgr, (req, res) => {
    const sent = priceCreepSweep();
    if (sent.length) h.notifyStaff('purchasing');
    res.json({ sent: sent.length, alerts: sent, flagged: priceCreepFlagged().map((s) => s.text) });
  });
  every('price creep', 60 * 60_000, () => forEachLocation(() => { if (creepDue() && priceCreepSweep().length) h.notifyStaff('purchasing'); }).catch(() => {}));
  staff.get('/suppliers/price-creep', mgr, (req, res) => {
    let days = Math.floor(Number(req.query.days));
    if (!Number.isFinite(days) || days <= 0) days = 90;
    days = Math.min(365, Math.max(7, days));
    res.json(priceCreep(days));
  });
}
