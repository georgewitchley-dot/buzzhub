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

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS schedule_templates (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, from_week TEXT, shifts TEXT NOT NULL,
    by_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS schedule_copies (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', to_week TEXT NOT NULL,
    rows TEXT NOT NULL, told TEXT NOT NULL DEFAULT '[]', by_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')),
    undone_at TEXT, undone_by INTEGER, removed INTEGER NOT NULL DEFAULT 0, kept INTEGER NOT NULL DEFAULT 0);`);
});
import { z } from 'zod';
import { db, payWeekStartDow, audit, localToday, registerSchema, currentTz } from './db.js';
import { shiftDayText, shiftRangeText, scheduleCheck } from './schedcheck.js';
import { dayBounds } from './ops.js';
import { pushToUsers } from './notify.js';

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
 */
function copyInto(req, h, { toWeek, items, dryRun, notifyOpt, source, label, auditAction, auditText }) {
  const taken = new Set(db.prepare('SELECT user_id, start_local FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ?')
    .all(toWeek, addDays(toWeek, 6)).map((r) => `${r.user_id}|${r.start_local}`));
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
        if (!r.name || r.active !== 1) reason = 'No longer on the team';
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
    audit(req.user, auditAction, auditText(shifts.length, skipped.length), h.clientIp(req));
    if (shifts.length) {
      h.notifyStaff('shifts');
      copyId = Number(db.prepare('INSERT INTO schedule_copies (source, label, to_week, rows, told, by_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(source, label, toWeek, JSON.stringify(added), JSON.stringify(tell.map((x) => x.uid)), req.user.id).lastInsertRowid);
    }
    for (const x of tell) pushToUsers(['staff', 'manager', 'owner'], { title: 'New shifts on the schedule', body: x.text, tag: 'schedule', url: '/my-shifts' }, x.uid).catch(() => {});
  }
  return { copied: shifts.length, shifts, skipped, notify, tell: tell.map((x) => ({ name: x.name, text: x.text })), tellText, cost, copyId };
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
    const out = copyInto(req, h, { toWeek, items, dryRun: b.dryRun, notifyOpt: b.notify, source: 'week', label: fromWeek, auditAction: 'schedule.copy_week',
      auditText: (n, left) => `Copied ${plural(n, 'shift', 'shifts')} from the week of ${f.md} to the week of ${t.md}${left ? ` (${left} left out)` : ''}` });
    res.json({ fromWeek, toWeek, dryRun: Boolean(b.dryRun), ...out });
  });

  /* ===== schedule templates ===== */
  const templateView = (tp) => {
    const shifts = parseJ(tp.shifts, []).map((s) => ({ userId: s.userId, name: nameOf(s.userId) || 'Someone', dow: s.dow, weekday: DAYS[s.dow].slice(0, 3), start: s.start, end: s.end,
      overnight: s.overnight, time: shiftRangeText(s.start, s.end), note: s.note || null }));
    return { id: tp.id, name: tp.name, fromWeek: tp.from_week || null, count: shifts.length, people: new Set(shifts.map((s) => s.userId)).size, shifts, by: nameOf(tp.by_id), createdAt: tp.created_at };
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
    audit(req.user, 'schedule.template_delete', `Deleted the template "${tp.name}"`, h.clientIp(req));
    h.notifyStaff('shifts');
    res.json({ ok: true });
  });
  const applyBody = z.object({ week: day('Pick the week to use it for'), dryRun: z.boolean().optional(), notify: z.boolean().optional() });
  staff.post('/schedule/templates/:id/apply', mgr, (req, res) => {
    const tp = getTemplate(req);
    const b = parse(applyBody, req.body);
    const toWeek = weekStartOf(b.week); const startDow = payWeekStartDow();
    const items = parseJ(tp.shifts, []).map((s) => {
      const d = addDays(toWeek, (s.dow - startDow + 7) % 7);
      const u = db.prepare('SELECT name, active FROM users WHERE id = ?').get(s.userId);
      return { user_id: s.userId, name: u?.name || null, active: u?.active, startLocal: `${d} ${s.start}`, endLocal: `${addDays(d, Number(s.overnight) || 0)} ${s.end}`, note: s.note || null };
    });
    items.sort((a, c) => cmp(a.startLocal, c.startLocal)); // stable: same start keeps the saved order
    const t = shiftDayText(toWeek);
    const out = copyInto(req, h, { toWeek, items, dryRun: b.dryRun, notifyOpt: b.notify, source: 'template', label: tp.name, auditAction: 'schedule.template_apply',
      auditText: (n, left) => `Added ${plural(n, 'shift', 'shifts')} from the template "${tp.name}" to the week of ${t.md}${left ? ` (${left} left out)` : ''}` });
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
    const removed = []; const kept = []; const mine = new Map();
    db.transaction(() => {
      for (const { r, reason } of copyState(c, localStamp())) {
        const name = nameOf(r.userId) || 'Someone'; const dayS = r.start.slice(0, 10); const time = shiftRangeText(r.start.slice(11, 16), r.end.slice(11, 16));
        if (reason) { kept.push({ name, day: dayS, time, reason }); continue; }
        db.prepare('DELETE FROM schedule WHERE id = ?').run(r.id);
        removed.push({ name, day: dayS, time });
        if (told.has(r.userId)) { const m = mine.get(r.userId) || { name, items: [] }; mine.set(r.userId, m); m.items.push(`${DAYS[dowOf(dayS)].slice(0, 3)} ${time}`); }
      }
      db.prepare("UPDATE schedule_copies SET undone_at = datetime('now'), undone_by = ?, removed = ?, kept = ? WHERE id = ?").run(req.user.id, removed.length, kept.length, c.id);
    })();
    const t = shiftDayText(c.to_week);
    const tell = [...mine.entries()].map(([uid, m]) => ({ uid, name: m.name, text: `Taken off your schedule for the week of ${t.md}: ${m.items.join(', ')}` }));
    let tellText = null;
    if (tell.length) tellText = `${joinNames(tell.map((x) => String(x.name).split(' ')[0]))} ${tell.length === 1 ? 'got' : 'each got'} one alert listing ${tell.length === 1 ? 'their' : 'their own'} removed shifts.`;
    else if (removed.length) tellText = told.size ? 'Nobody gets an alert.' : 'The copy sent no alerts, so nobody gets one now.';
    audit(req.user, 'schedule.copy_undo', `Undid the copy into the week of ${t.md}: took off ${plural(removed.length, 'shift', 'shifts')}${kept.length ? ` (${kept.length} kept)` : ''}`, h.clientIp(req));
    h.notifyStaff('shifts');
    for (const x of tell) pushToUsers(['staff', 'manager', 'owner'], { title: 'Shifts removed from the schedule', body: x.text, tag: 'schedule', url: '/my-shifts' }, x.uid).catch(() => {});
    const text = removed.length ? `Took ${plural(removed.length, 'shift', 'shifts')} off the schedule${kept.length ? `; ${kept.length} stay` : ''}.` : 'Nothing could be taken off: every shift changed, started or was already gone.';
    res.json({ id: c.id, removed, kept, tell: tell.map((x) => ({ name: x.name, text: x.text })), tellText, text });
  });
}
