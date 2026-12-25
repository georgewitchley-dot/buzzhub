// Round 61: unpaid invoice reminders and credit notes for the catering quotes and invoices in club.js.
// Ported to Go in backend/internal/server/invcredit.go.
// - Reminders: setting invoice_reminders ('0'/'1', default '0'). Job "invoice reminders" (hourly, acts from 9:00 business
//   time) emails the client a polite reminder 3, 7 and 14 days after the invoice's due_date while it is sent, accepted
//   or deposit_paid with money still owed and the client has an email. Each step once: invoices.reminder_step is the
//   last step done and reminders_sent the steps that went out (JSON). If the server was off and several steps are due,
//   only the latest is sent. Per-invoice switch invoices.remind (default 1, PUT /invoices/:id/remind). Sent through
//   emailGuest (kind 'invoice-reminder'), with the amount owed and the invoice's public link; audited invoice.reminder.
//   After the 14-day one, Needs you "inv-overdue-<id>" (h.invoicesOverdue) while money is still owed.
//   POST /invoices/remind-check runs it now (managers, any time of day; nothing when the setting is off).
// - Credit notes (table invoice_credits): POST /invoices/:id/credits {amountCents, reason} (managers) credits part or
//   all of what is left after payments and earlier credits, numbered CN-0001, CN-0002, ... per location; audited
//   invoice.credit. invoiceTotals (club.js) takes credits off what is owed (creditedCents), so an invoice credited in
//   full is settled ('paid'). GET /invoices/:id/credits (managers and accountants) has what the printable credit note
//   needs. Credits show on the old sales tax page (invoiceCreditsCents) and in the monthly accountant summary.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, currentSlug, forEachLocation } from './db.js';
import { emailGuest, emailEnabled } from './notify.js';
import { every } from './autopilot.js';
import { invoiceTotals } from './club.js';
import { warrantyDay } from './warranty.js';
import { planReminderInfo, planReminderSweep, planOverdue } from './invplan.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS invoice_credits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, seq INTEGER NOT NULL, number TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  reason TEXT NOT NULL, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_invoice_credits_invoice ON invoice_credits(invoice_id);`);
  const cols = d.prepare('PRAGMA table_info(invoices)').all().map((c) => c.name);
  for (const [c, def] of [['remind', 'INTEGER NOT NULL DEFAULT 1'], ['reminder_step', 'INTEGER NOT NULL DEFAULT 0'], ['reminders_sent', "TEXT NOT NULL DEFAULT '[]'"], ['last_reminder_on', 'TEXT']]) {
    if (!cols.includes(c)) d.exec(`ALTER TABLE invoices ADD COLUMN ${c} ${def}`);
  }
});

/** Days after the due date a reminder goes out. */
export const INVOICE_REMIND_STEPS = [3, 7, 14];
const OPEN = ['sent', 'accepted', 'deposit_paid'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const fmt = (c) => `$${(c / 100).toFixed(2)}`;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const sentList = (v) => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x.map(Number) : []; } catch { return []; } };
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);
const goodDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');

/** The credits on one invoice, oldest first. */
export function invoiceCredits(id) {
  return db.prepare('SELECT c.id, c.number, c.amount_cents, c.reason, c.at, u.name by_name FROM invoice_credits c LEFT JOIN users u ON u.id = c.user_id WHERE c.invoice_id = ? ORDER BY c.id').all(id)
    .map((c) => ({ id: c.id, number: c.number, amountCents: c.amount_cents, reason: c.reason, by: c.by_name || null, at: c.at }));
}

