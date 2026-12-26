// Round 62: ask the supplier for a credit when a delivery came short. Ported to Go in backend/internal/server/pocredit.go.
// - A received order with short lines (received less than ordered, COALESCE(received_qty, qty) < qty: the same rule as
//   the supplier scorecard) can ask for a credit once: POST /purchase-orders/:id/credit-request {note?} (managers).
//   It emails the supplier (kind 'supplier-credit-request', through emailGuest so the sent emails log has it) the
//   missing lines with quantities and prices and the total, and keeps it in po_credit_requests (status open).
//   Refused: 404, 409 "Only a received order can ask for a credit." / "Nothing was short on this order." / "A credit was
//   already asked for on this order." / "Add the supplier's email first." / "Email is not set up.", 400 note over 300
//   characters, 502 when the email could not be sent (nothing kept). Audited po.credit_request.
// - PUT /purchase-orders/:id/credit-request {status: 'credited' | 'declined', amountCents?, note?} (managers): credited
//   needs an amount (left out = the total asked for; 1 to 10,000,000 cents) and makes a supplier credit (the "Supplier
//   credits" on Supplier bills, desk.js: reason 'short', the missing items, this order) that the owner can take off a
//   bill there; declined makes nothing. 404 none asked, 409 "This credit request is already settled.". Audited
//   po.credit_request.credited / .declined.
// - Order answers add creditRequest (null or the view below) and canAskCredit.
// - Round 63: followups / last_followup_on: emails to the supplier while it is open (pofollow.js).
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { poDay } from './poexpect.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS po_credit_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, po_id INTEGER NOT NULL UNIQUE, supplier_id INTEGER, lines TEXT NOT NULL, total_cents INTEGER NOT NULL, note TEXT,
  status TEXT NOT NULL DEFAULT 'open', sent_on TEXT, sent_by INTEGER, sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  credited_cents INTEGER, credit_id INTEGER, resolved_note TEXT, resolved_by INTEGER, resolved_on TEXT, resolved_at TEXT
);`);
  // round 63: follow-ups to the supplier while it is open (pofollow.js)
  const cols = new Set(d.prepare('PRAGMA table_info(po_credit_requests)').all().map((c) => c.name));
  if (!cols.has('followups')) d.exec('ALTER TABLE po_credit_requests ADD COLUMN followups INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('last_followup_on')) d.exec('ALTER TABLE po_credit_requests ADD COLUMN last_followup_on TEXT');
});

/** Round 63: days between follow-ups, and the most the hourly job sends. */
export const CREDIT_FOLLOWUP_DAYS = 7;
export const CREDIT_FOLLOWUP_MAX = 3;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const money = (c) => `$${(c / 100).toFixed(2)}`;

/** The short lines of an order: name, unit, ordered, received, missing, priceCents (per unit), cents. */
export function shortLines(poId) {
  return db.prepare('SELECT l.qty, COALESCE(l.received_qty, l.qty) got, l.cost_cents, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id').all(poId)
    .filter((l) => l.got < l.qty).map((l) => {
      const missing = round(l.qty - l.got);
      return { name: l.name, unit: l.unit, ordered: round(l.qty), received: round(l.got), missing, priceCents: Math.round(l.cost_cents), cents: Math.round(missing * l.cost_cents) };
    });
}

const reqRow = (poId) => db.prepare('SELECT * FROM po_credit_requests WHERE po_id = ?').get(poId);
function view(r) {
  if (!r) return null;
  let lines = [];
  try { lines = JSON.parse(r.lines || '[]'); } catch { lines = []; }
  const text = r.status === 'credited' ? `Credited ${money(r.credited_cents)}${r.resolved_on ? ` on ${poDay(r.resolved_on)}` : ''}`
    : r.status === 'declined' ? `The supplier said no${r.resolved_on ? ` on ${poDay(r.resolved_on)}` : ''}`
      : `Credit of ${money(r.total_cents)} asked for${r.sent_on ? ` on ${poDay(r.sent_on)}` : ''}`;
  // round 63: follow-ups (pofollow.js)
  const n = Number(r.followups) || 0;
  const open = r.status === 'open';
  const lastSent = r.last_followup_on || r.sent_on || null;
  return { id: r.id, status: r.status, totalCents: r.total_cents, lines, note: r.note || null, sentOn: r.sent_on || null, sentAt: r.sent_at,
    creditedCents: r.credited_cents ?? null, creditId: r.credit_id ?? null, resolvedNote: r.resolved_note || null, resolvedOn: r.resolved_on || null, text,
    followups: n, lastFollowupOn: r.last_followup_on || null, followupText: n && r.last_followup_on ? `Follow-up ${n} sent ${poDay(r.last_followup_on)}` : null,
    nextFollowupOn: open && n < CREDIT_FOLLOWUP_MAX && lastSent ? addDays(lastSent, CREDIT_FOLLOWUP_DAYS) : null, canFollowUp: open && lastSent !== localToday() };
}

/** What every order answer adds (back.js poView). */
export function creditRequestFields(po) {
  const r = reqRow(po.id);
  return { creditRequest: view(r), canAskCredit: !r && po.status === 'received' && shortLines(po.id).length > 0 };
}

export function registerPoCredit({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff, wrap } = h;
  const mgr = requireAuth('manager');
  h.creditRequestFields = creditRequestFields;

  staff.post('/purchase-orders/:id/credit-request', mgr, wrap(async (req, res) => {
    const b = parse(z.object({ note: z.string().max(5000).nullable().optional() }), req.body || {});
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(idParam(req));
    if (!po) throw err('Not found', 404);
    if (po.status !== 'received') throw err('Only a received order can ask for a credit.', 409);
    if (reqRow(po.id)) throw err('A credit was already asked for on this order.', 409);
    const lines = shortLines(po.id);
    if (!lines.length) throw err('Nothing was short on this order.', 409);
    const note = String(b.note || '').trim();
    if (note.length > 300) throw err('Keep your note under 300 characters');
    const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(po.supplier_id);
    if (!sup?.email) throw err("Add the supplier's email first.", 409);
    if (!emailEnabled()) throw err('Email is not set up.', 409);
    const total = lines.reduce((a, l) => a + l.cents, 0);
    const s = getSettings();
    const list = lines.map((l) => `${l.name}: ${l.missing} ${l.unit} missing (ordered ${l.ordered}, received ${l.received}) at ${money(l.priceCents)} = ${money(l.cents)}`).join('\n');
    const r = await emailGuest(sup.email, { kind: 'supplier-credit-request', businessName: s.business_name, subject: `Credit for order ${po.id}`,
      message: `Hello ${sup.name},\n\nOrder ${po.id} arrived short:\n${list}\n\nTotal: ${money(total)}${note ? `\n\nNote: ${note}` : ''}\n\nPlease send us a credit for ${money(total)}.\n\nThank you.`,
      link: process.env.PUBLIC_URL || '', accent: s.accent, button: s.business_name }).catch(() => ({ ok: false }));
    if (!r.ok) throw err('The email could not be sent. Try again in a little while.', 502);
    db.prepare('INSERT INTO po_credit_requests (po_id, supplier_id, lines, total_cents, note, sent_on, sent_by) VALUES (?,?,?,?,?,?,?)')
      .run(po.id, po.supplier_id, JSON.stringify(lines), total, note || null, localToday(), req.user.id);
    audit(req.user, 'po.credit_request', `PO ${po.id}: asked ${sup.name} for ${money(total)}`, clientIp(req));
    notifyStaff('purchasing');
    res.json({ ok: true, creditRequest: view(reqRow(po.id)) });
  }));

  staff.put('/purchase-orders/:id/credit-request', mgr, (req, res) => {
    const b = parse(z.object({ status: z.enum(['credited', 'declined']), amountCents: z.number().int().min(1).max(10_000_000).optional(), note: z.string().max(5000).nullable().optional() }), req.body);
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(idParam(req));
    if (!po) throw err('Not found', 404);
    const r = reqRow(po.id);
    if (!r) throw err('No credit was asked for on this order.', 404);
    if (r.status !== 'open') throw err('This credit request is already settled.', 409);
    const note = String(b.note || '').trim();
    if (note.length > 300) throw err('Keep your note under 300 characters');
    const amount = b.status === 'credited' ? (b.amountCents ?? r.total_cents) : null;
    let creditId = null;
    db.transaction(() => {
      if (amount) {
        let lines = [];
        try { lines = JSON.parse(r.lines || '[]'); } catch { lines = []; }
        const items = lines.slice(0, 40).map((l) => ({ name: String(l.name || '').slice(0, 60), qty: l.missing, note: `short on order ${po.id}` }));
        creditId = Number(db.prepare('INSERT INTO supplier_credits (supplier_id, po_id, amount_cents, reason, items, created_by) VALUES (?,?,?,?,?,?)')
          .run(po.supplier_id, po.id, amount, 'short', JSON.stringify(items), req.user.id).lastInsertRowid);
      }
      db.prepare("UPDATE po_credit_requests SET status = ?, credited_cents = ?, credit_id = ?, resolved_note = ?, resolved_by = ?, resolved_on = ?, resolved_at = datetime('now') WHERE id = ?")
        .run(b.status, amount, creditId, note || null, req.user.id, localToday(), r.id);
    })();
    audit(req.user, `po.credit_request.${b.status}`, `PO ${po.id}: ${b.status === 'credited' ? `credited ${money(amount)}` : 'the supplier said no'}`, clientIp(req));
    notifyStaff('purchasing'); if (creditId) notifyStaff('bills');
    res.json({ ok: true, creditId, creditRequest: view(reqRow(po.id)) });
  });
}

export { view as creditRequestView, reqRow as creditRequestRow };
