// Round 5, batch G: recipes and food cost, suppliers and purchase orders, payroll export with overtime and break alerts.
import { z } from 'zod';
import { db, getSettings, payWeekStartDow, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { orderHooks } from './commerce.js';
import { pushToUsers, emailEnabled, emailGuest } from './notify.js';
import { dayBounds } from './ops.js';
import { premiumDaysIn } from './backroom.js';
import { every } from './autopilot.js';
import { heldMap, heldQty } from './caterhold.js';
import { ageOn } from './backbar.js';
import { poExpectFields, expectedOnOf, deliverBy } from './poexpect.js';
import { supplierDeliveryFields, setDefaultExpected, supplierOrderCsv, deliveryDaysArg, leadDaysArg } from './supdelivery.js';

registerSchema((db) => {
  db.exec(`
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, phone TEXT, notes TEXT, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS ingredients (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'each', cost_cents REAL NOT NULL DEFAULT 0,
  stock REAL, low REAL NOT NULL DEFAULT 0, par REAL, supplier_id INTEGER, low_alerted INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS item_recipes (
  item_id INTEGER NOT NULL, ingredient_id INTEGER NOT NULL, qty REAL NOT NULL, PRIMARY KEY (item_id, ingredient_id)
);
CREATE TABLE IF NOT EXISTS ingredient_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ingredient_id INTEGER NOT NULL, delta REAL NOT NULL, reason TEXT, order_id INTEGER, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ing_moves ON ingredient_moves(ingredient_id, at);
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','received','cancelled')),
  notes TEXT, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), sent_at TEXT, received_at TEXT
);
CREATE TABLE IF NOT EXISTS po_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT, po_id INTEGER NOT NULL, ingredient_id INTEGER NOT NULL, qty REAL NOT NULL, cost_cents REAL NOT NULL DEFAULT 0, received_qty REAL
);
CREATE TABLE IF NOT EXISTS labor_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
  // round 60 (poexpect.js): the day an order is expected, and when managers were told it is late
  const poCols = new Set(db.prepare('PRAGMA table_info(purchase_orders)').all().map((c) => c.name));
  for (const c of ['expected_on', 'late_warned_at']) if (!poCols.has(c)) db.exec(`ALTER TABLE purchase_orders ADD COLUMN ${c} TEXT`);
  // round 61 (supdelivery.js): a supplier's delivery days, lead time and whether the order goes out as a spreadsheet too;
  // the supplier's own code for an ingredient
  const supCols = new Set(db.prepare('PRAGMA table_info(suppliers)').all().map((c) => c.name));
  if (!supCols.has('delivery_days')) db.exec("ALTER TABLE suppliers ADD COLUMN delivery_days TEXT NOT NULL DEFAULT ''");
  if (!supCols.has('lead_days')) db.exec('ALTER TABLE suppliers ADD COLUMN lead_days INTEGER NOT NULL DEFAULT 1');
  if (!supCols.has('attach_csv')) db.exec('ALTER TABLE suppliers ADD COLUMN attach_csv INTEGER NOT NULL DEFAULT 1');
  if (!db.prepare('PRAGMA table_info(ingredients)').all().some((c) => c.name === 'supplier_code')) db.exec('ALTER TABLE ingredients ADD COLUMN supplier_code TEXT');
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
/** Called after a recipe save with (itemId, beforeLines, afterLines, user): the recipe change history (opsbook.js). */
export const recipeHooks = [];
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/* ---------- ingredient stock follows sales ---------- */
// Low means what is available (stock less what catering holds set aside, caterhold.js) is at or under the low mark.
function lowCheck(ingId) {
  const g = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(ingId);
  if (!g || g.stock === null) return;
  const held = heldQty(g.id); const avail = g.stock - held;
  if (avail <= g.low && !g.low_alerted) {
    db.prepare('UPDATE ingredients SET low_alerted = 1 WHERE id = ?').run(g.id);
    const body = held > 0 ? `${g.name} is down to ${round(avail)} ${g.unit} after what is set aside for catering. Add it to a supplier order.` : `${g.name} is down to ${round(g.stock)} ${g.unit}. Add it to a supplier order.`;
    pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: running low`, body, tag: `ing-${g.id}`, url: '/purchasing' }).catch(() => {});
  } else if (avail > g.low && g.low_alerted) db.prepare('UPDATE ingredients SET low_alerted = 0 WHERE id = ?').run(g.id);
}
/** A stock adjustment: sets an ingredient's stock to next, with its move, low check and audit. Used by stock counts and
 * by catering holds marked used (caterhold.js). Gives the new stock, rounded. */
