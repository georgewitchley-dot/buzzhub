// Round 63 (lane D): the month view of bank deposits and marking a month reconciled. Ported to Go in
// backend/internal/server/depmonth.go. Bank deposit matching itself is house.js (round 7, GET /deposits).
// - GET /deposits/month?month=YYYY-MM (owner; accountants read it): per source (cash, card, app) what was sold on the
//   month's business days (up to yesterday while the month runs), what was deposited for them, the expected fees, the
//   difference, the days with sales and no deposit for that source (uncovered), and a status.
//   A deposit whose sales days span two months is split by its share of covered days: a deposit for Oct 30 to Nov 2
//   (4 days) counts 2/4 in October and 2/4 in November. The shares are rounded so the parts always add up to the deposit.
// - POST /deposits/month/reconcile {month, note?} (owner; the month must be over; audited deposit.reconcile) keeps
//   who, when, the note and the difference at that time. DELETE /deposits/month/reconcile?month= undoes it
//   (refused while the month is closed; audited deposit.unreconcile).
// - Needs you dep-uncovered (G.depositsUncovered): card or app sales 5 to 30 days ago with no deposit covering that
//   day. Only once the business records deposits at all (any row in bank_deposits).
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { dailyBooks } from './reach.js';
import { assertOpen, monthLabel } from './monthclose.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS deposit_reconciles (
  month TEXT PRIMARY KEY, by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), note TEXT NOT NULL DEFAULT '',
  diff_cents INTEGER NOT NULL DEFAULT 0, unexplained_cents INTEGER NOT NULL DEFAULT 0
);`);
});

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const fmt = (c) => `$${(c / 100).toFixed(2)}`;
const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysIncl = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000) + 1;
export const depShortDay = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const monthEnd = (m) => { const y = Number(m.slice(0, 4)); const mo = Number(m.slice(5, 7)); return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`; };
const lastMonth = () => { const t = localToday(); const y = Number(t.slice(0, 4)); const mo = Number(t.slice(5, 7)); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`; };

const SOURCES = ['cash', 'card', 'app'];
const LABELS = { cash: 'Cash', card: 'Card', app: 'Payment apps' };
const SRC = { cash: ['cash'], card: ['card', 'split', 'online'], app: ['zelle', 'venmo', 'cashapp', 'paypal', 'paypalme'] };
const srcOf = (m) => SOURCES.find((x) => SRC[x].includes(m)) || 'card';
/** Sales per source for each business day from..to (the same split as GET /deposits). */
const daysBySource = (from, to) => dailyBooks(from, to).map((d) => {
  const by = { cash: 0, card: 0, app: 0 }; for (const [m, c] of Object.entries(d.byMethod)) by[srcOf(m)] += c;
  return { date: d.date, by };
});
const covers = (deps, src, day) => deps.some((x) => x.source === src && x.cover_from <= day && x.cover_to >= day);
/** True once the business has recorded any bank deposit. */
export const depositsInUse = () => Boolean(db.prepare('SELECT 1 FROM bank_deposits LIMIT 1').get());

/** Days with sales for a source and no deposit covering them: [{date, source, cents}]. */
export function depUncovered(from, to, sources = SOURCES) {
  if (to < from) return [];
  const deps = db.prepare('SELECT source, cover_from, cover_to FROM bank_deposits WHERE cover_to >= ? AND cover_from <= ?').all(from, to);
  const out = [];
  for (const d of daysBySource(from, to)) for (const s of sources) if (d.by[s] > 0 && !covers(deps, s, d.date)) out.push({ date: d.date, source: s, cents: d.by[s] });
  return out;
}

const reconRow = (m) => db.prepare('SELECT * FROM deposit_reconciles WHERE month = ?').get(m);
const closedMonth = (m) => Boolean(db.prepare('SELECT 1 FROM month_closes WHERE month = ? AND reopened_at IS NULL').get(m));

/** The month view (GET /deposits/month). */
export function depMonthView(month) {
  const today = localToday(); const from = `${month}-01`; const end = monthEnd(month);
  const over = month < today.slice(0, 7);
  const to = over ? end : addDays(today, -1);
  const days = to >= from ? daysBySource(from, to) : [];
  const expected = { cash: 0, card: 0, app: 0 };
  for (const d of days) for (const s of SOURCES) expected[s] += d.by[s];
  // cash tips paid out of the drawer never reach the bank (as in GET /deposits)
  if (to >= from) expected.cash -= db.prepare("SELECT COALESCE(SUM(cents),0) c FROM tip_payouts WHERE method = 'cash' AND period_to BETWEEN ? AND ?").get(from, to).c;
  let rates = {}; try { rates = JSON.parse(getSettings().fee_rates || '{}'); } catch { /* none */ }
  const feePct = { cash: 0, card: (rates.card?.[0] ?? 2.6), app: (rates.venmo?.[0] ?? 1.9) };
  const deps = db.prepare('SELECT * FROM bank_deposits WHERE cover_to >= ? AND cover_from <= ? ORDER BY deposit_date, id').all(from, end);
  const deposited = { cash: 0, card: 0, app: 0 };
  const depList = deps.map((x) => {
    const n = daysIncl(x.cover_from, x.cover_to);
    const before = x.cover_from < from ? daysIncl(x.cover_from, addDays(from, -1)) : 0;
    const inMonth = daysIncl(x.cover_from < from ? from : x.cover_from, x.cover_to > end ? end : x.cover_to);
    const share = Math.round((x.amount_cents * (before + inMonth)) / n) - Math.round((x.amount_cents * before) / n);
    deposited[x.source] += share;
    return { id: x.id, source: x.source, amountCents: x.amount_cents, depositDate: x.deposit_date, coverFrom: x.cover_from, coverTo: x.cover_to, reference: x.reference || null,
      coveredDays: n, daysInMonth: inMonth, monthCents: share, split: inMonth < n };
  });
  const uncovered = [];
  for (const d of days) for (const s of SOURCES) if (d.by[s] > 0 && !covers(deps, s, d.date)) uncovered.push({ date: d.date, source: s, cents: d.by[s] });
  const sources = SOURCES.map((s) => {
    const ex = expected[s]; const fees = Math.round((ex * feePct[s]) / 100); const diff = deposited[s] - ex; const un = diff + fees;
    const unc = uncovered.filter((u) => u.source === s);
    return { source: s, label: LABELS[s], expectedCents: ex, depositedCents: deposited[s], estFeesCents: fees, diffCents: diff, unexplainedCents: un,
      matched: Math.abs(un) <= Math.max(500, Math.round(ex * 0.01)), uncoveredDays: unc.length, uncoveredCents: unc.reduce((a, u) => a + u.cents, 0) };
  });
  const sum = (k) => sources.reduce((a, s) => a + s[k], 0);
  const totals = { expectedCents: sum('expectedCents'), depositedCents: sum('depositedCents'), estFeesCents: sum('estFeesCents'), diffCents: sum('diffCents'), unexplainedCents: sum('unexplainedCents') };
  const r = reconRow(month);
  const reconciled = r ? { at: r.at, by: r.by_name || null, note: r.note || '', diffCents: r.diff_cents, unexplainedCents: r.unexplained_cents } : null;
  const uncDays = new Set(uncovered.map((u) => u.date)).size;
  const off = sources.filter((s) => !s.matched);
  let status; let statusText;
  if (r) { status = 'reconciled'; statusText = `Reconciled by ${r.by_name || 'someone'}${r.note ? `: ${r.note}` : ''}`; }
  else if (!over) { status = 'running'; statusText = 'The month is not over yet. You can reconcile it once it has ended.'; }
  else if (uncDays) { status = 'uncovered'; statusText = `Sales on ${plural(uncDays, 'day', 'days')} have no bank deposit yet.`; }
  else if (off.length) { status = 'different'; statusText = `Some deposits do not match what you sold, after fees: ${off.map((s) => `${s.label.toLowerCase()} ${fmt(Math.abs(s.unexplainedCents))} ${s.unexplainedCents < 0 ? 'short' : 'over'}`).join(', ')}.`; }
  else { status = 'matched'; statusText = 'Everything matches. Mark the month reconciled when you have checked it.'; }
  return { month, label: monthLabel(month), from, to: to >= from ? to : null, over, closed: closedMonth(month), sources, totals, deposits: depList, uncovered,
    status, statusText, reconciled, canReconcile: over && !r };
}

/** Needs you: card or app sales 5 to 30 days ago with no deposit covering that day (null when none). */
export function depositsUncovered() {
  if (!depositsInUse()) return null;
  const today = localToday();
  const list = depUncovered(addDays(today, -30), addDays(today, -5), ['card', 'app']);
  if (!list.length) return null;
  const dates = [...new Set(list.map((u) => u.date))].sort();
  const srcs = ['card', 'app'].filter((s) => list.some((u) => u.source === s));
  const what = srcs.length === 2 ? 'Card and app' : srcs[0] === 'card' ? 'Card' : 'App';
  const cents = list.reduce((a, u) => a + u.cents, 0);
  const when = dates.length === 1 ? `${depShortDay(dates[0])}: ${fmt(cents)}.` : `${depShortDay(dates[0])} to ${depShortDay(dates[dates.length - 1])}: ${fmt(cents)} in all.`;
  return { title: `${what} sales on ${plural(dates.length, 'day', 'days')} have no bank deposit`, detail: `${when} Record the deposits on the Bank deposits page, or import the payouts.`, days: dates.length, cents };
}

export function registerDepMonth({ staff, h }) {
  const { clientIp, requireAuth, notifyStaff } = h;
  const owner = requireAuth('owner');
  // checked by hand (not zod) so both servers give the same plain messages
  const queryMonth = (q) => {
    if (q === undefined || q === '') return lastMonth();
    if (typeof q !== 'string' || !MONTH.test(q)) throw err('Pick a month');
    if (q > localToday().slice(0, 7)) throw err('That month has not started yet.');
    return q;
  };
  h.depositsUncovered = depositsUncovered;

  staff.get('/deposits/month', owner, (req, res) => res.json(depMonthView(queryMonth(req.query.month))));
  staff.post('/deposits/month/reconcile', owner, (req, res) => {
    const m = req.body?.month;
    if (typeof m !== 'string' || !MONTH.test(m)) throw err('Pick a month');
    if (m >= localToday().slice(0, 7)) throw err('You can only reconcile a month that has ended.');
    const n = req.body?.note;
    if (n !== undefined && n !== null && typeof n !== 'string') throw err('Write the note as text');
    const note = typeof n === 'string' ? n.trim() : '';
    if (note.length > 200) throw err('Keep the note to 200 characters or fewer');
    if (reconRow(m)) throw err(`${monthLabel(m)} is already reconciled.`, 409);
    const v = depMonthView(m);
    db.prepare('INSERT INTO deposit_reconciles (month, by_id, by_name, note, diff_cents, unexplained_cents) VALUES (?,?,?,?,?,?)')
      .run(m, req.user.id, req.user.name, note, v.totals.diffCents, v.totals.unexplainedCents);
    const u = v.totals.unexplainedCents;
    const how = u === 0 ? 'everything matched' : `${fmt(Math.abs(u))} ${u < 0 ? 'short' : 'over'} after fees`;
    audit(req.user, 'deposit.reconcile', `${monthLabel(m)}: ${how}${v.uncovered.length ? `, ${plural(new Set(v.uncovered.map((x) => x.date)).size, 'day', 'days')} without a deposit` : ''}`, clientIp(req));
    notifyStaff('cash');
    res.json(depMonthView(m));
  });
  staff.delete('/deposits/month/reconcile', owner, (req, res) => {
    const m = req.query.month;
    if (typeof m !== 'string' || !MONTH.test(m)) throw err('Pick a month');
    if (!reconRow(m)) throw err(`${monthLabel(m)} is not reconciled.`, 409);
    assertOpen(`${m}-01`);
    db.prepare('DELETE FROM deposit_reconciles WHERE month = ?').run(m);
    audit(req.user, 'deposit.unreconcile', monthLabel(m), clientIp(req)); notifyStaff('cash');
    res.json(depMonthView(m));
  });
}
