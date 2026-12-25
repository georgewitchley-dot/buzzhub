// "How did we do?" after a catering event (the events on the Scale for catering page, catering_holds).
// The catering ORDER invoices already have their own rating (desk.js, catering_feedback keyed by invoice_id). Events are a
// different thing with their own ids, so they get a parallel table, catering_hold_feedback (one row per event: a secret
// token, the rating 1-5, the comment, when the email went out, when the client answered), and reuse the same public
// rating page (/rate-event/<token> in the client shows the RateCatering page, talking to /api/catering-rate/<token>).
// When: catering_feedback_days (setting, default 1, 0 = off) days after the event day, for events that happened (held,
// used or let go, not released) and have a client email, once per event, up to 14 days after that day (so turning it
// on doesn't write to old clients). The autopilot job "catering feedback" makes the link and emails it to the client. When
// email isn't set up the link is still made and waits ("queued"); it goes out once email is set up (for events in the last
// 30 days), and the owner can copy the link and send it themselves.
// The client rates 1-5 with an optional comment, once. A rating of 2 or less alerts the owners (tag catrate-<event id>,
// kind "Reviews and guest feedback"). Owners and managers see every rating on the Scale for catering page
// (GET /catering-holds/feedback), and can run the check now (POST /catering-holds/feedback-check).
// Asking happy clients for a review: catering_review_ask_days (setting, default 2, 0 = off) days after a client rates
// 4 or 5, the same job emails them once: a short thank-you with the business review link (review_url, "Leave us a
// review"). Nothing is asked without a review link or a client email, and only for ratings from the last 30 days (so
// turning it on doesn't write to old clients). When email isn't set up the ask waits (review_ask_at set, review_sent_at
// not) and goes out once email is set up; the ratings list shows it (reviewAsk: soon / waiting / asked) with the message
// so the owner can send it themselves. The orders' rating page (desk.js) only shows the review link; it has no follow-up.
import crypto from 'node:crypto';
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation, currentSlug } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { dayLabel } from './caterhold.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS catering_hold_feedback (hold_id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, rating INTEGER, comment TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), sent_at TEXT, responded_at TEXT)`);
  const cols = d.prepare('PRAGMA table_info(catering_hold_feedback)').all().map((c) => c.name);
  for (const c of ['review_ask_at', 'review_sent_at']) if (!cols.includes(c)) d.exec(`ALTER TABLE catering_hold_feedback ADD COLUMN ${c} TEXT`);
});

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** How long after the event day a link may still be made, and how old an event may be for a waiting link to be emailed. */
const MAKE_WINDOW = 14;
const SEND_WINDOW = 30;
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);

/** How many days after the event to ask the client (0 = off). */
export function feedbackDays() {
  const n = Number(getSettings().catering_feedback_days ?? 1);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}
/** How many days after a 4-5 star rating to ask for a review (0 = off). */
export function reviewAskDays() {
  const n = Number(getSettings().catering_review_ask_days ?? 2);
  return Number.isInteger(n) && n >= 0 ? n : 2;
}
/** UTC "YYYY-MM-DD HH:MM:SS" n days before now (the format of responded_at). */
const daysAgo = (n, now = Date.now()) => new Date(now - n * 86400000).toISOString().replace('T', ' ').slice(0, 19);
const firstName = (x) => (x.client_name || '').trim().split(/\s+/)[0] || 'there';
const reviewAsk = (x) => ({ subject: `Thank you, ${firstName(x)}!`,
  message: `Hi ${firstName(x)},\n\nThank you for the kind words about ${x.name}. If you have a minute, a short Google review helps other people find us, and it means a lot to our team.` });

