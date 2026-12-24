// Tips per hour worked (on the Tips page, managers and owners). Over the last N weeks (default 4, 1 to 12) up to today:
// - per person: tips, hours worked and tips per hour;
// - by weekday: the team's tips per hour on each weekday (all the tips of those days / all the hours worked on them).
// Which tips count for a person:
// - tip pool on (tip_pool_enabled): their share of the pool, worked out exactly like a tip payout for the same dates
//   (h.tipPool in team.js: hours worked x tip points; managers only when tip_pool_managers is on). By weekday uses each
//   day's pool: that day's tips / the pool's hours that day.
// - tip pool off: the tips on the paid orders they took (orders.created_by). Hours are from clock-ins minus breaks, for
//   everyone. Tips on orders nobody on the team took (online orders, kiosk) are shown apart as "not linked".
// There is no staff view of tips in the app, so this is managers and owners only.
import { db, getSettings, localToday } from './db.js';
import { dayBounds } from './ops.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const ms = (ts) => Date.parse(`${ts.replace(' ', 'T')}Z`);
const r2 = (x) => Math.round(x * 100) / 100;
const per = (cents, hours) => (hours > 0 ? Math.round(cents / hours) : null);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Hours worked per person between two UTC stamps (shifts clipped to the window, minus breaks), like the tip pool. */
function hoursIn(a, z) {
  const now = nowSql(); const by = new Map();
  for (const r of db.prepare('SELECT s.user_id, s.clock_in, s.clock_out, s.break_minutes, u.name, u.role FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in < ? AND COALESCE(s.clock_out, ?) > ? ORDER BY s.id').all(z, now, a)) {
    const st = r.clock_in < a ? a : r.clock_in; const en = (r.clock_out || now) > z ? z : (r.clock_out || now);
    const hrs = Math.max(0, (ms(en) - ms(st)) / 3600000 - (r.break_minutes || 0) / 60);
    const p = by.get(r.user_id) || { userId: r.user_id, name: r.name, role: r.role, hours: 0 };
    p.hours += hrs; by.set(r.user_id, p);
  }
  return by;
}
/** Tips on paid orders between two UTC stamps, by who took the order (key null: nobody on the team). */
function tipsIn(a, z) {
  const by = new Map();
  for (const r of db.prepare("SELECT o.created_by u, u.name, u.role, SUM(o.tip_cents) c FROM orders o LEFT JOIN users u ON u.id = o.created_by WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND o.tip_cents > 0 GROUP BY o.created_by, u.name, u.role ORDER BY o.created_by").all(a, z)) {
    const k = r.name === null ? null : r.u;
    const p = by.get(k) || { userId: k, name: r.name, role: r.role, cents: 0 };
    p.cents += r.c; by.set(k, p);
  }
  return by;
}

export function tipsPerHour(weeks, tipPool) {
  const s = getSettings(); const pooled = s.tip_pool_enabled === '1';
  const to = localToday(); const from = addDays(to, -(weeks * 7 - 1));
  const a = dayBounds(from).start; const z = dayBounds(to).end;
  let people; let unlinkedCents = 0;
  if (pooled) {
    people = tipPool(from, to).people.map((p) => ({ userId: p.userId, name: p.name, role: p.role, hours: p.hours, tipsCents: p.cents, perHourCents: per(p.cents, p.hours) }));
  } else {
    const hrs = hoursIn(a, z); const tips = tipsIn(a, z);
    const by = new Map();
    for (const p of hrs.values()) by.set(p.userId, { userId: p.userId, name: p.name, role: p.role, hours: r2(p.hours), tipsCents: 0 });
    for (const t of tips.values()) {
      if (t.userId === null) { unlinkedCents += t.cents; continue; }
      const p = by.get(t.userId) || { userId: t.userId, name: t.name, role: t.role, hours: 0, tipsCents: 0 };
      p.tipsCents += t.cents; by.set(t.userId, p);
    }
    people = [...by.values()].filter((p) => p.hours > 0.01 || p.tipsCents > 0).map((p) => ({ ...p, perHourCents: per(p.tipsCents, p.hours) }));
  }
  people.sort((x, y) => (y.perHourCents ?? -1) - (x.perHourCents ?? -1) || cmp(x.name, y.name));
  const week = DAYS.map((d) => ({ weekday: d, days: 0, hours: 0, tipsCents: 0 }));
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const w = week[new Date(`${d}T12:00:00Z`).getUTCDay()]; w.days += 1;
    if (pooled) {
      const p = tipPool(d, d);
      w.tipsCents += p.tipsCents; for (const x of p.people) w.hours += x.hours;
    } else {
      const b = dayBounds(d);
      for (const x of hoursIn(b.start, b.end).values()) w.hours += x.hours;
      for (const x of tipsIn(b.start, b.end).values()) if (x.userId !== null) w.tipsCents += x.cents;
    }
  }
  const weekdays = [1, 2, 3, 4, 5, 6, 0].map((i) => week[i]).map((w) => ({ ...w, hours: r2(w.hours), perHourCents: per(w.tipsCents, r2(w.hours)) }));
  const hours = r2(people.reduce((x, p) => x + p.hours, 0)); const tipsCents = people.reduce((x, p) => x + p.tipsCents, 0);
  return { weeks, from, to, pooled, includeManagers: s.tip_pool_managers === '1', people, totals: { hours, tipsCents, perHourCents: per(tipsCents, hours) }, unlinkedCents, weekdays };
}

export function registerTipHours({ staff, h }) {
  const { requireAuth } = h;
  staff.get('/tips/per-hour', requireAuth('manager'), (req, res) => {
    const raw = req.query.weeks; const weeks = raw === undefined || raw === '' ? 4 : Number(raw);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 12) throw err('Pick between 1 and 12 weeks');
    res.json(tipsPerHour(weeks, (f, t) => h.tipPool(f, t)));
  });
}
