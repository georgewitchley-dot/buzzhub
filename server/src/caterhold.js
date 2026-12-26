// Catering holds: set ingredients aside for a catering event ("Set aside for this event" on the Scale for catering page).
// A hold has an event name, an event date and an amount per ingredient. While it is active (status 'held' and the event
// is today or later) its amounts are not available: low-stock alerts, automatic reorders, the Purchasing suggestions,
// standing orders up to par and the catering "use what's on hand" all count stock less what is held (heldMap below), and
// Purchasing shows "Held for <event>". A hold can be released, or marked "Used" on or after the event day, which takes
// the amounts off stock the same way a stock adjustment does (h.adjustStock in back.js: move, audit, low check). Holds
// still not acted on 2 days after the event let go on their own (autopilot job "catering holds") and managers are told.
// On the prep day (the event day, or the day before when "Prep the day before" is ticked) the hold shows on that day's
// prep list as its own group "For <event>" (cateringPrep below), and the kitchen ticks its lines off like other prep
// (prep_log kind 'catering'). Released and expired holds drop off the list.
// Money for the event (recorded by hand, or paid online with the pay link below): the price quoted (price_cents) and the payments taken
// (catering_hold_payments: amount, date, how it was paid). The first payment is the deposit. Balance owed = price less
// all payments. A payment can't go over the balance, and the price can't go under what is already paid. Events whose
// day has passed with a balance still owed show in Needs you as "Balance owed for <event>" (h.cateringOwed).
// No deposit yet: an active event (held, today or later) within the next catering_deposit_days days (setting, default 3,
// 0 = off) that has a price but no payment shows in Needs you as "No deposit yet for <event>" (h.cateringNoDeposit), and
// owners and managers get one phone alert per event (autopilot job "catering deposits", deposit_warned_at remembers it).
// Book again: POST /catering-holds/:id/copy makes a new held event on another date with the same ingredients, price
// (no payments) and prep day, named "<name> (again)" unless a name is given. The list says how many times each event
// was booked (timesBooked), counting "<name> (again)" with "<name>".
// Client and paperwork: an event can carry the client's name, email, phone and a note (all optional; set on create,
// carried over by Book again, changed with PUT /catering-holds/:id/client), and whether sales tax (the tax_rate setting,
// worked out like orders: Math.round(price * rate / 100)) is added on top of the price (add_tax, off unless ticked, so
// events made before this keep their balances). GET /catering-holds/:id/invoice gives everything for a printable quote
// or invoice (number "C-<id>"; kind "quote" until a payment is in, "invoice" once one is, "paid" when nothing is owed),
// and POST /catering-holds/:id/invoice/email sends it to the client through the guest email helper.
// Book again reminder: catering_repeat_days (setting, default 30, 0 = off) days before the one-year anniversary of a
// past event (used or held, not released) that nobody booked again, owners and managers get one phone alert per event
// (autopilot job "catering repeats", repeat_warned_at remembers it). The list shows those anniversaries (repeats).
// Calendar feed: the owner can turn on a secret link (catering_feed, one row; GET/POST/DELETE /catering-holds/feed, owners
// only, audited) that a phone calendar subscribes to: GET /cal/catering/<token>.ics lists held and used events from 30 days
// ago on, as all-day events (events have no time) with the money left to collect in the title and the client and prep
// day in the notes. Making a new link stops the old one. The output only changes when the events change (DTSTAMP is the
// event's created time), so both servers give the same file.
// Pay online: when online payments are set up (payments.js h.onlinePayEnabled), the quote or invoice carries a link
// /cpay/<pay_token> (made the first time it is needed). Opening it makes a payment (kind 'catering') for the deposit while
// nothing is paid, else the balance, and goes on to the shared pay page. When it is paid, h.payHooks.catering records it as
// a catering payment (method 'card', or the app the client used), once per payment row (payment_id), audited.
// Catering on the prep list: cateringNeeds(date) adds up what the events prepped that day need per ingredient, against
// stock on hand less what other events set aside (shortfalls flagged); it rides along with the kitchen prep list
// (GET /prep in house.js) and the Prep list part of the Scale for catering page.
// Service charge and suggested gratuity: an event can carry a service charge (service_pct, 0-30, decimals ok; new events
// start from the catering_service_pct setting, default 0) and a suggested gratuity (tip_pct, 0-30, 0 = not shown). The
// service charge is worked out on the price like the auto-gratuity on orders (counter.js: a percent of the amount before
// tax, rounded to the cent) and, like it, sales tax is not charged on it. It is part of the total owed: total = price +
// service charge + sales tax, so the deposit, balance, pay link, invoice, calendar feed and the payment and price checks
// all use it. The suggested gratuity is only text on the quote and invoice ("Suggested gratuity 15%: $X", worked out on
// the price) and is not owed. Both are set on create, carried over by Book again and changed with PUT /client.
// An online payment that comes in for an event that is no longer booked (released or let go), or that pays more than was
// owed, is still recorded on the event (the money was taken), and owners are told to refund it or book the event again.
// Sales tax on the service charge: with the catering_service_taxed setting on (default off), sales tax is worked out on
// price + service charge instead of on the price alone (taxOn below), so every place that uses the total (deposit,
// balance, pay link, invoice, calendar feed, the payment, price and client checks) follows. The invoice then says
// "Sales tax (on food and service charge)" (taxLabel).
// Refunds (owners only): POST /catering-holds/:id/payments/:paymentId/refund gives back all or part of one recorded
// payment, with a reason. A payment that came in through the pay link (payment_id set) and has a card processor reference
// (payments.refund_ref "stripe:..." / "square:..." / "paypal:...") is refunded at that processor with the same refund
// helper orders and tickets use (h.refundRef in payments.js); when that processor isn't set up the answer is 503 "Card
// payments are not set up." and nothing is recorded. Any other payment (cash, check, Cash App...) is only recorded and
// the owner is told to give the money back by hand. Refunds are their own rows (catering_hold_refunds) rather than
// negative payments, so the first payment stays the deposit and a payment's refunds can be checked against it: a refund
// can't be more than what is left of that payment (409). Paid = payments less refunds; the invoice lists the refunds.
// A payment with a refund can't be removed. Only one refund of a payment runs at a time: a second one while the first is
// waiting for the processor gets 409 "A refund for this payment is already in progress." (refundClaim in payments.js,
// which also gives the processor a stable idempotency key per attempt).
// Accepting the quote online: the quote carries a link /quote/<quote_token> (made the first time, for a booked event with
// a price) to the client's quote page (GET /api/catering-quote/:token). The client types their full name and ticks "I
// agree to the quote and its terms" (POST /api/catering-quote/:token/accept): accepted_at, accepted_name,
// accepted_total_cents and the client's IP are kept on the event (the latest), and every acceptance in
// catering_quote_accepts (history, so an earlier acceptance of a different total is never lost); audited
// (catering.accept), owners told (push tag cat-accept-<id>). It can be accepted once; if the total changes afterwards the
// event shows "Changed since accepted" (accepted.changed) and the client can accept the new total. With the
// catering_require_accept setting on (default off), the /cpay pay link sends the client to the quote page to accept the
// current total first.
// Quote expiry (round 57): a quote is valid for catering_quote_valid_days (setting, default 14, 0 = never expires) days
// from the day it was first sent (quote_sent_on: the day its quote page link was first made), unless the manager set
// their own date (quote_valid_until, PUT /catering-holds/:id/quote-valid) or renewed it (POST /catering-holds/:id/quote-renew:
// today + the setting's days, audited catering.quote_renew). After that day the quote page says it has expired and to
// contact the business, and accepting it is refused (410). Accepted quotes never expire. The event and the invoice show
// quoteValidUntil and quoteExpired. The follow-up email for quotes nobody accepted is in catfollow.js.
// Guests (round 60): an event can carry how many guests it is for (guests, optional, 1-10000; set on create, carried over
// by Book again unless the copy sends its own, changed or cleared with null by PUT /client). The event, the invoice and
// the quote page add guests and perGuestCents (the total divided by the guests, rounded to the cent; null without guests
// or a price); the invoice and the quote page also guestsText ("For 60 guests · about $18.50 a guest"), which the quote
// email puts above the price. The calendar feed notes say "Guests: 60". The quote page's "What changed" compares it too
// (quoteseen.js). Clients asking for a change from the quote page: caterreq.js.
// Round 61: dietary needs on the event (caterdiet.js: set on create, PUT /client and Book again; on the event, invoice,
// quote page, quote email, calendar notes and kitchen prep groups) and the one "your quote ends soon" email (catexpiry.js;
// quoteExpiryRemindedOn on the event).
// Round 64: cancelling an event under the catering cancellation policy (catercancel.js). POST /catering-holds/:id/cancel
// {reason?} (managers) does what release does (status 'released', ingredients free again, so the pay link stops and a
// late online payment is flagged for a refund) and also works out the deposit paid, what the policy keeps and what is to
// be refunded, and records them on the event (cancelled_on, cancel_reason, cancel_days_before, cancel_keep_pct,
// cancel_kept_cents, cancel_refund_cents; audited catering.cancel). Nothing is refunded automatically: the owner gives
// the money back with the refund on each payment. The event, its invoice and the quote page show
// "Cancelled Mar 3: $200.00 kept, $300.00 to refund" (cancelled.text; "refunded" once the refunds are in), and the
// invoice and quote page the policy text (cancelPolicyText, null without a policy).
import crypto from 'node:crypto';
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation, currentSlug } from './db.js';
import { pushToUsers, emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { stripeEnabled } from './commerce.js';
import { squareEnabled, paypalEnabled } from './payments.js';
import { quoteSeen, quoteAcceptedSeen, quoteViewOf } from './quoteseen.js';
import { userFromToken, SESSION_COOKIE } from './security.js';
import { dietOf, dietJson, dietField, dietCheck, dietView, dietText } from './caterdiet.js';
import { allergyView, allergyPrep, dishField, saveDishes, copyDishes } from './caterallergy.js';
import { cancelRules, policyText, cancelSplit, cancelledText, daysUntil } from './catercancel.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS catering_holds (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, event_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'held',
    user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT, done_by INTEGER);
  CREATE INDEX IF NOT EXISTS idx_catering_holds_status ON catering_holds (status, event_date);
  CREATE TABLE IF NOT EXISTS catering_hold_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, ingredient_id INTEGER NOT NULL, name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'each', qty REAL NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_catering_hold_lines ON catering_hold_lines (hold_id);`);
  // "Prep the day before": the hold's ingredients show on the prep list the day before the event instead of on the day.
  if (!d.prepare('PRAGMA table_info(catering_holds)').all().some((c) => c.name === 'prep_day_before')) d.exec('ALTER TABLE catering_holds ADD COLUMN prep_day_before INTEGER NOT NULL DEFAULT 0');
  // The price quoted for the event, and the payments taken against it.
  if (!d.prepare('PRAGMA table_info(catering_holds)').all().some((c) => c.name === 'price_cents')) d.exec('ALTER TABLE catering_holds ADD COLUMN price_cents INTEGER');
  d.exec(`CREATE TABLE IF NOT EXISTS catering_hold_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL, paid_on TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT '', user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_catering_hold_payments ON catering_hold_payments (hold_id);`);
  // When owners and managers were told the event has a price but no deposit yet (once per event).
  if (!d.prepare('PRAGMA table_info(catering_holds)').all().some((c) => c.name === 'deposit_warned_at')) d.exec('ALTER TABLE catering_holds ADD COLUMN deposit_warned_at TEXT');
  // The client (all optional), whether sales tax is added on top of the price, and when the "book again" reminder went out.
  const cols = new Set(d.prepare('PRAGMA table_info(catering_holds)').all().map((c) => c.name));
  for (const [c, def] of [['client_name', "TEXT NOT NULL DEFAULT ''"], ['client_email', "TEXT NOT NULL DEFAULT ''"], ['client_phone', "TEXT NOT NULL DEFAULT ''"],
    ['client_note', "TEXT NOT NULL DEFAULT ''"], ['add_tax', 'INTEGER NOT NULL DEFAULT 0'], ['repeat_warned_at', 'TEXT'], ['pay_token', 'TEXT'],
    ['service_pct', 'REAL NOT NULL DEFAULT 0'], ['tip_pct', 'REAL NOT NULL DEFAULT 0'],
    // the client's quote page and the latest time the client accepted the quote online (all of them in catering_quote_accepts)
    ['quote_token', 'TEXT'], ['accepted_at', 'TEXT'], ['accepted_name', 'TEXT'], ['accepted_total_cents', 'INTEGER'], ['accepted_ip', 'TEXT'],
    // round 57: the day the quote was first sent, the manager's own valid-until date, and the one follow-up email (catfollow.js)
    ['quote_sent_on', 'TEXT'], ['quote_valid_until', 'TEXT'], ['quote_followup_at', 'TEXT'], ['quote_followup_emailed', 'INTEGER NOT NULL DEFAULT 0'],
    // round 60: how many guests the event is for (optional)
    ['guests', 'INTEGER'],
    // round 61: dietary needs (JSON, caterdiet.js) and the one quote expiry reminder (catexpiry.js)
    ['dietary', 'TEXT'], ['quote_expiry_reminded_at', 'TEXT'], ['quote_expiry_reminded_on', 'TEXT'], ['quote_expiry_reminded_for', 'TEXT'],
    // round 62: who marked the allergy warnings checked, when, and for which dishes and dietary needs (caterallergy.js)
    ['allergy_checked_at', 'TEXT'], ['allergy_checked_by', 'INTEGER'], ['allergy_checked_for', 'TEXT'],
    // round 64: cancelled under the cancellation policy (catercancel.js)
    ['cancelled_on', 'TEXT'], ['cancel_reason', 'TEXT'], ['cancel_days_before', 'INTEGER'], ['cancel_keep_pct', 'INTEGER'], ['cancel_kept_cents', 'INTEGER'], ['cancel_refund_cents', 'INTEGER']]) {
    if (!cols.has(c)) {
      d.exec(`ALTER TABLE catering_holds ADD COLUMN ${c} ${def}`);
      // quotes sent before this count from the day the event was made
      if (c === 'quote_sent_on') d.exec('UPDATE catering_holds SET quote_sent_on = substr(created_at, 1, 10) WHERE quote_token IS NOT NULL');
    }
  }
  d.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_catering_holds_quote_token ON catering_holds (quote_token);
  CREATE TABLE IF NOT EXISTS catering_quote_accepts (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, name TEXT NOT NULL, total_cents INTEGER NOT NULL,
    ip TEXT, accepted_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_catering_quote_accepts ON catering_quote_accepts (hold_id, id);`);
  // The online payment (payments.id) a catering payment came from, so one online payment is recorded once.
  if (!d.prepare('PRAGMA table_info(catering_hold_payments)').all().some((c) => c.name === 'payment_id')) d.exec('ALTER TABLE catering_hold_payments ADD COLUMN payment_id INTEGER');
  // The secret calendar feed link (one row).
  d.exec("CREATE TABLE IF NOT EXISTS catering_feed (id INTEGER PRIMARY KEY, token TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  // Money given back on a recorded payment (all or part, with a reason): 'card' / 'paypal' when the processor refunded it, 'manual' when given back by hand.
  d.exec(`CREATE TABLE IF NOT EXISTS catering_hold_refunds (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, payment_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '', how TEXT NOT NULL DEFAULT 'manual', refunded_on TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_catering_hold_refunds ON catering_hold_refunds (hold_id);`);
});

