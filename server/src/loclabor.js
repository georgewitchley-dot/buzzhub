// Labor % by location, side by side (owners with more than one location). For each location the owner manages:
// today, this week so far and last week: sales (after discounts, like the labor screen), labor cost (hours worked x
// pay rate, priced the way payroll pays it: overtime past the weekly line at time and a half, premium days on top),
// labor % and how far that is from the location's own labor target. Plus what the schedule says for the days left
// this week (the schedule check's forecast against usual sales). Worst first, with one plain sentence per location.
import crypto from 'node:crypto';
import { db, getSettings, localToday, runIn, allSlugs, currentSlug, payWeekStartDow } from './db.js';
import { ROLE_RANK } from './security.js';
import { dayBounds } from './ops.js';
import { payroll } from './back.js';
import { scheduleCheck } from './schedcheck.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const pctOf = (cents, sales) => (sales > 0 ? Math.round((cents / sales) * 1000) / 10 : null);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

/** Sales and labor for the days from..to (local dates) at the current location. */
export function laborPeriod(from, to, target) {
  const sales = db.prepare("SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at >= ? AND paid_at < ? AND status <> 'void'")
    .get(dayBounds(from).start, dayBounds(to).end).c;
  const p = payroll(from, to);
  const laborCents = p.people.reduce((a, x) => a + x.regularPayCents + x.overtimePayCents + x.premiumPayCents, 0);
  const pct = pctOf(laborCents, sales);
  return { from, to, salesCents: sales, laborCents, hours: p.totals.hours, overtimeHours: p.totals.overtime, pct,
    overBy: pct === null ? null : r1(pct - target), over: pct !== null && pct > target,
    noRate: p.people.filter((x) => !(x.rateCents > 0) && x.regular + x.overtime > 0).map((x) => x.name) };
}

const pts = (n) => `${n} point${n === 1 ? '' : 's'}`;
function weekLine(name, w) {
  if (w.pct === null) return w.laborCents > 0 ? `${name} has labor this week but no sales yet.` : `${name} has no sales or labor yet this week.`;
  if (w.overBy > 0) return `${name} is at ${w.pct}% labor this week, ${pts(w.overBy)} over its target.`;
  if (w.overBy < 0) return `${name} is at ${w.pct}% labor this week, ${pts(-w.overBy)} under its target.`;
  return `${name} is at ${w.pct}% labor this week, right on its target.`;
}

/**
 * A suggested labor target for the current location from its last 12 full pay weeks (weeks start on the payroll
 * week start day): the median labor % of the weeks with sales, rounded to a whole percent, with the range, how many
 * weeks were over / met the current target, a stretch target and one plain paragraph. Needs 4 weeks with sales.
 */
export function laborTargetSuggest() {
  const s = getSettings(); const target = Number(s.labor_target_pct) || 25; const today = localToday();
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); const ws = addDays(today, -((dow - payWeekStartDow(s) + 7) % 7));
  const weeks = [];
  for (let k = 12; k >= 1; k -= 1) {
    const from = addDays(ws, -7 * k); const p = laborPeriod(from, addDays(from, 6), target);
    weeks.push({ from: p.from, to: p.to, salesCents: p.salesCents, laborCents: p.laborCents, pct: p.pct });
  }
  const pcts = weeks.filter((w) => w.pct !== null).map((w) => w.pct);
  const n = pcts.length;
  const out = { targetPct: target, weeks, weeksWithSales: n, lowPct: null, highPct: null, suggestedPct: null, stretchPct: null, overWeeks: 0, metWeeks: 0, text: '' };
  if (n < 4) {
    out.text = n === 0 ? 'There are no sales in the last 12 weeks yet, so there is nothing to suggest a labor target from.'
      : `Only ${n} of the last 12 weeks had sales. After 4 weeks with sales, this suggests a labor target.`;
    return out;
  }
  const sorted = [...pcts].sort((a, b) => a - b);
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const clamp = (x) => Math.min(80, Math.max(5, x));
  const usual = clamp(Math.round(median)); const low = Math.round(sorted[0]); const high = Math.round(sorted[n - 1]);
  const stretch = clamp(Math.max(low, usual - 2));
  Object.assign(out, { lowPct: low, highPct: high, suggestedPct: usual, stretchPct: stretch < usual ? stretch : null,
    overWeeks: pcts.filter((x) => x > target).length, metWeeks: pcts.filter((x) => x <= target).length });
  const span = n === 12 ? 'Your last 12 weeks' : `The ${n} of your last 12 weeks with sales`;
  const ran = low === high ? `${span} ran at ${low}% labor.` : `${span} ran at ${low}–${high}% labor, usually ${usual}%.`;
  const met = `Your target is ${target}%, which you met in ${out.metWeeks} of ${n} weeks.`;
  const advice = usual === target ? 'That target fits how you really run.'
    : usual > target ? `A target of ${usual}% would be realistic${out.stretchPct !== null ? `; ${out.stretchPct}% would be a stretch` : ''}.`
      : `You usually beat it, so a target of ${usual}% would match how you really run.`;
  out.text = `${ran} ${met} ${advice}`;
  return out;
}

