// Round 38 (teamcycle): the hiring pipeline (applicants to staff accounts), offboarding checklists, mystery shopper
// scorecards, and staff shout-outs.
import { z } from 'zod';
import { db, audit, registerSchema, localToday } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { hashPin, pinInUse, pinProblem } from './security.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS applicants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', position TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'other', stage TEXT NOT NULL DEFAULT 'new', rating INTEGER, interview_at TEXT, trial_day TEXT, referred_by INTEGER, user_id INTEGER, created_by INTEGER,
    at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS applicant_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, applicant_id INTEGER NOT NULL, body TEXT NOT NULL, user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_applicant_notes ON applicant_notes(applicant_id, id);
  CREATE TABLE IF NOT EXISTS offboards (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, last_day TEXT NOT NULL, reason TEXT NOT NULL, rehire TEXT NOT NULL DEFAULT 'maybe',
    notes TEXT NOT NULL DEFAULT '', final_pay_done INTEGER NOT NULL DEFAULT 0, done_at TEXT, created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS shop_visits (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, shopper TEXT NOT NULL DEFAULT '', daypart TEXT NOT NULL, server_id INTEGER, section TEXT NOT NULL DEFAULT '',
    scores TEXT NOT NULL, pct REAL NOT NULL, notes TEXT NOT NULL DEFAULT '', created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS shoutouts (id INTEGER PRIMARY KEY AUTOINCREMENT, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, tag TEXT NOT NULL, body TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_shoutouts_at ON shoutouts(at);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const dayField = (msg) => z.string().refine(validDay, msg);
const r1 = (x) => Math.round(x * 10) / 10;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const LOCAL_TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

export const STAGES = ['new', 'interview', 'trial', 'offer', 'hired', 'rejected', 'withdrawn'];
const SOURCES = ['walk_in', 'referral', 'online', 'job_board', 'other'];
const REASONS = ['quit', 'let_go', 'seasonal', 'other'];
const REHIRE = ['yes', 'no', 'maybe'];
export const SHOP_CATS = ['greeting', 'wait', 'server', 'food', 'accuracy', 'clean', 'upsell', 'goodbye'];
const DAYPARTS = ['breakfast', 'lunch', 'dinner', 'late', 'other'];
const TAGS = ['teamwork', 'guests', 'hustle', 'clean', 'other'];

export function registerTeamCycle({ staff, io, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';

  /* ================= hiring pipeline ================= */
  const pastStaff = (name) => db.prepare(`SELECT o.rehire, o.last_day FROM offboards o JOIN users u ON u.id = o.user_id WHERE LOWER(u.name) = LOWER(?) ORDER BY o.id DESC LIMIT 1`).get(name) || null;
  const appView = (a) => ({ ...a, referred_by_name: a.referred_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(a.referred_by)?.name || null : null, pastStaff: pastStaff(a.name),
    notes: db.prepare('SELECT n.id, n.body, n.at, u.name FROM applicant_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.applicant_id = ? ORDER BY n.id').all(a.id) });
  staff.get('/applicants', mgr, (req, res) => {
    const since = addDays(localToday(), -90);
    const list = db.prepare(`SELECT * FROM applicants WHERE stage IN ('new','interview','trial','offer') OR SUBSTR(updated_at,1,10) >= ? ORDER BY
      CASE stage WHEN 'offer' THEN 0 WHEN 'trial' THEN 1 WHEN 'interview' THEN 2 WHEN 'new' THEN 3 ELSE 4 END, updated_at DESC, id DESC LIMIT 300`).all(since);
    const all = db.prepare('SELECT source, stage, at, updated_at FROM applicants WHERE SUBSTR(at,1,10) >= ?').all(addDays(localToday(), -365));
    const hired = all.filter((a) => a.stage === 'hired');
    res.json({ applicants: list.map(appView), counts: Object.fromEntries(STAGES.map((s) => [s, list.filter((a) => a.stage === s).length])),
      sources: SOURCES.map((s) => ({ source: s, applicants: all.filter((a) => a.source === s).length, hired: hired.filter((a) => a.source === s).length })),
      avgDaysToHire: hired.length ? r1(hired.reduce((x, a) => x + daysBetween(a.at.slice(0, 10), a.updated_at.slice(0, 10)), 0) / hired.length) : null });
  });
  const appSchema = z.object({ name: z.string().trim().min(1, 'Enter their name').max(60), phone: z.string().trim().max(20).default(''), email: z.string().trim().max(80).default(''),
    position: z.string().trim().max(40).default(''), source: z.enum(SOURCES).default('other'), referredBy: z.number().int().nullable().default(null), note: z.string().trim().max(500).default('') });
  staff.post('/applicants', mgr, (req, res) => {
    const b = parse(appSchema, req.body);
    if (b.referredBy && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(b.referredBy)) throw err('Pick who referred them');
    const at = nowSql();
    const id = db.transaction(() => {
      const aid = db.prepare('INSERT INTO applicants (name, phone, email, position, source, referred_by, created_by, at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(b.name, b.phone, b.email, b.position, b.source, b.referredBy, req.user.id, at, at).lastInsertRowid;
      if (b.note) db.prepare('INSERT INTO applicant_notes (applicant_id, body, user_id, at) VALUES (?,?,?,?)').run(aid, b.note, req.user.id, at);
      return aid;
    })();
    audit(req.user, 'applicant.add', `${b.name}${b.position ? ` (${b.position})` : ''}`, clientIp(req)); notifyStaff('hiring'); res.json({ id });
  });
  staff.get('/applicants/:id', mgr, (req, res) => {
    const a = db.prepare('SELECT * FROM applicants WHERE id = ?').get(idParam(req)); if (!a) throw err('Not found', 404);
    res.json(appView(a));
  });
  staff.put('/applicants/:id', mgr, (req, res) => {
    const a = db.prepare('SELECT * FROM applicants WHERE id = ?').get(idParam(req)); if (!a) throw err('Not found', 404);
    const b = parse(z.object({ name: z.string().trim().min(1, 'Enter their name').max(60).optional(), phone: z.string().trim().max(20).optional(), email: z.string().trim().max(80).optional(),
      position: z.string().trim().max(40).optional(), source: z.enum(SOURCES).optional(), stage: z.enum(STAGES).optional(), rating: z.number().int().min(1).max(5).nullable().optional(),
      interviewAt: z.string().regex(LOCAL_TS, 'Pick an interview date and time').nullable().optional(), trialDay: dayField('Pick a valid trial day').nullable().optional() }), req.body);
    if (b.stage === 'hired' && a.stage !== 'hired') throw err('Use Hire to create their staff login');
    if (a.stage === 'hired' && b.stage && b.stage !== 'hired') throw err('They are already hired', 409);
    db.prepare('UPDATE applicants SET name = ?, phone = ?, email = ?, position = ?, source = ?, stage = ?, rating = ?, interview_at = ?, trial_day = ?, updated_at = ? WHERE id = ?').run(
      b.name ?? a.name, b.phone ?? a.phone, b.email ?? a.email, b.position ?? a.position, b.source ?? a.source, b.stage ?? a.stage, b.rating === undefined ? a.rating : b.rating,
      b.interviewAt === undefined ? a.interview_at : b.interviewAt, b.trialDay === undefined ? a.trial_day : b.trialDay, nowSql(), a.id);
    if (b.stage && b.stage !== a.stage) audit(req.user, 'applicant.stage', `${a.name}: ${a.stage} → ${b.stage}`, clientIp(req));
    notifyStaff('hiring'); res.json({ ok: true });
  });
  staff.post('/applicants/:id/notes', mgr, (req, res) => {
    const a = db.prepare('SELECT id FROM applicants WHERE id = ?').get(idParam(req)); if (!a) throw err('Not found', 404);
    const b = parse(z.object({ body: z.string().trim().min(1, 'Write a note').max(500) }), req.body);
    const at = nowSql();
    const id = db.prepare('INSERT INTO applicant_notes (applicant_id, body, user_id, at) VALUES (?,?,?,?)').run(a.id, b.body, req.user.id, at).lastInsertRowid;
    db.prepare('UPDATE applicants SET updated_at = ? WHERE id = ?').run(at, a.id); notifyStaff('hiring'); res.json({ id });
  });
  staff.post('/applicants/:id/hire', mgr, async (req, res) => {
    const a = db.prepare('SELECT * FROM applicants WHERE id = ?').get(idParam(req)); if (!a) throw err('Not found', 404);
    if (a.stage === 'hired') throw err('Already hired', 409);
    if (['rejected', 'withdrawn'].includes(a.stage)) throw err('Move them back into the pipeline first', 409);
    const b = parse(z.object({ role: z.enum(['staff', 'manager']).default('staff'), pin: z.string(), hourlyCents: z.number().int().min(0).max(100_000).default(0) }), req.body);
    if (b.role === 'manager' && req.user.role !== 'owner') throw err('Only the owner can hire a manager', 403);
    const problem = pinProblem(b.pin); if (problem) throw err(problem);
    if (await pinInUse(b.pin)) throw err('That PIN is already taken — pick another', 409);
    const hash = await hashPin(b.pin);
    const uid = db.transaction(() => {
      const id = db.prepare('INSERT INTO users (name, role, pin_hash, hourly_cents) VALUES (?,?,?,?)').run(a.name, b.role, hash, b.hourlyCents).lastInsertRowid;
      db.prepare("UPDATE applicants SET stage = 'hired', user_id = ?, updated_at = ? WHERE id = ?").run(id, nowSql(), a.id);
      return Number(id);
    })();
    audit(req.user, 'user.add', `${a.name} (${b.role}) hired from applicants`, clientIp(req));
    if (a.referred_by) pushToUsers(['staff', 'manager', 'owner'], { title: 'Your referral was hired', body: `${a.name} is joining the team. Thanks for the referral!`, tag: 'team', url: '/shoutouts' }, a.referred_by).catch(() => {});
    notifyStaff('hiring'); res.json({ userId: uid });
  });
  staff.delete('/applicants/:id', mgr, (req, res) => {
    const a = db.prepare('SELECT * FROM applicants WHERE id = ?').get(idParam(req)); if (!a) throw err('Not found', 404);
    if (a.stage === 'hired') throw err('They were hired. Keep the record.', 409);
    db.transaction(() => { db.prepare('DELETE FROM applicant_notes WHERE applicant_id = ?').run(a.id); db.prepare('DELETE FROM applicants WHERE id = ?').run(a.id); })();
    audit(req.user, 'applicant.delete', a.name, clientIp(req)); notifyStaff('hiring'); res.json({ ok: true });
  });

  /* ================= offboarding ================= */
  const offView = (o) => {
    const u = db.prepare('SELECT id, name, role, active FROM users WHERE id = ?').get(o.user_id) || { name: '?', role: 'staff', active: 0 };
    const gear = db.prepare('SELECT l.id, g.name, g.kind, l.out_at FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL ORDER BY l.id').all(o.user_id);
    const shifts = db.prepare('SELECT id, start_local, end_local FROM schedule WHERE user_id = ? AND SUBSTR(start_local,1,10) > ? ORDER BY start_local, id').all(o.user_id, o.last_day);
    const clockedIn = Boolean(db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND clock_out IS NULL').get(o.user_id));
    const steps = { gearBack: gear.length === 0, shiftsCleared: shifts.length === 0, loginOff: !u.active, finalPay: Boolean(o.final_pay_done), exitNotes: Boolean(o.notes) };
    return { id: o.id, userId: o.user_id, name: u.name, role: u.role, lastDay: o.last_day, reason: o.reason, rehire: o.rehire, notes: o.notes, finalPayDone: Boolean(o.final_pay_done), doneAt: o.done_at, at: o.at,
      gear, shifts, clockedIn, steps, ready: steps.gearBack && steps.loginOff && steps.finalPay };
  };
  const getOff = (req) => { const o = db.prepare('SELECT * FROM offboards WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404); return o; };
  const canTouch = (req, uid) => {
    const u = db.prepare('SELECT id, role FROM users WHERE id = ?').get(uid); if (!u) throw err('Pick a person');
    if (u.id === req.user.id) throw err('You cannot offboard yourself', 403);
    if (u.role === 'owner') throw err('Owners cannot be offboarded here', 403);
    if (u.role === 'manager' && req.user.role !== 'owner') throw err('Only the owner can offboard a manager', 403);
    return u;
  };
  staff.get('/offboards', mgr, (req, res) => {
    const list = db.prepare('SELECT * FROM offboards WHERE done_at IS NULL OR done_at >= ? ORDER BY done_at IS NOT NULL, last_day, id').all(dayBounds(addDays(localToday(), -90)).start);
    res.json(list.map(offView));
  });
  const offSchema = z.object({ userId: z.number().int(), lastDay: dayField('Pick their last day'), reason: z.enum(REASONS), rehire: z.enum(REHIRE).default('maybe'), notes: z.string().trim().max(1000).default('') });
  staff.post('/offboards', mgr, (req, res) => {
    const b = parse(offSchema, req.body); canTouch(req, b.userId);
    if (db.prepare('SELECT 1 FROM offboards WHERE user_id = ? AND done_at IS NULL').get(b.userId)) throw err('They are already being offboarded', 409);
    const id = db.prepare('INSERT INTO offboards (user_id, last_day, reason, rehire, notes, created_by, at) VALUES (?,?,?,?,?,?,?)').run(b.userId, b.lastDay, b.reason, b.rehire, b.notes, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'offboard.start', `user ${b.userId} last day ${b.lastDay} (${b.reason})`, clientIp(req)); notifyStaff('hiring'); res.json({ id });
  });
  staff.put('/offboards/:id', mgr, (req, res) => {
    const o = getOff(req); canTouch(req, o.user_id); if (o.done_at) throw err('Already finished', 409);
    const b = parse(z.object({ lastDay: dayField('Pick their last day').optional(), reason: z.enum(REASONS).optional(), rehire: z.enum(REHIRE).optional(), notes: z.string().trim().max(1000).optional(),
      finalPayDone: z.boolean().optional() }), req.body);
    db.prepare('UPDATE offboards SET last_day = ?, reason = ?, rehire = ?, notes = ?, final_pay_done = ? WHERE id = ?').run(b.lastDay ?? o.last_day, b.reason ?? o.reason, b.rehire ?? o.rehire, b.notes ?? o.notes,
      b.finalPayDone === undefined ? o.final_pay_done : b.finalPayDone ? 1 : 0, o.id);
    notifyStaff('hiring'); res.json({ ok: true });
  });
  staff.post('/offboards/:id/remove-shifts', mgr, (req, res) => {
    const o = getOff(req); canTouch(req, o.user_id); if (o.done_at) throw err('Already finished', 409);
    const r = db.prepare('DELETE FROM schedule WHERE user_id = ? AND SUBSTR(start_local,1,10) > ?').run(o.user_id, o.last_day);
    audit(req.user, 'offboard.shifts', `user ${o.user_id}: ${r.changes} shifts after ${o.last_day}`, clientIp(req)); notifyStaff('shifts'); notifyStaff('hiring'); res.json({ removed: r.changes });
  });
  staff.post('/offboards/:id/login-off', mgr, (req, res) => {
    const o = getOff(req); canTouch(req, o.user_id); if (o.done_at) throw err('Already finished', 409);
    if (db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND clock_out IS NULL').get(o.user_id)) throw err('They are still clocked in', 409);
    db.prepare('UPDATE users SET active = 0, session_version = session_version + 1 WHERE id = ?').run(o.user_id);
    io?.to(`user:${o.user_id}`).emit('force-lock');
    audit(req.user, 'user.update', `user ${o.user_id} (disabled at offboarding)`, clientIp(req)); notifyStaff('hiring'); res.json({ ok: true });
  });
  staff.post('/offboards/:id/complete', mgr, (req, res) => {
    const o = getOff(req); canTouch(req, o.user_id); if (o.done_at) throw err('Already finished', 409);
    const v = offView(o);
    if (!v.steps.gearBack) throw err(`Get back first: ${v.gear.map((g) => g.name).join(', ')}`, 409);
    if (!v.steps.loginOff) throw err('Turn off their login first', 409);
    if (!v.steps.finalPay) throw err('Mark the final pay done first', 409);
    db.prepare('UPDATE offboards SET done_at = ? WHERE id = ?').run(nowSql(), o.id);
    audit(req.user, 'offboard.done', `${v.name} (rehire: ${o.rehire})`, clientIp(req)); notifyStaff('hiring'); res.json({ ok: true });
  });
  staff.delete('/offboards/:id', mgr, (req, res) => {
    const o = getOff(req); if (o.done_at) throw err('Already finished. Keep the record.', 409);
    db.prepare('DELETE FROM offboards WHERE id = ?').run(o.id); audit(req.user, 'offboard.cancel', `user ${o.user_id}`, clientIp(req)); notifyStaff('hiring'); res.json({ ok: true });
  });

  /* ================= mystery shopper scorecards ================= */
  staff.get('/mystery-shops', mgr, (req, res) => {
    const n = Number(req.query.days); const days = Number.isInteger(n) && n >= 30 && n <= 730 ? n : 365;
    const since = addDays(localToday(), -(days - 1));
    const visits = db.prepare('SELECT v.*, u.name server_name FROM shop_visits v LEFT JOIN users u ON u.id = v.server_id WHERE v.day >= ? ORDER BY v.day DESC, v.id DESC').all(since)
      .map((v) => ({ ...v, scores: JSON.parse(v.scores) }));
    const cats = SHOP_CATS.map((c) => { const xs = visits.map((v) => v.scores[c]).filter((x) => x !== null && x !== undefined); return { key: c, avg: xs.length ? r1(xs.reduce((a, x) => a + x, 0) / xs.length) : null, n: xs.length }; });
    const by = new Map(); for (const v of visits) if (v.server_id) { const g = by.get(v.server_id) || { userId: v.server_id, name: v.server_name, visits: 0, sum: 0 }; g.visits += 1; g.sum += v.pct; by.set(v.server_id, g); }
    const months = new Map(); for (const v of visits) { const k = v.day.slice(0, 7); const g = months.get(k) || { month: k, visits: 0, sum: 0 }; g.visits += 1; g.sum += v.pct; months.set(k, g); }
    res.json({ days, visits, avgPct: visits.length ? r1(visits.reduce((a, v) => a + v.pct, 0) / visits.length) : null, categories: cats,
      weakest: cats.filter((c) => c.avg !== null).sort((a, b) => a.avg - b.avg || cmp(a.key, b.key))[0]?.key || null,
      byServer: [...by.values()].map((g) => ({ userId: g.userId, name: g.name, visits: g.visits, pct: r1(g.sum / g.visits) })).sort((a, b) => b.pct - a.pct || cmp(a.name, b.name)),
      byMonth: [...months.values()].map((g) => ({ month: g.month, visits: g.visits, pct: r1(g.sum / g.visits) })).sort((a, b) => cmp(a.month, b.month)) });
  });
  staff.post('/mystery-shops', mgr, (req, res) => {
    const score = z.number().int().min(1).max(5).nullable().default(null);
    const b = parse(z.object({ day: dayField('Pick the visit date'), shopper: z.string().trim().max(60).default(''), daypart: z.enum(DAYPARTS), serverId: z.number().int().nullable().default(null),
      section: z.string().trim().max(30).default(''), scores: z.object(Object.fromEntries(SHOP_CATS.map((c) => [c, score]))), notes: z.string().trim().max(1000).default('') }), req.body);
    if (b.day > localToday()) throw err('That date is in the future');
    if (b.serverId && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(b.serverId)) throw err('Pick a server');
    const vals = SHOP_CATS.map((c) => b.scores[c]).filter((x) => x !== null);
    if (vals.length < 3) throw err('Score at least 3 things');
    const pct = r1((vals.reduce((a, x) => a + x, 0) * 100) / (vals.length * 5));
    const id = db.prepare('INSERT INTO shop_visits (day, shopper, daypart, server_id, section, scores, pct, notes, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(b.day, b.shopper, b.daypart, b.serverId, b.section, JSON.stringify(Object.fromEntries(SHOP_CATS.map((c) => [c, b.scores[c]]))), pct, b.notes, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'mystery.add', `${b.day} ${pct}%`, clientIp(req)); notifyStaff('mystery'); res.json({ id, pct });
  });
  staff.delete('/mystery-shops/:id', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM shop_visits WHERE id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404);
    notifyStaff('mystery'); res.json({ ok: true });
  });

  /* ================= shout-outs ================= */
  staff.get('/shoutouts', (req, res) => {
    const n = Number(req.query.days); const days = Number.isInteger(n) && n >= 1 && n <= 365 ? n : 30;
    const since = dayBounds(addDays(localToday(), -(days - 1))).start; const month = dayBounds(`${localToday().slice(0, 8)}01`).start;
    const list = db.prepare(`SELECT s.id, s.from_id, s.to_id, s.tag, s.body, s.at, f.name from_name, t.name to_name FROM shoutouts s JOIN users f ON f.id = s.from_id JOIN users t ON t.id = s.to_id
      WHERE s.hidden = 0 AND s.at >= ? ORDER BY s.at DESC, s.id DESC LIMIT 200`).all(since);
    const board = db.prepare(`SELECT s.to_id user_id, u.name, COUNT(*) n FROM shoutouts s JOIN users u ON u.id = s.to_id WHERE s.hidden = 0 AND s.at >= ? GROUP BY s.to_id, u.name ORDER BY n DESC, u.name LIMIT 10`).all(month);
    const mine = db.prepare('SELECT SUM(CASE WHEN to_id = ? THEN 1 ELSE 0 END) received, SUM(CASE WHEN from_id = ? THEN 1 ELSE 0 END) given FROM shoutouts WHERE hidden = 0 AND at >= ?').get(req.user.id, req.user.id, month);
    res.json({ days, shoutouts: list, month: localToday().slice(0, 7), leaderboard: board.map((b) => ({ userId: b.user_id, name: b.name, count: b.n })), mine: { received: mine.received || 0, given: mine.given || 0 } });
  });
  staff.post('/shoutouts', (req, res) => {
    const b = parse(z.object({ toUserId: z.number().int(), tag: z.enum(TAGS), body: z.string().trim().min(3, 'Say what they did').max(280) }), req.body);
    if (b.toUserId === req.user.id) throw err('Shout out someone else');
    const to = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(b.toUserId); if (!to) throw err('Pick a teammate');
    if (db.prepare('SELECT COUNT(*) c FROM shoutouts WHERE from_id = ? AND at >= ?').get(req.user.id, dayBounds(localToday()).start).c >= 10) throw err('That is 10 for today. Save some for tomorrow!', 429);
    const id = db.prepare('INSERT INTO shoutouts (from_id, to_id, tag, body, at) VALUES (?,?,?,?,?)').run(req.user.id, to.id, b.tag, b.body, nowSql()).lastInsertRowid;
    pushToUsers(['staff', 'manager', 'owner'], { title: `${req.user.name} gave you a shout-out`, body: b.body, tag: 'shoutout', url: '/shoutouts' }, to.id).catch(() => {});
    notifyStaff('shoutouts'); res.json({ id });
  });
  staff.delete('/shoutouts/:id', (req, res) => {
    const s = db.prepare('SELECT * FROM shoutouts WHERE id = ?').get(idParam(req)); if (!s) throw err('Not found', 404);
    const fresh = Date.now() - Date.parse(`${s.at.replace(' ', 'T')}Z`) < 15 * 60 * 1000;
    if (s.from_id === req.user.id && fresh) db.prepare('DELETE FROM shoutouts WHERE id = ?').run(s.id);
    else if (isMgr(req.user)) { db.prepare('UPDATE shoutouts SET hidden = 1 WHERE id = ?').run(s.id); audit(req.user, 'shoutout.hide', `#${s.id}`, clientIp(req)); }
    else throw err(s.from_id === req.user.id ? 'You can only take one back in the first 15 minutes' : 'Not allowed', 403);
    notifyStaff('shoutouts'); res.json({ ok: true });
  });
}