/** Holds still not marked used or released this many days after the event let go on their own. */
export const HOLD_RELEASE_DAYS = 2;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r2 = (x) => Math.round(x * 100) / 100;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const validDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
const usd = (c) => `$${(c / 100).toFixed(2)}`;
/** "Wedding lunch (again)" -> "Wedding lunch": copies count with the event they came from. */
const baseName = (n) => (n.endsWith(' (again)') ? n.slice(0, -8) : n);
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);

/** What active holds set aside, per ingredient: Map(ingredientId -> { qty, holds: [{ holdId, name, eventDate, qty }] }).
 * Active: not released or used, and the event is today or later. exceptHoldId leaves one hold out (the event being planned). */
export function heldMap(exceptHoldId = null) {
  const rows = db.prepare(`SELECT l.ingredient_id, l.qty, h.id hold_id, h.name, h.event_date FROM catering_hold_lines l JOIN catering_holds h ON h.id = l.hold_id
    WHERE h.status = 'held' AND h.event_date >= ? ORDER BY h.event_date, h.id, l.id`).all(localToday());
  const m = new Map();
  for (const r of rows) {
    if (exceptHoldId !== null && r.hold_id === exceptHoldId) continue;
    const e = m.get(r.ingredient_id) || { qty: 0, holds: [] };
    e.qty += r.qty; e.holds.push({ holdId: r.hold_id, name: r.name, eventDate: r.event_date, qty: r2(r.qty) });
    m.set(r.ingredient_id, e);
  }
  return m;
}
/** The catering groups on one day's prep list: holds still held (or already marked used) whose prep day is that date.
 * Each line says who ticked it off that day on any kitchen screen (doneBy). */
export function cateringPrep(date) {
  const holds = db.prepare(`SELECT * FROM catering_holds WHERE status IN ('held','used') AND ((prep_day_before = 0 AND event_date = ?) OR (prep_day_before = 1 AND event_date = ?))
    ORDER BY event_date, id`).all(date, addDays(date, 1));
  return holds.map((x) => ({ holdId: x.id, name: x.name, title: `For ${x.name}`, eventDate: x.event_date, dayBefore: x.event_date !== date, ...dietView(x), ...allergyPrep(x),
    lines: db.prepare(`SELECT l.id, l.ingredient_id, l.name, l.unit, l.qty, (SELECT p.by_label FROM prep_log p WHERE p.kind = 'catering' AND p.ref_id = l.id AND p.day = ? ORDER BY p.id LIMIT 1) done_by
      FROM catering_hold_lines l WHERE l.hold_id = ? ORDER BY l.id`).all(date, x.id)
      .map((l) => ({ id: l.id, ingredientId: l.ingredient_id, name: l.name, unit: l.unit, qty: r2(l.qty), doneBy: l.done_by || null })) }));
}

/** How much of one ingredient active holds set aside. */
export const heldQty = (ingredientId) => heldMap().get(ingredientId)?.qty || 0;

/** The sales tax rate used for orders (percent), 0 when it isn't a number. */
function taxRate() {
  const n = Number(getSettings().tax_rate);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/** Whether sales tax also goes on the service charge (catering_service_taxed setting, off by default). */
const serviceTaxed = () => getSettings().catering_service_taxed === '1';
/** Sales tax on a price, worked out like orders do: on the price, plus the service charge when serviceTaxed(). */
// rate: the tax rate to use (the sales tax report passes the rate in effect on the event day; everything else uses today's)
const taxOn = (h, price, rate = taxRate()) => (h.add_tax === 1 && price && rate > 0 ? Math.round(((price + (serviceTaxed() ? serviceOn(h, price) : 0)) * rate) / 100) : 0);
/** A percent column (service charge, suggested gratuity) as a number, 0 when unset. */
const pctOf = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
/** The service charge on a price, worked out like the auto-gratuity on orders (no sales tax on it). */
const serviceOn = (h, price) => (price && pctOf(h.service_pct) > 0 ? Math.round((price * pctOf(h.service_pct)) / 100) : 0);
/** The suggested gratuity on a price (only shown, never owed). */
const tipOn = (h, price) => (price && pctOf(h.tip_pct) > 0 ? Math.round((price * pctOf(h.tip_pct)) / 100) : 0);
/** What the event costs in all: price + service charge + sales tax (null without a price). */
const totalOf = (h, price) => (price === null || price === undefined ? null : price + serviceOn(h, price) + taxOn(h, price));
/** Round 60: the guest count (null when not set) and what the total comes to a guest, rounded to the cent (null without
 * guests or a price). */
export const guestsOf = (h, total) => {
  const g = Number.isInteger(h.guests) && h.guests > 0 ? h.guests : null;
  return { guests: g, perGuestCents: g && total !== null && total !== undefined ? Math.round(total / g) : null };
};
/** "For 60 guests · about $18.50 a guest" ("For 60 guests" without a price), null without guests. */
export const guestsText = (g) => (g.guests ? `For ${g.guests} guest${g.guests === 1 ? '' : 's'}${g.perGuestCents !== null ? ` · about ${usd(g.perGuestCents)} a guest` : ''}` : null);
/** The guest count sent with a create, a copy or PUT /client: undefined when left out, null to clear it, else 1 to 10000. */
function guestsField(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!Number.isInteger(v) || v < 1 || v > 10000) throw err('Give the number of guests as a whole number from 1 to 10000');
  return v;
}
/** The service charge new events start with, from the catering_service_pct setting (0 when unset or out of range). */
function defaultServicePct() {
  const n = Number(getSettings().catering_service_pct ?? 0);
  return Number.isFinite(n) && n >= 0 && n <= 30 ? r2(n) : 0;
}
/** A service charge or suggested gratuity percent sent by the client: 0 to 30, kept to 2 decimals. */
function pctField(v, what) {
  if (v === undefined) return undefined;
  if (!(v >= 0 && v <= 30)) throw err(`Keep the ${what} between 0% and 30%`);
  return r2(v);
}
/** The amount sales tax is worked on (the price, plus the service charge when taxed) and the tax, for the sales tax report.
 * rate: the tax rate in effect on the event day (default today's rate, as the invoice shows). */