/** Asks clients who rated 4 or 5 for a review, once, reviewAskDays() after they rated. Returns { asked, reviewSent }. */
async function reviewAskSweep(mail) {
  const n = reviewAskDays(); const s = getSettings(); const url = s.review_url || '';
  let asked = 0; let reviewSent = 0;
  if (!n || !url) return { asked, reviewSent };
  const oldest = daysAgo(SEND_WINDOW);
  const due = db.prepare(`SELECT f.hold_id, h.name, h.event_date FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.rating >= 4
    AND f.review_ask_at IS NULL AND h.client_email <> '' AND f.responded_at <= ? AND f.responded_at >= ? ORDER BY f.responded_at, f.hold_id`).all(daysAgo(n), oldest);
  for (const x of due) {
    db.prepare("UPDATE catering_hold_feedback SET review_ask_at = datetime('now') WHERE hold_id = ?").run(x.hold_id);
    if (!mail) audit(null, 'catering.review_ask', `${x.name} (${x.event_date}): asking the client for a review, waiting for email to be set up`, null);
    asked += 1;
  }
  if (!mail) return { asked, reviewSent };
  const wait = db.prepare(`SELECT f.hold_id, h.* FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.review_ask_at IS NOT NULL
    AND f.review_sent_at IS NULL AND f.rating >= 4 AND h.client_email <> '' AND f.responded_at >= ? ORDER BY f.responded_at, f.hold_id`).all(oldest);
  for (const x of wait) {
    const m = reviewAsk(x);
    const r = await emailGuest(x.client_email, { kind: 'catering-review-ask', businessName: s.business_name, subject: m.subject, message: m.message, link: url, accent: s.accent, button: 'Leave us a review' }).catch(() => ({ ok: false }));
    if (!r?.ok) continue;
    db.prepare("UPDATE catering_hold_feedback SET review_sent_at = datetime('now') WHERE hold_id = ?").run(x.hold_id);
    audit(null, 'catering.review_ask', `${x.name} (${x.event_date}): asked the client for a review by email`, null);
    reviewSent += 1;
  }
  return { asked, reviewSent };
}
const linkOf = (base, token) => `${base}/rate-event/${token}${locQ()}`;

/** Makes the links that are due and emails the waiting ones when email is set up. base: the public address for the links.
 * Returns { made, sent }. */
export async function feedbackSweep(base, today = localToday()) {
  const n = feedbackDays();
  let made = 0; let sent = 0;
  const mail = emailEnabled();
  if (n) {
    const due = db.prepare(`SELECT * FROM catering_holds h WHERE h.status IN ('held','used','expired') AND h.client_email <> '' AND h.event_date <= ? AND h.event_date >= ?
      AND NOT EXISTS (SELECT 1 FROM catering_hold_feedback f WHERE f.hold_id = h.id) ORDER BY h.event_date, h.id`).all(addDays(today, -n), addDays(today, -n - MAKE_WINDOW));
    for (const x of due) {
      db.prepare('INSERT INTO catering_hold_feedback (hold_id, token) VALUES (?, ?)').run(x.id, crypto.randomBytes(18).toString('base64url'));
      audit(null, 'catering.feedback_link', `${x.name} (${x.event_date}): "How did we do?" link made${mail ? '' : ', waiting for email to be set up'}`, null);
      made += 1;
    }
  }
  if (n && mail && base) {
    const s = getSettings();
    const wait = db.prepare(`SELECT f.token, h.* FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id WHERE f.sent_at IS NULL AND f.rating IS NULL
      AND h.client_email <> '' AND h.event_date >= ? ORDER BY h.event_date, h.id`).all(addDays(today, -SEND_WINDOW));
    for (const x of wait) {
      const first = firstName(x);
      const r = await emailGuest(x.client_email, { kind: 'catering-feedback', businessName: s.business_name, subject: `How did we do, ${first}?`,
        message: `Hi ${first},\n\nThank you for having us cater ${x.name} on ${dayLabel(x.event_date)}. How did we do? It takes 10 seconds, and it helps a lot.`,
        link: linkOf(base, x.token), accent: s.accent, button: 'Rate your catering' }).catch(() => ({ ok: false }));
      if (!r?.ok) continue;
      db.prepare("UPDATE catering_hold_feedback SET sent_at = datetime('now') WHERE hold_id = ?").run(x.id);
      audit(null, 'catering.feedback_sent', `${x.name} (${x.event_date}): "How did we do?" emailed to the client`, null);
      sent += 1;
    }
  }
  return { made, sent, ...(await reviewAskSweep(mail)) };
}

