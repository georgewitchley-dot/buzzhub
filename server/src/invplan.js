// Round 62 (lane A): payment plans and deposit reminders for the catering quotes and invoices in club.js.
// Ported to Go in backend/internal/server/invplan.go.
// - Payment plans (table invoice_plan_items, invoices.plan_base_cents): PUT /invoices/:id/plan {instalments: [{dueOn,
//   amountCents}]} (managers) splits what is owed after payments and credits into 2-12 payments, dates ascending and
//   not before today, adding up exactly. plan_base_cents keeps what was paid and credited when the plan was made; all
//   money that came in after it (any payment path, online too, and credits) is applied to the payments in order.
//   A plan can be replaced while nothing past the first payment is paid, else 409. DELETE removes it. Audited
//   invoice.plan. Answers: plan [{n, dueOn, amountCents, paidCents, status: paid|due|late|upcoming}], nextInstalment.
//   The public invoice page shows it ("Next payment $X on <day>") and pays the next payment (part 'instalment').
//   With a plan, the round 61 unpaid reminders (invcredit.js) go out 3, 7 and 14 days after each payment's due date
//   (planReminderSweep, each once, kept on the plan row) instead of after the invoice's due date.
// - Deposit reminders: setting invoice_deposit_reminder_days (0-60, 0 = off). Job "invoice deposit reminders" (hourly,
//   acts from 9:00) emails the client once when the deposit is unpaid and the event is that many days away or less
//   (not past). Stored on the invoice with the event date it was for, so a new event date can be reminded again.
//   The per-invoice remind switch stops it too. kind 'invoice-deposit-reminder', audited invoice.deposit_reminder.
//   POST /invoices/deposit-remind-check runs it now (managers).
// - Round 63 (lane A): a plan out of step. When what is owed changes after the plan was saved (lines edited, a late
//   fee not tied to a payment, ...), planOutOfStep {planLeftCents, owedCents, diffCents, text} says so on every answer
//   that carries the plan (null when it adds up). POST /invoices/:id/plan/rebuild (managers) keeps the paid payments
//   and the dates of the unpaid ones and spreads what is owed now over the unpaid ones (equal split, odd cents on the
//   last); with no unpaid payment left it adds one 14 days after the last (or 14 days from today if that is past).
//   Needs you "inv-plan-step-<id>". A late fee on a plan invoice (invlatefee.js) is added to the late payment itself,
//   so the plan stays in step.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, currentSlug, forEachLocation } from './db.js';
import { emailGuest, emailEnabled } from './notify.js';
import { every } from './autopilot.js';
import { invoiceTotals } from './club.js';
import { warrantyDay } from './warranty.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS invoice_plan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, n INTEGER NOT NULL, due_on TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  reminder_step INTEGER NOT NULL DEFAULT 0, reminders_sent TEXT NOT NULL DEFAULT '[]', last_reminder_on TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoice_plan_items_invoice ON invoice_plan_items(invoice_id);`);
  const cols = d.prepare('PRAGMA table_info(invoices)').all().map((c) => c.name);
  for (const [c, def] of [['plan_base_cents', 'INTEGER NOT NULL DEFAULT 0'], ['deposit_reminder_on', 'TEXT'], ['deposit_reminder_event', 'TEXT']]) {
    if (!cols.includes(c)) d.exec(`ALTER TABLE invoices ADD COLUMN ${c} ${def}`);
  }
});

const STEPS = [3, 7, 14];
const OPEN = ['sent', 'accepted', 'deposit_paid'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const fmt = (c) => `$${(c / 100).toFixed(2)}`;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const sentList = (v) => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x.map(Number) : []; } catch { return []; } };
const realDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
const shortDay = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);
const ordinal = (n) => ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth'][n - 1] || `number ${n}`;

function planRows(id) {
  return db.prepare('SELECT * FROM invoice_plan_items WHERE invoice_id = ? ORDER BY n').all(id);
}

