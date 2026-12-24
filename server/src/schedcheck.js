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
  const shifts = db.prepare('SELECT id, user_id, start_local, end_local FROM schedule WHERE start_local >= ? AND start_local < ? ORDER BY id').all(`${addDays(ws, -1)} 00:00`, `${addDays(ws, 7)} 00:00`);
  const mins = new Map(); let count = 0; const cutShifts = [];
  for (const s of shifts) {
    let a = minuteOf(ws, s.start_local); let b = minuteOf(ws, s.end_local);
    if (a === null || b === null) continue;
    if (b <= a) b += 1440; // ends after midnight
    cutShifts.push({ id: s.id, userId: s.user_id, a, b });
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
  return { weekStart: ws, weekEnd: addDays(ws, 6), thisWeek: weekStartOf(today), weeks: WEEKS, from, to, shifts: count, personHours, typicalCents: typical, busiestCents: busiest, few, many, days,
    labor: laborForecast(ws, avg, { shifts: cutShifts, typical, busiest, count }) };
}

const r2 = (x) => Math.round(x * 100) / 100;
const dollars = (c) => (c / 100).toFixed(2);
const pctOf = (cents, sales) => (sales > 0 ? Math.round((cents / sales) * 1000) / 10 : null);

/** Prices scheduled shifts the way payroll pays them: hours past the weekly overtime line at time and a half, premium
 *  days on top. rows: [{ id, userId, name, rate, a, b, i }] in start order (a, b = minutes after the week starts, i = day);
 *  mods: Map id -> { a, b } for shifts shortened by a suggested cut. */
function priceShifts(rows, ws, prem, otAt, mods) {
  const days = Array.from({ length: 7 }, () => ({ minutes: 0, cents: 0 }));
  const weekMin = new Map(); const noRate = new Map(); const bonusSeen = new Set();
  let otMinutes = 0; let premiumCents = 0;
  for (const r of rows) {
    const t = (mods && mods.get(r.id)) || r;
    const m = t.b - t.a; const { i } = r; const day = addDays(ws, i);
    const before = weekMin.get(r.userId) || 0; weekMin.set(r.userId, before + m);
    const ot = Math.max(0, before + m - otAt * 60) - Math.max(0, before - otAt * 60);
    otMinutes += ot;
    let cents = 0;
    if (r.rate > 0) {
      cents = Math.round(((m - ot) * r.rate * 2 + ot * r.rate * 3) / 120);
      const pd = prem.get(day);
      if (pd && pd.kind === 'bonus') { const k = `${r.userId}|${day}`; if (!bonusSeen.has(k)) { bonusSeen.add(k); cents += Number(pd.bonus_cents) || 0; premiumCents += Number(pd.bonus_cents) || 0; } }
      else if (pd) { const p = Math.round((m * r.rate * (Number(pd.multiplier) - 1)) / 60); cents += p; premiumCents += p; }
    } else {
      const x = noRate.get(r.userId) || { userId: r.userId, name: r.name, minutes: 0 }; x.minutes += m; noRate.set(r.userId, x);
    }
    days[i].minutes += m; days[i].cents += cents;
  }
  return { days, otMinutes, premiumCents, noRate };
}

/** Labor forecast for the week: scheduled hours x each person's pay rate, priced the way payroll pays it (hours past the
 *  weekly overtime line at time and a half, premium days on top), against the usual sales for each day. People with no
 *  pay rate count in the hours but not the cost, and are listed so the owner knows the cost is short. Days over the
 *  labor target get suggested cuts (see laborCuts). */
function laborForecast(ws, avg, staffing) {
  const s = getSettings();
  const target = Number(s.labor_target_pct) || 25; const otAt = Number(s.ot_weekly_hours) || 40;
  const prem = new Map(db.prepare('SELECT * FROM premium_days WHERE day >= ? AND day <= ?').all(ws, addDays(ws, 6)).map((p) => [p.day, p]));
  const rows = [];
  for (const r of db.prepare('SELECT s.id, s.user_id, s.start_local, s.end_local, u.name, u.hourly_cents FROM schedule s JOIN users u ON u.id = s.user_id WHERE s.start_local >= ? AND s.start_local < ? ORDER BY s.start_local, s.id')
    .all(`${ws} 00:00`, `${addDays(ws, 7)} 00:00`)) {
    const a = minuteOf(ws, r.start_local); let b = minuteOf(ws, r.end_local);
    if (a === null || b === null) continue;
    if (b <= a) b += 1440; // ends after midnight
    const i = Math.floor(a / 1440);
    if (i < 0 || i > 6) continue;
    rows.push({ id: r.id, userId: r.user_id, name: r.name, rate: Number(r.hourly_cents) || 0, a, b, i });
  }
  const { days, otMinutes, premiumCents, noRate } = priceShifts(rows, ws, prem, otAt, null);
  let minutes = 0; let cents = 0; let sales = 0;
  const out = days.map((d, i) => {
    const date = addDays(ws, i); const wd = dowOf(date);
    const salesCents = avg[wd].reduce((x, c) => x + c, 0);
    minutes += d.minutes; cents += d.cents; sales += salesCents;
    const pct = pctOf(d.cents, salesCents);
    return { date, wd, name: WD[wd], hours: r2(d.minutes / 60), laborCents: d.cents, salesCents, pct, over: pct !== null && pct > target, cuts: [], afterPct: pct, stillOverCents: 0 };
  });
  laborCuts(ws, avg, out, rows, (mods) => priceShifts(rows, ws, prem, otAt, mods).days.map((d) => d.cents), target, staffing);
  const pct = pctOf(cents, sales);
  return { targetPct: target, overtimeAfter: otAt, days: out,
    week: { hours: r2(minutes / 60), laborCents: cents, salesCents: sales, pct, over: pct !== null && pct > target, overtimeHours: r2(otMinutes / 60), premiumCents },
    noRate: [...noRate.values()].map((x) => ({ userId: x.userId, name: x.name, hours: r2(x.minutes / 60) })) };
}

