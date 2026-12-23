// Owner nudges:
//  - "Send someone home": when, for the last few full hours of today, every hour had at least 2 people on the clock and
//    sales per person on the clock stayed under the owner's target, managers get one push a day suggesting someone
//    could go home (settings sendhome_per_person_cents, 0 is off, and sendhome_hours). The push names who, by the labor
//    screen's rule (more.js pickSendHome); when that rule names nobody it keeps "Someone could go home."
//  - "Price change result": when a price change's 14-day "Did it work?" window is complete, the owner gets one push
//    about that change. Only windows that completed in the last 3 days are pushed, so turning this on never floods old
//    changes.
//  - Review reply speed: per month, how quickly low Google reviews (3 stars or fewer) got a reply marked.
import { db, getSettings, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { staffByHour } from './command.js';
import { priceResults, LOW_STARS } from './pricedesk.js';
import { laborNow, pickSendHome } from './more.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS sendhome_nudges (day TEXT PRIMARY KEY, per_person_cents INTEGER NOT NULL DEFAULT 0, staff INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS price_result_pushes (change_id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);`);
});

const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const sqlAt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const msOf = (ts) => Date.parse(`${String(ts).replace(' ', 'T').slice(0, 19)}Z`);
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
/** $14 for whole dollars, $14.50 otherwise. */
const cash = (c) => (c % 100 === 0 ? `$${c / 100}` : `$${(c / 100).toFixed(2)}`);
const r1 = (x) => Math.round(x * 10) / 10;
const PAID = "paid_at IS NOT NULL AND status <> 'void'";

/* ================= send someone home ================= */
export const SENDHOME_MIN_STAFF = 2;
export function sendHomeView(nowMs = Date.now()) {
  const s = getSettings();
  const target = Math.max(0, Math.floor(num(s.sendhome_per_person_cents, 0)));
  let n = Math.floor(num(s.sendhome_hours, 2)); if (!(n >= 1)) n = 2; n = Math.min(n, 12);
  const today = localToday();
  const hourF = new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', hourCycle: 'h23' });
  const hourOf = (ms) => Number(hourF.format(new Date(ms)));
  const hourNow = hourOf(nowMs);
  const cents = Array(24).fill(0);
  for (const r of db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).all(today)) cents[hourOf(msOf(r.paid_at))] += r.total_cents;
  const onClock = staffByHour(today);
  const hours = [];
  for (let h = hourNow - n; h < hourNow; h += 1) {
    if (h < 0) continue;
    const staff = onClock[h].size;
    hours.push({ h, cents: cents[h], staff, perPersonCents: staff ? Math.round(cents[h] / staff) : null, under: staff >= SENDHOME_MIN_STAFF && cents[h] < target * staff });
  }
  const onNow = db.prepare('SELECT COUNT(DISTINCT user_id) n FROM shifts WHERE clock_out IS NULL AND clock_in >= ?').get(sqlAt(nowMs - 36 * HOUR_MS)).n;
  const sumC = hours.reduce((a, x) => a + x.cents, 0); const sumS = hours.reduce((a, x) => a + x.staff, 0);
  const perPersonCents = sumS ? Math.round(sumC / sumS) : null;
  let note = null;
  if (!target) note = 'Turned off';
  else if (hours.length < n) note = 'Not enough full hours yet today';
  else if (hours.some((x) => x.staff < SENDHOME_MIN_STAFF)) note = `Fewer than ${SENDHOME_MIN_STAFF} people were on the clock in one of those hours`;
  else if (hours.some((x) => !x.under)) note = 'Sales per person reached the target in one of those hours';
  else if (onNow < SENDHOME_MIN_STAFF) note = `Fewer than ${SENDHOME_MIN_STAFF} people are on the clock now`;
  const sent = db.prepare('SELECT text, at FROM sendhome_nudges WHERE day = ?').get(today);
  // who could go home, by the labor screen's rule (longest on first, keeping the minimum crew); none means the old text
  const suggest = target ? pickSendHome(laborNow().people, s.staff_min) : [];
  const who = suggest.length ? `${suggest.map((p) => `${p.name} (${p.hours} h)`).join(' or ')} could go home.` : 'Someone could go home.';
  return {
    enabled: target > 0, targetCents: target, hours: n, today, hourNow, checked: hours, onNow, perPersonCents,
    wouldSend: !note, note,
    text: target ? `Sales per person on the clock have been under ${cash(target)} for ${n} ${n === 1 ? 'hour' : 'hours'} (${onNow} on, ${cash(perPersonCents ?? 0)} an hour). ${who}` : null, suggest,
    sentToday: Boolean(sent), sentText: sent ? sent.text : null, sentAt: sent ? sent.at : null,
  };
}

