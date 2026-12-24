// Overtime heads-up (round 49): for everyone on the clock, when they will cross the weekly overtime line
// (settings ot_weekly_hours, the week starting on payroll_week_start, hours counted the way the time clock counts them).
//  - With a scheduled shift today that ends later than now: if working to that end takes them over the line, when they
//    cross it, how many overtime hours that is and what those hours cost (time and a half of their hourly rate, the way
//    payroll pays them: what sending them home before the line would save).
//  - With no scheduled end still ahead (no shift today, or they are past its end): only once they are within 1 hour of
//    the line, with the cost of each overtime hour.
//  - Already over the line: shown as "in overtime".
//  - An approved overtime request (frontline.js, ot_requests) for today that covers all the overtime hours means a
//    manager already said yes: no phone alert and nothing in Needs you, but it stays on the list marked pre-approved.
//    A request for fewer hours than the projection does not cover it; the alert says how many hours were approved.
// Managers and owners get one phone alert per person per week (labor_alerts key and tag `ot:<userId>:<week start>`,
// the same key the old "overtime soon" alert in back.js used, which this replaces), only while Settings' overtime
// alerts (ot_alerts) are on. Job "overtime heads-up" every 15 minutes; POST /overtime-heads-up/check runs it now.
import { db, getSettings, payWeekStartDow, audit, localToday, forEachLocation, currentTz } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { dayBounds } from './ops.js';