function adjustStock(g, next, reason, action, user, ip, note = '') {
  const cur = g.stock ?? 0;
  db.prepare('UPDATE ingredients SET stock = ? WHERE id = ?').run(next, g.id);
  db.prepare('INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, ?, ?)').run(g.id, next - cur, reason, user.id);
  lowCheck(g.id); audit(user, action, `${g.name}: ${round(cur)} → ${round(next)} ${g.unit}${note}`, ip);
  return round(next);
}
orderHooks.inserted.push((orderId, lines, userId) => {
  const rec = db.prepare('SELECT r.ingredient_id, r.qty FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ? AND g.stock IS NOT NULL');
  const touched = new Set();
  for (const l of lines) for (const r of rec.all(l.item_id)) {
    const d = -(r.qty * l.qty);
    db.prepare('UPDATE ingredients SET stock = stock + ? WHERE id = ?').run(d, r.ingredient_id);
    db.prepare("INSERT INTO ingredient_moves (ingredient_id, delta, reason, order_id, user_id) VALUES (?, ?, 'sale', ?, ?)").run(r.ingredient_id, d, orderId, userId || null);
    touched.add(r.ingredient_id);
  }
  touched.forEach(lowCheck);
});
orderHooks.voided.push((orderId, userId) => {
  for (const m of db.prepare("SELECT ingredient_id, SUM(delta) d FROM ingredient_moves WHERE order_id = ? GROUP BY ingredient_id").all(orderId)) {
    if (!m.d) continue;
    db.prepare('UPDATE ingredients SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL').run(m.d, m.ingredient_id);
    db.prepare("INSERT INTO ingredient_moves (ingredient_id, delta, reason, order_id, user_id) VALUES (?, ?, 'void', ?, ?)").run(m.ingredient_id, -m.d, orderId, userId || null);
    lowCheck(m.ingredient_id);
  }
});

/* ---------- payroll ---------- */
const localDate = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(`${ts.replace(' ', 'T')}Z`));
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekStartOf = (date, startDow) => { const dow = new Date(`${date}T12:00:00Z`).getUTCDay(); return addDays(date, -((dow - startDow + 7) % 7)); };
const nowTs = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const hoursOf = (s) => Math.max(0, (Date.parse(`${(s.clock_out || nowTs()).replace(' ', 'T')}Z`) - Date.parse(`${s.clock_in.replace(' ', 'T')}Z`)) / 3600000 - (s.break_minutes || 0) / 60);

