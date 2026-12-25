// Round 60: clients ask for a change from their catering quote page. Ported to Go in backend/internal/server/caterreq.go.
// - On the public quote page (/quote/<token>) an "Ask for a change" box: a message (up to 1000 characters) and their name
//   (optional). POST /api/catering-quote/:token/request {message, name?} keeps it in catering_quote_requests. Refused like
//   accepting is (404 bad link, 409 "This event is no longer booked. Contact us.", 410 when the quote expired), and also
//   409 "This event has already happened. Contact us." once the event day has passed. At most 5 requests per quote in an
//   hour (429), counted in the table so both servers agree.
// - Owners and managers get a phone alert (push tag cat-request-<id>, in the catering kind) and a Needs you item
//   ("Ann Sample asked for a change to Smith wedding") until it is answered.
// - The quote page answer lists the client's earlier requests and the answers (requests, oldest first), and says whether a
//   new one can be sent (canRequest).
// - Staff: GET /api/staff/catering-holds/:id/requests (managers) and POST /api/staff/catering-holds/requests/:id/reply
//   {message, emailClient} (managers): the answer is kept, the request counts as answered, it is audited
//   (catering.change_reply) and with emailClient the answer goes to the client's email (kind 'catering-reply', through
//   emailGuest so the sent emails log has it) with the quote link. A failed email answers 502 and nothing is kept.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { pushToUsers, emailEnabled, emailGuest } from './notify.js';
import { quoteTerms, quoteLink, dayLabel } from './caterhold.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS catering_quote_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, message TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '', ip TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), reply TEXT, replied_at TEXT, replied_by INTEGER,
    reply_emailed INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_catering_quote_requests ON catering_quote_requests (hold_id, id);`);
});

/** How many requests one quote can send in an hour. */
export const REQUESTS_PER_HOUR = 5;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
/** The first n characters, with "..." when cut. */
const short = (t, n) => (t.length > n ? `${t.slice(0, n - 3)}...` : t);
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
/** Who asked: the name they typed, else the client's name on the event, else "The client". */
const whoOf = (r, x) => r.name || x?.client_name || 'The client';

const publicView = (r) => ({ id: r.id, message: r.message, name: r.name, at: r.created_at, reply: r.replied_at ? r.reply : null, repliedAt: r.replied_at || null });
const staffView = (r, x) => ({ ...publicView(r), who: whoOf(r, x), answered: Boolean(r.replied_at), repliedBy: nameOf(r.replied_by), replyEmailed: r.reply_emailed === 1 });
const rowsOf = (holdId) => db.prepare('SELECT * FROM catering_quote_requests WHERE hold_id = ? ORDER BY id').all(holdId);

/** Why the client can't ask for a change right now (status and message), or null when they can. */
function closedWhy(x, today = localToday()) {
  if (!['held', 'used'].includes(x.status)) return { status: 409, msg: 'This event is no longer booked. Contact us.' };
  if (x.event_date < today) return { status: 409, msg: 'This event has already happened. Contact us.' };
  const t = quoteTerms(x, today);
  if (t.expired) return { status: 410, msg: `This quote expired on ${dayLabel(t.validUntil)}. Contact us and we will send you a new one.` };
  return null;
}

/** Open requests (not answered yet) for Needs you, oldest first. */
export function requestsOpen() {
  return db.prepare(`SELECT r.*, h.name hold_name, h.event_date, h.client_name FROM catering_quote_requests r JOIN catering_holds h ON h.id = r.hold_id
    WHERE r.replied_at IS NULL ORDER BY r.id`).all()
    .map((r) => ({ id: r.id, holdId: r.hold_id, title: `${whoOf(r, r)} asked for a change to ${r.hold_name}`,
      detail: `"${short(r.message, 200)}" The event is on ${r.event_date}. Answer it on the Scale for catering page.` }));
}

export function registerCaterReq({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff, wrap, publicLimiter } = h;
  const mgr = requireAuth('manager');
  h.cateringRequestsOpen = requestsOpen; // Needs you (autopilot.js)
  // added to the client's quote page answer (caterhold.js quotePublic)
  h.cateringRequestsPublic = (x) => ({ requests: rowsOf(x.id).map(publicView), canRequest: !closedWhy(x) });

  const byQuote = (t) => (/^[A-Za-z0-9_-]{20,40}$/.test(String(t || '')) ? db.prepare('SELECT * FROM catering_holds WHERE quote_token = ?').get(String(t)) : null);
  app.post('/api/catering-quote/:token/request', publicLimiter, (req, res) => {
    const x = byQuote(req.params.token);
    if (!x) throw err('This quote link is not valid. Ask us for a new one.', 404);
    const b = parse(z.object({ message: z.string().max(5000).default(''), name: z.string().max(500).default('') }), req.body);
    const why = closedWhy(x);
    if (why) throw err(why.msg, why.status);
    const message = b.message.trim();
    if (!message) throw err('Write what you would like to change.');
    if (message.length > 1000) throw err('Keep your message under 1000 characters');
    const name = b.name.trim().replace(/\s+/g, ' ');
    if (name.length > 80) throw err('Keep your name under 80 characters');
    const recent = db.prepare('SELECT COUNT(*) n FROM catering_quote_requests WHERE hold_id = ? AND created_at >= ?').get(x.id, sqlTs(Date.now() - 3600_000)).n;
    if (recent >= REQUESTS_PER_HOUR) throw err('You have sent a lot of messages in the last hour. Wait a little, or call us.', 429);
    const ip = clientIp(req) || null;
    const id = Number(db.prepare('INSERT INTO catering_quote_requests (hold_id, message, name, ip) VALUES (?,?,?,?)').run(x.id, message, name, ip).lastInsertRowid);
    const r = db.prepare('SELECT * FROM catering_quote_requests WHERE id = ?').get(id);
    const who = whoOf(r, x);
    audit(null, 'catering.change_request', `${x.name} (${x.event_date}): ${who} asked for a change: ${short(message, 200)}`, ip);
    notifyStaff('menu');
    pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: change asked for a quote`,
      body: `${who} asked for a change to ${x.name} on ${dayLabel(x.event_date)}: "${short(message, 140)}" Answer it on the Scale for catering page.`,
      tag: `cat-request-${id}`, url: '/catering-scale' }).catch(() => {});
    res.json({ ok: true, text: 'Thank you! We got your message and will get back to you soon.', request: publicView(r), requests: rowsOf(x.id).map(publicView) });
  });

  const holdOf = (id) => db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(id);
  staff.get('/catering-holds/:id/requests', mgr, (req, res) => {
    const x = holdOf(idParam(req));
    if (!x) throw err('Not found', 404);
    const list = rowsOf(x.id).map((r) => staffView(r, x));
    res.json({ requests: list, openCount: list.filter((r) => !r.answered).length, emailEnabled: emailEnabled(), clientEmail: x.client_email || '' });
  });
  staff.post('/catering-holds/requests/:id/reply', mgr, wrap(async (req, res) => {
    const b = parse(z.object({ message: z.string().max(5000).default(''), emailClient: z.boolean().default(false) }), req.body);
    const r = db.prepare('SELECT * FROM catering_quote_requests WHERE id = ?').get(idParam(req));
    if (!r) throw err('Not found', 404);
    const x = holdOf(r.hold_id);
    if (!x) throw err('Not found', 404);
    if (r.replied_at) throw err('This request is already answered.', 409);
    const answer = b.message.trim();
    if (!answer) throw err('Write your answer');
    if (answer.length > 2000) throw err('Keep your answer under 2000 characters');
    const who = whoOf(r, x);
    let emailed = false;
    if (b.emailClient) {
      if (!x.client_email) throw err("Add the client's email address first");
      if (!emailEnabled()) throw err("Email isn't set up, so this can't be sent. Untick \"Email the client\" and tell them yourself.");
      const s = getSettings(); const base = h.publicBase(req);
      const link = quoteLink(x, base);
      const tail = [link ? 'You can see your quote with the button below.' : '', s.business_phone ? `Questions? Call us at ${s.business_phone}.` : ''].filter(Boolean).join(' ');
      const message = `Hi ${x.client_name || r.name || 'there'},\n\nYou asked about ${x.name} on ${dayLabel(x.event_date)}:\n"${r.message}"\n\n${answer}${tail ? `\n\n${tail}` : ''}`;
      const sent = await emailGuest(x.client_email, { kind: 'catering-reply', businessName: s.business_name, subject: `About your quote for ${x.name}`, message,
        link: link || base, accent: s.accent, button: link ? 'See your quote' : 'Visit us' }).catch(() => ({ ok: false }));
      if (!sent?.ok) throw err("The email couldn't be sent. Try again in a minute.", 502);
      emailed = true;
    }
    db.prepare("UPDATE catering_quote_requests SET reply = ?, replied_at = datetime('now'), replied_by = ?, reply_emailed = ? WHERE id = ?").run(answer, req.user.id, emailed ? 1 : 0, r.id);
    audit(req.user, 'catering.change_reply', `${x.name} (${x.event_date}): answered ${who}'s request${emailed ? ', emailed to the client' : ''}`, clientIp(req));
    notifyStaff('menu');
    const y = db.prepare('SELECT * FROM catering_quote_requests WHERE id = ?').get(r.id);
    res.json({ ok: true, emailed, request: staffView(y, x), openCount: db.prepare('SELECT COUNT(*) n FROM catering_quote_requests WHERE hold_id = ? AND replied_at IS NULL').get(x.id).n });
  }));
}
