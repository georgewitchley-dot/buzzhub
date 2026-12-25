// Monthly sales tax report (round 57): GET /reports/sales-tax?from=YYYY-MM&to=YYYY-MM (owners and managers; at most 24
// months, default the last 12 up to this month; &format=csv for a spreadsheet). This extends the older owner-only
// /sales-tax report in desk.js (one period: month, quarter or year, orders only) with catering, the rates in effect and a
// plain line per month, and counts each order in its own local month (the old one used one time-zone offset for the
// whole period). Per month:
// - orders: paid orders, voids left out, after discounts, the way desk.js salesTax() counts them: taxable sales are the
//   orders that had tax on them, non-taxable the ones without, and the tax collected on them;
// - refunds: given back that month (count and amount), listed apart the way the daily report (ops.js) and the other
//   sales reports do; sales and tax are not reduced by them;
// - catering: events (catering_holds) that took place that month (held, used or let go, not released; the event day is
//   today or earlier) with sales tax added, counted in the event's month: the amount taxed (the price, plus the service
//   charge when catering_service_taxed is on) and the tax (caterhold.js cateringTaxOf, the same sum as the invoice but at
//   the rate in effect on the event day, from settings_history, so it agrees with the month's rate column; the invoice
//   and hold pages keep showing today's rate);
// - the tax rate(s) in effect: the tax_rate setting at the start of the month (from settings_history) and any rate it
//   was changed to during the month.
import { db, getSettings, localToday } from './db.js';
import { cateringTaxOf } from './caterhold.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const usd = (c) => `$${(c / 100).toFixed(2)}`;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
/** "2026-01" + 1 -> "2026-02" */
const addMonths = (m, n) => { const k = Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1 + n; return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`; };
const monthsBetween = (a, b) => (Number(b.slice(0, 4)) * 12 + Number(b.slice(5, 7))) - (Number(a.slice(0, 4)) * 12 + Number(a.slice(5, 7)));
const lastDay = (m) => addDays(`${addMonths(m, 1)}-01`, -1);
const label = (m) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const rateNum = (v) => { if (v === null || v === undefined || String(v).trim() === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const rateList = (rs) => (rs.length === 1 ? `${rs[0]}%` : `${rs.slice(0, -1).map((r) => `${r}%`).join(', ')} and ${rs[rs.length - 1]}%`);
const KEYS = ['orders', 'taxableCents', 'exemptCents', 'orderTaxCents', 'cateringEvents', 'cateringTaxableCents', 'cateringTaxCents', 'totalTaxableCents', 'taxCents', 'refunds', 'refundsCents'];

/** The from/to months asked for (default the last 12 months up to this one), checked. */
export function taxMonths(q, today = localToday()) {
  const cur = today.slice(0, 7);
  const f = q.from === undefined || q.from === '' ? null : String(q.from);
  const t = q.to === undefined || q.to === '' ? null : String(q.to);
  if ((f !== null && !MONTH_RE.test(f)) || (t !== null && !MONTH_RE.test(t))) throw err('Pick the months as YYYY-MM');
  const to = t ?? cur;
  const from = f ?? addMonths(to, -11);
  if (from > to) throw err('Pick a start month on or before the end month');
  if (monthsBetween(from, to) > 23) throw err('Pick at most 24 months');
  return { from, to };
}

/** The report for the months from..to (YYYY-MM). */
export function salesTaxReport(from, to, today = localToday()) {
  const s = getSettings();
  const a = `${from}-01`; const z = lastDay(to);
  const months = []; const byMonth = {};
  for (let m = from; m <= to; m = addMonths(m, 1)) {
    const x = { month: m, label: label(m) }; for (const k of KEYS) x[k] = 0;
    months.push(x); byMonth[m] = x;
  }
  // paid orders, voids left out (UTC prefilter a day either side, then the local day)
  for (const r of db.prepare(`SELECT localdate(paid_at) d, COUNT(*) n, COALESCE(SUM(CASE WHEN tax_cents > 0 THEN subtotal_cents - discount_cents ELSE 0 END),0) taxable,
    COALESCE(SUM(CASE WHEN tax_cents = 0 THEN subtotal_cents - discount_cents ELSE 0 END),0) exempt, COALESCE(SUM(tax_cents),0) tax FROM orders
    WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? AND localdate(paid_at) BETWEEN ? AND ? GROUP BY localdate(paid_at)`).all(addDays(a, -1), addDays(z, 2), a, z)) {
    const x = byMonth[String(r.d).slice(0, 7)]; if (!x) continue;
    x.orders += Number(r.n); x.taxableCents += Number(r.taxable); x.exemptCents += Number(r.exempt); x.orderTaxCents += Number(r.tax);
  }
  for (const r of db.prepare(`SELECT localdate(at) d, COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM refunds WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ?
    GROUP BY localdate(at)`).all(addDays(a, -1), addDays(z, 2), a, z)) {
    const x = byMonth[String(r.d).slice(0, 7)]; if (!x) continue;
    x.refunds += Number(r.n); x.refundsCents += Number(r.c);
  }
  // the tax rate at the start of each month, and any rate it was changed to during the month
  const changes = db.prepare("SELECT localdate(at) d, old_value, new_value FROM settings_history WHERE key = 'tax_rate' ORDER BY id").all();
  const current = rateNum(s.tax_rate) ?? 0;
  const rateAt = (day) => {
    let r; for (const c of changes) if (c.d < day) r = c.new_value;
    if (r === undefined) r = changes.length ? changes[0].old_value : s.tax_rate;
    return rateNum(r) ?? current;
  };
  for (const h of db.prepare(`SELECT * FROM catering_holds WHERE status IN ('held','used','expired') AND add_tax = 1 AND price_cents IS NOT NULL
    AND event_date >= ? AND event_date <= ? AND event_date <= ? ORDER BY event_date, id`).all(a, z, today)) {
    const x = byMonth[h.event_date.slice(0, 7)]; if (!x) continue;
    const t = cateringTaxOf(h, rateAt(h.event_date)); // the rate in effect on the event day
    if (!t.taxCents) continue;
    x.cateringEvents += 1; x.cateringTaxableCents += t.taxableCents; x.cateringTaxCents += t.taxCents;
  }
  const all = [];
  for (const x of months) {
    const rs = [rateAt(`${x.month}-01`)];
    for (const c of changes) {
      const n = rateNum(c.new_value);
      if (c.d.slice(0, 7) === x.month && n !== null && !rs.includes(n)) rs.push(n);
    }
    x.totalTaxableCents = x.taxableCents + x.cateringTaxableCents;
    x.taxCents = x.orderTaxCents + x.cateringTaxCents;
    x.rates = rs;
    for (const r of rs) if (!all.includes(r)) all.push(r);
    x.text = `${x.label}: taxable sales ${usd(x.totalTaxableCents)}, tax ${usd(x.taxCents)} (orders ${usd(x.orderTaxCents)}, catering ${usd(x.cateringTaxCents)}) at ${rateList(rs)}.`
      + (x.refundsCents ? ` Refunds given: ${usd(x.refundsCents)}.` : '');
  }
  const totals = {}; for (const k of KEYS) totals[k] = months.reduce((n, x) => n + x[k], 0);
  totals.rates = all;
  const span = from === to ? label(from) : `${label(from)} to ${label(to)}`;
  return { from, to, rate: current, serviceTaxed: s.catering_service_taxed === '1', months, totals,
    text: `${span}: taxable sales ${usd(totals.totalTaxableCents)}, tax collected ${usd(totals.taxCents)} (orders ${usd(totals.orderTaxCents)}, catering ${usd(totals.cateringTaxCents)}).`,
    note: 'Paid orders after discounts, voids left out. Refunds are listed apart, as on the daily report; sales and tax are not reduced by them. Catering events count in the month of the event when sales tax is added to them, at the tax rate in effect on the event day.' };
}

/** The report as CSV. */
export function salesTaxCsv(r) {
  const m = (c) => (c / 100).toFixed(2);
  const row = (name, x) => [name, x.orders, m(x.taxableCents), m(x.exemptCents), m(x.orderTaxCents), x.cateringEvents, m(x.cateringTaxableCents), m(x.cateringTaxCents),
    m(x.totalTaxableCents), m(x.taxCents), x.rates.map((v) => `${v}%`).join(' / '), x.refunds, m(x.refundsCents)].join(',');
  return ['Month,Orders,Taxable order sales,Non-taxable order sales,Tax on orders,Catering events,Taxable catering,Tax on catering,Taxable sales,Total tax,Tax rate,Refunds,Refunded',
    ...r.months.map((x) => row(x.month, x)), row('Total', r.totals)].join('\n');
}

export function registerSalesTaxReport({ staff, h }) {
  const mgr = h.requireAuth('manager');
  staff.get('/reports/sales-tax', mgr, (req, res) => {
    const { from, to } = taxMonths(req.query);
    const r = salesTaxReport(from, to);
    if (req.query.format === 'csv') {
      res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="sales-tax-${from}-to-${to}.csv"`);
      return res.send(salesTaxCsv(r));
    }
    res.json(r);
  });
}
