// Stuck refunds: refunds sent to Stripe, Square or PayPal (refund_attempts, payments.js) that never got a clear answer.
// A refund is stuck when its attempt is still 'pending' more than REFUND_STALE_MINUTES (2) after it was last sent (the
// server stopped mid-call), or it failed with no clear answer (unsure = 1: no reply, a timeout or a 5xx) and nothing was
// tried for that payment since. Ported to Go in backend/internal/server/refundstuck.go.
// GET /refunds/stuck (owners and managers): { stuck: [{ id, ref, what, amountCents, provider, since, minutes, unsure,
//   error }], count, text }. `what` says what the payment was for, from the payment reference (ref, "stripe:pi_..."):
//   the catering payment it paid ("Catering deposit for <event>", the event's first payment, else "Catering payment
//   for <event>"), the ticket ("Ticket #12 for <event title>"), the booking deposit ("Booking deposit for <date time>"),
//   else the payment's own description, else "Card payment". since = when it was last sent (UTC), minutes = since then.
// POST /refunds/stuck/:id/resolve { outcome: 'refunded' | 'not_refunded', note? } (owners): after checking the provider's
//   dashboard. 'refunded' marks the attempt done and records the refund the way a successful one would have: a catering
//   refund row (how card/PayPal, the note as the reason) when that much of the payment is left to refund, a booking
//   deposit marked refunded; a cancelled ticket needs nothing more. 'not_refunded' marks it failed with a clear answer,
//   so the next try gets a new idempotency key. Audited refund.resolve. While any refund is stuck it shows in Needs you.
import { z } from 'zod';
import { db, audit, localToday } from './db.js';
import { REFUND_STALE_MINUTES } from './payments.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const usd = (c) => `$${(c / 100).toFixed(2)}`;
const PROVIDERS = ['stripe', 'square', 'paypal'];
const STUCK = `((a.status = 'pending' AND a.updated_at < datetime('now', '-${REFUND_STALE_MINUTES} minutes'))
  OR (a.status = 'failed' AND a.unsure = 1 AND a.id = (SELECT MAX(b.id) FROM refund_attempts b WHERE b.ref = a.ref)))`;

/** What the refunded payment was for: { what, kind, ... } with the row to record a confirmed refund on. */
function payFor(ref) {
  const c = db.prepare(`SELECT hp.id, hp.hold_id, hp.amount_cents, h.name, (SELECT MIN(x.id) FROM catering_hold_payments x WHERE x.hold_id = hp.hold_id) first_id
    FROM catering_hold_payments hp JOIN payments p ON p.id = hp.payment_id JOIN catering_holds h ON h.id = hp.hold_id WHERE p.refund_ref = ? ORDER BY hp.id LIMIT 1`).get(ref);
  if (c) return { kind: 'catering', what: `Catering ${c.id === c.first_id ? 'deposit' : 'payment'} for ${c.name}`, row: c };
  const t = db.prepare('SELECT t.id, e.title FROM tickets t JOIN payments p ON p.id = t.payment_id LEFT JOIN events e ON e.id = t.event_id WHERE p.refund_ref = ? ORDER BY t.id LIMIT 1').get(ref);
  if (t) return { kind: 'ticket', what: `Ticket #${t.id}${t.title ? ` for ${t.title}` : ''}`, row: t };
  const b = db.prepare('SELECT id, start_local FROM bookings WHERE deposit_pi = ? ORDER BY id LIMIT 1').get(ref);
  if (b) return { kind: 'booking', what: `Booking deposit for ${b.start_local}`, row: b };
  const p = db.prepare("SELECT descr FROM payments WHERE refund_ref = ? AND descr IS NOT NULL AND descr <> '' ORDER BY id LIMIT 1").get(ref);
  return { kind: 'other', what: p ? p.descr : 'Card payment', row: null };
}

