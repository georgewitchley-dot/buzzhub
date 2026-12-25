// Quote follow-up (round 57): a catering quote (the online quote page /quote/<token>, caterhold.js) that the client has
// not accepted catering_quote_followup_days (setting, default 3, 0 = off) days after it was sent (quote_sent_on) gets ONE
// friendly reminder email to the client with the quote link and the valid-until date, and the owners are told (push tag
// cat-followup-<event id>, in the catering kind). Once per event (quote_followup_at remembers it, quote_followup_emailed
// whether the email went out). Only for booked events (status held) that are today or later, have a price and a client
// email, are not accepted, and whose quote has not expired; quotes sent more than 30 days before they were due are left
// alone, so turning it on doesn't write to old clients. When email isn't set up (or there is no public address for the
// link) nothing is sent to the client, but the follow-up is still marked done and the owners are told to get in touch
// themselves. A failed send is tried again next time. Autopilot job "catering quote followup"; managers can run it now
// with POST /catering-holds/quote-followup-check, which answers who was reminded.
import { db, getSettings, audit, localToday, forEachLocation } from './db.js';
import { pushToUsers, emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { dayLabel, quoteLink, quoteTerms } from './caterhold.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** Quotes sent this many days before they were due are left alone. */
const WINDOW = 30;

/** How many days after the quote was sent to remind the client (0 = off). */
export function followupDays() {
  const n = Number(getSettings().catering_quote_followup_days ?? 3);
  return Number.isInteger(n) && n >= 0 ? n : 3;
}
const firstName = (x) => (x.client_name || '').trim().split(/\s+/)[0] || 'there';

/** Reminds the clients whose quotes are due. base: the public address for the quote links. Returns who was reminded. */
export async function quoteFollowupSweep(base, today = localToday()) {
  const n = followupDays();
  if (!n) return [];
  const s = getSettings();
  const mail = emailEnabled() && Boolean(base);
  const due = db.prepare(`SELECT * FROM catering_holds WHERE status = 'held' AND event_date >= ? AND price_cents IS NOT NULL AND client_email <> ''
    AND accepted_at IS NULL AND quote_followup_at IS NULL AND quote_sent_on IS NOT NULL AND quote_sent_on <= ? AND quote_sent_on >= ?
    ORDER BY quote_sent_on, id`).all(today, addDays(today, -n), addDays(today, -n - WINDOW));
  const out = [];
  for (const x of due) {
    const t = quoteTerms(x, today);
    if (t.expired) continue;
    const valid = t.validUntil ? ` It is valid until ${dayLabel(t.validUntil)}.` : '';
    let emailed = false;
    if (mail) {
      const link = quoteLink(x, base);
      const r = await emailGuest(x.client_email, { kind: 'catering-followup', businessName: s.business_name, subject: `Your quote for ${x.name}`,
        message: `Hi ${firstName(x)},\n\nJust checking in on your quote C-${x.id} for ${x.name} on ${dayLabel(x.event_date)}. You can see it and accept it online with the button below.${valid}\n\nQuestions? Just reply${s.business_phone ? ` or call us at ${s.business_phone}` : ''}.`,
        link, accent: s.accent, button: 'See and accept the quote' }).catch(() => ({ ok: false }));
      if (!r?.ok) continue;
      emailed = true;
    }
    db.prepare("UPDATE catering_holds SET quote_followup_at = datetime('now'), quote_followup_emailed = ? WHERE id = ?").run(emailed ? 1 : 0, x.id);
    const who = x.client_name || 'The client';
    const text = emailed
      ? `${who} hasn't accepted the quote for ${x.name} on ${dayLabel(x.event_date)} yet, so we emailed them a friendly reminder.${valid}`
      : `${who} hasn't accepted the quote for ${x.name} on ${dayLabel(x.event_date)} yet. Email isn't set up, so get in touch with them yourself: ${x.client_email}.${valid}`;
    audit(null, 'catering.quote_followup', `${x.name} (${x.event_date}): ${emailed ? 'reminder emailed to the client' : 'quote not accepted yet, email is not set up so the client was not emailed'}`, null);
    pushToUsers(['owner'], { title: `${s.business_name}: quote not accepted yet`, body: text, tag: `cat-followup-${x.id}`, url: '/catering-scale' }).catch(() => {});
    out.push({ id: x.id, name: x.name, eventDate: x.event_date, clientName: x.client_name || '', clientEmail: x.client_email, emailed, validUntil: t.validUntil, text });
  }
  return out;
}

export function registerCatFollow({ staff, h }) {
  const { requireAuth, notifyStaff, wrap, publicBase } = h;
  const mgr = requireAuth('manager');
  staff.post('/catering-holds/quote-followup-check', mgr, wrap(async (req, res) => {
    const reminded = await quoteFollowupSweep(publicBase(req));
    if (reminded.length) notifyStaff('menu');
    res.json({ days: followupDays(), emailEnabled: emailEnabled(), count: reminded.length, reminded });
  }));
  const PUBLIC = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');
  every('catering quote followup', 60 * 60_000, () => forEachLocation(async () => { if ((await quoteFollowupSweep(PUBLIC())).length) notifyStaff('menu'); }).catch(() => {}));
}
