// Round 63 (lane D): what is still open in a month before it is closed. Ported to Go in
// backend/internal/server/closecheck.go.
// - GET /books/close-check?month=YYYY-MM (managers; accountants read it; no month = last month):
//   {month, label, over, closed, items: [{kind, id, text, link, blocking}], blocking, count, text}.
//   Kinds, in this order:
//     open-order      blocking  orders still open (open, sent, ready) whose business day is in the month
//     clocked-in      blocking  shifts clocked in during the month and never clocked out
//     cash-out        blocking  a driver with cash deliveries, or a server with paid checks, on a day of the month with no
//                               check-out / cash-out, once the business uses that check-out (any settle on or before the
//                               month's last day; a business that never cashes out is not asked to)
//     supplier-bill   info      open supplier bills dated in the month
//     recurring-bill  info      recurring bills (not autopay) due on or before the month's last day and not marked paid
//     no-deposit      info      per source, days with sales and no bank deposit (once any deposit is recorded)
//     invoice         info      invoices sent in the month and not paid in full
//     not-reconciled  info      the month's bank deposits are not marked reconciled (once any deposit is recorded)
// - POST /books/close (monthclose.js) refuses with 409 "<Month> has N things still open. Close it anyway with force."
//   while there are blocking items, unless the body has force: true (then audited with the count).
import { db, localToday } from './db.js';
import { dayBounds } from './ops.js';
import { monthLabel } from './monthclose.js';
import { depUncovered, depositsInUse, depShortDay } from './depmonth.js';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const fmt = (c) => `$${(c / 100).toFixed(2)}`;
const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const monthEnd = (m) => { const y = Number(m.slice(0, 4)); const mo = Number(m.slice(5, 7)); return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`; };
const lastMonth = () => { const t = localToday(); const y = Number(t.slice(0, 4)); const mo = Number(t.slice(5, 7)); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`; };
const SRC_LABEL = { cash: 'Cash', card: 'Card', app: 'Payment app' };

