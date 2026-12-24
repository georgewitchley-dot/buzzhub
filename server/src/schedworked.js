// Scheduled vs worked hours, per person, for one pay week (last week unless ?week=YYYY-MM-DD picks another; weeks
// start on the payroll week start). Worked hours and pay come from payroll() so they match the payroll and labor
// screens exactly (overtime past the weekly line at time and a half). Scheduled hours are priced the same way.
// For each person: missed shifts (scheduled and over, never clocked in), shifts worked with nothing on the schedule,
// late clock-ins (more than 5 minutes after the start, like the time clock's own "late" note) and early clock-outs
// (more than 15 minutes before the end). A shift whose end is not after its start ends the next morning.
import { db, getSettings, localToday, currentTz } from './db.js';
import { dayBounds } from './ops.js';
import { payroll } from './back.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const validDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && addDays(d, 0) === d;
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const LATE_MIN = 5; const EARLY_MIN = 15;

/** The week start day exactly as payroll() reads it, so overtime lands in the same weeks. */
const payWeekStartDow = (s) => Number(s.payroll_week_start) || 1;
const weekStartOf = (d, startDow) => addDays(d, -((new Date(`${d}T12:00:00Z`).getUTCDay() - startDow + 7) % 7));
/** Local 'YYYY-MM-DD HH:MM' of a stored UTC 'YYYY-MM-DD HH:MM:SS' (or of now). */
function localOf(ts) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(ts ? new Date(`${ts.replace(' ', 'T')}Z`) : new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const minOf = (stamp) => Date.parse(`${stamp.replace(' ', 'T')}:00Z`) / 60000;
/** A scheduled shift's local start and end; an end not after the start is the next morning. */
const spanOf = (r) => {
  const st = r.start_local.slice(0, 16); const day = st.slice(0, 10); const sh = st.slice(11, 16); const eh = r.end_local.slice(11, 16);
  return [st, `${eh <= sh ? addDays(day, 1) : day} ${eh}`];
};
const hoursText = (h) => `${r1(h)} ${r1(h) === 1 ? 'hour' : 'hours'}`;
const about = (c) => `$${Math.round(Math.abs(c) / 100)}`;
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
const shiftsText = (n) => `${n} ${n === 1 ? 'shift' : 'shifts'}`;

function line(who, x) {
  const d = r1(x.diffHours);
  const money = x.diffCents !== 0 ? `, about ${about(x.diffCents)} ${x.diffCents > 0 ? 'more' : 'less'}` : '';
  let out = d > 0 ? `${who} worked ${hoursText(d)} more than scheduled${money}.`
    : d < 0 ? `${who} worked ${hoursText(-d)} less than scheduled${money}.`
      : `${who} worked about what was scheduled.`;
  const extra = [];
  if (x.missed) extra.push(`missed ${shiftsText(x.missed)}`);
  if (x.unscheduled) extra.push(`${shiftsText(x.unscheduled)} not on the schedule`);
  if (x.late) extra.push(`late in ${times(x.late)}`);
  if (x.earlyOut) extra.push(`left early ${times(x.earlyOut)}`);
  if (extra.length) { const t = extra.join(', '); out += ` ${t[0].toUpperCase()}${t.slice(1)}.`; }
  return out;
}

export function scheduleVsWorked(week) {
  const s = getSettings(); const startDow = payWeekStartDow(s); const otAt = Number(s.ot_weekly_hours) || 40;
  const today = localToday(); const lastWs = addDays(weekStartOf(today, startDow), -7);
  const ws = validDay(week) ? weekStartOf(week, startDow) : lastWs; const we = addDays(ws, 6);
  const now = localOf(null);
  // from the day before: an overnight shift that started then still covers early punches on the first day
  const sched = db.prepare('SELECT s.id, s.user_id, s.start_local, s.end_local, u.name, u.hourly_cents FROM schedule s JOIN users u ON u.id = s.user_id WHERE substr(s.start_local,1,10) >= ? AND substr(s.start_local,1,10) <= ? ORDER BY s.start_local, s.id')
    .all(addDays(ws, -1), we).map((r) => { const [a, b] = spanOf(r); return { ...r, a, b, inWeek: r.start_local.slice(0, 10) >= ws }; });
  const punches = db.prepare('SELECT s.id, s.user_id, s.clock_in, s.clock_out, u.name, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in >= ? AND s.clock_in < ? ORDER BY s.clock_in, s.id')
    .all(dayBounds(ws).start, dayBounds(we).end).map((p) => ({ ...p, a: localOf(p.clock_in), b: p.clock_out ? localOf(p.clock_out) : now }));
  const pay = payroll(ws, we);
  const people = new Map();
  const person = (uid, name, rate) => {
    if (!people.has(uid)) people.set(uid, { userId: uid, name, rateCents: rate || 0, schedMin: 0, shifts: 0, missed: 0, unscheduled: 0, late: 0, earlyOut: 0 });
    return people.get(uid);
  };
  const overlaps = (r, p) => p.user_id === r.user_id && p.a < r.b && p.b > r.a;
  for (const r of sched.filter((x) => x.inWeek)) {
    const p = person(r.user_id, r.name, r.hourly_cents);
    p.schedMin += minOf(r.b) - minOf(r.a); p.shifts += 1;
    const hit = punches.filter((x) => overlaps(r, x));
    if (!hit.length) { if (r.b <= now) p.missed += 1; continue; }
    const firstIn = hit.reduce((m, x) => (x.a < m ? x.a : m), hit[0].a);
    if (minOf(firstIn) - minOf(r.a) > LATE_MIN) p.late += 1;
    if (hit.every((x) => x.clock_out)) { const lastOut = hit.reduce((m, x) => (x.b > m ? x.b : m), hit[0].b); if (minOf(r.b) - minOf(lastOut) > EARLY_MIN) p.earlyOut += 1; }
  }
  for (const x of punches) if (!sched.some((r) => overlaps(r, x))) person(x.user_id, x.name, x.hourly_cents).unscheduled += 1;
  for (const w of pay.people) person(w.userId, w.name, w.rateCents);
  const list = [...people.values()].map((p) => {
    const w = pay.people.find((x) => x.userId === p.userId);
    const schedH = r2(p.schedMin / 60);
    const reg = r2(Math.min(schedH, otAt)); const ot = r2(Math.max(0, schedH - otAt));
    const schedCents = Math.round(reg * p.rateCents) + Math.round(ot * p.rateCents * 1.5);
    const workedH = w ? r2(w.regular + w.overtime) : 0; const workedCents = w ? w.regularPayCents + w.overtimePayCents : 0;
    const x = { userId: p.userId, name: p.name, rateCents: p.rateCents, scheduledHours: schedH, workedHours: workedH, overtimeHours: w ? w.overtime : 0, diffHours: r2(workedH - schedH),
      scheduledCents: schedCents, workedCents, diffCents: workedCents - schedCents, shifts: p.shifts, missed: p.missed, unscheduled: p.unscheduled, late: p.late, earlyOut: p.earlyOut, stillOn: Boolean(w?.openShift) };
    return { ...x, line: line(p.name, x) };
  }).sort((a, b) => b.diffCents - a.diffCents || b.diffHours - a.diffHours || a.name.localeCompare(b.name));
  const sum = (k) => list.reduce((a, x) => a + x[k], 0);
  const totals = { scheduledHours: r2(sum('scheduledHours')), workedHours: r2(sum('workedHours')), diffHours: 0, scheduledCents: sum('scheduledCents'), workedCents: sum('workedCents'), diffCents: 0,
    shifts: sum('shifts'), missed: sum('missed'), unscheduled: sum('unscheduled'), late: sum('late'), earlyOut: sum('earlyOut') };
  totals.diffHours = r2(totals.workedHours - totals.scheduledHours); totals.diffCents = totals.workedCents - totals.scheduledCents;
  const when = ws === lastWs ? 'last week' : 'that week';
  const summary = !list.length ? `Nothing was scheduled or worked ${when}.` : line('The team', totals).replace('than scheduled', `than scheduled ${when}`).replace('what was scheduled', `what was scheduled ${when}`);
  return { weekStart: ws, weekEnd: we, lastWeek: ws === lastWs, prevWeek: addDays(ws, -7), nextWeek: addDays(ws, 7) <= weekStartOf(today, startDow) ? addDays(ws, 7) : null,
    overtimeAfter: otAt, currency: s.currency, lateAfterMinutes: LATE_MIN, earlyByMinutes: EARLY_MIN, people: list, totals: { ...totals, line: summary } };
}

export function registerSchedWorked({ staff, h }) {
  staff.get('/schedule-vs-worked', h.requireAuth('manager'), (req, res) => res.json(scheduleVsWorked(req.query.week)));
}