const view = (a) => {
  const prov = String(a.ref).split(':')[0];
  const ms = Date.now() - Date.parse(`${String(a.updated_at).replace(' ', 'T')}Z`);
  return { id: a.id, ref: a.ref, what: payFor(a.ref).what, amountCents: a.amount_cents, provider: PROVIDERS.includes(prov) ? prov : '', since: a.updated_at,
    minutes: Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 60000)) : 0, unsure: a.unsure === 1, error: a.error ?? null };
};

export function refundsStuck() {
  const stuck = db.prepare(`SELECT a.* FROM refund_attempts a WHERE ${STUCK} ORDER BY a.updated_at, a.id`).all().map(view);
  const n = stuck.length;
  const text = !n ? 'No refunds are stuck.'
    : n === 1 ? "1 refund has no clear answer from the card company yet. Check it in the provider's dashboard before trying again."
      : `${n} refunds have no clear answer from the card company yet. Check them in the provider's dashboard before trying again.`;
  return { stuck, count: n, text };
}

export function registerRefundStuck({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  h.refundsStuck = refundsStuck;
  staff.get('/refunds/stuck', requireAuth('manager'), (req, res) => res.json(refundsStuck()));
  staff.post('/refunds/stuck/:id/resolve', requireAuth('owner'), (req, res) => {
    const b = parse(z.object({ outcome: z.enum(['refunded', 'not_refunded']), note: z.string().max(300).default('') }), req.body);
    const id = idParam(req);
    const a = db.prepare('SELECT * FROM refund_attempts WHERE id = ?').get(id);
    if (!a) throw err('Not found', 404);
    if (!db.prepare(`SELECT 1 FROM refund_attempts a WHERE a.id = ? AND ${STUCK}`).get(id)) {
      throw err(a.status === 'pending' ? 'This refund is still going. Wait a couple of minutes.' : 'This refund already has an answer.', 409);
    }
    const note = b.note.trim();
    const pf = payFor(a.ref);
    const prov = String(a.ref).split(':')[0];
    let recorded = false;
    let message;
    db.transaction(() => {
      if (b.outcome === 'not_refunded') {
        db.prepare("UPDATE refund_attempts SET status = 'failed', unsure = 0, error = 'Checked: not refunded', updated_at = datetime('now') WHERE id = ?").run(a.id);
        message = `Marked as not refunded. You can try the ${usd(a.amount_cents)} refund again.`;
        return;
      }
      db.prepare("UPDATE refund_attempts SET status = 'done', error = NULL, updated_at = datetime('now') WHERE id = ?").run(a.id);
      if (pf.kind === 'catering') {
        const done = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) c FROM catering_hold_refunds WHERE payment_id = ?').get(pf.row.id).c;
        if (pf.row.amount_cents - done >= a.amount_cents) {
          db.prepare('INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, reason, how, refunded_on, user_id) VALUES (?,?,?,?,?,?,?)')
            .run(pf.row.hold_id, pf.row.id, a.amount_cents, note || 'Checked with the card company after no clear answer', prov === 'paypal' ? 'paypal' : 'card', localToday(), req.user.id);
          recorded = true;
        }
      } else if (pf.kind === 'booking') {
        recorded = db.prepare("UPDATE bookings SET deposit_status = 'refunded' WHERE id = ? AND deposit_status IN ('paid', 'refund_due')").run(pf.row.id).changes > 0;
      }
      message = recorded ? `Marked as refunded. The ${usd(a.amount_cents)} refund is recorded for ${pf.what}.` : `Marked as refunded. Nothing else to record for ${pf.what}.`;
    })();
    audit(req.user, 'refund.resolve', `${pf.what}: ${usd(a.amount_cents)} ${b.outcome === 'refunded' ? 'refunded' : 'not refunded'}, checked with the card company${note ? `: ${note}` : ''}`, clientIp(req));
    notifyStaff('payments'); if (pf.kind === 'catering') notifyStaff('menu');
    res.json({ ok: true, outcome: b.outcome, recorded, message, ...refundsStuck() });
  });
}
