// Round 43: key check-in every 3 months. Everyone holding keys, fobs, alarm codes or other signed-out gear is asked
// to confirm they still have each one ("Do you still have: Front door key? Yes / Not anymore"). They answer on the
// lock screen after their PIN, or in the app. "Not anymore" flags the item for managers right away; anyone who hasn't
// answered after 7 days is listed for managers, who get one reminder per round. The round opens on its own every
// 90 days (setting gear_checkin, on by default), or a manager can ask now.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, localDateOf, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  const cols = db.prepare('PRAGMA table_info(gear_loans)').all().map((c) => c.name);
  if (!cols.includes('check_round')) db.exec('ALTER TABLE gear_loans ADD COLUMN check_round INTEGER');
  if (!cols.includes('check_asked_at')) db.exec('ALTER TABLE gear_loans ADD COLUMN check_asked_at TEXT');
  if (!cols.includes('check_pending')) db.exec('ALTER TABLE gear_loans ADD COLUMN check_pending INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('confirmed_at')) db.exec('ALTER TABLE gear_loans ADD COLUMN confirmed_at TEXT');
  if (!cols.includes('gone_at')) db.exec('ALTER TABLE gear_loans ADD COLUMN gone_at TEXT');
  db.exec('CREATE TABLE IF NOT EXISTS gear_check_rounds (id INTEGER PRIMARY KEY AUTOINCREMENT, opened_at TEXT NOT NULL, opened_by INTEGER, asked INTEGER NOT NULL DEFAULT 0, reminded_at TEXT)');
});

export const GEAR_CHECK_EVERY_DAYS = 90;
export const GEAR_CHECK_LATE_DAYS = 7;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const hoursSince = (sql) => Math.max(0, (Date.now() - Date.parse(`${String(sql).replace(' ', 'T')}Z`)) / 3600000);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const first = (name) => String(name || '').split(' ')[0];
// open loans that can be asked: still out, not already waiting for an answer, not flagged, active gear and person
const ASKABLE = 'FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.back_at IS NULL AND l.gone_at IS NULL AND l.check_pending = 0 AND g.active = 1 AND u.active = 1';