const ms = (sql) => Date.parse(`${sql.replace(' ', 'T')}Z`);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const r2 = (x) => Math.round(x * 100) / 100;
const r1 = (x) => Math.round(x * 10) / 10;
const NEAR_HOURS = 1;
/** "7:30 pm" from "19:30" */
export const clock12 = (hm) => { const [h, m] = hm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
/** "7 pm" or "7:30 pm" (no ":00") */
const clockShort = (hm) => clock12(hm).replace(':00 ', ' ');
/** Local 'YYYY-MM-DD HH:MM' of a moment in the business timezone. */
function localStamp(t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
/** Milliseconds of a local 'YYYY-MM-DD HH:MM' (the day's offset taken at noon, like dayBounds). */
const localMs = (stamp) => ms(dayBounds(stamp.slice(0, 10)).start) + (Number(stamp.slice(11, 13)) * 60 + Number(stamp.slice(14, 16))) * 60000;
const dollarsAbout = (c) => `$${Math.round(c / 100)}`;
const hoursText = (h) => `${r1(h)} ${r1(h) === 1 ? 'hour' : 'hours'}`;
const otText = (h) => `${r1(h)} overtime ${r1(h) === 1 ? 'hour' : 'hours'}`;

/** Everyone on the clock who will cross (or has crossed) the overtime line, soonest first. */
export function overtimeHeadsUp() {
  const s = getSettings(); const today = localToday(); const now = Date.now();
  const ot = Number(s.ot_weekly_hours) || 40;
  const startDow = payWeekStartDow(s);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  const weekStart = addDays(today, -((dow - startDow + 7) % 7));
  const a = dayBounds(weekStart).start;
  const open = db.prepare('SELECT DISTINCT s.user_id, u.name, u.role, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL ORDER BY s.user_id').all();
  const out = [];
  for (const p of open) {
    const rows = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND (clock_out IS NULL OR clock_out >= ?) ORDER BY clock_in').all(p.user_id, a);
    let week = 0;
    for (const x of rows) {
      const from = ms(x.clock_in < a ? a : x.clock_in); const to = x.clock_out ? ms(x.clock_out) : now;
      const brk = (x.break_minutes || 0) + (x.break_started ? Math.max(0, (now - ms(x.break_started)) / 60000) : 0);
      week += Math.max(0, Math.max(0, to - from) / 3600000 - brk / 60);
    }
    // Today's shifts and yesterday's: after midnight, a 6 pm to 2 am shift started yesterday. A shift whose end
    // is not after its start ends the next morning.
    const ends = db.prepare('SELECT start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ?').all(p.user_id, addDays(today, -1), today)
      .filter((x) => x.end_local).map((x) => (x.end_local.slice(11, 16) <= x.start_local.slice(11, 16) ? `${addDays(x.start_local.slice(0, 10), 1)} ${x.end_local.slice(11, 16)}` : x.end_local)).sort();
    const endMs = ends.length ? localMs(ends[ends.length - 1]) : null;
    const ahead = endMs !== null && endMs > now;
    const already = week >= ot;
    const rate = p.hourly_cents || 0;
    let basis; let otHours = null;
    if (ahead) {
      const projected = week + (endMs - now) / 3600000;
      if (!already && projected <= ot) continue;
      basis = 'schedule'; otHours = r2(projected - ot);
    } else {
      if (!already && ot - week > NEAR_HOURS) continue;
      basis = 'near';
    }
    const crossMs = Math.round((now + (ot - week) * 3600000) / 60000) * 60000;
    const cross = localStamp(crossMs);
    const pre = db.prepare("SELECT r.hours, d.name decided_name FROM ot_requests r LEFT JOIN users d ON d.id = r.decided_by WHERE r.user_id = ? AND r.day = ? AND r.status = 'approved' ORDER BY r.id DESC LIMIT 1").get(p.user_id, today);
    const approvedHours = pre ? pre.hours : null;
    const covered = Boolean(pre) && (otHours === null || approvedHours >= otHours - 0.005);
    const first = p.name.split(' ')[0];
    const endHM = ahead ? localStamp(endMs).slice(11) : null;
    const crossText = `${clock12(cross.slice(11))}${cross.slice(0, 10) > today ? ' tomorrow' : ''}`;
    const payCents = otHours === null ? null : Math.round(otHours * rate * 1.5);
    const hourCents = Math.round(rate * 1.5);
    let text;
    if (already) {
      text = `${first} is already in overtime: ${hoursText(week)} this week (overtime starts at ${ot}).`;
      if (basis === 'schedule') text += ` Working to their ${clockShort(endHM)} end makes it ${otText(otHours)}${rate ? `, about ${dollarsAbout(payCents)} extra` : ''}.`;
      else if (rate) text += ` Each overtime hour costs about ${dollarsAbout(hourCents)}.`;
    } else if (basis === 'schedule') {
      text = `${first} will go into overtime at ${crossText} if they work to their ${clockShort(endHM)} end: ${otText(otHours)}${rate ? `, about ${dollarsAbout(payCents)} extra` : ''}.`;
    } else {
      text = `${first} will go into overtime at ${crossText} if they keep working${endMs !== null ? ' (their scheduled shift has ended)' : ' (no scheduled end today)'}.`;
      if (rate) text += ` Each overtime hour costs about ${dollarsAbout(hourCents)}.`;
    }
    text += pre ? (covered ? ` Pre-approved: yes, by ${pre.decided_name || 'a manager'}.` : ` Pre-approved: only ${r1(approvedHours)} of the ${r1(otHours)} hours.`) : ' Pre-approved: no.';
    out.push({ userId: p.user_id, name: p.name, role: p.role, weekHours: r2(week), overtimeAt: ot, already, basis, scheduledEnd: endHM, crossAt: already ? null : cross, crossLabel: already ? null : crossText,
      overtimeHours: otHours, rateCents: rate, overtimePayCents: payCents, perHourCents: rate ? hourCents : null,
      preApproved: Boolean(pre), approvedHours, approvedBy: pre ? pre.decided_name || null : null, covered, alertKey: `ot:${p.user_id}:${weekStart}`, text });
  }
  out.sort((x, y) => (x.already === y.already ? 0 : x.already ? -1 : 1) || String(x.crossAt || '').localeCompare(String(y.crossAt || '')) || x.userId - y.userId);
  return { weekStart, overtimeAt: ot, alertsOn: s.ot_alerts === '1', people: out };
}

/** One phone alert per person per week to managers and owners for anyone not already approved. Returns how many went out. */
export function overtimeSweep() {
  const v = overtimeHeadsUp();
  if (!v.alertsOn) return 0;
  const biz = getSettings().business_name; let n = 0;
  for (const p of v.people) {
    if (p.covered) continue;
    const r = db.prepare('INSERT OR IGNORE INTO labor_alerts (key) VALUES (?)').run(p.alertKey);
    if (!r.changes) continue;
    n += 1;
    audit(null, 'overtime.heads_up', p.text, null);
    pushToUsers(['manager', 'owner'], { title: `${biz}: overtime coming up`, body: p.text, tag: `ot:${p.userId}:${v.weekStart}`, url: '/shifts' }).catch(() => {});
  }
  return n;
}

export function registerOtHeads({ staff, h }) {
  const mgr = h.requireAuth('manager');
  h.overtimeHeadsUp = overtimeHeadsUp;
  const view = () => {
    const v = overtimeHeadsUp();
    const sent = new Set(v.people.length ? db.prepare(`SELECT key FROM labor_alerts WHERE key IN (${v.people.map(() => '?').join(',')})`).all(...v.people.map((p) => p.alertKey)).map((r) => r.key) : []);
    return { ...v, people: v.people.map(({ alertKey, ...p }) => ({ ...p, alerted: sent.has(alertKey) })) };
  };
  staff.get('/overtime-heads-up', mgr, (req, res) => res.json(view()));
  staff.post('/overtime-heads-up/check', mgr, (req, res) => {
    const sent = overtimeSweep();
    if (sent) h.notifyStaff('shifts');
    res.json({ sent, ...view() });
  });
  every('overtime heads-up', 15 * 60_000, () => forEachLocation(() => { if (overtimeSweep()) h.notifyStaff('shifts'); }).catch(() => {}));
}
