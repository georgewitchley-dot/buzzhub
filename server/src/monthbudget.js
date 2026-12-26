// Monthly spending budgets (round 63). The owner sets a dollar budget per spending type (monthly_budgets: one row per
// type, the same every month; the weekly purchase budget as a % of sales in ledger.js stays as it is).
// The spending types are every category used by supplier bills (owner.js), paid-outs (ledger.js) and recurring bills
// (books.js), in BUDGET_CATS order. Spent in a month =
//   supplier bills that are not void, by their bill date
// + paid-outs (cash taken out of the drawer), by the local day they were taken; a paid-out with no category counts as "other"
// + recurring bill payments, by the day they were paid (the bill's category)
// + petty cash spends (round 64, pettycash.js), by the day they were spent
// GET /budgets/monthly?month=YYYY-MM (managers, owners and accountants; default this month): per type the budget, spent
// (and the four parts: billsCents, paidOutsCents, recurringCents, pettyCents), pct, left, the month-end projection at the current pace (this month: spent / days gone x days
// in the month; a past or future month: what is spent) and a status ('none' without a budget, 'ok', 'near' from 80%,
// 'over' from 100%); a type shows when it has a budget or spending that month. Totals cover all spending, and pct /
// left the budgeted types only.
// PUT /budgets/monthly {food: 250000, drinks: null, ...} (owner): sets the types given (whole cents 1..100000000, null
// removes it); audited budget.monthly.
// Job "monthly budget alerts" (hourly, key monthly-budget): one push to the owners (tag budget:month:<YYYY-MM>:<type>:<80|100>,
// the "money" kind like the weekly budget sweep; kept in budget_alerts) when a type passes 80% and again at 100% this
// month; jumping straight past 100% sends only the 100% one.
// POST /budgets/monthly/check (owner) runs the alerts now for this location ({sent}).
// Needs you budget-over-<type> (soon, store/suppliers) while a type is at or over 100% this month.
// Port: backend/internal/server/monthbudget.go (migration 0090).
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS monthly_budgets (category TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL, updated_by INTEGER, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS budget_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);`);
});

export const BUDGET_CATS = ['food', 'drinks', 'supplies', 'equipment', 'repairs', 'rent', 'utilities', 'services', 'delivery', 'tips', 'loan', 'lease',
  'insurance', 'subscription', 'tax', 'other'];
const MAX_CENTS = 100_000_000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const labelOf = (k) => k[0].toUpperCase() + k.slice(1);
const r1 = (x) => Math.round(x * 10) / 10;
const money = (c) => `$${(c / 100).toFixed(2)}`;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const catOf = (c) => (BUDGET_CATS.includes(c) ? c : 'other');

/** The month's spending per type: { food: { bills, paidOuts, recurring, petty }, ... } */
export function spendIn(ym) {
  const first = `${ym}-01`; const last = `${ym}-${String(dim(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)))).padStart(2, '0')}`;
  const out = {};
  const add = (c, part, cents) => { const k = catOf(c); out[k] = out[k] || { bills: 0, paidOuts: 0, recurring: 0, petty: 0 }; out[k][part] += cents; };
  for (const r of db.prepare("SELECT category, SUM(amount_cents) c FROM supplier_bills WHERE status <> 'void' AND bill_date >= ? AND bill_date <= ? GROUP BY category").all(first, last)) add(r.category, 'bills', r.c);
  const start = dayBounds(first).start; const end = dayBounds(last).end;
  for (const r of db.prepare("SELECT p.category, SUM(m.amount_cents) c FROM cash_moves m LEFT JOIN paidout_info p ON p.move_id = m.id WHERE m.kind = 'out' AND m.at >= ? AND m.at < ? GROUP BY p.category").all(start, end)) add(r.category, 'paidOuts', r.c);
  for (const r of db.prepare('SELECT b.category, SUM(p.amount_cents) c FROM recurring_paid p LEFT JOIN recurring_bills b ON b.id = p.bill_id WHERE p.paid_on >= ? AND p.paid_on <= ? GROUP BY b.category').all(first, last)) add(r.category, 'recurring', r.c);
  for (const r of db.prepare("SELECT category, SUM(amount_cents) c FROM petty_cash WHERE kind = 'spend' AND day >= ? AND day <= ? GROUP BY category").all(first, last)) add(r.category, 'petty', r.c);
  return out;
}

export function budgetsSet() {
  return Object.fromEntries(db.prepare('SELECT category, amount_cents FROM monthly_budgets').all().filter((r) => BUDGET_CATS.includes(r.category)).map((r) => [r.category, r.amount_cents]));
}

/** The month's budgets view. */
export function monthView(ym, today = localToday()) {
  const cur = today.slice(0, 7); const days = dim(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)));
  const gone = ym === cur ? Number(today.slice(8, 10)) : ym < cur ? days : 0;
  const bud = budgetsSet(); const sp = spendIn(ym);
  const categories = BUDGET_CATS.filter((k) => bud[k] !== undefined || sp[k]).map((k) => {
    const s = sp[k] || { bills: 0, paidOuts: 0, recurring: 0, petty: 0 }; const spent = s.bills + s.paidOuts + s.recurring + s.petty;
    const b = bud[k] ?? null;
    const projected = ym === cur ? Math.round((spent * days) / gone) : spent;
    const status = b === null ? 'none' : spent >= b ? 'over' : spent * 100 >= b * 80 ? 'near' : 'ok';
    return { key: k, label: labelOf(k), budgetCents: b, spentCents: spent, billsCents: s.bills, paidOutsCents: s.paidOuts, recurringCents: s.recurring, pettyCents: s.petty,
      pct: b === null ? null : r1((spent / b) * 100), leftCents: b === null ? null : b - spent, projectedCents: projected, projectedOver: b !== null && projected > b, status };
  });
  const withB = categories.filter((c) => c.budgetCents !== null);
  const budget = withB.reduce((a, c) => a + c.budgetCents, 0); const bSpent = withB.reduce((a, c) => a + c.spentCents, 0);
  const totals = { budgetCents: budget, spentCents: categories.reduce((a, c) => a + c.spentCents, 0), budgetedSpentCents: bSpent, pct: budget ? r1((bSpent / budget) * 100) : null,
    leftCents: withB.length ? budget - bSpent : null, projectedCents: categories.reduce((a, c) => a + c.projectedCents, 0) };
  return { month: ym, monthName: monthName(ym), current: ym === cur, today, daysInMonth: days, daysGone: gone, categories, totals,
    allCategories: BUDGET_CATS.map((k) => ({ key: k, label: labelOf(k), budgetCents: bud[k] ?? null })) };
}

/** Needs you: the types at or over their budget this month. */
export function budgetsOver(today = localToday()) {
  return monthView(today.slice(0, 7), today).categories.filter((c) => c.status === 'over').map((c) => ({ key: c.key, label: c.label, pct: c.pct,
    title: `${c.label} spending is at ${c.pct}% of this month's budget`,
    detail: `${money(c.spentCents)} spent of the ${money(c.budgetCents)} budget for ${monthName(today.slice(0, 7))}. See Supplier bills, Monthly budgets.` }));
}

