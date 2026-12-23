// Round 46: "Check the schedule". For one week of the schedule, each day and hour: how many people are scheduled,
// what the store usually sells then (average for that weekday and hour over the last 8 weeks), and sales per
// scheduled person compared with the typical sales per person across the whole week. Hours with far more sales per
// person than usual are "Too few people"; hours with far less (and at least 2 people) are "More people than sales".
import { db, getSettings, localToday, currentTz } from './db.js';

const WEEKS = 8;
const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
/** The first day of the week holding d, by the payroll week start (Monday unless changed), like the posted schedule. */
const weekStartOf = (d) => { const s = Number(getSettings().payroll_week_start); const start = Number.isInteger(s) && s >= 0 && s <= 6 ? s : 1; return addDays(d, -((dowOf(d) - start + 7) % 7)); };
/** 'YYYY-MM-DD HH:MM' -> minutes after the week starts. */
const minuteOf = (ws, stamp) => {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/.exec(String(stamp || ''));
  if (!m || !validDay(m[1])) return null;
  return daysBetween(ws, m[1]) * 1440 + Number(m[2]) * 60 + Number(m[3]);
};

/** Average sales (cents) for each weekday (0 = Sunday) and hour over the WEEKS full weeks before today. */
function averageSales(today) {
  const tz = currentTz();
  const dayF = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const hourF = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
  const from = addDays(today, -7 * WEEKS); const to = addDays(today, -1);
  const sums = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const r of db.prepare("SELECT paid_at, total_cents FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND localdate(paid_at) BETWEEN ? AND ?").all(from, to)) {
    const t = new Date(`${String(r.paid_at).replace(' ', 'T')}Z`);
    sums[dowOf(dayF.format(t))][Number(hourF.format(t))] += r.total_cents;
  }
  return { from, to, avg: sums.map((row) => row.map((c) => Math.floor(c / WEEKS + 0.5))) };
}

export function scheduleCheck(weekStart) {
  const today = localToday();
  const ws = weekStartOf(validDay(weekStart) ? weekStart : addDays(today, 7));
  const { from, to, avg } = averageSales(today);

  // Minutes each person is scheduled in each hour of the week; a person counts in an hour when on for 30 minutes or more.
  const shifts = db.prepare('SELECT user_id, start_local, end_local FROM schedule WHERE start_local >= ? AND start_local < ? ORDER BY id').all(`${addDays(ws, -1)} 00:00`, `${addDays(ws, 7)} 00:00`);
  const mins = new Map(); let count = 0;
  for (const s of shifts) {
    let a = minuteOf(ws, s.start_local); let b = minuteOf(ws, s.end_local);
    if (a === null || b === null) continue;
    if (b <= a) b += 1440; // ends after midnight
    a = Math.max(0, a); b = Math.min(7 * 1440, b);
    if (!(a < b)) continue;
    if (s.start_local >= `${ws} 00:00`) count += 1;
    const per = mins.get(s.user_id) || new Map(); mins.set(s.user_id, per);
    for (let k = Math.floor(a / 60); k * 60 < b; k += 1) per.set(k, (per.get(k) || 0) + Math.min(b, (k + 1) * 60) - Math.max(a, k * 60));
  }
  const people = Array(7 * 24).fill(0);
  for (const per of mins.values()) for (const [k, m] of per) if (m >= 30) people[k] += 1;

  // The week's typical sales per person: usual sales in the hours someone is scheduled, over the person-hours scheduled.
  let sales = 0; let personHours = 0; let busiest = 0;
  for (let k = 0; k < 7 * 24; k += 1) {
    const cents = avg[dowOf(addDays(ws, Math.floor(k / 24)))][k % 24];
    if (cents > busiest) busiest = cents;
    if (people[k] > 0) { sales += cents; personHours += people[k]; }
  }
  const typical = personHours > 0 ? Math.floor(sales / personHours + 0.5) : null;

  const days = []; let few = 0; let many = 0;
  for (let i = 0; i < 7; i += 1) {
    const date = addDays(ws, i); const wd = dowOf(date);
    const hours = []; const flags = [];
    for (let hr = 0; hr < 24; hr += 1) {
      const n = people[i * 24 + hr]; const cents = avg[wd][hr];
      if (!n && !cents) continue;
      const perPerson = n > 0 ? Math.floor(cents / n + 0.5) : null;
      let flag = null; let change = 0;
      if (typical > 0 && count > 0) {
        const meaningful = cents > 0 && cents * 10 >= busiest;
        if (meaningful && (n === 0 || cents * 2 > typical * 3 * n)) { flag = 'few'; change = Math.max(1, Math.ceil(cents / typical) - n); }
        else if (n >= 2 && cents * 2 < typical * n) { flag = 'many'; change = Math.max(1, n - Math.max(1, Math.ceil(cents / typical))); }
      }
      const cell = { h: hr, people: n, cents, perPerson, flag };
      hours.push(cell);
      if (flag) {
        flags.push({ ...cell, label: flag === 'few' ? 'Too few people' : 'More people than sales', change });
        if (flag === 'few') few += 1; else many += 1;
      }
    }
    days.push({ date, wd, name: WD[wd], people: new Set(shifts.filter((s) => String(s.start_local).startsWith(date)).map((s) => s.user_id)).size, hours, flags });
  }
  return { weekStart: ws, weekEnd: addDays(ws, 6), thisWeek: weekStartOf(today), weeks: WEEKS, from, to, shifts: count, personHours, typicalCents: typical, busiestCents: busiest, few, many, days };
}

export function registerScheduleCheck({ staff, h }) {
  staff.get('/schedule-check', h.requireAuth('manager'), (req, res) => res.json(scheduleCheck(req.query.weekStart)));
}
