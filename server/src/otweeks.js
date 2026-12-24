// Overtime by person, week by week (managers and owners), and the extra sections of the weekly owner report.
//
// Overtime (GET /api/staff/overtime/weeks?weeks=1..12, default 4):
//  - Hours, overtime and pay come from payroll (back.js payroll(), the same rules as the payroll export): overtime is
//    the hours past ot_weekly_hours in a payroll week, paid at time and a half.
//  - Weeks start on payroll_week_start exactly the way payroll reads it (db.js payWeekStartDow: 0 = Sunday … 6 =
//    Saturday, Monday when unset), like the payroll export. The answer says which day was used (weekStartsOn).
//  - overtimeCostCents is the full time-and-a-half pay for the overtime hours (payroll's overtimePayCents);
//    extraCents is only the extra half on top of the normal rate. The share of labor is overtimeCostCents against
//    labor cost (regular + overtime + premium-day pay, no tips, like Labor by location).
//  - Approved ahead: approved overtime requests (ot_requests, status 'approved', used at clock-in or not) for days in
//    the same week. Their hours against the overtime worked: fully (at least as many), partly (some) or not (none).
//  - The current week is the week so far.
//
// Weekly owner report extras (owner.js weeklyReport adds these, each null when there is nothing to say):
//  - overtime: overtimeRange() for the report's week.
//  - watch: people who stood out for voids, refunds or comps that week (the staff watch rule from watchreports.js:
//    at least twice the team's share of sales and at least 3 times).
//  - menuMix: the top 3 dishes that gained and lost share of sales, that week against the week before (menumix.js
//    with a 7-day period instead of this month or the last 4 weeks).
//  - locations: labor % at each location an owner of this location runs (2 or more), that week (loclabor.js).
import { db, getSettings, payWeekStartDow, localToday, runIn, allSlugs, currentSlug } from './db.js';
import { ROLE_RANK } from './security.js';
import { payroll } from './back.js';
import { staffWatch } from './watchreports.js';
import { menuMix } from './menumix.js';
import { laborPeriod } from './loclabor.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const r2 = (x) => Math.round(x * 100) / 100;
const pctOf = (part, whole) => (whole > 0 ? Math.round((part * 1000) / whole) / 10 : null);
const strCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const qInt = (v, def, lo, hi) => { const n = Number(v); if (!Number.isFinite(n) || n === 0) return def; return Math.min(hi, Math.max(lo, Math.floor(n))); };
const fmt = (c) => `$${(c / 100).toFixed(2)}`;

/** Overtime per person between two local days (inclusive), with team totals. */
export function overtimeRange(from, to) {
  const p = payroll(from, to);
  const asked = new Map(db.prepare("SELECT user_id, SUM(hours) h FROM ot_requests WHERE status = 'approved' AND day BETWEEN ? AND ? GROUP BY user_id")
    .all(from, to).map((r) => [r.user_id, r.h]));
  let labor = 0;
  for (const x of p.people) labor += x.regularPayCents + x.overtimePayCents + x.premiumPayCents;
  const people = p.people.filter((x) => x.overtime > 0).map((x) => {
    const approved = r2(asked.get(x.userId) || 0);
    return { userId: x.userId, name: x.name, role: x.role, rateCents: x.rateCents, hours: r2(x.regular + x.overtime), overtime: x.overtime,
      overtimeCostCents: x.overtimePayCents, extraCents: Math.round(x.overtime * x.rateCents * 0.5), approvedHours: approved,
      covered: approved >= x.overtime ? 'fully' : approved > 0 ? 'partly' : 'not' };
  }).sort((a, b) => b.overtime - a.overtime || strCmp(a.name, b.name) || a.userId - b.userId);
  const team = { people: people.length, overtime: 0, overtimeCostCents: 0, extraCents: 0, laborCents: labor, overtimePct: null, fully: 0, partly: 0, not: 0 };
  for (const x of people) {
    team.overtime = r2(team.overtime + x.overtime); team.overtimeCostCents += x.overtimeCostCents; team.extraCents += x.extraCents; team[x.covered] += 1;
  }
  team.overtimePct = pctOf(team.overtimeCostCents, labor);
  return { from, to, overtimeAfter: p.overtimeAfter, people, team };
}

export function overtimeWeeks(n) {
  const t = localToday();
  const startDow = payWeekStartDow(); // the same reading as payroll, so overtime lands in the same weeks
  const dow = new Date(`${t}T12:00:00Z`).getUTCDay();
  const cur = addDays(t, -((dow - startDow + 7) % 7));
  const weeks = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const start = addDays(cur, -7 * i); const end = addDays(start, 6); const to = end < t ? end : t;
    const r = overtimeRange(start, to);
    weeks.push({ start, end, to, partial: end > t, people: r.people, team: r.team });
  }
  const all = overtimeRange(weeks[0].start, t);
  for (const p of all.people) {
    p.byWeek = weeks.map((w) => {
      const x = w.people.find((y) => y.userId === p.userId);
      return { start: w.start, overtime: x ? x.overtime : 0, overtimeCostCents: x ? x.overtimeCostCents : 0, covered: x ? x.covered : null };
    });
  }
  return { weeks: n, weekStartsOn: startDow, overtimeAfter: all.overtimeAfter, from: weeks[0].start, to: t, period: { people: all.people, team: all.team }, byWeek: weeks.reverse() };
}

