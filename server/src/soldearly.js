// Sold out too early (on the 86 history page): dishes that ran out at least twice in the last 4 weeks before that
// weekday's usual busiest hour. The busiest hour of a weekday is the hour with the most paid sales on that weekday over
// the 8 weeks before today, in the business time zone. For each dish: when it ran out, how early on average (hours before
// the busy hour, and before closing when opening hours are set), the sales it likely cost (the 86 history's own
// estimate, h.usualIn86 in floorlog.js) and a suggestion: "Make about N more", where N = what it sells in an average open
// hour x the hours it was gone before close (or, without opening hours, how long it stayed sold out), rounded up. A dish
// with a prep par gets "Raise par from X to Y". Monday mornings managers get the top 3 (autopilot job "sold out early"),
// only when there are any. Managers can raise the par in one tap: POST /eighty-six/too-early/:itemId/raise-par {par}
// (same update as the par editor in flow.js, h.setPrepPar; 404 when the dish is gone, 409 when the new par isn't higher).
import { z } from 'zod';
import { db, getSettings, audit, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { hoursWeek } from './office.js';
import { every } from './autopilot.js';

/** A dish is listed when it ran out early at least this many times in the last 4 weeks. */
export const SOLD_EARLY_MIN = 2;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const r1 = (x) => Math.round(x * 10) / 10;
const pad = (n) => String(n).padStart(2, '0');
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const ms = (ts) => Date.parse(`${ts.replace(' ', 'T')}Z`);
const sqlOf = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const hoursOf = (hm) => Number(hm.slice(0, 2)) + Number(hm.slice(3, 5)) / 60;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const avg = (xs) => xs.reduce((a, x) => a + x, 0) / xs.length;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const once = (key) => db.prepare('INSERT OR IGNORE INTO owner_alerts (key) VALUES (?)').run(key).changes > 0;

const fmts = new Map();
/** Local date, weekday (0 = Sunday), hour and hour-with-minutes of a stored UTC stamp, in the business time zone. */
function localParts(ts, tz) {
  let f = fmts.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); fmts.set(tz, f); }
  const p = Object.fromEntries(f.formatToParts(new Date(ms(ts))).map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24; const min = Number(p.minute);
  return { day: `${p.year}-${p.month}-${p.day}`, wd: SHORT.indexOf(p.weekday), hour, time: `${pad(hour)}:${pad(min)}`, at: hour + min / 60 };
}

/** The report. usualIn is the 86 history's estimate of what a dish usually sells in a window (h.usualIn86). */
export function soldEarly(usualIn) {
  const tz = currentTz(); const today = localToday(); const now = nowSql();
  const salesFrom = dayBounds(addDays(today, -56)).start; const salesTo = dayBounds(today).start;
  const sums = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const openHours = new Set();
  for (const o of db.prepare("SELECT paid_at, total_cents FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ? ORDER BY id").all(salesFrom, salesTo)) {
    const p = localParts(o.paid_at, tz);
    sums[p.wd][p.hour] += o.total_cents || 0; openHours.add(`${p.day} ${p.hour}`);
  }
  const peak = sums.map((hs) => { let best = null; hs.forEach((v, hr) => { if (v > 0 && (best === null || v > hs[best])) best = hr; }); return best; });
  const week = hoursWeek();
  const from = addDays(today, -27);
  const by = new Map();
  for (const r of db.prepare('SELECT * FROM eightysix_log WHERE out_at >= ? ORDER BY out_at, id').all(dayBounds(from).start)) {
    const p = localParts(r.out_at, tz); const pk = peak[p.wd];
    if (pk === null || p.at >= pk) continue;
    const end = r.back_at || now;
    const missed = usualIn(r.item_id, r.out_at, sqlOf(Math.min(ms(end), ms(r.out_at) + 86400000)));
    const hrs = week[p.wd]; let beforeClose = null;
    if (hrs) { const open = hoursOf(hrs.open); let close = hoursOf(hrs.close); if (close <= open) close += 24; beforeClose = Math.max(0, close - p.at); }
    const t = by.get(r.item_id) || { itemId: r.item_id, name: r.name, runs: [] };
    t.name = r.name;
    t.runs.push({ day: p.day, weekday: DAYS[p.wd], time: p.time, busyHour: `${pad(pk)}:00`, hoursBeforeBusy: r1(pk - p.at), hoursBeforeClose: beforeClose === null ? null : r1(beforeClose),
      lostCents: Math.round(missed * r.price_cents), stillOut: !r.back_at, _busy: pk - p.at, _close: beforeClose, _out: Math.min(ms(end) - ms(r.out_at), 86400000) / 3600000 });
    by.set(r.item_id, t);
  }
  const items = [...by.values()].filter((t) => t.runs.length >= SOLD_EARLY_MIN).map((t) => {
    const sold = db.prepare("SELECT COALESCE(SUM(i.qty),0) q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id = ? AND o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ?")
      .get(t.itemId, salesFrom, salesTo).q;
    const perHour = openHours.size ? sold / openHours.size : 0;
    const closes = t.runs.filter((x) => x._close !== null);
    const basis = closes.length ? 'close' : 'out';
    const gap = closes.length ? avg(closes.map((x) => x._close)) : avg(t.runs.map((x) => x._out));
    const make = Math.max(1, Math.ceil(perHour * gap));
    const m = db.prepare('SELECT prep_par FROM menu_items WHERE id = ?').get(t.itemId);
    const par = m && m.prep_par > 0 ? m.prep_par : null;
    const explain = basis === 'close'
      ? `It sells about ${r1(perHour)} an hour and runs out about ${r1(gap)} hours before closing, so about ${make} more should last the day.`
      : `It sells about ${r1(perHour)} an hour and stays sold out about ${r1(gap)} hours each time, so about ${make} more should cover that. Add your opening hours in Settings for a closer number.`;
    return { itemId: t.itemId, name: t.name, times: t.runs.length, avgHoursBeforeBusy: r1(avg(t.runs.map((x) => x._busy))),
      avgHoursBeforeClose: closes.length ? r1(avg(closes.map((x) => x._close))) : null, lostCents: t.runs.reduce((a, x) => a + x.lostCents, 0),
      soldIn8Weeks: sold, perHour: r1(perHour), hoursGone: r1(gap), basis, make, suggestion: `Make about ${make} more`,
      par, parTo: par === null ? null : par + make, parSuggestion: par === null ? null : `Raise par from ${par} to ${par + make}`, explain,
      runs: t.runs.map(({ _busy, _close, _out, ...x }) => x).reverse() };
  }).sort((a, b) => b.times - a.times || b.lostCents - a.lostCents || cmp(a.name, b.name));
  return { from, to: today, minTimes: SOLD_EARLY_MIN, hoursSet: week.length === 7, openHours: openHours.size,
    busyHours: DAYS.map((d, i) => ({ weekday: d, hour: peak[i] === null ? null : `${pad(peak[i])}:00` })), lostCents: items.reduce((a, x) => a + x.lostCents, 0), items };
}

