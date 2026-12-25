// Round 39 (opsbook): blind drawer counts (the count history; ops.js hides the expected cash from staff when it is on),
// card tip adjustments with an audit trail, merchandise with sizes (each size is a menu item in "Merchandise" with its
// own stock, kept off kitchen screens and tickets), recipe change history, and the draft line cleaning log.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { assertOpenOrder } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { recipeHooks } from './back.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS tip_adjustments (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, old_cents INTEGER NOT NULL, new_cents INTEGER NOT NULL, reason TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_tip_adjustments_order ON tip_adjustments(order_id);
  CREATE INDEX IF NOT EXISTS idx_tip_adjustments_at ON tip_adjustments(at);
  CREATE TABLE IF NOT EXISTS merch_products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, price_cents INTEGER NOT NULL, cost_cents INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS merch_variants (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', item_id INTEGER NOT NULL UNIQUE,
    par INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS merch_stock_moves (id INTEGER PRIMARY KEY AUTOINCREMENT, variant_id INTEGER NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, user_id INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS recipe_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, before_lines TEXT NOT NULL, after_lines TEXT NOT NULL, user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_recipe_changes ON recipe_changes(item_id, id);
  CREATE TABLE IF NOT EXISTS line_cleanings (id INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL, method TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_line_cleanings ON line_cleanings(line, at);
  CREATE TABLE IF NOT EXISTS line_clean_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r1 = (x) => Math.round(x * 10) / 10;
const rangeQ = (q, days) => {
  const today = localToday();
  const to = validDay(q.to) && q.to <= today ? q.to : today;
  let from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -(days - 1));
  if (from < addDays(to, -365)) from = addDays(to, -365);
  return { from, to, start: dayBounds(from).start, end: dayBounds(to).end };
};
const daysQ = (q, def, min, max) => { const n = Number(q.days); return Number.isInteger(n) && n >= min && n <= max ? n : def; };
const hoursSince = (ts) => (Date.now() - Date.parse(`${ts.replace(' ', 'T')}Z`)) / 3600000;
const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
const TIP_REASONS = ['slip', 'typo', 'guest_request', 'other'];
const MERCH_CAT = 'Merchandise';

/** Recipe saves (back.js PUT /recipes/:itemId) are kept with who changed them; identical saves are skipped. */
const normLines = (ls) => ls.map((l) => ({ ingredientId: l.ingredientId ?? l.ingredient_id, qty: l.qty })).sort((a, b) => a.ingredientId - b.ingredientId);
recipeHooks.push((itemId, before, after, user) => {
  const b = normLines(before); const a = normLines(after);
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  db.prepare('INSERT INTO recipe_changes (item_id, before_lines, after_lines, user_id, at) VALUES (?,?,?,?,?)').run(itemId, JSON.stringify(b), JSON.stringify(a), user?.id || null, nowSql());
});

export function registerOpsBook({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');

  /* ================= blind drawer counts: the count history ================= */
  staff.get('/drawer-counts', mgr, (req, res) => {
    const days = daysQ(req.query, 30, 7, 365);
    const since = dayBounds(addDays(localToday(), -(days - 1))).start;
    const rows = db.prepare(`SELECT s.id, s.closed_by, u.name, s.closed_at, s.counted_cents, s.expected_cents FROM cash_sessions s LEFT JOIN users u ON u.id = s.closed_by
      WHERE s.closed_at IS NOT NULL AND s.closed_at >= ? AND s.counted_cents IS NOT NULL ORDER BY s.closed_at DESC, s.id DESC`).all(since)
      .map((s) => ({ id: s.id, userId: s.closed_by, name: s.name || '?', closedAt: s.closed_at, countedCents: s.counted_cents, expectedCents: s.expected_cents, varianceCents: s.counted_cents - s.expected_cents }));
    const by = new Map();
    for (const r of rows) {
      const g = by.get(r.userId) || { userId: r.userId, name: r.name, closes: 0, balanced: 0, overCents: 0, shortCents: 0, absCents: 0, worstCents: 0 };
      g.closes += 1; if (Math.abs(r.varianceCents) < 100) g.balanced += 1;
      if (r.varianceCents > 0) g.overCents += r.varianceCents; else g.shortCents += -r.varianceCents;
      g.absCents += Math.abs(r.varianceCents); if (Math.abs(r.varianceCents) > Math.abs(g.worstCents)) g.worstCents = r.varianceCents;
      by.set(r.userId, g);
    }
    const people = [...by.values()].map(({ absCents, ...g }) => ({ ...g, avgAbsCents: Math.round(absCents / g.closes) })).sort((a, b) => b.avgAbsCents - a.avgAbsCents || cmp(a.name, b.name));
    res.json({ days, blind: getSettings().blind_count === '1', closes: rows.slice(0, 100), people,
      totals: { closes: rows.length, balanced: rows.filter((r) => Math.abs(r.varianceCents) < 100).length, netCents: rows.reduce((a, r) => a + r.varianceCents, 0) } });
  });

  /* ================= card tip adjustments ================= */
  const tipState = (o, user) => {
    const s = getSettings(); const hours = Number(s.tip_adjust_hours) || 0;
    if (!hours) return 'Tip adjustments are off. Turn them on in Settings.';
    if (o.status === 'void' || !o.paid_at) return 'Only paid checks can have their tip changed';
    if (o.payment_method !== 'card') return 'Only card tips can be changed here';
    // guests paying online or from the table pay through the card processor; fix those tips there
    if (o.source && o.source !== 'staff') return 'This was paid online. Change the tip with the card processor.';
    if (hoursSince(o.paid_at) > hours) return `Tips can only be changed for ${hours} hours after payment`;
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(`${o.paid_at.replace(' ', 'T')}Z`));
    if (db.prepare('SELECT 1 FROM tip_payouts WHERE period_from <= ? AND period_to >= ?').get(day, day)) return 'Tips for that day were already paid out';
    if (user && !isMgr(user) && o.created_by !== user.id) return 'Only the server on the check or a manager can change the tip';
    return null;
  };
  const adjView = (a) => ({ id: a.id, orderId: a.order_id, oldCents: a.old_cents, newCents: a.new_cents, reason: a.reason, note: a.note, by: a.user_name || null, at: a.at });
  staff.get('/orders/:id/tip-adjust', (req, res) => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404);
    const blocked = tipState(o, req.user);
    res.json({ orderId: o.id, number: o.number, tipCents: o.tip_cents || 0, subtotalCents: o.subtotal_cents, totalCents: o.total_cents, canAdjust: !blocked, blocked,
      history: db.prepare('SELECT a.*, u.name user_name FROM tip_adjustments a LEFT JOIN users u ON u.id = a.user_id WHERE a.order_id = ? ORDER BY a.id').all(o.id).map(adjView) });
  });
  staff.post('/orders/:id/tip-adjust', (req, res) => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404);
    const b = parse(z.object({ tipCents: z.number().int().min(0).max(1_000_000), reason: z.enum(TIP_REASONS), note: z.string().trim().max(120).default('') }), req.body);
    assertOpenOrder(o); // round 62: not on an order from a closed month
    const blocked = tipState(o, req.user); if (blocked) throw err(blocked, blocked.startsWith('Only the server') ? 403 : 409);
    const old = o.tip_cents || 0;
    if (b.tipCents === old) throw err('That is already the tip');
    if (b.tipCents * 2 > (o.subtotal_cents || 0) && b.tipCents > old && !isMgr(req.user)) throw Object.assign(err('A tip over half the check needs a manager', 403), { needsManager: true });
    if (b.reason === 'other' && !b.note) throw err('Say why the tip changed');
    const delta = b.tipCents - old;
    db.transaction(() => {
      db.prepare('UPDATE orders SET tip_cents = ?, total_cents = total_cents + ? WHERE id = ?').run(b.tipCents, delta, o.id);
      db.prepare('INSERT INTO tip_adjustments (order_id, old_cents, new_cents, reason, note, user_id, at) VALUES (?,?,?,?,?,?,?)').run(o.id, old, b.tipCents, b.reason, b.note, req.user.id, nowSql());
    })();
    audit(req.user, 'order.tip_adjust', `#${o.number}: ${money(old)} → ${money(b.tipCents)} (${b.reason})`, clientIp(req)); notifyStaff('orders');
    res.json({ tipCents: b.tipCents, totalCents: o.total_cents + delta });
  });
  staff.get('/tip-adjustments', mgr, (req, res) => {
    const r = rangeQ(req.query, 14);
    const rows = db.prepare(`SELECT a.*, u.name user_name, o.number, o.created_by, s.name server_name FROM tip_adjustments a JOIN orders o ON o.id = a.order_id LEFT JOIN users u ON u.id = a.user_id
      LEFT JOIN users s ON s.id = o.created_by WHERE a.at >= ? AND a.at < ? ORDER BY a.at DESC, a.id DESC`).all(r.start, r.end);
    const per = new Map(); for (const a of rows) per.set(a.order_id, (per.get(a.order_id) || 0) + 1);
    const list = rows.map((a) => ({ ...adjView(a), number: a.number, server: a.server_name || null, deltaCents: a.new_cents - a.old_cents,
      flags: [a.user_id !== a.created_by ? 'not_server' : null, per.get(a.order_id) > 1 ? 'repeat' : null, a.new_cents - a.old_cents >= 2000 ? 'large' : null].filter(Boolean) }));
    const by = new Map();
    for (const a of list) { const k = a.by || '?'; const g = by.get(k) || { name: k, count: 0, upCents: 0, downCents: 0 }; g.count += 1; if (a.deltaCents > 0) g.upCents += a.deltaCents; else g.downCents += -a.deltaCents; by.set(k, g); }
    res.json({ from: r.from, to: r.to, hours: Number(getSettings().tip_adjust_hours) || 0, adjustments: list, people: [...by.values()].sort((a, b) => b.count - a.count || cmp(a.name, b.name)),
      totals: { count: list.length, netCents: list.reduce((a, x) => a + x.deltaCents, 0), flagged: list.filter((x) => x.flags.length).length } });
  });

  /* ================= merchandise ================= */
  const product = (id) => { const p = db.prepare('SELECT * FROM merch_products WHERE id = ?').get(id); if (!p) throw err('Not found', 404); return p; };
  const variant = (id) => { const v = db.prepare('SELECT * FROM merch_variants WHERE id = ?').get(id); if (!v) throw err('Not found', 404); return v; };
  const itemName = (p, label) => (label ? `${p.name} (${label})` : p.name);
  const addVariant = (p, v, sort, userId) => {
    if (v.label && db.prepare('SELECT 1 FROM merch_variants WHERE product_id = ? AND LOWER(label) = LOWER(?)').get(p.id, v.label)) throw err(`There is already a ${v.label}`);
    const itemId = Number(db.prepare('INSERT INTO menu_items (name, category, price_cents, color, active, guest_orderable, stock) VALUES (?,?,?,?,?,0,?)')
      .run(itemName(p, v.label), MERCH_CAT, p.price_cents, '#8b5cf6', p.active, v.stock).lastInsertRowid);
    const vid = Number(db.prepare('INSERT INTO merch_variants (product_id, label, item_id, par, sort) VALUES (?,?,?,?,?)').run(p.id, v.label, itemId, v.par, sort).lastInsertRowid);
    if (v.stock) db.prepare("INSERT INTO merch_stock_moves (variant_id, delta, reason, user_id, at) VALUES (?, ?, 'Starting stock', ?, ?)").run(vid, v.stock, userId, nowSql());
    return vid;
  };
  const varSchema = z.object({ label: z.string().trim().max(20).default(''), stock: z.number().int().min(0).max(100_000).default(0), par: z.number().int().min(0).max(10_000).default(0) });
  staff.get('/merch', mgr, (req, res) => {
    const r = rangeQ(req.query, 30);
    const sold = new Map(db.prepare(`SELECT oi.item_id, SUM(oi.qty) qty, SUM(oi.qty * oi.price_cents) cents FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.paid_at >= ? AND o.paid_at < ? AND oi.item_id IN (SELECT item_id FROM merch_variants) GROUP BY oi.item_id`).all(r.start, r.end).map((x) => [x.item_id, x]));
    const products = db.prepare('SELECT * FROM merch_products ORDER BY active DESC, name, id').all().map((p) => {
      const variants = db.prepare('SELECT v.*, m.stock FROM merch_variants v JOIN menu_items m ON m.id = v.item_id WHERE v.product_id = ? ORDER BY v.sort, v.id').all(p.id).map((v) => {
        const s = sold.get(v.item_id) || { qty: 0, cents: 0 };
        return { id: v.id, itemId: v.item_id, label: v.label, stock: v.stock ?? 0, par: v.par, low: v.par > 0 && (v.stock ?? 0) < v.par, soldQty: s.qty, soldCents: s.cents };
      });
      const qty = variants.reduce((a, v) => a + v.soldQty, 0); const cents = variants.reduce((a, v) => a + v.soldCents, 0);
      return { id: p.id, name: p.name, priceCents: p.price_cents, costCents: p.cost_cents, active: Boolean(p.active), variants, soldQty: qty, soldCents: cents,
        marginCents: cents - qty * p.cost_cents, stock: variants.reduce((a, v) => a + v.stock, 0), stockValueCents: variants.reduce((a, v) => a + v.stock, 0) * p.cost_cents };
    });
    res.json({ from: r.from, to: r.to, products, low: products.flatMap((p) => p.variants.filter((v) => v.low).map((v) => ({ product: p.name, label: v.label, stock: v.stock, par: v.par }))),
      totals: { soldQty: products.reduce((a, p) => a + p.soldQty, 0), soldCents: products.reduce((a, p) => a + p.soldCents, 0), marginCents: products.reduce((a, p) => a + p.marginCents, 0),
        stockValueCents: products.reduce((a, p) => a + p.stockValueCents, 0) } });
  });
  staff.post('/merch', mgr, (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(1, 'Name it').max(50), priceCents: z.number().int().min(0).max(1_000_000), costCents: z.number().int().min(0).max(1_000_000).default(0),
      variants: z.array(varSchema).min(1, 'Add at least one size').max(12) }), req.body);
    const labels = b.variants.map((v) => v.label.toLowerCase());
    if (new Set(labels).size !== labels.length) throw err('Each size once');
    if (b.variants.length > 1 && labels.includes('')) throw err('Name each size');
    const id = db.transaction(() => {
      const pid = Number(db.prepare('INSERT INTO merch_products (name, price_cents, cost_cents, at) VALUES (?,?,?,?)').run(b.name, b.priceCents, b.costCents, nowSql()).lastInsertRowid);
      const p = product(pid); b.variants.forEach((v, i) => addVariant(p, v, i, req.user.id));
      return pid;
    })();
    audit(req.user, 'merch.add', `${b.name} (${b.variants.length})`, clientIp(req)); notifyStaff('menu'); res.json({ id });
  });
  staff.put('/merch/:id', mgr, (req, res) => {
    const p = product(idParam(req));
    const b = parse(z.object({ name: z.string().trim().min(1, 'Name it').max(50).optional(), priceCents: z.number().int().min(0).max(1_000_000).optional(),
      costCents: z.number().int().min(0).max(1_000_000).optional(), active: z.boolean().optional() }), req.body);
    const n = { ...p, name: b.name ?? p.name, price_cents: b.priceCents ?? p.price_cents, cost_cents: b.costCents ?? p.cost_cents, active: b.active === undefined ? p.active : b.active ? 1 : 0 };
    db.transaction(() => {
      db.prepare('UPDATE merch_products SET name = ?, price_cents = ?, cost_cents = ?, active = ? WHERE id = ?').run(n.name, n.price_cents, n.cost_cents, n.active, p.id);
      for (const v of db.prepare('SELECT * FROM merch_variants WHERE product_id = ?').all(p.id)) db.prepare('UPDATE menu_items SET name = ?, price_cents = ?, active = ? WHERE id = ?').run(itemName(n, v.label), n.price_cents, n.active, v.item_id);
    })();
    notifyStaff('menu'); res.json({ ok: true });
  });
  staff.post('/merch/:id/variants', mgr, (req, res) => {
    const p = product(idParam(req)); const b = parse(varSchema, req.body);
    if (!b.label) throw err('Name the size');
    if (db.prepare("SELECT 1 FROM merch_variants WHERE product_id = ? AND label = ''").get(p.id)) throw err('This product has one size. Make a new product for sizes.');
    const n = db.prepare('SELECT COUNT(*) c FROM merch_variants WHERE product_id = ?').get(p.id).c; if (n >= 12) throw err('At most 12 sizes');
    const id = db.transaction(() => addVariant(p, b, n, req.user.id))();
    notifyStaff('menu'); res.json({ id });
  });
  staff.put('/merch/variants/:id', mgr, (req, res) => {
    const v = variant(idParam(req)); const b = parse(z.object({ par: z.number().int().min(0).max(10_000) }), req.body);
    db.prepare('UPDATE merch_variants SET par = ? WHERE id = ?').run(b.par, v.id); notifyStaff('menu'); res.json({ ok: true });
  });
  staff.post('/merch/variants/:id/stock', mgr, (req, res) => {
    const v = variant(idParam(req));
    const b = parse(z.object({ mode: z.enum(['add', 'set']), qty: z.number().int().min(0).max(100_000), note: z.string().trim().max(60).default('') }), req.body);
    const cur = db.prepare('SELECT stock FROM menu_items WHERE id = ?').get(v.item_id)?.stock ?? 0;
    const next = b.mode === 'add' ? cur + b.qty : b.qty;
    if (b.mode === 'add' && !b.qty) throw err('Enter how many came in');
    if (next === cur) throw err('Nothing changed');
    db.transaction(() => {
      db.prepare('UPDATE menu_items SET stock = ? WHERE id = ?').run(next, v.item_id);
      db.prepare('INSERT INTO merch_stock_moves (variant_id, delta, reason, user_id, at) VALUES (?,?,?,?,?)').run(v.id, next - cur, b.note || (b.mode === 'add' ? 'Received' : 'Count'), req.user.id, nowSql());
    })();
    notifyStaff('menu'); res.json({ stock: next });
  });
  staff.delete('/merch/variants/:id', mgr, (req, res) => {
    const v = variant(idParam(req));
    if (db.prepare('SELECT 1 FROM order_items WHERE item_id = ? LIMIT 1').get(v.item_id)) throw err('It has sales. Turn the product off instead.', 409);
    db.transaction(() => {
      db.prepare('DELETE FROM merch_stock_moves WHERE variant_id = ?').run(v.id); db.prepare('DELETE FROM merch_variants WHERE id = ?').run(v.id); db.prepare('DELETE FROM menu_items WHERE id = ?').run(v.item_id);
      if (!db.prepare('SELECT 1 FROM merch_variants WHERE product_id = ?').get(v.product_id)) db.prepare('DELETE FROM merch_products WHERE id = ?').run(v.product_id);
    })();
    notifyStaff('menu'); res.json({ ok: true });
  });
  staff.get('/merch/variants/:id/moves', mgr, (req, res) => {
    const v = variant(idParam(req));
    res.json(db.prepare('SELECT m.delta, m.reason, m.at, u.name FROM merch_stock_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.variant_id = ? ORDER BY m.id DESC LIMIT 50').all(v.id));
  });

  /* ================= recipe change history ================= */
  staff.get('/recipe-history', mgr, (req, res) => {
    const days = daysQ(req.query, 90, 7, 730); const itemId = Number(req.query.itemId) || null;
    const since = dayBounds(addDays(localToday(), -(days - 1))).start;
    const ings = new Map(db.prepare('SELECT id, name, unit, cost_cents FROM ingredients').all().map((g) => [g.id, g]));
    const cost = (ls) => Math.round(ls.reduce((a, l) => a + l.qty * (ings.get(l.ingredientId)?.cost_cents || 0), 0));
    const rows = db.prepare(`SELECT c.*, m.name item_name, m.category, m.price_cents, u.name user_name FROM recipe_changes c LEFT JOIN menu_items m ON m.id = c.item_id LEFT JOIN users u ON u.id = c.user_id
      WHERE c.at >= ? ${itemId ? 'AND c.item_id = ?' : ''} ORDER BY c.at DESC, c.id DESC LIMIT 200`).all(...(itemId ? [since, itemId] : [since]));
    const changes = rows.map((c) => {
      const bl = JSON.parse(c.before_lines); const al = JSON.parse(c.after_lines);
      const ids = [...new Set([...bl, ...al].map((l) => l.ingredientId))].sort((a, b) => a - b);
      const diff = ids.map((id) => ({ ingredientId: id, name: ings.get(id)?.name || '?', unit: ings.get(id)?.unit || '', before: bl.find((l) => l.ingredientId === id)?.qty ?? null, after: al.find((l) => l.ingredientId === id)?.qty ?? null }))
        .filter((d) => d.before !== d.after);
      const cb = cost(bl); const ca = cost(al);
      return { id: c.id, itemId: c.item_id, name: c.item_name || '?', category: c.category || '', by: c.user_name || null, at: c.at, diff, costBeforeCents: cb, costAfterCents: ca, deltaCents: ca - cb,
        pctBefore: c.price_cents ? r1((cb * 100) / c.price_cents) : null, pctAfter: c.price_cents ? r1((ca * 100) / c.price_cents) : null };
    });
    res.json({ days, changes, items: [...new Set(changes.map((c) => c.itemId))].length });
  });

  /* ================= draft line cleaning ================= */
  const lineView = () => {
    const every = Number(getSettings().line_clean_days) || 0; const today = localToday();
    const onTap = db.prepare('SELECT t.line, b.name FROM keg_taps t JOIN keg_beers b ON b.id = t.beer_id WHERE t.emptied_at IS NULL ORDER BY t.line, t.id').all();
    const since = dayBounds(addDays(today, -364)).start;
    const cleaned = db.prepare('SELECT DISTINCT line FROM line_cleanings WHERE at >= ?').all(since).map((r) => r.line);
    const names = [...new Set([...onTap.map((t) => t.line), ...cleaned])].sort(cmp);
    const local = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(`${ts.replace(' ', 'T')}Z`));
    const lines = names.map((line) => {
      const last = db.prepare('SELECT c.*, u.name FROM line_cleanings c LEFT JOIN users u ON u.id = c.user_id WHERE c.line = ? ORDER BY c.at DESC, c.id DESC LIMIT 1').get(line);
      const lastDay = last ? local(last.at) : null; const since2 = lastDay ? daysBetween(lastDay, today) : null;
      const beer = onTap.find((t) => t.line === line)?.name || null;
      return { line, beer, lastAt: last?.at || null, lastBy: last?.name || null, lastMethod: last?.method || null, daysSince: since2,
        dueOn: every && lastDay ? addDays(lastDay, every) : null, overdue: Boolean(every && beer && (since2 === null || since2 >= every)) };
    });
    const history = db.prepare('SELECT c.id, c.line, c.method, c.note, c.at, c.user_id, u.name FROM line_cleanings c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.at DESC, c.id DESC LIMIT 50').all();
    return { everyDays: every, lines, overdue: lines.filter((l) => l.overdue).length, history };
  };
  staff.get('/line-cleaning', (req, res) => res.json(lineView()));
  staff.post('/line-cleaning', (req, res) => {
    const b = parse(z.object({ lines: z.array(z.string().trim().min(1).max(30)).min(1, 'Pick the lines you cleaned').max(20), method: z.enum(['full', 'flush']).default('full'), note: z.string().trim().max(120).default('') }), req.body);
    const at = nowSql(); const lines = [...new Set(b.lines)];
    db.transaction(() => { for (const l of lines) db.prepare('INSERT INTO line_cleanings (line, method, note, user_id, at) VALUES (?,?,?,?,?)').run(l, b.method, b.note, req.user.id, at); })();
    audit(req.user, 'bar.line_clean', `${lines.join(', ')} (${b.method})`, clientIp(req)); notifyStaff('bar'); res.json(lineView());
  });
  staff.delete('/line-cleaning/:id', (req, res) => {
    const c = db.prepare('SELECT * FROM line_cleanings WHERE id = ?').get(idParam(req)); if (!c) throw err('Not found', 404);
    if (!isMgr(req.user) && (c.user_id !== req.user.id || hoursSince(c.at) > 1)) throw err('Only a manager can remove this', 403);
    db.prepare('DELETE FROM line_cleanings WHERE id = ?').run(c.id); notifyStaff('bar'); res.json({ ok: true });
  });
  h.lineCleanSweep = () => {
    const v = lineView(); if (!v.everyDays) return 0;
    let n = 0;
    for (const l of v.lines.filter((x) => x.overdue)) {
      const r = db.prepare('INSERT OR IGNORE INTO line_clean_alerts (key, at) VALUES (?, ?)').run(`${l.line}|${l.lastAt || 'never'}`, nowSql());
      if (!r.changes) continue; n += 1;
      pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: clean draft line ${l.line}`, body: l.lastAt ? `${l.beer} line was last cleaned ${l.daysSince} days ago.` : `${l.beer} line has no cleaning on record.`, tag: `line-${l.line}`, url: '/line-cleaning' }).catch(() => {});
    }
    return n;
  };
  every('line clean sweep', 60 * 60 * 1000, () => forEachLocation(() => h.lineCleanSweep()).catch(() => {}));
}
