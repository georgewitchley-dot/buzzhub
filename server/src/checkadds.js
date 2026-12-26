// Round 38 (checkadds): corkage and cake-cutting fees, container deposits and bag fees, food and drink pairings, the
// lost sales log, and cash drop alerts when a drawer holds too much cash.
// Fees go into orders.fee_cents (untaxed, already part of every total and payment), so the kitchen never sees them;
// check_fees keeps the breakdown for reports.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { assertOpenOrder } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { orderHooks } from './commerce.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS check_fees (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, qty INTEGER NOT NULL,
    unit_cents INTEGER NOT NULL, cents INTEGER NOT NULL, waived_cents INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_check_fees_order ON check_fees(order_id);
  CREATE INDEX IF NOT EXISTS idx_check_fees_at ON check_fees(at);
  CREATE TABLE IF NOT EXISTS item_fees (item_id INTEGER PRIMARY KEY, cents INTEGER NOT NULL, label TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS item_pairings (item_id INTEGER NOT NULL, pair_id INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (item_id, pair_id));
  CREATE TABLE IF NOT EXISTS lost_sales (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER, name TEXT NOT NULL, qty INTEGER NOT NULL, reason TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_lost_sales_at ON lost_sales(at);
  CREATE TABLE IF NOT EXISTS cash_drop_alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, level INTEGER NOT NULL, expected_cents INTEGER NOT NULL, at TEXT NOT NULL, cleared_at TEXT);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const r1 = (x) => Math.round(x * 10) / 10;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rangeQ = (q, days) => {
  const today = localToday();
  const to = validDay(q.to) && q.to <= today ? q.to : today;
  let from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -(days - 1));
  if (from < addDays(to, -365)) from = addDays(to, -365);
  return { from, to, start: dayBounds(from).start, end: dayBounds(to).end };
};
const minutesBetween = (a, b) => Math.round((Date.parse(`${b.replace(' ', 'T')}Z`) - Date.parse(`${a.replace(' ', 'T')}Z`)) / 60000);
const LOST_REASONS = ['sold_out', 'not_on_menu', 'too_long', 'price', 'other'];

/** Container deposits (per item) and the bag fee (orders not eaten here) at the moment an order is rung. */
orderHooks.inserted.push((orderId, lines, createdBy) => {
  const s = getSettings(); const at = nowSql(); const rows = [];
  const fees = new Map(db.prepare('SELECT * FROM item_fees').all().map((f) => [f.item_id, f]));
  const per = new Map();
  for (const l of lines) { const f = l.item_id ? fees.get(l.item_id) : null; if (f) per.set(f.item_id, (per.get(f.item_id) || 0) + l.qty); }
  for (const [itemId, qty] of [...per.entries()].sort((a, b) => a[0] - b[0])) { const f = fees.get(itemId); rows.push({ kind: 'container', label: f.label, qty, unit: f.cents }); }
  const bag = Number(s.bag_fee_cents) || 0;
  if (bag > 0) { const o = db.prepare('SELECT fulfillment FROM orders WHERE id = ?').get(orderId); if (o && o.fulfillment && o.fulfillment !== 'dine_in') rows.push({ kind: 'bag', label: 'Bag fee', qty: 1, unit: bag }); }
  if (!rows.length) return;
  let sum = 0;
  for (const r of rows) {
    db.prepare('INSERT INTO check_fees (order_id, kind, label, qty, unit_cents, cents, user_id, at) VALUES (?,?,?,?,?,?,?,?)').run(orderId, r.kind, r.label, r.qty, r.unit, r.qty * r.unit, createdBy || null, at);
    sum += r.qty * r.unit;
  }
  db.prepare('UPDATE orders SET fee_cents = COALESCE(fee_cents,0) + ?, total_cents = total_cents + ? WHERE id = ?').run(sum, sum, orderId);
});