export function payroll(from, to) {
  const s = getSettings(); const otAt = Number(s.ot_weekly_hours) || 40; const startDow = payWeekStartDow(s); // 0 = Sunday (it used to count as Monday here; see payWeekStartDow)
  // load whole weeks so overtime is counted correctly at the edges of the pay period
  const wkFrom = weekStartOf(from, startDow);
  const rows = db.prepare('SELECT s.*, u.name, u.role, u.hourly_cents FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_in >= ? AND s.clock_in < ? ORDER BY s.clock_in').all(dayBounds(wkFrom).start, dayBounds(to).end);
  const people = new Map();
  const weekHours = new Map();
  const prem = premiumDaysIn(from, to);
  for (const r of rows) {
    const d = localDate(r.clock_in); const wk = weekStartOf(d, startDow);
    const hrs = hoursOf(r); const key = `${r.user_id}|${wk}`;
    const before = weekHours.get(key) || 0; weekHours.set(key, before + hrs);
    if (d < from || d > to) continue;
    const ot = Math.max(0, before + hrs - otAt) - Math.max(0, before - otAt);
    const p = people.get(r.user_id) || { userId: r.user_id, name: r.name, role: r.role, rateCents: r.hourly_cents, regular: 0, overtime: 0, shifts: 0, openShift: false, noBreak: 0, declared: 0, premium: 0, premDays: [] };
    p.declared += r.declared_tips_cents || 0;
    p.regular += hrs - ot; p.overtime += ot; p.shifts += 1; if (!r.clock_out) p.openShift = true;
    const pd = prem.get(d);
    if (pd) {
      if (pd.kind === 'bonus') { if (!p.premDays.includes(d)) p.premium += pd.bonus_cents; } else p.premium += hrs * p.rateCents * (pd.multiplier - 1);
      if (!p.premDays.includes(d)) p.premDays.push(d);
    }
    if (hrs > (Number(s.break_after_hours) || 6) && !r.break_minutes) p.noBreak += 1;
    people.set(r.user_id, p);
  }
  const tips = db.prepare('SELECT user_id, SUM(cents) c FROM tip_payouts WHERE period_to >= ? AND period_from <= ? GROUP BY user_id').all(from, to);
  const tipMap = Object.fromEntries(tips.map((t) => [t.user_id, t.c]));
  const out = [...people.values()].map(({ premium, premDays, ...p }) => {
    const reg = round(p.regular); const ot = round(p.overtime);
    const regPay = Math.round(reg * p.rateCents); const otPay = Math.round(ot * p.rateCents * 1.5); const premPay = Math.round(premium);
    return { ...p, declaredTipsCents: p.declared, regular: reg, overtime: ot, regularPayCents: regPay, overtimePayCents: otPay, premiumPayCents: premPay, premiumDays: premDays.length,
      tipsCents: tipMap[p.userId] || 0, grossCents: regPay + otPay + premPay + (tipMap[p.userId] || 0) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { from, to, overtimeAfter: otAt, people: out, totals: out.reduce((t, p) => ({ hours: round(t.hours + p.regular + p.overtime), overtime: round(t.overtime + p.overtime), grossCents: t.grossCents + p.grossCents, tipsCents: t.tipsCents + p.tipsCents }), { hours: 0, overtime: 0, grossCents: 0, tipsCents: 0 }) };
}
/** The payroll report as CSV (the payroll download, and the accountant summary's attachment). */
export function payrollCsv(p) {
  const head = ['Name', 'Role', 'Shifts', 'Regular hours', 'Overtime hours', 'Hourly rate', 'Regular pay', 'Overtime pay', 'Tips paid', 'Cash tips declared', 'Holiday pay', 'Gross'];
  const body = p.people.map((x) => [x.name, x.role, x.shifts, x.regular, x.overtime, (x.rateCents / 100).toFixed(2), (x.regularPayCents / 100).toFixed(2), (x.overtimePayCents / 100).toFixed(2), (x.tipsCents / 100).toFixed(2), (x.declaredTipsCents / 100).toFixed(2), ((x.premiumPayCents || 0) / 100).toFixed(2), (x.grossCents / 100).toFixed(2)]);
  return [head, ...body].map((r) => r.map(csvCell).join(',')).join('\n');
}
const csvCell = (v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? `'${s}` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

async function laborAlerts() {
  const s = getSettings(); if (s.ot_alerts !== '1') return;
  const breakAfter = Number(s.break_after_hours) || 6;
  // Staff under 18 get the alert at their own break line (minor_break_after_hours, 0 = off).
  const ma = Number(s.minor_break_after_hours); const minorAfter = Number.isFinite(ma) && ma > 0 ? ma : 0;
  const open = db.prepare('SELECT s.*, u.name, m.birth_date FROM shifts s JOIN users u ON u.id = s.user_id LEFT JOIN minor_staff m ON m.user_id = s.user_id WHERE s.clock_out IS NULL').all();
  for (const sh of open) {
    const fire = async (key, title, body) => { const r = db.prepare('INSERT OR IGNORE INTO labor_alerts (key) VALUES (?)').run(key); if (r.changes) await pushToUsers(['manager', 'owner'], { title, body, tag: key, url: '/shifts' }).catch(() => {}); };
    // Overtime coming up: see otheads.js (job "overtime heads-up"), which replaced the old "overtime soon" alert here.
    const minor = Boolean(minorAfter && sh.birth_date && ageOn(sh.birth_date, localDate(sh.clock_in)) < 18);
    if (hoursOf(sh) >= (minor ? minorAfter : breakAfter) && !sh.break_minutes) await fire(`break:${sh.id}`, `${s.business_name}: break needed`, `${sh.name} has worked ${round(hoursOf(sh), 1)} hours without a break.${minor ? ' They are under 18.' : ''}`);
  }
}

export function registerBack({ app, staff, h }) {
  const { wrap, parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  h.lowCheck = lowCheck; h.adjustStock = adjustStock;

  /* ================= Ingredients and recipes ================= */
  const ingSchema = z.object({
    name: z.string().trim().min(1).max(60), unit: z.string().trim().min(1).max(12), costCents: z.number().min(0).max(1000000),
    low: z.number().min(0).max(1e6).default(0), par: z.number().min(0).max(1e6).nullable().optional(), supplierId: z.number().int().nullable().optional(), track: z.boolean().default(true),
    supplierCode: z.string().trim().max(40).optional(),
  });
  function ingRows() {
    const used7 = Object.fromEntries(db.prepare("SELECT ingredient_id, -SUM(delta) u FROM ingredient_moves WHERE reason = 'sale' AND at > datetime('now','-7 days') GROUP BY ingredient_id").all().map((r) => [r.ingredient_id, r.u]));
    const held = heldMap();
    return db.prepare('SELECT g.*, s.name supplier FROM ingredients g LEFT JOIN suppliers s ON s.id = g.supplier_id WHERE g.active = 1 ORDER BY g.name').all().map((g) => {
      const per = (used7[g.id] || 0) / 7; const hd = held.get(g.id);
      return { ...g, lowMark: g.low, stock: g.stock === null ? null : round(g.stock), used7: round(used7[g.id] || 0), daysLeft: g.stock !== null && per > 0 ? Math.max(0, Math.floor(g.stock / per)) : null,
        low: g.stock !== null && g.stock - (hd?.qty || 0) <= g.low, held: round(hd?.qty || 0), heldFor: hd ? hd.holds : [], available: g.stock === null ? null : round(g.stock - (hd?.qty || 0)) };
    });
  }
  function costing() {
    const items = db.prepare('SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY category, name').all();
    const rec = db.prepare('SELECT r.ingredient_id, r.qty, g.name, g.unit, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?');
    const sold = Object.fromEntries(db.prepare("SELECT oi.item_id, SUM(oi.qty) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at > datetime('now','-30 days') AND o.status <> 'void' GROUP BY oi.item_id").all().map((r) => [r.item_id, r.n]));
    return items.map((m) => {
      const lines = rec.all(m.id).map((r) => ({ ingredientId: r.ingredient_id, name: r.name, unit: r.unit, qty: r.qty, costCents: round(r.qty * r.cost_cents, 1) }));
      const cost = Math.round(lines.reduce((a, l) => a + l.costCents, 0));
      return { id: m.id, name: m.name, category: m.category, priceCents: m.price_cents, costCents: cost, costPct: lines.length && m.price_cents ? round((cost / m.price_cents) * 100, 1) : null, profitCents: m.price_cents - cost, sold30: sold[m.id] || 0, lines };
    });
  }
  staff.get('/ingredients', mgr, (req, res) => {
    const items = costing(); const withRecipe = items.filter((i) => i.lines.length);
    const sales = withRecipe.reduce((a, i) => a + i.sold30 * i.priceCents, 0); const cost = withRecipe.reduce((a, i) => a + i.sold30 * i.costCents, 0);
    const today = localToday();
    res.json({ ingredients: ingRows(), items, suppliers: db.prepare('SELECT * FROM suppliers WHERE active = 1 ORDER BY name').all().map((s) => ({ ...s, ...supplierDeliveryFields(s, today) })), foodCostPct: sales ? round((cost / sales) * 100, 1) : null, target: Number(getSettings().food_cost_target) || 30 });
  });
  staff.post('/ingredients', mgr, (req, res) => {
    const b = parse(ingSchema, req.body);
    const id = db.prepare('INSERT INTO ingredients (name, unit, cost_cents, stock, low, par, supplier_id, supplier_code) VALUES (?,?,?,?,?,?,?,?)').run(b.name, b.unit, b.costCents, b.track ? 0 : null, b.low, b.par ?? null, b.supplierId || null, b.supplierCode || null).lastInsertRowid;
    audit(req.user, 'ingredient.add', b.name, clientIp(req)); notifyStaff('menu'); res.json({ id });
  });
  staff.put('/ingredients/:id', mgr, (req, res) => {
    const b = parse(ingSchema.partial(), req.body); const id = idParam(req);
    const g = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(id); if (!g) throw err('Not found', 404);
    db.prepare('UPDATE ingredients SET name=?, unit=?, cost_cents=?, low=?, par=?, supplier_id=?, stock=?, supplier_code=? WHERE id=?').run(b.name ?? g.name, b.unit ?? g.unit, b.costCents ?? g.cost_cents, b.low ?? g.low, b.par === undefined ? g.par : b.par, b.supplierId === undefined ? g.supplier_id : b.supplierId, b.track === false ? null : g.stock === null && b.track ? 0 : g.stock, b.supplierCode === undefined ? g.supplier_code : b.supplierCode || null, id);
    notifyStaff('menu'); res.json({ ok: true });
  });
  staff.delete('/ingredients/:id', mgr, (req, res) => {
    const id = idParam(req); db.prepare('UPDATE ingredients SET active = 0 WHERE id = ?').run(id); db.prepare('DELETE FROM item_recipes WHERE ingredient_id = ?').run(id);
    notifyStaff('menu'); res.json({ ok: true });
  });
  staff.post('/ingredients/:id/count', mgr, (req, res) => {
    const { qty, mode } = parse(z.object({ qty: z.number().min(-1e6).max(1e6), mode: z.enum(['set', 'add', 'waste']) }), req.body);
    const g = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(idParam(req)); if (!g) throw err('Not found', 404);
    const cur = g.stock ?? 0; const next = mode === 'set' ? qty : mode === 'add' ? cur + qty : cur - Math.abs(qty);
    const stock = adjustStock(g, next, mode === 'set' ? 'count' : mode === 'waste' ? 'waste' : 'added', `ingredient.${mode}`, req.user, clientIp(req));
    notifyStaff('menu'); res.json({ ok: true, stock });
  });
  staff.put('/recipes/:itemId', mgr, (req, res) => {
    const itemId = Number(req.params.itemId); if (!Number.isInteger(itemId)) throw err('Bad item');
    const { lines } = parse(z.object({ lines: z.array(z.object({ ingredientId: z.number().int(), qty: z.number().positive().max(10000) })).max(40) }), req.body);
    let before = [];
    db.transaction(() => {
      before = db.prepare('SELECT ingredient_id, qty FROM item_recipes WHERE item_id = ?').all(itemId);
      db.prepare('DELETE FROM item_recipes WHERE item_id = ?').run(itemId);
      const ins = db.prepare('INSERT OR REPLACE INTO item_recipes (item_id, ingredient_id, qty) VALUES (?, ?, ?)');
      for (const l of lines) ins.run(itemId, l.ingredientId, l.qty);
    })();
    for (const fn of recipeHooks) fn(itemId, before, lines, req.user);
    audit(req.user, 'recipe.save', `item ${itemId}: ${lines.length} ingredients`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });

  /* ================= Suppliers and purchase orders ================= */
  // round 61 (supdelivery.js): deliveryDays ([1,4] or "1,4"), leadDays (0-14) and attachCsv; left out on a change = kept
  const supSchema = z.object({ name: z.string().trim().min(1).max(60), email: z.string().trim().email().max(120).optional().or(z.literal('')), phone: z.string().trim().max(30).optional(), notes: z.string().trim().max(200).optional(),
    deliveryDays: z.any().optional(), leadDays: z.any().optional(), attachCsv: z.boolean().optional() });
  const supDelivery = (b) => ({ days: b.deliveryDays === undefined ? null : deliveryDaysArg(b.deliveryDays), lead: b.leadDays === undefined ? null : leadDaysArg(b.leadDays), csv: b.attachCsv === undefined ? null : b.attachCsv ? 1 : 0 });
  staff.post('/suppliers', mgr, (req, res) => {
    const b = parse(supSchema, req.body); const d = supDelivery(b);
    const id = db.prepare('INSERT INTO suppliers (name, email, phone, notes, delivery_days, lead_days, attach_csv) VALUES (?,?,?,?,?,?,?)').run(b.name, b.email || null, b.phone || null, b.notes || null, d.days ?? '', d.lead ?? 1, d.csv ?? 1).lastInsertRowid;
    audit(req.user, 'supplier.add', b.name, clientIp(req)); res.json({ id });
  });
  staff.put('/suppliers/:id', mgr, (req, res) => {
    const b = parse(supSchema, req.body); const d = supDelivery(b);
    db.prepare('UPDATE suppliers SET name=?, email=?, phone=?, notes=?, delivery_days=COALESCE(?, delivery_days), lead_days=COALESCE(?, lead_days), attach_csv=COALESCE(?, attach_csv) WHERE id=?').run(b.name, b.email || null, b.phone || null, b.notes || null, d.days, d.lead, d.csv, idParam(req));
    res.json({ ok: true });
  });
  staff.delete('/suppliers/:id', mgr, (req, res) => { db.prepare('UPDATE suppliers SET active = 0 WHERE id = ?').run(idParam(req)); res.json({ ok: true }); });

  function poView(po) {
    const lines = db.prepare('SELECT l.*, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id').all(po.id);
    const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(po.supplier_id);
    return { ...po, supplier: sup ? { ...sup, ...supplierDeliveryFields(sup) } : sup, lines: lines.map((l) => ({ ...l, lineCents: Math.round(l.qty * l.cost_cents) })), totalCents: Math.round(lines.reduce((a, l) => a + l.qty * l.cost_cents, 0)), ...poExpectFields(po),
      // round 62: the supplier's confirmation (supconfirm.js) and the credit request for a short delivery (pocredit.js)
      ...(h.supplierConfirmFields ? h.supplierConfirmFields(po) : {}), ...(h.creditRequestFields ? h.creditRequestFields(po) : {}) };
  }
  /** Makes one draft supplier order ({supplierId, notes?, lines:[{ingredientId, qty, costCents?}]}) and audits it; gives the order view.
   * Used by POST /purchase-orders and by catering orders (recipescale.js, as h.createDraftPo). */
  function createDraftPo(b, user, ip) {
    if (!db.prepare('SELECT 1 FROM suppliers WHERE id = ? AND active = 1').get(b.supplierId)) throw err('Pick a supplier');
    const id = db.transaction(() => {
      const pid = db.prepare('INSERT INTO purchase_orders (supplier_id, notes, created_by) VALUES (?,?,?)').run(b.supplierId, b.notes || null, user.id).lastInsertRowid;
      for (const l of b.lines) { const g = db.prepare('SELECT cost_cents FROM ingredients WHERE id = ?').get(l.ingredientId); if (g) db.prepare('INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents) VALUES (?,?,?,?)').run(pid, l.ingredientId, l.qty, l.costCents ?? g.cost_cents); }
      return pid;
    })();
    setDefaultExpected(id); // round 61: the supplier's next delivery day (supdelivery.js)
    audit(user, 'po.create', `PO ${id}`, ip); return poView(db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id));
  }
  h.createDraftPo = createDraftPo;
  const median = (xs) => { const a = [...xs].sort((x, y) => x - y); const n = a.length; return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };
  const poMoney = (c) => `$${(c / 100).toFixed(2)}`;
  /** What looks unusual on a draft order, so the owner can check before sending: a line more than 3x that item's usual amount
   * (the middle of its last 6 orders, needing at least 3), or a total more than 2x the usual total for this supplier (same rule).
   * Only earlier orders that were sent or received count. */
  function unusualPo(po) {
    const out = [];
    const lines = db.prepare('SELECT l.ingredient_id, SUM(l.qty) qty, MIN(l.id) firstid, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? GROUP BY l.ingredient_id, g.name, g.unit ORDER BY firstid').all(po.id);
    for (const l of lines) {
      const past = db.prepare("SELECT SUM(l.qty) q FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id WHERE l.ingredient_id = ? AND p.id < ? AND p.status IN ('sent','received') GROUP BY p.id ORDER BY p.id DESC LIMIT 6").all(l.ingredient_id, po.id).map((r) => r.q);
      if (past.length < 3) continue;
      const usual = round(median(past), 1); const qty = round(l.qty);
      if (usual > 0 && qty > 3 * usual) out.push({ item: l.name, ingredientId: l.ingredient_id, qty, usual, unit: l.unit, text: `${l.name}: ${qty} ${l.unit}, usually about ${usual} ${l.unit}.` });
    }
    const totals = db.prepare("SELECT SUM(l.qty * l.cost_cents) t FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id WHERE p.supplier_id = ? AND p.id < ? AND p.status IN ('sent','received') GROUP BY p.id ORDER BY p.id DESC LIMIT 6").all(po.supplier_id, po.id).map((r) => Math.round(r.t));
    if (totals.length >= 3) {
      const total = Math.round(db.prepare('SELECT COALESCE(SUM(qty * cost_cents), 0) t FROM po_lines WHERE po_id = ?').get(po.id).t); const usual = Math.round(median(totals));
      if (usual > 0 && total > 2 * usual) out.push({ item: 'Order total', ingredientId: null, qty: total, usual, unit: 'cents', text: `Order total: ${poMoney(total)}, usually about ${poMoney(usual)}.` });
    }
    return out;
  }
  staff.get('/purchase-orders', mgr, (req, res) => {
    const list = db.prepare('SELECT * FROM purchase_orders ORDER BY id DESC LIMIT 50').all().map((po) => (po.status === 'draft' ? { ...poView(po), unusual: unusualPo(po) } : poView(po)));
    // suggestion: everything at or under its low mark, ordered up to par (or 3× low); what catering holds set aside is not available
    const held = heldMap();
    const sugg = db.prepare('SELECT * FROM ingredients WHERE active = 1 AND stock IS NOT NULL').all().filter((g) => g.stock - (held.get(g.id)?.qty || 0) <= g.low).map((g) => {
      const hq = held.get(g.id)?.qty || 0;
      return { ingredientId: g.id, name: g.name, unit: g.unit, supplierId: g.supplier_id, stock: round(g.stock), held: round(hq), qty: round(Math.max(1, (g.par ?? g.low * 3) - (g.stock - hq))), costCents: g.cost_cents };
    });
    res.json({ orders: list, suggested: sugg, emailEnabled: emailEnabled() });
  });
  staff.post('/purchase-orders', mgr, (req, res) => {
    const b = parse(z.object({ supplierId: z.number().int(), notes: z.string().trim().max(300).optional(), lines: z.array(z.object({ ingredientId: z.number().int(), qty: z.number().positive().max(1e6), costCents: z.number().min(0).max(1e6).optional() })).min(1).max(100),
      expectedOn: z.string().nullable().optional() }), req.body);
    const expected = expectedOnOf(b.expectedOn); // round 60: when the supplier should deliver it (poexpect.js)
    let v = createDraftPo(b, req.user, clientIp(req));
    if (expected) { db.prepare('UPDATE purchase_orders SET expected_on = ? WHERE id = ?').run(expected, v.id); v = poView(db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(v.id)); }
    res.json({ ...v, unusual: unusualPo(v) });
  });
  staff.post('/purchase-orders/:id/send', mgr, wrap(async (req, res) => {
    const po = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND status = 'draft'").get(idParam(req)); if (!po) throw err('This order was already sent', 409);
    // round 60: the expected delivery day can be set when sending (poexpect.js); left out, it is kept
    if (req.body?.expectedOn !== undefined) { const exp = expectedOnOf(req.body.expectedOn); db.prepare('UPDATE purchase_orders SET expected_on = ?, late_warned_at = NULL WHERE id = ?').run(exp, po.id); po.expected_on = exp; }
    else if (!po.expected_on) po.expected_on = setDefaultExpected(po.id); // round 61: the supplier's next delivery day
    const v = poView(po); const s = getSettings(); let emailed = false; const odd = unusualPo(po);
    if (req.body?.email && v.supplier?.email && emailEnabled()) {
      const text = v.lines.map((l) => `${round(l.qty)} ${l.unit} ${l.name}`).join('\n');
      const csv = v.supplier.attachCsv; // round 61: the order as a spreadsheet too (supdelivery.js)
      const confirm = h.supplierLink(po.id, h.publicBase(req)); // round 62: the supplier confirms from this link (supconfirm.js)
      const r = await emailGuest(v.supplier.email, { kind: 'supplier-order', businessName: s.business_name, subject: `Order ${po.id} from ${s.business_name}`, message: `Hello ${v.supplier.name},\n\nPlease send:\n${text}${po.notes ? `\n\nNotes: ${po.notes}` : ''}${po.expected_on ? `\n\nPlease deliver by ${deliverBy(po.expected_on)}.` : ''}${csv ? '\n\nThe order is attached as a spreadsheet.' : ''}\n\nPlease confirm the order, or tell us a different delivery date, with the link below.\n\nThank you.`, link: confirm, accent: s.accent, button: 'Confirm the order',
        attachments: csv ? [{ filename: `order-${po.id}.csv`, contentType: 'text/csv', content: supplierOrderCsv(po.id) }] : undefined }).catch(() => ({ ok: false }));
      emailed = r.ok;
      if (emailed) h.supplierLinkEmailed(po.id);
    }
    db.prepare("UPDATE purchase_orders SET status = 'sent', sent_at = datetime('now') WHERE id = ?").run(po.id);
    audit(req.user, 'po.send', `PO ${po.id}${emailed ? ' emailed' : ''}`, clientIp(req));
    if (odd.length) audit(req.user, 'po.send_unusual', `PO ${po.id} sent anyway: ${odd.map((u) => u.text).join(' ')}`, clientIp(req));
    res.json({ ok: true, emailed, unusual: odd.length });
  }));
  staff.post('/purchase-orders/:id/receive', mgr, (req, res) => {
    const po = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND status IN ('draft','sent')").get(idParam(req)); if (!po) throw err('This order is already closed', 409);
    const { lines } = parse(z.object({ lines: z.array(z.object({ lineId: z.number().int(), qty: z.number().min(0).max(1e6), costCents: z.number().min(0).max(1e6) })) }), req.body);
    db.transaction(() => {
      for (const l of lines) {
        const row = db.prepare('SELECT * FROM po_lines WHERE id = ? AND po_id = ?').get(l.lineId, po.id); if (!row) continue;
        db.prepare('UPDATE po_lines SET received_qty = ?, cost_cents = ? WHERE id = ?').run(l.qty, l.costCents, row.id);
        if (l.qty > 0) {
          db.prepare('UPDATE ingredients SET stock = COALESCE(stock, 0) + ?, cost_cents = ? WHERE id = ?').run(l.qty, l.costCents, row.ingredient_id);
          db.prepare("INSERT INTO ingredient_moves (ingredient_id, delta, reason, user_id) VALUES (?, ?, ?, ?)").run(row.ingredient_id, l.qty, `received PO ${po.id}`, req.user.id);
          lowCheck(row.ingredient_id);
          h.onReceive?.(row.ingredient_id, l.qty, `PO ${po.id}`);
        }
      }
      db.prepare("UPDATE purchase_orders SET status = 'received', received_at = datetime('now') WHERE id = ?").run(po.id);
    })();
    audit(req.user, 'po.receive', `PO ${po.id}`, clientIp(req)); notifyStaff('menu');
    // lines paid above a price agreed with the supplier (supplierscore.js) are flagged on the answer
    res.json({ ok: true, ...(h.overContractAnswer ? h.overContractAnswer(po.id) : {}) });
  });
  staff.post('/purchase-orders/:id/cancel', mgr, (req, res) => {
    db.prepare("UPDATE purchase_orders SET status = 'cancelled' WHERE id = ? AND status IN ('draft','sent')").run(idParam(req)); res.json({ ok: true });
  });

  /* ================= Payroll ================= */
  staff.get('/payroll', requireAuth('owner'), (req, res) => {
    const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
    const to = ok(req.query.to) ? req.query.to : localToday(); const from = ok(req.query.from) ? req.query.from : addDays(to, -13);
    if (to < from) throw err('The end date is before the start date');
    const p = payroll(from, to);
    if (req.query.format === 'gusto' || req.query.format === 'adp') {
      audit(req.user, 'payroll.export', `${req.query.format} ${from}..${to}`, clientIp(req));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${req.query.format}-hours-${from}-to-${to}.csv"`);
      return res.send(h.payrollFile(p, req.query.format));
    }
    if (req.query.format === 'csv') {
      audit(req.user, 'payroll.export', `${from}..${to}`, clientIp(req));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="payroll-${from}-to-${to}.csv"`);
      return res.send(payrollCsv(p));
    }
    res.json(p);
  });

  every('labor alerts', 10 * 60_000, () => forEachLocation(() => laborAlerts().catch((e) => console.error('labor alerts', e.message))));
}
