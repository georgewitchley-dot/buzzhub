// Round 26: the counter. Auto-gratuity for big parties, card surcharge, age checks for alcohol,
// chargeback tracker, settings change history (with undo), tax-exempt orders, round-up donations,
// health inspection practice runs, receipt footer, and staff meals.
// (The surcharge and tax-exempt rules are applied in the pay route in index.js.)
import { z } from 'zod';
import { db, getSettings, setSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { assertOpenOrder } from './monthclose.js';
import { every } from './autopilot.js';

export const INSPECTION_DEFAULTS = [
  ['Food storage', 'Cold holding at 41°F (5°C) or below'],
  ['Food storage', 'Hot holding at 135°F (57°C) or above'],
  ['Food storage', 'Raw meat stored below ready-to-eat food'],
  ['Food storage', 'Everything labeled and dated'],
  ['Food storage', 'Food kept 6 inches off the floor'],
  ['Hygiene', 'Hand sinks stocked with soap and paper towels'],
  ['Hygiene', 'Hand sinks used only for hand washing'],
  ['Hygiene', 'Gloves or utensils used with ready-to-eat food'],
  ['Hygiene', 'Hair restraints worn in the kitchen'],
  ['Cleaning', 'Sanitizer buckets at the right strength'],
  ['Cleaning', 'Dish machine reaching sanitizing temperature'],
  ['Cleaning', 'Food contact surfaces clean'],
  ['Facility', 'No signs of pests'],
  ['Facility', 'Trash areas clean and lids closed'],
  ['Facility', 'Thermometers in every cooler'],
  ['Paperwork', 'Food handler cards on file and current'],
  ['Paperwork', 'Permit posted where guests can see it'],
];

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS age_items (item_id INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS age_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER, items TEXT NOT NULL, result TEXT NOT NULL, method TEXT NOT NULL, note TEXT, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS chargebacks (id INTEGER PRIMARY KEY AUTOINCREMENT, order_number INTEGER, amount_cents INTEGER NOT NULL, reason TEXT NOT NULL, deadline TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', notes TEXT, alerted INTEGER NOT NULL DEFAULT 0, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT);
  CREATE TABLE IF NOT EXISTS settings_history (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, old_value TEXT, new_value TEXT, user_id INTEGER, user_name TEXT, undo_of INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS donations (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER, amount_cents INTEGER NOT NULL, cause TEXT NOT NULL, user_id INTEGER, month TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS inspection_items (id INTEGER PRIMARY KEY AUTOINCREMENT, area TEXT NOT NULL, text TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS inspections (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, user_name TEXT, score_pct INTEGER NOT NULL, passes INTEGER NOT NULL, fails INTEGER NOT NULL, nas INTEGER NOT NULL, notes TEXT, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS inspection_answers (id INTEGER PRIMARY KEY AUTOINCREMENT, inspection_id INTEGER NOT NULL, item_id INTEGER, area TEXT NOT NULL, text TEXT NOT NULL, result TEXT NOT NULL, note TEXT);
  CREATE TABLE IF NOT EXISTS staff_meals (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, day TEXT NOT NULL, items TEXT NOT NULL, value_cents INTEGER NOT NULL, covered_cents INTEGER NOT NULL, charged_cents INTEGER NOT NULL, logged_by INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_staff_meals ON staff_meals(user_id, day);
  CREATE INDEX IF NOT EXISTS idx_donations ON donations(month);`);
  const o = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  for (const [c, t] of [['tax_exempt', 'INTEGER NOT NULL DEFAULT 0'], ['tax_exempt_cert', 'TEXT'], ['surcharge_cents', 'INTEGER NOT NULL DEFAULT 0']]) if (!o.includes(c)) db.exec(`ALTER TABLE orders ADD COLUMN ${c} ${t}`);
  const cu = db.prepare('PRAGMA table_info(customers)').all().map((c) => c.name);
  if (!cu.includes('tax_exempt_cert')) db.exec('ALTER TABLE customers ADD COLUMN tax_exempt_cert TEXT');
  if (!db.prepare('SELECT 1 FROM inspection_items LIMIT 1').get()) {
    const ins = db.prepare('INSERT INTO inspection_items (area, text, sort) VALUES (?,?,?)');
    INSPECTION_DEFAULTS.forEach(([a, t], i) => ins.run(a, t, i));
  }
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/** Called by PUT /settings with the settings before the change and the validated body. */
export function recordSettings(user, before, body) {
  const ins = db.prepare('INSERT INTO settings_history (key, old_value, new_value, user_id, user_name) VALUES (?,?,?,?,?)');
  for (const [k, v] of Object.entries(body)) {
    const nv = String(v); const ov = before[k] === undefined ? null : String(before[k]);
    if (ov !== nv) ins.run(k, ov, nv, user?.id ?? null, user?.name ?? null);
  }
  db.prepare('DELETE FROM settings_history WHERE id NOT IN (SELECT id FROM settings_history ORDER BY id DESC LIMIT 2000)').run();
}

/** Party size for an order: its guest, or the guest seated at its table. */
function partyOf(o) {
  if (o.guest_id) { const g = db.prepare('SELECT party_size FROM guests WHERE id = ?').get(o.guest_id); if (g?.party_size) return g.party_size; }
  if (o.table_id) { const g = db.prepare('SELECT g.party_size FROM tables t JOIN guests g ON g.id = t.guest_id WHERE t.id = ?').get(o.table_id); if (g?.party_size) return g.party_size; }
  return 0;
}

export function registerCounter({ app, staff, io, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager'); const owner = requireAuth('owner');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
  const range = (q, back = 6) => {
    const today = localToday();
    const to = DAY.test(String(q.to || '')) ? String(q.to) : today;
    const from = DAY.test(String(q.from || '')) ? String(q.from) : addDays(to, -back);
    return { from, to };
  };

  /* ---------- order extras for the register (auto-gratuity, surcharge, tax-exempt, age items) ---------- */
  staff.get('/counter/orders/:id', (req, res) => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(idParam(req));
    if (!o) throw err('Not found', 404);
    const s = getSettings(); const party = partyOf(o);
    const gratParty = Number(s.auto_grat_party) || 0; const gratPct = Number(s.auto_grat_pct) || 0;
    const base = o.subtotal_cents - o.discount_cents;
    const gratOn = gratParty > 0 && gratPct > 0 && party >= gratParty;
    const surPct = Number(s.card_surcharge_pct) || 0;
    const age = db.prepare('SELECT DISTINCT oi.name FROM order_items oi JOIN age_items a ON a.item_id = oi.item_id WHERE oi.order_id = ? ORDER BY oi.name').all(o.id).map((r) => r.name);
    const checked = db.prepare("SELECT result FROM age_checks WHERE order_id = ? ORDER BY id DESC LIMIT 1").get(o.id);
    let cert = o.tax_exempt_cert || null;
    if (!cert && o.customer_id) cert = db.prepare('SELECT tax_exempt_cert FROM customers WHERE id = ?').get(o.customer_id)?.tax_exempt_cert || null;
    res.json({ partySize: party, autoGratPct: gratOn ? gratPct : 0, autoGratCents: gratOn ? Math.round(base * gratPct / 100) : 0,
      surchargePct: surPct, surchargeCents: surPct > 0 ? Math.round((base + (o.tax_exempt ? 0 : o.tax_cents)) * surPct / 100) : 0,
      taxExempt: Boolean(o.tax_exempt), cert, ageItems: age, ageMin: Number(s.age_min) || 21, ageChecked: checked?.result || null,
      roundup: s.roundup_enabled === '1' ? { cause: s.roundup_cause || 'charity' } : null });
  });

  /* ---------- tax-exempt orders and customers ---------- */
  staff.post('/counter/orders/:id/tax-exempt', mgr, (req, res) => {
    const id = idParam(req);
    const b = parse(z.object({ exempt: z.boolean(), cert: z.string().trim().max(60).optional() }), req.body);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o) throw err('Not found', 404);
    if (['paid', 'void'].includes(o.status) || o.prepaid) throw err('Order already closed', 409);
    assertOpenOrder(o); // round 62
    let cert = b.cert || '';
    if (b.exempt && !cert && o.customer_id) cert = db.prepare('SELECT tax_exempt_cert FROM customers WHERE id = ?').get(o.customer_id)?.tax_exempt_cert || '';
    if (b.exempt && !cert) throw err('Enter the tax-exempt certificate number');
    const tax = b.exempt ? 0 : Math.round((o.subtotal_cents - o.discount_cents) * Number(getSettings().tax_rate) / 100);
    const total = o.subtotal_cents - o.discount_cents + tax + (o.fee_cents || 0);
    db.prepare('UPDATE orders SET tax_exempt = ?, tax_exempt_cert = ?, tax_cents = ?, total_cents = ? WHERE id = ?').run(b.exempt ? 1 : 0, b.exempt ? cert : null, tax, total, id);
    audit(req.user, 'order.tax_exempt', `#${o.number} ${b.exempt ? `exempt (${cert})` : 'taxed'}`, clientIp(req));
    notifyStaff('orders');
    res.json({ ok: true, taxCents: tax, totalCents: total });
  });
  staff.put('/counter/customers/:id/tax-exempt', mgr, (req, res) => {
    const id = idParam(req);
    const b = parse(z.object({ cert: z.string().trim().max(60) }), req.body);
    const c = db.prepare('SELECT id, name FROM customers WHERE id = ?').get(id);
    if (!c) throw err('Not found', 404);
    db.prepare('UPDATE customers SET tax_exempt_cert = ? WHERE id = ?').run(b.cert || null, id);
    audit(req.user, 'customer.tax_exempt', `${c.name}: ${b.cert || 'removed'}`, clientIp(req));
    res.json({ ok: true, cert: b.cert || null });
  });

  /* ---------- age checks ---------- */
  const ageList = () => ({ minAge: Number(getSettings().age_min) || 21,
    items: db.prepare('SELECT a.item_id itemId, m.name FROM age_items a JOIN menu_items m ON m.id = a.item_id ORDER BY m.name').all() });
  staff.get('/counter/age-items', (req, res) => res.json(ageList()));
  staff.put('/counter/age-items', mgr, (req, res) => {
    const b = parse(z.object({ itemIds: z.array(z.number().int().positive()).max(500) }), req.body);
    db.prepare('DELETE FROM age_items').run();
    const ins = db.prepare('INSERT OR IGNORE INTO age_items (item_id) SELECT id FROM menu_items WHERE id = ?');
    for (const i of b.itemIds) ins.run(i);
    audit(req.user, 'age.items', `${b.itemIds.length} items`, clientIp(req));
    res.json(ageList());
  });
  staff.post('/counter/age-checks', (req, res) => {
    const b = parse(z.object({ orderId: z.number().int().positive().optional(), items: z.string().trim().min(1).max(200), result: z.enum(['passed', 'refused']), method: z.enum(['id', 'over_age']).default('id'), note: z.string().trim().max(200).optional() }), req.body);
    const r = db.prepare('INSERT INTO age_checks (order_id, items, result, method, note, user_id) VALUES (?,?,?,?,?,?)').run(b.orderId ?? null, b.items, b.result, b.method, b.note || null, req.user.id);
    audit(req.user, 'age.check', `${b.result}: ${b.items}`, clientIp(req));
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });
  staff.get('/counter/age-checks', mgr, (req, res) => {
    const { from, to } = range(req.query, 29);
    const list = db.prepare("SELECT c.id, c.order_id, c.items, c.result, c.method, c.note, c.at, u.name user_name FROM age_checks c LEFT JOIN users u ON u.id = c.user_id WHERE substr(c.at,1,10) >= ? AND substr(c.at,1,10) <= ? ORDER BY c.id DESC LIMIT 300").all(from, to);
    res.json({ from, to, list, refused: list.filter((x) => x.result === 'refused').length });
  });

  /* ---------- chargebacks ---------- */
  const cbSchema = z.object({ orderNumber: z.number().int().positive().nullable().optional(), amountCents: z.number().int().min(1).max(10_000_000), reason: z.string().trim().min(1).max(120), deadline: z.string().regex(DAY, 'Pick the response deadline'), notes: z.string().trim().max(600).optional() });
  const cbStatus = z.enum(['open', 'submitted', 'won', 'lost', 'accepted']);
  const cbRow = (id) => { const r = db.prepare('SELECT * FROM chargebacks WHERE id = ?').get(id); if (!r) throw err('Not found', 404); return r; };
  staff.get('/counter/chargebacks', mgr, (req, res) => {
    const list = db.prepare("SELECT * FROM chargebacks ORDER BY CASE WHEN status IN ('open','submitted') THEN 0 ELSE 1 END, deadline, id DESC LIMIT 300").all();
    const soon = addDays(localToday(), 3);
    const open = list.filter((x) => x.status === 'open' || x.status === 'submitted');
    res.json({ list, openCount: open.length, openCents: open.reduce((a, x) => a + x.amount_cents, 0), dueSoon: list.filter((x) => x.status === 'open' && x.deadline <= soon).length,
      lostCents: list.filter((x) => x.status === 'lost' || x.status === 'accepted').reduce((a, x) => a + x.amount_cents, 0) });
  });
  staff.post('/counter/chargebacks', mgr, (req, res) => {
    const b = parse(cbSchema, req.body);
    const r = db.prepare('INSERT INTO chargebacks (order_number, amount_cents, reason, deadline, notes, created_by) VALUES (?,?,?,?,?,?)').run(b.orderNumber ?? null, b.amountCents, b.reason, b.deadline, b.notes || null, req.user.id);
    audit(req.user, 'chargeback.add', `${b.reason} $${(b.amountCents / 100).toFixed(2)}`, clientIp(req));
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });
  staff.put('/counter/chargebacks/:id', mgr, (req, res) => {
    const id = idParam(req);
    const b = parse(cbSchema.extend({ status: cbStatus }).partial(), req.body);
    const r = cbRow(id);
    const n = { order_number: b.orderNumber !== undefined ? b.orderNumber : r.order_number, amount_cents: b.amountCents ?? r.amount_cents, reason: b.reason ?? r.reason,
      deadline: b.deadline ?? r.deadline, notes: b.notes !== undefined ? (b.notes || null) : r.notes, status: b.status ?? r.status };
    db.prepare('UPDATE chargebacks SET order_number=?, amount_cents=?, reason=?, deadline=?, notes=?, status=?, alerted = CASE WHEN ? <> deadline THEN 0 ELSE alerted END, updated_at=? WHERE id=?')
      .run(n.order_number, n.amount_cents, n.reason, n.deadline, n.notes, n.status, n.deadline, nowSql(), id);
    audit(req.user, 'chargeback.update', `${r.reason}: ${n.status}`, clientIp(req));
    res.json({ ok: true });
  });
  staff.delete('/counter/chargebacks/:id', owner, (req, res) => {
    const r = cbRow(idParam(req));
    db.prepare('DELETE FROM chargebacks WHERE id = ?').run(r.id);
    audit(req.user, 'chargeback.delete', r.reason, clientIp(req));
    res.json({ ok: true });
  });
  h.chargebackAlerts = () => {
    const soon = addDays(localToday(), 3);
    const due = db.prepare("SELECT * FROM chargebacks WHERE status = 'open' AND alerted = 0 AND deadline <= ? ORDER BY deadline").all(soon);
    if (!due.length) return 0;
    const name = getSettings().business_name;
    h.alertOwners?.(`${name}: chargeback reply due`, due.map((x) => `${x.reason}, $${(x.amount_cents / 100).toFixed(2)}, reply by ${x.deadline}`).join('\n'), 'chargeback');
    const up = db.prepare('UPDATE chargebacks SET alerted = 1 WHERE id = ?'); for (const x of due) up.run(x.id);
    return due.length;
  };
  every('chargeback alerts', 3600_000, () => forEachLocation(() => { try { h.chargebackAlerts(); } catch { /* next hour */ } }));

  /* ---------- settings change history ---------- */
  staff.get('/counter/settings-history', mgr, (req, res) => {
    res.json(db.prepare('SELECT id, key, old_value, new_value, user_name, undo_of, at FROM settings_history ORDER BY id DESC LIMIT 200').all());
  });
  staff.post('/counter/settings-history/:id/undo', mgr, (req, res) => {
    const r = db.prepare('SELECT * FROM settings_history WHERE id = ?').get(idParam(req));
    if (!r) throw err('Not found', 404);
    if (r.old_value === null) throw err('That setting had no earlier value', 409);
    const cur = getSettings()[r.key];
    if (String(cur) !== r.new_value) throw err('That setting has changed again since. Undo the newer change first.', 409);
    setSettings({ [r.key]: r.old_value });
    db.prepare('INSERT INTO settings_history (key, old_value, new_value, user_id, user_name, undo_of) VALUES (?,?,?,?,?,?)').run(r.key, r.new_value, r.old_value, req.user.id, req.user.name, r.id);
    audit(req.user, 'settings.undo', r.key, clientIp(req));
    io.emit('settings', getSettings());
    res.json({ ok: true, key: r.key, value: r.old_value });
  });

  /* ---------- round-up donations ---------- */
  staff.post('/counter/donations', (req, res) => {
    const b = parse(z.object({ orderId: z.number().int().positive().optional(), amountCents: z.number().int().min(1).max(10000) }), req.body);
    const s = getSettings();
    if (s.roundup_enabled !== '1') throw err('Round-up is turned off', 409);
    const cause = s.roundup_cause || 'charity';
    const r = db.prepare('INSERT INTO donations (order_id, amount_cents, cause, user_id, month) VALUES (?,?,?,?,?)').run(b.orderId ?? null, b.amountCents, cause, req.user.id, localToday().slice(0, 7));
    audit(req.user, 'donation.add', `$${(b.amountCents / 100).toFixed(2)} for ${cause}`, clientIp(req));
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });
  staff.get('/counter/donations', mgr, (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : localToday().slice(0, 7);
    const list = db.prepare('SELECT d.id, d.order_id, d.amount_cents, d.cause, d.at, u.name user_name FROM donations d LEFT JOIN users u ON u.id = d.user_id WHERE d.month = ? ORDER BY d.id DESC').all(month);
    const byCause = db.prepare('SELECT cause, COUNT(*) n, SUM(amount_cents) cents FROM donations WHERE month = ? GROUP BY cause ORDER BY cents DESC').all(month);
    res.json({ month, count: list.length, totalCents: list.reduce((a, x) => a + x.amount_cents, 0), byCause, list: list.slice(0, 300) });
  });

  /* ---------- health inspection practice ---------- */
  staff.get('/counter/inspection/items', mgr, (req, res) => res.json(db.prepare('SELECT id, area, text FROM inspection_items WHERE active = 1 ORDER BY sort, id').all()));
  staff.post('/counter/inspection/items', mgr, (req, res) => {
    const b = parse(z.object({ area: z.string().trim().min(1).max(40), text: z.string().trim().min(1).max(200) }), req.body);
    const sort = db.prepare('SELECT COALESCE(MAX(sort),0) + 1 n FROM inspection_items').get().n;
    const r = db.prepare('INSERT INTO inspection_items (area, text, sort) VALUES (?,?,?)').run(b.area, b.text, sort);
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });
  staff.delete('/counter/inspection/items/:id', mgr, (req, res) => {
    const r = db.prepare('UPDATE inspection_items SET active = 0 WHERE id = ? AND active = 1').run(idParam(req));
    if (!r.changes) throw err('Not found', 404);
    res.json({ ok: true });
  });
  staff.post('/counter/inspections', mgr, (req, res) => {
    const b = parse(z.object({ answers: z.array(z.object({ itemId: z.number().int().positive(), result: z.enum(['pass', 'fail', 'na']), note: z.string().trim().max(200).optional() })).min(1).max(300), notes: z.string().trim().max(600).optional() }), req.body);
    const items = new Map(db.prepare('SELECT id, area, text FROM inspection_items').all().map((x) => [x.id, x]));
    for (const a of b.answers) if (!items.has(a.itemId)) throw err('That checklist item is gone. Reload the list.', 400);
    const passes = b.answers.filter((a) => a.result === 'pass').length; const fails = b.answers.filter((a) => a.result === 'fail').length;
    const nas = b.answers.length - passes - fails; const score = passes + fails ? Math.round((passes / (passes + fails)) * 100) : 100;
    const id = Number(db.prepare('INSERT INTO inspections (user_id, user_name, score_pct, passes, fails, nas, notes) VALUES (?,?,?,?,?,?,?)').run(req.user.id, req.user.name, score, passes, fails, nas, b.notes || null).lastInsertRowid);
    const ins = db.prepare('INSERT INTO inspection_answers (inspection_id, item_id, area, text, result, note) VALUES (?,?,?,?,?,?)');
    for (const a of b.answers) { const it = items.get(a.itemId); ins.run(id, a.itemId, it.area, it.text, a.result, a.note || null); }
    audit(req.user, 'inspection.run', `${score}% (${fails} to fix)`, clientIp(req));
    res.json({ ok: true, id, scorePct: score, fails });
  });
  staff.get('/counter/inspections', mgr, (req, res) => res.json(db.prepare('SELECT id, user_name, score_pct, passes, fails, nas, notes, at FROM inspections ORDER BY id DESC LIMIT 50').all()));
  staff.get('/counter/inspections/:id', mgr, (req, res) => {
    const r = db.prepare('SELECT id, user_name, score_pct, passes, fails, nas, notes, at FROM inspections WHERE id = ?').get(idParam(req));
    if (!r) throw err('Not found', 404);
    res.json({ ...r, answers: db.prepare('SELECT item_id, area, text, result, note FROM inspection_answers WHERE inspection_id = ? ORDER BY id').all(r.id) });
  });

  /* ---------- staff meals ---------- */
  const mealUsed = (uid, day) => db.prepare('SELECT COALESCE(SUM(covered_cents),0) c FROM staff_meals WHERE user_id = ? AND day = ?').get(uid, day).c;
  const mealPolicy = () => { const s = getSettings(); return { allowanceCents: Number(s.staff_meal_allowance_cents) || 0, discountPct: Number(s.staff_meal_discount_pct) || 0 }; };
  staff.get('/counter/meals/mine', (req, res) => {
    const day = localToday(); const p = mealPolicy(); const used = mealUsed(req.user.id, day);
    res.json({ ...p, usedCents: used, leftCents: Math.max(0, p.allowanceCents - used),
      list: db.prepare('SELECT id, items, value_cents, covered_cents, charged_cents, at FROM staff_meals WHERE user_id = ? AND day = ? ORDER BY id').all(req.user.id, day).map((x) => ({ ...x, items: JSON.parse(x.items) })) });
  });
  staff.post('/counter/meals', (req, res) => {
    const b = parse(z.object({ userId: z.number().int().positive().optional(), items: z.array(z.object({ name: z.string().trim().min(1).max(60), cents: z.number().int().min(0).max(100000), qty: z.number().int().min(1).max(20).default(1) })).min(1).max(30) }), req.body);
    const uid = b.userId ?? req.user.id;
    if (uid !== req.user.id && !isMgr(req.user)) throw err('Only a manager can log a meal for someone else', 403);
    const who = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(uid);
    if (!who) throw err('Not found', 404);
    const day = localToday(); const p = mealPolicy();
    const value = b.items.reduce((a, x) => a + x.cents * x.qty, 0);
    const left = Math.max(0, p.allowanceCents - mealUsed(uid, day));
    const covered = Math.min(left, value); const charged = Math.round((value - covered) * (100 - p.discountPct) / 100);
    const r = db.prepare('INSERT INTO staff_meals (user_id, day, items, value_cents, covered_cents, charged_cents, logged_by) VALUES (?,?,?,?,?,?,?)').run(uid, day, JSON.stringify(b.items), value, covered, charged, req.user.id);
    audit(req.user, 'meal.log', `${who.name}: $${(value / 100).toFixed(2)}, pays $${(charged / 100).toFixed(2)}`, clientIp(req));
    res.json({ ok: true, id: Number(r.lastInsertRowid), valueCents: value, coveredCents: covered, chargedCents: charged, allowanceLeftCents: left - covered });
  });
  staff.get('/counter/meals', mgr, (req, res) => {
    const { from, to } = range(req.query);
    const list = db.prepare('SELECT m.id, m.user_id, u.name, m.day, m.items, m.value_cents, m.covered_cents, m.charged_cents, m.at FROM staff_meals m LEFT JOIN users u ON u.id = m.user_id WHERE m.day >= ? AND m.day <= ? ORDER BY m.id DESC LIMIT 500').all(from, to)
      .map((x) => ({ ...x, items: JSON.parse(x.items) }));
    const by = new Map();
    for (const x of list) { const a = by.get(x.user_id) || { userId: x.user_id, name: x.name, meals: 0, valueCents: 0, coveredCents: 0, chargedCents: 0 }; a.meals += 1; a.valueCents += x.value_cents; a.coveredCents += x.covered_cents; a.chargedCents += x.charged_cents; by.set(x.user_id, a); }
    const people = [...by.values()].sort((a, b) => b.valueCents - a.valueCents || a.userId - b.userId);
    res.json({ from, to, list, people, totals: { meals: list.length, valueCents: people.reduce((a, x) => a + x.valueCents, 0), coveredCents: people.reduce((a, x) => a + x.coveredCents, 0), chargedCents: people.reduce((a, x) => a + x.chargedCents, 0) } });
  });
}
