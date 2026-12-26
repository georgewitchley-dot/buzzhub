// Round 39 (crewpath): pay advances paid back over the next pay periods, staff referral bonuses (from the hiring
// pipeline), the pay adjustments list for each payroll run, trainee shadow shifts with trainer sign-off (they sign the
// existing training modules), and interview scorecards for comparing applicants.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { assertOpenRange } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { hireHooks } from './teamcycle.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS pay_advances (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL, periods INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '',
    given_on TEXT NOT NULL, from_drawer INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', closed_note TEXT NOT NULL DEFAULT '', closed_at TEXT, given_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS advance_repayments (id INTEGER PRIMARY KEY AUTOINCREMENT, advance_id INTEGER NOT NULL, cents INTEGER NOT NULL, period_from TEXT, period_to TEXT, note TEXT NOT NULL DEFAULT '',
    user_id INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS referral_bonuses (id INTEGER PRIMARY KEY AUTOINCREMENT, applicant_id INTEGER NOT NULL UNIQUE, referrer_id INTEGER NOT NULL, hire_id INTEGER NOT NULL, hired_on TEXT NOT NULL,
    due_on TEXT NOT NULL, cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', note TEXT NOT NULL DEFAULT '', period_to TEXT, closed_at TEXT, closed_by INTEGER);
  CREATE TABLE IF NOT EXISTS shadow_plans (id INTEGER PRIMARY KEY AUTOINCREMENT, trainee_id INTEGER NOT NULL, trainer_id INTEGER NOT NULL, shifts_needed INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
    cleared_at TEXT, cleared_by INTEGER, created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS shadow_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id INTEGER NOT NULL, day TEXT NOT NULL, start_local TEXT NOT NULL, end_local TEXT NOT NULL, trainer_id INTEGER NOT NULL,
    schedule_id INTEGER, rating INTEGER, notes TEXT NOT NULL DEFAULT '', skills TEXT NOT NULL DEFAULT '[]', done_at TEXT, done_by INTEGER);
  CREATE INDEX IF NOT EXISTS idx_shadow_shifts ON shadow_shifts(plan_id, day);
  CREATE TABLE IF NOT EXISTS interview_kits (id INTEGER PRIMARY KEY AUTOINCREMENT, position TEXT NOT NULL, questions TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS interview_scores (id INTEGER PRIMARY KEY AUTOINCREMENT, applicant_id INTEGER NOT NULL, kit_id INTEGER NOT NULL, user_id INTEGER NOT NULL, answers TEXT NOT NULL,
    pct REAL NOT NULL, at TEXT NOT NULL, UNIQUE (applicant_id, kit_id, user_id));`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r1 = (x) => Math.round(x * 10) / 10;
const dayField = (msg) => z.string().refine(validDay, msg);
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
const userRow = (id) => db.prepare('SELECT id, name, role, active FROM users WHERE id = ?').get(id);
const nameOf = (id) => (id ? userRow(id)?.name || null : null);

/** A hire from the pipeline that someone referred earns the referrer a bonus once the new person has stayed long enough. */
hireHooks.push((a, uid) => {
  const s = getSettings(); const cents = Number(s.staff_referral_bonus_cents) || 0;
  if (!cents || !a.referred_by) return;
  const today = localToday(); const days = Number(s.staff_referral_days) || 90;
  db.prepare('INSERT OR IGNORE INTO referral_bonuses (applicant_id, referrer_id, hire_id, hired_on, due_on, cents) VALUES (?,?,?,?,?,?)').run(a.id, a.referred_by, uid, today, addDays(today, days), cents);
});

export function registerCrewPath({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');

  /* ================= pay advances ================= */
  const paidOf = (id) => db.prepare('SELECT COALESCE(SUM(cents),0) c FROM advance_repayments WHERE advance_id = ?').get(id).c;
  const advView = (a) => {
    const paid = paidOf(a.id); const inst = Math.ceil(a.amount_cents / a.periods);
    return { id: a.id, userId: a.user_id, name: nameOf(a.user_id), amountCents: a.amount_cents, paidCents: paid, balanceCents: a.amount_cents - paid, installmentCents: inst, periods: a.periods,
      reason: a.reason, givenOn: a.given_on, givenBy: nameOf(a.given_by), fromDrawer: Boolean(a.from_drawer), status: a.status, closedNote: a.closed_note, closedAt: a.closed_at,
      repayments: db.prepare('SELECT id, cents, period_from, period_to, note, at FROM advance_repayments WHERE advance_id = ? ORDER BY id').all(a.id) };
  };
  const advance = (id) => { const a = db.prepare('SELECT * FROM pay_advances WHERE id = ?').get(id); if (!a) throw err('Not found', 404); return a; };
  staff.get('/pay-advances', owner, (req, res) => {
    const since = addDays(localToday(), -180);
    res.json({ maxCents: Number(getSettings().pay_advance_max_cents) || 0,
      open: db.prepare("SELECT * FROM pay_advances WHERE status = 'open' ORDER BY given_on, id").all().map(advView),
      closed: db.prepare("SELECT * FROM pay_advances WHERE status <> 'open' AND given_on >= ? ORDER BY closed_at DESC, id DESC").all(since).map(advView) });
  });
  staff.post('/pay-advances', owner, (req, res) => {
    const max = Number(getSettings().pay_advance_max_cents) || 0;
    if (!max) throw err('Pay advances are off. Set the most you will advance in Settings.', 409);
    const b = parse(z.object({ userId: z.number().int(), amountCents: z.number().int().min(100).max(10_000_000), periods: z.number().int().min(1).max(6).default(1),
      reason: z.string().trim().max(120).default(''), fromDrawer: z.boolean().default(false) }), req.body);
    const u = userRow(b.userId); if (!u || !u.active) throw err('Pick someone on the team');
    if (b.amountCents > max) throw err(`The most is ${money(max)}`);
    if (db.prepare("SELECT 1 FROM pay_advances WHERE user_id = ? AND status = 'open'").get(u.id)) throw err('They are still paying back an advance', 409);
    const cs = b.fromDrawer ? db.prepare('SELECT id FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1').get() : null;
    if (b.fromDrawer && !cs) throw err('Open the drawer first', 409);
    const at = nowSql();
    const id = db.transaction(() => {
      const aid = Number(db.prepare('INSERT INTO pay_advances (user_id, amount_cents, periods, reason, given_on, from_drawer, given_by, at) VALUES (?,?,?,?,?,?,?,?)')
        .run(u.id, b.amountCents, b.periods, b.reason, localToday(), b.fromDrawer ? 1 : 0, req.user.id, at).lastInsertRowid);
      if (cs) db.prepare("INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES (?, 'out', ?, ?, ?, ?)").run(cs.id, b.amountCents, `Pay advance: ${u.name}`, req.user.id, at);
      return aid;
    })();
    audit(req.user, 'pay.advance', `${u.name} ${money(b.amountCents)} over ${b.periods}`, clientIp(req)); notifyStaff('payroll'); if (cs) notifyStaff('cash');
    res.json({ id });
  });
  const repay = (a, cents, from, to, note, uid) => {
    db.prepare('INSERT INTO advance_repayments (advance_id, cents, period_from, period_to, note, user_id, at) VALUES (?,?,?,?,?,?,?)').run(a.id, cents, from, to, note, uid, nowSql());
    if (paidOf(a.id) >= a.amount_cents) db.prepare("UPDATE pay_advances SET status = 'repaid', closed_at = ? WHERE id = ?").run(nowSql(), a.id);
  };
  staff.post('/pay-advances/:id/repay', owner, (req, res) => {
    const a = advance(idParam(req)); if (a.status !== 'open') throw err('This advance is closed', 409);
    const b = parse(z.object({ cents: z.number().int().min(1).max(10_000_000), note: z.string().trim().max(120).default('') }), req.body);
    const bal = a.amount_cents - paidOf(a.id); if (b.cents > bal) throw err(`Only ${money(bal)} is left`);
    db.transaction(() => repay(a, b.cents, null, null, b.note || 'Paid back', req.user.id))();
    notifyStaff('payroll'); res.json(advView(advance(a.id)));
  });
  staff.post('/pay-advances/:id/forgive', owner, (req, res) => {
    const a = advance(idParam(req)); if (a.status !== 'open') throw err('This advance is closed', 409);
    const b = parse(z.object({ note: z.string({ error: 'Say why' }).trim().min(1, 'Say why').max(120) }), req.body);
    db.prepare("UPDATE pay_advances SET status = 'forgiven', closed_note = ?, closed_at = ? WHERE id = ?").run(b.note, nowSql(), a.id);
    audit(req.user, 'pay.advance_forgive', `${nameOf(a.user_id)} ${money(a.amount_cents - paidOf(a.id))}: ${b.note}`, clientIp(req)); notifyStaff('payroll'); res.json({ ok: true });
  });
  staff.delete('/pay-advances/:id', owner, (req, res) => {
    const a = advance(idParam(req));
    if (paidOf(a.id) > 0) throw err('Some of it was paid back. Keep the record.', 409);
    if (a.from_drawer) throw err('It came out of the drawer. Forgive it instead.', 409);
    db.prepare('DELETE FROM pay_advances WHERE id = ?').run(a.id); notifyStaff('payroll'); res.json({ ok: true });
  });
  staff.get('/me/pay-advances', (req, res) => res.json(db.prepare('SELECT * FROM pay_advances WHERE user_id = ? ORDER BY id DESC LIMIT 10').all(req.user.id)
    .map((a) => { const v = advView(a); return { id: v.id, amountCents: v.amountCents, paidCents: v.paidCents, balanceCents: v.balanceCents, installmentCents: v.installmentCents, givenOn: v.givenOn, status: v.status }; })));

  /* ================= staff referral bonuses ================= */
  const bonusView = (r) => {
    const hire = userRow(r.hire_id); const today = localToday();
    const state = r.status !== 'pending' ? r.status : !hire || !hire.active ? 'lost' : r.due_on <= today ? 'due' : 'waiting';
    return { id: r.id, applicantId: r.applicant_id, referrerId: r.referrer_id, referrer: nameOf(r.referrer_id), hireId: r.hire_id, hire: hire?.name || '?', hiredOn: r.hired_on, dueOn: r.due_on,
      daysLeft: state === 'waiting' ? daysBetween(today, r.due_on) : null, cents: r.cents, status: state, note: r.note, periodTo: r.period_to, closedAt: r.closed_at };
  };
  const bonus = (id) => { const r = db.prepare('SELECT * FROM referral_bonuses WHERE id = ?').get(id); if (!r) throw err('Not found', 404); return r; };
  staff.get('/referral-bonuses', mgr, (req, res) => {
    const s = getSettings();
    const list = db.prepare("SELECT * FROM referral_bonuses WHERE status = 'pending' OR closed_at >= ? ORDER BY due_on, id").all(`${addDays(localToday(), -365)} 00:00:00`).map(bonusView);
    res.json({ bonusCents: Number(s.staff_referral_bonus_cents) || 0, afterDays: Number(s.staff_referral_days) || 90, bonuses: list,
      totals: { due: list.filter((b) => b.status === 'due').reduce((a, b) => a + b.cents, 0), waiting: list.filter((b) => b.status === 'waiting').reduce((a, b) => a + b.cents, 0),
        paid: list.filter((b) => b.status === 'paid').reduce((a, b) => a + b.cents, 0) } });
  });
  staff.post('/referral-bonuses/:id/paid', owner, (req, res) => {
    const r = bonus(idParam(req)); const v = bonusView(r);
    if (v.status !== 'due') throw err(v.status === 'waiting' ? `It is due on ${r.due_on}` : 'This bonus is closed', 409);
    const b = parse(z.object({ note: z.string().trim().max(120).default('') }), req.body);
    db.prepare("UPDATE referral_bonuses SET status = 'paid', note = ?, closed_at = ?, closed_by = ? WHERE id = ?").run(b.note, nowSql(), req.user.id, r.id);
    audit(req.user, 'pay.referral_bonus', `${v.referrer} for ${v.hire} ${money(r.cents)}`, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: 'Referral bonus', body: `Your ${money(r.cents)} bonus for referring ${v.hire} is on its way. Thank you!`, tag: 'team', url: '/my-shifts' }, r.referrer_id).catch(() => {});
    notifyStaff('payroll'); res.json({ ok: true });
  });
  staff.post('/referral-bonuses/:id/void', owner, (req, res) => {
    const r = bonus(idParam(req)); if (r.status !== 'pending') throw err('This bonus is closed', 409);
    const b = parse(z.object({ note: z.string({ error: 'Say why' }).trim().min(1, 'Say why').max(120) }), req.body);
    db.prepare("UPDATE referral_bonuses SET status = 'void', note = ?, closed_at = ?, closed_by = ? WHERE id = ?").run(b.note, nowSql(), req.user.id, r.id);
    notifyStaff('payroll'); res.json({ ok: true });
  });
  staff.get('/me/referrals', (req, res) => res.json(db.prepare('SELECT * FROM referral_bonuses WHERE referrer_id = ? ORDER BY id DESC LIMIT 20').all(req.user.id)
    .map((r) => { const v = bonusView(r); return { id: v.id, hire: v.hire, hiredOn: v.hiredOn, dueOn: v.dueOn, daysLeft: v.daysLeft, cents: v.cents, status: v.status }; })));

  /* ================= pay adjustments for a payroll run ================= */
  const adjustments = (to) => {
    const people = new Map();
    const get = (uid) => people.get(uid) || { userId: uid, name: nameOf(uid), deductCents: 0, bonusCents: 0, advances: [], bonuses: [] };
    for (const a of db.prepare("SELECT * FROM pay_advances WHERE status = 'open' ORDER BY id").all()) {
      const bal = a.amount_cents - paidOf(a.id); const take = Math.min(bal, Math.ceil(a.amount_cents / a.periods));
      if (db.prepare('SELECT 1 FROM advance_repayments WHERE advance_id = ? AND period_to = ?').get(a.id, to)) continue;
      const p = get(a.user_id); p.deductCents += take; p.advances.push({ id: a.id, cents: take, balanceCents: bal }); people.set(a.user_id, p);
    }
    for (const r of db.prepare("SELECT * FROM referral_bonuses WHERE status = 'pending' AND due_on <= ? ORDER BY id").all(to)) {
      const v = bonusView(r); if (v.status !== 'due') continue;
      const p = get(r.referrer_id); p.bonusCents += r.cents; p.bonuses.push({ id: r.id, cents: r.cents, hire: v.hire }); people.set(r.referrer_id, p);
    }
    return [...people.values()].sort((a, b) => cmp(a.name || '', b.name || ''));
  };
  const periodQ = (q) => {
    const to = validDay(q.to) ? q.to : localToday(); const from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -13);
    return { from, to };
  };
  staff.get('/pay-adjustments', owner, (req, res) => {
    const p = periodQ(req.query); const people = adjustments(p.to);
    res.json({ ...p, people, totals: { deductCents: people.reduce((a, x) => a + x.deductCents, 0), bonusCents: people.reduce((a, x) => a + x.bonusCents, 0) } });
  });
  staff.post('/pay-adjustments/record', owner, (req, res) => {
    const b = parse(z.object({ from: dayField('Pick the pay period'), to: dayField('Pick the pay period') }), req.body);
    if (b.to < b.from) throw err('The end date is before the start date');
    assertOpenRange(b.from, b.to); // round 62
    const people = adjustments(b.to); let advances = 0; let bonuses = 0;
    db.transaction(() => {
      for (const p of people) {
        for (const a of p.advances) { repay(advance(a.id), a.cents, b.from, b.to, 'Payroll', req.user.id); advances += 1; }
        for (const x of p.bonuses) { db.prepare("UPDATE referral_bonuses SET status = 'paid', period_to = ?, note = 'Payroll', closed_at = ?, closed_by = ? WHERE id = ?").run(b.to, nowSql(), req.user.id, x.id); bonuses += 1; }
      }
    })();
    if (!advances && !bonuses) throw err('Nothing to record for this pay period', 409);
    audit(req.user, 'pay.adjustments', `${b.from}..${b.to}: ${advances} repayments, ${bonuses} bonuses`, clientIp(req)); notifyStaff('payroll');
    res.json({ advances, bonuses });
  });

  /* ================= trainee shadow shifts ================= */
  const requiredFor = (role) => db.prepare('SELECT id, title, roles FROM training_modules WHERE active = 1 AND required = 1 ORDER BY sort, id').all()
    .filter((m) => role === 'owner' || JSON.parse(m.roles || '[]').includes(role));
  const planView = (p) => {
    const t = userRow(p.trainee_id) || { name: '?', role: 'staff' };
    const shifts = db.prepare('SELECT * FROM shadow_shifts WHERE plan_id = ? ORDER BY day, start_local, id').all(p.id).map((s) => ({ id: s.id, day: s.day, start: s.start_local, end: s.end_local,
      trainerId: s.trainer_id, trainer: nameOf(s.trainer_id), rating: s.rating, notes: s.notes, skills: JSON.parse(s.skills), done: Boolean(s.done_at), doneAt: s.done_at, doneBy: nameOf(s.done_by) }));
    const req = requiredFor(t.role);
    const signed = new Set(db.prepare('SELECT module_id FROM training_progress WHERE user_id = ? AND signed_at IS NOT NULL').all(p.trainee_id).map((r) => r.module_id));
    const done = shifts.filter((s) => s.done).length;
    const missing = req.filter((m) => !signed.has(m.id)).map((m) => ({ id: m.id, title: m.title }));
    return { id: p.id, traineeId: p.trainee_id, trainee: t.name, role: t.role, trainerId: p.trainer_id, trainer: nameOf(p.trainer_id), shiftsNeeded: p.shifts_needed, shiftsDone: done, note: p.note,
      clearedAt: p.cleared_at, clearedBy: nameOf(p.cleared_by), at: p.at, shifts, training: { required: req.length, signed: req.length - missing.length, missing },
      avgRating: shifts.filter((s) => s.rating).length ? r1(shifts.filter((s) => s.rating).reduce((a, s) => a + s.rating, 0) / shifts.filter((s) => s.rating).length) : null,
      ready: !p.cleared_at && done >= p.shifts_needed && missing.length === 0 };
  };
  const plan = (id) => { const p = db.prepare('SELECT * FROM shadow_plans WHERE id = ?').get(id); if (!p) throw err('Not found', 404); return p; };
  const sShift = (id) => { const s = db.prepare('SELECT * FROM shadow_shifts WHERE id = ?').get(id); if (!s) throw err('Not found', 404); return s; };
  const activeUser = (id, msg) => { const u = userRow(id); if (!u || !u.active) throw err(msg); return u; };
  staff.get('/shadow-plans', mgr, (req, res) => {
    const since = `${addDays(localToday(), -90)} 00:00:00`;
    res.json({ open: db.prepare('SELECT * FROM shadow_plans WHERE cleared_at IS NULL ORDER BY at, id').all().map(planView),
      cleared: db.prepare('SELECT * FROM shadow_plans WHERE cleared_at >= ? ORDER BY cleared_at DESC, id DESC').all(since).map(planView),
      modules: db.prepare('SELECT id, title, required FROM training_modules WHERE active = 1 ORDER BY sort, id').all().map((m) => ({ id: m.id, title: m.title, required: Boolean(m.required) })) });
  });
  staff.post('/shadow-plans', mgr, (req, res) => {
    const b = parse(z.object({ traineeId: z.number().int(), trainerId: z.number().int(), shiftsNeeded: z.number().int().min(1).max(10).default(3), note: z.string().trim().max(300).default('') }), req.body);
    const t = activeUser(b.traineeId, 'Pick the new person'); activeUser(b.trainerId, 'Pick a trainer');
    if (b.traineeId === b.trainerId) throw err('Pick someone else to train them');
    if (t.role === 'owner') throw err('Owners do not need shadow shifts');
    if (db.prepare('SELECT 1 FROM shadow_plans WHERE trainee_id = ? AND cleared_at IS NULL').get(t.id)) throw err('They already have shadow shifts going', 409);
    const id = Number(db.prepare('INSERT INTO shadow_plans (trainee_id, trainer_id, shifts_needed, note, created_by, at) VALUES (?,?,?,?,?,?)').run(t.id, b.trainerId, b.shiftsNeeded, b.note, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'training.shadow_plan', `${t.name} with ${nameOf(b.trainerId)} (${b.shiftsNeeded})`, clientIp(req)); notifyStaff('training'); res.json({ id });
  });
  staff.post('/shadow-plans/:id/shifts', mgr, (req, res) => {
    const p = plan(idParam(req)); if (p.cleared_at) throw err('They are already cleared', 409);
    const b = parse(z.object({ day: dayField('Pick the day'), start: z.string().regex(HM, 'Pick the start time'), end: z.string().regex(HM, 'Pick the end time'), trainerId: z.number().int().nullable().default(null) }), req.body);
    if (b.day < localToday()) throw err('That day is in the past');
    if (b.end <= b.start) throw err('The shift ends before it starts');
    const trainerId = b.trainerId || p.trainer_id; const tr = activeUser(trainerId, 'Pick a trainer');
    if (trainerId === p.trainee_id) throw err('Pick someone else to train them');
    if (db.prepare('SELECT 1 FROM shadow_shifts WHERE plan_id = ? AND day = ?').get(p.id, b.day)) throw err('There is already a shadow shift that day', 409);
    const id = db.transaction(() => {
      const sid = Number(db.prepare('INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?,?,?,?)').run(p.trainee_id, `${b.day} ${b.start}`, `${b.day} ${b.end}`, `Shadow: ${tr.name}`).lastInsertRowid);
      return Number(db.prepare('INSERT INTO shadow_shifts (plan_id, day, start_local, end_local, trainer_id, schedule_id) VALUES (?,?,?,?,?,?)').run(p.id, b.day, b.start, b.end, trainerId, sid).lastInsertRowid);
    })();
    pushToUsers(['staff', 'manager', 'owner'], { title: 'You are training someone', body: `${nameOf(p.trainee_id)} shadows you on ${b.day} from ${b.start}.`, tag: 'training', url: '/shadow-shifts' }, trainerId).catch(() => {});
    notifyStaff('shifts'); notifyStaff('training'); res.json({ id });
  });
  staff.post('/shadow-shifts/:id/review', (req, res) => {
    const s = sShift(idParam(req)); const p = plan(s.plan_id);
    if (!isMgr(req.user) && req.user.id !== s.trainer_id) throw err('Only their trainer or a manager can sign this', 403);
    if (req.user.id === p.trainee_id) throw err('Someone else has to sign your shadow shift', 403);
    if (p.cleared_at) throw err('They are already cleared', 409);
    if (s.day > localToday()) throw err('Sign it after the shift', 409);
    const b = parse(z.object({ rating: z.number().int().min(1).max(5), notes: z.string().trim().max(500).default(''), skills: z.array(z.number().int()).max(50).default([]) }), req.body);
    const skills = [...new Set(b.skills)];
    for (const m of skills) if (!db.prepare('SELECT 1 FROM training_modules WHERE id = ? AND active = 1').get(m)) throw err('Pick skills from the training list');
    db.transaction(() => {
      db.prepare('UPDATE shadow_shifts SET rating = ?, notes = ?, skills = ?, done_at = ?, done_by = ? WHERE id = ?').run(b.rating, b.notes, JSON.stringify(skills), nowSql(), req.user.id, s.id);
      for (const m of skills) db.prepare("INSERT INTO training_progress (user_id, module_id, read_at, signed_by, signed_at) VALUES (?, ?, datetime('now'), ?, datetime('now')) ON CONFLICT(user_id, module_id) DO UPDATE SET signed_by = excluded.signed_by, signed_at = excluded.signed_at").run(p.trainee_id, m, req.user.id);
    })();
    audit(req.user, 'training.shadow_review', `${nameOf(p.trainee_id)} ${s.day}: ${b.rating}/5, ${skills.length} skills`, clientIp(req)); notifyStaff('training');
    res.json(planView(plan(p.id)));
  });
  staff.delete('/shadow-shifts/:id', mgr, (req, res) => {
    const s = sShift(idParam(req)); if (s.done_at) throw err('It was signed. Keep the record.', 409);
    db.transaction(() => { if (s.schedule_id) db.prepare('DELETE FROM schedule WHERE id = ?').run(s.schedule_id); db.prepare('DELETE FROM shadow_shifts WHERE id = ?').run(s.id); })();
    notifyStaff('shifts'); notifyStaff('training'); res.json({ ok: true });
  });
  staff.post('/shadow-plans/:id/clear', mgr, (req, res) => {
    const p = plan(idParam(req)); if (p.cleared_at) throw err('They are already cleared', 409);
    if (req.user.id === p.trainee_id) throw err('Someone else has to clear you', 403);
    const v = planView(p);
    if (v.shiftsDone < v.shiftsNeeded) throw err(`${v.shiftsNeeded - v.shiftsDone} more signed shadow shift${v.shiftsNeeded - v.shiftsDone === 1 ? '' : 's'} first`, 409);
    if (v.training.missing.length) throw err(`Still to sign: ${v.training.missing.map((m) => m.title).join(', ')}`, 409);
    db.prepare('UPDATE shadow_plans SET cleared_at = ?, cleared_by = ? WHERE id = ?').run(nowSql(), req.user.id, p.id);
    audit(req.user, 'training.cleared', v.trainee, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: 'You are cleared to work on your own', body: 'Nice work on your training shifts. Welcome to the team!', tag: 'training', url: '/shadow-shifts' }, p.trainee_id).catch(() => {});
    notifyStaff('training'); res.json({ ok: true });
  });
  staff.delete('/shadow-plans/:id', mgr, (req, res) => {
    const p = plan(idParam(req)); if (p.cleared_at) throw err('They were cleared. Keep the record.', 409);
    db.transaction(() => {
      for (const s of db.prepare('SELECT * FROM shadow_shifts WHERE plan_id = ? AND done_at IS NULL').all(p.id)) if (s.schedule_id) db.prepare('DELETE FROM schedule WHERE id = ?').run(s.schedule_id);
      db.prepare('DELETE FROM shadow_shifts WHERE plan_id = ?').run(p.id); db.prepare('DELETE FROM shadow_plans WHERE id = ?').run(p.id);
    })();
    notifyStaff('shifts'); notifyStaff('training'); res.json({ ok: true });
  });
  staff.get('/me/shadow', (req, res) => {
    const mine = db.prepare('SELECT * FROM shadow_plans WHERE trainee_id = ? ORDER BY id DESC LIMIT 1').get(req.user.id);
    const training = db.prepare(`SELECT s.id, s.day, s.start_local, s.end_local, s.done_at, p.trainee_id FROM shadow_shifts s JOIN shadow_plans p ON p.id = s.plan_id
      WHERE s.trainer_id = ? AND p.cleared_at IS NULL ORDER BY s.day, s.start_local, s.id`).all(req.user.id)
      .map((s) => ({ id: s.id, day: s.day, start: s.start_local, end: s.end_local, trainee: nameOf(s.trainee_id), done: Boolean(s.done_at), canSign: !s.done_at && s.day <= localToday() }));
    res.json({ plan: mine ? planView(mine) : null, training, modules: db.prepare('SELECT id, title, required FROM training_modules WHERE active = 1 ORDER BY sort, id').all().map((m) => ({ id: m.id, title: m.title, required: Boolean(m.required) })) });
  });

  /* ================= interview scorecards ================= */
  const kitView = (k) => ({ id: k.id, position: k.position, questions: JSON.parse(k.questions), active: Boolean(k.active), uses: db.prepare('SELECT COUNT(*) c FROM interview_scores WHERE kit_id = ?').get(k.id).c });
  const kit = (id) => { const k = db.prepare('SELECT * FROM interview_kits WHERE id = ?').get(id); if (!k) throw err('Not found', 404); return k; };
  const kitSchema = z.object({ position: z.string().trim().min(1, 'Name the job').max(40), questions: z.array(z.string().trim().min(1, 'Write the question').max(200)).min(1, 'Add a question').max(12, 'At most 12 questions') });
  staff.get('/interview-kits', mgr, (req, res) => res.json(db.prepare('SELECT * FROM interview_kits ORDER BY active DESC, position, id').all().map(kitView)));
  staff.post('/interview-kits', mgr, (req, res) => {
    const b = parse(kitSchema, req.body);
    if (db.prepare('SELECT 1 FROM interview_kits WHERE active = 1 AND LOWER(position) = LOWER(?)').get(b.position)) throw err(`There is already a scorecard for ${b.position}`, 409);
    const id = Number(db.prepare('INSERT INTO interview_kits (position, questions, at) VALUES (?,?,?)').run(b.position, JSON.stringify(b.questions), nowSql()).lastInsertRowid);
    notifyStaff('hiring'); res.json({ id });
  });
  staff.put('/interview-kits/:id', mgr, (req, res) => {
    const k = kit(idParam(req)); const b = parse(kitSchema.extend({ active: z.boolean().default(true) }), req.body);
    if (db.prepare('SELECT 1 FROM interview_scores WHERE kit_id = ?').get(k.id) && JSON.parse(k.questions).length !== b.questions.length) throw err('It has scores. Keep the same number of questions, or make a new scorecard.', 409);
    if (b.active && db.prepare('SELECT 1 FROM interview_kits WHERE active = 1 AND id <> ? AND LOWER(position) = LOWER(?)').get(k.id, b.position)) throw err(`There is already a scorecard for ${b.position}`, 409);
    db.prepare('UPDATE interview_kits SET position = ?, questions = ?, active = ? WHERE id = ?').run(b.position, JSON.stringify(b.questions), b.active ? 1 : 0, k.id);
    notifyStaff('hiring'); res.json({ ok: true });
  });
  staff.delete('/interview-kits/:id', mgr, (req, res) => {
    const k = kit(idParam(req)); if (db.prepare('SELECT 1 FROM interview_scores WHERE kit_id = ?').get(k.id)) throw err('It has scores. Turn it off instead.', 409);
    db.prepare('DELETE FROM interview_kits WHERE id = ?').run(k.id); notifyStaff('hiring'); res.json({ ok: true });
  });
  const cardsOf = (aid) => db.prepare('SELECT s.*, u.name, k.position, k.questions FROM interview_scores s JOIN interview_kits k ON k.id = s.kit_id LEFT JOIN users u ON u.id = s.user_id WHERE s.applicant_id = ? ORDER BY s.at, s.id').all(aid)
    .map((s) => { const qs = JSON.parse(s.questions); const ans = JSON.parse(s.answers); return { id: s.id, kitId: s.kit_id, position: s.position, userId: s.user_id, by: s.name, pct: s.pct, at: s.at,
      answers: qs.map((q, i) => ({ question: q, score: ans[i]?.score ?? null, note: ans[i]?.note || '' })) }; });
  const applicant = (id) => { const a = db.prepare('SELECT * FROM applicants WHERE id = ?').get(id); if (!a) throw err('Not found', 404); return a; };
  staff.get('/applicants/:id/scorecards', mgr, (req, res) => {
    const a = applicant(idParam(req)); const cards = cardsOf(a.id);
    const kits = db.prepare('SELECT * FROM interview_kits WHERE active = 1 ORDER BY position, id').all().map(kitView);
    res.json({ kits, suggestedKitId: kits.find((k) => k.position.toLowerCase() === (a.position || '').toLowerCase())?.id || null, cards,
      avgPct: cards.length ? r1(cards.reduce((x, c) => x + c.pct, 0) / cards.length) : null });
  });
  staff.post('/applicants/:id/scorecards', mgr, (req, res) => {
    const a = applicant(idParam(req));
    const b = parse(z.object({ kitId: z.number().int(), answers: z.array(z.object({ score: z.number().int().min(1).max(5), note: z.string().trim().max(200).default('') })).max(12) }), req.body);
    const k = kit(b.kitId); if (!k.active) throw err('That scorecard is off', 409);
    const qs = JSON.parse(k.questions); if (b.answers.length !== qs.length) throw err('Score every question');
    const pct = r1((b.answers.reduce((x, y) => x + y.score, 0) * 100) / (qs.length * 5));
    db.prepare(`INSERT INTO interview_scores (applicant_id, kit_id, user_id, answers, pct, at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(applicant_id, kit_id, user_id) DO UPDATE SET answers = excluded.answers, pct = excluded.pct, at = excluded.at`).run(a.id, k.id, req.user.id, JSON.stringify(b.answers), pct, nowSql());
    db.prepare('UPDATE applicants SET updated_at = ? WHERE id = ?').run(nowSql(), a.id);
    notifyStaff('hiring'); res.json({ pct });
  });
  staff.get('/interview-compare', mgr, (req, res) => {
    const pos = String(req.query.position || '').trim().slice(0, 40);
    const rows = db.prepare(`SELECT a.id, a.name, a.position, a.stage, a.rating, AVG(s.pct) avg, COUNT(s.id) n FROM applicants a JOIN interview_scores s ON s.applicant_id = a.id
      WHERE (? = '' OR LOWER(a.position) = LOWER(?)) GROUP BY a.id, a.name, a.position, a.stage, a.rating`).all(pos, pos);
    res.json({ position: pos, applicants: rows.map((r) => ({ id: r.id, name: r.name, position: r.position, stage: r.stage, rating: r.rating, avgPct: r1(r.avg), cards: r.n }))
      .sort((a, b) => b.avgPct - a.avgPct || cmp(a.name, b.name)) });
  });
}
