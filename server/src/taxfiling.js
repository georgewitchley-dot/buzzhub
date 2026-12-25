// Sales tax filing reminder (round 58). Settings: sales_tax_filing ('off' default | 'monthly' | 'quarterly' | 'yearly')
// and sales_tax_due_day (default 20: due on the 20th of the month after the period ends; 1-28).
// - Periods are named by their key: monthly "2026-10", quarterly "2026-Q4", yearly "2026". A period's tax is the
//   total of the monthly sales tax report (salestax.js salesTaxReport) for its months.
// - Job "sales tax reminder" (both autopilot job lists): for the period that ended most recently, owners get a push
//   5 days before the due date ("early", from 5 days before until the day before) and on the due date ("due", that day
//   or up to 3 days after when the server was off), each once per period (sales_tax_filings.early_at / due_at), not
//   once it is marked filed. Tag salestax-<period>, "Money and bills" kind. POST /reports/sales-tax/remind-check
//   (owners) runs it now and answers who was reminded.
// - Needs you (autopilot.js, h.salesTaxDue): the period that ended most recently from 5 days before its due date, and
//   any period an owner was reminded about, until it is marked filed.
// - GET /reports/sales-tax/periods (owners and managers): the recent periods (this one and the ones before it) with due
//   date, total tax, filed or not; POST /reports/sales-tax/filed {period} (owners) marks an ended period filed (audited
//   salestax.filed).
import { z } from 'zod';
import { db, getSettings, audit, localToday, registerSchema, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { salesTaxReport } from './salestax.js';

registerSchema((db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS sales_tax_filings (id INTEGER PRIMARY KEY AUTOINCREMENT, period TEXT NOT NULL UNIQUE, early_at TEXT, due_at TEXT,
    filed_at TEXT, filed_by INTEGER, filed_tax_cents INTEGER)`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const addMonths = (m, n) => { const k = Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1 + n; return `${Math.floor(k / 12)}-${pad((k % 12) + 1)}`; };
const lastDay = (m) => addDays(`${addMonths(m, 1)}-01`, -1);
/** $1,234.56 */
export const usdc = (c) => { const [i, d] = (Math.abs(c) / 100).toFixed(2).split('.'); return `${c < 0 ? '-' : ''}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${d}`; };
const dayLabel = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const STEP = { monthly: 1, quarterly: 3, yearly: 12 };
const RECENT = { monthly: 6, quarterly: 4, yearly: 3 };
/** Days before the due date the first reminder goes out (and the Needs you item starts). */
const EARLY = 5;
/** The due-day reminder still goes out this many days late (when the server was off on the day). */
const LATE = 3;

/** The filing setting: 'off', 'monthly', 'quarterly' or 'yearly'. */
export function filingMode() { const v = getSettings().sales_tax_filing; return STEP[v] ? v : 'off'; }
/** The day of the month after the period that the tax is due (1-28, default 20). */
export function dueDay() { const n = Number(getSettings().sales_tax_due_day ?? 20); return Number.isInteger(n) && n >= 1 && n <= 28 ? n : 20; }

/** The key of the period (of this kind) that month YYYY-MM falls in. */
const periodOf = (mode, m) => (mode === 'monthly' ? m : mode === 'quarterly' ? `${m.slice(0, 4)}-Q${Math.ceil(Number(m.slice(5, 7)) / 3)}` : m.slice(0, 4));
/** A period key read back: {period, mode, from, to (months), label}, null when it isn't one. */
export function periodInfo(key) {
  const k = String(key ?? '');
  let r = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(k);
  if (r) return { period: k, mode: 'monthly', from: k, to: k, label: `${MON[Number(r[2]) - 1]} ${r[1]}` };
  r = /^(\d{4})-Q([1-4])$/.exec(k);
  if (r) { const q = Number(r[2]); return { period: k, mode: 'quarterly', from: `${r[1]}-${pad(q * 3 - 2)}`, to: `${r[1]}-${pad(q * 3)}`, label: `${MON[q * 3 - 3]}–${MON[q * 3 - 1]} ${r[1]}` }; }
  r = /^(\d{4})$/.exec(k);
  if (r) return { period: k, mode: 'yearly', from: `${r[1]}-01`, to: `${r[1]}-12`, label: r[1] };
  return null;
}
const dueOn = (p, day = dueDay()) => `${addMonths(p.to, 1)}-${pad(day)}`;
/** The period that ended most recently. */
const lastEnded = (mode, today) => periodInfo(periodOf(mode, addMonths(today.slice(0, 7), -STEP[mode])));
const rowOf = (period) => db.prepare('SELECT * FROM sales_tax_filings WHERE period = ?').get(period);
const taxOf = (p, today) => salesTaxReport(p.from, p.to, today).totals.taxCents;
/** The reminder line: "Sales tax for Oct–Dec 2026 is due Jan 20: $1,234.56 collected." */
const dueText = (p, due, cents, today) => `Sales tax for ${p.label} ${today > due ? `was due ${dayLabel(due)}` : today === due ? `is due today (${dayLabel(due)})` : `is due ${dayLabel(due)}`}: ${usdc(cents)} collected.`;

/** One period as the periods list shows it. */
function periodView(p, today, day) {
  const r = rowOf(p.period);
  const due = dueOn(p, day); const to = lastDay(p.to);
  const ended = to < today; const filed = Boolean(r?.filed_at);
  const cents = filed && r.filed_tax_cents !== null ? Number(r.filed_tax_cents) : taxOf(p, today);
  const status = filed ? 'filed' : !ended ? 'open' : today > due ? 'late' : today >= addDays(due, -EARLY) ? 'due' : 'ready';
  const text = filed ? `Sales tax for ${p.label}: ${usdc(cents)} collected. Marked as filed.`
    : !ended ? `Sales tax for ${p.label} so far: ${usdc(cents)}. It will be due ${dayLabel(due)}.` : dueText(p, due, cents, today);
  const by = r?.filed_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(r.filed_by)?.name ?? null : null;
  return { period: p.period, label: p.label, from: `${p.from}-01`, to, dueOn: due, dueLabel: dayLabel(due), daysLeft: daysBetween(today, due), ended, taxCents: cents,
    filed, filedAt: r?.filed_at ?? null, filedBy: by, remindedEarly: Boolean(r?.early_at), remindedDue: Boolean(r?.due_at), status, text };
}

/** The recent periods, newest first (this one and the ones before it). */
export function filingPeriods(today = localToday()) {
  const mode = filingMode(); const day = dueDay();
  if (mode === 'off') return { filing: mode, dueDay: day, periods: [], next: null, text: 'Filing reminders are off.' };
  const periods = [];
  let m = today.slice(0, 7);
  for (let i = 0; i < RECENT[mode]; i += 1, m = addMonths(m, -STEP[mode])) periods.push(periodView(periodInfo(periodOf(mode, m)), today, day));
  // the period to file next: the one that ended most recently while it isn't filed, else this one
  const next = (!periods[1].filed ? periods[1] : periods[0]);
  return { filing: mode, dueDay: day, periods, next, text: next.text };
}

/** Reminds owners about the period that ended most recently, 5 days before and on its due date. Returns what was sent. */
export function salesTaxRemindSweep(today = localToday()) {
  const mode = filingMode();
  if (mode === 'off') return [];
  const p = lastEnded(mode, today); const due = dueOn(p);
  const r = rowOf(p.period);
  if (r?.filed_at) return [];
  const which = today >= addDays(due, -EARLY) && today < due ? 'early' : today >= due && today <= addDays(due, LATE) ? 'due' : null;
  if (!which || r?.[`${which}_at`]) return [];
  const cents = taxOf(p, today);
  const text = dueText(p, due, cents, today);
  db.prepare(`INSERT INTO sales_tax_filings (period, ${which}_at) VALUES (?, datetime('now')) ON CONFLICT (period) DO UPDATE SET ${which}_at = excluded.${which}_at`).run(p.period);
  const s = getSettings();
  pushToUsers(['owner'], { title: `${s.business_name}: sales tax due`, body: `${text} Mark it as filed on the Sales tax page once it is done.`, tag: `salestax-${p.period}`, url: '/sales-tax' }).catch(() => {});
  return [{ period: p.period, label: p.label, reminder: which, dueOn: due, taxCents: cents, text }];
}

/** Needs you: periods to file, from 5 days before the due date until marked filed. */
export function salesTaxDue(today = localToday()) {
  const mode = filingMode();
  if (mode === 'off') return [];
  const keys = db.prepare("SELECT period FROM sales_tax_filings WHERE filed_at IS NULL AND (early_at IS NOT NULL OR due_at IS NOT NULL) ORDER BY period").all().map((r) => r.period);
  const p = lastEnded(mode, today);
  if (!keys.includes(p.period) && today >= addDays(dueOn(p), -EARLY) && !rowOf(p.period)?.filed_at) keys.push(p.period);
  const out = [];
  for (const k of keys.sort()) {
    const x = periodInfo(k); if (!x) continue;
    const due = dueOn(x);
    out.push({ period: k, label: x.label, dueOn: due, late: today > due, title: today > due ? `Sales tax for ${x.label} was due ${dayLabel(due)}` : today === due ? `Sales tax for ${x.label} is due today` : `Sales tax for ${x.label} is due ${dayLabel(due)}`,
      text: `${usdc(taxOf(x, today))} collected. File it, then mark it as filed on the Sales tax page.` });
  }
  return out;
}

export function registerTaxFiling({ staff, h }) {
  const { requireAuth, parse, clientIp } = h;
  const mgr = requireAuth('manager'); const owner = requireAuth('owner');
  h.salesTaxDue = salesTaxDue; // "Needs you" in the Command Center (autopilot.js)
  staff.get('/reports/sales-tax/periods', mgr, (req, res) => res.json(filingPeriods()));
  staff.post('/reports/sales-tax/filed', owner, (req, res) => {
    const b = parse(z.object({ period: z.string().max(10) }), req.body);
    const p = periodInfo(b.period);
    if (!p) throw err('Pick a filing period, like 2026-10, 2026-Q4 or 2026');
    const today = localToday();
    if (lastDay(p.to) >= today) throw err(`${p.label} isn't over yet, so it can't be filed.`, 409);
    if (rowOf(p.period)?.filed_at) throw err(`Sales tax for ${p.label} is already marked as filed.`, 409);
    const cents = taxOf(p, today);
    db.prepare(`INSERT INTO sales_tax_filings (period, filed_at, filed_by, filed_tax_cents) VALUES (?, datetime('now'), ?, ?)
      ON CONFLICT (period) DO UPDATE SET filed_at = excluded.filed_at, filed_by = excluded.filed_by, filed_tax_cents = excluded.filed_tax_cents`).run(p.period, req.user.id, cents);
    audit(req.user, 'salestax.filed', `${p.label}: marked as filed, ${usdc(cents)} collected`, clientIp(req));
    res.json(periodView(p, today, dueDay()));
  });
  staff.post('/reports/sales-tax/remind-check', owner, (req, res) => res.json({ filing: filingMode(), dueDay: dueDay(), reminded: salesTaxRemindSweep() }));
  every('sales tax reminder', 60 * 60_000, () => forEachLocation(() => { salesTaxRemindSweep(); }).catch(() => {}));
}
