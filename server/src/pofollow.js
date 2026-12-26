// Round 63 (lane C): chasing suppliers by email. Ported to Go in backend/internal/server/pofollow.go.
// - Reminder to confirm an order (round 62 confirm links, supconfirm.js): setting supplier_confirm_reminder ('1' on,
//   default). Job "supplier order confirm reminders" (hourly, acts from 9:00): an order emailed 2 or more days ago,
//   still sent (not received or cancelled), not confirmed, whose supplier has an email, gets ONE reminder (kind
//   'supplier-order-reminder', through emailGuest) with the same confirm link (the existing token) and the delivery
//   date. Kept in po_supplier_links.reminded_on (business day) and reminded_at; audited po.confirm_reminder. Order
//   answers show "Reminder sent Mar 3" (supplierConfirm.reminderText) and so does the Needs you po-unconfirmed item.
//   POST /purchase-orders/:id/confirm-reminder (managers) sends one now: 404; 409 cancelled / received / not emailed /
//   confirmed / already reminded today / email not set up; 400 no supplier email; 502 the send failed (nothing kept).
// - Credit request follow-ups (round 62 pocredit.js): setting supplier_credit_followup ('1' on, default). Job "supplier
//   credit follow-ups" (hourly, from 9:00): while a credit request is open, the supplier gets a follow-up 7 days after
//   the request or the last follow-up, at most 3 (each once; kind 'supplier-credit-followup'), with the same lines and
//   total and how many days it has been open. Kept in po_credit_requests.followups / last_followup_on; audited
//   po.credit_followup. Answers show "Follow-up 2 sent Mar 10" (creditRequest.followupText). After the 3rd follow-up
//   and 7 more days with no answer: Needs you po-credit-stale-<id> (soon, store/orders).
//   POST /purchase-orders/:id/credit-request/followup (managers) sends one now: 404; 409 not open / already emailed
//   today / no supplier email / email not set up; 502 the send failed.
// - Neither job sends anything while email is not set up. POST /purchase-orders/confirm-remind-check and
//   /purchase-orders/credit-followup-check (managers) run the sweeps now (any time of day): {on, count, sent, emailEnabled}.
import { db, getSettings, audit, localToday, currentTz, forEachLocation } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { poDay, deliverBy } from './poexpect.js';
import { supplierConfirmFields, supplierLink } from './supconfirm.js';
import { creditRequestView, creditRequestRow, CREDIT_FOLLOWUP_DAYS, CREDIT_FOLLOWUP_MAX } from './pocredit.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const money = (c) => `$${(c / 100).toFixed(2)}`;
const envBase = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');
/** Days after the order email before the one reminder. */
export const CONFIRM_REMIND_DAYS = 2;

const HOUR = new Map();
/** From 9:00 in the business time zone. */
function from9(now = new Date()) {
  const tz = currentTz();
  if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return Number(HOUR.get(tz).format(now)) >= 9;
}

/* ================= reminder to confirm ================= */
/** Emails the reminder for one order (k: its po_supplier_links row). Returns true when it went out and was kept. */
async function sendConfirmReminder(po, k, sup, base, user, ip) {
  const s = getSettings();
  const lines = db.prepare('SELECT l.qty, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id').all(po.id)
    .map((l) => `${round(l.qty)} ${l.unit} ${l.name}`).join('\n');
  const message = `Hello ${sup.name},\n\nWe emailed you order ${po.id} on ${poDay(k.emailed_on)} and have not had your confirmation yet.\n\nThe order:\n${lines}${po.expected_on ? `\n\nPlease deliver by ${deliverBy(po.expected_on)}.` : ''}\n\nPlease confirm the order, or tell us a different delivery date, with the link below.\n\nThank you.`;
  const r = await emailGuest(sup.email, { kind: 'supplier-order-reminder', businessName: s.business_name, subject: `Reminder: order ${po.id} from ${s.business_name}`, message,
    link: supplierLink(po.id, base), accent: s.accent, button: 'Confirm the order' }).catch(() => ({ ok: false }));
  if (!r?.ok) return false;
  db.prepare("UPDATE po_supplier_links SET reminded_on = ?, reminded_at = datetime('now') WHERE po_id = ?").run(localToday(), po.id);
  audit(user, 'po.confirm_reminder', `PO ${po.id}: reminder to confirm sent to ${sup.name}`, ip);
  return true;
}

