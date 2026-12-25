// Round 60: expected delivery days on supplier orders. Ported to Go in backend/internal/server/poexpect.go.
// - purchase_orders.expected_on (columns added in back.js): set with POST /purchase-orders {expectedOn} or
//   POST /purchase-orders/:id/send {expectedOn}, changed later with PUT /purchase-orders/:id/expected {expectedOn | null}
//   (managers; audited po.expected). Round 61 (supdelivery.js): an order made or sent without a date gets the supplier's
//   next delivery day when the supplier has delivery days on file; otherwise it stays without one.
// - The order answers add expectedOn and late (not received or cancelled, and the expected day is before today).
// - A late order is a Needs you item ("Order #12 from Fresh Farms was due yesterday", h.poLateList) and managers and
//   owners get one phone alert per order (tag stock-late-<id>, the "Stock and orders" kind; late_warned_at), from 8:00 in
//   the "standing orders" job (no new job) or now with POST /purchase-orders/late-check (managers). A new expected day
//   can be warned about again.
// - The supplier scorecard (supplierscore.js) counts orders received after their expected day as late.
import { z } from 'zod';
import { db, getSettings, audit, localToday } from './db.js';
import { pushToUsers } from './notify.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const WDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** "Jan 5" */
export const poDay = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** "Tuesday, Jan 5" (the supplier email). */
export const deliverBy = (d) => `${WDAY[new Date(`${d}T12:00:00Z`).getUTCDay()]}, ${poDay(d)}`;

/** The expected day from a request: null for null, '' or missing; a 400 for anything that is not a real day. */
export function expectedOnOf(v) {
  if (v === undefined || v === null || v === '') return null;
  if (!validDay(v)) throw err('Pick a real delivery date');
  return v;
}

/** An open order (draft or sent) whose expected day is before today. */
export const poIsLate = (po, today = localToday()) => (po.status === 'draft' || po.status === 'sent') && Boolean(po.expected_on) && po.expected_on < today;
/** What every order answer adds. */
export const poExpectFields = (po, today = localToday()) => ({ expectedOn: po.expected_on || null, late: poIsLate(po, today) });

/** Late open orders, oldest due first (Needs you and the alerts). */
export function poLateList(today = localToday()) {
  return db.prepare(`SELECT p.id, p.status, p.expected_on, p.late_warned_at, s.name FROM purchase_orders p LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status IN ('draft','sent') AND p.expected_on IS NOT NULL AND p.expected_on <> '' AND p.expected_on < ? ORDER BY p.expected_on, p.id`).all(today).map((p) => {
    const n = daysBetween(p.expected_on, today);
    const title = `Order #${p.id} from ${p.name || 'a supplier'} was due ${n === 1 ? 'yesterday' : `${n} days ago`}`;
    const detail = `Expected ${poDay(p.expected_on)}. ${p.status === 'draft' ? 'It was never sent. Send it, or change the expected date in Purchasing.' : 'It is not marked received yet. Call the supplier, then mark it received or change the expected date in Purchasing.'}`;
    return { poId: p.id, supplier: p.name || null, status: p.status, expectedOn: p.expected_on, daysLate: n, warned: Boolean(p.late_warned_at), title, detail };
  });
}

/** One phone alert to managers and owners per late order. Returns who was told about what. */
export function poLateSweep(today = localToday()) {
  const biz = getSettings().business_name;
  const out = [];
  for (const x of poLateList(today).filter((p) => !p.warned)) {
    db.prepare("UPDATE purchase_orders SET late_warned_at = datetime('now') WHERE id = ?").run(x.poId);
    pushToUsers(['manager', 'owner'], { title: `${biz}: order #${x.poId} is late`, body: `${x.title}. ${x.detail}`, tag: `stock-late-${x.poId}`, url: '/purchasing' }).catch(() => {});
    out.push({ poId: x.poId, supplier: x.supplier, expectedOn: x.expectedOn, text: x.title });
  }
  return out;
}

export function registerPoExpect({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff } = h;
  const mgr = requireAuth('manager');
  h.poLateList = poLateList; // Needs you (autopilot.js)
  h.poLateSweep = poLateSweep; // the "standing orders" job (backbar.js)

  staff.post('/purchase-orders/late-check', mgr, (req, res) => {
    const warned = poLateSweep();
    res.json({ count: warned.length, warned, late: poLateList().length });
  });

  staff.put('/purchase-orders/:id/expected', mgr, (req, res) => {
    const b = parse(z.object({ expectedOn: z.string().nullable() }), req.body);
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(idParam(req));
    if (!po) throw err('Not found', 404);
    if (po.status === 'cancelled') throw err('This order was cancelled', 409);
    const exp = expectedOnOf(b.expectedOn);
    db.prepare('UPDATE purchase_orders SET expected_on = ?, late_warned_at = NULL WHERE id = ?').run(exp, po.id);
    audit(req.user, 'po.expected', `PO ${po.id}: ${exp ? `expected ${poDay(exp)}` : 'no expected date'}`, clientIp(req));
    notifyStaff('purchasing');
    res.json({ ok: true, ...poExpectFields({ ...po, expected_on: exp }) });
  });
}