/** Everything still open in the month, blocking items first by kind. */
export function closeCheckItems(month) {
  const from = `${month}-01`; const to = monthEnd(month);
  const start = dayBounds(from).start; const end = dayBounds(to).end;
  const items = [];
  const add = (kind, id, text, link, blocking) => items.push({ kind, id, text, link, blocking });

  for (const o of db.prepare("SELECT id, number, customer_name, localdate(created_at) d FROM orders WHERE status IN ('open','sent','ready') AND created_at >= ? AND created_at < ? ORDER BY created_at, id").all(start, end)) {
    add('open-order', o.id, `Order #${o.number}${o.customer_name ? ` (${o.customer_name})` : ''} from ${depShortDay(o.d)} is still open`, '/orders', true);
  }
  for (const s of db.prepare('SELECT s.id, u.name, localdate(s.clock_in) d FROM shifts s LEFT JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL AND s.clock_in >= ? AND s.clock_in < ? ORDER BY s.clock_in, s.id').all(start, end)) {
    add('clocked-in', s.id, `${s.name || 'Someone'} is still clocked in since ${depShortDay(s.d)}`, '/shifts', true);
  }
  if (db.prepare('SELECT 1 FROM driver_settles WHERE day <= ? LIMIT 1').get(to)) {
    const settled = new Set(db.prepare('SELECT day, user_id FROM driver_settles WHERE day >= ? AND day <= ?').all(from, to).map((x) => `${x.day}:${x.user_id}`));
    const rows = db.prepare(`SELECT localdate(o.delivered_at) d, o.driver_id uid, u.name FROM orders o JOIN users u ON u.id = o.driver_id
      WHERE o.fulfillment = 'delivery' AND o.payment_method = 'cash' AND o.status <> 'void' AND o.delivered_at >= ? AND o.delivered_at < ?
      GROUP BY localdate(o.delivered_at), o.driver_id, u.name ORDER BY localdate(o.delivered_at), u.name, o.driver_id`).all(start, end);
    for (const r of rows) if (!settled.has(`${r.d}:${r.uid}`)) add('cash-out', `driver-${r.uid}-${r.d}`, `${r.name}'s driver cash for ${depShortDay(r.d)} is not checked out`, '/driver-cash', true);
  }
  if (db.prepare('SELECT 1 FROM server_settles WHERE day <= ? LIMIT 1').get(to)) {
    const settled = new Set(db.prepare('SELECT day, user_id FROM server_settles WHERE day >= ? AND day <= ?').all(from, to).map((x) => `${x.day}:${x.user_id}`));
    const rows = db.prepare(`SELECT localdate(o.paid_at) d, o.created_by uid, u.name FROM orders o JOIN users u ON u.id = o.created_by
      WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND o.driver_id IS NULL
      GROUP BY localdate(o.paid_at), o.created_by, u.name ORDER BY localdate(o.paid_at), u.name, o.created_by`).all(start, end);
    for (const r of rows) if (!settled.has(`${r.d}:${r.uid}`)) add('cash-out', `server-${r.uid}-${r.d}`, `${r.name}'s cash-out for ${depShortDay(r.d)} is not done`, '/server-cashout', true);
  }
  for (const b of db.prepare(`SELECT b.id, b.number, b.bill_date, b.amount_cents - COALESCE((SELECT SUM(p.amount_cents) FROM bill_payments p WHERE p.bill_id = b.id), 0) owed, s.name supplier
      FROM supplier_bills b LEFT JOIN suppliers s ON s.id = b.supplier_id WHERE b.status = 'open' AND b.bill_date >= ? AND b.bill_date <= ? ORDER BY b.bill_date, b.id`).all(from, to)) {
    add('supplier-bill', b.id, `${b.supplier || 'Supplier'} bill${b.number ? ` ${b.number}` : ''} from ${depShortDay(b.bill_date)} is not paid (${fmt(Math.max(0, b.owed))} owed)`, '/supplier-bills', false);
  }
  for (const b of db.prepare('SELECT id, name, amount_cents, next_due FROM recurring_bills WHERE active = 1 AND autopay = 0 AND next_due <= ? ORDER BY next_due, name, id').all(to)) {
    add('recurring-bill', b.id, `${b.name} (${fmt(b.amount_cents)}) due ${depShortDay(b.next_due)} is not marked paid`, '/recurring-bills', false);
  }
  const inUse = depositsInUse();
  if (inUse) {
    const today = localToday(); const last = to < today ? to : addDays(today, -1);
    const unc = depUncovered(from, last);
    for (const s of ['cash', 'card', 'app']) {
      const l = unc.filter((u) => u.source === s); if (!l.length) continue;
      add('no-deposit', s, `${SRC_LABEL[s]} sales on ${plural(l.length, 'day', 'days')} have no bank deposit (${fmt(l.reduce((a, u) => a + u.cents, 0))})`, `/deposits?month=${month}`, false);
    }
  }
  for (const i of db.prepare("SELECT id, title, customer_name FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND sent_at >= ? AND sent_at < ? ORDER BY sent_at, id").all(start, end)) {
    add('invoice', i.id, `Invoice "${i.title}" for ${i.customer_name} is not paid in full`, '/catering', false);
  }
  if (inUse && !db.prepare('SELECT 1 FROM deposit_reconciles WHERE month = ?').get(month)) {
    add('not-reconciled', month, `Bank deposits for ${monthLabel(month)} are not reconciled`, `/deposits?month=${month}`, false);
  }
  return items;
}

/** How many blocking items the month has (POST /books/close). */
export const closeCheckBlocking = (month) => closeCheckItems(month).filter((x) => x.blocking).length;

export function closeCheckView(month) {
  const items = closeCheckItems(month);
  const blocking = items.filter((x) => x.blocking).length;
  const label = monthLabel(month);
  const text = !items.length ? `Nothing is still open in ${label}.`
    : blocking ? `${label} has ${plural(blocking, 'thing', 'things')} still open to finish before you close it.`
      : `Nothing stops you closing ${label}. ${plural(items.length, 'thing', 'things')} to look at.`;
  const closed = Boolean(db.prepare('SELECT 1 FROM month_closes WHERE month = ? AND reopened_at IS NULL').get(month));
  return { month, label, over: month < localToday().slice(0, 7), closed, items, blocking, count: items.length, text };
}

export function registerCloseCheck({ staff, h }) {
  const { requireAuth } = h;
  h.closeCheckBlocking = closeCheckBlocking;
  staff.get('/books/close-check', requireAuth('manager'), (req, res) => {
    let m = req.query.month;
    if (m === undefined || m === '') m = lastMonth();
    else if (typeof m !== 'string' || !MONTH.test(m)) throw err('Pick a month');
    else if (m > localToday().slice(0, 7)) throw err('That month has not started yet.');
    res.json(closeCheckView(m));
  });
}
