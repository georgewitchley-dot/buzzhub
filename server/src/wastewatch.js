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
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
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

export function registerWasteWatch({ staff, h }) {
  const mgr = h.requireAuth('manager');
  h.wasteWatch = wasteWatch;
  staff.get('/waste/watch', mgr, (req, res) => res.json(wasteWatch()));
  staff.post('/waste/watch/check', mgr, (req, res) => {
    const sent = wasteSweep();
    if (sent) h.notifyStaff('waste');
    res.json({ sent, ...wasteWatch() });
  });
  every('waste watch', 60 * 60_000, () => forEachLocation(() => { if (wasteSweep()) h.notifyStaff('waste'); }).catch(() => {}));
}
