// Round 43 (copy week): copy last week's schedule into another week. POST /api/staff/schedule/copy-week {from, to,
// dryRun?, notify?} (managers). Both days are read as the pay weeks they fall in (payroll_week_start, payWeekStartDow).
// Every shift in the source week goes to the same weekday and clock times in the target week; a shift that ends the
// next morning still ends the next morning. Local clock times are copied as text, so a daylight saving change between
// the weeks never moves a shift. Shifts are left out (with a plain reason) when the person no longer works here, has
// approved time off that day, is not available that day or only at other hours (the same checks as adding a shift),
// or already has a shift starting at that time in the target week. dryRun shows what would happen and saves nothing.
// Round 44: after a real copy each person gets ONE alert listing their new shifts (notify, default true; only while the
// target week is not over). The preview and the result both say who is told, and what the target week's schedule
// costs in wages after the copy (the schedule check's labor forecast: hours x pay rate, overtime and premium days
// priced like payroll) against the sales of the same week last year, or else the average week of the last 4 weeks.
// Round 57: schedule templates (save a week's shifts under a name, use it for any week) and undo for a copy. Copying a
// week and using a template share copyInto(): the same skip reasons, overnight shifts, preview, cost and one alert per
// person. Every real copy is recorded (schedule_copies: the schedule rows it added, as they were) so it can be undone
// once: shifts that are unchanged and not started yet come off; the rest stay, with a reason each.
// Round 58: undoing a copy into a posted week logs each removal right away, like deleting one shift (shiftrules.js
// logScheduleRemovals), but people still get only the one "Shifts removed from the schedule" alert. Templates can go
// on the schedule by themselves (PUT /schedule/templates/:id/auto, job "schedule templates").
// Round 59: copies, templates and automatic templates leave out shifts that start on a day the business is closed
// (closures), with the reason "Closed that day (<reason>)".

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS schedule_templates (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, from_week TEXT, shifts TEXT NOT NULL,
    by_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS schedule_copies (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', to_week TEXT NOT NULL,
    rows TEXT NOT NULL, told TEXT NOT NULL DEFAULT '[]', by_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')),
    undone_at TEXT, undone_by INTEGER, removed INTEGER NOT NULL DEFAULT 0, kept INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS schedule_template_auto (template_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, weeks_ahead INTEGER NOT NULL DEFAULT 2,
    notify INTEGER NOT NULL DEFAULT 1, by_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS schedule_template_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, template_id INTEGER NOT NULL, week TEXT NOT NULL, status TEXT NOT NULL,
    copy_id INTEGER, added INTEGER NOT NULL DEFAULT 0, skipped TEXT NOT NULL DEFAULT '[]', previewed_at TEXT, applied_at TEXT, UNIQUE (template_id, week));`);
});
import { z } from 'zod';
import { db, payWeekStartDow, audit, localToday, registerSchema, currentTz, getSettings, forEachLocation } from './db.js';
import { shiftDayText, shiftRangeText, scheduleCheck } from './schedcheck.js';
import { dayBounds } from './ops.js';
import { pushToUsers } from './notify.js';
import { logScheduleRemovals } from './shiftrules.js';
import { every } from './autopilot.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const validDay = (d) => { if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const weekStartOf = (d) => addDays(d, -((dowOf(d) - payWeekStartDow() + 7) % 7));
/** "Ann", "Ann and Pat", "Ann, Pat and Lee". */
const joinNames = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
/** "$4,120": whole dollars with thousands commas. */
const wholeDollars = (cents) => `$${String(Math.round(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
/** Sales after discounts (like the labor screen) for the local days from..to. */
const salesBetween = (from, to) => db.prepare("SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'")
  .get(dayBounds(from).start, dayBounds(to).end).c;

/** The target week's scheduled wages (as the schedule stands now) against the sales of the same week last year, or
 *  else the average week of the 4 full weeks before this one, with one plain sentence. */
export function copyWeekCost(toWeek, dryRun) {
  const labor = scheduleCheck(toWeek).labor;
  const laborCents = labor.week.laborCents; const target = labor.targetPct;
  const noRate = labor.noRate.map((x) => x.name);
  let salesCents = salesBetween(addDays(toWeek, -364), addDays(toWeek, -358)); let basis = salesCents > 0 ? 'lastYear' : null;
  if (!basis) {
    const thisWeek = weekStartOf(localToday());
    salesCents = Math.round(salesBetween(addDays(thisWeek, -28), addDays(thisWeek, -1)) / 4);
    basis = salesCents > 0 ? 'recent' : null;
  }
  if (!basis) salesCents = 0;
  const pct = basis ? Math.round((laborCents * 100) / salesCents) : null;
  const paid = laborCents > 0 || noRate.length > 0;
  let text;
  if (!paid) text = `This week has no paid hours on the schedule${dryRun ? ' after the copy' : ''}.`;
  else {
    text = `This week ${dryRun ? 'would cost' : 'will cost'} about ${wholeDollars(laborCents)} in wages`;
    text += pct !== null ? `, about ${pct}% of ${basis === 'lastYear' ? 'sales in the same week last year' : 'usual sales (the last 4 weeks)'}; your target is ${target}%.`
      : '. There are no sales from the same week last year or the last 4 weeks to compare with.';
    if (noRate.length) text += ` ${joinNames(noRate)} ${noRate.length === 1 ? 'has' : 'have'} no pay rate, so the real cost is higher.`;
  }
  return { laborCents, hours: labor.week.hours, salesCents, basis, pct, targetPct: target, over: pct !== null && pct > target, noRate, text };
}

/** Why a person can't take a shift on that day, or null: approved time off, or outside their availability. */
export function copyWeekBlock(userId, date, start, end) {
  const off = db.prepare("SELECT reason FROM time_off WHERE user_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ? ORDER BY id LIMIT 1").get(userId, date, date);
  if (off) return `Has approved time off${off.reason ? ` (${off.reason})` : ''}`;
  const a = db.prepare('SELECT * FROM availability WHERE user_id = ? AND dow = ?').get(userId, dowOf(date));
  if (a && !a.available) return `Not available on ${DAYS[a.dow]}s`;
  if (a?.start_time && a?.end_time && (start < a.start_time || end > a.end_time || end <= start)) return `Only available ${a.start_time}–${a.end_time} on ${DAYS[a.dow]}s`;
  return null;
}

const parseJ = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };
const money = (c) => `$${(c / 100).toFixed(2)}`;
const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const lower = (s) => String(s).toLowerCase();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** The business's local clock now, 'YYYY-MM-DD HH:MM'. */
const localStamp = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);

/**
 * Adds shifts to the week starting toWeek: items are [{ user_id, name, active, startLocal, endLocal, note }] already
 * placed in that week, in schedule order. Leaves a shift out (with a reason) when the person no longer works here, has
 * approved time off, is not available then, or already has a shift starting at that time. A preview (dryRun) adds them
 * inside a transaction, prices the week and rolls back. A real copy sends each person one alert (unless notify is
 * false or the week is over), is audited by auditText(copied, leftOut) and recorded in schedule_copies for undo.
 * who: { user (null for a background job), ip, notifyStaff }.
 */
function copyInto(who, { toWeek, items, dryRun, notifyOpt, source, label, auditAction, auditText }) {
  const taken = new Set(db.prepare('SELECT user_id, start_local FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ?')
    .all(toWeek, addDays(toWeek, 6)).map((r) => `${r.user_id}|${r.start_local}`));
  // Round 59: days the business is closed (office.js closures). A shift starting that day is left out; an overnight
  // shift starting the day before is kept.
  const closed = new Map(db.prepare('SELECT day, reason FROM closures WHERE day >= ? AND day <= ?').all(toWeek, addDays(toWeek, 6)).map((r) => [r.day, r.reason]));
  const ins = db.prepare('INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)');
  const shifts = []; const skipped = []; const added = [];
  const mine = new Map(); // user id -> { name, items: ['Mon 9 am–5 pm', ...] } in schedule order
  let cost = null; const UNDO = {};
  // A preview adds the shifts as well (so the cost is the week after the copy), then undoes all of it.
  try {
    db.transaction(() => {
      for (const r of items) {
        const newDay = r.startLocal.slice(0, 10); const start = r.startLocal.slice(11, 16); const end = r.endLocal.slice(11, 16);
        const name = r.name || 'Someone'; const time = shiftRangeText(start, end);
        const key = `${r.user_id}|${r.startLocal}`;
        let reason = null;
        if (closed.has(newDay)) reason = `Closed that day (${closed.get(newDay)})`;
        else if (!r.name || r.active !== 1) reason = 'No longer on the team';
        else if (taken.has(key)) reason = 'Already has a shift starting then';
        else reason = copyWeekBlock(r.user_id, newDay, start, end);
        if (reason) { skipped.push({ name, day: newDay, time, reason }); continue; }
        taken.add(key);
        shifts.push({ name, day: newDay, time, start, end, note: r.note || null });
        const m = mine.get(r.user_id) || { name, items: [] }; mine.set(r.user_id, m);
        m.items.push(`${DAYS[dowOf(newDay)].slice(0, 3)} ${time}`);
        const id = Number(ins.run(r.user_id, r.startLocal, r.endLocal, r.note || null).lastInsertRowid);
        added.push({ id, userId: r.user_id, start: r.startLocal, end: r.endLocal, note: r.note || null });
      }
      cost = copyWeekCost(toWeek, Boolean(dryRun));
      if (dryRun) throw UNDO;
    })();
  } catch (e) { if (e !== UNDO) throw e; }
  // One alert per person listing all their new shifts, while the target week is not over yet.
  const t = shiftDayText(toWeek);
  const notify = notifyOpt !== false && addDays(toWeek, 6) >= localToday();
  const tell = notify ? [...mine.entries()].map(([uid, m]) => ({ uid, name: m.name, text: `Your shifts for the week of ${t.md}: ${m.items.join(', ')}` })) : [];
  const firsts = tell.map((x) => String(x.name).split(' ')[0]);
  let tellText = null;
  if (shifts.length && !tell.length) tellText = notifyOpt === false ? 'Nobody gets an alert.' : 'That week is over, so nobody gets an alert.';
  else if (tell.length) {
    const verb = dryRun ? (tell.length === 1 ? 'gets' : 'each get') : (tell.length === 1 ? 'got' : 'each got');
    tellText = `${joinNames(firsts)} ${verb} one alert listing ${tell.length === 1 ? 'their' : 'their own'} new shifts.`;
  }
  let copyId = null;
  if (!dryRun) {
    audit(who.user, auditAction, auditText(shifts.length, skipped.length), who.ip);
    if (shifts.length) {
      who.notifyStaff('shifts');
      copyId = Number(db.prepare('INSERT INTO schedule_copies (source, label, to_week, rows, told, by_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(source, label, toWeek, JSON.stringify(added), JSON.stringify(tell.map((x) => x.uid)), who.user?.id ?? null).lastInsertRowid);
    }
    for (const x of tell) pushToUsers(['staff', 'manager', 'owner'], { title: 'New shifts on the schedule', body: x.text, tag: 'schedule', url: '/my-shifts' }, x.uid).catch(() => {});
  }
  return { copied: shifts.length, shifts, skipped, notify, tell: tell.map((x) => ({ name: x.name, text: x.text })), tellText, cost, copyId };
}

/** Puts a template's shifts into the week starting toWeek through copyInto (each on the same weekday). */
function applyTemplate(who, tp, toWeek, { dryRun, notifyOpt, auto = false }) {
  const startDow = payWeekStartDow();
  const items = parseJ(tp.shifts, []).map((s) => {
    const d = addDays(toWeek, (s.dow - startDow + 7) % 7);
    const u = db.prepare('SELECT name, active FROM users WHERE id = ?').get(s.userId);
    return { user_id: s.userId, name: u?.name || null, active: u?.active, startLocal: `${d} ${s.start}`, endLocal: `${addDays(d, Number(s.overnight) || 0)} ${s.end}`, note: s.note || null };
  });
  items.sort((a, c) => cmp(a.startLocal, c.startLocal)); // stable: same start keeps the saved order
  const t = shiftDayText(toWeek);
  return copyInto(who, { toWeek, items, dryRun, notifyOpt, source: 'template', label: tp.name, auditAction: auto ? 'schedule.template_auto' : 'schedule.template_apply',
    auditText: (n, left) => `${auto ? 'On its own: added' : 'Added'} ${plural(n, 'shift', 'shifts')} from the template "${tp.name}" to the week of ${t.md}${left ? ` (${left} left out)` : ''}` });
}

/* ===== templates on a schedule (round 58) ===== */
// A template can be set to go on the schedule by itself: each pay week, on its first day, it is put into the week
// weeksAhead (1-4) weeks later, unless that week already has this template's shifts (used by hand) or was done before
// (schedule_template_runs keeps every week, so never twice). Two days before, managers get one preview alert; after it,
// a Needs you item when some shifts were left out. The copy is recorded like any other, so it can be undone.
const autoOf = (tpId) => db.prepare('SELECT * FROM schedule_template_auto WHERE template_id = ?').get(tpId);
const runOf = (tpId, week) => db.prepare('SELECT * FROM schedule_template_runs WHERE template_id = ? AND week = ?').get(tpId, week);
const usedByHand = (tp, week) => Boolean(db.prepare("SELECT 1 FROM schedule_copies WHERE source = 'template' AND label = ? AND to_week = ? AND undone_at IS NULL").get(tp.name, week));
const dayWords = (d, today) => (d === today ? 'today' : `on ${shiftDayText(d).wd}, ${shiftDayText(d).md}`);
/** When the template goes on next: the week it fills and the day it does it. */
function autoNext(a, today) {
  if (!a || !a.enabled) return { on: false, weeksAhead: a ? a.weeks_ahead : 2, notify: a ? Boolean(a.notify) : true, nextWeek: null, nextOn: null, text: 'Not on a schedule.' };
  const ws = weekStartOf(today); let week = addDays(ws, 7 * a.weeks_ahead); let on = today;
  const r = runOf(a.template_id, week);
  if (r && r.status !== 'previewed') { week = addDays(week, 7); on = addDays(ws, 7); }
  return { on: true, weeksAhead: a.weeks_ahead, notify: Boolean(a.notify), nextWeek: week, nextOn: on, text: `Goes into the week of ${shiftDayText(week).md} ${dayWords(on, today)}.` };
}
const skippedText = (list) => list.slice(0, 3).map((x) => `${x.name} ${shiftDayText(x.day).wd.slice(0, 3)} ${x.time} (${x.reason})`).join('; ') + (list.length > 3 ? ` and ${list.length - 3} more` : '');

/** Applies the templates that are due and sends the previews. Returns what it did. */
export function templateAutoSweep(who, today = localToday()) {
  const s = getSettings(); const previews = []; const applied = [];
  for (const tp of db.prepare('SELECT t.*, a.weeks_ahead, a.notify FROM schedule_templates t JOIN schedule_template_auto a ON a.template_id = t.id WHERE a.enabled = 1 ORDER BY t.id').all()) {
    const ws = weekStartOf(today); const week = addDays(ws, 7 * tp.weeks_ahead);
    const r = runOf(tp.id, week);
    if (!r || r.status === 'previewed') {
      const save = (status, out) => db.prepare(`INSERT INTO schedule_template_runs (template_id, week, status, copy_id, added, skipped, applied_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT (template_id, week) DO UPDATE SET status = excluded.status, copy_id = excluded.copy_id, added = excluded.added, skipped = excluded.skipped, applied_at = excluded.applied_at`)
        .run(tp.id, week, status, out?.copyId ?? null, out?.copied ?? 0, JSON.stringify(out?.skipped || []));
      if (usedByHand(tp, week)) save('manual', null);
      else {
        const out = applyTemplate(who, tp, week, { dryRun: false, notifyOpt: Boolean(tp.notify), auto: true });
        save('applied', out);
        const t = shiftDayText(week);
        let text = `${tp.name} went into the week of ${t.md}: ${plural(out.copied, 'shift', 'shifts')}`;
        text += out.skipped.length ? `, ${out.skipped.length} left out.` : '.';
        applied.push({ templateId: tp.id, name: tp.name, week, copyId: out.copyId, added: out.copied, skipped: out.skipped, text });
      }
    }
    // the preview, two days before the next one goes in
    const next = addDays(week, 7); const on = addDays(ws, 7);
    if (daysBetween(today, on) <= 2 && !runOf(tp.id, next) && !usedByHand(tp, next)) {
      const out = applyTemplate(who, tp, next, { dryRun: true, notifyOpt: Boolean(tp.notify), auto: true });
      db.prepare("INSERT INTO schedule_template_runs (template_id, week, status, previewed_at) VALUES (?, ?, 'previewed', datetime('now'))").run(tp.id, next);
      const text = `${tp.name} will be added to the week of ${shiftDayText(next).md} on ${shiftDayText(on).wd}: ${plural(out.copied, 'shift', 'shifts')}, about ${wholeDollars(out.cost.laborCents)} in wages.`
        + (out.skipped.length ? ` ${plural(out.skipped.length, 'shift', 'shifts')} would be left out: ${skippedText(out.skipped)}.` : '');
      pushToUsers(['manager', 'owner'], { title: `${s.business_name}: schedule template`, body: text, tag: `sched-auto-${tp.id}`, url: '/shifts' }).catch(() => {});
      previews.push({ templateId: tp.id, name: tp.name, week: next, applyOn: on, count: out.copied, skipped: out.skipped.length, laborCents: out.cost.laborCents, text });
    }
  }
  return { previews, applied };
}

/** Auto runs in the last 7 days that left shifts out, for weeks not over yet (Needs you). */
export function templateAutoSkipped(today = localToday()) {
  return db.prepare(`SELECT r.*, t.name FROM schedule_template_runs r JOIN schedule_templates t ON t.id = r.template_id
    WHERE r.status = 'applied' AND r.skipped <> '[]' AND r.applied_at >= datetime('now', '-7 days') ORDER BY r.id`).all()
    .filter((r) => addDays(r.week, 6) >= today)
    .map((r) => { const sk = parseJ(r.skipped, []); return { id: r.id, templateId: r.template_id, name: r.name, week: r.week, count: sk.length,
      title: `${r.name} left out ${plural(sk.length, 'shift', 'shifts')} in the week of ${shiftDayText(r.week).md}`,
      detail: `It went on the schedule by itself. Left out: ${skippedText(sk)}. Add cover by hand on the Shifts page if you need it.` }; });
}

/** Where each recorded shift of a copy stands now: removable, or kept with a reason. */
function copyState(c, stamp) {
  const out = [];
  for (const r of parseJ(c.rows, [])) {
    const now = db.prepare('SELECT * FROM schedule WHERE id = ?').get(r.id);
    let reason = null;
    if (!now) reason = 'Already taken off the schedule';
    else if (now.user_id !== r.userId || now.start_local !== r.start || now.end_local !== r.end || (now.role_note || null) !== (r.note || null)) reason = 'Changed since the copy';
    else if (r.start <= stamp) reason = 'Already started';
    out.push({ r, reason });
  }
  return out;
}

export function registerCopyWeek({ staff, h }) {
  const { parse, requireAuth, idParam } = h;
  const mgr = requireAuth('manager');
  const byReq = (req) => ({ user: req.user, ip: h.clientIp(req), notifyStaff: h.notifyStaff });
  const day = (msg) => z.string().refine(validDay, msg);
  const body = z.object({ from: day('Pick the week to copy'), to: day('Pick the week to copy into'), dryRun: z.boolean().optional(), notify: z.boolean().optional() });

  staff.post('/schedule/copy-week', mgr, (req, res) => {
    const b = parse(body, req.body);
    const fromWeek = weekStartOf(b.from); const toWeek = weekStartOf(b.to);
    if (fromWeek === toWeek) throw err('Pick a different week to copy into');
    const shift = daysBetween(fromWeek, toWeek);
    const rows = db.prepare(`SELECT sc.*, u.name, u.active FROM schedule sc LEFT JOIN users u ON u.id = sc.user_id
      WHERE substr(sc.start_local, 1, 10) >= ? AND substr(sc.start_local, 1, 10) <= ? ORDER BY sc.start_local, sc.id`).all(fromWeek, addDays(fromWeek, 6));
    const items = rows.map((r) => {
      const oldDay = r.start_local.slice(0, 10); const newDay = addDays(oldDay, shift);
      const endDay = addDays(newDay, daysBetween(oldDay, r.end_local.slice(0, 10))); // an overnight shift still ends the next morning
      return { user_id: r.user_id, name: r.name, active: r.active, startLocal: `${newDay} ${r.start_local.slice(11, 16)}`, endLocal: `${endDay} ${r.end_local.slice(11, 16)}`, note: r.role_note };
    });
    const f = shiftDayText(fromWeek); const t = shiftDayText(toWeek);
    const out = copyInto(byReq(req), { toWeek, items, dryRun: b.dryRun, notifyOpt: b.notify, source: 'week', label: fromWeek, auditAction: 'schedule.copy_week',
      auditText: (n, left) => `Copied ${plural(n, 'shift', 'shifts')} from the week of ${f.md} to the week of ${t.md}${left ? ` (${left} left out)` : ''}` });
    res.json({ fromWeek, toWeek, dryRun: Boolean(b.dryRun), ...out });
  });

  /* ===== schedule templates ===== */
  const templateView = (tp) => {
    const shifts = parseJ(tp.shifts, []).map((s) => ({ userId: s.userId, name: nameOf(s.userId) || 'Someone', dow: s.dow, weekday: DAYS[s.dow].slice(0, 3), start: s.start, end: s.end,
      overnight: s.overnight, time: shiftRangeText(s.start, s.end), note: s.note || null }));
    const last = db.prepare("SELECT * FROM schedule_template_runs WHERE template_id = ? AND status = 'applied' ORDER BY week DESC, id DESC LIMIT 1").get(tp.id);
    return { id: tp.id, name: tp.name, fromWeek: tp.from_week || null, count: shifts.length, people: new Set(shifts.map((s) => s.userId)).size, shifts, by: nameOf(tp.by_id), createdAt: tp.created_at,
      auto: { ...autoNext(autoOf(tp.id), localToday()), last: last ? { week: last.week, added: last.added, skipped: parseJ(last.skipped, []).length, at: last.applied_at } : null } };
  };
  staff.get('/schedule/templates', mgr, (req, res) => {
    const list = db.prepare('SELECT * FROM schedule_templates ORDER BY id').all().map(templateView);
    list.sort((a, b) => cmp(lower(a.name), lower(b.name)) || a.id - b.id);
    res.json({ templates: list });
  });
  const saveBody = z.object({ name: z.string().trim().min(1, 'Give the template a name').max(40), week: day('Pick the week to save') });
  staff.post('/schedule/templates', mgr, (req, res) => {
    const b = parse(saveBody, req.body);
    const week = weekStartOf(b.week);
    if (db.prepare('SELECT name FROM schedule_templates').all().some((x) => lower(x.name) === lower(b.name))) {
      throw err(`There is already a template called "${b.name}". Pick another name or delete that one first.`, 409);
    }
    const rows = db.prepare(`SELECT * FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ? ORDER BY start_local, id`).all(week, addDays(week, 6));
    if (!rows.length) throw err('That week has no shifts to save');
    const shifts = rows.map((r) => ({ userId: r.user_id, dow: dowOf(r.start_local.slice(0, 10)), start: r.start_local.slice(11, 16), end: r.end_local.slice(11, 16),
      overnight: daysBetween(r.start_local.slice(0, 10), r.end_local.slice(0, 10)), note: r.role_note || null }));
    const id = Number(db.prepare('INSERT INTO schedule_templates (name, from_week, shifts, by_id) VALUES (?, ?, ?, ?)').run(b.name, week, JSON.stringify(shifts), req.user.id).lastInsertRowid);
    audit(req.user, 'schedule.template_save', `Saved the week of ${shiftDayText(week).md} as "${b.name}" (${plural(shifts.length, 'shift', 'shifts')})`, h.clientIp(req));
    h.notifyStaff('shifts');
    res.json({ id, name: b.name, count: shifts.length });
  });
  const getTemplate = (req) => { const tp = db.prepare('SELECT * FROM schedule_templates WHERE id = ?').get(idParam(req)); if (!tp) throw err('That template is not there any more', 404); return tp; };
  staff.delete('/schedule/templates/:id', mgr, (req, res) => {
    const tp = getTemplate(req);
    db.prepare('DELETE FROM schedule_templates WHERE id = ?').run(tp.id);
    db.prepare('DELETE FROM schedule_template_auto WHERE template_id = ?').run(tp.id);
    audit(req.user, 'schedule.template_delete', `Deleted the template "${tp.name}"`, h.clientIp(req));
    h.notifyStaff('shifts');
    res.json({ ok: true });
  });
  const applyBody = z.object({ week: day('Pick the week to use it for'), dryRun: z.boolean().optional(), notify: z.boolean().optional() });
  staff.post('/schedule/templates/:id/apply', mgr, (req, res) => {
    const tp = getTemplate(req);
    const b = parse(applyBody, req.body);
    const toWeek = weekStartOf(b.week);
    const out = applyTemplate(byReq(req), tp, toWeek, { dryRun: b.dryRun, notifyOpt: b.notify });
    res.json({ templateId: tp.id, template: tp.name, toWeek, dryRun: Boolean(b.dryRun), ...out });
  });

  /* ===== recent copies and undo ===== */
  const copyView = (c, stamp) => {
    const st = copyState(c, stamp); const t = shiftDayText(c.to_week);
    const added = st.length; const undoable = st.filter((x) => !x.reason).length; const undone = Boolean(c.undone_at);
    const what = c.source === 'template' ? `Used the template "${c.label}" for the week of ${t.md}` : `Copied the week of ${shiftDayText(c.label).md} into the week of ${t.md}`;
    let status;
    if (undone) status = `Undone: ${plural(c.removed, 'shift', 'shifts')} taken off${c.kept ? `, ${c.kept} kept` : ''}.`;
    else if (!undoable) status = 'Its shifts have all changed, started or been taken off, so there is nothing to undo.';
    else status = `Undo takes off ${plural(undoable, 'shift', 'shifts')}${undoable < added ? ` (${added - undoable} changed, started or already gone stay)` : ''}.`;
    return { id: c.id, source: c.source, label: c.label, toWeek: c.to_week, text: `${what} (${plural(added, 'shift', 'shifts')})`, added, undoable, notified: parseJ(c.told, []).length > 0,
      by: nameOf(c.by_id), at: c.at, undone, undoneAt: c.undone_at || null, removed: c.removed, kept: c.kept, canUndo: !undone && undoable > 0, status };
  };
  staff.get('/schedule/copies', mgr, (req, res) => {
    const stamp = localStamp();
    res.json({ copies: db.prepare('SELECT * FROM schedule_copies ORDER BY id DESC LIMIT 20').all().map((c) => copyView(c, stamp)) });
  });
  staff.post('/schedule/copies/:id/undo', mgr, (req, res) => {
    const c = db.prepare('SELECT * FROM schedule_copies WHERE id = ?').get(idParam(req));
    if (!c) throw err('That copy is not there any more', 404);
    if (c.undone_at) throw err('That copy was already undone', 409);
    const told = new Set(parseJ(c.told, []));
    const removed = []; const kept = []; const mine = new Map(); const gone = [];
    db.transaction(() => {
      for (const { r, reason } of copyState(c, localStamp())) {
        const name = nameOf(r.userId) || 'Someone'; const dayS = r.start.slice(0, 10); const time = shiftRangeText(r.start.slice(11, 16), r.end.slice(11, 16));
        if (reason) { kept.push({ name, day: dayS, time, reason }); continue; }
        db.prepare('DELETE FROM schedule WHERE id = ?').run(r.id);
        gone.push({ id: r.id, user_id: r.userId, start_local: r.start, end_local: r.end });
        removed.push({ name, day: dayS, time });
        if (told.has(r.userId)) { const m = mine.get(r.userId) || { name, items: [] }; mine.set(r.userId, m); m.items.push(`${DAYS[dowOf(dayS)].slice(0, 3)} ${time}`); }
      }
      db.prepare("UPDATE schedule_copies SET undone_at = datetime('now'), undone_by = ?, removed = ?, kept = ? WHERE id = ?").run(req.user.id, removed.length, kept.length, c.id);
    })();
    // On a posted week each removal is logged at once (with any predictability pay), as a single delete would be.
    const logged = logScheduleRemovals(gone);
    let notice = null;
    if (logged.posted) {
      notice = 'This week was already posted, so taking these shifts off is logged.'
        + (logged.premiumCents > 0 ? ` Some are inside the notice window, so ${money(logged.premiumCents)} predictability pay is owed unless you waive it on the Fair schedule page.` : '');
    }
    const t = shiftDayText(c.to_week);
    const tell = [...mine.entries()].map(([uid, m]) => ({ uid, name: m.name, text: `Taken off your schedule for the week of ${t.md}: ${m.items.join(', ')}` }));
    let tellText = null;
    if (tell.length) tellText = `${joinNames(tell.map((x) => String(x.name).split(' ')[0]))} ${tell.length === 1 ? 'got' : 'each got'} one alert listing ${tell.length === 1 ? 'their' : 'their own'} removed shifts.`;
    else if (removed.length) tellText = told.size ? 'Nobody gets an alert.' : 'The copy sent no alerts, so nobody gets one now.';
    audit(req.user, 'schedule.copy_undo', `Undid the copy into the week of ${t.md}: took off ${plural(removed.length, 'shift', 'shifts')}${kept.length ? ` (${kept.length} kept)` : ''}`, h.clientIp(req));
    h.notifyStaff('shifts');
    for (const x of tell) pushToUsers(['staff', 'manager', 'owner'], { title: 'Shifts removed from the schedule', body: x.text, tag: 'schedule', url: '/my-shifts' }, x.uid).catch(() => {});
    const text = removed.length ? `Took ${plural(removed.length, 'shift', 'shifts')} off the schedule${kept.length ? `; ${kept.length} stay` : ''}.` : 'Nothing could be taken off: every shift changed, started or was already gone.';
    res.json({ id: c.id, removed, kept, tell: tell.map((x) => ({ name: x.name, text: x.text })), tellText, text, posted: logged.posted, premiumCents: logged.premiumCents, notice });
  });

  /* ===== templates on a schedule ===== */
  const autoBody = z.object({ on: z.boolean(), weeksAhead: z.number().int().min(1, 'Pick 1 to 4 weeks ahead').max(4, 'Pick 1 to 4 weeks ahead').optional(), notify: z.boolean().optional() });
  staff.put('/schedule/templates/:id/auto', mgr, (req, res) => {
    const tp = getTemplate(req);
    const b = parse(autoBody, req.body);
    const was = autoOf(tp.id);
    const weeks = b.weeksAhead ?? was?.weeks_ahead ?? 2; const notify = b.notify ?? (was ? Boolean(was.notify) : true);
    db.prepare(`INSERT INTO schedule_template_auto (template_id, enabled, weeks_ahead, notify, by_id, at) VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT (template_id) DO UPDATE SET enabled = excluded.enabled, weeks_ahead = excluded.weeks_ahead, notify = excluded.notify, by_id = excluded.by_id, at = excluded.at`)
      .run(tp.id, b.on ? 1 : 0, weeks, notify ? 1 : 0, req.user.id);
    const a = autoNext(autoOf(tp.id), localToday());
    audit(req.user, 'schedule.template_auto_set', b.on ? `"${tp.name}" goes on the schedule by itself, ${plural(weeks, 'week', 'weeks')} ahead${notify ? '' : ', without alerts'}` : `"${tp.name}" no longer goes on the schedule by itself`, h.clientIp(req));
    h.notifyStaff('shifts');
    res.json({ id: tp.id, name: tp.name, auto: a });
  });
  staff.post('/schedule/templates/auto-check', mgr, (req, res) => {
    const out = templateAutoSweep({ user: null, ip: null, notifyStaff: h.notifyStaff });
    res.json({ ...out, text: out.applied.length || out.previews.length ? `${plural(out.applied.length, 'template', 'templates')} added, ${plural(out.previews.length, 'preview', 'previews')} sent.` : 'Nothing is due yet.' });
  });
  h.templateAutoSkipped = templateAutoSkipped; // "Needs you" (autopilot.js)
  every('schedule templates', 60 * 60_000, () => forEachLocation(() => { if (localStamp().slice(11, 16) >= '07:00') templateAutoSweep({ user: null, ip: null, notifyStaff: h.notifyStaff }); }).catch(() => {}));
}