export function cateringTaxOf(h, rate = taxRate()) {
  const price = h.price_cents ?? null;
  const tax = taxOn(h, price, rate);
  return { taxableCents: tax ? price + (serviceTaxed() ? serviceOn(h, price) : 0) : 0, taxCents: tax };
}
/** The price, service charge and sales tax (when added), payments (first one is the deposit) and balance owed of one hold. */
function holdMoney(h) {
  const pays = db.prepare('SELECT * FROM catering_hold_payments WHERE hold_id = ? ORDER BY paid_on, id').all(h.id);
  const refs = db.prepare('SELECT * FROM catering_hold_refunds WHERE hold_id = ? ORDER BY id').all(h.id);
  const refunded = refs.reduce((a, r) => a + r.amount_cents, 0);
  const refundedOf = (pid) => refs.filter((r) => r.payment_id === pid).reduce((a, r) => a + r.amount_cents, 0);
  const paid = pays.reduce((a, p) => a + p.amount_cents, 0) - refunded;
  const price = h.price_cents === null || h.price_cents === undefined ? null : h.price_cents;
  const tax = taxOn(h, price);
  const total = totalOf(h, price);
  const svc = serviceOn(h, price);
  return { priceCents: price, addTax: h.add_tax === 1, taxCents: tax, servicePct: pctOf(h.service_pct), serviceCents: svc, taxOnService: tax > 0 && svc > 0 && serviceTaxed(),
    tipPct: pctOf(h.tip_pct), tipCents: tipOn(h, price), totalCents: total,
    depositCents: pays.length ? pays[0].amount_cents : 0, paidCents: paid, refundedCents: refunded, owedCents: price === null ? null : total - paid,
    payments: pays.map((p, i) => ({ id: p.id, amountCents: p.amount_cents, paidOn: p.paid_on, method: p.method, deposit: i === 0, by: nameOf(p.user_id),
      online: Boolean(p.payment_id), refundedCents: refundedOf(p.id) })),
    refunds: refs.map((r) => ({ id: r.id, paymentId: r.payment_id, amountCents: r.amount_cents, reason: r.reason, how: r.how, refundedOn: r.refunded_on, by: nameOf(r.user_id) })) };
}
/** Events whose day has passed with a balance still owed, oldest first. */
export function cateringOwed(today = localToday()) {
  return db.prepare('SELECT * FROM catering_holds WHERE price_cents IS NOT NULL AND event_date < ? ORDER BY event_date, id').all(today)
    .map((h) => ({ id: h.id, name: h.name, eventDate: h.event_date, owedCents: holdMoney(h).owedCents })).filter((x) => x.owedCents > 0);
}

/** How many days before an event to warn that no deposit is in yet (0 = off). */
export function depositDays() {
  const n = Number(getSettings().catering_deposit_days ?? 3);
  return Number.isInteger(n) && n >= 0 ? n : 3;
}
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Saturday, Dec 26" */
export const dayLabel = (d) => `${DOW[new Date(`${d}T12:00:00Z`).getUTCDay()]}, ${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** Active events within the next depositDays() days that have a price but no payment yet, soonest first. */
export function cateringNoDeposit(today = localToday()) {
  const n = depositDays();
  if (!n) return [];
  return db.prepare(`SELECT * FROM catering_holds h WHERE h.status = 'held' AND h.event_date >= ? AND h.event_date <= ? AND h.price_cents IS NOT NULL AND h.price_cents > 0
    AND NOT EXISTS (SELECT 1 FROM catering_hold_payments p WHERE p.hold_id = h.id) ORDER BY h.event_date, h.id`).all(today, addDays(today, n))
    .map((h) => ({ id: h.id, name: h.name, eventDate: h.event_date, priceCents: h.price_cents, warnedAt: h.deposit_warned_at || null }));
}
/** Tells owners and managers, once per event, that an event coming up has a price but no deposit yet. Returns how many. */
export function depositSweep() {
  const due = cateringNoDeposit().filter((x) => !x.warnedAt);
  const biz = getSettings().business_name;
  for (const x of due) {
    db.prepare("UPDATE catering_holds SET deposit_warned_at = datetime('now') WHERE id = ?").run(x.id);
    audit(null, 'catering.no_deposit', `${x.name} (${x.eventDate}): ${usd(x.priceCents)} quoted`, null);
    pushToUsers(['manager', 'owner'], { title: `${biz}: no deposit yet`, body: `No deposit yet for ${x.name} on ${dayLabel(x.eventDate)}: ${usd(x.priceCents)} quoted. Record it on the Scale for catering page.`,
      tag: `catering-deposit-${x.id}`, url: '/catering-scale' }).catch(() => {});
  }
  return due.length;
}

/** Round 64: the cancellation recorded on an event (null if it was not cancelled). */
function cancelView(h, money) {
  if (!h.cancelled_on) return null;
  const kept = h.cancel_kept_cents ?? 0; const refund = h.cancel_refund_cents ?? 0;
  const left = Math.max(0, Math.min(refund, money.paidCents - kept));
  return { on: h.cancelled_on, reason: h.cancel_reason || '', daysBefore: h.cancel_days_before, keepPct: h.cancel_keep_pct, keptCents: kept, refundCents: refund,
    refundLeftCents: left, text: cancelledText(h.cancelled_on, kept, refund, left) };
}
function holdView(h, today = localToday()) {
  const lines = db.prepare('SELECT l.*, g.stock, g.active FROM catering_hold_lines l LEFT JOIN ingredients g ON g.id = l.ingredient_id WHERE l.hold_id = ? ORDER BY l.id').all(h.id);
  const held = h.status === 'held';
  const money = holdMoney(h); const n = depositDays();
  return { id: h.id, name: h.name, eventDate: h.event_date, status: h.status, active: held && h.event_date >= today, canUse: held && today >= h.event_date,
    releaseOn: addDays(h.event_date, HOLD_RELEASE_DAYS),
    prepDayBefore: h.prep_day_before === 1, prepOn: h.prep_day_before === 1 ? addDays(h.event_date, -1) : h.event_date, by: nameOf(h.user_id), createdAt: h.created_at, doneAt: h.done_at || null, doneBy: nameOf(h.done_by),
    lines: lines.map((l) => ({ ingredientId: l.ingredient_id, name: l.name, unit: l.unit, qty: r2(l.qty), tracked: l.stock !== null && l.stock !== undefined && l.active === 1,
      stock: l.stock === null || l.stock === undefined ? null : r2(l.stock) })), ...money,
    noDeposit: held && n > 0 && h.event_date >= today && h.event_date <= addDays(today, n) && money.priceCents !== null && money.priceCents > 0 && money.payments.length === 0,
    depositWarnedAt: h.deposit_warned_at || null,
    clientName: h.client_name || '', clientEmail: h.client_email || '', clientPhone: h.client_phone || '', clientNote: h.client_note || '', repeatWarnedAt: h.repeat_warned_at || null,
    accepted: acceptedOf(h, money.totalCents), ...quoteTermsView(h, today), ...guestsOf(h, money.totalCents), ...dietView(h), ...allergyView(h, today), ...expiryReminderView(h, today),
    requestsOpen: db.prepare('SELECT COUNT(*) n FROM catering_quote_requests WHERE hold_id = ? AND replied_at IS NULL').get(h.id).n,
    quoteFollowupAt: h.quote_followup_at || null, quoteFollowupEmailed: h.quote_followup_emailed === 1, ...quoteViewOf(h.id), cancelled: cancelView(h, money) };
}
/** How many days a quote stays valid after it was sent (0 = never expires). */
export function quoteValidDays() {
  const n = Number(getSettings().catering_quote_valid_days ?? 14);
  return Number.isInteger(n) && n >= 0 ? n : 14;
}
/** Until when the quote can be accepted (null: no end), and whether that day has passed. Accepted quotes never expire. */
export function quoteTerms(h, today = localToday()) {
  const n = quoteValidDays();
  const until = h.quote_valid_until || (h.quote_sent_on && n > 0 ? addDays(h.quote_sent_on, n) : null);
  return { sentOn: h.quote_sent_on || null, validUntil: until, validSet: Boolean(h.quote_valid_until), expired: !h.accepted_at && until !== null && today > until };
}
const quoteTermsView = (h, today) => {
  const t = quoteTerms(h, today);
  return { quoteSentOn: t.sentOn, quoteValidUntil: t.validUntil, quoteValidSet: t.validSet, quoteExpired: t.expired };
};
/** Round 61 (catexpiry.js): the day the "your quote ends soon" email went out, while it still counts (it was sent for
 * the quote's current end day; changing the end day starts over). */
export const expiryReminderView = (h, today = localToday()) => {
  const until = quoteTerms(h, today).validUntil;
  return { quoteExpiryRemindedOn: h.quote_expiry_reminded_for && h.quote_expiry_reminded_for === until ? h.quote_expiry_reminded_on || null : null };
};
/** The latest time the client accepted the quote online, and whether the total changed since (null if never). */
function acceptedOf(h, total) {
  if (!h.accepted_at) return null;
  return { name: h.accepted_name || '', at: h.accepted_at, totalCents: h.accepted_total_cents, changed: total !== h.accepted_total_cents,
    times: db.prepare('SELECT COUNT(*) n FROM catering_quote_accepts WHERE hold_id = ?').get(h.id).n };
}
/** Whether the catering pay link asks the client to accept the quote first (setting, default off). */
const requireAccept = () => getSettings().catering_require_accept === '1';

/** The client fields sent with a create, a copy or PUT /client, checked and trimmed. Missing fields are left out. */
const clientShape = { clientName: z.string().max(500).optional(), clientEmail: z.string().max(500).optional(), clientPhone: z.string().max(500).optional(), clientNote: z.string().max(2000).optional() };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function clientFields(b) {
  const out = {};
  const take = (k, col, max, what) => {
    if (b[k] === undefined) return;
    const v = b[k].trim();
    if (v.length > max) throw err(`Keep the client's ${what} under ${max} characters`);
    out[col] = v;
  };
  take('clientName', 'client_name', 80, 'name');
  take('clientEmail', 'client_email', 120, 'email');
  take('clientPhone', 'client_phone', 30, 'phone number');
  take('clientNote', 'client_note', 500, 'note');
  if (out.client_email && !EMAIL_RE.test(out.client_email)) throw err("That email address doesn't look right");
  if (out.client_phone && !/^[0-9+()\-.\s]*$/.test(out.client_phone)) throw err('Use only numbers, spaces and + ( ) - . in the phone number');
  return out;
}

/** "2025-01-20" -> "2026-01-20" (Feb 29 -> Feb 28). */
const nextYear = (d) => { const y = `${Number(d.slice(0, 4)) + 1}${d.slice(4)}`; return y.endsWith('-02-29') ? `${y.slice(0, 8)}28` : y; };
/** How many days before the one-year mark to suggest booking again (0 = off). */
export function repeatDays() {
  const n = Number(getSettings().catering_repeat_days ?? 30);
  return Number.isInteger(n) && n >= 0 ? n : 30;
}
/** Past events (used or still held, not released) whose one-year mark is today or within repeatDays() days, that
 * nobody booked again (no other event with the same name, "(again)" ignored, on or after 30 days ago), soonest first. */
