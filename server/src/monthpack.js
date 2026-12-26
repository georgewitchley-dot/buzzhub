// Round 64 (lane D): the accountant month pack. Ported to Go in backend/internal/server/monthpack.go.
// One click emails the accountant(s) a CLOSED month's reports as six CSV attachments (kind 'accountant-month-pack',
// the one kind allowed 6 files instead of 3: notify.js ATTACH_MAX_FILES_BY_KIND; the 2 MB cap stays):
//   sales-tax-YYYY-MM.csv         the monthly sales tax report (salestax.js salesTaxCsv, as the download)
//   supplier-bills-YYYY-MM.csv    supplier bills dated in the month (the columns of /supplier-bills.csv), with a total
//   bank-deposits-YYYY-MM.csv     deposits by month (depmonth.js depMonthView): per source, status, the deposits counted
//   close-checklist-YYYY-MM.csv   the close checklist (closecheck.js closeCheckView) as it stands when the pack goes out
//   invoice-payments-YYYY-MM.csv  invoice payments received in the month (business day of invoice_payments.at)
//   paid-outs-YYYY-MM.csv         cash paid out of the drawer in the month (business day of cash_moves.at)
// Separate files (not one CSV with sections) so each opens as its own spreadsheet.
// - GET /books/month-pack?month=YYYY-MM (owner; accountants read it, both allowlist files; no month = last month):
//   {month, label, closed, files: [{key, label, filename, rows, sizeBytes}], totals, recipients: [{name, email, from}],
//    emailEnabled, auto, sent: null | {at, to: [..], by, auto, times}, lastError, canSend, text}.
// - POST /books/month-pack/send {month, to?} (owner): 400 "Pick a month", "Enter one email address"; 409 "Close <Month>
//   first." while the month is open, "Add an email address for your accountant first." with nobody to send to; 503 without
//   email; 502 when no email went out. Sends to every active accountant user with a sign-in email (users.login_email), else
//   the monthly summary's accountant_email setting, or only to `to`. Audited books.month_pack; month_packs keeps sent_at.
// - Setting month_pack_auto ('0' default / '1'): POST /books/close (monthclose.js) sends the pack after a successful close
//   and answers pack: {sent, text}; a failure never fails the close ("Pack not sent: ...").
import { db, getSettings, audit, localToday, registerSchema } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { salesTaxReport, salesTaxCsv } from './salestax.js';
import { depMonthView } from './depmonth.js';
import { closeCheckView } from './closecheck.js';
import { monthLabel } from './monthclose.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS month_packs (month TEXT PRIMARY KEY, sent_at TEXT, sent_to TEXT NOT NULL DEFAULT '', by_id INTEGER, by_name TEXT,
    auto INTEGER NOT NULL DEFAULT 0, times INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
});

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const EMAIL = /^\S+@\S+\.\S+$/;
const KIND = 'accountant-month-pack';
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const monthEnd = (m) => { const y = Number(m.slice(0, 4)); const mo = Number(m.slice(5, 7)); return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`; };
const lastMonth = () => { const t = localToday(); const y = Number(t.slice(0, 4)); const mo = Number(t.slice(5, 7)); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`; };
const money = (c) => (c / 100).toFixed(2);
const usd = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const csv = (rows) => rows.map((r) => r.join(',')).join('\n');
const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const PUBLIC = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const isClosed = (m) => Boolean(db.prepare('SELECT 1 FROM month_closes WHERE month = ? AND reopened_at IS NULL').get(m));
export const monthPackAuto = () => getSettings().month_pack_auto === '1';

const CHECK_KIND = { 'open-order': 'Open order', 'clocked-in': 'Still clocked in', 'cash-out': 'Cash not checked out', 'supplier-bill': 'Open supplier bill',
  'recurring-bill': 'Recurring bill not marked paid', 'no-deposit': 'Sales with no bank deposit', invoice: 'Unpaid invoice', 'not-reconciled': 'Deposits not reconciled' };

