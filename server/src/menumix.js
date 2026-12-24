// Menu mix shift: each dish's share of sales (by quantity and by money) in a period against the period before, with the
// change in share points, the biggest gainers and losers, dishes new to the menu, dishes that did not sell at all this
// period, and the same per category. Managers and owners, on the Menu engineering page.
//
// Periods (?period=):
//  - month (default): this month so far (the 1st to today) against the same days last month (the 1st to the same day
//    number, or the last day of last month when it is shorter).
//  - 4w: the last 4 weeks (today and the 27 days before) against the 4 weeks before that.
//
// Where the numbers come from: order_items of paid, non-void orders (paid_at set and status not void, the same filter
// as the best sellers on the Command Center), by the local day the order was paid. Quantity is order_items.qty, money
// is qty x price_cents. Items are matched by menu item; lines with no menu item are matched by their name.
// Shares are kept in tenths of a percent (rounded), so a change of points is the difference of the two shown shares.
//  - New to the menu: sold this period and never sold (paid, not void) before this period started.
//  - Not sold this period: dishes on the menu with no sales this period, and dishes that sold in the period before but
//    not this period.
import { db, localToday } from './db.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const pad = (n) => String(n).padStart(2, '0');
const PAID = "o.paid_at IS NOT NULL AND o.status <> 'void'";
const LIMIT = 5;

export function menuMixPeriods(periodIn, today) {
  const period = periodIn === '4w' ? '4w' : 'month';
  if (period === '4w') {
    return { period, current: { from: addDays(today, -27), to: today, label: 'Last 4 weeks' }, previous: { from: addDays(today, -55), to: addDays(today, -28), label: 'The 4 weeks before' } };
  }
  const y = Number(today.slice(0, 4)); const m = Number(today.slice(5, 7)); const d = Number(today.slice(8, 10));
  const py = m === 1 ? y - 1 : y; const pm = m === 1 ? 12 : m - 1;
  const dim = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  return { period, current: { from: `${today.slice(0, 8)}01`, to: today, label: 'This month so far' },
    previous: { from: `${py}-${pad(pm)}-01`, to: `${py}-${pad(pm)}-${pad(Math.min(d, dim))}`, label: 'The same days last month' } };
}

const share = (part, total) => (total > 0 ? Math.round((part * 1000) / total) : 0); // tenths of a percent
const pctText = (t) => `${t / 10}%`;
const pointsText = (d) => { const a = Math.abs(d); return `${d > 0 ? '+' : '-'}${a / 10} point${a === 10 ? '' : 's'}`; };
function shiftText(name, before, now, what) {
  if (before === now) return `${name} stayed at ${pctText(now)} of ${what}`;
  return `${name} went from ${pctText(before)} to ${pctText(now)} of ${what}: ${pointsText(now - before)}`;
}

