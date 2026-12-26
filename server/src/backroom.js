// Round 36 (backroom): pest control log, driver cash check-out, monthly comp limits per manager, time-off blackout
// dates, and holiday / premium pay days that payroll applies on its own.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { assertOpen } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS pest_sightings (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, area TEXT NOT NULL, pest TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'low',
    note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL, resolved_at TEXT, resolved_by INTEGER, resolution TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS pest_visits (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, company TEXT NOT NULL, technician TEXT NOT NULL DEFAULT '', report_no TEXT NOT NULL DEFAULT '',
    findings TEXT NOT NULL DEFAULT '', treatments TEXT NOT NULL DEFAULT '', areas TEXT NOT NULL DEFAULT '', next_due TEXT, created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS driver_floats (day TEXT NOT NULL, user_id INTEGER NOT NULL, cents INTEGER NOT NULL, PRIMARY KEY (day, user_id));
  CREATE TABLE IF NOT EXISTS driver_settles (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, user_id INTEGER NOT NULL, orders INTEGER NOT NULL, float_cents INTEGER NOT NULL,
    cash_cents INTEGER NOT NULL, tips_cents INTEGER NOT NULL, expected_cents INTEGER NOT NULL, counted_cents INTEGER NOT NULL, over_short_cents INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
    settled_by INTEGER, at TEXT NOT NULL, UNIQUE (day, user_id));
  CREATE TABLE IF NOT EXISTS comp_limits (user_id INTEGER PRIMARY KEY, cents INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS timeoff_blackouts (id INTEGER PRIMARY KEY AUTOINCREMENT, start_date TEXT NOT NULL, end_date TEXT NOT NULL, reason TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'block',
    created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS premium_days (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'multiplier',
    multiplier REAL NOT NULL DEFAULT 1.5, bonus_cents INTEGER NOT NULL DEFAULT 0, created_by INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_pest_sightings_day ON pest_sightings(day);`);
  // Round 47: the next-visit reminders already sent, once per due date and stage ('soon' = 7 days before, 'overdue-1',
  // 'overdue-2', ... = each week it stays overdue).
  db.exec('CREATE TABLE IF NOT EXISTS pest_visit_reminders (due TEXT NOT NULL, stage TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (due, stage))');
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const dayField = (msg) => z.string().refine(validDay, msg);
const money = (c) => `$${(c / 100).toFixed(2)}`;

/** Premium days between two local dates, keyed by day. Payroll (back.js) reads this. */
export function premiumDaysIn(from, to) {
  return new Map(db.prepare('SELECT * FROM premium_days WHERE day >= ? AND day <= ?').all(from, to).map((p) => [p.day, p]));
}

export function registerBackroom({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager'); const owner = requireAuth('owner');

  /* ================= pest control log ================= */
  const PESTS = ['mice', 'rats', 'cockroaches', 'flies', 'ants', 'stored product pests', 'birds', 'other'];
  const SEV = ['low', 'medium', 'high'];
  const sightSchema = z.object({ area: z.string().trim().min(1, 'Say where').max(60), pest: z.enum(PESTS, { errorMap: () => ({ message: 'Pick a pest' }) }),
    severity: z.enum(SEV).default('low'), note: z.string().trim().max(300).default(''), day: dayField('Pick a valid date').optional() });
  staff.post('/pest/sightings', (req, res) => {
    const b = parse(sightSchema, req.body); const day = b.day || localToday();
    if (day > localToday()) throw err('That date is in the future');
    const id = db.prepare('INSERT INTO pest_sightings (day, area, pest, severity, note, user_id, at) VALUES (?,?,?,?,?,?,?)').run(day, b.area, b.pest, b.severity, b.note, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'pest.sighting', `${b.pest} in ${b.area} (${b.severity})`, clientIp(req));
    if (b.severity === 'high') pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: pest sighting`, body: `${req.user.name} saw ${b.pest} in ${b.area}.${b.note ? ` ${b.note}` : ''}`, tag: `pest-${id}`, url: '/pest-log' }).catch(() => {});
    notifyStaff('pest'); res.json({ id });
  });
  staff.post('/pest/sightings/:id/resolve', mgr, (req, res) => {
    const b = parse(z.object({ resolution: z.string().trim().min(1, 'Say what was done').max(300) }), req.body);
    const s = db.prepare('SELECT * FROM pest_sightings WHERE id = ?').get(idParam(req)); if (!s) throw err('Not found', 404);
    if (s.resolved_at) throw err('Already resolved', 409);
    db.prepare('UPDATE pest_sightings SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?').run(nowSql(), req.user.id, b.resolution, s.id);
    audit(req.user, 'pest.resolve', `${s.pest} in ${s.area}`, clientIp(req)); notifyStaff('pest'); res.json({ ok: true });
  });
  const visitSchema = z.object({ day: dayField('Pick a valid visit date'), company: z.string().trim().min(1, 'Name the company').max(60), technician: z.string().trim().max(60).default(''),
    reportNo: z.string().trim().max(40).default(''), findings: z.string().trim().max(1000).default(''), treatments: z.string().trim().max(1000).default(''),
    areas: z.string().trim().max(200).default(''), nextDue: dayField('Pick a valid next visit date').nullable().default(null) })
    .refine((b) => !b.nextDue || b.nextDue > b.day, { message: 'The next visit must be after this one', path: ['nextDue'] });
  staff.post('/pest/visits', mgr, (req, res) => {
    const b = parse(visitSchema, req.body);
    if (b.day > localToday()) throw err('That date is in the future');
    const id = db.prepare('INSERT INTO pest_visits (day, company, technician, report_no, findings, treatments, areas, next_due, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(b.day, b.company, b.technician, b.reportNo, b.findings, b.treatments, b.areas, b.nextDue, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'pest.visit', `${b.company} ${b.day}`, clientIp(req)); notifyStaff('pest'); res.json({ id });
  });
  staff.delete('/pest/visits/:id', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM pest_visits WHERE id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404);
    audit(req.user, 'pest.visit_delete', `#${req.params.id}`, clientIp(req)); notifyStaff('pest'); res.json({ ok: true });
  });
  h.pestStatus = () => {
    const today = localToday();
    const last = db.prepare('SELECT * FROM pest_visits ORDER BY day DESC, id DESC LIMIT 1').get();
    const nextDue = last?.next_due || null;
    return { open: db.prepare('SELECT COUNT(*) n FROM pest_sightings WHERE resolved_at IS NULL').get().n, lastVisit: last?.day || null, nextDue,
      overdue: Boolean(nextDue && nextDue < today), daysToNext: nextDue ? Math.round((Date.parse(`${nextDue}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000) : null };
  };
  /* Remind managers and owners about the next pest control visit: once 7 days before it is due, once when it becomes
     overdue, then at most once a week while it stays overdue. */
  const PEST_SOON_DAYS = 7;
  const pestStage = (st) => {
    if (!st.nextDue || st.daysToNext > PEST_SOON_DAYS) return null;
    return st.daysToNext >= 0 ? 'soon' : `overdue-${Math.floor((-st.daysToNext - 1) / 7) + 1}`;
  };
  const pestReminders = (due) => (due ? db.prepare('SELECT stage, at FROM pest_visit_reminders WHERE due = ? ORDER BY at, stage').all(due) : []);
  h.pestReminderSweep = () => {
    const st = h.pestStatus(); const stage = pestStage(st);
    if (!stage) return 0;
    const r = db.prepare('INSERT OR IGNORE INTO pest_visit_reminders (due, stage, at) VALUES (?,?,?)').run(st.nextDue, stage, nowSql());
    if (!r.changes) return 0;
    const last = db.prepare('SELECT company FROM pest_visits ORDER BY day DESC, id DESC LIMIT 1').get();
    const biz = getSettings().business_name; const n = Math.abs(st.daysToNext);
    const msg = stage === 'soon'
      ? { title: `${biz}: pest control visit coming up`, body: `The next pest control visit is due ${n === 0 ? 'today' : `in ${n} day${n === 1 ? '' : 's'}`} (${st.nextDue}). Check it is booked${last?.company ? ` with ${last.company}` : ''}.` }
      : { title: `${biz}: pest control visit overdue`, body: `The pest control visit was due on ${st.nextDue}, ${n} day${n === 1 ? '' : 's'} ago. Book it, then log the visit in the Pest control log.` };
    pushToUsers(['manager', 'owner'], { ...msg, tag: 'pest-due', url: '/pest-log' }).catch(() => {});
    return 1;
  };
  staff.post('/pest/reminders/check', mgr, (req, res) => {
    const sent = h.pestReminderSweep(); const status = h.pestStatus();
    res.json({ sent, stage: pestStage(status), status, reminders: pestReminders(status.nextDue) });
  });
  every('pest visit reminders', 60 * 60_000, () => forEachLocation(() => { h.pestReminderSweep(); }));
  staff.get('/pest', mgr, (req, res) => {
    const today = localToday(); const since = addDays(today, -89);
    const sightings = db.prepare('SELECT s.*, u.name user_name, r.name resolved_by_name FROM pest_sightings s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN users r ON r.id = s.resolved_by WHERE s.resolved_at IS NULL OR s.day >= ? ORDER BY s.day DESC, s.id DESC LIMIT 200').all(since);
    const visits = db.prepare('SELECT v.*, u.name created_by_name FROM pest_visits v LEFT JOIN users u ON u.id = v.created_by ORDER BY v.day DESC, v.id DESC LIMIT 50').all();
    const byArea = db.prepare('SELECT area, COUNT(*) n, MAX(day) last FROM pest_sightings WHERE day >= ? GROUP BY area ORDER BY n DESC, area').all(since);
    const byPest = db.prepare('SELECT pest, COUNT(*) n FROM pest_sightings WHERE day >= ? GROUP BY pest ORDER BY n DESC, pest').all(since);
    res.json({ pests: PESTS, status: h.pestStatus(), sightings, visits, byArea, byPest });
  });
  staff.get('/pest/report', mgr, (req, res) => {
    const to = validDay(req.query.to) ? req.query.to : localToday(); const from = validDay(req.query.from) && req.query.from <= to ? req.query.from : addDays(to, -364);
    const sightings = db.prepare('SELECT s.day, s.area, s.pest, s.severity, s.note, s.resolution, s.resolved_at, u.name reported_by FROM pest_sightings s LEFT JOIN users u ON u.id = s.user_id WHERE s.day >= ? AND s.day <= ? ORDER BY s.day, s.id').all(from, to);
    const visits = db.prepare('SELECT day, company, technician, report_no, findings, treatments, areas, next_due FROM pest_visits WHERE day >= ? AND day <= ? ORDER BY day, id').all(from, to);
    res.json({ business: getSettings().business_name, from, to, sightings, visits, status: h.pestStatus() });
  });

  /* ================= driver cash check-out ================= */
  const cashDay = (day) => {
    const { start, end } = dayBounds(day);
    const rows = db.prepare(`SELECT o.driver_id, u.name, COUNT(*) orders, SUM(CASE WHEN o.payment_method = 'cash' THEN 1 ELSE 0 END) cash_orders,
        COALESCE(SUM(CASE WHEN o.payment_method = 'cash' THEN o.total_cents ELSE 0 END),0) cash_cents, COALESCE(SUM(CASE WHEN o.payment_method = 'cash' THEN o.tip_cents ELSE 0 END),0) cash_tips,
        COALESCE(SUM(CASE WHEN o.payment_method = 'cash' THEN 0 ELSE o.tip_cents END),0) other_tips
      FROM orders o JOIN users u ON u.id = o.driver_id WHERE o.fulfillment = 'delivery' AND o.delivered_at >= ? AND o.delivered_at < ? AND o.status <> 'void' GROUP BY o.driver_id, u.name ORDER BY u.name`).all(start, end);
    const floats = Object.fromEntries(db.prepare('SELECT user_id, cents FROM driver_floats WHERE day = ?').all(day).map((f) => [f.user_id, f.cents]));
    const settles = Object.fromEntries(db.prepare('SELECT s.*, u.name settled_by_name FROM driver_settles s LEFT JOIN users u ON u.id = s.settled_by WHERE s.day = ?').all(day).map((s) => [s.user_id, s]));
    const def = Number(getSettings().driver_float_cents) || 0;
    const seen = new Set(rows.map((r) => r.driver_id));
    for (const id of [...Object.keys(floats), ...Object.keys(settles)].map(Number)) {
      if (seen.has(id)) continue; seen.add(id);
      const u = db.prepare('SELECT name FROM users WHERE id = ?').get(id);
      rows.push({ driver_id: id, name: u?.name || '?', orders: 0, cash_orders: 0, cash_cents: 0, cash_tips: 0, other_tips: 0 });
    }
    rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.driver_id - b.driver_id));
    return rows.map((r) => {
      const fl = floats[r.driver_id] ?? def;
      const expected = fl + r.cash_cents - r.cash_tips;
      const s = settles[r.driver_id];
      return { userId: r.driver_id, name: r.name, orders: r.orders, cashOrders: r.cash_orders, floatCents: fl, cashCollectedCents: r.cash_cents, cashTipsCents: r.cash_tips,
        cardTipsCents: r.other_tips, owedCents: r.cash_cents - r.cash_tips, expectedCents: expected,
        settled: s ? { id: s.id, countedCents: s.counted_cents, expectedCents: s.expected_cents, overShortCents: s.over_short_cents, note: s.note, by: s.settled_by_name, at: s.at } : null };
    });
  };
  const dayQ = (q) => { const d = validDay(q) ? q : localToday(); if (d > localToday()) throw err('That date is in the future'); return d; };
  staff.get('/driver-cash', mgr, (req, res) => {
    const day = dayQ(req.query.day); const drivers = cashDay(day);
    res.json({ day, defaultFloatCents: Number(getSettings().driver_float_cents) || 0, drivers,
      totals: { cashCents: drivers.reduce((a, d) => a + d.cashCollectedCents, 0), expectedCents: drivers.reduce((a, d) => a + d.expectedCents, 0),
        overShortCents: drivers.reduce((a, d) => a + (d.settled?.overShortCents || 0), 0), open: drivers.filter((d) => !d.settled && (d.orders > 0)).length } });
  });
  staff.post('/driver-cash/float', mgr, (req, res) => {
    const b = parse(z.object({ userId: z.number().int(), day: dayField('Pick a valid date').optional(), cents: z.number().int().min(0).max(100000) }), req.body);
    const day = dayQ(b.day);
    if (!db.prepare('SELECT 1 FROM users WHERE id = ? AND is_driver = 1').get(b.userId)) throw err('Pick a driver');
    if (db.prepare('SELECT 1 FROM driver_settles WHERE day = ? AND user_id = ?').get(day, b.userId)) throw err('That driver is already checked out for the day', 409);
    db.prepare('INSERT INTO driver_floats (day, user_id, cents) VALUES (?,?,?) ON CONFLICT(day, user_id) DO UPDATE SET cents = excluded.cents').run(day, b.userId, b.cents);
    audit(req.user, 'driver.float', `user ${b.userId} ${day} ${money(b.cents)}`, clientIp(req)); notifyStaff('orders'); res.json({ ok: true });
  });
  staff.post('/driver-cash/settle', mgr, (req, res) => {
    const b = parse(z.object({ userId: z.number().int(), day: dayField('Pick a valid date').optional(), countedCents: z.number().int().min(0).max(10_000_000), note: z.string().trim().max(200).default('') }), req.body);
    const day = dayQ(b.day); assertOpen(day); // round 62
    const d = cashDay(day).find((x) => x.userId === b.userId); if (!d) throw err('That driver has no deliveries that day', 404);
    if (d.settled) throw err('That driver is already checked out for the day', 409);
    const over = b.countedCents - d.expectedCents;
    if (over !== 0 && !b.note) throw err(`The count is ${over > 0 ? 'over' : 'short'} by ${money(Math.abs(over))}. Add a note.`);
    const id = db.prepare(`INSERT INTO driver_settles (day, user_id, orders, float_cents, cash_cents, tips_cents, expected_cents, counted_cents, over_short_cents, note, settled_by, at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(day, b.userId, d.orders, d.floatCents, d.cashCollectedCents, d.cashTipsCents, d.expectedCents, b.countedCents, over, b.note, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'driver.settle', `${d.name} ${day}: counted ${money(b.countedCents)}, expected ${money(d.expectedCents)}`, clientIp(req));
    if (Math.abs(over) >= 500) pushToUsers(['owner'], { title: `${getSettings().business_name}: driver cash ${over > 0 ? 'over' : 'short'}`, body: `${d.name} was ${over > 0 ? 'over' : 'short'} ${money(Math.abs(over))} on ${day}.`, tag: `drvcash-${id}`, url: '/driver-cash' }).catch(() => {});
    notifyStaff('orders'); res.json({ id, overShortCents: over });
  });
  staff.delete('/driver-cash/settle/:id', mgr, (req, res) => {
    const s = db.prepare('SELECT * FROM driver_settles WHERE id = ?').get(idParam(req)); if (!s) throw err('Not found', 404);
    assertOpen(s.day); // round 62
    db.prepare('DELETE FROM driver_settles WHERE id = ?').run(s.id);
    audit(req.user, 'driver.unsettle', `user ${s.user_id} ${s.day}`, clientIp(req)); notifyStaff('orders'); res.json({ ok: true });
  });

  /* ================= comp limits ================= */
  const monthStart = () => { const t = localToday(); return dayBounds(`${t.slice(0, 8)}01`).start; };
  const limitOf = (userId) => { const r = db.prepare('SELECT cents FROM comp_limits WHERE user_id = ?').get(userId); return r ? r.cents : Number(getSettings().comp_limit_cents) || 0; };
  const usedBy = (userId) => db.prepare("SELECT COALESCE(SUM(amount_cents),0) c FROM void_log WHERE kind = 'comp' AND COALESCE(approved_by, user_id) = ? AND at >= ?").get(userId, monthStart()).c;
  /** Called by the comp route before it saves. Throws (or answers 403 needsApproval) when the comp would go over the allowance. */
  h.compCheck = (req, amount) => {
    const charged = req.approvedBy ? db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(req.approvedBy.id) : req.user;
    if (!charged || charged.role === 'owner') return null;
    const limit = limitOf(charged.id); if (!limit) return null;
    const used = usedBy(charged.id);
    if (used + amount <= limit) return null;
    const left = Math.max(0, limit - used);
    if (req.approvedBy) throw err(`${charged.name} has ${money(left)} of their ${money(limit)} comp allowance left this month. Ask the owner to approve this comp.`, 403);
    const ok = h.hasApproval(req, 'comp_over');
    if (ok && ok.role === 'owner') return ok;
    throw Object.assign(err(`You have ${money(left)} of your ${money(limit)} comp allowance left this month. The owner needs to approve this comp.`, 403), { needsApproval: 'comp_over' });
  };
  staff.get('/comp-limits', mgr, (req, res) => {
    const def = Number(getSettings().comp_limit_cents) || 0;
    const users = db.prepare("SELECT id, name, role FROM users WHERE active = 1 AND role = 'manager' ORDER BY name, id").all()
      .filter((u) => req.user.role === 'owner' || u.id === req.user.id);
    res.json({ defaultCents: def, month: localToday().slice(0, 7), canEdit: req.user.role === 'owner',
      people: users.map((u) => { const lim = limitOf(u.id); const used = usedBy(u.id); const custom = db.prepare('SELECT cents FROM comp_limits WHERE user_id = ?').get(u.id);
        return { userId: u.id, name: u.name, limitCents: lim, custom: Boolean(custom), usedCents: used, leftCents: lim ? Math.max(0, lim - used) : null, pct: lim ? Math.round((used * 100) / lim) : null }; })
    });
  });
  staff.put('/comp-limits/:userId', owner, (req, res) => {
    const b = parse(z.object({ cents: z.number().int().min(0).max(10_000_000).nullable() }), req.body);
    const u = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'manager'").get(Number(req.params.userId)); if (!u) throw err('Pick a manager', 404);
    if (b.cents === null) db.prepare('DELETE FROM comp_limits WHERE user_id = ?').run(u.id);
    else db.prepare('INSERT INTO comp_limits (user_id, cents) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET cents = excluded.cents').run(u.id, b.cents);
    audit(req.user, 'comp.limit', `${u.name}: ${b.cents === null ? 'default' : money(b.cents)}`, clientIp(req)); res.json({ ok: true });
  });

  /* ================= time-off blackout dates ================= */
  const blackSchema = z.object({ start: dayField('Pick a valid first day'), end: dayField('Pick a valid last day'), reason: z.string().trim().min(1, 'Give a reason staff will see').max(120),
    mode: z.enum(['block', 'flag']).default('block') }).refine((b) => b.end >= b.start, { message: 'The last day is before the first day', path: ['end'] })
    .refine((b) => !validDay(b.start) || !validDay(b.end) || b.end <= addDays(b.start, 60), { message: 'A blackout can be at most 61 days long', path: ['end'] });
  h.upcomingBlackouts = () => db.prepare('SELECT id, start_date, end_date, reason, mode FROM timeoff_blackouts WHERE end_date >= ? ORDER BY start_date, id LIMIT 20').all(localToday());
  /** Blackouts overlapping a time-off request, worst first. people.js asks this before saving a request. */
  h.blackoutFor = (start, end) => db.prepare("SELECT * FROM timeoff_blackouts WHERE start_date <= ? AND end_date >= ? ORDER BY CASE mode WHEN 'block' THEN 0 ELSE 1 END, start_date, id").all(end, start);
  staff.get('/blackouts', (req, res) => {
    const list = h.upcomingBlackouts();
    const flagged = ['manager', 'owner'].includes(req.user.role) ? db.prepare(`SELECT t.id, t.user_id, u.name, t.start_date, t.end_date, t.status, b.reason, b.start_date b_start, b.end_date b_end
      FROM time_off t JOIN users u ON u.id = t.user_id JOIN timeoff_blackouts b ON b.start_date <= t.end_date AND b.end_date >= t.start_date
      WHERE t.status = 'pending' AND t.end_date >= ? ORDER BY t.start_date, t.id, b.id`).all(localToday()) : [];
    res.json({ blackouts: list, flagged });
  });
  staff.post('/blackouts', mgr, (req, res) => {
    const b = parse(blackSchema, req.body);
    if (b.end < localToday()) throw err('Those days have passed');
    const id = db.prepare('INSERT INTO timeoff_blackouts (start_date, end_date, reason, mode, created_by, at) VALUES (?,?,?,?,?,?)').run(b.start, b.end, b.reason, b.mode, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'timeoff.blackout', `${b.start}..${b.end} ${b.mode}: ${b.reason}`, clientIp(req)); notifyStaff('shifts'); res.json({ id });
  });
  staff.delete('/blackouts/:id', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM timeoff_blackouts WHERE id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404);
    audit(req.user, 'timeoff.blackout_delete', `#${req.params.id}`, clientIp(req)); notifyStaff('shifts'); res.json({ ok: true });
  });

  /* ================= holiday and premium pay ================= */
  const premSchema = z.object({ day: dayField('Pick a valid date'), name: z.string().trim().min(1, 'Name the day').max(60), kind: z.enum(['multiplier', 'bonus']),
    multiplier: z.number().min(1.1).max(3).default(1.5), bonusCents: z.number().int().min(0).max(100000).default(0) })
    .refine((b) => b.kind !== 'bonus' || b.bonusCents > 0, { message: 'Give the bonus amount', path: ['bonusCents'] });
  staff.get('/premium-days', mgr, (req, res) => {
    const from = addDays(localToday(), -60);
    res.json(db.prepare('SELECT p.*, u.name created_by_name FROM premium_days p LEFT JOIN users u ON u.id = p.created_by WHERE p.day >= ? ORDER BY p.day, p.id').all(from));
  });
  staff.post('/premium-days', owner, (req, res) => {
    const b = parse(premSchema, req.body);
    if (db.prepare('SELECT 1 FROM premium_days WHERE day = ?').get(b.day)) throw err('That day already has premium pay', 409);
    const id = db.prepare('INSERT INTO premium_days (day, name, kind, multiplier, bonus_cents, created_by, at) VALUES (?,?,?,?,?,?,?)')
      .run(b.day, b.name, b.kind, b.kind === 'multiplier' ? b.multiplier : 1, b.kind === 'bonus' ? b.bonusCents : 0, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'payroll.premium_day', `${b.day} ${b.name}`, clientIp(req)); notifyStaff('shifts'); res.json({ id });
  });
  staff.delete('/premium-days/:id', owner, (req, res) => {
    const r = db.prepare('DELETE FROM premium_days WHERE id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404);
    audit(req.user, 'payroll.premium_day_delete', `#${req.params.id}`, clientIp(req)); notifyStaff('shifts'); res.json({ ok: true });
  });
  h.premiumUpcoming = () => db.prepare('SELECT day, name, kind, multiplier, bonus_cents FROM premium_days WHERE day >= ? ORDER BY day LIMIT 5').all(localToday());
}
