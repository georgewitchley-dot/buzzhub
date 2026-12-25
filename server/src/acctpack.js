// Monthly accountant pack (round 59). Settings: accountant_email (default '', owners change it) and accountant_pack
// ('0' default / '1'). On the 1st of each month (job "accountant pack", hourly from 7:00 business time; up to the 7th when
// the server was off; both autopilot job lists) the accountant gets ONE email with the month that ended, once per month
// (accountant_packs; a failed send is tried again the next hour, at most 3 times):
// - sales: paid orders in the month (local day), voids left out: before and after discounts, and tips on orders;
// - sales tax: the monthly sales tax report (salestax.js salesTaxReport) for that month: taxable sales, tax on orders and
//   on catering, the rate(s);
// - refunds given that month (listed apart; sales and tax are not reduced by them, like the report);
// - payroll: the payroll report (back.js payroll(), the same as the payroll export) for the month: people, hours,
//   overtime, wages (regular, overtime and holiday pay) and tips paid out;
// - catering: events held that month, payments received and refunded that month (catering_hold_payments.paid_on,
//   catering_hold_refunds.refunded_on);
// - invoice payments received that month (invoice_payments.at) and, round 61, credit notes issued (invoice_credits.at).
// The numbers go in the email body as plain tables (kept lined up). Round 60: the email also carries three CSV
// attachments (notify.js attachments): the summary (packCsv), sales tax for the month (salestax.js salesTaxCsv) and
// payroll by person (back.js payrollCsv); the links to the same CSV downloads (sign-in needed) stay in the body.
// The preview lists them (attachments: filename, contentType, size).
// - GET /accountant-pack?month=YYYY-MM (owners; default the month that ended; &format=csv for the summary as a
//   spreadsheet): the pack and the email as it would go out, and whether it was sent.
// - POST /accountant-pack {month?} (owners): send it now (audited accountant.pack_send).
// - POST /accountant-pack/check {asOf?} (owners): runs the monthly job now (as on day asOf), answers what was sent.
import { z } from 'zod';
import { db, getSettings, audit, localToday, currentTz, registerSchema, forEachLocation } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { salesTaxReport, salesTaxCsv } from './salestax.js';
import { payroll, payrollCsv } from './back.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS accountant_packs (month TEXT PRIMARY KEY, status TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), to_addr TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0, auto INTEGER NOT NULL DEFAULT 0, by_id INTEGER, error TEXT)`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const addMonths = (m, n) => { const k = Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1 + n; return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`; };
const lastDay = (m) => addDays(`${addMonths(m, 1)}-01`, -1);
const label = (m) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
/** $1,234.56 */
const usdc = (c) => { const [i, d] = (Math.abs(c) / 100).toFixed(2).split('.'); return `${c < 0 ? '-' : ''}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${d}`; };
const csvMoney = (c) => (c / 100).toFixed(2);
/** Days of the month the pack can still go out when the server was off on the 1st. */
const LATE_DAYS = 7;
/** Tries per month before the job gives up (Sent emails shows why). */
const MAX_TRIES = 3;
const PUBLIC = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');

export const packOn = () => getSettings().accountant_pack === '1';
export const accountantEmail = () => String(getSettings().accountant_email || '').trim();

