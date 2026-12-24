// Round 33 (team desk): weekly timesheet sign-off on the clock-in screen, open shifts anyone can pick up, the staff
// handbook with sign-off per version, and a checklist for when someone leaves.
import { z } from 'zod';
import { db, getSettings, payWeekStartDow, audit, registerSchema, localToday, localDateOf, currentTz } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS timesheet_signoffs (week TEXT NOT NULL, user_id INTEGER NOT NULL, ok INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', hours REAL NOT NULL DEFAULT 0, at TEXT NOT NULL,
    resolved_by INTEGER, resolved_at TEXT, resolve_note TEXT NOT NULL DEFAULT '', PRIMARY KEY (week, user_id));
  CREATE TABLE IF NOT EXISTS open_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, start TEXT NOT NULL, end_time TEXT NOT NULL, position TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open', claimed_by INTEGER, schedule_id INTEGER, created_by INTEGER, created_at TEXT NOT NULL, claimed_at TEXT);
  CREATE TABLE IF NOT EXISTS policies (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS policy_signs (policy_id INTEGER NOT NULL, user_id INTEGER NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (policy_id, user_id));
  CREATE TABLE IF NOT EXISTS leavers (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, last_day TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'quit', rehire TEXT NOT NULL DEFAULT 'maybe',
    exit_notes TEXT NOT NULL DEFAULT '', final_pay_at TEXT, interview_at TEXT, created_by INTEGER, created_at TEXT NOT NULL, closed_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_open_shifts ON open_shifts(day, status);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r2 = (x) => Math.round(x * 100) / 100;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const weekStartOf = (date, startDow) => { const dow = new Date(`${date}T12:00:00Z`).getUTCDay(); return addDays(date, -((dow - startDow + 7) % 7)); };
const localHMOf = (ts) => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(`${ts.replace(' ', 'T')}Z`));
const hoursOf = (s) => Math.max(0, (Date.parse(`${s.clock_out.replace(' ', 'T')}Z`) - Date.parse(`${s.clock_in.replace(' ', 'T')}Z`)) / 3600000 - (s.break_minutes || 0) / 60);
const dayField = (msg) => z.string().refine(validDay, msg);

export function registerTeamDesk({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;
  const tellManagers = (title, body, url, tag) => pushToUsers(['manager', 'owner'], { title, body, tag, url }).catch(() => {});

  /* ================= timesheet sign-off ================= */
  const lastWeek = () => addDays(weekStartOf(localToday(), payWeekStartDow()), -7);
  const weekShifts = (uid, week) => {
    const rows = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND clock_in >= ? AND clock_in < ? ORDER BY clock_in, id').all(uid, dayBounds(week).start, dayBounds(addDays(week, 6)).end);
    const done = rows.filter((s) => s.clock_out);
    const shifts = done.map((s) => ({ day: localDateOf(s.clock_in), in: localHMOf(s.clock_in), out: localHMOf(s.clock_out), breakMinutes: s.break_minutes || 0, hours: r2(hoursOf(s)) }));
    return { shifts, hours: r2(done.reduce((a, s) => a + hoursOf(s), 0)), stillOpen: rows.length - done.length };
  };
  // Pay weeks that start on Sunday: before that change, payroll_week_start 0 was read as Monday, so a sign-off saved then
  // has a Monday week (the day after this week's Sunday). The person is asked to sign the Sunday-Saturday week again;
  // a one-line note says why. who: null for the person themselves ("You signed"), else their name (manager's view).
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dayLabel = (d) => { const t = new Date(`${d}T12:00:00Z`); return `${DOW[t.getUTCDay()]} ${MON[t.getUTCMonth()]} ${t.getUTCDate()}`; };
  const oldWeekNote = (uid, week, who) => {
    if (payWeekStartDow() !== 0) return null;
    const old = addDays(week, 1);
    if (!db.prepare('SELECT 1 FROM timesheet_signoffs WHERE week = ? AND user_id = ?').get(old, uid)) return null;
    const span = `${dayLabel(old)}–${dayLabel(addDays(old, 6))}`;
    return { week: old, text: who ? `Pay weeks now start on Sunday, so this week is counted Sunday to Saturday. ${who} signed ${span} before the change.`
      : `Your pay week now starts on Sunday, so this week is counted Sunday to Saturday. You signed ${span} before the change.` };
  };
  // On the clock-in screen: last week's hours until the person confirms or questions them.
  h.timesheetFor = (uid) => {
    if (getSettings().timesheet_signoff !== '1') return null;
    const week = lastWeek();
    if (db.prepare('SELECT 1 FROM timesheet_signoffs WHERE week = ? AND user_id = ?').get(week, uid)) return null;
    const w = weekShifts(uid, week);
    if (!w.shifts.length) return null;
    return { week, to: addDays(week, 6), ...w, overlapsOldWeek: oldWeekNote(uid, week, null) };
  };
  h.timesheetSign = (user, body) => {
    const b = parse(z.object({ ok: z.boolean(), note: z.string().trim().max(300).default('') }).refine((x) => x.ok || x.note, { message: "Say what's wrong", path: ['note'] }), body);
    const t = h.timesheetFor(user.id);
    if (!t) throw err('Nothing to sign this week', 409);
    db.prepare('INSERT INTO timesheet_signoffs (week, user_id, ok, note, hours, at) VALUES (?,?,?,?,?,?)').run(t.week, user.id, b.ok ? 1 : 0, b.note, t.hours, nowSql());
    if (!b.ok) tellManagers(`${biz()}: ${user.name} questioned their hours`, b.note, '/timesheets', `ts-${t.week}-${user.id}`);
  };
  staff.get('/timesheets', mgr, (req, res) => {
    const week = validDay(req.query.week) ? weekStartOf(req.query.week, payWeekStartDow()) : lastWeek();
    const people = db.prepare('SELECT DISTINCT u.id, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in >= ? AND s.clock_in < ? AND s.clock_out IS NOT NULL')
      .all(dayBounds(week).start, dayBounds(addDays(week, 6)).end);
    const list = people.map((p) => {
      const w = weekShifts(p.id, week);
      const s = db.prepare('SELECT t.*, r.name resolver FROM timesheet_signoffs t LEFT JOIN users r ON r.id = t.resolved_by WHERE t.week = ? AND t.user_id = ?').get(week, p.id);
      const status = !s ? 'waiting' : s.ok ? 'signed' : s.resolved_at ? 'resolved' : 'questioned';
      return { userId: p.id, name: p.name, hours: w.hours, shifts: w.shifts, stillOpen: w.stillOpen, status, note: s?.note || '', signedAt: s?.at || null, signedHours: s ? s.hours : null,
        changed: !!s && r2(s.hours) !== w.hours, resolvedBy: s?.resolver || null, resolveNote: s?.resolve_note || '', overlapsOldWeek: s ? null : oldWeekNote(p.id, week, p.name) };
    }).sort((a, b) => cmp(a.name, b.name) || a.userId - b.userId);
    const count = (st) => list.filter((x) => x.status === st).length;
    res.json({ week, to: addDays(week, 6), on: getSettings().timesheet_signoff === '1', counts: { signed: count('signed'), questioned: count('questioned'), resolved: count('resolved'), waiting: count('waiting') }, list });
  });
  staff.post('/timesheets/:week/:userId/resolve', mgr, (req, res) => {
    const uid = Number(req.params.userId); const week = req.params.week;
    const s = validDay(week) && Number.isInteger(uid) ? db.prepare('SELECT * FROM timesheet_signoffs WHERE week = ? AND user_id = ?').get(week, uid) : null;
    if (!s || s.ok) throw err('Not found', 404);
    if (s.resolved_at) throw err('Already sorted out', 409);
    const b = parse(z.object({ note: z.string().trim().max(300).default('') }), req.body || {});
    db.prepare('UPDATE timesheet_signoffs SET resolved_by = ?, resolved_at = ?, resolve_note = ? WHERE week = ? AND user_id = ?').run(req.user.id, nowSql(), b.note, week, uid);
    audit(req.user, 'timesheet.resolve', `user ${uid} week ${week}`, clientIp(req)); res.json({ ok: true });
  });

  /* ================= open shifts ================= */
  const openSchema = z.object({ date: dayField('Pick the day'), start: z.string().regex(HM, 'Pick a start time'), end: z.string().regex(HM, 'Pick an end time'), position: z.string().trim().max(40).default(''),
    note: z.string().trim().max(120).default(''), count: z.number().int().min(1).max(10).default(1) }).refine((b) => b.end > b.start, { message: 'End must be after start', path: ['end'] });
  const openView = (o) => ({ id: o.id, day: o.day, start: o.start, end: o.end_time, position: o.position, note: o.note, status: o.status, claimedBy: o.claimed_name || null, claimedAt: o.claimed_at || null });
  const openList = (from) => db.prepare('SELECT o.*, u.name claimed_name FROM open_shifts o LEFT JOIN users u ON u.id = o.claimed_by WHERE o.day >= ? ORDER BY o.day, o.start, o.id').all(from);
  h.openShiftsFor = (uid) => {
    const today = localToday();
    return db.prepare("SELECT * FROM open_shifts WHERE status = 'open' AND day >= ? AND day <= ? ORDER BY day, start, id").all(today, addDays(today, 27))
      .map((o) => ({ ...openView(o), clash: !!clashFor(uid, o) }));
  };
  // A shift whose end is not after its start ends the next morning, so look at the days either side too.
  const spanOf = (d, st, en) => [`${d} ${st}`, `${en <= st ? addDays(d, 1) : d} ${en}`];
  const clashFor = (uid, o) => {
    const [a0, a1] = spanOf(o.day, o.start, o.end_time);
    return db.prepare('SELECT start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ?').all(uid, addDays(o.day, -1), addDays(o.day, 1))
      .some((r) => { const [b0, b1] = spanOf(r.start_local.slice(0, 10), r.start_local.slice(11, 16), r.end_local.slice(11, 16)); return b0 < a1 && b1 > a0; });
  };
  h.openShiftClaim = (user, id) => {
    const o = db.prepare('SELECT * FROM open_shifts WHERE id = ?').get(id);
    if (!o || o.status === 'cancelled') throw err('Not found', 404);
    if (o.status !== 'open') throw err('Someone already took that shift', 409);
    if (o.day < localToday()) throw err('That shift has passed', 409);
    if (clashFor(user.id, o)) throw err("You're already on the schedule then", 409);
    const sid = db.transaction(() => {
      const s = Number(db.prepare('INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)').run(user.id, `${o.day} ${o.start}`, `${o.day} ${o.end_time}`, o.position || null).lastInsertRowid);
      db.prepare("UPDATE open_shifts SET status = 'claimed', claimed_by = ?, schedule_id = ?, claimed_at = ? WHERE id = ?").run(user.id, s, nowSql(), o.id);
      return s;
    })();
    const warnings = h.shiftConflicts ? h.shiftConflicts(user.id, o.day, o.start, o.end_time) : [];
    tellManagers(`${biz()}: open shift taken`, `${user.name} took ${o.day} ${o.start}–${o.end_time}${o.position ? ` (${o.position})` : ''}.${warnings.length ? ` Check: ${warnings.join('; ')}.` : ''}`, '/open-shifts', `open-${o.id}`);
    audit(user, 'open_shift.claim', `#${o.id} ${o.day} ${o.start}-${o.end_time}`, null);
    notifyStaff('shifts');
    return { scheduleId: sid, warnings };
  };
  staff.get('/open-shifts', (req, res) => {
    const today = localToday();
    if (req.user.role === 'staff') return res.json({ today, list: h.openShiftsFor(req.user.id) });
    res.json({ today, list: openList(addDays(today, -7)).map(openView) });
  });
  staff.post('/open-shifts', mgr, (req, res) => {
    const b = parse(openSchema, req.body);
    if (b.date < localToday()) throw err('That day has passed');
    const ids = [];
    for (let i = 0; i < b.count; i++) ids.push(Number(db.prepare('INSERT INTO open_shifts (day, start, end_time, position, note, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(b.date, b.start, b.end, b.position, b.note, req.user.id, nowSql()).lastInsertRowid));
    pushToUsers(['staff'], { title: `${biz()}: shift up for grabs`, body: `${b.date} ${b.start}–${b.end}${b.position ? `, ${b.position}` : ''}. Take it from the clock-in screen.`, tag: `open-${ids[0]}`, url: '/open-shifts' }).catch(() => {});
    audit(req.user, 'open_shift.add', `${b.date} ${b.start}-${b.end} x${b.count}`, clientIp(req)); notifyStaff('shifts'); res.json({ ids });
  });
  staff.delete('/open-shifts/:id', mgr, (req, res) => {
    const o = db.prepare('SELECT * FROM open_shifts WHERE id = ?').get(idParam(req)); if (!o || o.status === 'cancelled') throw err('Not found', 404);
    if (o.status !== 'open') throw err('Someone already took it. Change the schedule instead.', 409);
    db.prepare("UPDATE open_shifts SET status = 'cancelled' WHERE id = ?").run(o.id); notifyStaff('shifts'); res.json({ ok: true });
  });
  staff.post('/open-shifts/:id/claim', (req, res) => res.json({ ok: true, ...h.openShiftClaim(req.user, idParam(req)) }));

  /* ================= staff handbook ================= */
  const policySchema = z.object({ title: z.string().trim().min(1, 'Give it a title').max(80), body: z.string().trim().min(10, 'Write the policy').max(20000) });
  const policy = (id) => { const p = db.prepare('SELECT * FROM policies WHERE id = ? AND active = 1').get(id); if (!p) throw err('Not found', 404); return p; };
  const activeStaff = () => db.prepare('SELECT id, name FROM users WHERE active = 1 ORDER BY name, id').all();
  const unsignedFor = (uid) => db.prepare('SELECT p.id, p.title, p.body, p.version FROM policies p WHERE p.active = 1 AND NOT EXISTS (SELECT 1 FROM policy_signs s WHERE s.policy_id = p.id AND s.user_id = ? AND s.version = p.version) ORDER BY p.id').all(uid);
  h.policiesFor = (uid) => unsignedFor(uid);
  h.policySign = (user, id) => {
    const p = policy(id);
    db.prepare('INSERT INTO policy_signs (policy_id, user_id, version, at) VALUES (?,?,?,?) ON CONFLICT(policy_id, user_id) DO UPDATE SET version = excluded.version, at = excluded.at').run(p.id, user.id, p.version, nowSql());
  };
  const policyView = (p, team) => {
    const signs = db.prepare('SELECT user_id, at FROM policy_signs WHERE policy_id = ? AND version = ?').all(p.id, p.version);
    const signed = new Map(signs.map((s) => [s.user_id, s.at]));
    return { id: p.id, title: p.title, version: p.version, updatedAt: p.updated_at, signed: team.filter((u) => signed.has(u.id)).length, team: team.length,
      missing: team.filter((u) => !signed.has(u.id)).map((u) => u.name) };
  };
  staff.get('/policies', (req, res) => {
    const team = activeStaff();
    const list = db.prepare('SELECT * FROM policies WHERE active = 1 ORDER BY id').all();
    if (req.user.role === 'staff') {
      const mine = new Set(unsignedFor(req.user.id).map((p) => p.id));
      return res.json({ list: list.map((p) => ({ id: p.id, title: p.title, version: p.version, updatedAt: p.updated_at, needsSign: mine.has(p.id) })) });
    }
    res.json({ list: list.map((p) => ({ ...policyView(p, team), needsSign: unsignedFor(req.user.id).some((x) => x.id === p.id) })) });
  });
  staff.get('/policies/:id', (req, res) => {
    const p = policy(idParam(req)); const mine = db.prepare('SELECT version, at FROM policy_signs WHERE policy_id = ? AND user_id = ?').get(p.id, req.user.id);
    res.json({ id: p.id, title: p.title, body: p.body, version: p.version, updatedAt: p.updated_at, mySign: mine ? { version: mine.version, at: mine.at, current: mine.version === p.version } : null });
  });
  staff.post('/policies', mgr, (req, res) => {
    const b = parse(policySchema, req.body);
    const id = Number(db.prepare('INSERT INTO policies (title, body, updated_at) VALUES (?,?,?)').run(b.title, b.body, nowSql()).lastInsertRowid);
    audit(req.user, 'policy.add', b.title, clientIp(req)); notifyStaff('policies'); res.json({ id });
  });
  // Changing the wording makes a new version that everyone signs again; a new title alone does not.
  staff.put('/policies/:id', mgr, (req, res) => {
    const p = policy(idParam(req)); const b = parse(policySchema, req.body);
    const bump = b.body !== p.body;
    db.prepare('UPDATE policies SET title = ?, body = ?, version = ?, updated_at = ? WHERE id = ?').run(b.title, b.body, p.version + (bump ? 1 : 0), bump ? nowSql() : p.updated_at, p.id);
    audit(req.user, 'policy.edit', `${b.title}${bump ? ` v${p.version + 1}` : ''}`, clientIp(req)); notifyStaff('policies'); res.json({ ok: true, version: p.version + (bump ? 1 : 0) });
  });
  staff.delete('/policies/:id', mgr, (req, res) => { const p = policy(idParam(req)); db.prepare('UPDATE policies SET active = 0 WHERE id = ?').run(p.id); audit(req.user, 'policy.remove', p.title, clientIp(req)); notifyStaff('policies'); res.json({ ok: true }); });
  staff.post('/policies/:id/sign', (req, res) => { h.policySign(req.user, idParam(req)); notifyStaff('policies'); res.json({ ok: true }); });

  /* ================= when someone leaves ================= */
  const REASONS = ['quit', 'let_go', 'seasonal', 'moved', 'school', 'other'];
  const leaver = (id) => { const l = db.prepare('SELECT * FROM leavers WHERE id = ?').get(id); if (!l) throw err('Not found', 404); return l; };
  const leaverView = (l) => {
    const u = db.prepare('SELECT id, name, role, active FROM users WHERE id = ?').get(l.user_id);
    const gear = h.gearHeldBy ? h.gearHeldBy(l.user_id) : [];
    const future = db.prepare('SELECT id, start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) > ? ORDER BY start_local, id').all(l.user_id, l.last_day);
    const open = db.prepare('SELECT COUNT(*) c FROM shifts WHERE user_id = ? AND clock_out IS NULL').get(l.user_id).c;
    const steps = [
      { key: 'shifts', label: 'Take them off future shifts', done: future.length === 0, detail: future.length ? `${future.length} shift${future.length === 1 ? '' : 's'} after ${l.last_day}` : '' },
      { key: 'clock', label: 'Clocked out', done: open === 0, detail: open ? 'Still clocked in' : '' },
      { key: 'gear', label: 'Keys, uniforms and gear back', done: gear.length === 0, detail: gear.map((g) => g.name).join(', ') },
      { key: 'final_pay', label: 'Final pay done', done: !!l.final_pay_at, detail: l.final_pay_at ? l.final_pay_at.slice(0, 10) : '' },
      { key: 'interview', label: 'Exit conversation', done: !!l.interview_at, detail: l.interview_at ? l.interview_at.slice(0, 10) : '' },
      { key: 'access', label: 'PIN turned off', done: !u || !u.active, detail: '' },
    ];
    return { id: l.id, userId: l.user_id, name: u?.name || 'Unknown', role: u?.role || null, lastDay: l.last_day, reason: l.reason, rehire: l.rehire, exitNotes: l.exit_notes, createdAt: l.created_at,
      closedAt: l.closed_at || null, steps, left: steps.filter((s) => !s.done).length };
  };
  const leaverSchema = z.object({ reason: z.enum(REASONS).default('quit'), rehire: z.enum(['yes', 'no', 'maybe']).default('maybe'), exitNotes: z.string().trim().max(2000).default('') });
  staff.get('/leavers', mgr, (req, res) => {
    const rows = db.prepare('SELECT * FROM leavers WHERE closed_at IS NULL OR closed_at >= ? ORDER BY last_day DESC, id DESC').all(`${addDays(localToday(), -90)} 00:00:00`);
    res.json({ list: rows.map(leaverView) });
  });
  staff.post('/leavers', mgr, (req, res) => {
    const b = parse(leaverSchema.extend({ userId: z.number().int().positive(), lastDay: dayField('Pick their last day') }), req.body);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(b.userId); if (!u) throw err('Unknown team member', 404);
    if (u.id === req.user.id) throw err("You can't start this for yourself");
    if (u.role === 'owner' && req.user.role !== 'owner') throw err('Not allowed', 403);
    if (db.prepare('SELECT 1 FROM leavers WHERE user_id = ? AND closed_at IS NULL').get(u.id)) throw err('Already on the list', 409);
    const id = Number(db.prepare('INSERT INTO leavers (user_id, last_day, reason, rehire, exit_notes, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(u.id, b.lastDay, b.reason, b.rehire, b.exitNotes, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'leaver.add', `${u.name} last day ${b.lastDay}`, clientIp(req)); res.json({ id });
  });
  staff.put('/leavers/:id', mgr, (req, res) => {
    const l = leaver(idParam(req)); const b = parse(leaverSchema.extend({ lastDay: dayField('Pick their last day') }), req.body);
    db.prepare('UPDATE leavers SET last_day = ?, reason = ?, rehire = ?, exit_notes = ? WHERE id = ?').run(b.lastDay, b.reason, b.rehire, b.exitNotes, l.id); res.json({ ok: true });
  });
  staff.post('/leavers/:id/step', mgr, (req, res) => {
    const l = leaver(idParam(req)); const b = parse(z.object({ step: z.enum(['final_pay', 'interview']), done: z.boolean().default(true) }), req.body);
    if (l.closed_at) throw err('This checklist is closed', 409);
    db.prepare(`UPDATE leavers SET ${b.step === 'final_pay' ? 'final_pay_at' : 'interview_at'} = ? WHERE id = ?`).run(b.done ? nowSql() : null, l.id); res.json({ ok: true });
  });
  staff.post('/leavers/:id/clear-shifts', mgr, (req, res) => {
    const l = leaver(idParam(req)); if (l.closed_at) throw err('This checklist is closed', 409);
    const ids = db.prepare('SELECT id FROM schedule WHERE user_id = ? AND substr(start_local,1,10) > ?').all(l.user_id, l.last_day).map((r) => r.id);
    db.transaction(() => { for (const id of ids) db.prepare('DELETE FROM schedule WHERE id = ?').run(id); })();
    audit(req.user, 'leaver.clear_shifts', `user ${l.user_id}: ${ids.length}`, clientIp(req)); notifyStaff('shifts'); res.json({ ok: true, removed: ids.length });
  });
  staff.post('/leavers/:id/close', mgr, (req, res) => {
    const l = leaver(idParam(req)); if (l.closed_at) throw err('Already closed', 409);
    const v = leaverView(l); if (v.left) throw err(`Still to do: ${v.steps.filter((s) => !s.done).map((s) => s.label.toLowerCase()).join(', ')}`, 409);
    db.prepare('UPDATE leavers SET closed_at = ? WHERE id = ?').run(nowSql(), l.id); audit(req.user, 'leaver.close', v.name, clientIp(req)); res.json({ ok: true });
  });
  staff.delete('/leavers/:id', mgr, (req, res) => { const l = leaver(idParam(req)); if (l.closed_at) throw err('Already closed', 409); db.prepare('DELETE FROM leavers WHERE id = ?').run(l.id); res.json({ ok: true }); });
}