/** The six files and their totals for month YYYY-MM. */
function packFiles(month) {
  const from = `${month}-01`; const to = monthEnd(month);
  const win = [addDays(from, -1), addDays(to, 2), from, to];

  const tax = salesTaxReport(month, month);
  const bills = db.prepare(`SELECT b.id, s.name supplier, b.number, b.bill_date, b.due_date, b.category, b.amount_cents, b.status,
    (SELECT COALESCE(SUM(p.amount_cents),0) FROM bill_payments p WHERE p.bill_id = b.id) paid
    FROM supplier_bills b LEFT JOIN suppliers s ON s.id = b.supplier_id WHERE b.status <> 'void' AND b.bill_date >= ? AND b.bill_date <= ? ORDER BY b.bill_date, b.id`).all(from, to)
    .map((b) => ({ ...b, paid: Number(b.paid), owed: Math.max(0, b.amount_cents - Number(b.paid)) }));
  const sumOf = (xs, k) => xs.reduce((a, x) => a + x[k], 0);
  const billsCsv = csv([['Supplier', 'Bill number', 'Bill date', 'Due date', 'Category', 'Amount', 'Paid', 'Owed', 'Status'],
    ...bills.map((b) => [q(b.supplier || '?'), q(b.number), b.bill_date, b.due_date, b.category, money(b.amount_cents), money(b.paid), money(b.owed), b.status]),
    ['Total', '', '', '', '', money(sumOf(bills, 'amount_cents')), money(sumOf(bills, 'paid')), money(sumOf(bills, 'owed')), '']]);

  const dep = depMonthView(month);
  const depCsv = csv([['Source', 'Expected', 'Deposited', 'Estimated fees', 'Difference', 'Unexplained', 'Matched', 'Days without a deposit'],
    ...dep.sources.map((s) => [s.label, money(s.expectedCents), money(s.depositedCents), money(s.estFeesCents), money(s.diffCents), money(s.unexplainedCents), s.matched ? 'Yes' : 'No', s.uncoveredDays]),
    ['Total', money(dep.totals.expectedCents), money(dep.totals.depositedCents), money(dep.totals.estFeesCents), money(dep.totals.diffCents), money(dep.totals.unexplainedCents), '', ''],
    [], ['Status', q(dep.statusText)], [],
    ['Deposit date', 'Source', 'Amount', 'Covers from', 'Covers to', 'Counted in this month', 'Reference'],
    ...dep.deposits.map((x) => [x.depositDate, x.source, money(x.amountCents), x.coverFrom, x.coverTo, money(x.monthCents), q(x.reference)])]);

  const chk = closeCheckView(month);
  const chkCsv = csv([['Type', 'What', 'Had to be finished before closing'],
    ...(chk.items.length ? chk.items.map((x) => [q(CHECK_KIND[x.kind] || x.kind), q(x.text), x.blocking ? 'Yes' : 'No']) : [['All clear', q(chk.text), 'No']])]);

  const pays = db.prepare(`SELECT p.id, localdate(p.at) day, p.invoice_id, i.customer_name, i.title, p.method, p.amount_cents, p.note FROM invoice_payments p
    LEFT JOIN invoices i ON i.id = p.invoice_id WHERE p.at >= ? AND p.at < ? AND localdate(p.at) BETWEEN ? AND ? ORDER BY p.at, p.id`).all(...win);
  const paysCsv = csv([['Date', 'Invoice', 'Customer', 'Title', 'Method', 'Amount', 'Note'],
    ...pays.map((p) => [p.day, p.invoice_id, q(p.customer_name), q(p.title), p.method, money(p.amount_cents), q(p.note)]),
    ['Total', '', '', '', '', money(sumOf(pays, 'amount_cents')), '']]);

  const outs = db.prepare(`SELECT m.id, localdate(m.at) day, m.amount_cents, m.reason, u.name by_name, i.category, i.vendor,
    (SELECT 1 FROM assets a WHERE a.key = 'paidout:' || m.id) has_receipt FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN paidout_info i ON i.move_id = m.id
    WHERE m.kind = 'out' AND m.at >= ? AND m.at < ? AND localdate(m.at) BETWEEN ? AND ? ORDER BY m.at, m.id`).all(...win);
  const outsCsv = csv([['Date', 'Amount', 'Category', 'Paid to', 'Reason', 'Taken out by', 'Receipt'],
    ...outs.map((m) => [m.day, money(m.amount_cents), m.category || '', q(m.vendor), q(m.reason), q(m.by_name), m.has_receipt ? 'Yes' : 'No']),
    ['Total', money(sumOf(outs, 'amount_cents')), '', '', '', '', '']]);

  const files = [
    { key: 'sales-tax', label: 'Sales tax', filename: `sales-tax-${month}.csv`, rows: tax.months.length, content: salesTaxCsv(tax) },
    { key: 'supplier-bills', label: 'Supplier bills', filename: `supplier-bills-${month}.csv`, rows: bills.length, content: billsCsv },
    { key: 'bank-deposits', label: 'Bank deposits', filename: `bank-deposits-${month}.csv`, rows: dep.deposits.length, content: depCsv },
    { key: 'close-checklist', label: 'Close checklist', filename: `close-checklist-${month}.csv`, rows: chk.items.length, content: chkCsv },
    { key: 'invoice-payments', label: 'Invoice payments', filename: `invoice-payments-${month}.csv`, rows: pays.length, content: paysCsv },
    { key: 'paid-outs', label: 'Paid-outs', filename: `paid-outs-${month}.csv`, rows: outs.length, content: outsCsv },
  ];
  const totals = { taxCents: tax.totals.taxCents, taxableCents: tax.totals.totalTaxableCents, bills: bills.length, billsCents: sumOf(bills, 'amount_cents'),
    depositedCents: dep.totals.depositedCents, expectedCents: dep.totals.expectedCents, depositStatus: dep.statusText,
    checklistItems: chk.items.length, checklistText: chk.text, invoicePayments: pays.length, invoicePaymentsCents: sumOf(pays, 'amount_cents'),
    paidOuts: outs.length, paidOutsCents: sumOf(outs, 'amount_cents') };
  return { files, totals };
}