/** What the staff invoice list adds (club.js view): reminders and credits. */
export function invoiceExtras(inv, t) {
  const sent = sentList(inv.reminders_sent);
  const step = Number(inv.reminder_step) || 0;
  const nextStep = INVOICE_REMIND_STEPS.find((s) => s > step);
  const on = getSettings().invoice_reminders === '1' && Number(inv.remind ?? 1) === 1 && OPEN.includes(inv.status) && Boolean(inv.email) && t.dueCents > 0;
  const can = on && goodDate(inv.due_date);
  // round 62: with a payment plan (invplan.js) the reminders follow each payment's due date
  const pl = planReminderInfo(inv, t, on);
  const parts = [...sent.map((s) => `day ${s}`), ...(pl ? pl.sent : [])];
  return {
    remindersSent: sent,
    remindersText: parts.length ? `Reminders sent: ${parts.join(', ')}` : null,
    nextReminderOn: pl ? pl.next : can && nextStep ? addDays(inv.due_date, nextStep) : null,
    credits: invoiceCredits(inv.id),
  };
}

/** The reminder email. */
export function invoiceReminderEmail(inv, owedCents, step) {
  return {
    subject: `Reminder: ${inv.title} is past due`,
    message: `Hi ${inv.customer_name},\n\nThis is a friendly reminder that ${fmt(owedCents)} is still owed on ${inv.title}. It was due on ${warrantyDay(inv.due_date)}.\n\nYou can see the invoice and pay at the link below. If you have already paid, thank you, and please ignore this email.${step >= 14 ? '\n\nIf something about the invoice is not right, just reply and let us know.' : ''}`,
  };
}