/** The plan of one invoice with what is paid on each payment. rows: the plan rows (read when left out). */
export function invoicePlan(inv, t = invoiceTotals(inv), rows = planRows(inv.id), today = localToday()) {
  let left = Math.max(0, t.paidCents + t.creditedCents - (Number(inv.plan_base_cents) || 0));
  let dueGiven = false;
  const plan = rows.map((r) => {
    const paid = Math.min(r.amount_cents, left); left -= paid;
    let status = 'upcoming';
    if (paid >= r.amount_cents) status = 'paid';
    else if (r.due_on < today) status = 'late';
    else if (!dueGiven) { status = 'due'; dueGiven = true; }
    return { n: r.n, dueOn: r.due_on, amountCents: r.amount_cents, paidCents: paid, status };
  });
  const nx = plan.find((p) => p.status !== 'paid');
  const nextInstalment = nx ? { n: nx.n, of: plan.length, dueOn: nx.dueOn, amountCents: nx.amountCents, leftCents: nx.amountCents - nx.paidCents, late: nx.status === 'late' } : null;
  return { plan, nextInstalment, planOutOfStep: planOutOfStep(inv, t, plan) };
}

/** Round 63: null when the unpaid part of the plan adds up to what is owed, else what is off. plan: invoicePlan().plan. */
export function planOutOfStep(inv, t, plan) {
  if (!plan.length || !OPEN.includes(inv.status) || t.dueCents <= 0) return null;
  const left = plan.reduce((a, p) => a + p.amountCents - p.paidCents, 0);
  if (left === t.dueCents) return null;
  return { planLeftCents: left, owedCents: t.dueCents, diffCents: t.dueCents - left, text: `The payment plan adds up to ${fmt(left)} but ${fmt(t.dueCents)} is now owed.` };
}

/** "Next payment $150.00 on Jan 5, 2027" for the public page and the staff list. */
export function nextPaymentText(nx) {
  if (!nx) return null;
  return nx.late ? `Payment of ${fmt(nx.leftCents)} was due on ${warrantyDay(nx.dueOn)}` : `Next payment ${fmt(nx.leftCents)} on ${warrantyDay(nx.dueOn)}`;
}

/** What the staff invoice list adds (club.js view): the plan and the deposit reminder. */
export function invoicePlanExtras(inv, t) {
  const rows = planRows(inv.id);
  const { plan, nextInstalment, planOutOfStep: oos } = invoicePlan(inv, t, rows);
  const depOn = inv.deposit_reminder_on && inv.deposit_reminder_event === inv.event_date ? inv.deposit_reminder_on : null;
  return { plan, nextInstalment, nextPaymentText: nextPaymentText(nextInstalment), planOutOfStep: oos, depositReminderOn: depOn, depositReminderText: depOn ? `Deposit reminder sent ${shortDay(depOn)}` : null };
}

/** Plan reminders for the staff list (invcredit.js): the days sent and the next one. */
export function planReminderInfo(inv, t, can) {
  const rows = planRows(inv.id);
  if (!rows.length) return null;
  const { plan } = invoicePlan(inv, t, rows);
  const sent = [];
  let next = null;
  rows.forEach((r, i) => {
    for (const s of sentList(r.reminders_sent)) sent.push(`payment ${r.n} day ${s}`);
    if (can && plan[i].status !== 'paid') {
      const st = STEPS.find((s) => s > (Number(r.reminder_step) || 0));
      if (st) { const d = addDays(r.due_on, st); if (!next || d < next) next = d; }
    }
  });
  return { sent, next };
}

