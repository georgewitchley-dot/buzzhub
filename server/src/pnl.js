// Round 64 (lane B): profit and loss by month. Ported to Go in backend/internal/server/pnl.go.
// GET /books/pnl?month=YYYY-MM (managers and owners; accountants read it: both allowlist files; default this month;
// 400 "Pick a month like 2026-01" / "That month has not started yet.") and GET /books/pnl.csv (the same as a
// spreadsheet). The month beside the month before it, CASH BASIS: money counts in the month it came in or went out.
// Sales (business days in the location's time zone, like the accountant pack):
//   orders       paid orders in the month, voids left out: sales after discounts, without tax, tips or fees
//   refunds      refunds given in the month, the sales part only: refund x order sales after discounts / order total
//                (rounded to the cent, like the sales tax report), as a minus
//   invoices     invoice payments received in the month, without their tax: payment x (invoice total - tax) / total
//   catering     catering hold payments received in the month less catering refunds given (as paid; holds carry no
//                separate tax on a payment)
//   sales        net sales = the four above
// Cost of goods: the round 63 spending types food, drinks and supplies (monthbudget.js spendIn: supplier bills that
//   are not void by bill date + paid-outs by the day taken + recurring bill payments by the day paid).
// Labor: wages for the month's hours, priced like payroll (back.js payroll(): overtime at time and a half past the
//   weekly line, holiday pay), without tips (the payroll report's regular + overtime + holiday pay).
// Other expenses: every other spending type with money in either month (BUDGET_CATS order), except "tips": cash tips
//   paid out are not an expense here, as tips are not in sales.
// Lines: gross profit (sales - cost of goods), prime cost (cost of goods + labor), other expenses, net profit
// (gross profit - labor - other). Each line: cents (this month), prevCents, changeCents, changePct (vs last month,
// null when last month is 0), pctOfSales / prevPctOfSales (null without sales). Costs are positive amounts.
// partial: true for the current month (it counts up to today).
import { db, getSettings, localToday } from './db.js';
import { payroll } from './back.js';
import { invoiceTotals } from './club.js';
import { spendIn, BUDGET_CATS } from './monthbudget.js';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const COGS = ['food', 'drinks', 'supplies'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const addMonths = (m, n) => { const k = Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1 + n; return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`; };
const lastDay = (m) => addDays(`${addMonths(m, 1)}-01`, -1);
const monthName = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const labelOf = (k) => k[0].toUpperCase() + k.slice(1);
const r1 = (x) => Math.round(x * 10) / 10;
const pct = (c, s) => (s > 0 ? r1((c / s) * 100) : null);
const one = (sql, ...a) => db.prepare(sql).get(...a);

/** The numbers of one month. */
function monthNumbers(m) {
  const a = `${m}-01`; const z = lastDay(m);
  const lo = addDays(a, -1); const hi = addDays(z, 2);
  const orders = Number(one(`SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders
    WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? AND localdate(paid_at) BETWEEN ? AND ?`, lo, hi, a, z).c);
  let refunds = 0;
  for (const r of db.prepare(`SELECT r.amount_cents amt, o.subtotal_cents sub, o.discount_cents disc, o.total_cents total FROM refunds r LEFT JOIN orders o ON o.id = r.order_id
    WHERE r.at >= ? AND r.at < ? AND localdate(r.at) BETWEEN ? AND ? ORDER BY r.id`).all(lo, hi, a, z)) {
    const total = Number(r.total) || 0;
    if (total > 0) refunds += Math.round((Number(r.amt) * ((Number(r.sub) || 0) - (Number(r.disc) || 0))) / total);
  }
  let invoices = 0; const tot = new Map();
  for (const p of db.prepare('SELECT invoice_id, amount_cents FROM invoice_payments WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ? ORDER BY id').all(lo, hi, a, z)) {
    if (!tot.has(p.invoice_id)) { const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(p.invoice_id); tot.set(p.invoice_id, inv ? invoiceTotals(inv) : null); }
    const t = tot.get(p.invoice_id);
    invoices += t && t.totalCents > 0 ? Math.round((Number(p.amount_cents) * (t.totalCents - t.taxCents)) / t.totalCents) : Number(p.amount_cents);
  }
  const catering = Number(one('SELECT COALESCE(SUM(amount_cents),0) c FROM catering_hold_payments WHERE paid_on >= ? AND paid_on <= ?', a, z).c)
    - Number(one('SELECT COALESCE(SUM(amount_cents),0) c FROM catering_hold_refunds WHERE refunded_on >= ? AND refunded_on <= ?', a, z).c);
  const sp = spendIn(m); const spent = (k) => (sp[k] ? sp[k].bills + sp[k].paidOuts + sp[k].recurring + (sp[k].petty || 0) : 0);
  const p = payroll(a, z);
  const labor = p.people.reduce((n, x) => n + x.regularPayCents + x.overtimePayCents + (x.premiumPayCents || 0), 0);
  const noRate = p.people.filter((x) => !(x.rateCents > 0) && x.regular + x.overtime > 0).map((x) => x.name);
  return { orders, refunds, invoices, catering, spent, labor, hours: p.totals.hours, overtimeHours: p.totals.overtime, noRate };
}

/** The profit and loss view of month m (YYYY-MM) beside the month before. */
export function pnlView(m, today = localToday()) {
  const pm = addMonths(m, -1);
  const cur = monthNumbers(m); const prev = monthNumbers(pm);
  const lines = [];
  const add = (key, label, group, kind, c, p) => lines.push({ key, label, group, kind, cents: c, prevCents: p });
  const both = (f) => [f(cur), f(prev)];
  const sales = both((x) => x.orders - x.refunds + x.invoices + x.catering);
  add('orders', 'Sales (orders after discounts)', 'sales', 'income', cur.orders, prev.orders);
  add('refunds', 'Refunds', 'sales', 'income', -cur.refunds, -prev.refunds);
  add('invoices', 'Invoice payments (before tax)', 'sales', 'income', cur.invoices, prev.invoices);
  add('catering', 'Catering payments (less refunds)', 'sales', 'income', cur.catering, prev.catering);
  add('sales', 'Net sales', 'sales', 'total', ...sales);
  for (const k of COGS) add(`cogs-${k}`, labelOf(k), 'cogs', 'cost', cur.spent(k), prev.spent(k));
  const cogs = both((x) => COGS.reduce((n, k) => n + x.spent(k), 0));
  add('cogs', 'Cost of goods', 'cogs', 'total', ...cogs);
  add('grossProfit', 'Gross profit', 'result', 'total', sales[0] - cogs[0], sales[1] - cogs[1]);
  add('labor', 'Labor (wages with overtime)', 'labor', 'cost', cur.labor, prev.labor);
  add('primeCost', 'Prime cost (cost of goods + labor)', 'result', 'total', cogs[0] + cur.labor, cogs[1] + prev.labor);
  const others = BUDGET_CATS.filter((k) => !COGS.includes(k) && k !== 'tips' && (cur.spent(k) || prev.spent(k)));
  for (const k of others) add(`other-${k}`, labelOf(k), 'other', 'cost', cur.spent(k), prev.spent(k));
  const other = both((x) => others.reduce((n, k) => n + x.spent(k), 0));
  add('otherTotal', 'Other expenses', 'other', 'total', ...other);
  add('net', 'Net profit', 'result', 'total', sales[0] - cogs[0] - cur.labor - other[0], sales[1] - cogs[1] - prev.labor - other[1]);
  for (const l of lines) {
    l.changeCents = l.cents - l.prevCents;
    l.changePct = l.prevCents !== 0 ? r1(((l.cents - l.prevCents) / Math.abs(l.prevCents)) * 100) : null;
    l.pctOfSales = pct(l.cents, sales[0]); l.prevPctOfSales = pct(l.prevCents, sales[1]);
  }
  const partial = m === today.slice(0, 7);
  const net = lines[lines.length - 1];
  return { month: m, label: monthName(m), prevMonth: pm, prevLabel: monthName(pm), from: `${m}-01`, to: lastDay(m), today, partial, basis: 'cash',
    business: getSettings().business_name, lines, salesCents: sales[0], netCents: net.cents, primeCostPct: pct(cogs[0] + cur.labor, sales[0]),
    hours: cur.hours, overtimeHours: cur.overtimeHours, noRate: cur.noRate,
    note: `Cash basis: sales are the money that came in during the month (paid orders after discounts, invoice and catering payments) less refunds, without tax and tips. Costs are supplier bills by bill date, paid-outs by the day taken, recurring bill payments by the day paid and petty cash spends by the day spent; labor is wages for the hours worked, overtime and holiday pay included, without tips.${partial ? ` ${monthName(m)} is not over yet, so it counts up to today.` : ''}` };
}

const cell = (v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? `'${s}` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const money = (c) => (c / 100).toFixed(2);
const pctCell = (x) => (x === null ? '' : String(x));
export function pnlCsv(v) {
  const rows = [['Line', v.label, v.prevLabel, 'Change', 'Change %', '% of sales'].map(cell).join(',')];
  for (const l of v.lines) rows.push([cell(l.label), money(l.cents), money(l.prevCents), money(l.changeCents), pctCell(l.changePct), pctCell(l.pctOfSales)].join(','));
  return rows.join('\n');
}

function monthArg(q, today) {
  if (q === undefined || q === '') return today.slice(0, 7);
  if (typeof q !== 'string' || !MONTH.test(q) || q < '2000-01') throw err('Pick a month like 2026-01');
  if (q > today.slice(0, 7)) throw err('That month has not started yet.');
  return q;
}

export function registerPnl({ staff, h }) {
  const mgr = h.requireAuth('manager');
  staff.get('/books/pnl', mgr, (req, res) => { const today = localToday(); res.json(pnlView(monthArg(req.query.month, today), today)); });
  staff.get('/books/pnl.csv', mgr, (req, res) => {
    const today = localToday(); const m = monthArg(req.query.month, today);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="profit-and-loss-${m}.csv"` });
    res.send(pnlCsv(pnlView(m, today)));
  });
}