/** Every event with a rating link, newest event first, with the average of the ratings. */
export function feedbackList(base) {
  const rows = db.prepare(`SELECT f.*, h.name, h.event_date, h.client_name, h.client_email FROM catering_hold_feedback f JOIN catering_holds h ON h.id = f.hold_id
    ORDER BY h.event_date DESC, h.id DESC LIMIT 100`).all();
  const rated = rows.filter((r) => r.rating);
  const askOn = reviewAskDays() > 0 && Boolean(getSettings().review_url); const oldest = daysAgo(SEND_WINDOW);
  const askOf = (r) => (r.review_sent_at ? 'asked' : r.review_ask_at ? 'waiting'
    : askOn && r.rating >= 4 && r.client_email && r.responded_at && r.responded_at >= oldest ? 'soon' : null);
  return { days: feedbackDays(), emailEnabled: emailEnabled(), ratedCount: rated.length,
    average: rated.length ? Math.round((rated.reduce((a, r) => a + r.rating, 0) / rated.length) * 10) / 10 : null,
    items: rows.map((r) => ({ holdId: r.hold_id, name: r.name, eventDate: r.event_date, clientName: r.client_name || '', clientEmail: r.client_email || '',
      status: r.rating ? 'rated' : r.sent_at ? 'sent' : 'waiting', rating: r.rating || null, comment: r.comment || '', low: Boolean(r.rating) && r.rating <= 2,
      link: linkOf(base, r.token), sentAt: r.sent_at || null, respondedAt: r.responded_at || null,
      reviewAsk: askOf(r), reviewAskedAt: r.review_sent_at || null, reviewAskMessage: askOf(r) === 'waiting' ? reviewAsk(r).message : null })) };
}

export function registerCaterRate({ app, staff, h }) {
  const { parse, requireAuth, notifyStaff, wrap, publicLimiter, publicBase } = h;
  const mgr = requireAuth('manager');
  const byToken = (t) => (/^[A-Za-z0-9_-]{20,40}$/.test(t || '') ? db.prepare(`SELECT f.*, h.name, h.event_date, h.client_name FROM catering_hold_feedback f
    JOIN catering_holds h ON h.id = f.hold_id WHERE f.token = ?`).get(t) : null);

  staff.get('/catering-holds/feedback', mgr, (req, res) => res.json(feedbackList(publicBase(req))));
  staff.post('/catering-holds/feedback-check', mgr, wrap(async (req, res) => {
    const r = await feedbackSweep(publicBase(req));
    if (r.made || r.sent || r.asked || r.reviewSent) notifyStaff('menu');
    res.json({ ...r, ...feedbackList(publicBase(req)) });
  }));

  app.get('/api/catering-rate/:token', publicLimiter, (req, res) => {
    const f = byToken(req.params.token);
    if (!f) return res.status(404).json({ error: 'Not found' });
    const s = getSettings();
    res.json({ title: `${f.name}, ${dayLabel(f.event_date)}`, name: f.client_name || '', business: { name: s.business_name, accent: s.accent, review: s.review_url || '' },
      rated: Boolean(f.rating), rebook: `${publicBase(req)}/catering-order${locQ()}` });
  });
  app.post('/api/catering-rate/:token', publicLimiter, (req, res) => {
    const f = byToken(req.params.token);
    if (!f) return res.status(404).json({ error: 'Not found' });
    const b = parse(z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(800).optional() }), req.body);
    if (f.rating) return res.json({ ok: true, already: true });
    db.prepare("UPDATE catering_hold_feedback SET rating = ?, comment = ?, responded_at = datetime('now') WHERE hold_id = ?").run(b.rating, b.comment || null, f.hold_id);
    const s = getSettings();
    audit(null, 'catering.rating', `${f.name} (${f.event_date}): ${b.rating} out of 5${b.comment ? ` "${b.comment}"` : ''}`, null);
    if (b.rating <= 2) {
      h.alertOwners?.(`${s.business_name}: low catering rating`, `${f.client_name || 'A client'} rated ${f.name} on ${dayLabel(f.event_date)} ${b.rating} out of 5${b.comment ? `: "${b.comment}"` : '.'} Give them a call.`,
        `catrate-${f.hold_id}`);
    }
    notifyStaff('menu');
    res.json({ ok: true, review: b.rating >= 4 ? s.review_url || '' : '' });
  });

  const PUBLIC = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');
  every('catering feedback', 60 * 60_000, () => forEachLocation(async () => { const r = await feedbackSweep(PUBLIC()); if (r.made || r.sent || r.asked || r.reviewSent) notifyStaff('menu'); }).catch(() => {}));
}