/** Who the pack goes to: active accountants with a sign-in email, else the monthly summary's accountant email. */
function recipients() {
  const list = db.prepare("SELECT name, login_email FROM users WHERE role = 'accountant' AND active = 1 AND login_email IS NOT NULL AND login_email <> '' ORDER BY name, id").all()
    .map((u) => ({ name: u.name, email: u.login_email, from: 'accountant' }));
  if (list.length) return list;
  const e = String(getSettings().accountant_email || '').trim();
  return e ? [{ name: 'Your accountant', email: e, from: 'setting' }] : [];
}

const rowOf = (m) => db.prepare('SELECT * FROM month_packs WHERE month = ?').get(m);
const sentView = (r) => (r?.sent_at ? { at: r.sent_at, to: r.sent_to ? r.sent_to.split(',') : [], by: r.by_name || null, auto: r.auto === 1, times: Number(r.times) } : null);

/** The email body. */
function packText(label, business, files, t) {
  return [
    'Hello,', '',
    `Here are the books for ${label} from ${business}. The month is closed in BuzzHub.`, '',
    `Sales tax collected: ${usd(t.taxCents)} on ${usd(t.taxableCents)} of taxable sales`,
    `Supplier bills dated in the month: ${plural(t.bills, 'bill', 'bills')}, ${usd(t.billsCents)}`,
    `Bank deposits counted in the month: ${usd(t.depositedCents)} (sales expected ${usd(t.expectedCents)}). ${t.depositStatus}`,
    `Invoice payments received: ${plural(t.invoicePayments, 'payment', 'payments')}, ${usd(t.invoicePaymentsCents)}`,
    `Paid-outs from the cash drawer: ${plural(t.paidOuts, 'paid-out', 'paid-outs')}, ${usd(t.paidOutsCents)}`,
    `Close checklist: ${t.checklistText}`, '',
    `Attached as ${files.length} spreadsheets (CSV):`, ...files.map((f) => `  ${f.label}: ${f.filename}`),
  ].join('\n');
}

/** The pack view (GET /books/month-pack). */
export function monthPackView(month) {
  const { files, totals } = packFiles(month);
  const closed = isClosed(month); const to = recipients(); const r = rowOf(month); const sent = sentView(r); const label = monthLabel(month);
  const text = !closed ? `Close ${label} first. The pack goes out once the month is closed.`
    : !to.length ? 'Add an email address for your accountant first.'
      : sent ? `Sent to ${sent.to.join(', ')}.` : `Ready to send to ${to.map((x) => x.email).join(', ')}.`;
  return { month, label, closed, files: files.map((f) => ({ key: f.key, label: f.label, filename: f.filename, rows: f.rows, sizeBytes: Buffer.byteLength(f.content, 'utf8') })),
    totals, recipients: to, emailEnabled: emailEnabled(), auto: monthPackAuto(), sent, lastError: r?.last_error || null, canSend: closed && to.length > 0 && emailEnabled(), text };
}