/** The hourly sweep: one reminder per order, 2 or more days after it was emailed. */
export async function confirmReminderSweep(base = envBase(), today = localToday()) {
  if (getSettings().supplier_confirm_reminder === '0' || !emailEnabled()) return [];
  const rows = db.prepare(`SELECT p.id FROM po_supplier_links k JOIN purchase_orders p ON p.id = k.po_id JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status = 'sent' AND k.confirmed_at IS NULL AND k.emailed_on IS NOT NULL AND k.emailed_on <= ? AND k.reminded_on IS NULL AND s.email IS NOT NULL AND s.email <> ''
    ORDER BY p.id`).all(today);
  const out = [];
  for (const { id } of rows) {
    const k = db.prepare('SELECT * FROM po_supplier_links WHERE po_id = ?').get(id);
    if (daysBetween(k.emailed_on, today) < CONFIRM_REMIND_DAYS) continue;
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id);
    const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(po.supplier_id);
    if (!(await sendConfirmReminder(po, k, sup, base, null, null))) continue;
    out.push({ poId: po.id, supplier: sup.name, text: `Reminder sent to ${sup.name} about order #${po.id}` });
  }
  return out;
}

/* ================= credit request follow-ups ================= */
function creditLines(r) {
  let lines = [];
  try { lines = JSON.parse(r.lines || '[]'); } catch { lines = []; }
  return lines.map((l) => `${l.name}: ${l.missing} ${l.unit} missing (ordered ${l.ordered}, received ${l.received}) at ${money(l.priceCents)} = ${money(l.cents)}`).join('\n');
}
async function sendCreditFollowup(r, sup, user, ip) {
  const s = getSettings();
  const today = localToday();
  const n = (Number(r.followups) || 0) + 1;
  const days = r.sent_on ? daysBetween(r.sent_on, today) : 0;
  const message = `Hello ${sup.name},\n\nWe asked you for a credit for order ${r.po_id} on ${r.sent_on ? poDay(r.sent_on) : 'an earlier day'}. It has been open for ${days} day${days === 1 ? '' : 's'} and we have not heard back yet.\n\nWhat was missing:\n${creditLines(r)}\n\nTotal: ${money(r.total_cents)}\n\nPlease send us a credit for ${money(r.total_cents)}, or tell us if something is wrong. This is follow-up ${n}.\n\nThank you.`;
  const res = await emailGuest(sup.email, { kind: 'supplier-credit-followup', businessName: s.business_name, subject: `Reminder: credit for order ${r.po_id}`, message,
    link: envBase(), accent: s.accent, button: s.business_name }).catch(() => ({ ok: false }));
  if (!res?.ok) return 0;
  db.prepare('UPDATE po_credit_requests SET followups = ?, last_followup_on = ? WHERE id = ?').run(n, today, r.id);
  audit(user, 'po.credit_followup', `PO ${r.po_id}: follow-up ${n} sent to ${sup.name}`, ip);
  return n;
}

/** The hourly sweep: open credit requests 7 days after the request or the last follow-up, at most 3 follow-ups. */
export async function creditFollowupSweep(today = localToday()) {
  if (getSettings().supplier_credit_followup === '0' || !emailEnabled()) return [];
  const rows = db.prepare(`SELECT r.* FROM po_credit_requests r JOIN suppliers s ON s.id = r.supplier_id
    WHERE r.status = 'open' AND r.followups < ? AND s.email IS NOT NULL AND s.email <> '' ORDER BY r.po_id`).all(CREDIT_FOLLOWUP_MAX);
  const out = [];
  for (const r of rows) {
    const last = r.last_followup_on || r.sent_on;
    if (!last || daysBetween(last, today) < CREDIT_FOLLOWUP_DAYS) continue;
    const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(r.supplier_id);
    const n = await sendCreditFollowup(r, sup, null, null);
    if (!n) continue;
    out.push({ poId: r.po_id, supplier: sup.name, n, text: `Follow-up ${n} sent to ${sup.name} about the credit for order #${r.po_id}` });
  }
  return out;
}