function locationLabor(slug, name, here) {
  const s = getSettings();
  const target = Number(s.labor_target_pct) || 25;
  const today = localToday();
  const sc = scheduleCheck(today);
  const ws = sc.thisWeek;
  const week = laborPeriod(ws, today, target);
  const out = {
    slug, name, current: slug === here, currency: s.currency, targetPct: target, weekStart: ws,
    today: laborPeriod(today, today, target), week, lastWeek: laborPeriod(addDays(ws, -7), addDays(ws, -1), target),
  };
  // what the schedule says for the days left this week, against what those days usually sell
  const left = sc.labor.days.filter((d) => d.date > today);
  out.rest = left.length ? (() => {
    const laborCents = left.reduce((a, d) => a + d.laborCents, 0); const salesCents = left.reduce((a, d) => a + d.salesCents, 0);
    return { days: left.length, hours: r2(left.reduce((a, d) => a + d.hours, 0)), laborCents, salesCents, pct: pctOf(laborCents, salesCents) };
  })() : null;
  out.projectedPct = out.rest ? pctOf(week.laborCents + out.rest.laborCents, week.salesCents + out.rest.salesCents) : null;
  out.line = weekLine(name, week);
  out.forecast = out.rest && out.projectedPct !== null
    ? `If the schedule holds, ${name} ends the week near ${out.projectedPct}% labor (target ${target}%).` : null;
  const sg = laborTargetSuggest();
  out.suggest = { suggestedPct: sg.suggestedPct, stretchPct: sg.stretchPct, lowPct: sg.lowPct, highPct: sg.highPct, overWeeks: sg.overWeeks, metWeeks: sg.metWeeks, weeksWithSales: sg.weeksWithSales, text: sg.text };
  return out;
}

export function registerLocLabor({ staff, h }) {
  const { requireAuth } = h;
  const hubKeyOf = (uid) => {
    const u = db.prepare('SELECT hub_key FROM users WHERE id = ?').get(uid);
    if (u?.hub_key) return u.hub_key;
    const k = crypto.randomBytes(12).toString('base64url');
    db.prepare('UPDATE users SET hub_key = ? WHERE id = ?').run(k, uid);
    return k;
  };

  staff.get('/labor-target/suggest', requireAuth('owner'), (req, res) => res.json(laborTargetSuggest()));

  staff.get('/locations/labor', requireAuth('owner'), (req, res) => {
    const here = currentSlug();
    const key = hubKeyOf(req.user.id);
    const list = [];
    for (const slug of allSlugs()) {
      const row = runIn(slug, () => {
        const u = db.prepare('SELECT id, role FROM users WHERE hub_key = ? AND active = 1').get(key);
        if (!u || ROLE_RANK[u.role] < ROLE_RANK.manager) return null;
        return locationLabor(slug, getSettings().business_name, here);
      });
      if (row) list.push(row);
    }
    const rank = (l) => (l.week.overBy === null ? -Infinity : l.week.overBy);
    list.sort((a, b) => { const x = rank(a); const y = rank(b); return x === y ? 0 : y > x ? 1 : -1; });
    const withSales = list.filter((l) => l.week.pct !== null);
    const over = list.filter((l) => l.week.over).length;
    const summary = !withSales.length ? 'No sales yet this week at any location.'
      : over === 0 ? 'Every location is at or under its labor target this week.'
        : `${over} of ${list.length} locations ${over === 1 ? 'is' : 'are'} over ${over === 1 ? 'its' : 'their'} labor target this week.`;
    res.json({ current: here, summary, over, locations: list });
  });
}
