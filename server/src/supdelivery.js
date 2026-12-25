// Round 61: supplier delivery days and the supplier order as a spreadsheet. Ported to Go in backend/internal/server/supdelivery.go.
// - suppliers.delivery_days ('' or weekdays 0-6 as "1,4" = Monday and Thursday), lead_days (0-14, default 1: how many days
//   after ordering the earliest delivery can be) and attach_csv (1 default / 0); the columns are added in back.js. Set on
//   POST/PUT /suppliers {deliveryDays: [1,4] or "1,4", leadDays, attachCsv} (left out on PUT = kept).
// - An order made without an expected day (POST /purchase-orders, catering orders, standing orders, auto reorder) or sent
//   without one (POST /purchase-orders/:id/send with expectedOn left out) gets the first delivery day at least lead_days
//   after today (business time zone). With no delivery days on file nothing changes (no expected day).
// - Supplier answers (GET /ingredients suppliers, the supplier on an order) add deliveryDays, leadDays, nextDelivery and
//   attachCsv; standing orders add arrivesOn (the delivery day after the next run).
// - The supplier order email carries order-<id>.csv (Item, Supplier code, Quantity, Unit, Price) when attach_csv is on,
//   with one extra line "The order is attached as a spreadsheet." (back.js). ingredients.supplier_code is the
//   supplier's own item code (optional, on the ingredient form).
import { db, localToday } from './db.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
export const DAYS_MSG = 'Pick delivery days from Sunday to Saturday';
export const LEAD_MSG = 'Lead time is 0 to 14 days';

/** Delivery days from a request: an array of weekdays 0-6 or a string "1,4"; '' for none. Sorted, each once. */
export function deliveryDaysArg(v) {
  let xs;
  if (v === null || v === '') return '';
  if (Array.isArray(v)) xs = v;
  else if (typeof v === 'string' && /^\s*\d(\s*,\s*\d)*\s*$/.test(v)) xs = v.split(',').map((x) => Number(x.trim()));
  else throw err(DAYS_MSG);
  if (xs.length > 7 || !xs.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) throw err(DAYS_MSG);
  return [...new Set(xs)].sort((a, b) => a - b).join(',');
}
/** Lead days from a request: a whole number 0-14. */
export function leadDaysArg(v) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 14) throw err(LEAD_MSG);
  return v;
}

export const deliveryDaysOf = (sup) => String(sup?.delivery_days || '').split(',').filter((x) => /^[0-6]$/.test(x)).map(Number);
const leadOf = (sup) => { const n = Number(sup?.lead_days); return Number.isInteger(n) && n >= 0 ? n : 1; };

/** The first delivery day at least lead days after orderDay; null without delivery days. */
export function deliveryFrom(sup, orderDay) {
  const days = deliveryDaysOf(sup);
  if (!sup || !days.length) return null;
  const start = addDays(orderDay, leadOf(sup));
  for (let i = 0; i < 7; i += 1) { const d = addDays(start, i); if (days.includes(dowOf(d))) return d; }
  return null;
}

/** What every supplier answer adds. */
export const supplierDeliveryFields = (sup, today = localToday()) => ({
  deliveryDays: deliveryDaysOf(sup), leadDays: leadOf(sup), nextDelivery: deliveryFrom(sup, today), attachCsv: Number(sup?.attach_csv ?? 1) !== 0,
});

/** Gives an order without an expected day its supplier's next delivery day (if any). Returns the day or null. */
export function setDefaultExpected(poId, today = localToday()) {
  const po = db.prepare('SELECT id, supplier_id, expected_on FROM purchase_orders WHERE id = ?').get(poId);
  if (!po || po.expected_on) return po?.expected_on || null;
  const d = deliveryFrom(db.prepare('SELECT * FROM suppliers WHERE id = ?').get(po.supplier_id), today);
  if (d) db.prepare('UPDATE purchase_orders SET expected_on = ? WHERE id = ?').run(d, po.id);
  return d;
}

const csvCell = (v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? `'${s}` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** The order as a spreadsheet: Item, Supplier code, Quantity, Unit, Price (per unit). */
export function supplierOrderCsv(poId) {
  const lines = db.prepare('SELECT l.qty, l.cost_cents, g.name, g.unit, g.supplier_code FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id').all(poId);
  const rows = [['Item', 'Supplier code', 'Quantity', 'Unit', 'Price'], ...lines.map((l) => [l.name, l.supplier_code || '', round(l.qty), l.unit, (Math.round(l.cost_cents) / 100).toFixed(2)])];
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}