/** Needs you: open credit requests with the last follow-up out 7 or more days and no answer. */
export function creditStaleList(today = localToday()) {
  return db.prepare(`SELECT r.*, s.name sup_name FROM po_credit_requests r LEFT JOIN suppliers s ON s.id = r.supplier_id
    WHERE r.status = 'open' AND r.followups >= ? AND r.last_followup_on IS NOT NULL AND r.last_followup_on <= ? ORDER BY r.last_followup_on, r.po_id`).all(CREDIT_FOLLOWUP_MAX, today)
    .filter((r) => daysBetween(r.last_followup_on, today) >= CREDIT_FOLLOWUP_DAYS).map((r) => {
      const days = r.sent_on ? daysBetween(r.sent_on, today) : null;
      return {
        poId: r.po_id,
        title: `${r.sup_name || 'The supplier'} has not answered the credit for order #${r.po_id}`,
        detail: `You asked for ${money(r.total_cents)}${r.sent_on ? ` on ${poDay(r.sent_on)} (${days} days ago)` : ''} and ${r.followups} follow-ups went out, the last on ${poDay(r.last_followup_on)}. Call them, then mark it credited or declined on the Purchasing page.`,
      };
    });
}

export function registerPoFollow({ staff, h }) {
  const { requireAuth, idParam, clientIp, notifyStaff, wrap, publicBase } = h;
  const mgr = requireAuth('manager');
  h.poCreditStaleList = creditStaleList; // Needs you (autopilot.js)

  staff.post('/purchase-orders/confirm-remind-check', mgr, wrap(async (req, res) => {
    const sent = await confirmReminderSweep(publicBase(req));
    if (sent.length) notifyStaff('purchasing');
    res.json({ on: getSettings().supplier_confirm_reminder !== '0', count: sent.length, sent, emailEnabled: emailEnabled() });
  }));
  staff.post('/purchase-orders/credit-followup-check', mgr, wrap(async (req, res) => {
    const sent = await creditFollowupSweep();
    if (sent.length) notifyStaff('purchasing');
    res.json({ on: getSettings().supplier_credit_followup !== '0', count: sent.length, sent, emailEnabled: emailEnabled() });
  }));

  staff.post('/purchase-orders/:id/confirm-reminder', mgr, wrap(async (req, res) => {
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(idParam(req));
    if (!po) throw err('Not found', 404);
    if (po.status === 'cancelled') throw err('This order was cancelled.', 409);
    if (po.status === 'received') throw err('This order was already received.', 409);
    const k = db.prepare('SELECT * FROM po_supplier_links WHERE po_id = ?').get(po.id);
    if (po.status !== 'sent' || !k?.emailed_on) throw err('This order was not emailed to the supplier, so there is nothing to remind them about.', 409);
    if (k.confirmed_at) throw err('The supplier already confirmed this order.', 409);
    if (k.reminded_on === localToday()) throw err('A reminder already went out today.', 409);
    const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(po.supplier_id);
    if (!sup?.email) throw err("Add the supplier's email first.");
    if (!emailEnabled()) throw err('Email is not set up.', 409);
    if (!(await sendConfirmReminder(po, k, sup, publicBase(req), req.user, clientIp(req)))) throw err('The email could not be sent. Try again in a little while.', 502);
    notifyStaff('purchasing');
    res.json({ ok: true, ...supplierConfirmFields(po) });
  }));

  staff.post('/purchase-orders/:id/credit-request/followup', mgr, wrap(async (req, res) => {
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(idParam(req));
    if (!po) throw err('Not found', 404);
    const r = creditRequestRow(po.id);
    if (!r) throw err('No credit was asked for on this order.', 404);
    if (r.status !== 'open') throw err('This credit request is already settled.', 409);
    if ((r.last_followup_on || r.sent_on) === localToday()) throw err('The supplier was already emailed about this credit today.', 409);
    const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(r.supplier_id);
    if (!sup?.email) throw err("Add the supplier's email first.", 409);
    if (!emailEnabled()) throw err('Email is not set up.', 409);
    if (!(await sendCreditFollowup(r, sup, req.user, clientIp(req)))) throw err('The email could not be sent. Try again in a little while.', 502);
    notifyStaff('purchasing');
    res.json({ ok: true, creditRequest: creditRequestView(creditRequestRow(po.id)) });
  }));

  every('supplier order confirm reminders', 60 * 60_000, () => forEachLocation(async () => { if (from9() && (await confirmReminderSweep()).length) notifyStaff('purchasing'); }).catch(() => {}));
  every('supplier credit follow-ups', 60 * 60_000, () => forEachLocation(async () => { if (from9() && (await creditFollowupSweep()).length) notifyStaff('purchasing'); }).catch(() => {}));
}