export function registerKeyCheck({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;
  const tellManagers = (title, body, tag) => pushToUsers(['manager', 'owner'], { title, body, tag, url: '/office' }).catch(() => {});

  /** Ask everyone about everything they hold. Returns how many items were asked about (0: nothing to ask). */
  const openRound = (byUser, ip = null) => {
    const ids = db.prepare(`SELECT l.id ${ASKABLE} ORDER BY l.id`).all().map((r) => r.id);
    if (!ids.length) return 0;
    const rid = Number(db.prepare("INSERT INTO gear_check_rounds (opened_at, opened_by, asked) VALUES (datetime('now'), ?, ?)").run(byUser?.id || null, ids.length).lastInsertRowid);
    const ask = db.prepare("UPDATE gear_loans SET check_round = ?, check_asked_at = datetime('now'), check_pending = 1 WHERE id = ?");
    for (const id of ids) ask.run(rid, id);
    audit(byUser || null, 'gear.checkin_round', `${ids.length} item${ids.length === 1 ? '' : 's'}`, ip);
    notifyStaff('office');
    return ids.length;
  };
  /** When the next round opens on its own: 90 days after the last one (or after the oldest item still out). */
  const roundBase = () => {
    const last = db.prepare('SELECT opened_at FROM gear_check_rounds ORDER BY id DESC LIMIT 1').get();
    if (last) return last.opened_at;
    return db.prepare(`SELECT MIN(l.out_at) m ${ASKABLE}`).get()?.m || null;
  };

  h.gearCheckSweep = () => {
    if (getSettings().gear_checkin === '0') return 0;
    let n = 0;
    const base = roundBase();
    if (base && hoursSince(base) >= GEAR_CHECK_EVERY_DAYS * 24) n += openRound(null);
    const r = db.prepare('SELECT * FROM gear_check_rounds ORDER BY id DESC LIMIT 1').get();
    if (r && !r.reminded_at && hoursSince(r.opened_at) >= GEAR_CHECK_LATE_DAYS * 24) {
      db.prepare("UPDATE gear_check_rounds SET reminded_at = datetime('now') WHERE id = ?").run(r.id);
      const late = db.prepare('SELECT g.name, u.name user_name FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.check_round = ? AND l.check_pending = 1 AND l.back_at IS NULL ORDER BY l.user_id, g.id').all(r.id);
      if (late.length) {
        n += 1;
        tellManagers(`${biz()}: ${late.length} key${late.length === 1 ? '' : 's'} not confirmed`, `No answer after a week: ${late.map((x) => `${first(x.user_name)} (${x.name})`).join(', ')}. Ask them in person.`, 'gearcheck-late');
      }
    }
    return n;
  };
  every('gear check-in', 60 * 60_000, () => forEachLocation(() => { try { h.gearCheckSweep(); } catch (e) { console.error('gear check-in', e.message); } }));

  /** What this person is being asked to confirm right now. */
  h.gearCheckFor = (userId) => db.prepare("SELECT l.id, g.name, g.kind, g.tag, l.check_asked_at FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.check_pending = 1 AND l.back_at IS NULL AND g.active = 1 ORDER BY g.id").all(userId)
    .map((r) => ({ loanId: r.id, name: r.name, kind: r.kind, tag: r.tag, askedAt: r.check_asked_at }));
  /** Their answer: yes, I still have it; or not anymore (flags it for managers). */
  h.gearCheckAnswer = (user, loanId, have, ip) => {
    const l = db.prepare('SELECT l.*, g.name, g.kind FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.id = ? AND l.user_id = ?').get(loanId, user.id);
    if (!l) throw err('Not found', 404);
    if (l.back_at || !l.check_pending) throw err('You already answered this one', 409);
    if (have) {
      db.prepare("UPDATE gear_loans SET check_pending = 0, confirmed_at = datetime('now') WHERE id = ?").run(l.id);
      audit(user, 'gear.checkin_yes', l.name, ip);
    } else {
      db.prepare("UPDATE gear_loans SET check_pending = 0, gone_at = datetime('now') WHERE id = ?").run(l.id);
      audit(user, 'gear.checkin_gone', l.name, ip);
      h.lockChangeOpen?.(l.id, 'gone'); // change the lock, reprogram the fob or change the code
      const what = l.kind === 'alarm_code' ? `the code for ${l.name}` : l.name;
      tellManagers(`${biz()}: ${user.name} no longer has ${what}`, `${first(user.name)} says they don't have ${what} anymore. Find out where it went${l.kind === 'key' ? ', or change the lock' : l.kind === 'alarm_code' ? ' and delete their code at the panel' : ''}.`, `gearcheck-${l.id}`);
    }
    notifyStaff('office');
    return { ok: true };
  };

  staff.get('/office/gear/checkin/mine', (req, res) => res.json(h.gearCheckFor(req.user.id)));
  staff.post('/office/gear/loans/:id/answer', (req, res) => {
    const b = parse(z.object({ have: z.boolean() }), req.body);
    res.json(h.gearCheckAnswer(req.user, idParam(req), b.have, clientIp(req)));
  });

  staff.get('/office/gear/checkin', mgr, (req, res) => {
    const s = getSettings(); const on = s.gear_checkin !== '0'; const today = localToday();
    const last = db.prepare('SELECT r.*, u.name by_name FROM gear_check_rounds r LEFT JOIN users u ON u.id = r.opened_by ORDER BY r.id DESC LIMIT 1').get();
    const base = roundBase();
    let nextRound = null;
    if (on && base) { nextRound = addDays(localDateOf(base), GEAR_CHECK_EVERY_DAYS); if (nextRound < today) nextRound = today; }
    const items = db.prepare(`SELECT l.id, l.gear_id, l.user_id, l.out_at, l.check_asked_at, l.check_pending, l.confirmed_at, l.gone_at, g.name, g.kind, g.tag, u.name user_name, u.active user_active
      FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.back_at IS NULL AND g.active = 1 ORDER BY l.user_id, g.id`).all().map((r) => {
      const waited = r.check_pending ? hoursSince(r.check_asked_at) : 0;
      const state = r.gone_at ? 'gone' : r.check_pending ? (waited >= GEAR_CHECK_LATE_DAYS * 24 ? 'late' : 'waiting') : r.confirmed_at ? 'confirmed' : 'not_asked';
      return { loanId: r.id, gearId: r.gear_id, name: r.name, kind: r.kind, tag: r.tag, userId: r.user_id, userName: r.user_name, userActive: r.user_active === 1, outAt: r.out_at,
        askedAt: r.check_asked_at, confirmedAt: r.confirmed_at, goneAt: r.gone_at, state, daysWaiting: r.check_pending ? Math.floor(waited / 24) : null };
    });
    const count = (k) => items.filter((x) => x.state === k).length;
    res.json({ on, everyDays: GEAR_CHECK_EVERY_DAYS, lateDays: GEAR_CHECK_LATE_DAYS, nextRound,
      lastRound: last ? { openedAt: last.opened_at, asked: last.asked, by: last.by_name || null, reminded: last.reminded_at !== null } : null,
      items, counts: { waiting: count('waiting'), late: count('late'), gone: count('gone'), confirmed: count('confirmed'), notAsked: count('not_asked') } });
  });
  staff.post('/office/gear/checkin', mgr, (req, res) => {
    const n = openRound(req.user, clientIp(req));
    if (!n) throw err('Nothing to ask about right now: no one has anything signed out that is not already waiting for an answer', 409);
    res.json({ asked: n });
  });
  staff.post('/office/gear/loans/:id/clear', mgr, (req, res) => {
    const l = db.prepare('SELECT l.*, g.name, u.name user_name FROM gear_loans l JOIN gear g ON g.id = l.gear_id LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?').get(idParam(req));
    if (!l) throw err('Not found', 404);
    if (!l.gone_at || l.back_at) throw err('This one is not flagged', 409);
    db.prepare("UPDATE gear_loans SET gone_at = NULL, confirmed_at = datetime('now') WHERE id = ?").run(l.id);
    h.lockChangeDrop?.(l.id, req.user);
    audit(req.user, 'gear.checkin_clear', `${l.name} still with ${l.user_name || 'someone'}`, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
}