function soldIn(from, to) {
  return db.prepare(`SELECT oi.item_id, oi.name, SUM(oi.qty) qty, SUM(oi.qty * oi.price_cents) cents FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE ${PAID} AND localdate(o.paid_at) BETWEEN ? AND ? GROUP BY oi.item_id, oi.name`).all(from, to);
}
const keyOf = (itemId, name) => (itemId === null || itemId === undefined ? `name:${name}` : `item:${itemId}`);
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// range: { period, current, previous } to use instead of the named periods (the weekly owner report uses a 7-day one).
export function menuMix(periodIn, range) {
  const { period, current, previous } = range || menuMixPeriods(periodIn, localToday());
  const menu = new Map(db.prepare('SELECT id, name, category, active FROM menu_items').all().map((m) => [m.id, m]));
  const dishes = new Map();
  const dish = (itemId, name) => {
    const key = keyOf(itemId, name);
    let x = dishes.get(key);
    if (!x) {
      const m = itemId === null || itemId === undefined ? null : menu.get(itemId);
      x = { key, itemId: m ? m.id : (itemId ?? null), name: m ? m.name : name, category: m ? m.category : 'Other', onMenu: Boolean(m && m.active === 1),
        qty: 0, cents: 0, prevQty: 0, prevCents: 0 };
      dishes.set(key, x);
    } else if (!menu.get(itemId) && name < x.name) x.name = name;
    return x;
  };
  for (const r of soldIn(current.from, current.to)) { const x = dish(r.item_id, r.name); x.qty += r.qty; x.cents += r.cents; }
  for (const r of soldIn(previous.from, previous.to)) { const x = dish(r.item_id, r.name); x.prevQty += r.qty; x.prevCents += r.cents; }
  for (const m of menu.values()) if (m.active === 1) dish(m.id, m.name);
  const earlier = new Set(db.prepare(`SELECT DISTINCT oi.item_id, oi.name FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE ${PAID} AND localdate(o.paid_at) < ?`)
    .all(current.from).map((r) => keyOf(r.item_id, r.name)));

  const list = [...dishes.values()];
  const tot = { qty: 0, cents: 0, prevQty: 0, prevCents: 0 };
  for (const x of list) { tot.qty += x.qty; tot.cents += x.cents; tot.prevQty += x.prevQty; tot.prevCents += x.prevCents; }
  const shares = (x) => {
    const qtyShare = share(x.qty, tot.qty); const prevQtyShare = share(x.prevQty, tot.prevQty);
    const moneyShare = share(x.cents, tot.cents); const prevMoneyShare = share(x.prevCents, tot.prevCents);
    return { qtyShare: qtyShare / 10, prevQtyShare: prevQtyShare / 10, qtyPoints: (qtyShare - prevQtyShare) / 10,
      moneyShare: moneyShare / 10, prevMoneyShare: prevMoneyShare / 10, moneyPoints: (moneyShare - prevMoneyShare) / 10,
      t: { qtyShare, prevQtyShare, moneyShare, prevMoneyShare } };
  };
  const rows = list.map((x) => {
    const s = shares(x); const { t } = s; delete s.t;
    const isNew = x.qty > 0 && !earlier.has(x.key);
    const notSold = x.qty === 0;
    let text;
    if (isNew) text = `${x.name} is new: ${pctText(t.moneyShare)} of sales so far`;
    else if (notSold) text = x.prevQty > 0 ? `${x.name} did not sell this period (it was ${pctText(t.prevMoneyShare)} of sales before)` : `${x.name} did not sell in either period`;
    else text = shiftText(x.name, t.prevMoneyShare, t.moneyShare, 'sales');
    return { ...x, ...s, isNew, notSold, text, qtyText: shiftText(x.name, t.prevQtyShare, t.qtyShare, 'dishes sold') };
  }).filter((x) => x.qty > 0 || x.prevQty > 0 || x.onMenu)
    .sort((a, b) => b.cents - a.cents || b.prevCents - a.prevCents || byName(a, b));

  const moved = rows.filter((x) => x.qty > 0 || x.prevQty > 0);
  const gainers = moved.filter((x) => x.moneyPoints > 0).sort((a, b) => b.moneyPoints - a.moneyPoints || b.qtyPoints - a.qtyPoints || byName(a, b)).slice(0, LIMIT);
  const losers = moved.filter((x) => x.moneyPoints < 0).sort((a, b) => a.moneyPoints - b.moneyPoints || a.qtyPoints - b.qtyPoints || byName(a, b)).slice(0, LIMIT);
  const newDishes = rows.filter((x) => x.isNew);
  const notSold = rows.filter((x) => x.notSold).sort((a, b) => b.prevCents - a.prevCents || byName(a, b));

  const cats = new Map();
  for (const x of rows) {
    const c = cats.get(x.category) || { category: x.category, name: x.category, key: x.category, dishes: 0, qty: 0, cents: 0, prevQty: 0, prevCents: 0 };
    c.dishes += 1; c.qty += x.qty; c.cents += x.cents; c.prevQty += x.prevQty; c.prevCents += x.prevCents; cats.set(x.category, c);
  }
  const categories = [...cats.values()].map((c) => {
    const s = shares(c); const { t } = s; delete s.t;
    const { name, key, ...rest } = c;
    return { ...rest, ...s, text: shiftText(c.category, t.prevMoneyShare, t.moneyShare, 'sales') };
  }).sort((a, b) => b.cents - a.cents || b.prevCents - a.prevCents || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));

  return { period, current, previous,
    totals: { qty: tot.qty, cents: tot.cents, prevQty: tot.prevQty, prevCents: tot.prevCents },
    dishes: rows, gainers, losers, newDishes, notSold, categories };
}

export function registerMenuMix({ staff, h }) {
  staff.get('/menu-mix', h.requireAuth('manager'), (req, res) => res.json(menuMix(req.query.period)));
}
