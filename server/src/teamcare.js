// Round 32 (team care): a monthly anonymous staff survey on the clock-in screen, restroom rounds (scan the QR on the
// door, see the gaps), a warning when a close is followed by an open without enough rest, and a tip credit check.
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { z } from 'zod';
import { db, getSettings, payWeekStartDow, audit, registerSchema, localToday, localDateOf, currentTz, currentSlug, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { payroll } from './back.js';
import { every } from './autopilot.js';

const DEFAULT_QUESTIONS = ['How was work for you this month?', 'Do you have what you need to do your job well?', 'Would you tell a friend to work here?'];

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS survey_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS survey_done (month TEXT NOT NULL, user_id INTEGER NOT NULL, skipped INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (month, user_id));
  CREATE TABLE IF NOT EXISTS survey_answers (id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, question_id INTEGER NOT NULL, score INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS survey_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, text TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS round_spots (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, every_min INTEGER NOT NULL DEFAULT 60,
    open_from TEXT NOT NULL DEFAULT '11:00', open_to TEXT NOT NULL DEFAULT '22:00', active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS round_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, spot_id INTEGER NOT NULL, user_id INTEGER, problem INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS round_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_round_checks ON round_checks(spot_id, at);
  CREATE INDEX IF NOT EXISTS idx_survey_answers ON survey_answers(month);`);
  if (!db.prepare('SELECT 1 FROM survey_questions LIMIT 1').get()) for (const q of DEFAULT_QUESTIONS) db.prepare('INSERT INTO survey_questions (text) VALUES (?)').run(q);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r1 = (x) => Math.round(x * 10) / 10;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const mins = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const hmOf = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const localHMOf = (ts) => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(`${ts.replace(' ', 'T')}Z`));
const localHM = () => localHMOf(nowSql());
const monthBack = (m, n) => { const [y, mo] = m.split('-').map(Number); const t = y * 12 + (mo - 1) - n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
// minutes between two local 'YYYY-MM-DD HH:MM' strings
const localMinutes = (a, b) => Math.round((Date.parse(`${b.replace(' ', 'T')}:00Z`) - Date.parse(`${a.replace(' ', 'T')}:00Z`)) / 60000);
const weekStartOf = (date, startDow) => { const dow = new Date(`${date}T12:00:00Z`).getUTCDay(); return addDays(date, -((dow - startDow + 7) % 7)); };
const MIN_SURVEY = 3;

export function registerTeamCare({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff, publicBase, publicLimiter, wrap, findUserByPin, loginBlocked, recordLoginFail, clearLoginFails } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;
  const slugQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);

  /* ================= staff survey ================= */
  const activeQuestions = () => db.prepare('SELECT id, text FROM survey_questions WHERE active = 1 ORDER BY id').all();
  // What the lock screen shows: this month's questions, until the person answers or skips.
  h.surveyFor = (userId) => {
    if (getSettings().survey_enabled !== '1') return null;
    const month = localToday().slice(0, 7);
    const qs = activeQuestions();
    if (!qs.length || db.prepare('SELECT 1 FROM survey_done WHERE month = ? AND user_id = ?').get(month, userId)) return null;
    return { month, questions: qs };
  };
  const surveyAnswerSchema = z.object({ skip: z.boolean().default(false), answers: z.array(z.object({ questionId: z.number().int().positive(), score: z.number().int().min(1).max(5) })).max(10).default([]),
    comment: z.string().trim().max(300).default('') });
  h.surveyAnswer = (user, body) => {
    const b = parse(surveyAnswerSchema, body);
    if (getSettings().survey_enabled !== '1') throw err('The survey is turned off', 409);
    const month = localToday().slice(0, 7);
    if (db.prepare('SELECT 1 FROM survey_done WHERE month = ? AND user_id = ?').get(month, user.id)) throw err('You already answered this month', 409);
    const qs = activeQuestions();
    if (!b.skip) {
      const ids = new Set(qs.map((q) => q.id)); const seen = new Set();
      for (const a of b.answers) { if (!ids.has(a.questionId) || seen.has(a.questionId)) throw err('Answer each question once'); seen.add(a.questionId); }
      if (seen.size !== ids.size) throw err('Answer every question');
    }
    db.transaction(() => {
      db.prepare('INSERT INTO survey_done (month, user_id, skipped) VALUES (?,?,?)').run(month, user.id, b.skip ? 1 : 0);
      if (b.skip) return;
      for (const a of b.answers) db.prepare('INSERT INTO survey_answers (month, question_id, score) VALUES (?,?,?)').run(month, a.questionId, a.score);
      if (b.comment) db.prepare('INSERT INTO survey_comments (month, text) VALUES (?,?)').run(month, b.comment);
    })();
  };
  staff.get('/staff-survey', mgr, (req, res) => {
    const n = Math.min(24, Math.max(1, Number(req.query.months) || 6));
    const cur = localToday().slice(0, 7);
    const questions = db.prepare('SELECT id, text, active FROM survey_questions ORDER BY id').all().map((q) => ({ id: q.id, text: q.text, active: !!q.active }));
    const team = db.prepare('SELECT COUNT(*) c FROM users WHERE active = 1').get().c;
    const months = [];
    for (let i = 0; i < n; i++) {
      const m = monthBack(cur, i);
      const responses = db.prepare('SELECT COUNT(*) c FROM survey_done WHERE month = ? AND skipped = 0').get(m).c;
      const skipped = db.prepare('SELECT COUNT(*) c FROM survey_done WHERE month = ? AND skipped = 1').get(m).c;
      const hidden = responses < MIN_SURVEY;
      const scores = hidden ? [] : db.prepare('SELECT question_id, AVG(score) a, COUNT(*) c FROM survey_answers WHERE month = ? GROUP BY question_id ORDER BY question_id').all(m)
        .map((r) => ({ questionId: r.question_id, avg: r1(r.a), count: r.c }));
      const comments = hidden ? [] : db.prepare('SELECT text FROM survey_comments WHERE month = ?').all(m).map((r) => r.text).sort(cmp);
      months.push({ month: m, responses, skipped, hidden, scores, comments });
    }
    res.json({ enabled: getSettings().survey_enabled === '1', minResponses: MIN_SURVEY, team, questions, months });
  });
  const qText = z.string().trim().min(3, 'Write the question').max(120);
  staff.post('/staff-survey/questions', mgr, (req, res) => {
    const b = parse(z.object({ text: qText }), req.body);
    if (activeQuestions().length >= 5) throw err('Keep it to five questions');
    const id = Number(db.prepare('INSERT INTO survey_questions (text) VALUES (?)').run(b.text).lastInsertRowid);
    audit(req.user, 'survey.question', b.text, clientIp(req)); res.json({ id });
  });
  staff.put('/staff-survey/questions/:id', mgr, (req, res) => {
    const id = idParam(req); const q = db.prepare('SELECT * FROM survey_questions WHERE id = ?').get(id); if (!q) throw err('Not found', 404);
    const b = parse(z.object({ text: qText.optional(), active: z.boolean().optional() }), req.body);
    if (b.active === true && !q.active && activeQuestions().length >= 5) throw err('Keep it to five questions');
    db.prepare('UPDATE survey_questions SET text = ?, active = ? WHERE id = ?').run(b.text ?? q.text, b.active === undefined ? q.active : b.active ? 1 : 0, id);
    res.json({ ok: true });
  });

  /* ================= restroom rounds ================= */
  const spotSchema = z.object({ name: z.string().trim().min(1, 'Name it').max(60), everyMin: z.number().int().min(10).max(240).default(60),
    from: z.string().regex(HM, 'Pick a time').default('11:00'), to: z.string().regex(HM, 'Pick a time').default('22:00') }).refine((b) => b.to > b.from, { message: 'Close time must be after open time' });
  const spot = (id) => { const s = db.prepare('SELECT * FROM round_spots WHERE id = ? AND active = 1').get(id); if (!s) throw err('Not found', 404); return s; };
  const spotLink = (req, s) => `${publicBase(req)}/spot/${s.token}${slugQ()}`;
  const checksOn = (sid, date) => { const b = dayBounds(date); return db.prepare('SELECT c.*, u.name by_name FROM round_checks c LEFT JOIN users u ON u.id = c.user_id WHERE c.spot_id = ? AND c.at >= ? AND c.at < ? ORDER BY c.at, c.id').all(sid, b.start, b.end); };
  const spotDay = (s, date, today, nowM) => {
    const from = mins(s.open_from); const to = mins(s.open_to);
    const checks = checksOn(s.id, date).map((c) => ({ id: c.id, at: c.at, time: localHMOf(c.at), by: c.by_name || null, problem: !!c.problem, note: c.note }));
    const inWin = checks.map((c) => mins(c.time)).filter((m) => m >= from && m <= to);
    const gaps = [];
    if (date <= today) {
      const pts = [from, ...inWin];
      if (date < today || nowM >= to) pts.push(to);
      for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > s.every_min) gaps.push({ from: hmOf(pts[i - 1]), to: hmOf(pts[i]), minutes: pts[i] - pts[i - 1] });
    }
    let status = 'closed'; let minutesSince = null;
    if (date === today && nowM >= from && nowM < to) {
      const last = inWin.filter((m) => m <= nowM); minutesSince = nowM - (last.length ? last[last.length - 1] : from);
      status = minutesSince > s.every_min ? 'late' : 'ok';
    }
    return { checks, gaps, longestGap: gaps.reduce((a, g) => Math.max(a, g.minutes), 0), problems: checks.filter((c) => c.problem).length, status, minutesSince };
  };
  const spotView = (req, s, date) => {
    const today = localToday();
    return { id: s.id, name: s.name, everyMin: s.every_min, from: s.open_from, to: s.open_to, link: spotLink(req, s), ...spotDay(s, date, today, mins(localHM())) };
  };
  const allSpots = () => db.prepare('SELECT * FROM round_spots WHERE active = 1').all().sort((a, b) => cmp(a.name, b.name) || a.id - b.id);
  staff.get('/rounds', (req, res) => {
    const date = validDay(req.query.date) ? req.query.date : localToday();
    res.json({ date, today: localToday(), spots: allSpots().map((s) => spotView(req, s, date)) });
  });
  staff.post('/rounds', mgr, (req, res) => {
    const b = parse(spotSchema, req.body);
    const id = Number(db.prepare('INSERT INTO round_spots (name, token, every_min, open_from, open_to) VALUES (?,?,?,?,?)').run(b.name, crypto.randomBytes(12).toString('hex'), b.everyMin, b.from, b.to).lastInsertRowid);
    audit(req.user, 'rounds.add', b.name, clientIp(req)); notifyStaff('rounds'); res.json({ id });
  });
  staff.put('/rounds/:id', mgr, (req, res) => {
    const s = spot(idParam(req)); const b = parse(spotSchema, req.body);
    db.prepare('UPDATE round_spots SET name = ?, every_min = ?, open_from = ?, open_to = ? WHERE id = ?').run(b.name, b.everyMin, b.from, b.to, s.id);
    notifyStaff('rounds'); res.json({ ok: true });
  });
  staff.delete('/rounds/:id', mgr, (req, res) => {
    const s = spot(idParam(req)); db.prepare('UPDATE round_spots SET active = 0 WHERE id = ?').run(s.id);
    audit(req.user, 'rounds.remove', s.name, clientIp(req)); notifyStaff('rounds'); res.json({ ok: true });
  });
  staff.get('/rounds/:id/qr', mgr, wrap(async (req, res) => {
    const s = spot(idParam(req)); const link = spotLink(req, s);
    res.json({ link, svg: await QRCode.toString(link, { type: 'svg', margin: 1, color: { dark: '#0b0b12', light: '#ffffff' } }) });
  }));
  const checkSchema = z.object({ problem: z.boolean().default(false), note: z.string().trim().max(200).default('') }).refine((b) => !b.problem || b.note, { message: "Say what's wrong", path: ['note'] });
  const recordCheck = (s, userId, b) => {
    const at = nowSql();
    const id = Number(db.prepare('INSERT INTO round_checks (spot_id, user_id, problem, note, at) VALUES (?,?,?,?,?)').run(s.id, userId, b.problem ? 1 : 0, b.note, at).lastInsertRowid);
    if (b.problem) pushToUsers(['manager', 'owner'], { title: `${biz()}: ${s.name} needs attention`, body: b.note, tag: `round-problem-${id}`, url: '/rounds' }).catch(() => {});
    notifyStaff('rounds');
    return { id, at, time: localHMOf(at) };
  };
  staff.post('/rounds/:id/check', (req, res) => { const s = spot(idParam(req)); res.json({ ok: true, ...recordCheck(s, req.user.id, parse(checkSchema, req.body)) }); });
  // The QR on the door: anyone can see the spot's name; checking it off takes a staff PIN.
  const byToken = (token) => { const s = typeof token === 'string' && /^[a-f0-9]{24}$/.test(token) ? db.prepare('SELECT * FROM round_spots WHERE token = ? AND active = 1').get(token) : null; if (!s) throw err('Not found', 404); return s; };
  app.get('/api/spot/:token', publicLimiter, (req, res) => {
    const s = byToken(req.params.token); const c = checksOn(s.id, localToday());
    res.json({ business: biz(), name: s.name, everyMin: s.every_min, lastTime: c.length ? localHMOf(c[c.length - 1].at) : null });
  });
  app.post('/api/spot/:token', publicLimiter, wrap(async (req, res) => {
    const s = byToken(req.params.token);
    const ip = clientIp(req); const wait = loginBlocked(ip);
    if (wait) return res.status(429).json({ error: `Too many wrong PINs. Try again in ${wait}s.` });
    const b = parse(z.object({ pin: z.string().regex(/^\d{4,8}$/, 'Enter your PIN') }).passthrough(), req.body);
    const user = await findUserByPin(b.pin);
    if (!user) { const r = recordLoginFail(ip); audit(null, 'auth.fail', 'bad PIN at restroom round', ip); return res.status(401).json({ error: r.lockedFor ? `Too many wrong PINs. Locked for ${r.lockedFor}s.` : 'Wrong PIN' }); }
    clearLoginFails(ip);
    const c = recordCheck(s, user.id, parse(checkSchema, req.body));
    res.json({ ok: true, firstName: user.name.split(' ')[0], time: c.time });
  }));
  // Every five minutes: tell managers once when a spot has gone a full extra interval without a check.
  h.roundsSweep = async () => {
    const today = localToday(); const nowM = mins(localHM());
    for (const s of allSpots()) {
      const d = spotDay(s, today, today, nowM);
      if (d.status !== 'late' || d.minutesSince < s.every_min * 2) continue;
      const last = d.checks.filter((c) => mins(c.time) <= nowM).pop();
      const key = `round:${s.id}:${last ? last.id : today}`;
      if (!db.prepare('INSERT OR IGNORE INTO round_alerts (key, at) VALUES (?,?)').run(key, nowSql()).changes) continue;
      await pushToUsers(['manager', 'owner'], { title: `${biz()}: ${s.name} not checked`, body: `No check for ${d.minutesSince} minutes (every ${s.every_min} wanted).`, tag: key, url: '/rounds' }).catch(() => {});
    }
  };
  every('restroom rounds', 5 * 60_000, () => forEachLocation(() => h.roundsSweep()).catch(() => {}));

  /* ================= rest between shifts ================= */
  const restMin = () => Number(getSettings().rest_min_hours) || 0;
  const niceDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const restIssues = (uid, date, start, end) => {
    const min = restMin(); if (!min) return [];
    // A shift whose end is not after its start ends the next morning (a 6 pm to 2 am close).
    const me = { s: `${date} ${start}`, e: `${end <= start ? addDays(date, 1) : date} ${end}` };
    const rows = db.prepare('SELECT start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ? ORDER BY start_local').all(uid, addDays(date, -1), addDays(date, 1));
    let skippedSelf = false; const out = [];
    for (const r of rows) {
      if (!skippedSelf && r.start_local === me.s && r.end_local === me.e) { skippedSelf = true; continue; } // the schedule row is saved before this runs
      if (r.start_local.slice(0, 10) === date) continue; // a split shift on the same day is not a close-then-open
      if (r.end_local <= me.s) { const g = localMinutes(r.end_local, me.s) / 60; if (g < min) out.push(`only ${r1(g)} hours of rest after ${niceDay(r.start_local.slice(0, 10))}'s shift ending ${r.end_local.slice(11)} (${min} wanted)`); }
      else if (r.start_local >= me.e) { const g = localMinutes(me.e, r.start_local) / 60; if (g < min) out.push(`only ${r1(g)} hours of rest before ${niceDay(r.start_local.slice(0, 10))}'s shift at ${r.start_local.slice(11)} (${min} wanted)`); }
    }
    return out;
  };
  const baseConflicts = h.shiftConflicts;
  h.shiftConflicts = (uid, date, start, end) => [...(baseConflicts ? baseConflicts(uid, date, start, end) : []), ...restIssues(uid, date, start, end)];
  staff.get('/rest-gaps', mgr, (req, res) => {
    const today = localToday();
    const from = validDay(req.query.from) ? req.query.from : today;
    const to = validDay(req.query.to) ? req.query.to : addDays(from, 13);
    if (to < from || to > addDays(from, 62)) throw err('Pick up to two months');
    const min = restMin();
    const rows = min ? db.prepare('SELECT s.id, s.user_id, s.start_local, s.end_local, u.name FROM schedule s JOIN users u ON u.id = s.user_id WHERE substr(s.start_local,1,10) >= ? AND substr(s.start_local,1,10) <= ? ORDER BY s.user_id, s.start_local, s.id')
      .all(addDays(from, -1), to) : [];
    const list = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1]; const b = rows[i];
      if (a.user_id !== b.user_id || b.start_local.slice(0, 10) < from || b.start_local < a.end_local || a.start_local.slice(0, 10) === b.start_local.slice(0, 10)) continue;
      const g = localMinutes(a.end_local, b.start_local) / 60;
      if (g >= min) continue;
      list.push({ userId: a.user_id, name: a.name, hours: r1(g), before: { id: a.id, day: a.start_local.slice(0, 10), start: a.start_local.slice(11), end: a.end_local.slice(11) },
        after: { id: b.id, day: b.start_local.slice(0, 10), start: b.start_local.slice(11), end: b.end_local.slice(11) } });
    }
    list.sort((x, y) => cmp(x.after.day, y.after.day) || cmp(x.after.start, y.after.start) || cmp(x.name, y.name) || x.after.id - y.after.id);
    res.json({ from, to, minHours: min, list });
  });

  /* ================= tip credit check ================= */
  staff.get('/tip-credit', requireAuth('owner'), (req, res) => {
    const s = getSettings(); const minWage = Number(s.min_wage_cents) || 0;
    const startDow = payWeekStartDow(s);
    const from = weekStartOf(validDay(req.query.week) ? req.query.week : localToday(), startDow); const to = addDays(from, 6);
    if (!minWage) return res.json({ from, to, minWageCents: 0, people: [], totalTopUpCents: 0 });
    const people = payroll(from, to).people.filter((p) => p.rateCents < minWage && p.regular + p.overtime > 0).map((p) => {
      const wages = p.regularPayCents + p.overtimePayCents; const tips = p.tipsCents + p.declaredTipsCents;
      const required = Math.round(p.regular * minWage + p.overtime * minWage * 1.5);
      const topUp = Math.max(0, required - wages - tips);
      return { userId: p.userId, name: p.name, rateCents: p.rateCents, hours: r1(p.regular + p.overtime), overtime: p.overtime, wagesCents: wages, tipsCents: tips, requiredCents: required,
        effectiveCents: Math.round((wages + tips) / (p.regular + p.overtime)), topUpCents: topUp };
    });
    res.json({ from, to, minWageCents: minWage, people, totalTopUpCents: people.reduce((a, p) => a + p.topUpCents, 0) });
  });
}
