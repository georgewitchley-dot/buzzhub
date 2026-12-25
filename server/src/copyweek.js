// Round 43 (copy week): copy last week's schedule into another week. POST /api/staff/schedule/copy-week {from, to,
// dryRun?} (managers). Both days are read as the pay weeks they fall in (payroll_week_start, payWeekStartDow). Every
// shift in the source week goes to the same weekday and clock times in the target week; a shift that ends the next
// morning still ends the next morning. Local clock times are copied as text, so a daylight saving change between the
// weeks never moves a shift. Shifts are left out (with a plain reason) when the person no longer works here, has
// approved time off that day, is not available that day or only at other hours (the same checks as adding a shift),
// or already has a shift starting at that time in the target week. dryRun shows what would happen and saves nothing.
import { z } from 'zod';
import { db, payWeekStartDow, audit } from './db.js';
import { shiftDayText, shiftRangeText } from './schedcheck.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const validDay = (d) => { if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const weekStartOf = (d) => addDays(d, -((dowOf(d) - payWeekStartDow() + 7) % 7));

/** Why a person can't take a shift on that day, or null: approved time off, or outside their availability. */
export function copyWeekBlock(userId, date, start, end) {
  const off = db.prepare("SELECT reason FROM time_off WHERE user_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ? ORDER BY id LIMIT 1").get(userId, date, date);
  if (off) return `Has approved time off${off.reason ? ` (${off.reason})` : ''}`;
  const a = db.prepare('SELECT * FROM availability WHERE user_id = ? AND dow = ?').get(userId, dowOf(date));
  if (a && !a.available) return `Not available on ${DAYS[a.dow]}s`;
  if (a?.start_time && a?.end_time && (start < a.start_time || end > a.end_time || end <= start)) return `Only available ${a.start_time}–${a.end_time} on ${DAYS[a.dow]}s`;
  return null;
}

export function registerCopyWeek({ staff, h }) {
  const { parse, clientIp, requireAuth, notifyStaff } = h;
  const day = (msg) => z.string().refine(validDay, msg);
  const body = z.object({ from: day('Pick the week to copy'), to: day('Pick the week to copy into'), dryRun: z.boolean().optional() });

  staff.post('/schedule/copy-week', requireAuth('manager'), (req, res) => {
    const b = parse(body, req.body);
    const fromWeek = weekStartOf(b.from); const toWeek = weekStartOf(b.to);
    if (fromWeek === toWeek) throw err('Pick a different week to copy into');
    const shift = daysBetween(fromWeek, toWeek);
    const rows = db.prepare(`SELECT sc.*, u.name, u.active FROM schedule sc LEFT JOIN users u ON u.id = sc.user_id
      WHERE substr(sc.start_local, 1, 10) >= ? AND substr(sc.start_local, 1, 10) <= ? ORDER BY sc.start_local, sc.id`).all(fromWeek, addDays(fromWeek, 6));
    const taken = new Set(db.prepare('SELECT user_id, start_local FROM schedule WHERE substr(start_local, 1, 10) >= ? AND substr(start_local, 1, 10) <= ?')
      .all(toWeek, addDays(toWeek, 6)).map((r) => `${r.user_id}|${r.start_local}`));
    const ins = db.prepare('INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES (?, ?, ?, ?)');
    const shifts = []; const skipped = [];
    db.transaction(() => {
      for (const r of rows) {
        const oldDay = r.start_local.slice(0, 10); const newDay = addDays(oldDay, shift);
        const start = r.start_local.slice(11, 16); const end = r.end_local.slice(11, 16);
        const endDay = addDays(newDay, daysBetween(oldDay, r.end_local.slice(0, 10))); // an overnight shift still ends the next morning
        const startLocal = `${newDay} ${start}`; const endLocal = `${endDay} ${end}`;
        const name = r.name || 'Someone'; const time = shiftRangeText(start, end);
        const key = `${r.user_id}|${startLocal}`;
        let reason = null;
        if (!r.name || r.active !== 1) reason = 'No longer on the team';
        else if (taken.has(key)) reason = 'Already has a shift starting then';
        else reason = copyWeekBlock(r.user_id, newDay, start, end);
        if (reason) { skipped.push({ name, day: newDay, time, reason }); continue; }
        taken.add(key);
        shifts.push({ name, day: newDay, time, start, end, note: r.role_note || null });
        if (!b.dryRun) ins.run(r.user_id, startLocal, endLocal, r.role_note);
      }
    })();
    if (!b.dryRun) {
      const f = shiftDayText(fromWeek); const t = shiftDayText(toWeek);
      audit(req.user, 'schedule.copy_week', `Copied ${shifts.length} shift${shifts.length === 1 ? '' : 's'} from the week of ${f.md} to the week of ${t.md}${skipped.length ? ` (${skipped.length} left out)` : ''}`, clientIp(req));
      if (shifts.length) notifyStaff('shifts');
    }
    res.json({ fromWeek, toWeek, dryRun: Boolean(b.dryRun), copied: shifts.length, shifts, skipped });
  });
}
