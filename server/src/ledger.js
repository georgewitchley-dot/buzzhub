// Round 35 (ledger): theoretical vs actual food cost, a menu price simulator, a weekly purchase budget, paid-out
// categories and receipts, paid time off accrual, and product recalls.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, localDateOf, forEachLocation } from './db.js';
import { assertOpen, assertOpenAt } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS paidout_info (move_id INTEGER PRIMARY KEY, category TEXT NOT NULL DEFAULT 'other', vendor TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS budget_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pto_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, hours REAL NOT NULL, day TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS recalls (id INTEGER PRIMARY KEY AUTOINCREMENT, product TEXT NOT NULL, supplier_id INTEGER, ingredient_id INTEGER, lots TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '', notice_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_by INTEGER, created_at TEXT NOT NULL, closed_by INTEGER, closed_at TEXT);
  CREATE TABLE IF NOT EXISTS recall_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, recall_id INTEGER NOT NULL, action TEXT NOT NULL, qty REAL, note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_pto_user ON pto_entries(user_id, at);
  CREATE INDEX IF NOT EXISTS idx_recall_actions ON recall_actions(recall_id, id);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const ms = (ts) => Date.parse(`${ts.replace(' ', 'T')}Z`);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const dayField = (msg) => z.string().refine(validDay, msg);
const mondayOf = (d) => addDays(d, -((new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7));
// a from/to pair from the query: to no later than today, from defaults to `days` before and is at most 92 days back
const rangeQ = (q, days) => {
  const today = localToday();
  const to = validDay(q.to) && q.to <= today ? q.to : today;
  let from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -(days - 1));
  if (from < addDays(to, -91)) from = addDays(to, -91);
  return { from, to, start: dayBounds(from).start, end: dayBounds(to).end };
};
const salesIn = (start, end) => db.prepare("SELECT COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND paid_at >= ? AND paid_at < ?").get(start, end).c;

export function registerLedger({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');
  const biz = () => getSettings().business_name;

  /* ================= theoretical vs actual food cost ================= */
  // Sales already take each recipe's ingredients out of stock, so between counts the stock on hand is "theoretical".
  // A count that finds less than that is the unexplained part: over-portioning, unlogged waste, theft or a wrong recipe.
  staff.get('/food-cost', mgr, (req, res) => {
    const { from, to, start, end } = rangeQ(req.query, 7);
    const moves = db.prepare('SELECT ingredient_id, delta, reason FROM ingredient_moves WHERE at >= ? AND at < ? ORDER BY id').all(start, end);
    const ings = db.prepare('SELECT id, name, unit, cost_cents FROM ingredients ORDER BY id').all();
    const by = new Map();
    for (const m of moves) {
      const t = by.get(m.ingredient_id) || { sold: 0, wasted: 0, gap: 0, counts: 0 };
      const why = m.reason || '';
      if (why === 'sale' || why === 'void') t.sold -= m.delta;
      else if (why === 'waste' || why.startsWith('waste')) t.wasted -= m.delta;
      else if (why === 'count') { t.gap += m.delta; t.counts += 1; }
      by.set(m.ingredient_id, t);
    }
    const rows = ings.filter((g) => by.has(g.id)).map((g) => {
      const t = by.get(g.id); const cost = g.cost_cents || 0;
      return { id: g.id, name: g.name, unit: g.unit, costCents: r2(cost), sold: r2(t.sold), wasted: r2(t.wasted), countGap: r2(t.gap), counts: t.counts, counted: t.counts > 0,
        theoreticalCents: Math.round(t.sold * cost), wasteCents: Math.round(t.wasted * cost), unexplainedCents: Math.round(-t.gap * cost), unexplainedPct: t.sold > 0 ? r1((-t.gap / t.sold) * 100) : null };
    }).filter((x) => x.sold || x.wasted || x.counts)
      .sort((a, b) => b.unexplainedCents - a.unexplainedCents || cmp(a.name, b.name) || a.id - b.id);
    const sum = (k) => rows.reduce((a, x) => a + x[k], 0);
    const sales = salesIn(start, end);
    const theo = sum('theoreticalCents'); const waste = sum('wasteCents'); const unexplained = sum('unexplainedCents'); const actual = theo + waste + unexplained;
    res.json({ from, to, salesCents: sales, theoreticalCents: theo, wasteCents: waste, unexplainedCents: unexplained, actualCents: actual,
      theoreticalPct: sales ? r1((theo / sales) * 100) : null, actualPct: sales ? r1((actual / sales) * 100) : null,
      notCounted: rows.filter((x) => x.sold > 0 && !x.counted).length, list: rows });
  });

  /* ================= menu price simulator ================= */
  const recipeCost = () => {
    const out = {};
    for (const r of db.prepare('SELECT r.item_id, r.qty, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id ORDER BY r.item_id, r.ingredient_id').all()) out[r.item_id] = (out[r.item_id] || 0) + r.qty * (r.cost_cents || 0);
    return out;
  };
  const soldBetween = (itemId, a, b) => db.prepare("SELECT COALESCE(SUM(i.qty),0) q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id = ? AND o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ?").get(itemId, a, b).q;
  // how much sales moved after past price changes: % change in sales per day over % change in price, 28 days either side
  const elasticity = () => {
    const now = Date.now(); const sql = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
    const es = [];
    for (const c of db.prepare('SELECT * FROM price_changes WHERE at >= ? ORDER BY id').all(sql(now - 365 * 86400000))) {
      const t = ms(c.at); const afterDays = Math.min(28, Math.floor((now - t) / 86400000));
      if (afterDays < 14 || !c.old_cents || c.old_cents === c.new_cents) continue;
      const before = soldBetween(c.item_id, sql(t - 28 * 86400000), c.at) / 28;
      const after = soldBetween(c.item_id, c.at, sql(t + afterDays * 86400000)) / afterDays;
      if (!before) continue;
      const e = ((after - before) / before) / ((c.new_cents - c.old_cents) / c.old_cents);
      es.push(Math.max(-3, Math.min(0.5, e)));
    }
    return { measured: es.length ? r2(es.reduce((a, x) => a + x, 0) / es.length) : null, changes: es.length };
  };
  const simItems = (days) => {
    const start = dayBounds(addDays(localToday(), -(days - 1))).start; const cost = recipeCost();
    const sold = Object.fromEntries(db.prepare("SELECT i.item_id, SUM(i.qty) q, SUM(i.qty * i.price_cents) rev FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id IS NOT NULL AND o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at >= ? GROUP BY i.item_id").all(start).map((r) => [r.item_id, r]));
    return db.prepare('SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY category, sort, id').all().map((m) => {
      const c = cost[m.id] !== undefined ? Math.round(cost[m.id]) : null;
      return { id: m.id, name: m.name, category: m.category, priceCents: m.price_cents, costCents: c, foodPct: c !== null && m.price_cents ? r1((c / m.price_cents) * 100) : null, qty: sold[m.id]?.q || 0, revenueCents: sold[m.id]?.rev || 0 };
    });
  };
  const daysQ = (v, d) => Math.min(90, Math.max(7, Math.floor(Number(v)) || d));
  staff.get('/price-sim', mgr, (req, res) => {
    const days = daysQ(req.query.days, 28); const e = elasticity();
    res.json({ days, elasticity: { ...e, used: e.measured ?? -0.5 }, items: simItems(days) });
  });
  staff.post('/price-sim', mgr, (req, res) => {
    const b = parse(z.object({ days: z.number().int().min(7).max(90).default(28), elasticity: z.number().min(-3).max(0).optional(),
      changes: z.array(z.object({ itemId: z.number().int().positive(), priceCents: z.number().int().min(0).max(1_000_000) })).min(1, 'Change at least one price').max(300) }), req.body);
    const items = simItems(b.days); const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    for (const c of b.changes) if (!byId[c.itemId]) throw err('Unknown item');
    const e = b.elasticity ?? (elasticity().measured ?? -0.5);
    const next = Object.fromEntries(b.changes.map((c) => [c.itemId, c.priceCents]));
    const list = items.filter((i) => next[i.id] !== undefined).map((i) => {
      const np = next[i.id]; const pct = i.priceCents ? (np - i.priceCents) / i.priceCents : 0;
      const nq = Math.max(0, i.qty * (1 + e * pct)); const unit = i.costCents ?? 0;
      const rev = i.qty * i.priceCents; const nrev = Math.round(nq * np);
      return { id: i.id, name: i.name, oldCents: i.priceCents, newCents: np, qty: i.qty, newQty: r1(nq), revenueCents: rev, newRevenueCents: nrev, costCents: i.costCents,
        foodPct: i.foodPct, newFoodPct: i.costCents !== null && np ? r1((i.costCents / np) * 100) : null, profitCents: Math.round(rev - i.qty * unit), newProfitCents: Math.round(nrev - nq * unit), noRecipe: i.costCents === null };
    });
    const tot = (k) => list.reduce((a, x) => a + x[k], 0);
    res.json({ days: b.days, elasticity: e, list, totals: { revenueCents: tot('revenueCents'), newRevenueCents: tot('newRevenueCents'), profitCents: tot('profitCents'), newProfitCents: tot('newProfitCents') } });
  });

  /* ================= weekly purchase budget ================= */
  const CATS = ['food', 'drinks', 'supplies'];
  const budgets = () => { const s = getSettings(); return { food: Number(s.budget_food_pct) || 0, drinks: Number(s.budget_drinks_pct) || 0, supplies: Number(s.budget_supplies_pct) || 0 }; };
  const weekView = (week, cap) => {
    const to = addDays(week, 6); const sales = salesIn(dayBounds(week).start, dayBounds(cap && cap < to ? cap : to).end);
    const spend = {}; const pct = {}; const over = {}; const left = {};
    const bud = budgets();
    for (const c of CATS) {
      spend[c] = db.prepare("SELECT COALESCE(SUM(amount_cents),0) c FROM supplier_bills WHERE status <> 'void' AND category = ? AND bill_date >= ? AND bill_date <= ?").get(c, week, to).c;
      pct[c] = sales ? r1((spend[c] / sales) * 100) : null;
      over[c] = bud[c] > 0 && spend[c] > Math.round((sales * bud[c]) / 100);
      left[c] = bud[c] > 0 ? Math.round((sales * bud[c]) / 100) - spend[c] : null;
    }
    return { week, to, salesCents: sales, spend, pct, over, leftCents: left };
  };
  staff.get('/purchase-budget', owner, (req, res) => {
    const weeks = Math.min(26, Math.max(1, Math.floor(Number(req.query.weeks)) || 8));
    const today = localToday(); const cur = mondayOf(today);
    const list = []; for (let i = 0; i < weeks; i++) list.push(weekView(addDays(cur, -7 * i), today));
    res.json({ budgets: budgets(), today, list });
  });
  h.budgetSweep = async () => {
    const bud = budgets(); if (!CATS.some((c) => bud[c] > 0)) return;
    const today = localToday(); const w = weekView(mondayOf(today), today);
    for (const c of CATS) {
      if (!w.over[c]) continue;
      const key = `budget:${w.week}:${c}`;
      if (db.prepare('INSERT OR IGNORE INTO budget_alerts (key, at) VALUES (?,?)').run(key, nowSql()).changes) {
        await pushToUsers(['owner'], { title: `${biz()}: ${c} spending over budget`, body: `${c} bills this week are ${w.pct[c]}% of sales (budget ${bud[c]}%).`, tag: key, url: '/purchase-budget' }).catch(() => {});
      }
    }
  };
  every('budget sweep', 3_600_000, () => forEachLocation(() => h.budgetSweep()).catch(() => {}));

  /* ================= paid-outs: category, vendor and receipt ================= */
  const PO_CATS = ['food', 'drinks', 'supplies', 'repairs', 'delivery', 'tips', 'other'];
  const outMove = (id) => { const m = db.prepare("SELECT * FROM cash_moves WHERE id = ? AND kind = 'out'").get(id); if (!m) throw err('Not found', 404); return m; };
  staff.get('/paid-outs', mgr, (req, res) => {
    const { from, to, start, end } = rangeQ(req.query, 30);
    const rows = db.prepare("SELECT m.id, m.amount_cents, m.reason, m.at, u.name by_name, p.category, p.vendor, (SELECT 1 FROM assets a WHERE a.key = 'paidout:' || m.id) has_receipt FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN paidout_info p ON p.move_id = m.id WHERE m.kind = 'out' AND m.at >= ? AND m.at < ? ORDER BY m.at DESC, m.id DESC").all(start, end)
      .map((m) => ({ id: m.id, at: m.at, day: localDateOf(m.at), amountCents: m.amount_cents, reason: m.reason || '', by: m.by_name || null, category: m.category || null, vendor: m.vendor || '', receipt: !!m.has_receipt }));
    const group = (key) => { const g = new Map(); for (const x of rows) { const k = x[key] || 'none'; const t = g.get(k) || { key: k, count: 0, cents: 0 }; t.count += 1; t.cents += x.amountCents; g.set(k, t); } return [...g.values()].sort((a, b) => b.cents - a.cents || cmp(a.key, b.key)); };
    res.json({ from, to, count: rows.length, totalCents: rows.reduce((a, x) => a + x.amountCents, 0), noReceipt: rows.filter((x) => !x.receipt).length, noCategory: rows.filter((x) => !x.category).length,
      byCategory: group('category'), byPerson: group('by'), list: rows.slice(0, 300) });
  });
  staff.put('/paid-outs/:id', mgr, (req, res) => {
    const m = outMove(idParam(req)); const b = parse(z.object({ category: z.enum(PO_CATS), vendor: z.string().trim().max(60).default('') }), req.body);
    assertOpenAt(m.at); // round 62
    db.prepare('INSERT INTO paidout_info (move_id, category, vendor) VALUES (?,?,?) ON CONFLICT(move_id) DO UPDATE SET category = excluded.category, vendor = excluded.vendor').run(m.id, b.category, b.vendor);
    notifyStaff('cash'); res.json({ ok: true });
  });
  // whoever took the money out can add the receipt; managers can for anyone
  staff.put('/paid-outs/:id/receipt', (req, res) => {
    const m = outMove(idParam(req));
    if (req.user.role === 'staff' && m.user_id !== req.user.id) throw err('Not allowed', 403);
    const { dataUrl } = parse(z.object({ dataUrl: z.string().max(1_400_000) }), req.body);
    const x = /^data:(image\/(png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl); if (!x) throw err('Upload a photo or a PDF');
    const buf = Buffer.from(x[3], 'base64');
    const sig = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff], webp: [0x52, 0x49, 0x46, 0x46], undefined: [0x25, 0x50, 0x44, 0x46] }[x[2]];
    if (buf.length > 1_000_000 || !sig.every((v, i) => buf[i] === v)) throw err('That file is not valid (max 1 MB)');
    db.prepare("INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')").run(`paidout:${m.id}`, x[1], buf);
    audit(req.user, 'cash.receipt', `${(m.amount_cents / 100).toFixed(2)} ${m.reason || ''}`.trim(), clientIp(req)); notifyStaff('cash'); res.json({ ok: true });
  });
  staff.get('/paid-outs/:id/receipt', mgr, (req, res) => {
    const a = db.prepare('SELECT mime, data FROM assets WHERE key = ?').get(`paidout:${idParam(req)}`); if (!a) return res.status(404).json({ error: 'Not found' });
    res.set('Content-Type', a.mime).set('Cache-Control', 'private, max-age=3600').send(a.data);
  });
  staff.delete('/paid-outs/:id/receipt', mgr, (req, res) => { const m = outMove(idParam(req)); db.prepare('DELETE FROM assets WHERE key = ?').run(`paidout:${m.id}`); notifyStaff('cash'); res.json({ ok: true }); });

  /* ================= paid time off ================= */
  const ptoCfg = () => { const s = getSettings(); return { rate: Number(s.pto_hours_per_30) || 0, cap: Number(s.pto_cap_hours) || 0, start: validDay(s.pto_start) ? s.pto_start : '' }; };
  // earned as worked (closed shifts), capped at the most anyone can hold; uses and adjustments in the order they were entered
  const ptoOf = (uid) => {
    const c = ptoCfg();
    const ev = [];
    const since = c.start ? dayBounds(c.start).start : '0000';
    for (const s of db.prepare('SELECT clock_in, clock_out, break_minutes FROM shifts WHERE user_id = ? AND clock_out IS NOT NULL AND clock_in >= ? ORDER BY clock_out, id').all(uid, since)) {
      const hrs = Math.max(0, (ms(s.clock_out) - ms(s.clock_in)) / 3600000 - (s.break_minutes || 0) / 60);
      ev.push({ at: s.clock_out, ord: 0, kind: 'earn', hours: (hrs * c.rate) / 30 });
    }
    const entries = db.prepare('SELECT e.*, u.name by_name FROM pto_entries e LEFT JOIN users u ON u.id = e.created_by WHERE e.user_id = ? ORDER BY e.at, e.id').all(uid);
    for (const e of entries) ev.push({ at: e.at, ord: 1, kind: e.kind, hours: e.hours });
    ev.sort((a, b) => cmp(a.at, b.at) || a.ord - b.ord);
    let bal = 0; let earned = 0; let used = 0; let adjusted = 0;
    for (const e of ev) {
      if (e.kind === 'earn') { const room = c.cap > 0 ? Math.max(0, c.cap - bal) : Infinity; const add = Math.min(room, e.hours); bal += add; earned += add; }
      else if (e.kind === 'use') { bal -= e.hours; used += e.hours; }
      else { bal += e.hours; adjusted += e.hours; }
    }
    return { earned: r2(earned), used: r2(used), adjusted: r2(adjusted), balance: r2(bal), atCap: c.cap > 0 && bal >= c.cap - 0.005,
      entries: entries.map((e) => ({ id: e.id, kind: e.kind, hours: r2(e.hours), day: e.day, note: e.note, by: e.by_name || null, at: e.at })).reverse() };
  };
  h.ptoFor = (uid) => { const c = ptoCfg(); if (!c.rate) return null; const p = ptoOf(uid); return { balance: p.balance, rate: c.rate, cap: c.cap, atCap: p.atCap }; };
  staff.get('/pto', mgr, (req, res) => {
    const c = ptoCfg();
    const list = db.prepare("SELECT id, name, role FROM users WHERE active = 1 ORDER BY name, id").all().map((u) => { const { entries, ...p } = ptoOf(u.id); return { userId: u.id, name: u.name, role: u.role, ...p }; });
    res.json({ on: c.rate > 0, ...c, list });
  });
  staff.get('/pto/:userId', (req, res) => {
    const uid = Number(req.params.userId);
    if (!Number.isInteger(uid) || uid <= 0) throw err('Not found', 404);
    if (req.user.role === 'staff' && uid !== req.user.id) throw err('Not allowed', 403);
    const u = db.prepare('SELECT id, name FROM users WHERE id = ?').get(uid); if (!u) throw err('Not found', 404);
    res.json({ userId: u.id, name: u.name, ...ptoCfg(), ...ptoOf(u.id) });
  });
  staff.post('/pto/:userId', mgr, (req, res) => {
    const uid = Number(req.params.userId);
    const u = Number.isInteger(uid) && uid > 0 ? db.prepare('SELECT id, name FROM users WHERE id = ?').get(uid) : null; if (!u) throw err('Not found', 404);
    const b = parse(z.object({ kind: z.enum(['use', 'adjust']), hours: z.number().min(-400).max(400), day: dayField('Pick the day'), note: z.string().trim().max(200).default('') })
      .refine((x) => (x.kind === 'use' ? x.hours > 0 : x.hours !== 0), { message: 'Enter the hours', path: ['hours'] }), req.body);
    assertOpen(b.day); // round 62
    if (b.kind === 'use') { const bal = ptoOf(u.id).balance; if (b.hours > bal + 0.005) throw err(`Only ${bal} hours available`, 409); }
    const id = Number(db.prepare('INSERT INTO pto_entries (user_id, kind, hours, day, note, created_by, at) VALUES (?,?,?,?,?,?,?)').run(u.id, b.kind, b.hours, b.day, b.note, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, `pto.${b.kind}`, `${u.name}: ${b.hours} h`, clientIp(req)); res.json({ id, balance: ptoOf(u.id).balance });
  });
  staff.delete('/pto/entries/:id', mgr, (req, res) => {
    const e = db.prepare('SELECT * FROM pto_entries WHERE id = ?').get(idParam(req)); if (!e) throw err('Not found', 404);
    assertOpen(e.day); // round 62
    db.prepare('DELETE FROM pto_entries WHERE id = ?').run(e.id); res.json({ ok: true });
  });

  /* ================= product recalls ================= */
  const ACTIONS = ['pulled', 'discarded', 'returned', 'none_found'];
  const recall = (id) => { const r = db.prepare('SELECT * FROM recalls WHERE id = ?').get(id); if (!r) throw err('Not found', 404); return r; };
  const recallView = (r) => {
    const g = r.ingredient_id ? db.prepare('SELECT id, name, unit, stock FROM ingredients WHERE id = ?').get(r.ingredient_id) : null;
    const lots = g ? db.prepare("SELECT COUNT(*) n, COALESCE(SUM(qty),0) q FROM ingredient_lots WHERE ingredient_id = ? AND status = 'open'").get(g.id) : null;
    const sup = r.supplier_id ? db.prepare('SELECT name FROM suppliers WHERE id = ?').get(r.supplier_id) : null;
    const nm = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
    return { id: r.id, product: r.product, supplierId: r.supplier_id, supplier: sup?.name || null, lots: r.lots, reason: r.reason, source: r.source, noticeDate: r.notice_date, status: r.status,
      createdBy: nm(r.created_by), createdAt: r.created_at, closedBy: nm(r.closed_by), closedAt: r.closed_at || null,
      ingredient: g ? { id: g.id, name: g.name, unit: g.unit, stock: g.stock === null ? null : r2(g.stock), openLots: lots.n, lotQty: r2(lots.q) } : null,
      actions: db.prepare('SELECT a.*, u.name by_name FROM recall_actions a LEFT JOIN users u ON u.id = a.user_id WHERE a.recall_id = ? ORDER BY a.id').all(r.id)
        .map((a) => ({ id: a.id, action: a.action, qty: a.qty === null ? null : r2(a.qty), note: a.note, by: a.by_name || null, at: a.at })) };
  };
  const recallSchema = z.object({ product: z.string().trim().min(1, 'What is recalled?').max(120), supplierId: z.number().int().positive().nullable().default(null), ingredientId: z.number().int().positive().nullable().default(null),
    lots: z.string().trim().max(200).default(''), reason: z.string().trim().max(300).default(''), source: z.string().trim().max(120).default(''), noticeDate: dayField('Pick the date of the notice') });
  const checkRefs = (b) => {
    if (b.supplierId && !db.prepare('SELECT 1 FROM suppliers WHERE id = ?').get(b.supplierId)) throw err('Unknown supplier');
    if (b.ingredientId && !db.prepare('SELECT 1 FROM ingredients WHERE id = ?').get(b.ingredientId)) throw err('Unknown ingredient');
    if (b.noticeDate > localToday()) throw err('That date is in the future');
  };
  staff.get('/recalls', mgr, (req, res) => {
    const since = addDays(localToday(), -365);
    const rows = db.prepare("SELECT * FROM recalls WHERE status = 'open' OR notice_date >= ? ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, notice_date DESC, id DESC").all(since).map(recallView);
    res.json({ open: rows.filter((r) => r.status === 'open'), closed: rows.filter((r) => r.status !== 'open') });
  });
  staff.post('/recalls', mgr, (req, res) => {
    const b = parse(recallSchema, req.body); checkRefs(b);
    const id = Number(db.prepare('INSERT INTO recalls (product, supplier_id, ingredient_id, lots, reason, source, notice_date, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(b.product, b.supplierId, b.ingredientId, b.lots, b.reason, b.source, b.noticeDate, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'recall.add', b.product, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: `${biz()}: recall on ${b.product}`, body: `${b.lots ? `Lots ${b.lots}. ` : ''}Don't use it. Set it aside and tell a manager.`, tag: `recall-${id}`, url: '/recalls' }).catch(() => {});
    notifyStaff('recalls'); res.json({ id });
  });
  staff.put('/recalls/:id', mgr, (req, res) => {
    const r = recall(idParam(req)); const b = parse(recallSchema, req.body); checkRefs(b);
    db.prepare('UPDATE recalls SET product = ?, supplier_id = ?, ingredient_id = ?, lots = ?, reason = ?, source = ?, notice_date = ? WHERE id = ?').run(b.product, b.supplierId, b.ingredientId, b.lots, b.reason, b.source, b.noticeDate, r.id);
    notifyStaff('recalls'); res.json({ ok: true });
  });
  staff.post('/recalls/:id/actions', mgr, (req, res) => {
    const r = recall(idParam(req)); if (r.status !== 'open') throw err('This recall is closed', 409);
    const b = parse(z.object({ action: z.enum(ACTIONS), qty: z.number().min(0).max(100000).nullable().default(null), note: z.string().trim().max(300).default(''), takeFromStock: z.boolean().default(false) }), req.body);
    let took = 0;
    db.transaction(() => {
      db.prepare('INSERT INTO recall_actions (recall_id, action, qty, note, user_id, at) VALUES (?,?,?,?,?,?)').run(r.id, b.action, b.qty, b.note, req.user.id, nowSql());
      // throwing out or sending back recalled stock takes it off the shelf count, logged as waste
      if (b.takeFromStock && b.qty && ['discarded', 'returned'].includes(b.action) && r.ingredient_id) {
        const g = db.prepare('SELECT id, stock FROM ingredients WHERE id = ?').get(r.ingredient_id);
        if (g && g.stock !== null) { took = b.qty; db.prepare('UPDATE ingredients SET stock = stock - ? WHERE id = ?').run(b.qty, g.id); db.prepare("INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, 'waste: recall', ?)").run(g.id, -b.qty, req.user.id); }
      }
    })();
    audit(req.user, `recall.${b.action}`, `${r.product}${b.qty !== null ? ` ${b.qty}` : ''}`, clientIp(req)); notifyStaff('recalls'); if (took) notifyStaff('menu');
    res.json({ ok: true, tookFromStock: r2(took) });
  });
  staff.post('/recalls/:id/close', mgr, (req, res) => {
    const r = recall(idParam(req)); if (r.status !== 'open') throw err('Already closed', 409);
    if (!db.prepare('SELECT 1 FROM recall_actions WHERE recall_id = ?').get(r.id)) throw err('Log what you did with it first', 409);
    db.prepare("UPDATE recalls SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?").run(req.user.id, nowSql(), r.id);
    audit(req.user, 'recall.close', r.product, clientIp(req)); notifyStaff('recalls'); res.json({ ok: true });
  });
  staff.delete('/recalls/:id', mgr, (req, res) => {
    const r = recall(idParam(req)); if (db.prepare('SELECT 1 FROM recall_actions WHERE recall_id = ?').get(r.id)) throw err('It has actions logged. Close it instead.', 409);
    db.prepare('DELETE FROM recalls WHERE id = ?').run(r.id); notifyStaff('recalls'); res.json({ ok: true });
  });
}