/* ---------- weekly owner report extras ---------- */
const WATCH_KINDS = ['void', 'refund', 'comp'];
const WATCH_WORDS = { void: 'voids', refund: 'refunds', comp: 'comps' };

function watchWeek(from, to) {
  const { people } = staffWatch(from, to);
  const list = people.filter((p) => WATCH_KINDS.some((k) => p[k].flag)).map((p) => ({
    userId: p.userId, name: p.name, flagged: WATCH_KINDS.filter((k) => p[k].flag),
    void: p.void.count, refund: p.refund.count, comp: p.comp.count, cents: p.void.cents + p.refund.cents + p.comp.cents,
  })).sort((a, b) => b.flagged.length - a.flagged.length || b.cents - a.cents || strCmp(a.name, b.name) || a.userId - b.userId);
  return list.length ? { people: list } : null;
}

function menuWeek(from, to) {
  const m = menuMix('week', { period: 'week', current: { from, to, label: 'That week' }, previous: { from: addDays(from, -7), to: addDays(from, -1), label: 'The week before' } });
  const pick = (x) => ({ itemId: x.itemId, name: x.name, qty: x.qty, prevQty: x.prevQty, moneyShare: x.moneyShare, prevMoneyShare: x.prevMoneyShare, moneyPoints: x.moneyPoints });
  const gainers = m.gainers.slice(0, 3).map(pick); const losers = m.losers.slice(0, 3).map(pick);
  return gainers.length || losers.length ? { gainers, losers } : null;
}

function locationsWeek(from, to) {
  const keys = db.prepare("SELECT DISTINCT hub_key FROM users WHERE role = 'owner' AND active = 1 AND hub_key IS NOT NULL AND hub_key <> ''").all().map((r) => r.hub_key);
  if (!keys.length) return null;
  const here = currentSlug();
  const list = [];
  for (const slug of allSlugs()) {
    const row = runIn(slug, () => {
      const users = db.prepare(`SELECT role FROM users WHERE active = 1 AND hub_key IN (${keys.map(() => '?').join(',')})`).all(...keys);
      if (!users.some((u) => ROLE_RANK[u.role] >= ROLE_RANK.manager)) return null;
      const s = getSettings(); const target = Number(s.labor_target_pct) || 25;
      const p = laborPeriod(from, to, target);
      return { slug, name: s.business_name, current: slug === here, targetPct: target, salesCents: p.salesCents, laborCents: p.laborCents, pct: p.pct, overBy: p.overBy, over: p.over };
    });
    if (row) list.push(row);
  }
  if (list.length < 2) return null;
  list.sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0) || strCmp(a.name, b.name) || strCmp(a.slug, b.slug));
  return list;
}

/** The extra sections for the weekly owner report of the week from..to. */
export function reportExtras(from, to) {
  const ot = overtimeRange(from, to);
  return { overtime: ot.team.people ? ot : null, watch: watchWeek(from, to), menuMix: menuWeek(from, to), locations: locationsWeek(from, to) };
}

const COVER = { fully: 'approved ahead', partly: 'partly approved ahead', not: 'not approved ahead' };
const points = (d) => { const a = Math.abs(d); return `${d > 0 ? '+' : '-'}${a} point${a === 1 ? '' : 's'}`; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** The lines the extras add to the report text (none when there is nothing to say). */
export function extrasText(r) {
  const lines = [];
  if (r.overtime) {
    const t = r.overtime.team;
    lines.push(`Overtime: ${plural(t.overtime, 'hour', 'hours')} for ${plural(t.people, 'person', 'people')}, ${fmt(t.overtimeCostCents)} at time and a half${t.overtimePct !== null ? ` (${t.overtimePct}% of labor cost)` : ''}. `
      + `${r.overtime.people.map((p) => `${p.name} ${p.overtime} h, ${COVER[p.covered]}`).join('; ')}.`);
  }
  if (r.watch) {
    lines.push(`Voids, refunds and comps: ${plural(r.watch.people.length, 'person', 'people')} stood out (${r.watch.people.map((p) => `${p.name}: ${p.flagged.map((k) => WATCH_WORDS[k]).join(', ')}`).join('; ')}). See Staff watch.`);
  }
  if (r.menuMix) {
    const part = (label, l) => (l.length ? `${label} ${l.map((x) => `${x.name} ${points(x.moneyPoints)}`).join(', ')}` : '');
    lines.push(`Menu mix vs the week before (share of sales): ${[part('up:', r.menuMix.gainers), part('down:', r.menuMix.losers)].filter(Boolean).join('; ')}.`);
  }
  if (r.locations) {
    lines.push(`Labor by location: ${r.locations.map((l) => (l.pct === null ? `${l.name} no sales`
      : l.overBy > 0 ? `${l.name} ${l.pct}% (${plural(l.overBy, 'point', 'points')} over its ${l.targetPct}% target)` : `${l.name} ${l.pct}% (target ${l.targetPct}%)`)).join(', ')}.`);
  }
  return lines;
}

export function registerOtWeeks({ staff, h }) {
  // Overtime by person, week by week (?weeks=1..12, default 4).
  staff.get('/overtime/weeks', h.requireAuth('manager'), (req, res) => res.json(overtimeWeeks(qInt(req.query.weeks, 4, 1, 12))));
}