const one = (sql, ...a) => db.prepare(sql).get(...a);
/** The pack for month YYYY-MM. */
export function accountantPack(month, today = localToday()) {
  const s = getSettings();
  const a = `${month}-01`; const z2 = lastDay(month);
  const o = one(`SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents),0) gross, COALESCE(SUM(discount_cents),0) disc, COALESCE(SUM(tip_cents),0) tips FROM orders
    WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? AND localdate(paid_at) BETWEEN ? AND ?`, addDays(a, -1), addDays(z2, 2), a, z2);
  const st = salesTaxReport(month, month, today).totals;
  const p = payroll(a, z2);
  const wages = p.people.reduce((n, x) => n + x.regularPayCents + x.overtimePayCents + (x.premiumPayCents || 0), 0);
  const ev = one(`SELECT COUNT(*) n, COALESCE(SUM(price_cents),0) c FROM catering_holds WHERE status IN ('held','used','expired') AND price_cents IS NOT NULL AND event_date >= ? AND event_date <= ?`, a, z2);
  const cp = one('SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM catering_hold_payments WHERE paid_on >= ? AND paid_on <= ?', a, z2);
  const cr = one('SELECT COALESCE(SUM(amount_cents),0) c FROM catering_hold_refunds WHERE refunded_on >= ? AND refunded_on <= ?', a, z2);
  const ip = one(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM invoice_payments WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ?`, addDays(a, -1), addDays(z2, 2), a, z2);
  const ic = one(`SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) c FROM invoice_credits WHERE at >= ? AND at < ? AND localdate(at) BETWEEN ? AND ?`, addDays(a, -1), addDays(z2, 2), a, z2);
  const pack = {
    month, label: label(month), from: a, to: z2, ended: z2 < today, business: s.business_name,
    sales: { orders: Number(o.n), grossCents: Number(o.gross), discountCents: Number(o.disc), netCents: Number(o.gross) - Number(o.disc), tipsCents: Number(o.tips) },
    tax: { taxableCents: st.totalTaxableCents, orderTaxCents: st.orderTaxCents, cateringTaxCents: st.cateringTaxCents, taxCents: st.taxCents, rates: st.rates },
    refunds: { count: st.refunds, cents: st.refundsCents },
    payroll: { people: p.people.length, hours: p.totals.hours, overtimeHours: p.totals.overtime, wagesCents: wages, tipsPaidCents: p.totals.tipsCents, totalCents: p.totals.grossCents },
    catering: { events: Number(ev.n), eventsCents: Number(ev.c), payments: Number(cp.n), paymentsCents: Number(cp.c), refundsCents: Number(cr.c), incomeCents: Number(cp.c) - Number(cr.c) },
    invoices: { payments: Number(ip.n), cents: Number(ip.c), credits: Number(ic.n), creditsCents: Number(ic.c) },
  };
  pack.downloads = [
    { label: 'This summary', path: `/api/staff/accountant-pack?month=${month}&format=csv` },
    { label: 'Sales tax by month', path: `/api/staff/reports/sales-tax?from=${month}&to=${month}&format=csv` },
    { label: 'Payroll by person', path: `/api/staff/payroll?from=${a}&to=${z2}&format=csv` },
  ];
  pack.subject = `Monthly summary for ${pack.label}`;
  pack.attachments = packFiles(pack, salesTaxCsv(salesTaxReport(month, month, today)), payrollCsv(p))
    .map((f) => ({ filename: f.filename, contentType: f.contentType, size: Buffer.byteLength(f.content, 'utf8') }));
  pack.text = packText(pack, PUBLIC());
  pack.note = 'The numbers are in the email as plain tables, and attached as three spreadsheets (CSV): this summary, sales tax for the month and payroll by person. The download links in the email need a sign-in to BuzzHub.';
  return pack;
}

/** The three CSV files attached to the email. */
function packFiles(p, taxCsv, payCsv) {
  return [
    { filename: `accountant-summary-${p.month}.csv`, contentType: 'text/csv', content: packCsv(p) },
    { filename: `sales-tax-${p.month}.csv`, contentType: 'text/csv', content: taxCsv },
    { filename: `payroll-${p.from}-to-${p.to}.csv`, contentType: 'text/csv', content: payCsv },
  ];
}


const line = (name, value) => `  ${name.padEnd(36)}${String(value).padStart(14)}`;
/** The email body: plain tables that line up. */
function packText(p, base) {
  const x = [];
  x.push('Hello,', '', `Here is the monthly summary for ${p.label} from ${p.business}.`, '');
  x.push('SALES (paid orders, voids left out)', line('Orders', p.sales.orders), line('Sales before discounts', usdc(p.sales.grossCents)), line('Discounts', usdc(p.sales.discountCents)),
    line('Sales after discounts', usdc(p.sales.netCents)), line('Tips on orders', usdc(p.sales.tipsCents)), '');
  x.push('SALES TAX', line('Taxable sales', usdc(p.tax.taxableCents)), line('Tax on orders', usdc(p.tax.orderTaxCents)), line('Tax on catering', usdc(p.tax.cateringTaxCents)),
    line('Total tax collected', usdc(p.tax.taxCents)), line(p.tax.rates.length === 1 ? 'Tax rate' : 'Tax rates', p.tax.rates.map((r) => `${r}%`).join(', ')), '');
  x.push('REFUNDS (not taken off sales or tax)', line('Refunds given', p.refunds.count), line('Amount refunded', usdc(p.refunds.cents)), '');
  x.push('PAYROLL (from the time clock)', line('People paid', p.payroll.people), line('Hours worked', p.payroll.hours), line('Overtime hours', p.payroll.overtimeHours),
    line('Wages (regular, overtime, holiday)', usdc(p.payroll.wagesCents)), line('Tips paid out', usdc(p.payroll.tipsPaidCents)), line('Total', usdc(p.payroll.totalCents)), '');
  x.push('CATERING', line('Events held', p.catering.events), line('Value of events held', usdc(p.catering.eventsCents)), line('Payments received', usdc(p.catering.paymentsCents)),
    line('Refunded', usdc(p.catering.refundsCents)), line('Catering income', usdc(p.catering.incomeCents)), '');
  x.push('INVOICES', line('Payments received', p.invoices.payments), line('Amount received', usdc(p.invoices.cents)), line('Credit notes issued', p.invoices.credits), line('Amount credited', usdc(p.invoices.creditsCents)), '');
  x.push(`Attached as spreadsheets (CSV): ${p.attachments.map((a) => a.filename).join(', ')}.`, '');
  x.push('The same spreadsheets to download from BuzzHub. Sign in to BuzzHub first:');
  for (const d of p.downloads) x.push(`  ${d.label}: ${base}${d.path}`);
  return x.join('\n');
}

/** The pack as a spreadsheet: Section, Item, Value. */
export function packCsv(p) {
  const rows = [['Section', 'Item', 'Value'],
    ['Sales', 'Orders', p.sales.orders], ['Sales', 'Sales before discounts', csvMoney(p.sales.grossCents)], ['Sales', 'Discounts', csvMoney(p.sales.discountCents)],
    ['Sales', 'Sales after discounts', csvMoney(p.sales.netCents)], ['Sales', 'Tips on orders', csvMoney(p.sales.tipsCents)],
    ['Sales tax', 'Taxable sales', csvMoney(p.tax.taxableCents)], ['Sales tax', 'Tax on orders', csvMoney(p.tax.orderTaxCents)], ['Sales tax', 'Tax on catering', csvMoney(p.tax.cateringTaxCents)],
    ['Sales tax', 'Total tax collected', csvMoney(p.tax.taxCents)], ['Sales tax', 'Tax rate', p.tax.rates.map((r) => `${r}%`).join(' / ')],
    ['Refunds', 'Refunds given', p.refunds.count], ['Refunds', 'Amount refunded', csvMoney(p.refunds.cents)],
    ['Payroll', 'People paid', p.payroll.people], ['Payroll', 'Hours worked', p.payroll.hours], ['Payroll', 'Overtime hours', p.payroll.overtimeHours],
    ['Payroll', 'Wages', csvMoney(p.payroll.wagesCents)], ['Payroll', 'Tips paid out', csvMoney(p.payroll.tipsPaidCents)], ['Payroll', 'Total', csvMoney(p.payroll.totalCents)],
    ['Catering', 'Events held', p.catering.events], ['Catering', 'Value of events held', csvMoney(p.catering.eventsCents)], ['Catering', 'Payments received', csvMoney(p.catering.paymentsCents)],
    ['Catering', 'Refunded', csvMoney(p.catering.refundsCents)], ['Catering', 'Catering income', csvMoney(p.catering.incomeCents)],
    ['Invoices', 'Payments received', p.invoices.payments], ['Invoices', 'Amount received', csvMoney(p.invoices.cents)],
    ['Invoices', 'Credit notes issued', p.invoices.credits], ['Invoices', 'Amount credited', csvMoney(p.invoices.creditsCents)]];
  return rows.map((r) => r.join(',')).join('\n');
}

const rowOf = (month) => db.prepare('SELECT a.*, u.name by_name FROM accountant_packs a LEFT JOIN users u ON u.id = a.by_id WHERE a.month = ?').get(month);
const sentView = (r) => (r ? { status: r.status, at: r.at, to: r.to_addr, attempts: Number(r.attempts), auto: r.auto === 1, by: r.by_name ?? null, error: r.error ?? null } : null);

/** Emails the pack for month to the accountant and records it. Answers {ok, error, to}. */
async function sendPack(month, user, today) {
  const s = getSettings(); const to = accountantEmail();
  const p = accountantPack(month, today);
  let error = null;
  try {
    const r = await emailGuest(to, { kind: 'accountant-pack', businessName: s.business_name, subject: p.subject, message: p.text, link: PUBLIC(), accent: s.accent, button: 'Open BuzzHub', mono: true,
      attachments: packFiles(p, salesTaxCsv(salesTaxReport(month, month, today)), payrollCsv(payroll(p.from, p.to))) });
    if (!r?.ok) error = 'Email is not set up.';
  } catch (e) { error = String(e?.message || e); }
  db.prepare(`INSERT INTO accountant_packs (month, status, at, to_addr, attempts, auto, by_id, error) VALUES (?, ?, datetime('now'), ?, 1, ?, ?, ?)
    ON CONFLICT (month) DO UPDATE SET status = excluded.status, at = excluded.at, to_addr = excluded.to_addr, attempts = accountant_packs.attempts + 1, auto = excluded.auto,
    by_id = excluded.by_id, error = excluded.error`).run(month, error ? 'failed' : 'sent', to, user ? 0 : 1, user?.id ?? null, error);
  return { ok: !error, error, to, label: p.label };
}

/** The monthly job: on the 1st (up to the 7th), the month that ended, once. Answers what was sent. */
export async function accountantSweep(today = localToday()) {
  if (!packOn() || !accountantEmail() || !emailEnabled()) return [];
  if (Number(today.slice(8, 10)) > LATE_DAYS) return [];
  const month = addMonths(today.slice(0, 7), -1);
  const r = rowOf(month);
  if (r && (r.status === 'sent' || Number(r.attempts) >= MAX_TRIES)) return [];
  const x = await sendPack(month, null, today);
  audit(null, 'accountant.pack', x.ok ? `${x.label} summary emailed to ${x.to}` : `${x.label} summary to ${x.to} could not be sent (${x.error})`, null);
  return [{ month, label: x.label, to: x.to, status: x.ok ? 'sent' : 'failed', error: x.error }];
}

const HOUR = new Map();
const localHour = () => { const tz = currentTz(); if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' })); return Number(HOUR.get(tz).format(new Date())); };

const monthArg = (v, today) => {
  if (v === undefined || v === null || v === '') return addMonths(today.slice(0, 7), -1);
  const m = String(v);
  if (!MONTH_RE.test(m)) throw err('Pick the month as YYYY-MM');
  if (m > today.slice(0, 7)) throw err("That month hasn't started yet.");
  return m;
};

export function registerAcctPack({ staff, h }) {
  const { requireAuth, parse, wrap, clientIp } = h;
  const owner = requireAuth('owner');
  staff.get('/accountant-pack', owner, (req, res) => {
    const today = localToday();
    const month = monthArg(req.query.month, today);
    const p = accountantPack(month, today);
    if (req.query.format === 'csv') {
      res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="accountant-summary-${month}.csv"`);
      return res.send(packCsv(p));
    }
    res.json({ ...p, on: packOn(), accountantEmail: accountantEmail(), emailEnabled: emailEnabled(), sent: sentView(rowOf(month)) });
  });
  staff.post('/accountant-pack', owner, wrap(async (req, res) => {
    const b = parse(z.object({ month: z.string().max(7).optional() }), req.body || {});
    const today = localToday();
    const month = monthArg(b.month, today);
    const to = accountantEmail();
    if (!to) throw err("Add your accountant's email address first.", 409);
    if (!emailEnabled()) throw err('Email is not set up. Add SMTP settings in Railway.', 503);
    const x = await sendPack(month, req.user, today);
    audit(req.user, 'accountant.pack_send', x.ok ? `${x.label} summary emailed to ${to}` : `${x.label} summary to ${to} could not be sent (${x.error})`, clientIp(req));
    if (!x.ok) throw err(`The email could not be sent (${x.error}). It is listed in Sent emails, where you can try again.`, 502);
    res.json({ ok: true, month, to, sent: sentView(rowOf(month)) });
  }));
  staff.post('/accountant-pack/check', owner, wrap(async (req, res) => {
    const b = parse(z.object({ asOf: z.string().regex(DATE_RE, 'Pick a day as YYYY-MM-DD').optional() }), req.body || {});
    const today = localToday();
    if (b.asOf && b.asOf > today) throw err('Pick today or a day before it');
    res.json({ on: packOn(), to: accountantEmail(), emailEnabled: emailEnabled(), sent: await accountantSweep(b.asOf || today) });
  }));
  every('accountant pack', 60 * 60_000, () => forEachLocation(async () => { if (localHour() >= 7) await accountantSweep(); }).catch(() => {}));
}
