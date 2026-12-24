// Waste watch (lane C round 10): tells owners and managers once a week when waste runs high.
// What counts: the waste log (more.js, waste_log) for the last 7 days (today and the 6 days before it, in the business
// time zone), against sales over the same days: the very numbers the Waste log page shows by default. A rolling 7 days
// rather than "this week so far" so a Monday morning with one thrown-out tray and little sales yet does not set it off.
// The line is Settings' waste_alert_pct (default 3, 0 = off, 0 to 20, owner only). Over the line, owners and managers
// get one phone alert per payroll week (week starting on payroll_week_start; remembered in waste_alerts), naming the
// total, the percentage and the two items that cost the most with each one's main reason, e.g.
// "Waste is at 4.2% of sales in the last 7 days ($310): mostly Salmon ($120, expired) and Fries ($60, dropped)."
// While over the line it also shows in the Command Center's Needs you. Job "waste watch" every hour;
// GET /waste/watch shows the status, POST /waste/watch/check runs the check now.
import { db, getSettings, audit, registerSchema, localToday, localDateOf, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { dayBounds } from './ops.js';

registerSchema((db) => {
  db.exec('CREATE TABLE IF NOT EXISTS waste_alerts (week TEXT PRIMARY KEY, pct REAL NOT NULL, total_cents INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);');
});

const DAYS = 7;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** "$310" from 31000 cents; under $10 with cents ("$4.50"). */
export const wasteDollars = (c) => (c >= 1000 ? `$${Math.round(c / 100)}` : `$${(c / 100).toFixed(2)}`);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/** Waste against sales for the last 7 days, the line from Settings, and the alert text when it is over. */
export function wasteWatch() {
  const s = getSettings(); const today = localToday();
  const raw = Number(s.waste_alert_pct); const line = Number.isFinite(raw) && raw > 0 ? raw : 0;
  const ws0 = Number(s.payroll_week_start); const wsDow = Number.isInteger(ws0) && ws0 >= 0 && ws0 <= 6 ? ws0 : 1;
  const weekStart = addDays(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() - wsDow + 7) % 7));
  const from = addDays(today, -(DAYS - 1)); const since = dayBounds(from).start;
  const rows = db.prepare('SELECT name, reason, cost_cents FROM waste_log WHERE at >= ? ORDER BY id').all(since);
  const sales = db.prepare("SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND status <> 'void'").get(since).c;
  const total = rows.reduce((a, r) => a + r.cost_cents, 0);
  const items = new Map();
  for (const r of rows) {
    const x = items.get(r.name) || { name: r.name, cents: 0, reasons: new Map() }; items.set(r.name, x);
    x.cents += r.cost_cents; x.reasons.set(r.reason, (x.reasons.get(r.reason) || 0) + r.cost_cents);
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const top = [...items.values()].filter((x) => x.cents > 0).sort((a, b) => b.cents - a.cents || cmp(a.name, b.name)).slice(0, 2)
    .map((x) => ({ name: x.name, cents: x.cents, reason: [...x.reasons.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0][0] }));
  const pct = sales > 0 ? Math.round((total / sales) * 1000) / 10 : null;
  const over = line > 0 && sales > 0 && total > 0 && (total / sales) * 100 > line;
  let text = null;
  if (over) {
    const named = top.map((x) => `${x.name} (${wasteDollars(x.cents)}, ${x.reason})`);
    text = `Waste is at ${pct}% of sales in the last ${DAYS} days (${wasteDollars(total)})${named.length ? `: mostly ${named.join(' and ')}` : ''}.`;
  }
  const sent = db.prepare('SELECT at FROM waste_alerts WHERE week = ?').get(weekStart);
  return { alertPct: line, on: line > 0, days: DAYS, from, to: today, weekStart, totalCents: total, salesCents: sales, pct, over, top, text,
    alertedThisWeek: Boolean(sent), alertedAt: sent ? sent.at : null };
}