/** "8:30 pm", "10 pm", "12 am" for minutes after the week starts. */
const clock12 = (min) => { const m = ((min % 1440) + 1440) % 1440; const h = Math.floor(m / 60); const mm = m % 60; return `${h % 12 === 0 ? 12 : h % 12}${mm ? `:${String(mm).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`; };
/** 'YYYY-MM-DD HH:MM' for minutes after the week starts. */
const stampOf = (ws, min) => `${addDays(ws, Math.floor(min / 1440))} ${String(Math.floor((min % 1440) / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const CUT_STEP = 30; const CUT_MIN_SHIFT = 180;

/** "Cut here" suggestions for each day whose labor % is over the target: shorten scheduled shifts 30 minutes at a time
 *  (end earlier or start later), taking first the hours that have more people than sales, then the hours with the
 *  lowest usual sales per person, never leaving an hour with too few people and never cutting a shift under 3 hours,
 *  until the day is back at the target or no safe cut is left. Cuts on earlier days stay in place for later days. */
function laborCuts(ws, avg, days, rows, dayCosts, target, { shifts, typical, busiest, count }) {
  if (!(typical > 0) || !(count > 0)) return;
  const centsAt = (k) => avg[dowOf(addDays(ws, Math.floor(k / 24)))][k % 24];
  const flagAt = (k, n) => {
    const cents = centsAt(k);
    if (cents > 0 && cents * 10 >= busiest && (n === 0 || cents * 2 > typical * 3 * n)) return 'few';
    if (n >= 2 && cents * 2 < typical * n) return 'many';
    return null;
  };
  // the same people-per-hour count as the schedule check (30 minutes or more in an hour counts)
  const peopleOf = (mods) => {
    const mins = new Map();
    for (const s of shifts) {
      const t = mods.get(s.id) || s;
      const a = Math.max(0, t.a); const b = Math.min(7 * 1440, t.b);
      if (!(a < b)) continue;
      const per = mins.get(s.userId) || new Map(); mins.set(s.userId, per);
      for (let k = Math.floor(a / 60); k * 60 < b; k += 1) per.set(k, (per.get(k) || 0) + Math.min(b, (k + 1) * 60) - Math.max(a, k * 60));
    }
    const people = Array(7 * 24).fill(0);
    for (const per of mins.values()) for (const [k, m] of per) if (m >= 30) people[k] += 1;
    return people;
  };
  const mods = new Map();
  days.forEach((day, i) => {
    if (!day.over) return;
    const sales = day.salesCents;
    const base = new Map(mods);
    let cost = dayCosts(mods)[i];
    const order = []; // schedule ids in the order they were first cut
    while (pctOf(cost, sales) > target) {
      const people = peopleOf(mods);
      let best = null;
      rows.forEach((r, idx) => {
        if (r.i !== i || !(r.rate > 0)) return;
        const t = mods.get(r.id) || r;
        if (t.b - t.a - CUT_STEP < CUT_MIN_SHIFT) return;
        for (const side of ['end', 'start']) {
          const next = side === 'end' ? { a: t.a, b: t.b - CUT_STEP } : { a: t.a + CUT_STEP, b: t.b };
          const trial = new Map(mods); trial.set(r.id, next);
          const after = peopleOf(trial);
          let safe = true;
          for (let k = 0; k < 7 * 24; k += 1) if (after[k] !== people[k] && flagAt(k, after[k]) === 'few') { safe = false; break; }
          if (!safe) continue;
          const k = Math.floor((side === 'end' ? t.b - CUT_STEP : t.a) / 60);
          const n = k < 7 * 24 ? people[k] : 0;
          const cand = { id: r.id, next, idx, side, many: k < 7 * 24 && flagAt(k, n) === 'many' ? 0 : 1, per: centsAt(k) / Math.max(1, n), saves: cost - dayCosts(trial)[i] };
          if (!best || cand.many < best.many || (cand.many === best.many && (cand.per < best.per || (cand.per === best.per && (cand.saves > best.saves || (cand.saves === best.saves && (cand.idx < best.idx))))))) best = cand;
        }
      });
      if (!best) break;
      mods.set(best.id, best.next);
      if (!order.includes(best.id)) order.push(best.id);
      cost = dayCosts(mods)[i];
    }
    // one suggestion per shift, in the order they were first cut; savings and labor % add up cut by cut
    const step = new Map(base);
    let before = dayCosts(step)[i];
    for (const id of order) {
      const r = rows.find((x) => x.id === id); const t = mods.get(id);
      step.set(id, t);
      const now = dayCosts(step)[i]; const pct = pctOf(now, sales);
      const was = base.get(id) || r;
      const first = String(r.name || '').split(' ')[0];
      const what = t.a === was.a ? `Cut ${first}'s ${day.name} shift to end at ${clock12(t.b)} instead of ${clock12(was.b)}`
        : t.b === was.b ? `Start ${first}'s ${day.name} shift at ${clock12(t.a)} instead of ${clock12(was.a)}`
          : `Cut ${first}'s ${day.name} shift to ${clock12(t.a)}–${clock12(t.b)} instead of ${clock12(was.a)}–${clock12(was.b)}`;
      day.cuts.push({ scheduleId: id, userId: r.userId, name: r.name, start: stampOf(ws, was.a), end: stampOf(ws, was.b), newStart: stampOf(ws, t.a), newEnd: stampOf(ws, t.b),
        minutes: (t.a - was.a) + (was.b - t.b), savesCents: before - now, pct, text: `${what}: saves $${dollars(before - now)}, labor ${pct}%` });
      before = now;
    }
    day.afterPct = pctOf(cost, sales);
    day.stillOverCents = day.afterPct !== null && day.afterPct > target ? Math.max(0, Math.round(cost - (sales * target) / 100)) : 0;
  });
}

/** "6–8 pm", "11 am–1 pm": the hours from h1 up to h2 (h2 may be 24). */
const hourRange = (h1, h2) => {
  const p = (h) => ({ n: h % 12 === 0 ? 12 : h % 12, ap: h % 24 < 12 ? 'am' : 'pm' });
  const a = p(h1); const b = p(h2);
  return a.ap === b.ap ? `${a.n}–${b.n} ${b.ap}` : `${a.n} ${a.ap}–${b.n} ${b.ap}`;
};

/** What to warn about before posting a week: runs of hours with too few people, and a labor forecast over target. */
export function scheduleWarnings(weekStart) { return scheduleWarningsFull(weekStart).warnings; }

/** The same warnings, plus (when the week's labor is over target) the suggested cuts for each day over target. */
export function scheduleWarningsFull(weekStart) {
  const c = scheduleCheck(weekStart); const out = [];
  for (const d of c.days) {
    let start = null; let prev = null;
    for (const f of d.flags.filter((x) => x.flag === 'few')) {
      if (start !== null && f.h === prev + 1) { prev = f.h; continue; }
      if (start !== null) out.push(`${d.name} ${hourRange(start, prev + 1)}: too few people`);
      start = f.h; prev = f.h;
    }
    if (start !== null) out.push(`${d.name} ${hourRange(start, prev + 1)}: too few people`);
  }
  const w = c.labor.week;
  if (w.over) out.push(`Labor forecast ${w.pct}% vs target ${c.labor.targetPct}%`);
  const cuts = w.over ? c.labor.days.flatMap((d) => d.cuts.map((x) => ({ day: d.date, dayName: d.name, scheduleId: x.scheduleId, name: x.name, newStart: x.newStart, newEnd: x.newEnd, savesCents: x.savesCents, text: x.text }))) : [];
  return { warnings: out, cuts };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "4–10 pm", "4–8:30 pm", "11 am–1 pm" for two 'HH:MM' times (used in the activity log for schedule edits). */
export function shiftRangeText(start, end) {
  const p = (hm) => { const h = Number(hm.slice(0, 2)); const m = Number(hm.slice(3, 5)); return { t: `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, '0')}` : ''}`, ap: h % 24 < 12 ? 'am' : 'pm' }; };
  const a = p(start); const b = p(end);
  // An end not after the start is the next morning: "6 pm–2 am (next day)".
  const nd = end.slice(0, 5) <= start.slice(0, 5) ? ' (next day)' : '';
  return (a.ap === b.ap && !nd ? `${a.t}–${b.t} ${b.ap}` : `${a.t} ${a.ap}–${b.t} ${b.ap}`) + nd;
}
/** 'YYYY-MM-DD' -> { wd: 'Monday', md: 'Dec 28' }. */
export const shiftDayText = (d) => ({ wd: WD[dowOf(d)], md: `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}` });

export function registerScheduleCheck({ staff, h }) {
  staff.get('/schedule-check', h.requireAuth('manager'), (req, res) => res.json(scheduleCheck(req.query.weekStart)));
}