/** Plan reminders: 3, 7 and 14 days after each payment's due date, each once (only the latest when several are due). */
export async function planReminderSweep(today = localToday()) {
  const s = getSettings();
  const out = [];
  const invs = db.prepare(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND remind = 1 AND email IS NOT NULL AND email <> '' AND EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`).all();
  for (const inv of invs) {
    const rows = planRows(inv.id);
    const t = invoiceTotals(inv);
    const { plan } = invoicePlan(inv, t, rows, today);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]; const p = plan[i];
      if (p.status === 'paid') continue;
      const late = daysBetween(r.due_on, today);
      const step = STEPS.filter((x) => x <= late && x > (Number(r.reminder_step) || 0)).pop();
      if (!step) continue;
      const left = p.amountCents - p.paidCents;
      const subject = `Reminder: payment ${r.n} of ${rows.length} for ${inv.title} is past due`;
      const message = `Hi ${inv.customer_name},\n\nThis is a friendly reminder that the ${ordinal(r.n)} payment on ${inv.title}, ${fmt(left)}, was due on ${warrantyDay(r.due_on)}. In all, ${fmt(t.dueCents)} is still owed.\n\nYou can see the invoice and your payment plan, and pay, at the link below. If you have already paid, thank you, and please ignore this email.${step >= 14 ? '\n\nIf something about the invoice is not right, just reply and let us know.' : ''}`;
      const link = `${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/i/${inv.token}${locQ()}`;
      const res = await emailGuest(inv.email, { kind: 'invoice-reminder', businessName: s.business_name, subject, message, link, accent: s.accent, button: 'View and pay' }).catch(() => ({ ok: false }));
      if (!res?.ok) continue;
      const sent = [...sentList(r.reminders_sent), step];
      db.prepare('UPDATE invoice_plan_items SET reminder_step = ?, reminders_sent = ?, last_reminder_on = ? WHERE id = ?').run(step, JSON.stringify(sent), today, r.id);
      audit(null, 'invoice.reminder', `${inv.title}: payment ${r.n} day ${step} reminder sent (${fmt(left)} owed)`, null);
      out.push({ id: inv.id, title: inv.title, step, instalment: r.n, owedCents: left, text: `Day ${step} reminder sent to ${inv.customer_name} for payment ${r.n} of ${inv.title}` });
    }
  }
  return out;
}

/** "Needs you" for plan invoices: a payment still owed after its 14-day reminder (one entry per invoice). */
export function planOverdue() {
  const last = STEPS[STEPS.length - 1];
  return db.prepare(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id AND p.reminder_step >= ?) ORDER BY id`).all(last).map((inv) => {
    const rows = planRows(inv.id);
    const t = invoiceTotals(inv);
    if (t.dueCents <= 0) return null;
    const { plan } = invoicePlan(inv, t, rows);
    const i = rows.findIndex((r, k) => r.reminder_step >= last && plan[k].status !== 'paid');
    if (i < 0) return null;
    const r = rows[i];
    return {
      id: inv.id,
      title: `${inv.customer_name} has not paid ${inv.title}`,
      detail: `Payment ${r.n} of ${rows.length} (${fmt(plan[i].amountCents - plan[i].paidCents)}) was due on ${warrantyDay(r.due_on)} and the last reminder went out${r.last_reminder_on ? ` on ${warrantyDay(r.last_reminder_on)}` : ''}. ${fmt(t.dueCents)} is still owed in all. Call them, record a payment or issue a credit on the Catering page.`,
    };
  }).filter(Boolean);
}

/** Round 63, "Needs you": open invoices whose payment plan no longer adds up to what is owed. */
export function plansOutOfStep() {
  return db.prepare(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND EXISTS (SELECT 1 FROM invoice_plan_items p WHERE p.invoice_id = invoices.id) ORDER BY id`).all().map((inv) => {
    const x = invoicePlan(inv).planOutOfStep;
    return x ? { id: inv.id, title: `The payment plan for ${inv.title} no longer adds up`, detail: `${x.text} Open the invoice on the Catering page and choose Fix the plan.` } : null;
  }).filter(Boolean);
}

/** Deposit reminders: once per invoice (and event date), when the event is invoice_deposit_reminder_days away or less. */
export async function depositReminderSweep(today = localToday()) {
  const s = getSettings();
  const days = Number(s.invoice_deposit_reminder_days) || 0;
  if (days <= 0) return [];
  const out = [];
  const rows = db.prepare(`SELECT * FROM invoices WHERE status IN ('sent','accepted','deposit_paid') AND remind = 1 AND event_date IS NOT NULL AND email IS NOT NULL AND email <> '' AND deposit_pct > 0 ORDER BY id`).all();
  for (const inv of rows) {
    if (!realDate(inv.event_date)) continue;
    if (inv.deposit_reminder_on && inv.deposit_reminder_event === inv.event_date) continue;
    const until = daysBetween(today, inv.event_date);
    if (until < 0 || until > days) continue;
    const t = invoiceTotals(inv);
    if (t.depositDueCents <= 0) continue;
    const when = until === 0 ? 'today' : until === 1 ? 'tomorrow' : `in ${until} days`;
    const subject = `Reminder: your deposit for ${inv.title}`;
    const message = `Hi ${inv.customer_name},\n\n${inv.title} is ${when}, on ${warrantyDay(inv.event_date)}. The deposit of ${fmt(t.depositDueCents)} to confirm it has not come in yet.\n\nYou can see the invoice and pay the deposit at the link below. If you have already paid, thank you, and please ignore this email.`;
    const link = `${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/i/${inv.token}${locQ()}`;
    const res = await emailGuest(inv.email, { kind: 'invoice-deposit-reminder', businessName: s.business_name, subject, message, link, accent: s.accent, button: 'View and pay' }).catch(() => ({ ok: false }));
    if (!res?.ok) continue;
    db.prepare('UPDATE invoices SET deposit_reminder_on = ?, deposit_reminder_event = ? WHERE id = ?').run(today, inv.event_date, inv.id);
    audit(null, 'invoice.deposit_reminder', `${inv.title}: deposit reminder sent (${fmt(t.depositDueCents)} due, event ${warrantyDay(inv.event_date)})`, null);
    out.push({ id: inv.id, title: inv.title, depositDueCents: t.depositDueCents, eventDate: inv.event_date, text: `Deposit reminder sent to ${inv.customer_name} for ${inv.title}` });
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

export function registerInvPlan({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff, wrap } = h;
  const mgr = requireAuth('manager');
  h.invoicePlanExtras = invoicePlanExtras; // club.js view
  h.invoicePlan = invoicePlan; // club.js public page and pay
  h.nextPaymentText = nextPaymentText;
  h.plansOutOfStep = plansOutOfStep; // "Needs you" (autopilot.js)

  const planSchema = z.object({ instalments: z.array(z.object({ dueOn: z.string().max(20), amountCents: z.number().int().min(-100000000).max(100000000) })).max(50) });
  staff.put('/invoices/:id/plan', mgr, (req, res) => {
    const b = parse(planSchema, req.body);
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    if (inv.status === 'draft') throw err('Send the invoice before you set up a payment plan. A draft can still be changed.', 409);
    if (inv.status === 'cancelled') throw err('This invoice is cancelled.', 409);
    if (inv.status === 'paid') throw err('This invoice is paid in full.', 409);
    const t = invoiceTotals(inv);
    const rows = planRows(inv.id);
    if (rows.length && invoicePlan(inv, t, rows).plan.some((p) => p.n > 1 && p.paidCents > 0)) throw err('Money has come in past the first payment, so this plan can no longer be changed.', 409);
    const xs = b.instalments;
    if (xs.length < 2 || xs.length > 12) throw err('A payment plan has 2 to 12 payments.');
    const today = localToday();
    let prev = null;
    for (const [i, x] of xs.entries()) {
      if (!realDate(x.dueOn)) throw err(`Payment ${i + 1}: pick a real date.`);
      if (x.dueOn < today) throw err(`Payment ${i + 1}: the date is in the past.`);
      if (prev && x.dueOn <= prev) throw err(`Payment ${i + 1} must be due after payment ${i}.`);
      if (x.amountCents <= 0) throw err(`Payment ${i + 1}: the amount must be more than zero.`);
      prev = x.dueOn;
    }
    if (t.dueCents <= 0) throw err('Nothing is owed on this invoice.', 409);
    const sum = xs.reduce((a, x) => a + x.amountCents, 0);
    if (sum !== t.dueCents) throw err(`The payments add up to ${fmt(sum)}, but ${fmt(t.dueCents)} is owed. They must add up to exactly what is owed.`);
    db.prepare('DELETE FROM invoice_plan_items WHERE invoice_id = ?').run(inv.id);
    const ins = db.prepare('INSERT INTO invoice_plan_items (invoice_id, n, due_on, amount_cents) VALUES (?,?,?,?)');
    xs.forEach((x, i) => ins.run(inv.id, i + 1, x.dueOn, x.amountCents));
    db.prepare('UPDATE invoices SET plan_base_cents = ? WHERE id = ?').run(t.paidCents + t.creditedCents, inv.id);
    const fresh = db.prepare('SELECT * FROM invoices WHERE id = ?').get(inv.id);
    audit(req.user, 'invoice.plan', `${inv.title}: ${rows.length ? 'payment plan changed' : 'payment plan set'}, ${xs.length} payments of ${fmt(sum)} in all, last on ${warrantyDay(prev)}`, clientIp(req)); notifyStaff('invoices');
    const p = invoicePlan(fresh);
    res.json({ ok: true, ...p, nextPaymentText: nextPaymentText(p.nextInstalment) });
  });

  staff.delete('/invoices/:id/plan', mgr, (req, res) => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    if (!planRows(inv.id).length) throw err('This invoice has no payment plan.', 404);
    db.prepare('DELETE FROM invoice_plan_items WHERE invoice_id = ?').run(inv.id);
    db.prepare('UPDATE invoices SET plan_base_cents = 0 WHERE id = ?').run(inv.id);
    audit(req.user, 'invoice.plan', `${inv.title}: payment plan removed`, clientIp(req)); notifyStaff('invoices');
    res.json({ ok: true });
  });

  // round 63: spread what is owed now over the unpaid payments
  staff.post('/invoices/:id/plan/rebuild', mgr, (req, res) => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(idParam(req)); if (!inv) throw err('Not found', 404);
    const rows = planRows(inv.id);
    if (!rows.length) throw err('This invoice has no payment plan.', 404);
    if (inv.status === 'cancelled') throw err('This invoice is cancelled.', 409);
    if (inv.status === 'paid') throw err('This invoice is paid in full.', 409);
    const t = invoiceTotals(inv);
    const { plan, planOutOfStep: oos } = invoicePlan(inv, t, rows);
    if (!oos) throw err('The payment plan already adds up to what is owed.', 409);
    const owed = t.dueCents;
    const unpaid = plan.map((p, i) => (p.status === 'paid' ? -1 : i)).filter((i) => i >= 0);
    const upd = db.prepare('UPDATE invoice_plan_items SET amount_cents = ? WHERE id = ?');
    let left = 0;
    if (!unpaid.length) {
      const money = Math.max(0, t.paidCents + t.creditedCents - (Number(inv.plan_base_cents) || 0));
      const extra = Math.max(0, money - plan.reduce((a, p) => a + p.paidCents, 0));
      const last = rows[rows.length - 1];
      const today = localToday();
      let due = addDays(last.due_on, 14); if (due < today) due = addDays(today, 14);
      db.prepare('INSERT INTO invoice_plan_items (invoice_id, n, due_on, amount_cents) VALUES (?,?,?,?)').run(inv.id, last.n + 1, due, extra + owed);
      left = 1;
    } else {
      const k = Math.min(unpaid.length, owed);
      const each = Math.floor(owed / k);
      unpaid.forEach((i, j) => {
        if (j >= k) { db.prepare('DELETE FROM invoice_plan_items WHERE id = ?').run(rows[i].id); return; }
        upd.run(plan[i].paidCents + (j === k - 1 ? owed - each * (k - 1) : each), rows[i].id);
      });
      left = k;
    }
    audit(req.user, 'invoice.plan', `${inv.title}: payment plan rebuilt, ${fmt(owed)} over ${left} ${left === 1 ? 'payment' : 'payments'}`, clientIp(req)); notifyStaff('invoices');
    const p = invoicePlan(db.prepare('SELECT * FROM invoices WHERE id = ?').get(inv.id));
    res.json({ ok: true, ...p, nextPaymentText: nextPaymentText(p.nextInstalment) });
  });

  staff.post('/invoices/deposit-remind-check', mgr, wrap(async (req, res) => {
    const sent = await depositReminderSweep();
    if (sent.length) notifyStaff('invoices');
    const days = Number(getSettings().invoice_deposit_reminder_days) || 0;
    res.json({ on: days > 0, days, count: sent.length, sent, emailEnabled: emailEnabled() });
  }));

  every('invoice deposit reminders', 60 * 60_000, () => forEachLocation(async () => { if (from9() && (await depositReminderSweep()).length) notifyStaff('invoices'); }).catch(() => {}));
}
