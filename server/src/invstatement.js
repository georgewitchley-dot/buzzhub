// Round 64 (lane A): account statements for invoice clients and unpaid invoice aging (the catering quotes and invoices
// in club.js, with invcredit.js, invplan.js and invlatefee.js). Ported to Go in backend/internal/server/invstatement.go.
// - Who is a client: invoices have no customer id, only customer_name and email, so a client is keyed by the
//   invoice's email (trimmed, lower case) and, for an invoice without an email, by "name:" + the name (trimmed,
//   lower case, spaces squeezed). Email first because one client often types their name differently (or a firm puts
//   a different contact name on each invoice) but uses one address; two different people rarely share an address.
//   The name and email shown are those of the client's newest invoice. Drafts and cancelled invoices are left out.
// - GET /invoices/statement?customer=<key>&month=YYYY-MM (managers; accountants may read; default this month):
//   openingCents (owed before the month), then dated lines in order with a running balance: invoice sent (the
//   invoice's own amount, by the local day it was sent, or made when it never was), late fees (added_on) and fees
//   waived (the local day of waived_at), credit notes, payments (staff, online and plan payments, by local day).
//   Same day: invoice, late fee, waiver, credit, payment, then by invoice and row. closingCents, chargesCents,
//   creditsCents, openInvoices (what is owed now, with the public link), text (plain lines), lastSent.
//   400 "Pick a client." / "Pick a month like 2026-01" / "That month hasn't started yet.", 404 "There are no invoices
//   for this client."
// - GET /invoices/statement.csv: the same rows (start and end balance rows around the lines).
// - POST /invoices/statement/send {customer, month} (managers): emails the client the statement (kind
//   'invoice-statement') with the CSV attached and a link to each open invoice. 400 when the client has no email or
//   email isn't set up, 502 when the email fails. Audited invoice.statement. Kept in invoice_statement_sends.
// - Setting invoice_statements_monthly ('0'/'1', default '0'). Job "invoice statements" (hourly; on the 1st of the
//   month from 9:00 business time) emails last month's statement to every client with an email who had something
//   on their account that month or owes (or is owed) money at its end, once per client per month (auto rows in
//   invoice_statement_sends). POST /invoices/statements-check (managers) runs it now for last month, any day.
// - GET /invoices/aging (managers; accountants may read): what clients owe now (sent, accepted, deposit_paid with
//   money owed), by how late it is: current (not due yet, or no due date), d1_30, d31_60, d61_90, d90 (days past the
//   due date). With a payment plan, each payment's unpaid part goes by that payment's due date (a late fee on a
//   plan payment is part of that payment); anything owed beyond the plan goes by the invoice's due date. Without a
//   plan the whole amount owed, late fees included, goes by the invoice's due date. Per client: owed, per bucket,
//   overdueCents, oldestDueOn, daysLate (the most late), invoices; sorted by most days late, then most owed.
import { db, getSettings, audit, registerSchema, localToday, currentTz, currentSlug, forEachLocation } from './db.js';
import { emailGuest, emailEnabled } from './notify.js';
import { every } from './autopilot.js';
import { invoiceTotals } from './club.js';
import { invoicePlan } from './invplan.js';
import { warrantyDay } from './warranty.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS invoice_statement_sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT, customer_key TEXT NOT NULL, month TEXT NOT NULL, email TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_invoice_statement_sends ON invoice_statement_sends(month, customer_key);`);
});