export function cateringRepeats(today = localToday()) {
  const n = repeatDays();
  if (!n) return [];
  const later = new Set(db.prepare("SELECT name FROM catering_holds WHERE status <> 'released' AND event_date >= ?").all(addDays(today, -30)).map((r) => baseName(r.name)));
  return db.prepare("SELECT * FROM catering_holds WHERE status IN ('used','held') AND event_date < ? AND event_date >= ? ORDER BY event_date, id").all(today, addDays(today, -370))
    .map((h) => ({ h, on: nextYear(h.event_date) }))
    .filter((x) => x.on >= today && x.on <= addDays(today, n) && !later.has(baseName(x.h.name)))
    .sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.h.id - b.h.id))
    .map(({ h, on }) => ({ id: h.id, name: h.name, eventDate: h.event_date, yearOn: on, clientName: h.client_name || '', clientEmail: h.client_email || '',
      clientPhone: h.client_phone || '', priceCents: h.price_cents ?? null, remindedAt: h.repeat_warned_at || null }));
}
/** "Smith wedding was on Jan 20 last year. Ask Ann Sample if they want to book again: ann@example.com" */
export function repeatText(x) {
  const contact = x.clientEmail || x.clientPhone;
  return `${x.name} was on ${MON[Number(x.eventDate.slice(5, 7)) - 1]} ${Number(x.eventDate.slice(8, 10))} last year. Ask ${x.clientName || 'the client'} if they want to book again${contact ? `: ${contact}` : '.'}`;
}
/** Tells owners and managers, once per event, that a past event's one-year mark is coming up. Returns how many. */
export function repeatSweep() {
  const due = cateringRepeats().filter((x) => !x.remindedAt);
  const biz = getSettings().business_name;
  for (const x of due) {
    db.prepare("UPDATE catering_holds SET repeat_warned_at = datetime('now') WHERE id = ?").run(x.id);
    audit(null, 'catering.repeat_reminder', `${x.name} (${x.eventDate}): a year on ${x.yearOn}`, null);
    pushToUsers(['manager', 'owner'], { title: `${biz}: book again?`, body: repeatText(x), tag: `catering-repeat-${x.id}`, url: '/catering-scale' }).catch(() => {});
  }
  return due.length;
}

/** How much deposit to ask for (percent of the total), from the catering deposit setting. */
function depositPct() {
  const v = String(getSettings().catering_deposit_pct ?? '').trim();
  const n = Number(v);
  return v === '' || !Number.isFinite(n) ? 50 : Math.min(100, Math.max(0, n));
}
/** What the online pay link asks for: the deposit while nothing is paid (when a deposit is asked for), else the balance. */
function payDue(h) {
  const m = holdMoney(h);
  const total = m.totalCents ?? 0;
  const balance = total - m.paidCents;
  if (!['held', 'used'].includes(h.status) || m.priceCents === null || balance <= 0) return { part: null, cents: 0 };
  const dep = !m.payments.length ? Math.round((total * depositPct()) / 100) : 0;
  return dep > 0 && dep < balance ? { part: 'deposit', cents: dep } : { part: 'balance', cents: balance };
}
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);
/** The event's online pay link (made the first time), or null when online payments aren't set up or nothing is owed. */
function payLink(h, hh, base) {
  if (!base || !hh.onlinePayEnabled?.() || !payDue(h).cents) return null;
  let t = h.pay_token;
  if (!t) {
    t = crypto.randomBytes(18).toString('base64url');
    db.prepare('UPDATE catering_holds SET pay_token = ? WHERE id = ?').run(t, h.id);
  }
  return `${base}/cpay/${t}${locQ()}`;
}

/** Everything for a printable quote or invoice for one event. With hh and base, also the online pay link. */
function invoiceView(h, hh = null, base = '') {
  const s = getSettings(); const today = localToday();
  const m = holdMoney(h); const n = depositDays();
  const total = m.totalCents ?? 0;
  const balance = total - m.paidCents;
  const kind = !m.payments.length ? 'quote' : balance <= 0 ? 'paid' : 'invoice';
  const pct = depositPct();
  const dueOn = n > 0 ? addDays(h.event_date, -n) : h.event_date;
  return { kind, number: `C-${h.id}`, issuedOn: today,
    business: { name: s.business_name || '', address: s.business_address || '', phone: s.business_phone || '' },
    event: { id: h.id, name: h.name, eventDate: h.event_date, day: dayLabel(h.event_date), status: h.status },
    client: { name: h.client_name || '', email: h.client_email || '', phone: h.client_phone || '', note: h.client_note || '' },
    hasPrice: m.priceCents !== null,
    lines: m.priceCents === null ? [] : [{ label: `Catering for ${h.name}, ${dayLabel(h.event_date)}`, amountCents: m.priceCents }],
    subtotalCents: m.priceCents ?? 0, addTax: m.addTax, taxRate: m.addTax ? taxRate() : 0, taxCents: m.taxCents, taxOnService: m.taxOnService,
    taxLabel: m.taxOnService ? 'Sales tax (on food and service charge)' : `Sales tax (${m.addTax ? taxRate() : 0}%)`,
    servicePct: m.servicePct, serviceCents: m.serviceCents, totalCents: total,
    tipPct: m.tipPct, tipCents: m.tipCents, tipText: m.tipCents > 0 ? `Suggested gratuity ${m.tipPct}%: ${usd(m.tipCents)}` : null,
    payments: m.payments.map((p) => ({ amountCents: p.amountCents, paidOn: p.paidOn, method: p.method, deposit: p.deposit })),
    refunds: m.refunds.map((r) => ({ amountCents: r.amountCents, refundedOn: r.refundedOn, reason: r.reason, how: r.how })), refundedCents: m.refundedCents,
    paidCents: m.paidCents,
    deposit: { pct, dueCents: !m.payments.length && total > 0 ? Math.round((total * pct) / 100) : 0, dueOn, paidCents: m.depositCents },
    balanceCents: balance, emailEnabled: emailEnabled(), ...(() => {
      const link = hh ? payLink(h, hh, base) : null; const due = payDue(h);
      return { payLink: link, payPart: link ? due.part : null, payCents: link ? due.cents : 0 };
    })(),
    quoteLink: base ? quoteLink(h, base) : null, accepted: acceptedOf(h, m.totalCents), requireAccept: requireAccept(),
    ...(() => { const g = guestsOf(h, m.totalCents); return { ...g, guestsText: guestsText(g) }; })(), ...dietView(h),
    ...(() => { const t = quoteTerms(h, today); return { quoteValidUntil: t.validUntil, quoteExpired: t.expired }; })(),
    cancelPolicyText: policyText(), cancelled: cancelView(h, m) };
}
/** Whether the client can accept the quote online: a booked event with a price. */
const canQuote = (h) => ['held', 'used'].includes(h.status) && h.price_cents !== null && h.price_cents !== undefined;
/** The client's quote page link /quote/<quote_token> (made the first time, which is the day the quote counts as sent),
 * or null when the event can't be accepted. */
export function quoteLink(h, base) {
  if (!base || !canQuote(h)) return null;
  let t = h.quote_token;
  if (!t) {
    t = crypto.randomBytes(18).toString('base64url');
    const on = h.quote_sent_on || localToday();
    db.prepare('UPDATE catering_holds SET quote_token = ?, quote_sent_on = ? WHERE id = ?').run(t, on, h.id);
    h.quote_token = t; h.quote_sent_on = on;
  }
  return `${base}/quote/${t}${locQ()}`;
}

