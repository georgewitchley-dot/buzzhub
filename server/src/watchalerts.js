// Watch alerts: a push to owners and managers when today's sales run well behind a normal day for this weekday
// (early enough to do something about it), and a push to the owner when something unusually large happens:
// a big order, a big refund or a cash drawer that is well off.
import { z } from 'zod';
import { db, getSettings, setSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS pace_alerts (day TEXT PRIMARY KEY, ratio INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS bigticket_alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, cents INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);`);
});

const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekdayOf = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
const clockOf = (date) => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(date);
const tsDate = (ts) => new Date(`${String(ts).replace(' ', 'T')}Z`);
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const BIG_KINDS = ['order', 'refund', 'drawer'];
const BIG_TITLES = { order: 'big order', refund: 'big refund', drawer: 'drawer off' };
const PAID = "paid_at IS NOT NULL AND status <> 'void'";

/** Today's sales against the average of the same weekday over the last four weeks, up to the same time of day. */
export function paceView() {
  const s = getSettings();
  const today = localToday(); const clock = clockOf(new Date()); const hourNow = Number(clock.slice(0, 2));
  const pct = num(s.pace_alert_pct, 70); const hour = num(s.pace_alert_hour, 13);
  const t = db.prepare(`SELECT COALESCE(SUM(total_cents),0) cents, COUNT(*) checks FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).get(today);
  let weeks = 0; let sum = 0;
  for (let k = 1; k <= 4; k += 1) {
    const rows = db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).all(addDays(today, -7 * k));
    if (!rows.length) continue;
    weeks += 1;
    for (const r of rows) if (clockOf(tsDate(r.paid_at)) <= clock) sum += r.total_cents;
  }
  const normal = weeks ? Math.floor(sum / weeks + 0.5) : 0;
  const ratio = weeks >= 2 && normal > 0 ? Math.floor((t.cents * 100) / normal + 0.5) : null;
  return {
    enabled: s.pace_alert === '1', pct, hour, today, weekday: weekdayOf(today),
    now: { cents: t.cents, checks: t.checks }, normal: { cents: normal, weeks }, ratio,
    behind: ratio !== null && hourNow >= hour && ratio < pct,
    alertedToday: Boolean(db.prepare('SELECT 1 FROM pace_alerts WHERE day = ?').get(today)),
  };
}

export function registerWatchAlerts({ staff, h }) {
  const { parse, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');
  const biz = () => getSettings().business_name;

  /** Push managers and owners once a day when sales are behind; returns true when it sent one. */
  h.paceSweep = () => {
    if (getSettings().pace_alert !== '1') return false;
    const v = paceView(); if (!v.behind) return false;
    const r = db.prepare('INSERT OR IGNORE INTO pace_alerts (day, ratio, at) VALUES (?, ?, ?)').run(v.today, v.ratio, nowSql());
    if (!r.changes) return false;
    pushToUsers(['manager', 'owner'], { title: `${biz()}: slow day so far`, body: `Sales are at ${v.ratio}% of a normal ${v.weekday} (${money(v.now.cents)} against ${money(v.normal.cents)}).`, tag: 'pace', url: '/watch-alerts' }).catch(() => {});
    notifyStaff('watchalerts');
    return true;
  };
  every('pace alert', 10 * 60_000, () => forEachLocation(() => h.paceSweep()).catch(() => {}));

  /** Called where orders are paid, refunds made and drawers closed: tells the owner when it is over the limit. */
  h.bigTicket = (kind, cents, detail) => {
    const limit = num(getSettings()[`bigticket_${kind}_cents`], 0);
    if (!limit || cents < limit) return false;
    db.prepare('INSERT INTO bigticket_alerts (kind, cents, detail, at) VALUES (?, ?, ?, ?)').run(kind, cents, detail, nowSql());
    pushToUsers(['owner'], { title: `${biz()}: ${BIG_TITLES[kind]}`, body: `${money(cents)}: ${detail}`, tag: `big-${kind}`, url: '/watch-alerts' }).catch(() => {});
    notifyStaff('watchalerts');
    return true;
  };

  staff.get('/watch-alerts/pace', mgr, (req, res) => res.json(paceView()));
  staff.post('/watch-alerts/pace/check', mgr, (req, res) => { const sent = h.paceSweep(); res.json({ sent, ...paceView() }); });

  const limits = () => { const s = getSettings(); return Object.fromEntries(BIG_KINDS.map((k) => [k, num(s[`bigticket_${k}_cents`], 0)])); };
  staff.get('/watch-alerts/big', mgr, (req, res) => {
    res.json({ limits: limits(), recent: db.prepare('SELECT kind, cents, detail, at FROM bigticket_alerts ORDER BY id DESC LIMIT 30').all() });
  });
  staff.put('/watch-alerts/big', owner, (req, res) => {
    const cents = z.number().int().min(0, 'Use 0 or more').max(100_000_000, 'That is too much');
    const b = parse(z.object({ order: cents, refund: cents, drawer: cents }), req.body);
    setSettings(Object.fromEntries(BIG_KINDS.map((k) => [`bigticket_${k}_cents`, String(b[k])])));
    audit(req.user, 'watchalerts.limits', BIG_KINDS.map((k) => `${k} ${b[k] ? money(b[k]) : 'off'}`).join(', '), clientIp(req));
    notifyStaff('watchalerts'); res.json({ ok: true, limits: limits() });
  });
}