const OPEN = ['sent', 'accepted', 'deposit_paid'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const METHOD = { cash: 'cash', check: 'check', card: 'card', bank: 'bank transfer', other: 'other' };
const RANK = { invoice: 0, 'late-fee': 1, 'late-fee-waived': 2, credit: 3, payment: 4 };
export const AGING_BUCKETS = [['current', 'Not due yet'], ['d1_30', '1–30 days late'], ['d31_60', '31–60 days late'], ['d61_90', '61–90 days late'], ['d90', 'Over 90 days late']];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const fmt = (c) => `$${(c / 100).toFixed(2)}`;
const bal = (c) => (c < 0 ? `${fmt(-c)} in credit` : fmt(c));
const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const shortDay = (d) => `${MON3[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const goodDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const lastDay = (ym) => `${ym}-${String(new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0')}`;
const prevMonth = (ym) => { const y = Number(ym.slice(0, 4)); const m = Number(ym.slice(5, 7)); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The client key of an invoice: its email, else "name:" + its name. */
export function clientKey(inv) {
  const e = String(inv.email || '').trim().toLowerCase();
  if (e) return e;
  return `name:${String(inv.customer_name || '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ')}`;
}

/** Invoices (not drafts, not cancelled) grouped by client, oldest invoice first; clients in key order. */
function clients() {
  const map = new Map();
  for (const inv of db.prepare("SELECT * FROM invoices WHERE status NOT IN ('draft','cancelled') ORDER BY id").all()) {
    const k = clientKey(inv);
    if (!map.has(k)) map.set(k, { key: k, invoices: [] });
    map.get(k).invoices.push(inv);
  }
  for (const c of map.values()) {
    const last = c.invoices[c.invoices.length - 1];
    c.name = last.customer_name;
    c.email = String(last.email || '').trim() || null;
  }
  return new Map([...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

/** Every dated money line of a client's invoices: [{date, kind, invoiceId, invoice, text, chargeCents, creditCents, seq}]. */
function clientLines(c) {
  const out = [];
  for (const inv of c.invoices) {
    const t = invoiceTotals(inv);
    const sent = db.prepare('SELECT localdate(COALESCE(sent_at, created_at)) d FROM invoices WHERE id = ?').get(inv.id).d;
    const base = { invoiceId: inv.id, invoice: inv.title };
    out.push({ ...base, date: sent, kind: 'invoice', text: `Invoice: ${inv.title}`, chargeCents: t.totalCents - t.lateFeeCents, creditCents: 0, seq: inv.id });
    for (const f of db.prepare('SELECT id, cents, added_on, instalment_n, localdate(waived_at) w FROM invoice_late_fees WHERE invoice_id = ? ORDER BY id').all(inv.id)) {
      const on = f.instalment_n ? ` (payment ${f.instalment_n})` : '';
      out.push({ ...base, date: f.added_on, kind: 'late-fee', text: `Late fee on ${inv.title}${on}`, chargeCents: f.cents, creditCents: 0, seq: f.id });
      if (f.w) out.push({ ...base, date: f.w, kind: 'late-fee-waived', text: `Late fee on ${inv.title}${on} waived`, chargeCents: 0, creditCents: f.cents, seq: f.id });
    }
    for (const x of db.prepare('SELECT id, number, amount_cents, reason, localdate(at) d FROM invoice_credits WHERE invoice_id = ? ORDER BY id').all(inv.id)) {
      out.push({ ...base, date: x.d, kind: 'credit', text: `Credit note ${x.number} on ${inv.title}: ${x.reason}`, chargeCents: 0, creditCents: x.amount_cents, seq: x.id });
    }
    for (const p of db.prepare('SELECT id, amount_cents, method, note, payment_id, localdate(at) d FROM invoice_payments WHERE invoice_id = ? ORDER BY id').all(inv.id)) {
      const text = p.payment_id ? `Online payment on ${inv.title}${p.note === 'instalment' ? ' (plan payment)' : p.note === 'deposit' ? ' (deposit)' : ''}` : `Payment on ${inv.title} (${METHOD[p.method] || p.method})`;
      out.push({ ...base, date: p.d, kind: 'payment', text, chargeCents: 0, creditCents: p.amount_cents, seq: p.id });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : RANK[a.kind] - RANK[b.kind] || a.invoiceId - b.invoiceId || a.seq - b.seq));
}

/** The client's open invoices now: [{id, title, dueCents, dueDate, link}]. */
function openInvoices(c, base) {
  return c.invoices.filter((i) => OPEN.includes(i.status)).map((i) => ({ i, t: invoiceTotals(i) })).filter((x) => x.t.dueCents > 0)
    .map(({ i, t }) => ({ id: i.id, title: i.title, dueCents: t.dueCents, dueDate: i.due_date || null, link: `${base}/i/${i.token}${locQ()}` }));
}

/** One client's statement for a month. */
function statementOf(c, ym, base) {
  const from = `${ym}-01`; const to = lastDay(ym);
  const all = clientLines(c);
  let balance = 0;
  for (const l of all) if (l.date < from) balance += l.chargeCents - l.creditCents;
  const opening = balance;
  let charges = 0; let credits = 0;
  const lines = all.filter((l) => l.date >= from && l.date <= to).map((l) => {
    balance += l.chargeCents - l.creditCents; charges += l.chargeCents; credits += l.creditCents;
    return { date: l.date, kind: l.kind, invoiceId: l.invoiceId, invoice: l.invoice, text: l.text, chargeCents: l.chargeCents, creditCents: l.creditCents, balanceCents: balance };
  });
  const open = openInvoices(c, base);
  const mn = monthName(ym);
  const text = [`Statement for ${c.name}, ${mn}`, `Balance at the start of ${mn}: ${bal(opening)}`];
  if (!lines.length) text.push(`Nothing new on this account in ${mn}.`);
  for (const l of lines) text.push(`${shortDay(l.date)}: ${l.text}, ${l.chargeCents ? `${fmt(l.chargeCents)} charged` : `${fmt(l.creditCents)} ${l.kind === 'payment' ? 'paid' : 'taken off'}`}. Balance ${bal(l.balanceCents)}`);
  text.push(`Balance at the end of ${mn}: ${bal(balance)}`);
  if (open.length) for (const o of open) text.push(`Still open: ${o.title}, ${fmt(o.dueCents)} owed${goodDate(o.dueDate) ? ` (due ${warrantyDay(o.dueDate)})` : ''}`);
  else text.push('No unpaid invoices right now.');
  const ls = db.prepare('SELECT email, auto, at FROM invoice_statement_sends WHERE customer_key = ? AND month = ? ORDER BY id DESC LIMIT 1').get(c.key, ym);
  return { customer: c.key, name: c.name, email: c.email, month: ym, monthName: mn, from, to, openingCents: opening, chargesCents: charges, creditsCents: credits, closingCents: balance,
    lines, openInvoices: open, owedNowCents: open.reduce((a, o) => a + o.dueCents, 0), text, lastSent: ls ? { email: ls.email, auto: Boolean(ls.auto), at: ls.at } : null };
}

const csvText = (v) => { const s = String(v ?? ''); const x = /^[=+\-@]/.test(s) ? `'${s}` : s; return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
const csvMoney = (c) => (c < 0 ? `-${(-c / 100).toFixed(2)}` : (c / 100).toFixed(2));
/** The statement as CSV. */
export function statementCsv(st) {
  const rows = [['Date', 'What', 'Invoice', 'Charged', 'Paid or taken off', 'Balance'].join(',')];
  rows.push([st.from, csvText('Balance at the start of the month'), '', '', '', csvMoney(st.openingCents)].join(','));
  for (const l of st.lines) rows.push([l.date, csvText(l.text), csvText(l.invoice), l.chargeCents ? csvMoney(l.chargeCents) : '', l.creditCents ? csvMoney(l.creditCents) : '', csvMoney(l.balanceCents)].join(','));
  rows.push([st.to, csvText('Balance at the end of the month'), '', csvMoney(st.chargesCents), csvMoney(st.creditsCents), csvMoney(st.closingCents)].join(','));
  return `${rows.join('\n')}\n`;
}
const csvName = (st) => `statement-${(st.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')) || 'client'}-${st.month}.csv`;

/** Checks ?customer and ?month and finds the client. */
function pick(customer, month, today) {
  let ym = today.slice(0, 7);
  if (month !== undefined) {
    if (typeof month !== 'string' || !MONTH_RE.test(month) || month < '2000-01') throw err('Pick a month like 2026-01');
    if (month > ym) throw err("That month hasn't started yet.");
    ym = month;
  }
  if (typeof customer !== 'string' || !customer.trim() || customer.length > 200) throw err('Pick a client.');
  const c = clients().get(customer.trim().toLowerCase());
  if (!c) throw err('There are no invoices for this client.', 404);
  return { c, ym };
}

/** Emails one statement. Returns true when it went. */
async function sendStatement(c, st, base) {
  st = { ...st, lastToken: c.invoices[c.invoices.length - 1].token };
  const s = getSettings();
  const mn = st.monthName;
  const open = st.openInvoices;
  const parts = [`Hi ${st.name},`, `Here is your statement for ${mn}.`,
    `Balance at the start of the month: ${bal(st.openingCents)}\nCharged in ${mn}: ${fmt(st.chargesCents)}\nPaid or taken off in ${mn}: ${fmt(st.creditsCents)}\nBalance at the end of the month: ${bal(st.closingCents)}`];
  if (open.length) parts.push(`Unpaid invoices:\n${open.map((o) => `${o.title}: ${fmt(o.dueCents)} owed${goodDate(o.dueDate) ? `, due ${warrantyDay(o.dueDate)}` : ''}\n${o.link}`).join('\n\n')}`);
  else parts.push('You have no unpaid invoices right now. Thank you!');
  parts.push('Every line of the month is in the attached spreadsheet (CSV). If something is not right, just reply and let us know.');
  const link = open.length ? open[0].link : `${base}/i/${st.lastToken}${locQ()}`;
  const r = await emailGuest(st.email, { kind: 'invoice-statement', businessName: s.business_name, subject: `Your statement for ${mn}`, message: parts.join('\n\n'), link, accent: s.accent,
    button: open.length ? 'View and pay' : 'View your invoice', attachments: [{ filename: csvName(st), contentType: 'text/csv', content: statementCsv(st) }] }).catch(() => ({ ok: false }));
  return Boolean(r?.ok);
}

/** The monthly statements: last month's, to each client with an email and something to show, once per month. */
export async function statementSweep(today = localToday()) {
  if (getSettings().invoice_statements_monthly !== '1') return [];
  const ym = prevMonth(today.slice(0, 7));
  const base = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
  const out = [];
  for (const c of clients().values()) {
    if (!c.email) continue;
    if (db.prepare('SELECT 1 FROM invoice_statement_sends WHERE customer_key = ? AND month = ? AND auto = 1').get(c.key, ym)) continue;
    const st = statementOf(c, ym, base);
    if (!st.lines.length && st.closingCents === 0) continue;
    if (!(await sendStatement(c, st, base))) continue;
    db.prepare('INSERT INTO invoice_statement_sends (customer_key, month, email, auto) VALUES (?,?,?,1)').run(c.key, ym, c.email);
    audit(null, 'invoice.statement', `${c.name}: ${st.monthName} statement emailed (monthly)`, null);
    out.push({ customer: c.key, name: c.name, month: ym, closingCents: st.closingCents, text: `${st.monthName} statement sent to ${c.name}` });
  }
  return out;
}

/** What clients owe now, by how late it is. */
export function invoiceAging(today = localToday()) {
  const byKey = new Map();
  const totals = Object.fromEntries(AGING_BUCKETS.map(([k]) => [k, 0]));
  const bucketOf = (days) => (days <= 0 ? 'current' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90');
  for (const inv of db.prepare("SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') ORDER BY id").all()) {
    const t = invoiceTotals(inv);
    if (t.dueCents <= 0) continue;
    const due = goodDate(inv.due_date) ? inv.due_date : null;
    const parts = [];
    const rows = db.prepare('SELECT * FROM invoice_plan_items WHERE invoice_id = ? ORDER BY n').all(inv.id);
    let left = t.dueCents;
    if (rows.length) {
      for (const p of invoicePlan(inv, t, rows, today).plan) {
        const u = Math.min(p.amountCents - p.paidCents, left);
        if (u > 0) { parts.push({ cents: u, dueOn: p.dueOn }); left -= u; }
      }
    }
    if (left > 0) parts.push({ cents: left, dueOn: due });
    const k = clientKey(inv);
    if (!byKey.has(k)) byKey.set(k, { customer: k, name: inv.customer_name, email: String(inv.email || '').trim() || null, owedCents: 0, overdueCents: 0, buckets: Object.fromEntries(AGING_BUCKETS.map(([b]) => [b, 0])), oldestDueOn: null, daysLate: 0, invoices: [] });
    const c = byKey.get(k);
    c.name = inv.customer_name; c.email = String(inv.email || '').trim() || null;
    let invLate = 0; let invOldest = null;
    for (const p of parts) {
      const days = p.dueOn ? daysBetween(p.dueOn, today) : 0;
      const b = bucketOf(days);
      c.buckets[b] += p.cents; totals[b] += p.cents;
      if (days > 0) c.overdueCents += p.cents;
      if (days > invLate) invLate = days;
      if (p.dueOn && (!invOldest || p.dueOn < invOldest)) invOldest = p.dueOn;
    }
    c.owedCents += t.dueCents;
    if (invLate > c.daysLate) c.daysLate = invLate;
    if (invOldest && (!c.oldestDueOn || invOldest < c.oldestDueOn)) c.oldestDueOn = invOldest;
    c.invoices.push({ id: inv.id, title: inv.title, owedCents: t.dueCents, dueDate: due, oldestDueOn: invOldest, daysLate: invLate, plan: rows.length > 0 });
  }
  const list = [...byKey.values()].sort((a, b) => b.daysLate - a.daysLate || b.owedCents - a.owedCents || (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0) || (a.customer < b.customer ? -1 : 1));
  for (const c of list) {
    c.text = c.daysLate > 0 ? `${c.name} owes ${fmt(c.owedCents)}, ${fmt(c.overdueCents)} of it past due (the oldest ${c.daysLate} day${c.daysLate === 1 ? '' : 's'} late)` : `${c.name} owes ${fmt(c.owedCents)}, none of it past due yet`;
  }
  const owed = list.reduce((a, c) => a + c.owedCents, 0);
  const overdue = list.reduce((a, c) => a + c.overdueCents, 0);
  const n = list.length;
  return { today, buckets: AGING_BUCKETS.map(([key, label]) => ({ key, label, cents: totals[key] })), totals, owedCents: owed, overdueCents: overdue, clientCount: n, clients: list,
    text: n ? `${fmt(owed)} is owed by ${n} client${n === 1 ? '' : 's'}, ${overdue ? `${fmt(overdue)} of it past due` : 'none of it past due yet'}.` : 'No client owes anything right now.' };
}

const HOUR = new Map();
/** The 1st of the month, from 9:00 in the business time zone. */
function firstFrom9(now = new Date()) {
  const tz = currentTz();
  if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return localToday().slice(8, 10) === '01' && Number(HOUR.get(tz).format(now)) >= 9;
}

export function registerInvStatement({ staff, h }) {
  const { requireAuth, clientIp, notifyStaff, wrap, publicBase } = h;
  const mgr = requireAuth('manager');

  staff.get('/invoices/aging', mgr, (req, res) => res.json(invoiceAging()));

  staff.get('/invoices/statement', mgr, (req, res) => {
    const { c, ym } = pick(req.query.customer, req.query.month, localToday());
    res.json({ ...statementOf(c, ym, publicBase(req)), emailEnabled: emailEnabled() });
  });

  staff.get('/invoices/statement.csv', mgr, (req, res) => {
    const { c, ym } = pick(req.query.customer, req.query.month, localToday());
    const st = statementOf(c, ym, publicBase(req));
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="${csvName(st)}"`);
    res.send(statementCsv(st));
  });

  staff.post('/invoices/statement/send', mgr, wrap(async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const { c, ym } = pick(b.customer, b.month ?? undefined, localToday());
    if (!c.email) throw err('This client has no email address. Add one to their invoice first.');
    if (!emailEnabled()) throw err("Email isn't set up, so this can't be sent. Download the CSV and send it yourself.");
    const base = publicBase(req);
    const st = statementOf(c, ym, base);
    if (!(await sendStatement(c, st, base))) throw err('The statement could not be emailed. Try again in a minute.', 502);
    db.prepare('INSERT INTO invoice_statement_sends (customer_key, month, email, auto, user_id) VALUES (?,?,?,0,?)').run(c.key, ym, c.email, req.user.id);
    audit(req.user, 'invoice.statement', `${c.name}: ${st.monthName} statement emailed`, clientIp(req));
    notifyStaff('invoices');
    res.json({ ok: true, emailed: true, to: c.email, month: ym });
  }));

  staff.post('/invoices/statements-check', mgr, wrap(async (req, res) => {
    const sent = await statementSweep();
    if (sent.length) notifyStaff('invoices');
    res.json({ on: getSettings().invoice_statements_monthly === '1', month: prevMonth(localToday().slice(0, 7)), count: sent.length, sent, emailEnabled: emailEnabled() });
  }));

  every('invoice statements', 60 * 60_000, () => forEachLocation(async () => { if (firstFrom9() && (await statementSweep()).length) notifyStaff('invoices'); }).catch(() => {}));
}