/** One phone alert per payroll week to owners and managers while waste is over the line. Returns 1 when it sent one. */
export function wasteSweep() {
  const v = wasteWatch();
  if (!v.over) return 0;
  const r = db.prepare('INSERT OR IGNORE INTO waste_alerts (week, pct, total_cents, text, at) VALUES (?,?,?,?,?)').run(v.weekStart, v.pct, v.totalCents, v.text, nowSql());
  if (!r.changes) return 0;
  audit(null, 'waste.alert', v.text, null);
  pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: waste is running high`, body: v.text, tag: `waste-${v.weekStart}`, url: '/waste' }).catch(() => {});
  return 1;
}

/* ---------- waste by person and by shift (lane C round 11) ----------
 * GET /waste/people?days=7|30|90 (managers and up; anything else means 30). For each person who logged waste in the
 * period (today and the days before it, business time zone, the same days the Waste log page shows): what it cost,
 * how many entries, their share of all waste logged, their top reasons and items, and the shifts (weekday and daypart,
 * the dayparts from menuplus.js: breakfast before 11, lunch 11-15, afternoon 15-17, dinner 17-22, late after 22) when
 * most of it was logged.
 * The fair measure is waste per hour worked: the person's waste cost divided by their clocked hours in the same days
 * (finished shifts that started in the period, minus breaks), against the team's (all waste logged by people divided by
 * all hours everyone worked). Someone who works twice the hours will log about twice the waste, so the plain total would
 * single out the busiest people. Someone is flagged only when their waste per hour is at least twice the team's and
 * they logged at least 3 times (the "stood out" rule of watchreports.js), so one bad night does not count. People with
 * no clock-in hours in the period get no per-hour figure and are never flagged. Logging waste honestly is good: the
 * page reads this as a training aid. */
const PEOPLE_DAYS = [7, 30, 90];
const PEOPLE_MIN_ENTRIES = 3;
const PARTS = [['breakfast', 0, 11], ['lunch', 11, 15], ['afternoon', 15, 17], ['dinner', 17, 22], ['late', 22, 24]];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hourFmt = new Map();
const localHourOf = (ts) => {
  const tz = currentTz();
  if (!hourFmt.has(tz)) hourFmt.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }));
  return Number(hourFmt.get(tz).format(new Date(`${ts.replace(' ', 'T')}Z`))) % 24;
};
const msOf = (ts) => Date.parse(`${String(ts).replace(' ', 'T')}Z`);
const cmpS = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const pct1 = (a, b) => (b > 0 ? Math.round((a * 1000) / b) / 10 : 0);
const hours1 = (secs) => Math.round(secs / 360) / 10;
const perHour = (cents, secs) => (secs > 0 ? Math.round((cents * 3600) / secs) : null);
/** Waste per hour always shows cents ("$12.00", "$3.24"). */
const hourDollars = (c) => '$' + (c / 100).toFixed(2);

export function wastePeople(daysQ) {
  const n = Number(daysQ); const days = PEOPLE_DAYS.includes(n) ? n : 30;
  const today = localToday(); const from = addDays(today, -(days - 1)); const since = dayBounds(from).start;
  const rows = db.prepare('SELECT w.user_id, w.name, w.reason, w.cost_cents, w.at, u.name user_name, u.role FROM waste_log w LEFT JOIN users u ON u.id = w.user_id WHERE w.at >= ? ORDER BY w.id').all(since);
  const shifts = db.prepare('SELECT user_id, clock_in, clock_out, break_minutes FROM shifts WHERE clock_in >= ? AND clock_out IS NOT NULL ORDER BY id').all(since);
  const secsBy = new Map(); let teamSecs = 0;
  for (const s of shifts) {
    const secs = Math.max(0, Math.round((msOf(s.clock_out) - msOf(s.clock_in)) / 1000) - Math.round((Number(s.break_minutes) || 0) * 60));
    if (!Number.isFinite(secs)) continue;
    teamSecs += secs; secsBy.set(s.user_id, (secsBy.get(s.user_id) || 0) + secs);
  }
  let total = 0; let count = 0; const unassigned = { cents: 0, count: 0 }; const people = new Map();
  const add = (m, key, mk, cents) => { const x = m.get(key) || mk(); m.set(key, x); x.cents += cents; x.count += 1; return x; };
  for (const r of rows) {
    total += r.cost_cents; count += 1;
    if (r.user_id === null || r.user_id === undefined) { unassigned.cents += r.cost_cents; unassigned.count += 1; continue; }
    const p = people.get(r.user_id) || { userId: r.user_id, name: r.user_name || 'Unknown', role: r.role || null, cents: 0, count: 0, reasons: new Map(), items: new Map(), shifts: new Map() };
    people.set(r.user_id, p); p.cents += r.cost_cents; p.count += 1;
    add(p.reasons, r.reason, () => ({ reason: r.reason, cents: 0, count: 0 }), r.cost_cents);
    const it = add(p.items, r.name, () => ({ name: r.name, cents: 0, count: 0, by: new Map() }), r.cost_cents);
    it.by.set(r.reason, (it.by.get(r.reason) || 0) + r.cost_cents);
    const day = localDateOf(r.at); const dw = new Date(`${day}T12:00:00Z`).getUTCDay();
    const pi = PARTS.findIndex(([, a, b]) => { const hr = localHourOf(r.at); return hr >= a && hr < b; });
    add(p.shifts, `${dw}-${pi}`, () => ({ dow: dw, part: pi, weekday: WEEKDAYS[dw], daypart: PARTS[pi][0], label: `${WEEKDAYS[dw]} ${PARTS[pi][0]}`, cents: 0, count: 0 }), r.cost_cents);
  }
  const all = [...people.values()];
  const teamCents = all.reduce((a, p) => a + p.cents, 0);
  const teamRate = perHour(teamCents, teamSecs);
  const list = all.map((p) => {
    const secs = secsBy.get(p.userId) || 0;
    const reasons = [...p.reasons.values()].sort((a, b) => b.cents - a.cents || b.count - a.count || cmpS(a.reason, b.reason)).slice(0, 3);
    const items = [...p.items.values()].sort((a, b) => b.cents - a.cents || b.count - a.count || cmpS(a.name, b.name)).slice(0, 3)
      .map((x) => ({ name: x.name, cents: x.cents, count: x.count, reason: [...x.by.entries()].sort((a, b) => b[1] - a[1] || cmpS(a[0], b[0]))[0][0] }));
    const shiftsTop = [...p.shifts.values()].sort((a, b) => b.cents - a.cents || b.count - a.count || a.dow - b.dow || a.part - b.part).slice(0, 3)
      .map(({ weekday, daypart, label, cents, count: c }) => ({ weekday, daypart, label, cents, count: c }));
    const rate = perHour(p.cents, secs);
    const flag = p.count >= PEOPLE_MIN_ENTRIES && secs > 0 && teamSecs > 0 && teamCents > 0 && p.cents / secs >= 2 * (teamCents / teamSecs);
    let text = `${p.name} logged ${wasteDollars(p.cents)} of waste in the last ${days} days (${p.count} ${p.count === 1 ? 'entry' : 'entries'}, ${pct1(p.cents, total)}% of all waste)`;
    if (items.length) text += `, mostly ${items[0].name} (${items[0].reason})`;
    text += `. Most of it was logged on ${shiftsTop[0].label} shifts.`;
    text += secs > 0 ? ` That is ${hourDollars(rate)} for every hour worked (${hours1(secs)} hours).` : ' No clock-in hours in these days, so there is no per-hour figure.';
    const flagText = flag ? `Worth a friendly check-in: ${hourDollars(rate)} per hour worked is at least twice the team's ${hourDollars(teamRate)}, over ${p.count} entries. It often points to a training need (storage, prep amounts, handling), not carelessness.` : null;
    return { userId: p.userId, name: p.name, role: p.role, totalCents: p.cents, count: p.count, sharePct: pct1(p.cents, total), hours: secs > 0 ? hours1(secs) : null, centsPerHour: rate,
      topReasons: reasons, topItems: items, shifts: shiftsTop, flag, text, flagText };
  }).sort((a, b) => b.totalCents - a.totalCents || cmpS(a.name, b.name) || a.userId - b.userId);
  return {
    days, from, to: today,
    team: { totalCents: total, count, peopleCents: teamCents, people: list.length, hours: hours1(teamSecs), centsPerHour: teamRate, flagged: list.filter((p) => p.flag).length },
    unassigned, people: list,
    measure: 'Waste per hour worked is the waste someone logged divided by the hours they clocked in these days. People who work more hours handle more food and will log more, so this is fairer than the plain total. Someone is only marked when their waste per hour is at least twice the team\'s and they logged at least 3 times.',
    note: 'Logging waste is a good habit: an honest log is how you find what to fix. Use this to spot where a little training or a change in prep or storage would help, not to blame anyone.',
  };
}

export function registerWasteWatch({ staff, h }) {
  const mgr = h.requireAuth('manager');
  h.wasteWatch = wasteWatch;
  staff.get('/waste/watch', mgr, (req, res) => res.json(wasteWatch()));
  staff.get('/waste/people', mgr, (req, res) => res.json(wastePeople(req.query.days)));
  staff.post('/waste/watch/check', mgr, (req, res) => {
    const sent = wasteSweep();
    if (sent) h.notifyStaff('waste');
    res.json({ sent, ...wasteWatch() });
  });
  every('waste watch', 60 * 60_000, () => forEachLocation(() => { if (wasteSweep()) h.notifyStaff('waste'); }).catch(() => {}));
}