/* ---------------- calendar feed ---------------- */
/** Text for an .ics property (RFC 5545 3.3.11): backslash, semicolon, comma and new lines escaped. */
export const icsText = (v) => String(v).replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
/** Folds one content line at 75 octets (RFC 5545 3.1), never inside a character. */
export function icsFold(line) {
  if (Buffer.byteLength(line) <= 75) return line;
  const out = []; let cur = ''; let n = 0; let limit = 75;
  for (const ch of line) {
    const k = Buffer.byteLength(ch);
    if (n + k > limit) { out.push(cur); cur = ''; n = 0; limit = 74; }
    cur += ch; n += k;
  }
  out.push(cur);
  return out.join('\r\n ');
}
/** "2026-12-24 10:30:00" -> "20261224T103000Z" */
const icsStamp = (t) => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(t || '')); return m ? `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6]}Z` : '19700101T000000Z'; };
const icsDay = (d) => d.replace(/-/g, '');
/** "Catering: Smith wedding ($300.00 owed)" / "(paid)" / no money part when there is no price. */
export function feedSummary(h, m) {
  if (m.priceCents === null) return `Catering: ${h.name}`;
  return `Catering: ${h.name} (${m.owedCents > 0 ? `${usd(m.owedCents)} owed` : 'paid'})`;
}
const fmtQty = (q) => String(r2(q));
/** The notes on one calendar event. */
function feedNotes(h, m) {
  const out = [];
  if (h.client_name) out.push(`Client: ${h.client_name}`);
  if (h.client_phone) out.push(`Phone: ${h.client_phone}`);
  if (h.client_email) out.push(`Email: ${h.client_email}`);
  if (h.guests > 0) out.push(`Guests: ${h.guests}`);
  const diet = dietText(dietOf(h));
  if (diet) out.push(`Dietary needs: ${diet}`);
  out.push(h.prep_day_before === 1 ? `Prep the day before (${dayLabel(addDays(h.event_date, -1))}).` : 'Prep on the day.');
  if (m.priceCents !== null) out.push(`Total ${usd(m.totalCents)}${m.serviceCents ? ` with a ${m.servicePct}% service charge${m.taxOnService ? ', taxed' : ''}` : ''}, paid ${usd(m.paidCents)}, ${m.owedCents > 0 ? `${usd(m.owedCents)} still owed` : 'paid in full'}.`);
  if (h.status === 'used') out.push('Marked used.');
  const lines = db.prepare('SELECT name, unit, qty FROM catering_hold_lines WHERE hold_id = ? ORDER BY id').all(h.id);
  if (lines.length) out.push(`Set aside: ${lines.map((l) => `${fmtQty(l.qty)} ${l.unit} ${l.name}`).join(', ')}`);
  if (h.client_note) out.push(`Note: ${h.client_note}`);
  return out.join('\n');
}
/** The whole .ics file: held and used events from 30 days ago on. */
export function cateringIcs(today = localToday()) {
  const s = getSettings(); const slug = currentSlug();
  const rows = db.prepare("SELECT * FROM catering_holds WHERE status IN ('held','used') AND event_date >= ? ORDER BY event_date, id").all(addDays(today, -30));
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BuzzHub//Catering calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsText(`${s.business_name || 'BuzzHub'} catering`)}`, 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const h of rows) {
    const m = holdMoney(h);
    L.push('BEGIN:VEVENT', `UID:catering-${h.id}-${slug}@buzzhub`, `DTSTAMP:${icsStamp(h.created_at)}`, `DTSTART;VALUE=DATE:${icsDay(h.event_date)}`,
      `DTEND;VALUE=DATE:${icsDay(addDays(h.event_date, 1))}`, `SUMMARY:${icsText(feedSummary(h, m))}`, `DESCRIPTION:${icsText(feedNotes(h, m))}`,
      'STATUS:CONFIRMED', 'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return `${L.map(icsFold).join('\r\n')}\r\n`;
}

/* ---------------- catering on the prep list ---------------- */
const andList = (a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
/** What the catering events prepped on one day need, per ingredient, against stock on hand less what other events set aside. */
export function cateringNeeds(date) {
  const holds = db.prepare(`SELECT * FROM catering_holds WHERE status = 'held' AND ((prep_day_before = 0 AND event_date = ?) OR (prep_day_before = 1 AND event_date = ?))
    ORDER BY event_date, id`).all(date, addDays(date, 1));
  const ids = new Set(holds.map((x) => x.id));
  const other = new Map();
  for (const r of db.prepare(`SELECT l.ingredient_id, l.qty, h.id hold_id FROM catering_hold_lines l JOIN catering_holds h ON h.id = l.hold_id
    WHERE h.status = 'held' AND h.event_date >= ? ORDER BY h.event_date, h.id, l.id`).all(localToday())) {
    if (!ids.has(r.hold_id)) other.set(r.ingredient_id, (other.get(r.ingredient_id) || 0) + r.qty);
  }
  const by = new Map();
  for (const x of holds) {
    for (const l of db.prepare('SELECT * FROM catering_hold_lines WHERE hold_id = ? AND qty > 0 ORDER BY id').all(x.id)) {
      const e = by.get(l.ingredient_id) || { id: l.ingredient_id, name: l.name, unit: l.unit, qty: 0, events: [] };
      e.qty += l.qty; if (!e.events.includes(x.name)) e.events.push(x.name);
      by.set(l.ingredient_id, e);
    }
  }
  const ingredients = [...by.values()].map((e) => {
    const g = db.prepare('SELECT name, stock, active FROM ingredients WHERE id = ?').get(e.id);
    const tracked = Boolean(g) && g.stock !== null && g.active === 1;
    const name = g?.name || e.name; const need = r2(e.qty);
    const head = `${name}: ${fmtQty(need)} ${e.unit} for ${andList(e.events)}.`;
    if (!tracked) return { ingredientId: e.id, name, unit: e.unit, qty: need, events: e.events, tracked: false, onHand: null, setAside: 0, available: null, shortBy: 0, short: false,
      sentence: `${head} Stock isn't counted for this one, so check it by hand.` };
    const o = other.get(e.id) || 0; const avail = g.stock - o; const short = e.qty - avail > 1e-9;
    const shortBy = short ? r2(e.qty - avail) : 0;
    return { ingredientId: e.id, name, unit: e.unit, qty: need, events: e.events, tracked: true, onHand: r2(g.stock), setAside: r2(o), available: r2(avail), shortBy, short,
      sentence: `${head} ${fmtQty(r2(g.stock))} ${e.unit} on hand${o > 0 ? `, ${fmtQty(r2(o))} ${e.unit} of it set aside for other events` : ''}. ${short ? `Short by ${fmtQty(shortBy)} ${e.unit}.` : 'Enough.'}` };
  });
  const shortN = ingredients.filter((g) => g.short).length;
  const unknown = ingredients.some((g) => !g.tracked);
  const events = holds.map((x) => ({ holdId: x.id, name: x.name, eventDate: x.event_date, dayBefore: x.event_date !== date, clientName: x.client_name || '' }));
  const sentence = !holds.length ? `No catering to prep on ${dayLabel(date)}.`
    : `${holds.length} catering event${holds.length === 1 ? '' : 's'} to prep on ${dayLabel(date)}: ${andList(holds.map((x) => (x.event_date !== date ? `${x.name} (the next day)` : x.name)))}. `
      + (shortN ? `${shortN} ingredient${shortN === 1 ? ' is' : 's are'} short.` : unknown ? 'Everything counted in stock is there. Check the others by hand.' : 'Everything is in stock.');
  return { date, day: dayLabel(date), events, ingredients, shortCount: shortN, sentence };
}

/** Lets go of holds still waiting HOLD_RELEASE_DAYS after their event, and tells managers. Returns how many. */
export function holdReleaseSweep() {
  const cut = addDays(localToday(), -HOLD_RELEASE_DAYS);
  const due = db.prepare("SELECT * FROM catering_holds WHERE status = 'held' AND event_date <= ? ORDER BY event_date, id").all(cut);
  if (!due.length) return 0;
  for (const h of due) {
    db.prepare("UPDATE catering_holds SET status = 'expired', done_at = datetime('now') WHERE id = ?").run(h.id);
    audit(null, 'catering.hold_expired', `${h.name} (${h.event_date})`, null);
  }
  const biz = getSettings().business_name; const one = due[0];
  const msg = due.length === 1
    ? { title: `${biz}: catering hold let go`, body: `Nobody marked "${one.name}" (${one.event_date}) as used or released, so what was set aside for it counts as available again. If it was used, count the stock in Purchasing.` }
    : { title: `${biz}: catering holds let go`, body: `${due.length} catering holds were not marked used or released 2 days after their event, so what was set aside counts as available again. If they were used, count the stock in Purchasing.` };
  pushToUsers(['manager', 'owner'], { ...msg, tag: 'catering-hold', url: '/catering-scale' }).catch(() => {});
  return due.length;
}

export function registerCaterHold({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff, wrap, publicLimiter } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');
  const lowCheck = (ids) => { for (const id of ids) h.lowCheck?.(id); };
  h.cateringOwed = cateringOwed;
  h.cateringNoDeposit = cateringNoDeposit;
  h.cateringHoldView = (x) => holdView(x);

  const list = () => {
    const today = localToday();
    const times = new Map();
    for (const r of db.prepare('SELECT name FROM catering_holds').all()) times.set(baseName(r.name), (times.get(baseName(r.name)) || 0) + 1);
    const view = (x) => ({ ...holdView(x, today), timesBooked: times.get(baseName(x.name)) || 1 });
    const open = db.prepare("SELECT * FROM catering_holds WHERE status = 'held' ORDER BY event_date, id").all().map(view);
    const done = db.prepare("SELECT * FROM catering_holds WHERE status <> 'held' ORDER BY id DESC LIMIT 20").all().map(view);
    return { today, releaseDays: HOLD_RELEASE_DAYS, depositDays: depositDays(), repeatDays: repeatDays(), repeats: cateringRepeats(today), emailEnabled: emailEnabled(), holds: open, done };
  };
  const hold = (req) => { const x = db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(idParam(req)); if (!x) throw err('Not found', 404); return x; };

  staff.get('/catering-holds', mgr, (req, res) => res.json(list()));
  staff.post('/catering-holds', mgr, (req, res) => {
    const b = parse(z.object({ name: z.string().max(200).default(''), eventDate: z.string().max(20).default(''),
      lines: z.array(z.object({ ingredientId: z.number().int(), qty: z.number().min(0).max(1e6) })).max(100).default([]), prepDayBefore: z.boolean().default(false),
      ...clientShape, addTax: z.boolean().default(false), servicePct: z.number().optional(), tipPct: z.number().optional(), guests: z.number().nullable().optional(),
      dietary: z.any().optional(), dishes: z.any().optional() }), req.body);
    const name = b.name.trim();
    if (!name) throw err('Give the event a name');
    if (name.length > 80) throw err('Keep the event name under 80 characters');
    if (!validDay(b.eventDate)) throw err('Pick the event date');
    const today = localToday();
    if (b.eventDate < today) throw err('Pick today or a later date');
    if (b.eventDate > addDays(today, 366)) throw err('Pick a date within a year');
    const lines = b.lines.filter((l) => l.qty > 0);
    if (!lines.length) throw err('Set aside at least one ingredient');
    if (new Set(lines.map((l) => l.ingredientId)).size !== lines.length) throw err('Each ingredient once');
    const cf = clientFields(b);
    const svc = pctField(b.servicePct, 'service charge') ?? defaultServicePct();
    const tip = pctField(b.tipPct, 'suggested gratuity') ?? 0;
    const guests = guestsField(b.guests) ?? null;
    const diet = dietField(b.dietary) ?? null;
    dietCheck(diet, guests);
    const dishes = dishField(b.dishes) ?? [];
    const ings = lines.map((l) => {
      const g = db.prepare('SELECT id, name, unit FROM ingredients WHERE id = ? AND active = 1').get(l.ingredientId);
      if (!g) throw err('That ingredient is not on the list', 404);
      return { g, qty: l.qty };
    });
    const id = db.transaction(() => {
      const hid = Number(db.prepare('INSERT INTO catering_holds (name, event_date, user_id, prep_day_before, client_name, client_email, client_phone, client_note, add_tax, service_pct, tip_pct, guests, dietary) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(name, b.eventDate, req.user.id, b.prepDayBefore ? 1 : 0, cf.client_name || '', cf.client_email || '', cf.client_phone || '', cf.client_note || '', b.addTax ? 1 : 0, svc, tip, guests, dietJson(diet)).lastInsertRowid);
      for (const x of ings) db.prepare('INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (?,?,?,?,?)').run(hid, x.g.id, x.g.name, x.g.unit, x.qty);
      saveDishes(hid, dishes);
      return hid;
    })();
    lowCheck(ings.map((x) => x.g.id));
    audit(req.user, 'catering.hold', `${name} on ${b.eventDate}: ${ings.length} ingredient${ings.length === 1 ? '' : 's'}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(id)));
  });
  // Book again: a new event on another date with the same ingredients, price (no payments) and prep day.
  staff.post('/catering-holds/:id/copy', mgr, (req, res) => {
    const b = parse(z.object({ eventDate: z.string().max(20).default(''), name: z.string().max(200).default(''), guests: z.number().nullable().optional(), dietary: z.any().optional() }), req.body);
    const x = hold(req);
    const name = b.name.trim() || (x.name.endsWith(' (again)') ? x.name : `${x.name} (again)`);
    if (name.length > 80) throw err('Keep the event name under 80 characters');
    if (!validDay(b.eventDate)) throw err('Pick the event date');
    const today = localToday();
    if (b.eventDate < today) throw err('Pick today or a later date');
    if (b.eventDate > addDays(today, 366)) throw err('Pick a date within a year');
    const ings = []; const leftOut = [];
    for (const l of db.prepare('SELECT * FROM catering_hold_lines WHERE hold_id = ? AND qty > 0 ORDER BY id').all(x.id)) {
      const g = db.prepare('SELECT id, name, unit FROM ingredients WHERE id = ? AND active = 1').get(l.ingredient_id);
      if (g) ings.push({ g, qty: l.qty }); else leftOut.push(l.name);
    }
    if (!ings.length) throw err('None of the ingredients for this event are on the list any more, so there is nothing to set aside');
    // the guest count carries over unless a new one is sent (null clears it)
    const g = guestsField(b.guests);
    const guests = g === undefined ? guestsOf(x, null).guests : g;
    // so do the dietary needs (round 61)
    const dn = dietField(b.dietary);
    const diet = dn === undefined ? dietOf(x) : dn;
    dietCheck(diet, guests);
    const id = db.transaction(() => {
      const hid = Number(db.prepare(`INSERT INTO catering_holds (name, event_date, user_id, prep_day_before, price_cents, client_name, client_email, client_phone, client_note, add_tax, service_pct, tip_pct, guests, dietary)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(name, b.eventDate, req.user.id, x.prep_day_before === 1 ? 1 : 0, x.price_cents ?? null,
        x.client_name || '', x.client_email || '', x.client_phone || '', x.client_note || '', x.add_tax === 1 ? 1 : 0, pctOf(x.service_pct), pctOf(x.tip_pct), guests, dietJson(diet)).lastInsertRowid);
      for (const y of ings) db.prepare('INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (?,?,?,?,?)').run(hid, y.g.id, y.g.name, y.g.unit, y.qty);
      copyDishes(x.id, hid);
      return hid;
    })();
    lowCheck(ings.map((y) => y.g.id));
    audit(req.user, 'catering.hold_copy', `${name} on ${b.eventDate}: booked again from ${x.name} (${x.event_date}), ${ings.length} ingredient${ings.length === 1 ? '' : 's'}`, clientIp(req)); notifyStaff('menu');
    res.json({ ...holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(id)), leftOut });
  });
  staff.post('/catering-holds/check', mgr, (req, res) => {
    const released = holdReleaseSweep();
    if (released) notifyStaff('menu');
    res.json({ released, ...list() });
  });
  // How long the quote can be accepted: the manager's own date (null clears it, back to the setting's days from when it
  // was sent), or renew it for the setting's days from today.
  const noExpiry = (x) => {
    if (!['held', 'used'].includes(x.status)) throw err('This event is no longer booked', 409);
    if (x.accepted_at) throw err('The client already accepted this quote, so it does not expire.', 409);
  };
  staff.put('/catering-holds/:id/quote-valid', mgr, (req, res) => {
    const { validUntil } = parse(z.object({ validUntil: z.string().max(20).nullable() }), req.body);
    const x = hold(req);
    noExpiry(x);
    const today = localToday();
    if (validUntil !== null) {
      if (!validDay(validUntil)) throw err('Pick the date the quote is valid until');
      if (validUntil < today) throw err('Pick today or a later date');
      if (validUntil > addDays(today, 366)) throw err('Pick a date within a year');
    }
    db.prepare('UPDATE catering_holds SET quote_valid_until = ? WHERE id = ?').run(validUntil, x.id);
    const after = quoteTerms({ ...x, quote_valid_until: validUntil }, today).validUntil;
    audit(req.user, 'catering.quote_valid', `${x.name} (${x.event_date}): ${validUntil ? `quote valid until ${validUntil}` : `own date cleared, quote ${after ? `valid until ${after}` : 'does not expire'}`}`, clientIp(req));
    notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.post('/catering-holds/:id/quote-renew', mgr, (req, res) => {
    const x = hold(req);
    noExpiry(x);
    const n = quoteValidDays();
    if (!n) throw err('Quotes are set to never expire, so there is nothing to renew.', 409);
    const until = addDays(localToday(), n);
    db.prepare('UPDATE catering_holds SET quote_valid_until = ? WHERE id = ?').run(until, x.id);
    audit(req.user, 'catering.quote_renew', `${x.name} (${x.event_date}): quote renewed, valid until ${until}`, clientIp(req));
    notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.post('/catering-holds/repeat-check', mgr, (req, res) => {
    const reminded = repeatSweep();
    if (reminded) notifyStaff('menu');
    res.json({ reminded, ...list() });
  });
  // The client for the event, whether sales tax goes on top of the price, the service charge and the suggested gratuity.
  // Only the fields sent change. The total can't go under what is already paid.
  staff.put('/catering-holds/:id/client', mgr, (req, res) => {
    const b = parse(z.object({ ...clientShape, addTax: z.boolean().optional(), servicePct: z.number().optional(), tipPct: z.number().optional(), guests: z.number().nullable().optional(),
      dietary: z.any().optional(), dishes: z.any().optional() }), req.body);
    const x = hold(req);
    const cf = clientFields(b);
    const guests = guestsField(b.guests);
    const diet = dietField(b.dietary);
    if (guests !== undefined || diet !== undefined) dietCheck(diet === undefined ? dietOf(x) : diet, guests === undefined ? guestsOf(x, null).guests : guests);
    const svc = pctField(b.servicePct, 'service charge');
    const tip = pctField(b.tipPct, 'suggested gratuity');
    if (b.addTax !== undefined) cf.add_tax = b.addTax ? 1 : 0;
    if (svc !== undefined) cf.service_pct = svc;
    if (tip !== undefined) cf.tip_pct = tip;
    if (guests !== undefined) cf.guests = guests;
    if (diet !== undefined) cf.dietary = dietJson(diet);
    if (x.price_cents !== null && (cf.add_tax !== undefined || svc !== undefined)) {
      const paid = holdMoney(x).paidCents;
      const next = totalOf({ ...x, ...cf }, x.price_cents);
      if (next < paid && (b.addTax === false || next < totalOf(x, x.price_cents))) {
        throw err(svc === undefined ? `${usd(paid)} is already paid for this event, which is more than the price without tax.`
          : `${usd(paid)} is already paid for this event, which is more than the new total of ${usd(next)}.`, 409);
      }
    }
    const keys = Object.keys(cf);
    if (!keys.length) throw err('Nothing to change');
    db.prepare(`UPDATE catering_holds SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => cf[k]), x.id);
    const what = [];
    if (keys.some((k) => k.startsWith('client_'))) what.push('client details');
    if (cf.add_tax !== undefined) what.push(cf.add_tax ? 'sales tax added' : 'no sales tax');
    if (svc !== undefined) what.push(svc > 0 ? `service charge ${svc}%` : 'no service charge');
    if (tip !== undefined) what.push(tip > 0 ? `suggested gratuity ${tip}%` : 'no suggested gratuity');
    if (guests !== undefined) what.push(guests ? `${guests} guest${guests === 1 ? '' : 's'}` : 'no guest count');
    if (diet !== undefined) what.push(diet ? `dietary needs: ${dietText(diet)}` : 'no dietary needs');
    audit(req.user, 'catering.client', `${x.name} (${x.event_date}): ${what.join(', ')}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.get('/catering-holds/:id/invoice', mgr, (req, res) => res.json(invoiceView(hold(req), h, h.publicBase(req))));
  staff.post('/catering-holds/:id/invoice/email', mgr, wrap(async (req, res) => {
    const x = hold(req);
    // checked before the quote link is made, so a refused send doesn't mark the quote as sent (quote_sent_on)
    if (x.price_cents === null || x.price_cents === undefined) throw err('Set the price for this event first');
    if (!x.client_email) throw err("Add the client's email address first");
    if (!emailEnabled()) throw err("Email isn't set up, so this can't be sent. Print it or save it as a PDF and send it yourself.");
    const v = invoiceView(x, h, h.publicBase(req));
    const s = getSettings();
    const word = v.kind === 'quote' ? 'quote' : v.kind === 'paid' ? 'paid invoice' : 'invoice';
    const lines = [...(v.guestsText ? [v.guestsText] : []), ...(v.dietaryText ? [`Dietary needs: ${v.dietaryText}`] : []), `Price: ${usd(v.subtotalCents)}`];
    if (v.serviceCents) lines.push(`Service charge (${v.servicePct}%): ${usd(v.serviceCents)}`);
    if (v.taxCents) lines.push(`${v.taxLabel}: ${usd(v.taxCents)}`);
    if (v.serviceCents || v.taxCents) lines.push(`Total: ${usd(v.totalCents)}`);
    if (v.tipText) lines.push(`${v.tipText} (not included in the total, up to you)`);
    if (v.refundedCents) lines.push(`Refunded: ${usd(v.refundedCents)}`);
    if (v.paidCents) lines.push(`Paid so far: ${usd(v.paidCents)}`);
    if (v.deposit.dueCents) lines.push(`Deposit to confirm, by ${dayLabel(v.deposit.dueOn)}: ${usd(v.deposit.dueCents)}`);
    lines.push(v.balanceCents > 0 ? `Balance due: ${usd(v.balanceCents)}` : 'Paid in full. Thank you!');
    const onQuote = v.kind === 'quote' && v.quoteLink;
    if (onQuote) {
      lines.push('', `See your quote and accept it online with the button below.${v.payLink ? ` You can pay the ${v.payPart} of ${usd(v.payCents)} there too.` : ''}`);
      if (v.quoteValidUntil) lines.push(`This quote is valid until ${dayLabel(v.quoteValidUntil)}.`);
    } else if (v.payLink) lines.push('', `Pay the ${v.payPart} of ${usd(v.payCents)} online with the button below.`);
    const message = `Hi ${v.client.name || 'there'},\n\nHere is your ${word} ${v.number} for ${x.name} on ${dayLabel(x.event_date)}.\n\n${lines.join('\n')}\n\n`
      + `Questions? Just reply${v.business.phone ? ` or call us at ${v.business.phone}` : ''}.`;
    const r = await emailGuest(v.client.email, { kind: 'catering-quote', businessName: s.business_name, subject: `${word[0].toUpperCase()}${word.slice(1)} ${v.number}: ${x.name}`, message,
      link: onQuote ? v.quoteLink : v.payLink || h.publicBase(req), accent: s.accent, button: onQuote ? 'See and accept the quote' : v.payLink ? `Pay the ${v.payPart}` : 'Visit us' }).catch(() => ({ ok: false }));
    if (!r?.ok) throw err("The email couldn't be sent. Try again in a minute.", 502);
    audit(req.user, 'catering.invoice_email', `${x.name} (${x.event_date}): ${word} ${v.number} emailed to the client`, clientIp(req));
    res.json({ ok: true, emailed: true, kind: v.kind, number: v.number });
  }));
  staff.post('/catering-holds/deposit-check', mgr, (req, res) => {
    const warned = depositSweep();
    if (warned) notifyStaff('menu');
    res.json({ warned, ...list() });
  });
  staff.post('/catering-holds/:id/release', mgr, (req, res) => {
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    db.prepare("UPDATE catering_holds SET status = 'released', done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.id, x.id);
    lowCheck(db.prepare('SELECT ingredient_id FROM catering_hold_lines WHERE hold_id = ? ORDER BY id').all(x.id).map((l) => l.ingredient_id));
    audit(req.user, 'catering.hold_release', `${x.name} (${x.event_date})`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  // Round 64: cancel the event under the cancellation policy (catercancel.js): released like above, plus what is kept and
  // what is to be refunded. Refunds are given with the refund on each payment (owners); nothing is refunded here.
  staff.post('/catering-holds/:id/cancel', mgr, (req, res) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (b.reason !== undefined && b.reason !== null && typeof b.reason !== 'string') throw err('Keep the reason under 200 characters');
    const reason = String(b.reason ?? '').trim();
    if (reason.length > 200) throw err('Keep the reason under 200 characters');
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    const today = localToday();
    const m = holdMoney(x); const rules = cancelRules();
    const sp = cancelSplit(m.paidCents, m.depositCents, daysUntil(today, x.event_date), rules);
    db.prepare(`UPDATE catering_holds SET status = 'released', done_at = datetime('now'), done_by = ?, cancelled_on = ?, cancel_reason = ?, cancel_days_before = ?, cancel_keep_pct = ?,
      cancel_kept_cents = ?, cancel_refund_cents = ? WHERE id = ?`).run(req.user.id, today, reason, sp.daysBefore, sp.keepPct, sp.keptCents, sp.refundCents, x.id);
    lowCheck(db.prepare('SELECT ingredient_id FROM catering_hold_lines WHERE hold_id = ? ORDER BY id').all(x.id).map((l) => l.ingredient_id));
    const days = sp.daysBefore === 1 ? '1 day' : `${sp.daysBefore} days`;
    audit(req.user, 'catering.cancel', `${x.name} (${x.event_date}): cancelled ${sp.daysBefore >= 0 ? `${days} before` : 'after the event day'}, ${usd(sp.keptCents)} kept, ${usd(sp.refundCents)} to refund${reason ? `: ${reason}` : ''}`, clientIp(req));
    notifyStaff('menu');
    const message = !sp.paidCents ? 'The event is cancelled. Nothing was paid.'
      : !sp.refundCents ? `The event is cancelled. The ${usd(sp.keptCents)} paid is kept${sp.policy ? ' under your cancellation policy' : ''}.`
        : `The event is cancelled. ${sp.keptCents ? `Keep ${usd(sp.keptCents)} and refund ${usd(sp.refundCents)}` : `Refund the ${usd(sp.refundCents)} paid`}: use Refund on the payments below.`;
    res.json({ ...holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)),
      cancel: { daysBefore: sp.daysBefore, keepPct: sp.keepPct, policy: sp.policy, paidCents: sp.paidCents, depositCents: sp.depositCents, keptCents: sp.keptCents, refundCents: sp.refundCents,
        policyText: policyText(rules), message } });
  });
  staff.post('/catering-holds/:id/prep-day', mgr, (req, res) => {
    const { dayBefore } = parse(z.object({ dayBefore: z.boolean() }), req.body);
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    db.prepare('UPDATE catering_holds SET prep_day_before = ? WHERE id = ?').run(dayBefore ? 1 : 0, x.id);
    audit(req.user, 'catering.hold_prep_day', `${x.name} (${x.event_date}): ${dayBefore ? 'prep the day before' : 'prep on the day'}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.post('/catering-holds/:id/used', mgr, (req, res) => {
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    if (localToday() < x.event_date) throw err(`You can mark it used on or after the event day (${x.event_date}). To free the ingredients now, release it.`, 409);
    const taken = []; const untracked = [];
    db.transaction(() => {
      db.prepare("UPDATE catering_holds SET status = 'used', done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.id, x.id);
      for (const l of db.prepare('SELECT * FROM catering_hold_lines WHERE hold_id = ? ORDER BY id').all(x.id)) {
        const g = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(l.ingredient_id);
        if (!g || g.stock === null || g.active !== 1) { untracked.push(l.name); continue; }
        const next = h.adjustStock(g, g.stock - l.qty, 'catering', 'ingredient.catering', req.user, clientIp(req), ` (${x.name})`);
        taken.push({ ingredientId: g.id, name: g.name, unit: g.unit, qty: r2(l.qty), stock: next });
      }
    })();
    audit(req.user, 'catering.hold_used', `${x.name} (${x.event_date}): ${taken.length} taken off stock`, clientIp(req)); notifyStaff('menu');
    res.json({ ...holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)), taken, untracked });
  });
  // Money: price quoted, payments taken, balance owed.
  staff.put('/catering-holds/:id/price', mgr, (req, res) => {
    const { priceCents } = parse(z.object({ priceCents: z.number().int().min(0).max(100000000).nullable() }), req.body);
    const x = hold(req);
    const price = priceCents || null;
    const paid = holdMoney(x).paidCents;
    if (price === null && paid > 0) throw err('Payments are recorded for this event. Remove them before clearing the price.', 409);
    if (price !== null && totalOf(x, price) < paid) throw err(`${usd(paid)} is already paid for this event, so the price can't be less than that.`, 409);
    db.prepare('UPDATE catering_holds SET price_cents = ? WHERE id = ?').run(price, x.id);
    audit(req.user, 'catering.price', `${x.name} (${x.event_date}): ${price === null ? 'price cleared' : `price ${usd(price)}`}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.post('/catering-holds/:id/payments', mgr, (req, res) => {
    const b = parse(z.object({ amountCents: z.number().int().min(1).max(100000000), paidOn: z.string().max(20).default(''), method: z.string().max(200).default('') }), req.body);
    const x = hold(req);
    const today = localToday();
    const paidOn = b.paidOn || today;
    if (!validDay(paidOn)) throw err('Pick the day it was paid');
    if (paidOn > today) throw err("The payment day can't be in the future");
    const method = b.method.trim();
    if (method.length > 40) throw err('Keep how it was paid under 40 characters');
    const m = holdMoney(x);
    if (m.priceCents === null) throw err('Set the price for this event first', 409);
    if (b.amountCents > m.owedCents) throw err(m.owedCents > 0 ? `That is more than the ${usd(m.owedCents)} still owed.` : 'This event is paid in full.', 409);
    db.prepare('INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method, user_id) VALUES (?,?,?,?,?)').run(x.id, b.amountCents, paidOn, method, req.user.id);
    audit(req.user, 'catering.payment', `${x.name} (${x.event_date}): ${m.payments.length ? 'payment' : 'deposit'} ${usd(b.amountCents)} on ${paidOn}${method ? ` by ${method}` : ''}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.delete('/catering-holds/:id/payments/:paymentId', mgr, (req, res) => {
    const x = hold(req);
    const pid = Number(req.params.paymentId);
    const p = Number.isInteger(pid) && pid > 0 ? db.prepare('SELECT * FROM catering_hold_payments WHERE id = ? AND hold_id = ?').get(pid, x.id) : null;
    if (!p) throw err('Not found', 404);
    if (db.prepare('SELECT 1 FROM catering_hold_refunds WHERE payment_id = ?').get(p.id)) throw err("This payment has a refund recorded, so it can't be removed.", 409);
    db.prepare('DELETE FROM catering_hold_payments WHERE id = ?').run(p.id);
    audit(req.user, 'catering.payment_delete', `${x.name} (${x.event_date}): ${usd(p.amount_cents)} from ${p.paid_on}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  // Refund all or part of one payment (owners only). Online payments with a card processor reference go back through that
  // processor; everything else is recorded and given back by hand.
  const PROVIDER_ON = { stripe: stripeEnabled, square: squareEnabled, paypal: paypalEnabled };
  staff.post('/catering-holds/:id/payments/:paymentId/refund', owner, wrap(async (req, res) => {
    const b = parse(z.object({ amountCents: z.number().int().min(1).max(100000000).optional(), reason: z.string().max(1000).default('') }), req.body);
    const x = hold(req);
    const pid = Number(req.params.paymentId);
    const p = Number.isInteger(pid) && pid > 0 ? db.prepare('SELECT * FROM catering_hold_payments WHERE id = ? AND hold_id = ?').get(pid, x.id) : null;
    if (!p) throw err('Not found', 404);
    const reason = b.reason.trim();
    if (!reason) throw err('Say why you are giving the money back');
    if (reason.length > 200) throw err('Keep the reason under 200 characters');
    const done = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) c FROM catering_hold_refunds WHERE payment_id = ?').get(p.id).c;
    const left = p.amount_cents - done;
    if (left <= 0) throw err('This payment was already refunded in full.', 409);
    const amount = b.amountCents ?? left;
    if (amount > left) throw err(`That is more than the ${usd(left)} left of this payment to refund.`, 409);
    let how = 'manual';
    const op = p.payment_id ? db.prepare('SELECT refund_ref FROM payments WHERE id = ?').get(p.payment_id) : null;
    const [prov, ref] = String(op?.refund_ref || '').split(/:(.+)/);
    if (PROVIDER_ON[prov] && ref) {
      if (!PROVIDER_ON[prov]()) throw err(prov === 'paypal' ? 'PayPal is not set up.' : 'Card payments are not set up.', 503);
      how = await h.refundRef(op.refund_ref, amount);
    }
    const today = localToday();
    db.prepare('INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, reason, how, refunded_on, user_id) VALUES (?,?,?,?,?,?,?)').run(x.id, p.id, amount, reason, how, today, req.user.id);
    const word = how === 'card' ? 'to the card' : how === 'paypal' ? 'through PayPal' : 'by hand';
    audit(req.user, 'catering.refund', `${x.name} (${x.event_date}): ${usd(amount)} of the ${usd(p.amount_cents)} payment from ${p.paid_on} given back ${word}: ${reason}`, clientIp(req)); notifyStaff('menu');
    const message = how === 'card' ? `${usd(amount)} is on its way back to the client's card. It can take 5 to 10 days to show up.`
      : how === 'paypal' ? `${usd(amount)} is on its way back to the client's PayPal.` : `The ${usd(amount)} refund is recorded. Give the money back by hand.`;
    res.json({ ...holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)), refund: { amountCents: amount, how, message } });
  }));
  /* ----- calendar feed: owners only ----- */
  const feedView = (req) => {
    const f = db.prepare('SELECT token FROM catering_feed WHERE id = 1').get();
    if (!f) return { on: false, url: null, webcal: null };
    const url = `${h.publicBase(req)}/cal/catering/${f.token}.ics${locQ()}`;
    return { on: true, url, webcal: url.replace(/^https?:\/\//, 'webcal://') };
  };
  staff.get('/catering-holds/feed', owner, (req, res) => res.json(feedView(req)));
  staff.post('/catering-holds/feed', owner, (req, res) => {
    const had = Boolean(db.prepare('SELECT 1 FROM catering_feed WHERE id = 1').get());
    const t = crypto.randomBytes(24).toString('base64url');
    db.prepare("INSERT INTO catering_feed (id, token, created_at) VALUES (1, ?, datetime('now')) ON CONFLICT(id) DO UPDATE SET token = excluded.token, created_at = excluded.created_at").run(t);
    audit(req.user, 'catering.feed', had ? 'calendar link reset, the old link stopped working' : 'calendar link turned on', clientIp(req));
    res.json(feedView(req));
  });
  staff.delete('/catering-holds/feed', owner, (req, res) => {
    const r = db.prepare('DELETE FROM catering_feed WHERE id = 1').run();
    if (r.changes) audit(req.user, 'catering.feed', 'calendar link turned off', clientIp(req));
    res.json(feedView(req));
  });
  app.get('/cal/catering/:file', publicLimiter, (req, res) => {
    const m = /^([A-Za-z0-9_-]{20,64})\.ics$/.exec(req.params.file || '');
    const f = m ? db.prepare('SELECT token FROM catering_feed WHERE id = 1').get() : null;
    if (!f || f.token !== m[1]) return res.status(404).type('text/plain').send('This calendar link is not valid. Ask the owner for the new one.');
    res.set('Cache-Control', 'no-cache'); res.set('X-Robots-Tag', 'noindex');
    res.set('Content-Disposition', 'inline; filename="catering.ics"');
    res.status(200).type('text/calendar; charset=utf-8').send(cateringIcs());
  });

  /* ----- pay online: the link on the quote or invoice goes on to the shared pay page ----- */
  app.get('/cpay/:token', publicLimiter, (req, res) => {
    const plain = (code, msg) => res.status(code).type('text/plain').send(msg);
    const t = String(req.params.token || '');
    const x = /^[A-Za-z0-9_-]{20,40}$/.test(t) ? db.prepare('SELECT * FROM catering_holds WHERE pay_token = ?').get(t) : null;
    if (!x) return plain(404, 'This payment link is not valid.');
    if (!h.onlinePayEnabled?.()) return plain(400, 'Online payment is not set up. Contact us to pay.');
    const due = payDue(x);
    if (!['held', 'used'].includes(x.status)) return plain(400, 'This event is no longer booked. Contact us.');
    if (!due.cents) return plain(400, 'Nothing is owed for this event. Thank you!');
    const base0 = h.publicBase(req);
    // With catering_require_accept on, the client accepts the quote (as it stands now) before paying.
    if (requireAccept()) {
      const acc = acceptedOf(x, holdMoney(x).totalCents);
      if (!acc || acc.changed) return res.redirect(302, quoteLink(x, base0));
    }
    const meta = JSON.stringify({ holdId: x.id, part: due.part });
    const prev = db.prepare("SELECT pay_token FROM payments WHERE kind = 'catering' AND status <> 'paid' AND amount_cents = ? AND meta = ? AND pay_token IS NOT NULL ORDER BY id DESC LIMIT 1").get(due.cents, meta);
    const base = base0;
    if (prev) return res.redirect(302, `${base}/pay/${prev.pay_token}${locQ()}`);
    const pid = db.prepare("INSERT INTO payments (kind, amount_cents, method, label, meta) VALUES ('catering', ?, 'card', ?, ?)").run(due.cents, `${x.name} ${due.part}`, meta).lastInsertRowid;
    const back = `${base}/go${locQ()}`;
    const url = h.startPay(pid, { base, lines: [{ name: `Catering for ${x.name}, ${dayLabel(x.event_date)} (${due.part})`, cents: due.cents }], successUrl: back, cancelUrl: back,
      email: x.client_email || null, descr: `${x.name} ${due.part}` });
    audit(null, 'catering.pay_link', `${x.name} (${x.event_date}): ${due.part} ${usd(due.cents)} opened`, clientIp(req));
    res.redirect(302, url);
  });
  /* ----- the client's quote page: see the quote and accept it online ----- */
  const byQuote = (t) => (/^[A-Za-z0-9_-]{20,40}$/.test(String(t || '')) ? db.prepare('SELECT * FROM catering_holds WHERE quote_token = ?').get(String(t)) : null);
  const quotePublic = (x, base) => {
    const v = invoiceView(x, h, base);
    const s = getSettings();
    const open = canQuote(x);
    return { kind: v.kind, number: v.number, issuedOn: v.issuedOn, business: { ...v.business, accent: s.accent || '' }, event: { name: v.event.name, eventDate: v.event.eventDate, day: v.event.day, booked: open },
      client: { name: v.client.name, note: v.client.note }, hasPrice: v.hasPrice, lines: v.lines, subtotalCents: v.subtotalCents, taxCents: v.taxCents, taxLabel: v.taxLabel,
      servicePct: v.servicePct, serviceCents: v.serviceCents, totalCents: v.totalCents, tipText: v.tipText, paidCents: v.paidCents, balanceCents: v.balanceCents,
      deposit: { pct: v.deposit.pct, dueCents: v.deposit.dueCents, dueOn: v.deposit.dueOn }, payLink: v.payLink, payPart: v.payPart, payCents: v.payCents,
      accepted: v.accepted ? { name: v.accepted.name, at: v.accepted.at, totalCents: v.accepted.totalCents, changed: v.accepted.changed } : null,
      canAccept: open && !v.quoteExpired && (!v.accepted || v.accepted.changed), requireAccept: v.requireAccept, currency: s.currency,
      validUntil: v.quoteValidUntil, validDay: v.quoteValidUntil ? dayLabel(v.quoteValidUntil) : null, expired: v.quoteExpired,
      expiredText: v.quoteExpired ? expiredMsg(v.quoteValidUntil) : null, guests: v.guests, perGuestCents: v.perGuestCents, guestsText: v.guestsText,
      dietary: v.dietary, dietaryText: v.dietaryText, dietaryAllergy: v.dietaryAllergy,
      cancelPolicyText: v.cancelPolicyText, cancelledText: v.cancelled ? v.cancelled.text : null,
      ...(h.cateringRequestsPublic ? h.cateringRequestsPublic(x) : {}) };
  };
  const expiredMsg = (until) => `This quote expired on ${dayLabel(until)}. Contact us and we will send you a new one.`;
  app.get('/api/catering-quote/:token', publicLimiter, (req, res) => {
    const x = byQuote(req.params.token);
    if (!x) throw err('This quote link is not valid. Ask us for a new one.', 404);
    res.set('Cache-Control', 'no-store');
    // what the client saw is kept to show "What changed since you last looked" next time; signed-in staff are not recorded
    let staffer = false;
    try { staffer = Boolean(req.cookies?.[SESSION_COOKIE] && userFromToken(req.cookies[SESSION_COOKIE])); } catch { staffer = false; }
    res.json(quoteSeen(x.id, quotePublic(x, h.publicBase(req)), !staffer));
  });
  app.post('/api/catering-quote/:token/accept', publicLimiter, (req, res) => {
    const x = byQuote(req.params.token);
    if (!x) throw err('This quote link is not valid. Ask us for a new one.', 404);
    const b = parse(z.object({ name: z.string().max(500).default(''), agree: z.boolean().default(false) }), req.body);
    if (!['held', 'used'].includes(x.status)) throw err('This event is no longer booked. Contact us.', 409);
    if (x.price_cents === null || x.price_cents === undefined) throw err('This quote has no price yet. Contact us.', 409);
    const terms = quoteTerms(x);
    if (terms.expired) throw err(expiredMsg(terms.validUntil), 410);
    const name = b.name.trim().replace(/\s+/g, ' ');
    if (name.length < 2) throw err('Type your full name to accept the quote.');
    if (name.length > 80) throw err('Keep your name under 80 characters');
    if (!b.agree) throw err('Tick the box to agree to the quote and its terms.');
    const total = holdMoney(x).totalCents;
    const again = Boolean(x.accepted_at);
    if (again && x.accepted_total_cents === total) throw err('This quote is already accepted. Thank you!', 409);
    const ip = clientIp(req) || null;
    db.transaction(() => {
      db.prepare('INSERT INTO catering_quote_accepts (hold_id, name, total_cents, ip) VALUES (?,?,?,?)').run(x.id, name, total, ip);
      db.prepare("UPDATE catering_holds SET accepted_at = datetime('now'), accepted_name = ?, accepted_total_cents = ?, accepted_ip = ? WHERE id = ?").run(name, total, ip, x.id);
    })();
    audit(null, 'catering.accept', `${x.name} (${x.event_date}): quote ${again ? 'accepted again' : 'accepted'} by ${name} for ${usd(total)}${again ? ` (it was ${usd(x.accepted_total_cents)} when last accepted)` : ''}`, ip);
    notifyStaff('menu');
    h.alertOwners?.(`${getSettings().business_name}: quote accepted`, `${name} accepted the quote for ${x.name} on ${dayLabel(x.event_date)} for ${usd(total)}${again ? ` (the total changed from ${usd(x.accepted_total_cents)} since they last accepted)` : ''}.`, `cat-accept-${x.id}`);
    res.json(quoteAcceptedSeen(x.id, quotePublic(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id), h.publicBase(req))));
  });
  const PAID_BY = { card: 'card', paypal: 'PayPal', venmo: 'Venmo', cashapp: 'Cash App', paypalme: 'PayPal', zelle: 'Zelle' };
  h.payHooks = h.payHooks || {};
  h.payHooks.catering = (p) => {
    let meta = {}; try { meta = JSON.parse(p.meta || '{}'); } catch { meta = {}; }
    const x = db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(meta.holdId);
    if (!x || db.prepare('SELECT 1 FROM catering_hold_payments WHERE payment_id = ?').get(p.id)) return;
    const first = !holdMoney(x).payments.length;
    const method = PAID_BY[p.method] || 'card';
    db.prepare('INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method, user_id, payment_id) VALUES (?,?,?,?,?,?)').run(x.id, p.amount_cents, localToday(), method, null, p.id);
    // The money was taken, so it is always recorded. When the event is no longer booked, or this pays more than was owed,
    // the owners are told to refund it (or book the event again).
    const booked = ['held', 'used'].includes(x.status);
    const owed = holdMoney(x).owedCents;
    const over = owed !== null && owed < 0 ? -owed : 0;
    const note = !booked ? ', but the event is no longer booked' : over ? `, ${usd(over)} more than was owed` : '';
    audit(null, 'catering.payment', `${x.name} (${x.event_date}): ${first ? 'deposit' : 'payment'} ${usd(p.amount_cents)} paid online by ${method}${note}`, null); notifyStaff('menu');
    const who = `${x.client_name || 'The client'} paid ${usd(p.amount_cents)} online for ${x.name} on ${dayLabel(x.event_date)}`;
    h.alertOwners?.(`${getSettings().business_name}: catering payment`, !booked ? `${who}, but that event is no longer booked. Refund the payment, or book the event again.`
      : over ? `${who}. That is ${usd(over)} more than was owed, so refund the difference.` : `${who}.`, `cat-paid-${x.id}`);
  };
  every('catering deposits', 60 * 60_000, () => forEachLocation(() => { if (depositSweep()) notifyStaff('menu'); }).catch(() => {}));
  every('catering repeats', 60 * 60_000, () => forEachLocation(() => { if (repeatSweep()) notifyStaff('menu'); }).catch(() => {}));
  every('catering holds', 60 * 60_000, () => forEachLocation(() => { if (holdReleaseSweep()) notifyStaff('menu'); }).catch(() => {}));
}
