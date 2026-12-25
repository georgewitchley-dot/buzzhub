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
import { z } from 'zod';
import { db, payWeekStartDow, audit, localToday } from './db.js';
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

export function registerCopyWeek({ staff, h }) {
  const { parse, clientIp, requireAuth, notifyStaff } = h;
  const day = (msg) => z.string().refine(validDay, msg);
  const body = z.object({ from: day('Pick the week to copy'), to: day('Pick the week to copy into'), dryRun: z.boolean().optional(), notify: z.boolean().optional() });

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
    const mine = new Map(); // user id -> { name, items: ['Mon 9 am–5 pm', ...] } in schedule order
    let cost = null; const UNDO = {};
    // A preview adds the shifts as well (so the cost is the week after the copy), then undoes all of it.
    try {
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
          const m = mine.get(r.user_id) || { name, items: [] }; mine.set(r.user_id, m);
          m.items.push(`${DAYS[dowOf(newDay)].slice(0, 3)} ${time}`);
          ins.run(r.user_id, startLocal, endLocal, r.role_note);
        }
        cost = copyWeekCost(toWeek, Boolean(b.dryRun));
        if (b.dryRun) throw UNDO;
      })();
    } catch (e) { if (e !== UNDO) throw e; }
    // One alert per person listing all their new shifts, while the target week is not over yet.
    const t = shiftDayText(toWeek);
    const notify = b.notify !== false && addDays(toWeek, 6) >= localToday();
    const tell = notify ? [...mine.entries()].map(([uid, m]) => ({ uid, name: m.name, text: `Your shifts for the week of ${t.md}: ${m.items.join(', ')}` })) : [];
    const firsts = tell.map((x) => String(x.name).split(' ')[0]);
    let tellText = null;
    if (shifts.length && !tell.length) tellText = b.notify === false ? 'Nobody gets an alert.' : 'That week is over, so nobody gets an alert.';
    else if (tell.length) {
      const verb = b.dryRun ? (tell.length === 1 ? 'gets' : 'each get') : (tell.length === 1 ? 'got' : 'each got');
      tellText = `${joinNames(firsts)} ${verb} one alert listing ${tell.length === 1 ? 'their' : 'their own'} new shifts.`;
    }
    if (!b.dryRun) {
      const f = shiftDayText(fromWeek);
      audit(req.user, 'schedule.copy_week', `Copied ${shifts.length} shift${shifts.length === 1 ? '' : 's'} from the week of ${f.md} to the week of ${t.md}${skipped.length ? ` (${skipped.length} left out)` : ''}`, clientIp(req));
      if (shifts.length) notifyStaff('shifts');
      for (const x of tell) pushToUsers(['staff', 'manager', 'owner'], { title: 'New shifts on the schedule', body: x.text, tag: 'schedule', url: '/my-shifts' }, x.uid).catch(() => {});
    }
    res.json({ fromWeek, toWeek, dryRun: Boolean(b.dryRun), copied: shifts.length, shifts, skipped, notify, tell: tell.map((x) => ({ name: x.name, text: x.text })), tellText, cost });
  });
}
