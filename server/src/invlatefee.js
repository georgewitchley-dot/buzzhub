// Round 63 (lane A): late fees on unpaid invoices (the catering quotes and invoices in club.js).
// Ported to Go in backend/internal/server/invlatefee.go.
// - Settings: invoice_late_fee_days (0 = off, 1-90: how many days late before a fee, and between fees),
//   invoice_late_fee_type ('flat' | 'percent'), invoice_late_fee_value (a whole number: cents for 'flat', 0-100000,
//   i.e. up to $1,000; basis points for 'percent', 0-2500, i.e. 25.00% at most, of what is unpaid),
//   invoice_late_fee_max_count (1-3: how many fees one invoice can get).
// - Job "invoice late fees" (hourly, acts from 9:00 business time): for sent/accepted/deposit_paid invoices with money
//   owed and the per-invoice switch invoices.late_fees on (default 1, PUT /invoices/:id/late-fees), adds a fee once the
//   invoice is that many days past its due date, and each next fee that many days after the previous one, up to the
//   most allowed. With a payment plan, it goes by each payment instead: one fee per late payment (that many days past
//   the payment's due date, at most the most allowed in all), worked out on that payment's unpaid part and added to
//   that payment, so the plan still adds up (invplan.js planOutOfStep stays null). Never on drafts, cancelled or paid.
//   Fees are dated today (table invoice_late_fees, added_on), shown as their own invoice line "Late fee (added Mar 3)"
//   and counted in invoiceTotals (club.js: lateFees, lateFeeCents, in totalCents and dueCents, not in the deposit).
//   The client gets one email per fee (kind 'invoice-late-fee') when the round 61 reminder emails are on
//   (invoice_reminders = '1' and the invoice's remind switch) and the invoice has an email. Audited invoice.late_fee.
//   POST /invoices/late-fee-check runs it now (managers, any time of day; nothing while it is off).
// - Waive: DELETE /invoices/:id/late-fees/:feeId (managers) marks the fee waived (kept, so the job does not add it
//   again), takes it off the plan payment it was added to, refuses a fee dated in a closed month (assertOpen) and
//   marks the invoice paid when nothing is owed any more. Audited invoice.late_fee_waive.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, currentSlug, forEachLocation } from './db.js';
import { emailGuest, emailEnabled } from './notify.js';
import { every } from './autopilot.js';
import { invoiceTotals } from './club.js';
import { invoicePlan } from './invplan.js';
import { warrantyDay } from './warranty.js';
import { assertOpen } from './monthclose.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS invoice_late_fees (
  id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, plan_item_id INTEGER, instalment_n INTEGER, cents INTEGER NOT NULL,
  added_on TEXT NOT NULL, emailed INTEGER NOT NULL DEFAULT 0, waived_at TEXT, waived_by INTEGER, at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_invoice_late_fees_invoice ON invoice_late_fees(invoice_id);`);
  const cols = d.prepare('PRAGMA table_info(invoices)').all().map((c) => c.name);
  if (!cols.includes('late_fees')) d.exec('ALTER TABLE invoices ADD COLUMN late_fees INTEGER NOT NULL DEFAULT 1');
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const fmt = (c) => `$${(c / 100).toFixed(2)}`;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const goodDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);

/** The fee on an unpaid amount with the current settings (0 = none). */
export function lateFeeFor(s, unpaidCents) {
  const v = Math.max(0, Math.round(Number(s.invoice_late_fee_value) || 0));
  if (s.invoice_late_fee_type === 'percent') return Math.round(unpaidCents * Math.min(v, 2500) / 10000);
  return Math.min(v, 100000);
}

async function feeEmail(s, inv, plan, n, of, dueOn, unpaid, cents, owedNow) {
  if (s.invoice_reminders !== '1' || Number(inv.remind ?? 1) !== 1 || !inv.email) return false;
  const what = plan ? `Payment ${n} of ${of} on ${inv.title} was due on ${warrantyDay(dueOn)} and ${fmt(unpaid)} of it had not been paid, so a late fee of ${fmt(cents)} was added to that payment today.`
    : `${inv.title} was due on ${warrantyDay(dueOn)} and ${fmt(unpaid)} had not been paid, so a late fee of ${fmt(cents)} was added today.`;
  const message = `Hi ${inv.customer_name},\n\n${what} ${fmt(owedNow)} is now owed${plan ? ' in all' : ''}.\n\nYou can see the invoice and pay at the link below. If you have already paid, thank you, and please ignore this email. If something about the invoice is not right, just reply and let us know.`;
  const link = `${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/i/${inv.token}${locQ()}`;
  const r = await emailGuest(inv.email, { kind: 'invoice-late-fee', businessName: s.business_name, subject: `A late fee was added to ${inv.title}`, message, link, accent: s.accent, button: 'View and pay' }).catch(() => ({ ok: false }));
  return Boolean(r?.ok);
}

/** Adds the late fees that are due. Returns what was added. */
export async function lateFeeSweep(today = localToday()) {
  const s = getSettings();
  const days = Number(s.invoice_late_fee_days) || 0;
  if (days <= 0) return [];
  const most = Math.min(3, Math.max(1, Number(s.invoice_late_fee_max_count) || 1));
  const out = [];
  const ins = db.prepare('INSERT INTO invoice_late_fees (invoice_id, plan_item_id, instalment_n, cents, added_on) VALUES (?,?,?,?,?)');
  const invs = db.prepare("SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND late_fees = 1 ORDER BY id").all();
  for (const inv of invs) {
    const fees = db.prepare('SELECT * FROM invoice_late_fees WHERE invoice_id = ? ORDER BY id').all(inv.id);
    if (fees.length >= most) continue;
    const t = invoiceTotals(inv);
    if (t.dueCents <= 0) continue;
    const rows = db.prepare('SELECT * FROM invoice_plan_items WHERE invoice_id = ? ORDER BY n').all(inv.id);
    const add = async (cents, unpaid, dueOn, r) => {
      const id = Number(ins.run(inv.id, r ? r.id : null, r ? r.n : null, cents, today).lastInsertRowid);
      if (r) db.prepare('UPDATE invoice_plan_items SET amount_cents = amount_cents + ? WHERE id = ?').run(cents, r.id);
      const owedNow = invoiceTotals(inv).dueCents;
      const emailed = await feeEmail(s, inv, Boolean(r), r?.n, rows.length, dueOn, unpaid, cents, owedNow);
      if (emailed) db.prepare('UPDATE invoice_late_fees SET emailed = 1 WHERE id = ?').run(id);
      audit(null, 'invoice.late_fee', `${inv.title}: late fee of ${fmt(cents)} added${r ? ` to payment ${r.n}` : ''} (${fmt(owedNow)} now owed)`, null);
      out.push({ id: inv.id, title: inv.title, feeCents: cents, instalment: r ? r.n : null, owedCents: owedNow, emailed,
        text: `Late fee of ${fmt(cents)} added to ${inv.title}${r ? ` (payment ${r.n})` : ''} for ${inv.customer_name}` });
    };
    if (rows.length) {
      const { plan } = invoicePlan(inv, t, rows, today);
      let count = fees.length;
      for (let i = 0; i < rows.length && count < most; i++) {
        const r = rows[i]; const p = plan[i];
        if (p.status !== 'late' || daysBetween(r.due_on, today) < days || fees.some((f) => f.plan_item_id === r.id)) continue;
        const unpaid = p.amountCents - p.paidCents;
        const cents = lateFeeFor(s, unpaid);
        if (cents <= 0) continue;
        await add(cents, unpaid, r.due_on, r);
        count++;
      }
      continue;
    }
    if (!goodDate(inv.due_date)) continue;
    const from = fees.length ? fees[fees.length - 1].added_on : inv.due_date;
    if (daysBetween(from, today) < days) continue;
    const cents = lateFeeFor(s, t.dueCents);
    if (cents <= 0) continue;
    await add(cents, t.dueCents, inv.due_date, null);
  }
  return out;
}

const HOUR = new Map();
/** From 9:00 in the business time zone. */
function from9(now = new Date()) {
  const tz = currentTz();
  if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return Number(HOUR.get(tz).format(now)) >= 9;
}

export function registerInvLateFee({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff, wrap } = h;
  const mgr = requireAuth('manager');

  staff.post('/invoices/late-fee-check', mgr, wrap(async (req, res) => {
    const added = await lateFeeSweep();
    if (added.length) notifyStaff('invoices');
    const days = Number(getSettings().invoice_late_fee_days) || 0;
    res.json({ on: days > 0, days, count: added.length, added, emailEnabled: emailEnabled() });
  }));

  staff.put('/invoices/:id/late-fees', mgr, (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    db.prepare('UPDATE invoices SET late_fees = ? WHERE id = ?').run(on ? 1 : 0, inv.id);
    audit(req.user, 'invoice.late_fees', `${inv.title}: late fees ${on ? 'on' : 'off'}`, clientIp(req)); notifyStaff('invoices');
    res.json({ ok: true, lateFees: on });
  });

  staff.delete('/invoices/:id/late-fees/:feeId', mgr, (req, res) => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    const fid = /^\d{1,15}$/.test(req.params.feeId || '') ? Number(req.params.feeId) : 0;
    const fee = db.prepare('SELECT * FROM invoice_late_fees WHERE id = ? AND invoice_id = ? AND waived_at IS NULL').get(fid, inv.id);
    if (!fee) throw err('This late fee is not on this invoice.', 404);
    if (inv.status === 'cancelled') throw err('This invoice is cancelled.', 409);
    if (inv.status === 'paid') throw err('This invoice is paid in full.', 409);
    assertOpen(fee.added_on);
    db.prepare("UPDATE invoice_late_fees SET waived_at = datetime('now'), waived_by = ? WHERE id = ?").run(req.user.id, fee.id);
    if (fee.plan_item_id) db.prepare('UPDATE invoice_plan_items SET amount_cents = amount_cents - ? WHERE id = ? AND amount_cents > ?').run(fee.cents, fee.plan_item_id, fee.cents);
    const t = invoiceTotals(inv);
    let status = inv.status;
    if (t.dueCents <= 0) { status = 'paid'; db.prepare("UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(inv.id); }
    audit(req.user, 'invoice.late_fee_waive', `${inv.title}: late fee of ${fmt(fee.cents)} from ${warrantyDay(fee.added_on)} waived`, clientIp(req)); notifyStaff('invoices');
    res.json({ ok: true, status, lateFeeCents: t.lateFeeCents, dueCents: t.dueCents });
  });

  every('invoice late fees', 60 * 60_000, () => forEachLocation(async () => { if (from9() && (await lateFeeSweep()).length) notifyStaff('invoices'); }).catch(() => {}));
}