/* ================= price change result ================= */
export const PRICE_RESULT_DAYS = 14;
export const PRICE_RESULT_RECENT_DAYS = 3;
const pctWord = (p) => (p === null ? 'no sales before' : `${p > 0 ? '+' : p < 0 ? '\u2212' : ''}${Math.abs(Math.round(p))}%`);
function priceResultText(c) {
  const head = `Price change result: ${c.name} ${cash(c.oldCents)}\u2192${cash(c.newCents)}:`;
  if (c.unitsPct === null && c.salesPct === null) return `${head} it was not selling in the ${PRICE_RESULT_DAYS} days before, so there is nothing to compare. Tap to see.`;
  const nums = `${head} units/day ${pctWord(c.unitsPct)}, sales/day ${pctWord(c.salesPct)}.`;
  if (c.worse) return `${nums} ${c.canPutBack ? 'Tap to see or put the old price back.' : 'Tap to see.'}`;
  return `${nums} It is working. Tap to see.`;
}
export function priceResultsReady(nowMs = Date.now()) {
  const sent = new Set(db.prepare('SELECT change_id FROM price_result_pushes').all().map((r) => r.change_id));
  const due = [];
  for (const c of priceResults(PRICE_RESULT_DAYS, nowMs)) {
    if (!c.complete || c.putBackAt || sent.has(c.id)) continue;
    const ready = msOf(c.at) + PRICE_RESULT_DAYS * DAY_MS;
    if (ready < nowMs - PRICE_RESULT_RECENT_DAYS * DAY_MS) continue;
    due.push({ id: c.id, name: c.name, oldCents: c.oldCents, newCents: c.newCents, at: c.at, readyAt: sqlAt(ready),
      unitsPct: c.unitsPct, salesPct: c.salesPct, worse: c.worse, canPutBack: c.canPutBack, text: priceResultText(c) });
  }
  const recent = db.prepare('SELECT change_id, name, text, at FROM price_result_pushes ORDER BY at DESC, change_id DESC LIMIT 20').all()
    .map((r) => ({ changeId: r.change_id, name: r.name, text: r.text, at: r.at }));
  return { days: PRICE_RESULT_DAYS, withinDays: PRICE_RESULT_RECENT_DAYS, due, pushed: recent };
}

