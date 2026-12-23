// Round 44: lock change follow-up. When a key, fob or alarm code goes missing (someone answers "Not anymore" at the
// key check-in, a manager marks it lost, or someone is turned off while still holding it), BuzzHub opens a task:
// change the lock, reprogram the fob, or change the alarm code. Managers see the list on the Keys tab and mark each
// one done (date, cost, who did it). Open ones older than a week show in the Command Center's "Needs you".
import { z } from 'zod';
import { db, audit, registerSchema, localToday } from './db.js';

registerSchema((db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS lock_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, loan_id INTEGER NOT NULL UNIQUE, gear_id INTEGER NOT NULL, reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', opened_at TEXT NOT NULL DEFAULT (datetime('now')), done_on TEXT, done_by INTEGER, done_at TEXT, cost_cents INTEGER, vendor TEXT, note TEXT)`);
});

export const LOCK_TASK = { key: 'Change the lock', fob: 'Reprogram the fob', alarm_code: 'Change the alarm code' };
export const LOCK_LATE_DAYS = 7;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const hoursSince = (sql) => Math.max(0, (Date.now() - Date.parse(`${String(sql).replace(' ', 'T')}Z`)) / 3600000);
const opt = (max) => z.string().trim().max(max).optional();

export function registerLockChanges({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');

  /** Open a lock change for this loan if it was a key, fob or alarm code (once per loan). True if one was opened. */
  h.lockChangeOpen = (loanId, reason) => {
    const l = db.prepare('SELECT l.id, l.gear_id, g.kind FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.id = ?').get(loanId);
    if (!l || !LOCK_TASK[l.kind]) return false;
    return db.prepare('INSERT OR IGNORE INTO lock_changes (loan_id, gear_id, reason) VALUES (?, ?, ?)').run(l.id, l.gear_id, reason).changes > 0;
  };
  /** Someone was turned off still holding keys, fobs or codes: one task for each. */
  h.lockChangesForLeaver = (userId) => {
    const loans = db.prepare(`SELECT l.id FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL AND g.active = 1 AND g.kind IN ('key', 'fob', 'alarm_code') ORDER BY l.id`).all(userId);
    let n = 0;
    for (const l of loans) if (h.lockChangeOpen(l.id, 'left')) n += 1;
    return n;
  };
  /** The item turned out not to be missing ("They still have it"): no change needed. */
  h.lockChangeDrop = (loanId, byUser) => {
    db.prepare("UPDATE lock_changes SET status = 'skipped', done_at = datetime('now'), done_by = ?, note = 'They still have it' WHERE loan_id = ? AND status = 'open'").run(byUser?.id || null, loanId);
  };
  /** How many have been open longer than a week (for "Needs you"). */
  h.lockChangesLate = () => db.prepare(`SELECT COUNT(*) n FROM lock_changes WHERE status = 'open' AND opened_at <= datetime('now', '-${LOCK_LATE_DAYS} days')`).get().n;

  const view = (r) => {
    const daysOpen = Math.floor(hoursSince(r.opened_at) / 24);
    return { id: r.id, loanId: r.loan_id, gearId: r.gear_id, name: r.name, kind: r.kind, tag: r.tag || null, task: LOCK_TASK[r.kind] || 'Change the lock', holder: r.holder || null, reason: r.reason,
      openedAt: r.opened_at, daysOpen, late: r.status === 'open' && daysOpen >= LOCK_LATE_DAYS, status: r.status, doneOn: r.done_on, doneBy: r.done_by_name || null,
      costCents: r.cost_cents, vendor: r.vendor, note: r.note };
  };
  const SELECT = `SELECT c.*, g.name, g.kind, g.tag, u.name holder, d.name done_by_name FROM lock_changes c JOIN gear g ON g.id = c.gear_id
    LEFT JOIN gear_loans l ON l.id = c.loan_id LEFT JOIN users u ON u.id = l.user_id LEFT JOIN users d ON d.id = c.done_by`;
  staff.get('/office/lock-changes', mgr, (req, res) => {
    const open = db.prepare(`${SELECT} WHERE c.status = 'open' ORDER BY c.id`).all().map(view);
    const done = db.prepare(`${SELECT} WHERE c.status <> 'open' AND c.done_at >= datetime('now', '-365 days') ORDER BY c.done_at DESC, c.id DESC LIMIT 20`).all().map(view);
    res.json({ open, done, lateDays: LOCK_LATE_DAYS, counts: { open: open.length, late: open.filter((x) => x.late).length } });
  });
  const openOne = (req) => {
    const c = db.prepare(`${SELECT} WHERE c.id = ?`).get(idParam(req));
    if (!c) throw err('Not found', 404);
    if (c.status !== 'open') throw err('This one is already closed', 409);
    return c;
  };
  staff.post('/office/lock-changes/:id/done', mgr, (req, res) => {
    const b = parse(z.object({ doneOn: z.string().regex(DAY, 'Pick a date').optional(), costCents: z.number().int().min(0).max(10_000_000).optional(), vendor: opt(80), note: opt(300) }), req.body);
    const c = openOne(req);
    const today = localToday();
    if (b.doneOn && b.doneOn > today) throw err("The date can't be in the future");
    db.prepare("UPDATE lock_changes SET status = 'done', done_on = ?, done_by = ?, done_at = datetime('now'), cost_cents = ?, vendor = ?, note = ? WHERE id = ?")
      .run(b.doneOn || today, req.user.id, b.costCents ?? null, b.vendor || null, b.note || null, c.id);
    const cost = b.costCents ? ` ($${(b.costCents / 100).toFixed(2)})` : '';
    audit(req.user, 'lock.done', `${LOCK_TASK[c.kind] || 'Change the lock'}: ${c.name}${cost}`, clientIp(req));
    notifyStaff('office'); res.json({ ok: true });
  });
  staff.post('/office/lock-changes/:id/skip', mgr, (req, res) => {
    const b = parse(z.object({ note: opt(300) }), req.body || {});
    const c = openOne(req);
    db.prepare("UPDATE lock_changes SET status = 'skipped', done_by = ?, done_at = datetime('now'), note = ? WHERE id = ?").run(req.user.id, b.note || null, c.id);
    audit(req.user, 'lock.skip', `${LOCK_TASK[c.kind] || 'Change the lock'}: ${c.name}`, clientIp(req));
    notifyStaff('office'); res.json({ ok: true });
  });

  /** A manager marks something that is signed out as lost (same as the holder answering "Not anymore"). */
  staff.post('/office/gear/loans/:id/lost', mgr, (req, res) => {
    const l = db.prepare('SELECT l.*, g.name, g.kind, u.name user_name FROM gear_loans l JOIN gear g ON g.id = l.gear_id LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?').get(idParam(req));
    if (!l) throw err('Not found', 404);
    if (l.back_at) throw err('It is not signed out', 409);
    if (l.gone_at) throw err('It is already marked as lost', 409);
    db.prepare("UPDATE gear_loans SET gone_at = datetime('now'), check_pending = 0 WHERE id = ?").run(l.id);
    audit(req.user, 'gear.lost', `${l.name} (${l.user_name || 'someone'})`, clientIp(req));
    const opened = h.lockChangeOpen(l.id, 'lost');
    notifyStaff('office'); res.json({ ok: true, lockChange: opened });
  });
}
