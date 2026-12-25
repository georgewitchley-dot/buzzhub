// Quote expiry reminder (round 61): a catering quote that ends soon (its valid-until day, quoteTerms in caterhold.js)
// gets ONE email to the client 3 days before it ends: "Your quote for <event> ends on <day>", with the quote link. Only
// booked events (held), today or later, with a price, a client email and a quote link, that are not accepted and not
// expired yet. Sent through emailGuest (kind 'catering-quote-expiring', so the sent emails log has it). The event
// remembers the day it went out and the end day it was for (quote_expiry_reminded_on / _for / _at): once per quote,
// and when the end day changes (renewed or a new date) it can go out again for the new day. Nothing is sent or marked
// while email isn't set up; a failed send is tried again next time. Setting catering_quote_expiry_reminder ('1' on,
// default). Autopilot job "catering quote expiry" (hourly, acts from 9:00 in the business time zone); managers can run
// it now with POST /catering-holds/quote-expiry-check. Staff see "Reminder sent <day>" (quoteExpiryRemindedOn).
// Port: backend/internal/server/catexpiry.go.
import { db, getSettings, audit, localToday, currentTz, forEachLocation } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { dayLabel, quoteLink, quoteTerms } from './caterhold.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** How many days before the quote ends the email goes out. */
export const EXPIRY_REMIND_DAYS = 3;
export const expiryReminderOn = () => (getSettings().catering_quote_expiry_reminder ?? '1') !== '0';
const firstName = (x) => (x.client_name || '').trim().split(/\s+/)[0] || 'there';

const HOUR = new Map();
/** From 9:00 in the business time zone, when the hourly job acts. */
function expiryDue(now = new Date()) {
  const tz = currentTz();
  if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }));
  const parts = Object.fromEntries(HOUR.get(tz).formatToParts(now).map((p) => [p.type, p.value]));
  return Number(parts.hour) % 24 >= 9;
}

/** Emails the clients whose quotes end within EXPIRY_REMIND_DAYS days. base: the public address for the quote links. */
export async function quoteExpirySweep(base, today = localToday()) {
  if (!expiryReminderOn() || !emailEnabled() || !base) return [];
  const s = getSettings();
  const rows = db.prepare(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date >= ? AND price_cents IS NOT NULL AND client_email <> ''
    AND accepted_at IS NULL AND quote_token IS NOT NULL ORDER BY event_date, id`).all(today);
  const out = [];
  for (const x of rows) {
    const t = quoteTerms(x, today);
    if (!t.validUntil || t.expired || t.validUntil > addDays(today, EXPIRY_REMIND_DAYS)) continue;
    if (x.quote_expiry_reminded_for === t.validUntil) continue;
    const link = quoteLink(x, base);
    if (!link) continue;
    const ends = dayLabel(t.validUntil);
    const r = await emailGuest(x.client_email, { kind: 'catering-quote-expiring', businessName: s.business_name, subject: `Your quote for ${x.name} ends on ${ends}`,
      message: `Hi ${firstName(x)},\n\nYour quote C-${x.id} for ${x.name} on ${dayLabel(x.event_date)} ends on ${ends}. If you would like to go ahead, you can see it and accept it online with the button below before then.\n\nQuestions? Just reply${s.business_phone ? ` or call us at ${s.business_phone}` : ''}.`,
      link, accent: s.accent, button: 'See and accept the quote' }).catch(() => ({ ok: false }));
    if (!r?.ok) continue;
    db.prepare("UPDATE catering_holds SET quote_expiry_reminded_at = datetime('now'), quote_expiry_reminded_on = ?, quote_expiry_reminded_for = ? WHERE id = ?").run(today, t.validUntil, x.id);
    audit(null, 'catering.quote_expiry_reminder', `${x.name} (${x.event_date}): the client was emailed that the quote ends on ${t.validUntil}`, null);
    out.push({ id: x.id, name: x.name, eventDate: x.event_date, clientName: x.client_name || '', clientEmail: x.client_email, validUntil: t.validUntil,
      text: `Emailed ${x.client_name || 'the client'} that the quote for ${x.name} ends on ${ends}.` });
  }
  return out;
}

export function registerCatExpiry({ staff, h }) {
  const { requireAuth, notifyStaff, wrap, publicBase } = h;
  const mgr = requireAuth('manager');
  staff.post('/catering-holds/quote-expiry-check', mgr, wrap(async (req, res) => {
    const reminded = await quoteExpirySweep(publicBase(req));
    if (reminded.length) notifyStaff('menu');
    res.json({ on: expiryReminderOn(), days: EXPIRY_REMIND_DAYS, emailEnabled: emailEnabled(), count: reminded.length, reminded });
  }));
  const PUBLIC = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');
  every('catering quote expiry', 60 * 60_000, () => forEachLocation(async () => {
    if (expiryDue() && (await quoteExpirySweep(PUBLIC())).length) notifyStaff('menu');
  }).catch(() => {}));
}