/* ================= review reply speed ================= */
const firstName = (a) => String(a || '').trim().split(/\s+/)[0] || 'A Google user';
const ymBack = (ym, k) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) - k; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
function speedStats(list) {
  const times = list.filter((x) => x.replied && x.hours !== null).map((x) => x.hours).sort((a, b) => a - b);
  const k = times.length; const mid = Math.floor(k / 2);
  return {
    low: list.length, replied: list.filter((x) => x.replied).length, waiting: list.filter((x) => !x.replied).length, timed: k,
    medianHours: k ? r1(k % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2) : null,
    avgHours: k ? r1(times.reduce((a, x) => a + x, 0) / k) : null,
  };
}
export function replySpeed(months, nowMs = Date.now()) {
  const thisMonth = localToday().slice(0, 7);
  const from = `${ymBack(thisMonth, months - 1)}-01`;
  const rows = db.prepare(`SELECT s.review_key, s.author, s.rating, s.posted_at, localdate(s.posted_at) d, r.at replied_at
    FROM google_reviews_seen s LEFT JOIN google_review_replies r ON r.review_key = s.review_key
    WHERE s.rating BETWEEN 1 AND ${LOW_STARS} ORDER BY s.posted_at, s.review_key`).all().filter((r) => r.d >= from);
  const all = rows.map((r) => {
    const posted = msOf(r.posted_at);
    const replied = Boolean(r.replied_at);
    // a reply mark from before the review's posted time can't be timed: counted as replied, left out of the hours
    const end = replied ? msOf(r.replied_at) : nowMs;
    const hours = Number.isFinite(posted) && Number.isFinite(end) && end >= posted ? r1((end - posted) / HOUR_MS) : null;
    return { key: r.review_key, month: r.d.slice(0, 7), name: firstName(r.author), stars: r.rating, postedAt: r.posted_at, replied, repliedAt: r.replied_at || null, hours };
  });
  const list = [];
  for (let k = 0; k < months; k += 1) {
    const month = ymBack(thisMonth, k);
    const mine = all.filter((x) => x.month === month);
    const slowest = mine.filter((x) => x.hours !== null).sort((a, b) => b.hours - a.hours || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, 5)
      .map((x) => ({ name: x.name, stars: x.stars, postedAt: x.postedAt, replied: x.replied, hours: x.hours }));
    list.push({ month, ...speedStats(mine), slowest });
  }
  return { months, stars: LOW_STARS, list, total: speedStats(all) };
}

export function registerNudges({ staff, h }) {
  const { requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;

  /** Push managers and owners once a day when there are more people on than sales need; true when it sent one. */
  h.sendHomeSweep = () => {
    const v = sendHomeView();
    if (!v.wouldSend || v.sentToday) return false;
    const r = db.prepare('INSERT OR IGNORE INTO sendhome_nudges (day, per_person_cents, staff, text, at) VALUES (?, ?, ?, ?, ?)').run(v.today, v.perPersonCents ?? 0, v.onNow, v.text, nowSql());
    if (!r.changes) return false;
    pushToUsers(['manager', 'owner'], { title: `${biz()}: quiet for the team on`, body: v.text, tag: 'sendhome', url: '/watch-alerts' }).catch(() => {});
    notifyStaff('watchalerts');
    return true;
  };
  every('send home', 10 * 60_000, () => forEachLocation(() => h.sendHomeSweep()).catch(() => {}));
  staff.get('/watch-alerts/send-home', mgr, (req, res) => res.json(sendHomeView()));
  staff.post('/watch-alerts/send-home/check', mgr, (req, res) => { const sent = h.sendHomeSweep(); res.json({ sent, ...sendHomeView() }); });

  /** Push the owner once about each price change whose result window just completed; returns how many. */
  h.priceResultSweep = () => {
    if (h.priceSweep) h.priceSweep();
    const v = priceResultsReady();
    let n = 0;
    for (const c of v.due) {
      const r = db.prepare('INSERT OR IGNORE INTO price_result_pushes (change_id, name, text, at) VALUES (?, ?, ?, ?)').run(c.id, c.name, c.text, nowSql());
      if (!r.changes) continue;
      n += 1;
      pushToUsers(['owner'], { title: `${biz()}: did the price change work?`, body: c.text, tag: `price-result-${c.id}`, url: '/price-desk' }).catch(() => {});
    }
    if (n) notifyStaff('menu');
    return n;
  };
  every('price results', 60 * 60_000, () => forEachLocation(() => h.priceResultSweep()).catch(() => {}));
  staff.get('/price-desk/results/ready', mgr, (req, res) => res.json(priceResultsReady()));
  staff.post('/price-desk/results/ready/check', mgr, (req, res) => { const sent = h.priceResultSweep(); res.json({ sent, ...priceResultsReady() }); });

  staff.get('/reviews-desk/reply-speed', mgr, (req, res) => {
    const m = Number(req.query.months);
    const months = Number.isFinite(m) && m !== 0 ? Math.min(24, Math.max(1, Math.floor(m))) : 6;
    res.json(replySpeed(months));
  });
}
