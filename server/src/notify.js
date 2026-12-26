// Free notification channels: Web Push (browser/phone notifications) and optional email via your own SMTP.
import * as webpush from 'web-push';
import nodemailer from 'nodemailer';
import { mailTestBase } from './fakeproviders.js';
import { db, getVapidKeys, forEachLocation } from './db.js';
import { every } from './autopilot.js';
import { pushKindOf, pushKindAlways, holdForQuiet } from './pushchoices.js';

const vapid = getVapidKeys(() => webpush.generateVAPIDKeys());
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:alerts@buzzhub.app', vapid.publicKey, vapid.privateKey);
export const VAPID_PUBLIC_KEY = vapid.publicKey;

/* ---------- Web Push ---------- */
/** Save a phone/browser for alerts. Linked to a waitlist visit, a customer account, or both. */
export function saveSubscription({ guestId = null, customerId = null }, sub) {
  const col = customerId ? 'customer_id' : 'guest_id';
  const owner = customerId || guestId;
  const existing = db.prepare(`SELECT id FROM push_subs WHERE ${col} = ? ORDER BY id`).all(owner);
  if (existing.length >= 3) db.prepare('DELETE FROM push_subs WHERE id = ?').run(existing[0].id);
  db.prepare(`INSERT INTO push_subs (guest_id, customer_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET guest_id = COALESCE(excluded.guest_id, guest_id), customer_id = COALESCE(excluded.customer_id, customer_id), p256dh = excluded.p256dh, auth = excluded.auth`)
    .run(guestId, customerId, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
}

async function sendTo(subs, payload) {
  const body = JSON.stringify(payload);
  const seen = new Set();
  const unique = subs.filter((s) => !seen.has(s.endpoint) && seen.add(s.endpoint));
  const results = await Promise.allSettled(unique.map((s) =>
    webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, { TTL: 900, urgency: 'high' })
      .catch((err) => {
        if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id = ?').run(s.id);
        throw err;
      })));
  return { sent: results.filter((r) => r.status === 'fulfilled').length, devices: unique.length };
}

export function devicesForGuest(guestId) {
  const g = db.prepare('SELECT customer_id FROM guests WHERE id = ?').get(guestId);
  return db.prepare('SELECT * FROM push_subs WHERE guest_id = ? OR (customer_id IS NOT NULL AND customer_id = ?)').all(guestId, g?.customer_id ?? -1);
}
export const pushToGuest = (guestId, payload) => sendTo(devicesForGuest(guestId), payload);
export const pushToCustomer = (customerId, payload) => sendTo(db.prepare('SELECT * FROM push_subs WHERE customer_id = ?').all(customerId), payload);

/** Security alerts to staff phones. roles: which roles get it; onlyUser: limit to one person. */
// Managers and owners who turned this kind of alert off (pushchoices.js) are skipped, unless the kind is always on.
// Those in their quiet hours get it kept for later instead (holdForQuiet), unless the kind is always on.
export const pushToUsers = (roles, payload, onlyUser = null) => {
  const kind = pushKindOf(payload?.tag); const skip = !pushKindAlways(kind);
  const held = skip ? holdForQuiet(roles, payload, kind, onlyUser) : [];
  return sendTo(
    db.prepare(`SELECT p.* FROM push_subs p JOIN users u ON u.id = p.user_id WHERE u.active = 1 AND u.role IN (${roles.map(() => '?').join(',')}) ${onlyUser ? 'AND u.id = ?' : ''}
      ${skip ? "AND NOT (u.role IN ('manager','owner') AND EXISTS (SELECT 1 FROM push_choices_off o WHERE o.user_id = u.id AND o.kind = ?))" : ''}
      ${held.length ? `AND u.id NOT IN (${held.map(() => '?').join(',')})` : ''}`)
      .all(...roles, ...(onlyUser ? [onlyUser] : []), ...(skip ? [kind] : []), ...held),
    payload,
  );
};
/** One person's own phones, whatever their alert choices (the quiet hours summary). */
export const pushToOneUser = (uid, payload) => sendTo(db.prepare('SELECT p.* FROM push_subs p JOIN users u ON u.id = p.user_id WHERE u.active = 1 AND u.id = ?').all(uid), payload);

export function forgetGuestDevices(guestId) {
  db.prepare('DELETE FROM push_subs WHERE guest_id = ? AND customer_id IS NULL').run(guestId);
}

// Clean out subscriptions for guests who left more than a day ago.
every('push-cleanup', 3_600_000, () => forEachLocation(() => {
  db.prepare("DELETE FROM push_subs WHERE customer_id IS NULL AND guest_id IN (SELECT id FROM guests WHERE closed_at IS NOT NULL AND closed_at < datetime('now','-1 day'))").run();
}));

/* ---------- Email (optional, uses the business's own mailbox, e.g. a free Gmail app password) ---------- */
const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;
const mailer = SMTP_HOST && SMTP_USER && SMTP_PASS
  ? nodemailer.createTransport({ host: SMTP_HOST, port: Number(SMTP_PORT || 587), secure: Number(SMTP_PORT) === 465, auth: { user: SMTP_USER, pass: SMTP_PASS } })
  : null;
/** Email can go out: SMTP is set up, or (tests only) the fake mail server override in fakeproviders.js is on. */
export const emailEnabled = () => Boolean(mailer) || Boolean(mailTestBase());

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** emaillog.js records every email that goes out here (round 59: the sent emails log). */
let emailLogger = null;
export const setEmailLogger = (fn) => { emailLogger = fn; };

