// Sent emails log (round 59). Every email BuzzHub sends goes through emailGuest / sendBuiltEmail (notify.js), which
// records each attempt here: when, to, subject, kind (a short label from the caller such as 'receipt',
// 'catering-followup' or 'price-question'; 'email' when it gave none), sent or failed with the error, and what is needed
// to send it again (from, subject, text and html; a body over 100,000 characters is cut, and the html is then left out so
// a resend goes as plain text).
// - GET /emails?status=sent|failed&kind=&days=1-90 (owners and managers; default the last 30 days, newest first, at most
//   200): to / subject / kind / status only. The body and the error are only on GET /emails/:id.
// - POST /emails/:id/retry (owners and managers): only an email that failed, not once a later try of it went out, at most
//   once a minute per email; sends it again the same way and records a new attempt linked to the first one (retry_of).
//   Audited email.retry.
// - Needs you (autopilot.js, h.emailsFailing): 3 or more emails that failed in the last 24 hours and were not sent on a
//   later try.
// - Kept 90 days: job "sent emails cleanup" (both autopilot job lists).
import { db, audit, registerSchema, forEachLocation } from './db.js';
import { emailEnabled, sendBuiltEmail, setEmailLogger } from './notify.js';
import { every } from './autopilot.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS email_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), kind TEXT NOT NULL DEFAULT 'email',
    to_addr TEXT NOT NULL DEFAULT '', from_addr TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, error TEXT, text_body TEXT NOT NULL DEFAULT '',
    html_body TEXT, unsubscribe TEXT, body_cut INTEGER NOT NULL DEFAULT 0, retry_of INTEGER, user_id INTEGER);
  CREATE INDEX IF NOT EXISTS idx_email_log_at ON email_log (at);
  CREATE INDEX IF NOT EXISTS idx_email_log_retry ON email_log (retry_of);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
/** Longest body kept (characters). */
export const EMAIL_BODY_CAP = 100_000;
/** Days the log is kept. */
export const EMAIL_KEEP_DAYS = 90;
/** Failed emails in 24 hours that make a Needs you item. */
export const EMAIL_FAIL_ALERT = 3;
const LIST_MAX = 200;
const ts = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