/** The hourly alerts: one push per type and level (80%, 100%) per month. Returns how many pushes went out. */
export async function monthBudgetAlerts() {
  let sent = 0;
  const today = localToday(); const ym = today.slice(0, 7);
  const v = monthView(ym, today); const biz = getSettings().business_name;
  for (const c of v.categories) {
    if (c.status !== 'near' && c.status !== 'over') continue;
    const key = (lvl) => `budget:month:${ym}:${c.key}:${lvl}`;
    const ins = (lvl) => db.prepare('INSERT OR IGNORE INTO budget_alerts (key, at) VALUES (?,?)').run(key(lvl), nowSql()).changes > 0;
    const new80 = ins(80); const new100 = c.status === 'over' ? ins(100) : false;
    const lvl = new100 ? 100 : c.status === 'near' && new80 ? 80 : 0;
    if (!lvl) continue;
    sent += 1;
    await pushToUsers(['owner'], { title: lvl === 100 ? `${biz}: ${c.label} spending is over this month's budget` : `${biz}: ${c.label} spending is at ${c.pct}% of this month's budget`,
      body: `${money(c.spentCents)} spent of the ${money(c.budgetCents)} budget for ${monthName(ym)}.`, tag: `budget:month:${ym}:${c.key}:${lvl}`, url: '/supplier-bills' }).catch(() => {});
  }
  return sent;
}

export function registerMonthBudget({ staff, h }) {
  const { wrap, clientIp, requireAuth, notifyStaff } = h;
  h.monthBudgetsOver = budgetsOver; // Needs you (autopilot.js)
  h.monthBudgetAlerts = monthBudgetAlerts;
  staff.get('/budgets/monthly', requireAuth('manager'), (req, res) => {
    const q = req.query.month;
    let ym = localToday().slice(0, 7);
    if (q !== undefined) {
      if (typeof q !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(q) || q < '2000-01' || q > '2100-12') throw err('Pick a month like 2026-01');
      ym = q;
    }
    res.json(monthView(ym));
  });
  staff.put('/budgets/monthly', requireAuth('owner'), (req, res) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b) || !Object.keys(b).length) throw err('Nothing to change');
    const unknown = Object.keys(b).filter((k) => !BUDGET_CATS.includes(k)).sort();
    if (unknown.length) throw err(`There is no spending type called ${unknown[0]}`);
    const ch = BUDGET_CATS.filter((k) => k in b);
    for (const k of ch) {
      const v = b[k];
      if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_CENTS)) throw err(`Give ${labelOf(k)} an amount from $0.01 to $1,000,000, or leave it empty to remove it`);
    }
    db.transaction(() => {
      for (const k of ch) {
        if (b[k] === null) db.prepare('DELETE FROM monthly_budgets WHERE category = ?').run(k);
        else db.prepare('INSERT INTO monthly_budgets (category, amount_cents, updated_by, updated_at) VALUES (?,?,?,?) ON CONFLICT(category) DO UPDATE SET amount_cents = excluded.amount_cents, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
          .run(k, b[k], req.user.id, nowSql());
      }
    })();
    audit(req.user, 'budget.monthly', ch.map((k) => `${labelOf(k)} ${b[k] === null ? 'removed' : money(b[k])}`).join(', '), clientIp(req));
    notifyStaff('bills');
    res.json(monthView(localToday().slice(0, 7)));
  });
  // run the alerts now (this location), like the hourly job does
  staff.post('/budgets/monthly/check', requireAuth('owner'), wrap(async (req, res) => { res.json({ sent: await monthBudgetAlerts() }); }));
  every('monthly budget alerts', 3_600_000, () => forEachLocation(() => monthBudgetAlerts()).catch(() => {}));
}