/* Attachments (round 60): only CSV and plain text files, at most 3 (round 64: 6 for the accountant month pack), 2 MB in all, names made safe. Each is
 * {filename, contentType, content} (content: a Buffer or a string, sent as UTF-8). */
export const ATTACH_TYPES = ['text/csv', 'text/plain'];
export const ATTACH_MAX_FILES = 3;
/** Round 64: email kinds allowed more files (same 2 MB cap). The accountant month pack (monthpack.js) carries six CSVs,
 * one per report, so the accountant opens each as its own spreadsheet. */
export const ATTACH_MAX_FILES_BY_KIND = { 'accountant-month-pack': 6 };
export const ATTACH_MAX_BYTES = 2 * 1024 * 1024;
/** A file name safe for an email: no folders, only letters, digits, dot, dash, underscore and spaces, at most 100. */
export function safeFilename(name) {
  const s = String(name ?? '').split(/[\\/]/).pop().replace(/[^A-Za-z0-9._ -]/gu, '_').replace(/ {2,}/g, ' ').replace(/^[. ]+/, '').replace(/ +$/, '').slice(0, 100);
  return s || 'attachment';
}
/** The attachments checked and made safe ([] for none). Throws (status 400) when one is not allowed. */
export function cleanAttachments(list, kind = '') {
  if (list == null) return [];
  if (!Array.isArray(list)) throw Object.assign(new Error('Attachments must be a list'), { status: 400 });
  const max = Object.hasOwn(ATTACH_MAX_FILES_BY_KIND, kind) ? ATTACH_MAX_FILES_BY_KIND[kind] : ATTACH_MAX_FILES;
  if (list.length > max) throw Object.assign(new Error(`At most ${max} files can be attached`), { status: 400 });
  let total = 0;
  const out = list.map((a) => {
    const type = String(a?.contentType ?? '').split(';')[0].trim().toLowerCase();
    if (!ATTACH_TYPES.includes(type)) throw Object.assign(new Error('Only CSV and plain text files can be attached'), { status: 400 });
    const content = Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content ?? ''), 'utf8');
    total += content.length;
    return { filename: safeFilename(a.filename), contentType: type, content };
  });
  if (total > ATTACH_MAX_BYTES) throw Object.assign(new Error('Attachments can be at most 2 MB in all'), { status: 400 });
  return out;
}

/** kind: a short label for the sent emails log ('receipt', 'catering-followup', ...). mono: the message keeps its line
 * breaks and lines up like a table (the accountant summary). Throws when the email fails, as before. */
export async function emailGuest(to, { businessName, subject, message, link, accent = '#ffb020', button = 'Open my buzzer', unsubscribe = null, kind = 'email', mono = false, attachments = null }) {
  const files = cleanAttachments(attachments, kind);
  const fake = mailTestBase();
  if ((!mailer && !fake) || !to) return { ok: false };
  const mail = {
    from: SMTP_FROM || `"${businessName.replace(/"/g, '')}" <${SMTP_USER || 'test@localhost'}>`,
    to,
    subject: `${businessName}: ${subject}`,
    text: `${message}\n\n${button}: ${link}${unsubscribe ? `\n\nNo longer want offers? Unsubscribe: ${unsubscribe}` : ''}`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;padding:24px">
      <h2 style="margin:0 0 8px">${esc(subject)}</h2><p style="font-size:${mono ? '13px;white-space:pre-wrap;font-family:ui-monospace,Menlo,Consolas,monospace' : '16px'};color:#333">${esc(message)}</p>
      <p><a href="${esc(link)}" style="display:inline-block;background:${esc(accent)};color:#1a1406;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:700">${esc(button)}</a></p>
      <p style="color:#888;font-size:12px">${esc(businessName)}${unsubscribe ? ` · <a href="${esc(unsubscribe)}" style="color:#888">Unsubscribe from offers</a>` : ''}</p></div>`,
    ...(unsubscribe ? { headers: { 'List-Unsubscribe': `<${unsubscribe}>` } } : {}),
    ...(files.length ? { attachments: files } : {}),
  };
  const r = await sendBuiltEmail(mail, { kind, unsubscribe });
  if (!r.ok) throw new Error(r.error);
  return { ok: true };
}

/** Sends an email that is already built ({from, to, subject, text, html?, headers?, attachments?}) and records the attempt in the sent
 * emails log (emaillog.js); a resend from that log comes here too (retryOf: the first attempt, userId: who asked).
 * Never throws: answers {ok, error, logId}. */
export async function sendBuiltEmail(mail, { kind = 'email', unsubscribe = null, retryOf = null, userId = null } = {}) {
  const fake = mailTestBase();
  let error = null;
  try {
    if (fake) {
      // TEST ONLY: the contract test's fake mail server (fakeproviders.js)
      const r = await fetch(`${fake}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.MAIL_API_KEY}` },
        body: JSON.stringify(mail.attachments?.length ? { ...mail, attachments: mail.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content.toString('base64') })) } : mail),
        signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`The test mail server answered ${r.status}`);
    } else if (mailer) await mailer.sendMail(mail);
    else throw new Error('Email is not set up.');
  } catch (e) { error = String(e?.message || e || 'The email could not be sent.'); }
  let logId = null;
  try { logId = emailLogger ? emailLogger({ mail, kind, unsubscribe, ok: !error, error, retryOf, userId }) : null; } catch (e) { console.error('email log', e.message); }
  return { ok: !error, error, logId };
}