setEmailLogger(({ mail, kind, unsubscribe, ok, error, retryOf, userId }) => {
  const text = String(mail.text ?? ''); const html = mail.html == null ? '' : String(mail.html);
  const cut = text.length > EMAIL_BODY_CAP || html.length > EMAIL_BODY_CAP;
  return Number(db.prepare(`INSERT INTO email_log (kind, to_addr, from_addr, subject, status, error, text_body, html_body, unsubscribe, body_cut, retry_of, user_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(String(kind || 'email').slice(0, 40), String(mail.to ?? ''), String(mail.from ?? ''), String(mail.subject ?? ''), ok ? 'sent' : 'failed',
    ok ? null : String(error || 'The email could not be sent.').slice(0, 500), text.slice(0, EMAIL_BODY_CAP), html && html.length <= EMAIL_BODY_CAP ? html : null, unsubscribe || null, cut ? 1 : 0,
    retryOf ?? null, userId ?? null).lastInsertRowid);
});

const rootOf = (r) => r.retry_of ?? r.id;
/** The first attempts (roots) that went out on a later try. */
const resentRoots = () => new Set(db.prepare("SELECT DISTINCT retry_of r FROM email_log WHERE retry_of IS NOT NULL AND status = 'sent'").all().map((x) => Number(x.r)));
const rowView = (r, resent) => {
  const done = r.status === 'failed' && resent.has(rootOf(r));
  return { id: r.id, at: r.at, to: r.to_addr, subject: r.subject, kind: r.kind, status: r.status, retryOf: r.retry_of ?? null, resent: done, canRetry: r.status === 'failed' && !done };
};

/** Failed emails (counted once with their retries) in the last 24 hours that no later try sent. */
export function failedEmails24h() {
  return Number(db.prepare(`SELECT COUNT(DISTINCT COALESCE(e.retry_of, e.id)) n FROM email_log e WHERE e.status = 'failed' AND e.at >= ?
    AND NOT EXISTS (SELECT 1 FROM email_log s WHERE s.status = 'sent' AND s.retry_of = COALESCE(e.retry_of, e.id))`).get(ts(Date.now() - 86_400_000)).n);
}

/** Needs you: one item when 3 or more emails failed in the last 24 hours. */
export function emailsFailing() {
  const n = failedEmails24h();
  return n >= EMAIL_FAIL_ALERT ? { count: n, title: `${n} emails could not be sent`, text: 'In the last 24 hours. Open Settings, Sent emails, to see why and send them again.' } : null;
}

/** The list. q: {status, kind, days} from the query string. */
export function emailList(q) {
  const status = q.status === undefined ? '' : String(q.status);
  if (status !== '' && status !== 'sent' && status !== 'failed') throw err('Pick sent or failed');
  const kind = q.kind === undefined ? '' : String(q.kind).trim();
  if (kind.length > 40) throw err('That kind is too long');
  const days = q.days === undefined || q.days === '' ? 30 : Number(q.days);
  if (!Number.isInteger(days) || days < 1 || days > EMAIL_KEEP_DAYS) throw err(`Pick 1 to ${EMAIL_KEEP_DAYS} days`);
  const where = ['at >= ?']; const args = [ts(Date.now() - days * 86_400_000)];
  if (status) { where.push('status = ?'); args.push(status); }
  if (kind) { where.push('kind = ?'); args.push(kind); }
  const resent = resentRoots();
  const emails = db.prepare(`SELECT * FROM email_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${LIST_MAX}`).all(...args).map((r) => rowView(r, resent));
  const kinds = db.prepare('SELECT DISTINCT kind FROM email_log').all().map((r) => r.kind).sort();
  return { days, status, kind, emails, count: emails.length, max: LIST_MAX, kinds, failed24h: failedEmails24h(), emailEnabled: emailEnabled() };
}

/** One email with its body and every try of it. */
export function emailDetail(id) {
  const r = db.prepare('SELECT * FROM email_log WHERE id = ?').get(id);
  if (!r) throw err('Not found', 404);
  const root = rootOf(r);
  const resent = resentRoots();
  const attempts = db.prepare('SELECT e.id, e.at, e.status, e.error, u.name FROM email_log e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ? OR e.retry_of = ? ORDER BY e.id').all(root, root)
    .map((a) => ({ id: a.id, at: a.at, status: a.status, error: a.error ?? null, by: a.name ?? null }));
  return { ...rowView(r, resent), from: r.from_addr, error: r.error ?? null, text: r.text_body, html: r.html_body ?? null, bodyCut: r.body_cut === 1, root, attempts };
}

/** Sends a failed email again. Answers {ok, status, error, id, retryOf, text}. */
export async function emailRetry(id, user, ip = null) {
  const r = db.prepare('SELECT * FROM email_log WHERE id = ?').get(id);
  if (!r) throw err('Not found', 404);
  if (r.status !== 'failed') throw err('Only an email that failed can be sent again.', 409);
  const root = rootOf(r);
  if (resentRoots().has(root)) throw err('This email already went out on a later try.', 409);
  if (db.prepare('SELECT 1 FROM email_log WHERE retry_of = ? AND at >= ?').get(root, ts(Date.now() - 60_000))) throw err('This email was just tried again. Wait a minute before trying once more.', 429);
  if (!emailEnabled()) throw err('Email is not set up. Add SMTP settings in Railway.', 503);
  const mail = { from: r.from_addr, to: r.to_addr, subject: r.subject, text: r.text_body, ...(r.html_body ? { html: r.html_body } : {}),
    ...(r.unsubscribe ? { headers: { 'List-Unsubscribe': `<${r.unsubscribe}>` } } : {}) };
  const x = await sendBuiltEmail(mail, { kind: r.kind, unsubscribe: r.unsubscribe, retryOf: root, userId: user.id });
  audit(user, 'email.retry', `${r.kind} email to ${r.to_addr} ("${r.subject}"): ${x.ok ? 'sent' : `failed again (${x.error})`}`, ip);
  return { ok: x.ok, status: x.ok ? 'sent' : 'failed', error: x.ok ? null : x.error, id: x.logId, retryOf: root, text: x.ok ? 'Sent.' : `It didn't go out again: ${x.error}` };
}

/** Deletes log rows older than 90 days. */
export function emailLogPrune() {
  return db.prepare('DELETE FROM email_log WHERE at < ?').run(ts(Date.now() - EMAIL_KEEP_DAYS * 86_400_000)).changes;
}

export function registerEmailLog({ staff, h }) {
  const { requireAuth, wrap, idParam, clientIp } = h;
  const mgr = requireAuth('manager');
  h.emailsFailing = emailsFailing; // "Needs you" in the Command Center (autopilot.js)
  staff.get('/emails', mgr, (req, res) => res.json(emailList(req.query)));
  staff.get('/emails/:id', mgr, (req, res) => res.json(emailDetail(idParam(req))));
  staff.post('/emails/:id/retry', mgr, wrap(async (req, res) => { const r = await emailRetry(idParam(req), req.user, clientIp(req)); h.notifyStaff('emails'); res.json(r); }));
  every('sent emails cleanup', 6 * 60 * 60_000, () => forEachLocation(() => { emailLogPrune(); }).catch(() => {}));
}
