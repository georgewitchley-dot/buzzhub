// Round 40 (shiftrules): fair workweek scheduling (post the week, then every later change is logged with the
// predictability pay it owes), pay rate history and raise reviews, the hours each person wants per week, and the
// responsible alcohol service log.
import { z } from 'zod';
import { db, getSettings, payWeekStartDow, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds, wageHooks } from './ops.js';
import { hireHooks } from './teamcycle.js';
import { every } from './autopilot.js';
import { scheduleWarningsFull, shiftDayText, shiftRangeText } from './schedcheck.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS schedule_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, week_start TEXT NOT NULL UNIQUE, posted_on TEXT NOT NULL, snapshot TEXT NOT NULL, baseline TEXT NOT NULL,
    posted_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS schedule_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, schedule_id INTEGER NOT NULL, user_id INTEGER NOT NULL, kind TEXT NOT NULL,
    shift_day TEXT NOT NULL, before_text TEXT NOT NULL DEFAULT '', after_text TEXT NOT NULL DEFAULT '', hours_delta REAL NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0,
    premium_cents INTEGER NOT NULL DEFAULT 0, waived_note TEXT, waived_by INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_schedule_changes ON schedule_changes(post_id, id);
  CREATE TABLE IF NOT EXISTS pay_rates (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, old_cents INTEGER, new_cents INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '',
    by_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_pay_rates ON pay_rates(user_id, id);
  CREATE TABLE IF NOT EXISTS hours_wanted (user_id INTEGER PRIMARY KEY, min_hours INTEGER NOT NULL, max_hours INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS service_incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, place TEXT NOT NULL DEFAULT '', guest TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    user_id INTEGER, at TEXT NOT NULL, signed_by INTEGER, signed_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_service_incidents ON service_incidents(at);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r2 = (x) => Math.round(x * 100) / 100;
const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
const weekStartOf = (d) => { const start = payWeekStartDow(); return addDays(d, -((dowOf(d) - start + 7) % 7)); };
const hoursOf = (start, end) => Math.max(0, (Date.parse(`${end.replace(' ', 'T')}:00Z`) - Date.parse(`${start.replace(' ', 'T')}:00Z`)) / 3600000);
const weekRows = (ws) => db.prepare('SELECT id, user_id, start_local, end_local FROM schedule WHERE start_local >= ? AND start_local < ? ORDER BY id').all(`${ws} 00:00`, `${addDays(ws, 7)} 00:00`)
  .map((r) => ({ id: r.id, userId: r.user_id, start: r.start_local, end: r.end_local }));
const shiftText = (s) => `${s.start.slice(5, 10)} ${s.start.slice(11, 16)}-${s.end.slice(11, 16)}`;

/** Compares each posted week (not yet over) with the schedule as it is now and logs what changed since the last look. */
export function detectScheduleChanges() {
  const s = getSettings(); const notice = Number(s.fair_notice_days) || 0; const premium = Number(s.fair_premium_cents) || 0;
  const today = localToday(); let n = 0;
  for (const p of db.prepare('SELECT * FROM schedule_posts WHERE week_start >= ? ORDER BY id').all(addDays(today, -7))) {
    const before = JSON.parse(p.baseline); const now = weekRows(p.week_start);
    const was = new Map(before.map((r) => [r.id, r])); const is = new Map(now.map((r) => [r.id, r]));
    const changes = [];
    const lateFor = (day) => notice > 0 && daysBetween(today, day) < notice;
    const add = (r, kind, b, a, delta) => changes.push({ r, kind, b, a, delta });
    for (const r of before) {
      const c = is.get(r.id);
      if (!c) add(r, 'removed', shiftText(r), '', -hoursOf(r.start, r.end));
      else if (c.userId !== r.userId) { add(r, 'removed', shiftText(r), '', -hoursOf(r.start, r.end)); add(c, 'added', '', shiftText(c), hoursOf(c.start, c.end)); }
      else if (c.start !== r.start || c.end !== r.end) add(c, 'changed', shiftText(r), shiftText(c), hoursOf(c.start, c.end) - hoursOf(r.start, r.end));
    }
    for (const c of now) if (!was.has(c.id)) add(c, 'added', '', shiftText(c), hoursOf(c.start, c.end));
    if (!changes.length) continue;
    const at = nowSql();
    db.transaction(() => {
      for (const x of changes) {
        const day = x.r.start.slice(0, 10); const late = lateFor(day);
        db.prepare('INSERT INTO schedule_changes (post_id, schedule_id, user_id, kind, shift_day, before_text, after_text, hours_delta, late, premium_cents, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(p.id, x.r.id, x.r.userId, x.kind, day, x.b, x.a, r2(x.delta), late ? 1 : 0, late ? premium : 0, at);
        n += 1;
      }
      db.prepare('UPDATE schedule_posts SET baseline = ? WHERE id = ?').run(JSON.stringify(now), p.id);
    })();
  }
  return n;
}

/** A posted week still tracked for changes (it is not more than a week over). */
const tracked = (ws) => ws >= addDays(localToday(), -7) && Boolean(db.prepare('SELECT 1 FROM schedule_posts WHERE week_start = ?').get(ws));

/** Round 58: logs shifts just taken off the schedule (already deleted): when any of them is in a posted week still
 *  tracked, the change check runs at once (the same records, notice and predictability pay as its usual run) and the
 *  premium owed for these shifts is added up. Used by a single shift delete and by undoing a copy. Sends no alerts. */
export function logScheduleRemovals(gone) {
  const hit = gone.filter((g) => tracked(weekStartOf(g.start_local.slice(0, 10))));
  if (!hit.length) return { posted: false, premiumCents: 0 };
  const last = db.prepare('SELECT COALESCE(MAX(id), 0) m FROM schedule_changes').get().m;
  detectScheduleChanges();
  let premiumCents = 0;
  for (const g of hit) premiumCents += db.prepare('SELECT COALESCE(SUM(premium_cents), 0) c FROM schedule_changes WHERE id > ? AND schedule_id = ?').get(last, g.id).c;
  return { posted: true, premiumCents };
}

export function registerShiftRules({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');

  /* ================= fair workweek ================= */
  const postView = (p, notice) => {
    if (!p) return null;
    const deadline = notice ? addDays(p.week_start, -notice) : null;
    return { id: p.id, weekStart: p.week_start, postedOn: p.posted_on, postedBy: nameOf(p.posted_by), at: p.at, deadline, late: Boolean(deadline && p.posted_on > deadline), shifts: JSON.parse(p.snapshot).length };
  };
  const changeView = (c) => ({ id: c.id, userId: c.user_id, name: nameOf(c.user_id) || '?', kind: c.kind, day: c.shift_day, before: c.before_text, after: c.after_text, hoursDelta: c.hours_delta,
    late: Boolean(c.late), premiumCents: c.waived_by ? 0 : c.premium_cents, waived: Boolean(c.waived_by), waivedNote: c.waived_note || '', at: c.at });
  staff.get('/fair-schedule', mgr, (req, res) => {
    detectScheduleChanges();
    const s = getSettings(); const notice = Number(s.fair_notice_days) || 0;
    const ws = weekStartOf(validDay(req.query.weekStart) ? req.query.weekStart : localToday());
    const p = db.prepare('SELECT * FROM schedule_posts WHERE week_start = ?').get(ws);
    const changes = p ? db.prepare('SELECT * FROM schedule_changes WHERE post_id = ? ORDER BY id DESC').all(p.id).map(changeView) : [];
    const by = new Map();
    for (const c of changes) { const g = by.get(c.userId) || { userId: c.userId, name: c.name, changes: 0, owedCents: 0, hoursDelta: 0 }; g.changes += 1; g.owedCents += c.premiumCents; g.hoursDelta = r2(g.hoursDelta + c.hoursDelta); by.set(c.userId, g); }
    const recent = db.prepare('SELECT * FROM schedule_posts ORDER BY week_start DESC LIMIT 8').all().map((x) => ({ ...postView(x, notice), changes: db.prepare('SELECT COUNT(*) c FROM schedule_changes WHERE post_id = ?').get(x.id).c,
      owedCents: db.prepare('SELECT COALESCE(SUM(premium_cents),0) c FROM schedule_changes WHERE post_id = ? AND waived_by IS NULL').get(x.id).c }));
    res.json({ noticeDays: notice, premiumCents: Number(s.fair_premium_cents) || 0, weekStart: ws, deadline: notice ? addDays(ws, -notice) : null, shiftsNow: weekRows(ws).length,
      post: postView(p, notice), changes, people: [...by.values()].sort((a, b) => b.owedCents - a.owedCents || cmp(a.name, b.name)),
      totals: { changes: changes.length, late: changes.filter((c) => c.late).length, owedCents: changes.reduce((a, c) => a + c.premiumCents, 0) }, recent });
  });
  staff.post('/schedule-posts', mgr, (req, res) => {
    const b = parse(z.object({ weekStart: z.string().refine(validDay, 'Pick the week'), confirm: z.boolean().optional() }), req.body);
    const ws = weekStartOf(b.weekStart);
    if (ws < weekStartOf(localToday())) throw err('That week has already started', 409);
    if (db.prepare('SELECT 1 FROM schedule_posts WHERE week_start = ?').get(ws)) throw err('That week is already posted. Changes from now on are logged.', 409);
    const rows = weekRows(ws); if (!rows.length) throw err('There are no shifts in that week yet');
    // Round 47: a week the schedule check flags (hours with too few people, labor forecast over target) needs a yes first.
    // Round 48: when labor is over target, the suggested cuts come along so they can be applied from the warning.
    const { warnings, cuts } = scheduleWarningsFull(ws);
    if (warnings.length && b.confirm !== true) {
      return res.status(409).json({ error: 'This week has some warnings. Look them over, then post it anyway if it is right.', needsConfirm: true, warnings, cuts });
    }
    const id = Number(db.prepare('INSERT INTO schedule_posts (week_start, posted_on, snapshot, baseline, posted_by, at) VALUES (?,?,?,?,?,?)')
      .run(ws, localToday(), JSON.stringify(rows), JSON.stringify(rows), req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'schedule.post', `week of ${ws} (${rows.length} shifts)${warnings.length ? `, posted with warnings: ${warnings.join('; ')}` : ''}`, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: 'The schedule is up', body: `Your shifts for the week of ${ws} are posted.`, tag: 'schedule', url: '/my-shifts' }).catch(() => {});
    notifyStaff('shifts'); res.json({ id, weekStart: ws, shifts: rows.length, warnings });
  });
  /* Round 48: change a scheduled shift (times, day, person, note). The same checks as adding one: end after start, an
   * active team member, and the same warnings (time off, availability, under-18 rules, rest between shifts). When the
   * week is already posted (and still tracked) the change is logged right away, with any predictability pay it owes,
   * and the people on the shift get an alert, since they have already seen the posted week. */
  const STAMP = /^(\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}$/;
  const editSchema = z.object({ start: z.string().regex(STAMP, 'Pick a start time'), end: z.string().regex(STAMP, 'Pick an end time'), date: z.string().refine(validDay, 'Pick a day').optional(),
    userId: z.number().int().optional(), note: z.string().trim().max(40).nullable().optional(), role_note: z.string().trim().max(40).nullable().optional() });
  staff.put('/schedule/:id', mgr, (req, res) => {
    const b = parse(editSchema, req.body);
    const s = db.prepare('SELECT * FROM schedule WHERE id = ?').get(idParam(req)); if (!s) throw err('That shift is not on the schedule any more', 404);
    const oldDay = s.start_local.slice(0, 10);
    const day = b.start.length > 5 ? b.start.slice(0, 10) : b.date || oldDay;
    if (!validDay(day)) throw err('Pick a day');
    const start = b.start.length > 5 ? b.start : `${day} ${b.start}`;
    const end = b.end.length > 5 ? b.end : `${day} ${b.end}`;
    if (end <= start) throw err('End must be after start');
    if (end.slice(0, 10) !== day && !(end.slice(0, 10) === addDays(day, 1) && end.slice(11) <= start.slice(11))) throw err('A shift can end the next morning at the latest');
    const uid = b.userId ?? s.user_id;
    if (uid !== s.user_id && !db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(uid)) throw err('Unknown team member', 404);
    const noteIn = b.role_note !== undefined ? b.role_note : b.note;
    const note = noteIn === undefined ? s.role_note : noteIn || null;
    db.prepare('UPDATE schedule SET user_id = ?, start_local = ?, end_local = ?, role_note = ? WHERE id = ?').run(uid, start, end, note, s.id);
    const was = shiftDayText(oldDay); const now = shiftDayText(day);
    const before = shiftRangeText(s.start_local.slice(11, 16), s.end_local.slice(11, 16)); const after = shiftRangeText(start.slice(11, 16), end.slice(11, 16));
    const who = nameOf(s.user_id) || 'someone'; const toWho = nameOf(uid) || 'someone';
    const timesChanged = start !== s.start_local || end !== s.end_local; const moved = uid !== s.user_id;
    const when = day === oldDay ? `(${was.md})` : `(${was.md} to ${now.md})`;
    let detail = null;
    if (timesChanged) detail = `Changed ${who}'s ${was.wd} shift from ${before} to ${day === oldDay ? '' : `${now.wd} `}${after}${moved ? ` and gave it to ${toWho}` : ''} ${when}`;
    else if (moved) detail = `Gave ${who}'s ${was.wd} ${before} shift to ${toWho} ${when}`;
    else if ((note || null) !== (s.role_note || null)) detail = `Changed the note on ${who}'s ${was.wd} ${before} shift ${when}`;
    if (detail) audit(req.user, 'schedule.edit', detail, clientIp(req));
    const warnings = h.shiftConflicts ? h.shiftConflicts(uid, day, start.slice(11), end.slice(11)) : [];
    const posted = (timesChanged || moved) && (tracked(weekStartOf(oldDay)) || tracked(weekStartOf(day)));
    let premiumCents = 0; let notice = null;
    if (posted) {
      const last = db.prepare('SELECT COALESCE(MAX(id), 0) m FROM schedule_changes').get().m;
      detectScheduleChanges();
      premiumCents = db.prepare('SELECT COALESCE(SUM(premium_cents), 0) c FROM schedule_changes WHERE id > ? AND schedule_id = ?').get(last, s.id).c;
      const first = (n) => String(n).split(' ')[0];
      const upcoming = oldDay >= localToday() || day >= localToday();
      const tell = [];
      if (upcoming) {
        const tellOne = (to, body) => pushToUsers(['staff', 'manager', 'owner'], { title: 'Your schedule changed', body, tag: 'schedule', url: '/my-shifts' }, to).catch(() => {});
        if (moved) {
          tellOne(s.user_id, `Your ${was.wd} ${before} shift (${was.md}) is no longer yours.`);
          tellOne(uid, `You have a new shift: ${now.wd} ${after} (${now.md}).`);
          tell.push(first(who), first(toWho));
        } else if (timesChanged) {
          tellOne(uid, `Your ${was.wd} shift (${was.md}) is now ${day === oldDay ? '' : `${now.wd} (${now.md}) `}${after}. It was ${before}.`);
          tell.push(first(who));
        }
      }
      notice = `This week was already posted, so the change is logged${tell.length ? ` and ${tell.join(' and ')} ${tell.length > 1 ? 'get' : 'gets'} an alert` : ''}.`
        + (premiumCents > 0 ? ` It is inside the notice window, so ${money(premiumCents)} predictability pay is owed unless you waive it on the Fair schedule page.` : '');
    }
    notifyStaff('shifts');
    res.json({ ok: true, warnings, posted, premiumCents, notice });
  });
  /* Round 49: a shift taken off a posted week (DELETE /schedule/:id in ops.js) is handled like an edit: the removal is
   * logged right away with any predictability pay it owes, and the person gets an alert if the shift is today or later. */
  h.scheduleRemoved = (gone) => {
    const day = gone.start_local.slice(0, 10);
    const { posted, premiumCents } = logScheduleRemovals([gone]);
    if (!posted) return { posted: false, premiumCents: 0, notice: null };
    const d = shiftDayText(day); const range = shiftRangeText(gone.start_local.slice(11, 16), gone.end_local.slice(11, 16));
    let tell = '';
    if (day >= localToday() && gone.name) {
      pushToUsers(['staff', 'manager', 'owner'], { title: 'Your schedule changed', body: `Your ${d.wd} ${range} shift (${d.md}) was taken off the schedule.`, tag: 'schedule', url: '/my-shifts' }, gone.user_id).catch(() => {});
      tell = String(gone.name).split(' ')[0];
    }
    const notice = `This week was already posted, so removing the shift is logged${tell ? ` and ${tell} gets an alert` : ''}.`
      + (premiumCents > 0 ? ` It is inside the notice window, so ${money(premiumCents)} predictability pay is owed unless you waive it on the Fair schedule page.` : '');
    return { posted: true, premiumCents, notice };
  };
  staff.post('/schedule-changes/:id/waive', mgr, (req, res) => {
    const c = db.prepare('SELECT * FROM schedule_changes WHERE id = ?').get(idParam(req)); if (!c) throw err('Not found', 404);
    if (c.waived_by) throw err('Already waived', 409);
    const b = parse(z.object({ note: z.string({ error: 'Say why' }).trim().min(1, 'Say why').max(120) }), req.body);
    db.prepare('UPDATE schedule_changes SET waived_note = ?, waived_by = ? WHERE id = ?').run(b.note, req.user.id, c.id);
    audit(req.user, 'schedule.premium_waive', `${nameOf(c.user_id)} ${c.shift_day}: ${b.note}`, clientIp(req)); notifyStaff('shifts'); res.json({ ok: true });
  });
  staff.get('/me/schedule-changes', (req, res) => {
    detectScheduleChanges();
    res.json(db.prepare('SELECT * FROM schedule_changes WHERE user_id = ? AND at >= ? ORDER BY id DESC LIMIT 30').all(req.user.id, `${addDays(localToday(), -60)} 00:00:00`).map(changeView));
  });
  every('schedule change sweep', 10 * 60 * 1000, () => forEachLocation(() => detectScheduleChanges()).catch(() => {}));

  /* ================= pay rate history and raise reviews ================= */
  const logRate = (uid, kind, oldC, newC, reason, byId) => db.prepare('INSERT INTO pay_rates (user_id, kind, old_cents, new_cents, reason, by_id, at) VALUES (?,?,?,?,?,?,?)').run(uid, kind, oldC, newC, reason || '', byId, nowSql());
  wageHooks.push((uid, oldC, newC, user, reason) => { if (oldC !== newC) logRate(uid, 'change', oldC, newC, reason, user?.id || null); });
  hireHooks.push((a, uid) => { const u = db.prepare('SELECT hourly_cents FROM users WHERE id = ?').get(uid); logRate(uid, 'hired', null, u?.hourly_cents || 0, 'Hired', null); });
  const rateView = (r) => ({ id: r.id, kind: r.kind, oldCents: r.old_cents, newCents: r.new_cents, reason: r.reason, by: nameOf(r.by_id), at: r.at });
  staff.get('/pay-rates', owner, (req, res) => {
    const months = Number(getSettings().pay_review_months) || 0; const today = localToday();
    const people = db.prepare("SELECT id, name, role, hourly_cents, created_at FROM users WHERE active = 1 AND role <> 'owner' ORDER BY name, id").all().map((u) => {
      const last = db.prepare('SELECT * FROM pay_rates WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(u.id);
      const lastRaise = db.prepare("SELECT * FROM pay_rates WHERE user_id = ? AND kind = 'change' AND COALESCE(old_cents, 0) > 0 AND new_cents > old_cents ORDER BY id DESC LIMIT 1").get(u.id);
      const since = (last?.at || u.created_at).slice(0, 10);
      const dueOn = months ? addDays(since, Math.round(months * 30.4)) : null;
      return { userId: u.id, name: u.name, role: u.role, hourlyCents: u.hourly_cents, lastRaiseAt: lastRaise?.at || null, lastRaiseCents: lastRaise ? lastRaise.new_cents - lastRaise.old_cents : null,
        lastReviewOn: since, reviewDueOn: dueOn, reviewDue: Boolean(dueOn && dueOn <= today), changes: db.prepare("SELECT COUNT(*) c FROM pay_rates WHERE user_id = ? AND kind = 'change'").get(u.id).c };
    });
    const history = db.prepare('SELECT r.*, u.name FROM pay_rates r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 100').all().map((r) => ({ ...rateView(r), userId: r.user_id, name: r.name || '?' }));
    res.json({ reviewMonths: months, people, history, due: people.filter((p) => p.reviewDue).length });
  });
  staff.get('/pay-rates/:id', owner, (req, res) => {
    const u = db.prepare('SELECT id, name, hourly_cents FROM users WHERE id = ?').get(idParam(req)); if (!u) throw err('Not found', 404);
    res.json({ userId: u.id, name: u.name, hourlyCents: u.hourly_cents, history: db.prepare('SELECT * FROM pay_rates WHERE user_id = ? ORDER BY id DESC').all(u.id).map(rateView) });
  });
  staff.post('/pay-rates/:id/review', owner, (req, res) => {
    const u = db.prepare('SELECT id, name, hourly_cents, active FROM users WHERE id = ?').get(idParam(req)); if (!u || !u.active) throw err('Not found', 404);
    const b = parse(z.object({ note: z.string({ error: 'Say how the review went' }).trim().min(1, 'Say how the review went').max(200) }), req.body);
    logRate(u.id, 'review', u.hourly_cents, u.hourly_cents, b.note, req.user.id);
    audit(req.user, 'pay.review', `${u.name}: ${b.note}`, clientIp(req)); notifyStaff('payroll'); res.json({ ok: true });
  });

  /* ================= hours wanted per week ================= */
  const wantSchema = z.object({ minHours: z.number().int().min(0).max(80), maxHours: z.number().int().min(1, { error: 'Want at least 1 hour' }).max(80), note: z.string().trim().max(120).default('') })
    .refine((b) => b.maxHours >= b.minHours, { message: 'The most has to be at least the least', path: ['maxHours'] });
  const saveWant = (uid, b) => db.prepare(`INSERT INTO hours_wanted (user_id, min_hours, max_hours, note, at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET min_hours = excluded.min_hours, max_hours = excluded.max_hours, note = excluded.note, at = excluded.at`).run(uid, b.minHours, b.maxHours, b.note, nowSql());
  const wantOf = (uid) => { const w = db.prepare('SELECT * FROM hours_wanted WHERE user_id = ?').get(uid); return w ? { minHours: w.min_hours, maxHours: w.max_hours, note: w.note, at: w.at } : null; };
  staff.get('/me/hours-wanted', (req, res) => res.json(wantOf(req.user.id)));
  staff.put('/me/hours-wanted', (req, res) => { const b = parse(wantSchema, req.body); saveWant(req.user.id, b); notifyStaff('shifts'); res.json(wantOf(req.user.id)); });
  staff.put('/hours-wanted/:id', mgr, (req, res) => {
    const u = db.prepare('SELECT id FROM users WHERE id = ? AND active = 1').get(idParam(req)); if (!u) throw err('Not found', 404);
    const b = parse(wantSchema, req.body); saveWant(u.id, b); notifyStaff('shifts'); res.json(wantOf(u.id));
  });
  staff.get('/hours-wanted', mgr, (req, res) => {
    const ws = weekStartOf(validDay(req.query.weekStart) ? req.query.weekStart : localToday());
    const rows = weekRows(ws);
    const people = db.prepare("SELECT id, name, role FROM users WHERE active = 1 AND role <> 'owner' ORDER BY name, id").all().map((u) => {
      const w = wantOf(u.id); const hrs = r2(rows.filter((r) => r.userId === u.id).reduce((a, r) => a + hoursOf(r.start, r.end), 0));
      const status = !w ? 'unset' : hrs > w.maxHours ? 'over' : hrs < w.minHours ? 'under' : 'ok';
      return { userId: u.id, name: u.name, role: u.role, minHours: w?.minHours ?? null, maxHours: w?.maxHours ?? null, note: w?.note || '', scheduledHours: hrs, shifts: rows.filter((r) => r.userId === u.id).length, status };
    });
    res.json({ weekStart: ws, people, totals: { over: people.filter((p) => p.status === 'over').length, under: people.filter((p) => p.status === 'under').length, unset: people.filter((p) => p.status === 'unset').length } });
  });

  /* ================= responsible alcohol service log ================= */
  const KINDS = ['cutoff', 'refused', 'fake_id', 'ride', 'other'];
  const incView = (i) => ({ id: i.id, kind: i.kind, place: i.place, guest: i.guest, note: i.note, userId: i.user_id, by: nameOf(i.user_id), at: i.at, signedBy: nameOf(i.signed_by), signedAt: i.signed_at });
  staff.post('/service-log', (req, res) => {
    const b = parse(z.object({ kind: z.enum(KINDS), place: z.string().trim().max(40).default(''), guest: z.string().trim().max(120).default(''), note: z.string().trim().max(500).default('') }), req.body);
    if (b.kind === 'other' && !b.note) throw err('Say what happened');
    if (!b.guest && !b.place) throw err('Say where or who, so the manager can follow up');
    const id = Number(db.prepare('INSERT INTO service_incidents (kind, place, guest, note, user_id, at) VALUES (?,?,?,?,?,?)').run(b.kind, b.place, b.guest, b.note, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'bar.service_log', `${b.kind}${b.place ? ` at ${b.place}` : ''}`, clientIp(req));
    pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: alcohol service`, body: `${req.user.name} logged ${b.kind === 'fake_id' ? 'a fake ID' : b.kind === 'cutoff' ? 'a guest cut off' : b.kind === 'refused' ? 'a refused sale' : b.kind === 'ride' ? 'a ride called' : 'an incident'}${b.place ? ` at ${b.place}` : ''}.`, tag: 'service-log', url: '/service-log' }).catch(() => {});
    notifyStaff('bar'); res.json({ id });
  });
  staff.get('/service-log', (req, res) => {
    const today = localToday(); const days = Number(req.query.days); const n = Number.isInteger(days) && days >= 7 && days <= 365 ? days : 30;
    const since = dayBounds(addDays(today, -(n - 1))).start;
    const all = db.prepare('SELECT * FROM service_incidents WHERE at >= ? ORDER BY at DESC, id DESC').all(since).map(incView);
    const list = isMgr(req.user) ? all : all.filter((i) => i.userId === req.user.id);
    const by = new Map(); for (const i of list) { const g = by.get(i.userId) || { name: i.by || '?', count: 0 }; g.count += 1; by.set(i.userId, g); }
    res.json({ days: n, incidents: list, kinds: KINDS.map((k) => ({ kind: k, count: list.filter((i) => i.kind === k).length })), people: [...by.values()].sort((a, b) => b.count - a.count || cmp(a.name, b.name)),
      unsigned: list.filter((i) => !i.signedAt).length });
  });
  staff.post('/service-log/:id/sign', mgr, (req, res) => {
    const i = db.prepare('SELECT * FROM service_incidents WHERE id = ?').get(idParam(req)); if (!i) throw err('Not found', 404);
    if (i.signed_at) throw err('Already signed', 409);
    if (i.user_id === req.user.id && req.user.role !== 'owner') throw err('Another manager signs your own entry', 403);
    db.prepare('UPDATE service_incidents SET signed_by = ?, signed_at = ? WHERE id = ?').run(req.user.id, nowSql(), i.id); notifyStaff('bar'); res.json({ ok: true });
  });
  staff.delete('/service-log/:id', (req, res) => {
    const i = db.prepare('SELECT * FROM service_incidents WHERE id = ?').get(idParam(req)); if (!i) throw err('Not found', 404);
    if (i.signed_at) throw err('It was signed. Keep the record.', 409);
    const fresh = Date.now() - Date.parse(`${i.at.replace(' ', 'T')}Z`) < 3600000;
    if (!isMgr(req.user) && !(i.user_id === req.user.id && fresh)) throw err('Only a manager can remove this', 403);
    db.prepare('DELETE FROM service_incidents WHERE id = ?').run(i.id); notifyStaff('bar'); res.json({ ok: true });
  });
}