/** Emails the pack for a closed month to `to` (a list of addresses). Answers {sent: [..], failed: [{to, error}]}. */
async function sendPack(month, to, user, auto, ip) {
  const s = getSettings(); const label = monthLabel(month);
  const { files, totals } = packFiles(month);
  const attachments = files.map((f) => ({ filename: f.filename, contentType: 'text/csv', content: f.content }));
  const message = packText(label, s.business_name, files, totals);
  const sent = []; const failed = [];
  for (const addr of to) {
    try {
      const r = await emailGuest(addr, { kind: KIND, businessName: s.business_name, subject: `Books for ${label}`, message, link: PUBLIC(), accent: s.accent, button: 'Open BuzzHub', mono: true, attachments });
      if (r?.ok) sent.push(addr); else failed.push({ to: addr, error: 'Email is not set up.' });
    } catch (e) { failed.push({ to: addr, error: String(e?.message || e) }); }
  }
  const lastError = failed.length ? `${failed[0].to}: ${failed[0].error}` : null;
  if (sent.length) {
    db.prepare(`INSERT INTO month_packs (month, sent_at, sent_to, by_id, by_name, auto, times, last_error) VALUES (?, datetime('now'), ?, ?, ?, ?, 1, ?)
      ON CONFLICT (month) DO UPDATE SET sent_at = excluded.sent_at, sent_to = excluded.sent_to, by_id = excluded.by_id, by_name = excluded.by_name, auto = excluded.auto,
      times = month_packs.times + 1, last_error = excluded.last_error`).run(month, sent.join(','), user?.id ?? null, user?.name ?? null, auto ? 1 : 0, lastError);
  } else {
    db.prepare('INSERT INTO month_packs (month, last_error) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET last_error = excluded.last_error').run(month, lastError);
  }
  const how = auto ? ' (sent when the month was closed)' : '';
  if (sent.length) audit(user, 'books.month_pack', `${label} month pack emailed to ${sent.join(', ')}${how}`, ip);
  for (const f of failed) audit(user, 'books.month_pack', `${label} month pack to ${f.to} could not be sent (${f.error})${how}`, ip);
  return { sent, failed };
}

const sentText = (x, start = 'Sent') => `${start} to ${x.sent.join(', ')}.${x.failed.length ? ` Not sent to ${x.failed.map((f) => `${f.to} (${f.error})`).join(', ')}.` : ''}`;

export function registerMonthPack({ staff, h }) {
  const { requireAuth, wrap, notifyStaff, clientIp } = h;
  const owner = requireAuth('owner');
  // round 64: monthclose.js calls this after a successful close; a failure never fails the close
  h.monthPackOnClose = async (month, user, ip) => {
    if (!monthPackAuto()) return null;
    const to = recipients().map((x) => x.email);
    if (!to.length) return { sent: false, text: 'Pack not sent: Add an email address for your accountant first.' };
    if (!emailEnabled()) return { sent: false, text: 'Pack not sent: Email is not set up.' };
    try {
      const x = await sendPack(month, to, user, true, ip);
      if (!x.sent.length) return { sent: false, text: `Pack not sent: ${x.failed[0].error}` };
      return { sent: true, text: sentText(x, 'Pack sent') };
    } catch (e) { return { sent: false, text: `Pack not sent: ${String(e?.message || e)}` }; }
  };
  staff.get('/books/month-pack', owner, (req, res) => {
    let m = req.query.month;
    if (m === undefined || m === '') m = lastMonth();
    else if (typeof m !== 'string' || !MONTH.test(m)) throw err('Pick a month');
    else if (m > localToday().slice(0, 7)) throw err('That month has not started yet.');
    res.json(monthPackView(m));
  });
  // checked by hand (not zod) so both servers give the same plain messages
  staff.post('/books/month-pack/send', owner, wrap(async (req, res) => {
    const m = req.body?.month;
    if (typeof m !== 'string' || !MONTH.test(m)) throw err('Pick a month');
    let to = null;
    if (req.body?.to !== undefined && req.body?.to !== null && req.body?.to !== '') {
      const t = typeof req.body.to === 'string' ? req.body.to.trim() : '';
      if (!t || t.length > 200 || !EMAIL.test(t) || /[,;]/.test(t)) throw err('Enter one email address');
      to = [t];
    }
    if (!isClosed(m)) throw err(`Close ${monthLabel(m)} first.`, 409);
    if (!to) to = recipients().map((x) => x.email);
    if (!to.length) throw err('Add an email address for your accountant first.', 409);
    if (!emailEnabled()) throw err('Email is not set up. Add SMTP settings in Railway.', 503);
    const x = await sendPack(m, to, req.user, false, clientIp(req));
    notifyStaff('books');
    if (!x.sent.length) throw err(`The email could not be sent (${x.failed[0].error}). It is listed in Sent emails, where you can try again.`, 502);
    res.json({ ...monthPackView(m), ok: true, sentTo: x.sent, failed: x.failed, text: sentText(x) });
  }));
}
