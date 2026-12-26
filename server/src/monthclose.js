// Round 62 (lane D): close a finished month. Ported to Go in backend/internal/server/monthclose.go.
// - Table month_closes: one row per close; the month is closed while reopened_at is NULL.
// - POST /books/close {month: 'YYYY-MM', force?} (owner; the month must be over; audited books.close). Round 63: while the
//   close checklist (closecheck.js) has blocking items it answers 409 unless force is true.
//   Round 64: with month_pack_auto on, a successful close emails the accountant month pack (monthpack.js) and the
//   answer adds pack: {sent, text}; a failed send never fails the close.
// - POST /books/reopen {month, reason} (owner; reason required; audited books.reopen "November 2026: reason").
// - GET /books/closed (managers and accountants): the closed months with who closed them and when, and the last reopens.
// - monthClosedFor(day) / assertOpen(day): every write that would change money already counted in a closed month
//   calls assertOpen with the business day it belongs to and is refused with 409
//   "November 2026 is closed. The owner can reopen it in Books." (assertOpenAt for a UTC timestamp, assertOpenOrder
//   for an order's business day, assertOpenRange for a span of days). The guarded routes are listed in HANDOFF.md.
import { db, audit, registerSchema, localToday } from './db.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS month_closes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, closed_by INTEGER, closed_by_name TEXT, closed_at TEXT NOT NULL DEFAULT (datetime('now')),
  reopened_by INTEGER, reopened_by_name TEXT, reopened_at TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_month_closes_month ON month_closes(month);`);
});

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "2026-11" → "November 2026". */
export const monthLabel = (m) => `${NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const closedMsg = (m) => `${monthLabel(m)} is closed. The owner can reopen it in Books.`;
const isClosed = (m) => Boolean(db.prepare('SELECT 1 FROM month_closes WHERE month = ? AND reopened_at IS NULL').get(m));

/** The refusal message when the business day (YYYY-MM-DD) is in a closed month, else null. */
export function monthClosedFor(day) {
  const m = typeof day === 'string' ? day.slice(0, 7) : '';
  return MONTH.test(m) && isClosed(m) ? closedMsg(m) : null;
}
/** Throws 409 when the business day is in a closed month. */
export function assertOpen(day) { const msg = monthClosedFor(day); if (msg) throw err(msg, 409); }
/** Same for a UTC 'YYYY-MM-DD HH:MM:SS' timestamp (its business day in the location's time zone). */
export function assertOpenAt(ts) { if (ts) assertOpen(db.prepare('SELECT localdate(?) d').get(ts).d); }
/** Same for an order: its business day is the day it was created. */
export const assertOpenOrder = (o) => assertOpenAt(o?.created_at);
/** Throws 409 when any month from `from` to `to` (YYYY-MM-DD) is closed (the earliest one is named). */
export function assertOpenRange(from, to) {
  const r = db.prepare('SELECT month FROM month_closes WHERE reopened_at IS NULL AND month >= ? AND month <= ? ORDER BY month LIMIT 1').get(String(from).slice(0, 7), String(to).slice(0, 7));
  if (r) throw err(closedMsg(r.month), 409);
}

export function registerMonthClose({ staff, h }) {
  const { clientIp, requireAuth, notifyStaff, wrap } = h;
  const owner = requireAuth('owner');
  // checked by hand (not zod) so both servers give the same plain messages
  const monthOf = (body) => { const m = body?.month; if (typeof m !== 'string' || !MONTH.test(m)) throw err('Pick a month'); return m; };
  const view = (r) => ({ month: r.month, label: monthLabel(r.month), closedAt: r.closed_at, closedBy: r.closed_by_name || null,
    ...(r.reopened_at ? { reopenedAt: r.reopened_at, reopenedBy: r.reopened_by_name || null, reason: r.reason || '' } : {}) });
  const closedList = () => {
    const thisMonth = localToday().slice(0, 7);
    const y = Number(thisMonth.slice(0, 4)); const mo = Number(thisMonth.slice(5, 7));
    const last = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
    return {
      months: db.prepare('SELECT * FROM month_closes WHERE reopened_at IS NULL ORDER BY month DESC').all().map(view),
      reopened: db.prepare('SELECT * FROM month_closes WHERE reopened_at IS NOT NULL ORDER BY reopened_at DESC, id DESC LIMIT 20').all().map(view),
      lastMonth: last, lastMonthLabel: monthLabel(last), lastMonthClosed: isClosed(last),
    };
  };

  staff.get('/books/closed', requireAuth('manager'), (req, res) => res.json(closedList()));
  staff.post('/books/close', owner, wrap(async (req, res) => {
    const month = monthOf(req.body);
    if (month >= localToday().slice(0, 7)) throw err('You can only close a month that has ended.');
    if (isClosed(month)) throw err(`${monthLabel(month)} is already closed.`, 409);
    // round 63: blocking items from the close checklist (closecheck.js) need force: true
    const open = h.closeCheckBlocking ? h.closeCheckBlocking(month) : 0;
    if (open && req.body?.force !== true) throw err(`${monthLabel(month)} has ${open === 1 ? '1 thing' : `${open} things`} still open. Close it anyway with force.`, 409);
    db.prepare('INSERT INTO month_closes (month, closed_by, closed_by_name) VALUES (?, ?, ?)').run(month, req.user.id, req.user.name);
    audit(req.user, 'books.close', open ? `${monthLabel(month)} (closed with ${open === 1 ? '1 thing' : `${open} things`} still open)` : monthLabel(month), clientIp(req)); notifyStaff('books');
    // round 64: with month_pack_auto on, the accountant month pack (monthpack.js) goes out now; it never fails the close
    const pack = h.monthPackOnClose ? await h.monthPackOnClose(month, req.user, clientIp(req)) : null;
    res.json(pack ? { ...closedList(), pack } : closedList());
  }));
  staff.post('/books/reopen', owner, (req, res) => {
    const b = { month: monthOf(req.body), reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : '' };
    if (!b.reason) throw err('Say why you are reopening it');
    if (b.reason.length > 200) throw err('Keep the reason to 200 characters or fewer');
    const r = db.prepare('SELECT id FROM month_closes WHERE month = ? AND reopened_at IS NULL').get(b.month);
    if (!r) throw err(`${monthLabel(b.month)} is not closed.`, 409);
    db.prepare("UPDATE month_closes SET reopened_by = ?, reopened_by_name = ?, reopened_at = datetime('now'), reason = ? WHERE id = ?").run(req.user.id, req.user.name, b.reason, r.id);
    audit(req.user, 'books.reopen', `${monthLabel(b.month)}: ${b.reason}`, clientIp(req)); notifyStaff('books');
    res.json(closedList());
  });
}