/** Tells managers about the top 3 dishes. Returns how many were in the message (0: nothing sent). */
export function soldEarlyTell(usualIn) {
  const r = soldEarly(usualIn);
  if (!r.items.length) return [];
  const top = r.items.slice(0, 3);
  const body = top.map((i) => `${i.name} ran out ${i.times} times before the rush: ${i.parSuggestion || i.suggestion}.`).join(' ');
  pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: sold out too early`, body, tag: 'sold-out-early', url: '/eighty-six' }).catch(() => {});
  return top;
}

export function registerSoldEarly({ staff, h }) {
  const { clientIp, requireAuth, parse } = h;
  const mgr = requireAuth('manager');
  const usualIn = (...a) => h.usualIn86(...a);
  staff.get('/eighty-six/too-early', mgr, (req, res) => { h.sync86?.(); res.json(soldEarly(usualIn)); });
  staff.post('/eighty-six/too-early/send', mgr, (req, res) => {
    h.sync86?.();
    const top = soldEarlyTell(usualIn);
    if (top.length) audit(req.user, 'eightysix.early_sent', `${top.length} dish${top.length === 1 ? '' : 'es'}`, clientIp(req));
    res.json({ sent: top.length, names: top.map((i) => i.name) });
  });
  staff.post('/eighty-six/too-early/:itemId/raise-par', mgr, (req, res) => {
    const { par } = parse(z.object({ par: z.number().int().min(1).max(999) }), req.body);
    const id = Number(req.params.itemId);
    const m = Number.isInteger(id) && id > 0 ? db.prepare('SELECT id, name, prep_par FROM menu_items WHERE id = ?').get(id) : null;
    if (!m) throw err('That dish is gone', 404);
    const from = m.prep_par > 0 ? m.prep_par : 0;
    if (par <= from) throw err(`The par for ${m.name} is already ${from}. Pick a higher number.`, 409);
    h.setPrepPar(m.id, par);
    audit(req.user, 'prep.par_raised', `Raised par for ${m.name} from ${from} to ${par} (sold out too early)`, clientIp(req));
    h.notifyStaff?.('menu');
    res.json({ ok: true, itemId: m.id, name: m.name, from, par });
  });
  // Monday from 8am, once a day per location.
  every('sold out early', 60 * 60_000, () => forEachLocation(() => {
    const tz = currentTz(); const p = localParts(nowSql(), tz);
    if (p.wd !== 1 || p.hour < 8 || !once(`soldearly:${localToday()}`)) return;
    h.sync86?.(); soldEarlyTell(usualIn);
  }).catch(() => {}));
}