export function registerCheckAdds({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';

  /* ================= corkage and cake-cutting ================= */
  const byoView = (orderId) => {
    const rows = db.prepare("SELECT * FROM check_fees WHERE order_id = ? AND kind IN ('corkage','cake') ORDER BY kind DESC, id").all(orderId);
    return { corkage: rows.find((r) => r.kind === 'corkage') || null, cake: rows.find((r) => r.kind === 'cake') || null };
  };
  staff.get('/orders/:id/byo', (req, res) => {
    const o = db.prepare('SELECT id FROM orders WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404);
    const s = getSettings();
    res.json({ corkageCents: Number(s.corkage_cents) || 0, freeBottles: Number(s.corkage_free_bottles) || 0, cakeCents: Number(s.cake_fee_cents) || 0, ...byoView(o.id) });
  });
  staff.post('/orders/:id/byo', (req, res) => {
    const s = getSettings(); const cork = Number(s.corkage_cents) || 0; const cake = Number(s.cake_fee_cents) || 0; const free = Number(s.corkage_free_bottles) || 0;
    if (!cork && !cake) throw err('Corkage and cake fees are off. Turn them on in Settings.', 409);
    const b = parse(z.object({ bottles: z.number().int().min(0).max(50).default(0), cakeGuests: z.number().int().min(0).max(200).default(0), waive: z.boolean().default(false),
      note: z.string().trim().max(200).default('') }), req.body);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404);
    if (o.status === 'void') throw err('That order is void', 409);
    if (o.paid_at) throw err('That order is paid', 409);
    assertOpenOrder(o); // round 62
    if (b.bottles && !cork) throw err('Corkage is off');
    if (b.cakeGuests && !cake) throw err('The cake-cutting fee is off');
    if (b.waive && !isMgr(req.user)) throw Object.assign(err('A manager has to waive it', 403), { needsManager: true });
    if (b.waive && !b.note) throw err('Say why it is waived');
    const rows = [];
    if (b.bottles) { const charged = Math.max(0, b.bottles - free); rows.push({ kind: 'corkage', label: 'Corkage', qty: b.bottles, unit: cork, full: charged * cork }); }
    if (b.cakeGuests) rows.push({ kind: 'cake', label: 'Cake cutting', qty: b.cakeGuests, unit: cake, full: b.cakeGuests * cake });
    const old = db.prepare("SELECT COALESCE(SUM(cents),0) c FROM check_fees WHERE order_id = ? AND kind IN ('corkage','cake')").get(o.id).c;
    const now = rows.reduce((a, r) => a + (b.waive ? 0 : r.full), 0);
    db.transaction(() => {
      db.prepare("DELETE FROM check_fees WHERE order_id = ? AND kind IN ('corkage','cake')").run(o.id);
      for (const r of rows) db.prepare('INSERT INTO check_fees (order_id, kind, label, qty, unit_cents, cents, waived_cents, note, user_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(o.id, r.kind, r.label, r.qty, r.unit, b.waive ? 0 : r.full, b.waive ? r.full : 0, b.note, req.user.id, nowSql());
      db.prepare('UPDATE orders SET fee_cents = COALESCE(fee_cents,0) - ? + ?, total_cents = total_cents - ? + ? WHERE id = ?').run(old, now, old, now, o.id);
    })();
    audit(req.user, 'order.byo', `#${o.number} ${b.bottles} bottles, ${b.cakeGuests} cake guests ${b.waive ? `waived: ${b.note}` : money(now)}`, clientIp(req)); notifyStaff('orders');
    const after = db.prepare('SELECT total_cents FROM orders WHERE id = ?').get(o.id);
    res.json({ feeCents: now, totalCents: after.total_cents, ...byoView(o.id) });
  });

  /* ================= container deposits and bag fees ================= */
  staff.get('/item-fees', mgr, (req, res) => {
    res.json({ bagFeeCents: Number(getSettings().bag_fee_cents) || 0,
      items: db.prepare('SELECT f.item_id, f.cents, f.label, m.name, m.category FROM item_fees f JOIN menu_items m ON m.id = f.item_id ORDER BY m.category, m.name, f.item_id').all()
        .map((f) => ({ itemId: f.item_id, name: f.name, category: f.category, cents: f.cents, label: f.label })) });
  });
  staff.put('/item-fees/:itemId', mgr, (req, res) => {
    const m = db.prepare('SELECT id, name FROM menu_items WHERE id = ?').get(Number(req.params.itemId)); if (!m) throw err('Not found', 404);
    const b = parse(z.object({ cents: z.number().int().min(1).max(10_000), label: z.string().trim().min(1, 'Name the fee').max(40) }), req.body);
    db.prepare('INSERT INTO item_fees (item_id, cents, label) VALUES (?,?,?) ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents, label = excluded.label').run(m.id, b.cents, b.label);
    audit(req.user, 'fee.item', `${m.name}: ${b.label} ${money(b.cents)}`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });
  staff.delete('/item-fees/:itemId', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM item_fees WHERE item_id = ?').run(Number(req.params.itemId)); if (!r.changes) throw err('Not found', 404);
    notifyStaff('menu'); res.json({ ok: true });
  });
  staff.get('/check-fees', mgr, (req, res) => {
    const r = rangeQ(req.query, 31);
    const rows = db.prepare(`SELECT f.kind, f.label, SUM(f.qty) qty, SUM(f.cents) cents, SUM(f.waived_cents) waived, COUNT(DISTINCT f.order_id) orders FROM check_fees f JOIN orders o ON o.id = f.order_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ? GROUP BY f.kind, f.label`).all(r.start, r.end);
    const KINDS = ['container', 'bag', 'corkage', 'cake'];
    const kinds = KINDS.map((k) => { const xs = rows.filter((x) => x.kind === k); return { kind: k, qty: xs.reduce((a, x) => a + x.qty, 0), cents: xs.reduce((a, x) => a + x.cents, 0), waivedCents: xs.reduce((a, x) => a + x.waived, 0), orders: xs.reduce((a, x) => a + x.orders, 0) }; });
    const lines = rows.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || cmp(a.label, b.label)).map((x) => ({ kind: x.kind, label: x.label, qty: x.qty, cents: x.cents, waivedCents: x.waived, orders: x.orders }));
    const waived = db.prepare(`SELECT f.order_id, o.number, f.kind, f.waived_cents, f.note, u.name, f.at FROM check_fees f JOIN orders o ON o.id = f.order_id LEFT JOIN users u ON u.id = f.user_id
      WHERE f.waived_cents > 0 AND f.at >= ? AND f.at < ? ORDER BY f.at DESC, f.id DESC LIMIT 50`).all(r.start, r.end);
    res.json({ from: r.from, to: r.to, kinds, lines, totalCents: kinds.reduce((a, k) => a + k.cents, 0), waived });
  });

  /* ================= food and drink pairings ================= */
  const pairsOf = (itemId) => db.prepare('SELECT p.pair_id, p.note, m.name, m.price_cents, m.active FROM item_pairings p JOIN menu_items m ON m.id = p.pair_id WHERE p.item_id = ? ORDER BY p.sort, p.pair_id').all(itemId)
    .map((p) => ({ itemId: p.pair_id, name: p.name, priceCents: p.price_cents, active: Boolean(p.active), note: p.note }));
  staff.get('/pairings', mgr, (req, res) => {
    const r = rangeQ(req.query, 28);
    const dishes = db.prepare('SELECT DISTINCT p.item_id, m.name, m.category FROM item_pairings p JOIN menu_items m ON m.id = p.item_id ORDER BY m.category, m.name, p.item_id').all();
    const lines = db.prepare(`SELECT oi.order_id, oi.item_id FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.created_at >= ? AND o.created_at < ? AND oi.price_cents > 0 AND oi.item_id IS NOT NULL`).all(r.start, r.end);
    const byOrder = new Map(); for (const l of lines) { const s = byOrder.get(l.order_id) || new Set(); s.add(l.item_id); byOrder.set(l.order_id, s); }
    res.json({ from: r.from, to: r.to, dishes: dishes.map((d) => {
      const pairs = pairsOf(d.item_id); const ids = pairs.map((p) => p.itemId);
      let checks = 0; let paired = 0; const each = Object.fromEntries(ids.map((id) => [id, 0]));
      for (const s of byOrder.values()) { if (!s.has(d.item_id)) continue; checks += 1; let any = false; for (const id of ids) if (s.has(id)) { each[id] += 1; any = true; } if (any) paired += 1; }
      return { itemId: d.item_id, name: d.name, category: d.category, checks, paired, pct: checks ? r1((paired * 100) / checks) : null, pairs: pairs.map((p) => ({ ...p, checks: each[p.itemId] })) };
    }) });
  });
  staff.put('/pairings/:itemId', mgr, (req, res) => {
    const m = db.prepare('SELECT id, name FROM menu_items WHERE id = ?').get(Number(req.params.itemId)); if (!m) throw err('Not found', 404);
    const b = parse(z.object({ pairs: z.array(z.object({ itemId: z.number().int(), note: z.string().trim().max(80).default('') })).max(3, 'Pick at most 3 pairings') }), req.body);
    const ids = b.pairs.map((p) => p.itemId);
    if (new Set(ids).size !== ids.length) throw err('Each pairing once');
    if (ids.includes(m.id)) throw err('A dish cannot pair with itself');
    for (const id of ids) if (!db.prepare('SELECT 1 FROM menu_items WHERE id = ?').get(id)) throw err('Pick items from the menu');
    db.transaction(() => {
      db.prepare('DELETE FROM item_pairings WHERE item_id = ?').run(m.id);
      b.pairs.forEach((p, i) => db.prepare('INSERT INTO item_pairings (item_id, pair_id, note, sort) VALUES (?,?,?,?)').run(m.id, p.itemId, p.note, i));
    })();
    audit(req.user, 'menu.pairings', `${m.name}: ${ids.length}`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });
  // what to suggest for the dishes on a check (any staff, for the register and server station)
  staff.get('/pairings/for', (req, res) => {
    const ids = String(req.query.items || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
    const have = new Set(ids); const out = []; const seen = new Set();
    for (const id of [...new Set(ids)]) {
      const m = db.prepare('SELECT id, name FROM menu_items WHERE id = ?').get(id); if (!m) continue;
      const pairs = pairsOf(id).filter((p) => p.active && !have.has(p.itemId) && !seen.has(p.itemId));
      for (const p of pairs) seen.add(p.itemId);
      if (pairs.length) out.push({ itemId: id, name: m.name, pairs: pairs.map(({ active, ...p }) => p) });
    }
    res.json(out);
  });

  /* ================= lost sales ================= */
  staff.post('/lost-sales', (req, res) => {
    const b = parse(z.object({ itemId: z.number().int().nullable().default(null), name: z.string().trim().max(60).default(''), qty: z.number().int().min(1).max(50).default(1),
      reason: z.enum(LOST_REASONS), note: z.string().trim().max(200).default('') }), req.body);
    let name = b.name;
    if (b.itemId) { const m = db.prepare('SELECT name FROM menu_items WHERE id = ?').get(b.itemId); if (!m) throw err('Pick an item from the menu'); name = m.name; }
    else if (!name) throw err('Say what the guest wanted');
    const id = db.prepare('INSERT INTO lost_sales (item_id, name, qty, reason, note, user_id, at) VALUES (?,?,?,?,?,?,?)').run(b.itemId, name, b.qty, b.reason, b.note, req.user.id, nowSql()).lastInsertRowid;
    notifyStaff('lostsales'); res.json({ id });
  });
  staff.delete('/lost-sales/:id', (req, res) => {
    const l = db.prepare('SELECT * FROM lost_sales WHERE id = ?').get(idParam(req)); if (!l) throw err('Not found', 404);
    if (!isMgr(req.user) && l.user_id !== req.user.id) throw err('Not allowed', 403);
    db.prepare('DELETE FROM lost_sales WHERE id = ?').run(l.id); notifyStaff('lostsales'); res.json({ ok: true });
  });
  staff.get('/lost-sales', mgr, (req, res) => {
    const r = rangeQ(req.query, 28);
    const rows = db.prepare('SELECT l.*, u.name user_name, m.price_cents FROM lost_sales l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN menu_items m ON m.id = l.item_id WHERE l.at >= ? AND l.at < ? ORDER BY l.at DESC, l.id DESC').all(r.start, r.end);
    const items = new Map();
    for (const l of rows) {
      const key = l.item_id ? `i${l.item_id}` : `n${l.name.toLowerCase()}`;
      const g = items.get(key) || { itemId: l.item_id, name: l.name, onMenu: Boolean(l.item_id), qty: 0, times: 0, lostCents: 0, reasons: {} };
      g.qty += l.qty; g.times += 1; g.lostCents += l.item_id ? l.qty * (l.price_cents || 0) : 0; g.reasons[l.reason] = (g.reasons[l.reason] || 0) + l.qty; items.set(key, g);
    }
    const reasons = LOST_REASONS.map((k) => ({ reason: k, qty: rows.filter((l) => l.reason === k).reduce((a, l) => a + l.qty, 0) }));
    res.json({ from: r.from, to: r.to, total: { times: rows.length, qty: rows.reduce((a, l) => a + l.qty, 0), lostCents: [...items.values()].reduce((a, g) => a + g.lostCents, 0) }, reasons,
      items: [...items.values()].sort((a, b) => b.qty - a.qty || b.lostCents - a.lostCents || cmp(a.name, b.name)),
      recent: rows.slice(0, 50).map((l) => ({ id: l.id, itemId: l.item_id, name: l.name, qty: l.qty, reason: l.reason, note: l.note, by: l.user_name, at: l.at })) });
  });
  staff.get('/me/lost-sales', (req, res) => res.json(db.prepare('SELECT id, item_id, name, qty, reason, note, at FROM lost_sales WHERE user_id = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT 20')
    .all(req.user.id, dayBounds(localToday()).start)));

  /* ================= cash drop alerts ================= */
  const openSession = () => db.prepare('SELECT * FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1').get();
  /** Push managers when the open drawer goes over the limit, and again at each further multiple; clear once it is back under. */
  h.cashDropSweep = () => {
    const limit = Number(getSettings().cash_drop_limit_cents) || 0;
    const cs = openSession();
    if (!limit || !cs || !h.cashSummary) return null;
    const expected = h.cashSummary(cs).expectedCents;
    const level = expected > limit ? Math.floor((expected - 1) / limit) : 0;
    // alerts above the current level are done (the cash was dropped); a new rise alerts again
    db.prepare('UPDATE cash_drop_alerts SET cleared_at = ? WHERE session_id = ? AND cleared_at IS NULL AND level > ?').run(nowSql(), cs.id, level);
    if (level < 1) return { expected, level };
    const last = db.prepare('SELECT MAX(level) l FROM cash_drop_alerts WHERE session_id = ? AND cleared_at IS NULL').get(cs.id).l || 0;
    if (level > last) {
      db.prepare('INSERT INTO cash_drop_alerts (session_id, level, expected_cents, at) VALUES (?,?,?,?)').run(cs.id, level, expected, nowSql());
      pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: drop cash`, body: `The drawer has about ${money(expected)}, over the ${money(limit)} limit. Drop cash to the safe.`, tag: 'cash-drop', url: '/cash-drops' }).catch(() => {});
      notifyStaff('cash');
    }
    return { expected, level };
  };
  every('cash drop sweep', 2 * 60 * 1000, () => forEachLocation(() => h.cashDropSweep()).catch(() => {}));
  const dropView = () => {
    const limit = Number(getSettings().cash_drop_limit_cents) || 0; const cs = openSession();
    const expected = cs && h.cashSummary ? h.cashSummary(cs).expectedCents : null;
    const since = dayBounds(addDays(localToday(), -29)).start;
    const alerts = db.prepare('SELECT a.*, s.opened_at FROM cash_drop_alerts a JOIN cash_sessions s ON s.id = a.session_id WHERE a.at >= ? ORDER BY a.at DESC, a.id DESC LIMIT 100').all(since)
      .map((a) => ({ id: a.id, sessionId: a.session_id, level: a.level, expectedCents: a.expected_cents, at: a.at, clearedAt: a.cleared_at, minutes: a.cleared_at ? minutesBetween(a.at, a.cleared_at) : null }));
    const done = alerts.filter((a) => a.minutes !== null);
    const drops = db.prepare("SELECT m.amount_cents, m.reason, m.at, u.name FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.kind = 'out' AND LOWER(m.reason) LIKE '%drop%' AND m.at >= ? ORDER BY m.at DESC, m.id DESC LIMIT 50").all(since);
    return { limitCents: limit, drawer: cs ? { open: true, expectedCents: expected, overCents: limit && expected !== null ? Math.max(0, expected - limit) : 0, needsDrop: Boolean(limit) && expected !== null && expected > limit } : { open: false },
      alerts, avgMinutesToDrop: done.length ? Math.round(done.reduce((a, x) => a + x.minutes, 0) / done.length) : null, openAlerts: alerts.filter((a) => !a.clearedAt).length, drops, safeLog: getSettings().safe_log_enabled === '1' };
  };
  staff.get('/cash-drops', mgr, (req, res) => res.json(dropView()));
  staff.post('/cash-drops/check', mgr, (req, res) => { h.cashDropSweep(); res.json(dropView()); });
  // a drop straight from the drawer when the safe log is off (with the safe log on, drop from the Safe page so it is witnessed)
  staff.post('/cash-drops', mgr, (req, res) => {
    if (getSettings().safe_log_enabled === '1') throw err('The safe log is on. Drop the cash from the Safe page so it is counted into the safe.', 409);
    const cs = openSession(); if (!cs) throw err('Open the drawer first', 409);
    const b = parse(z.object({ amountCents: z.number().int().min(1).max(10_000_000), note: z.string().trim().max(60).default('') }), req.body);
    const expected = h.cashSummary ? h.cashSummary(cs).expectedCents : null;
    if (expected !== null && b.amountCents > expected) throw err(`The drawer should only have ${money(expected)}`);
    db.prepare("INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES (?, 'out', ?, ?, ?, ?)").run(cs.id, b.amountCents, b.note ? `Cash drop: ${b.note}` : 'Cash drop', req.user.id, nowSql());
    audit(req.user, 'cash.drop', money(b.amountCents), clientIp(req)); h.cashDropSweep(); notifyStaff('cash'); res.json(dropView());
  });
}