/** Emails each client whose invoice is due a reminder. Returns what was sent. */
export async function invoiceReminderSweep(today = localToday()) {
  const s = getSettings();
  if (s.invoice_reminders !== '1') return [];
  const out = [];
  const rows = db.prepare(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND remind = 1 AND due_date IS NOT NULL AND email IS NOT NULL AND email <> '' AND reminder_step < ? AND NOT EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`)
    .all(INVOICE_REMIND_STEPS[INVOICE_REMIND_STEPS.length - 1]);
  for (const inv of rows) {
    if (!goodDate(inv.due_date)) continue;
    const late = daysBetween(inv.due_date, today);
    const step = INVOICE_REMIND_STEPS.filter((x) => x <= late && x > (Number(inv.reminder_step) || 0)).pop();
    if (!step) continue;
    const t = invoiceTotals(inv);
    if (t.dueCents <= 0) continue;
    const m = invoiceReminderEmail(inv, t.dueCents, step);
    const link = `${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/i/${inv.token}${locQ()}`;
    const r = await emailGuest(inv.email, { kind: 'invoice-reminder', businessName: s.business_name, subject: m.subject, message: m.message, link, accent: s.accent, button: 'View and pay' }).catch(() => ({ ok: false }));
    if (!r?.ok) continue;
    const sent = [...sentList(inv.reminders_sent), step];
    db.prepare('UPDATE invoices SET reminder_step = ?, reminders_sent = ?, last_reminder_on = ? WHERE id = ?').run(step, JSON.stringify(sent), today, inv.id);
    audit(null, 'invoice.reminder', `${inv.title}: day ${step} reminder sent (${fmt(t.dueCents)} owed)`, null);
    out.push({ id: inv.id, title: inv.title, step, owedCents: t.dueCents, text: `Day ${step} reminder sent to ${inv.customer_name} for ${inv.title}` });
  }
  // round 62: invoices with a payment plan (invplan.js)
  return [...out, ...(await planReminderSweep(today))];
}

/** "Needs you": invoices still owed after the last (14-day) reminder. */
export function invoicesOverdue() {
  const last = INVOICE_REMIND_STEPS[INVOICE_REMIND_STEPS.length - 1];
  const own = db.prepare("SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND reminder_step >= ? AND NOT EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id").all(last).map((inv) => {
    const t = invoiceTotals(inv);
    if (t.dueCents <= 0) return null;
    return {
      id: inv.id,
      title: `${inv.customer_name} has not paid ${inv.title}`,
      detail: `${fmt(t.dueCents)} still owed. It was due on ${warrantyDay(inv.due_date)} and the last reminder went out${inv.last_reminder_on ? ` on ${warrantyDay(inv.last_reminder_on)}` : ''}. Call them, record a payment or issue a credit on the Catering page.`,
    };
  }).filter(Boolean);
  // round 62: a payment of a plan still owed after its 14-day reminder (invplan.js)
  return [...own, ...planOverdue()].sort((a, b) => a.id - b.id);
}

const HOUR = new Map();
/** From 9:00 in the business time zone. */
function remindDue(now = new Date()) {
  const tz = currentTz();
  if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return Number(HOUR.get(tz).format(now)) >= 9;
}

export function registerInvCredit({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff, wrap } = h;
  const mgr = requireAuth('manager');
  h.invoiceExtras = invoiceExtras; // club.js view
  h.invoicesOverdue = invoicesOverdue; // "Needs you" (autopilot.js)

  staff.post('/invoices/remind-check', mgr, wrap(async (req, res) => {
    const sent = await invoiceReminderSweep();
    if (sent.length) notifyStaff('invoices');
    res.json({ on: getSettings().invoice_reminders === '1', count: sent.length, sent, emailEnabled: emailEnabled() });
  }));

  staff.put('/invoices/:id/remind', mgr, (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    db.prepare('UPDATE invoices SET remind = ? WHERE id = ?').run(on ? 1 : 0, inv.id);
    audit(req.user, 'invoice.remind', `${inv.title}: reminders ${on ? 'on' : 'off'}`, clientIp(req)); notifyStaff('invoices');
    res.json({ ok: true, remind: on });
  });

  staff.get('/invoices/:id/credits', mgr, (req, res) => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    const t = invoiceTotals(inv); const s = getSettings();
    res.json({
      invoice: { id: inv.id, title: inv.title, customerName: inv.customer_name, email: inv.email || null, eventDate: inv.event_date || null, dueDate: inv.due_date || null, status: inv.status,
        totalCents: t.totalCents, paidCents: t.paidCents, creditedCents: t.creditedCents, dueCents: t.dueCents },
      credits: invoiceCredits(inv.id),
      leftCents: Math.max(0, t.totalCents - t.paidCents - t.creditedCents),
      business: { name: s.business_name, address: s.business_address || '', phone: s.business_phone || '', logo: s.logo_version !== '0' ? `/api/public/logo?l=${currentSlug()}&v=${s.logo_version}` : null },
      currency: s.currency,
    });
  });

  staff.post('/invoices/:id/credits', mgr, (req, res) => {
    const b = parse(z.object({ amountCents: z.number().int().min(1).max(100000000), reason: z.string().trim().min(1, 'Say what the credit is for').max(200) }), req.body);
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    if (inv.status === 'draft') throw err('Send the invoice before you credit it. A draft can still be changed.', 409);
    if (inv.status === 'cancelled') throw err('This invoice is cancelled.', 409);
    const t = invoiceTotals(inv);
    const left = t.totalCents - t.paidCents - t.creditedCents;
    if (left <= 0) throw err('Nothing is left to credit on this invoice.', 409);
    if (b.amountCents > left) throw err(`You can credit at most ${fmt(left)} on this invoice.`);
    const seq = db.prepare('SELECT COALESCE(MAX(seq),0) + 1 n FROM invoice_credits').get().n;
    const number = `CN-${String(seq).padStart(4, '0')}`;
    const id = Number(db.prepare('INSERT INTO invoice_credits (invoice_id, seq, number, amount_cents, reason, user_id) VALUES (?,?,?,?,?,?)').run(inv.id, seq, number, b.amountCents, b.reason, req.user.id).lastInsertRowid);
    const t2 = invoiceTotals(inv);
    let status = inv.status;
    if (t2.dueCents <= 0 && status !== 'paid') { status = 'paid'; db.prepare("UPDATE invoices SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(inv.id); }
    audit(req.user, 'invoice.credit', `${inv.title}: ${number} for ${fmt(b.amountCents)} (${b.reason})`, clientIp(req)); notifyStaff('invoices');
    res.json({ ok: true, id, number, status, creditedCents: t2.creditedCents, dueCents: t2.dueCents });
  });

  every('invoice reminders', 60 * 60_000, () => forEachLocation(async () => { if (remindDue() && (await invoiceReminderSweep()).length) notifyStaff('invoices'); }).catch(() => {}));
}
