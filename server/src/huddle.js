// Round 27: the pre-shift huddle and the back of house. Pre-shift lineup (shown at clock-in, with who has read it),
// named floor sections assigned to a server in one tap, supplier price comparison, driver mileage with
// reimbursement, and recipe cards with steps, photos and scaling.
// (Shift swaps, time off and availability on the lock screen are in people.js + timeclock.js.)
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { dayBounds } from './ops.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS lineups (day TEXT PRIMARY KEY, note TEXT, specials TEXT, focus TEXT, updated_by INTEGER, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS lineup_reads (day TEXT NOT NULL, user_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (day, user_id));
  CREATE TABLE IF NOT EXISTS floor_sections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#7aa7ff', sort INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS floor_section_tables (table_id INTEGER PRIMARY KEY, section_id INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS supplier_quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, ingredient_id INTEGER NOT NULL, supplier_id INTEGER NOT NULL, cost_cents REAL NOT NULL, note TEXT, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS driver_trips (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, day TEXT NOT NULL, miles REAL NOT NULL, note TEXT, orders INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'manual', created_by INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS recipe_cards (item_id INTEGER PRIMARY KEY, yield_qty REAL NOT NULL DEFAULT 1, yield_unit TEXT NOT NULL DEFAULT 'portion', prep_minutes INTEGER, steps TEXT NOT NULL DEFAULT '[]', notes TEXT, updated_by INTEGER, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS recipe_photos (item_id INTEGER NOT NULL, step INTEGER NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (item_id, step));
  CREATE INDEX IF NOT EXISTS idx_supplier_quotes ON supplier_quotes(ingredient_id, at);
  CREATE INDEX IF NOT EXISTS idx_driver_trips ON driver_trips(day, user_id);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
/** Straight-line distance in miles. */
export function milesBetween(aLat, aLng, bLat, bLng) {
  const R = 3958.7613; const r = (x) => (x * Math.PI) / 180;
  const d = Math.sin(r(bLat - aLat) / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(r(bLng - aLng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(d));
}

export function registerHuddle({ app, staff, io, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
  const dayQ = (q) => (DAY.test(String(q || '')) ? String(q) : localToday());

  /* ---------- pre-shift lineup ---------- */
  const lineupFor = (day, withReads = false) => {
    const l = db.prepare('SELECT l.*, u.name by_name FROM lineups l LEFT JOIN users u ON u.id = l.updated_by WHERE l.day = ?').get(day);
    const out = db.prepare('SELECT name FROM menu_items WHERE stock IS NOT NULL AND stock <= 0 ORDER BY name').all().map((x) => x.name);
    const low = db.prepare('SELECT name, stock FROM menu_items WHERE active = 1 AND stock IS NOT NULL AND stock > 0 AND stock <= COALESCE(low_stock, 0) ORDER BY name').all();
    const bookings = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(party_size),0) p FROM bookings WHERE substr(start_local,1,10) = ? AND status IN ('booked','checked_in')").get(day);
    const big = db.prepare("SELECT substr(start_local,12,5) t, party_size FROM bookings WHERE substr(start_local,1,10) = ? AND status IN ('booked','checked_in') AND party_size >= 6 ORDER BY start_local").all(day);
    const res = { day, note: l?.note || '', specials: l?.specials || '', focus: l?.focus || '', updatedBy: l?.by_name || null, updatedAt: l?.updated_at || null,
      eightySixed: out, low: low.map((x) => ({ name: x.name, left: x.stock })), bookings: bookings.n, bookingCovers: bookings.p, bigParties: big.map((x) => ({ time: x.t, size: x.party_size })),
      celebrations: day === localToday() ? (h.celebrationsToday?.() || []) : [], equipmentDown: day === localToday() ? (h.equipmentDown?.() || []).map((x) => x.name) : [],
      mod: h.modFor?.(day) || null, events: h.eventsOn?.(day) || [] };
    if (withReads) res.readBy = db.prepare('SELECT u.name, r.at FROM lineup_reads r JOIN users u ON u.id = r.user_id WHERE r.day = ? ORDER BY r.at, r.user_id').all(day);
    return res;
  };
  h.lineupFor = (day) => { const l = lineupFor(day); return l.note || l.specials || l.focus || l.eightySixed.length || l.celebrations.length || l.equipmentDown.length || l.mod || l.events.length ? l : null; };
  h.lineupRead = (uid) => { const day = localToday(); if (db.prepare('SELECT 1 FROM lineups WHERE day = ?').get(day)) db.prepare('INSERT OR IGNORE INTO lineup_reads (day, user_id) VALUES (?, ?)').run(day, uid); };
  staff.get('/huddle/lineup', (req, res) => res.json(lineupFor(dayQ(req.query.day), isMgr(req.user))));
  staff.put('/huddle/lineup', mgr, (req, res) => {
    const b = parse(z.object({ day: z.string().regex(DAY, 'Pick a day'), note: z.string().trim().max(600).default(''), specials: z.string().trim().max(600).default(''), focus: z.string().trim().max(200).default('') }), req.body);
    if (b.day < addDays(localToday(), -1)) throw err('That day has passed');
    db.prepare('INSERT INTO lineups (day, note, specials, focus, updated_by, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET note = excluded.note, specials = excluded.specials, focus = excluded.focus, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
      .run(b.day, b.note, b.specials, b.focus, req.user.id, nowSql());
    db.prepare('DELETE FROM lineup_reads WHERE day = ?').run(b.day);
    audit(req.user, 'lineup.save', b.day, clientIp(req)); notifyStaff('lineup');
    res.json(lineupFor(b.day, true));
  });
  staff.post('/huddle/lineup/read', (req, res) => { h.lineupRead(req.user.id); res.json({ ok: true }); });

  /* ---------- floor sections ---------- */
  const sections = () => {
    const tables = db.prepare('SELECT t.id, t.label, t.seats, t.server_id, t.status, st.section_id FROM tables t LEFT JOIN floor_section_tables st ON st.table_id = t.id ORDER BY t.id').all();
    const users = Object.fromEntries(db.prepare('SELECT id, name FROM users').all().map((u) => [u.id, u.name]));
    const list = db.prepare('SELECT * FROM floor_sections ORDER BY sort, id').all().map((s) => {
      const mine = tables.filter((t) => t.section_id === s.id);
      const ids = [...new Set(mine.map((t) => t.server_id))];
      const sid = ids.length === 1 && ids[0] ? ids[0] : null;
      return { id: s.id, name: s.name, color: s.color, tables: mine.map((t) => ({ id: t.id, label: t.label, seats: t.seats, status: t.status })), seats: mine.reduce((a, t) => a + t.seats, 0),
        server: sid ? { id: sid, name: users[sid] || '' } : null, mixed: ids.length > 1 };
    });
    const { start } = dayBounds(localToday());
    const covers = db.prepare('SELECT t.server_id sid, COALESCE(SUM(g.party_size),0) c FROM guests g JOIN tables t ON t.id = g.table_id WHERE g.seated_at >= ? AND t.server_id IS NOT NULL GROUP BY t.server_id').all(start);
    const on = db.prepare('SELECT DISTINCT u.id, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL ORDER BY u.name').all();
    return { sections: list, unsectioned: tables.filter((t) => !t.section_id).map((t) => ({ id: t.id, label: t.label, seats: t.seats })),
      onClock: on.map((u) => ({ id: u.id, name: u.name, covers: covers.find((c) => c.sid === u.id)?.c || 0, section: list.find((s) => s.server?.id === u.id)?.name || null })) };
  };
  const secSchema = z.object({ name: z.string().trim().min(1).max(30), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#7aa7ff'), tableIds: z.array(z.number().int().positive()).max(200).default([]) });
  const setTables = (id, tableIds) => {
    db.prepare('DELETE FROM floor_section_tables WHERE section_id = ?').run(id);
    const ins = db.prepare('INSERT INTO floor_section_tables (table_id, section_id) SELECT id, ? FROM tables WHERE id = ? ON CONFLICT(table_id) DO UPDATE SET section_id = excluded.section_id');
    for (const t of tableIds) ins.run(id, t);
  };
  const secRow = (id) => { const r = db.prepare('SELECT * FROM floor_sections WHERE id = ?').get(id); if (!r) throw err('Not found', 404); return r; };
  staff.get('/huddle/sections', (req, res) => res.json(sections()));
  staff.post('/huddle/sections', mgr, (req, res) => {
    const b = parse(secSchema, req.body);
    const sort = db.prepare('SELECT COALESCE(MAX(sort),0) + 1 n FROM floor_sections').get().n;
    const id = Number(db.prepare('INSERT INTO floor_sections (name, color, sort) VALUES (?,?,?)').run(b.name, b.color, sort).lastInsertRowid);
    setTables(id, b.tableIds);
    audit(req.user, 'section.add', b.name, clientIp(req)); notifyStaff('tables');
    res.json({ ok: true, id });
  });
  staff.put('/huddle/sections/:id', mgr, (req, res) => {
    const id = idParam(req);
    const b = parse(secSchema, req.body);
    secRow(id);
    db.prepare('UPDATE floor_sections SET name = ?, color = ? WHERE id = ?').run(b.name, b.color, id);
    setTables(id, b.tableIds);
    audit(req.user, 'section.edit', b.name, clientIp(req)); notifyStaff('tables');
    res.json({ ok: true });
  });
  staff.delete('/huddle/sections/:id', mgr, (req, res) => {
    const r = secRow(idParam(req));
    db.prepare('DELETE FROM floor_section_tables WHERE section_id = ?').run(r.id);
    db.prepare('DELETE FROM floor_sections WHERE id = ?').run(r.id);
    h.syncSections?.();
    audit(req.user, 'section.delete', r.name, clientIp(req)); notifyStaff('tables');
    res.json({ ok: true });
  });
  staff.post('/huddle/sections/:id/assign', mgr, (req, res) => {
    const id = idParam(req);
    const b = parse(z.object({ userId: z.number().int().positive().nullable() }), req.body);
    const r = secRow(id);
    let who = null;
    if (b.userId !== null) { who = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(b.userId); if (!who) throw err('Not found', 404); }
    const n = db.prepare('UPDATE tables SET server_id = ? WHERE id IN (SELECT table_id FROM floor_section_tables WHERE section_id = ?)').run(who ? who.id : null, id).changes;
    h.syncSections?.(); // section history starts the stint now, not at the next minute's sync
    audit(req.user, 'section.assign', `${r.name}: ${who ? who.name : 'nobody'}`, clientIp(req)); notifyStaff('tables');
    res.json({ ok: true, tables: n });
  });
  staff.post('/huddle/sections/clear', mgr, (req, res) => {
    const n = db.prepare('UPDATE tables SET server_id = NULL WHERE id IN (SELECT table_id FROM floor_section_tables)').run().changes;
    h.syncSections?.();
    audit(req.user, 'section.clear', `${n} tables`, clientIp(req)); notifyStaff('tables');
    res.json({ ok: true, tables: n });
  });

  /* ---------- supplier price comparison ---------- */
  const pricePoints = (ingId) => db.prepare(`
    SELECT 'order' source, l.id ref, p.supplier_id, s.name supplier, l.cost_cents, p.received_at at, NULL note FROM po_lines l JOIN purchase_orders p ON p.id = l.po_id JOIN suppliers s ON s.id = p.supplier_id
      WHERE l.ingredient_id = ? AND p.status = 'received' AND p.received_at IS NOT NULL AND l.cost_cents > 0
    UNION ALL
    SELECT 'quote' source, q.id ref, q.supplier_id, s.name supplier, q.cost_cents, q.at, q.note FROM supplier_quotes q JOIN suppliers s ON s.id = q.supplier_id WHERE q.ingredient_id = ?
    ORDER BY at, source, ref`).all(ingId, ingId);
  staff.get('/huddle/prices', mgr, (req, res) => {
    const ings = db.prepare('SELECT g.id, g.name, g.unit, g.cost_cents, g.supplier_id, s.name supplier FROM ingredients g LEFT JOIN suppliers s ON s.id = g.supplier_id WHERE g.active = 1 ORDER BY g.name, g.id').all();
    const out = [];
    for (const g of ings) {
      const pts = pricePoints(g.id); if (!pts.length) continue;
      const by = new Map();
      for (const p of pts) by.set(p.supplier_id, { supplierId: p.supplier_id, name: p.supplier, latestCents: r2(p.cost_cents), latestAt: p.at, source: p.source, points: (by.get(p.supplier_id)?.points || 0) + 1 });
      const sups = [...by.values()].sort((a, b) => a.latestCents - b.latestCents || a.supplierId - b.supplierId);
      const cheap = sups[0]; const cur = r2(g.cost_cents);
      out.push({ ingredientId: g.id, name: g.name, unit: g.unit, currentCents: cur, currentSupplier: g.supplier || null, suppliers: sups, cheapest: { supplierId: cheap.supplierId, name: cheap.name, cents: cheap.latestCents },
        savingsPct: cur > 0 && cheap.latestCents < cur ? Math.round(((cur - cheap.latestCents) / cur) * 1000) / 10 : 0 });
    }
    out.sort((a, b) => b.savingsPct - a.savingsPct || a.name.localeCompare(b.name));
    res.json({ items: out, suppliers: db.prepare('SELECT id, name FROM suppliers WHERE active = 1 ORDER BY name, id').all(), ingredients: ings.map((g) => ({ id: g.id, name: g.name, unit: g.unit })) });
  });
  staff.get('/huddle/prices/:id', mgr, (req, res) => {
    const g = db.prepare('SELECT id, name, unit, cost_cents FROM ingredients WHERE id = ?').get(idParam(req));
    if (!g) throw err('Not found', 404);
    res.json({ ingredientId: g.id, name: g.name, unit: g.unit, currentCents: r2(g.cost_cents), history: pricePoints(g.id).map((p) => ({ source: p.source, id: p.ref, supplierId: p.supplier_id, supplier: p.supplier, cents: r2(p.cost_cents), at: p.at, note: p.note })) });
  });
  staff.post('/huddle/quotes', mgr, (req, res) => {
    const b = parse(z.object({ ingredientId: z.number().int().positive(), supplierId: z.number().int().positive(), costCents: z.number().min(0.01).max(10_000_000), note: z.string().trim().max(120).optional() }), req.body);
    const g = db.prepare('SELECT name FROM ingredients WHERE id = ?').get(b.ingredientId); const s = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(b.supplierId);
    if (!g || !s) throw err('Not found', 404);
    const id = Number(db.prepare('INSERT INTO supplier_quotes (ingredient_id, supplier_id, cost_cents, note, user_id) VALUES (?,?,?,?,?)').run(b.ingredientId, b.supplierId, b.costCents, b.note || null, req.user.id).lastInsertRowid);
    audit(req.user, 'price.quote', `${g.name} from ${s.name}: $${(b.costCents / 100).toFixed(2)}`, clientIp(req));
    res.json({ ok: true, id });
  });
  staff.delete('/huddle/quotes/:id', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM supplier_quotes WHERE id = ?').run(idParam(req));
    if (!r.changes) throw err('Not found', 404);
    res.json({ ok: true });
  });

  /* ---------- driver mileage ---------- */
  const rate = () => Number(getSettings().mileage_rate_cents) || 0;
  staff.get('/huddle/mileage/estimate', (req, res) => {
    const day = dayQ(req.query.day);
    const uid = isMgr(req.user) && /^\d+$/.test(String(req.query.userId || '')) ? Number(req.query.userId) : req.user.id;
    const s = getSettings(); const lat = Number(s.biz_lat); const lng = Number(s.biz_lng);
    if (!s.biz_lat || !s.biz_lng || !Number.isFinite(lat) || !Number.isFinite(lng)) return res.json({ day, userId: uid, deliveries: 0, miles: 0, located: 0, needsLocation: true });
    const { start, end } = dayBounds(day);
    const rows = db.prepare('SELECT id, number, drop_lat, drop_lng FROM orders WHERE driver_id = ? AND delivered_at >= ? AND delivered_at < ? ORDER BY id').all(uid, start, end);
    const trip = s.mileage_round_trip === '0' ? 1 : 2;
    const located = rows.filter((o) => o.drop_lat !== null && o.drop_lng !== null);
    const miles = located.reduce((a, o) => a + milesBetween(lat, lng, o.drop_lat, o.drop_lng) * trip, 0);
    res.json({ day, userId: uid, deliveries: rows.length, located: located.length, miles: r1(miles), needsLocation: false });
  });
  staff.post('/huddle/mileage', (req, res) => {
    const b = parse(z.object({ userId: z.number().int().positive().optional(), day: z.string().regex(DAY, 'Pick a day'), miles: z.number().min(0.1).max(1000), orders: z.number().int().min(0).max(200).default(0), note: z.string().trim().max(120).optional(), source: z.enum(['manual', 'auto']).default('manual') }), req.body);
    const uid = b.userId ?? req.user.id;
    if (uid !== req.user.id && !isMgr(req.user)) throw err('Only a manager can log miles for someone else', 403);
    if (b.day > localToday()) throw err("That day hasn't happened yet");
    const who = db.prepare('SELECT name FROM users WHERE id = ? AND active = 1').get(uid);
    if (!who) throw err('Not found', 404);
    const id = Number(db.prepare('INSERT INTO driver_trips (user_id, day, miles, note, orders, source, created_by) VALUES (?,?,?,?,?,?,?)').run(uid, b.day, r1(b.miles), b.note || null, b.orders, b.source, req.user.id).lastInsertRowid);
    audit(req.user, 'mileage.log', `${who.name} ${b.day}: ${r1(b.miles)} mi`, clientIp(req));
    res.json({ ok: true, id, payCents: Math.round(r1(b.miles) * rate()) });
  });
  staff.delete('/huddle/mileage/:id', (req, res) => {
    const r = db.prepare('SELECT * FROM driver_trips WHERE id = ?').get(idParam(req));
    if (!r || (!isMgr(req.user) && (r.user_id !== req.user.id || r.day !== localToday()))) throw err('Not found', 404);
    db.prepare('DELETE FROM driver_trips WHERE id = ?').run(r.id);
    res.json({ ok: true });
  });
  staff.get('/huddle/mileage', (req, res) => {
    const today = localToday();
    const to = DAY.test(String(req.query.to || '')) ? String(req.query.to) : today;
    const from = DAY.test(String(req.query.from || '')) ? String(req.query.from) : addDays(to, -13);
    const all = isMgr(req.user); const rc = rate();
    const list = db.prepare(`SELECT t.id, t.user_id, u.name, t.day, t.miles, t.orders, t.note, t.source, t.at FROM driver_trips t LEFT JOIN users u ON u.id = t.user_id WHERE t.day >= ? AND t.day <= ?${all ? '' : ' AND t.user_id = ?'} ORDER BY t.day DESC, t.id DESC LIMIT 500`)
      .all(...(all ? [from, to] : [from, to, req.user.id]));
    const by = new Map();
    for (const x of list) { const a = by.get(x.user_id) || { userId: x.user_id, name: x.name, trips: 0, miles: 0, orders: 0 }; a.trips += 1; a.miles += x.miles; a.orders += x.orders; by.set(x.user_id, a); }
    const people = [...by.values()].map((a) => ({ ...a, miles: r1(a.miles), payCents: Math.round(r1(a.miles) * rc) })).sort((a, b) => b.miles - a.miles || a.userId - b.userId);
    const miles = r1(list.reduce((a, x) => a + x.miles, 0));
    res.json({ from, to, rateCents: rc, list: list.map((x) => ({ ...x, payCents: Math.round(x.miles * rc) })), people, totals: { trips: list.length, miles, payCents: Math.round(miles * rc) } });
  });

  /* ---------- recipe cards ---------- */
  const item = (id) => { const m = db.prepare('SELECT id, name, category, price_cents FROM menu_items WHERE id = ?').get(id); if (!m) throw err('Not found', 404); return m; };
  const card = (m) => {
    const c = db.prepare('SELECT * FROM recipe_cards WHERE item_id = ?').get(m.id);
    const photos = new Set(db.prepare('SELECT step FROM recipe_photos WHERE item_id = ?').all(m.id).map((p) => p.step));
    const ings = db.prepare('SELECT g.name, g.unit, r.qty, g.cost_cents FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ? ORDER BY g.name, g.id').all(m.id);
    const steps = c ? JSON.parse(c.steps) : [];
    return { itemId: m.id, name: m.name, category: m.category, priceCents: m.price_cents, hasCard: Boolean(c), yieldQty: c ? c.yield_qty : 1, yieldUnit: c ? c.yield_unit : 'portion',
      prepMinutes: c ? c.prep_minutes : null, notes: c?.notes || '', steps: steps.map((s, i) => ({ text: s.text, photo: photos.has(i) })),
      ingredients: ings.map((g) => ({ name: g.name, unit: g.unit, qty: g.qty, costCents: r2(g.qty * g.cost_cents) })), costCents: r2(ings.reduce((a, g) => a + g.qty * g.cost_cents, 0)), updatedAt: c?.updated_at || null };
  };
  staff.get('/huddle/recipes', (req, res) => {
    const cards = Object.fromEntries(db.prepare('SELECT item_id, steps FROM recipe_cards').all().map((c) => [c.item_id, JSON.parse(c.steps).length]));
    const ing = new Set(db.prepare('SELECT DISTINCT item_id FROM item_recipes').all().map((r) => r.item_id));
    res.json(db.prepare('SELECT id, name, category FROM menu_items WHERE active = 1 ORDER BY category, sort, id').all()
      .map((m) => ({ itemId: m.id, name: m.name, category: m.category, hasCard: cards[m.id] !== undefined, steps: cards[m.id] || 0, hasIngredients: ing.has(m.id) })));
  });
  staff.get('/huddle/recipes/:id', (req, res) => res.json(card(item(idParam(req)))));
  staff.put('/huddle/recipes/:id', mgr, (req, res) => {
    const id = idParam(req);
    const b = parse(z.object({ yieldQty: z.number().min(0.01).max(10000).default(1), yieldUnit: z.string().trim().min(1).max(20).default('portion'), prepMinutes: z.number().int().min(0).max(1440).nullable().optional(),
      notes: z.string().trim().max(1000).optional(), steps: z.array(z.object({ text: z.string().trim().min(1).max(500) })).max(40) }), req.body);
    const m = item(id);
    db.prepare('INSERT INTO recipe_cards (item_id, yield_qty, yield_unit, prep_minutes, steps, notes, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET yield_qty = excluded.yield_qty, yield_unit = excluded.yield_unit, prep_minutes = excluded.prep_minutes, steps = excluded.steps, notes = excluded.notes, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
      .run(id, b.yieldQty, b.yieldUnit, b.prepMinutes ?? null, JSON.stringify(b.steps.map((s) => ({ text: s.text }))), b.notes || null, req.user.id, nowSql());
    db.prepare('DELETE FROM recipe_photos WHERE item_id = ? AND step >= ?').run(id, b.steps.length);
    audit(req.user, 'recipe.card', `${m.name}: ${b.steps.length} steps`, clientIp(req)); notifyStaff('menu');
    res.json(card(m));
  });
  const stepOf = (req) => { const n = Number(req.params.n); if (!Number.isInteger(n) || n < 0 || n > 39) throw err('Not found', 404); return n; };
  staff.put('/huddle/recipes/:id/steps/:n/photo', mgr, (req, res) => {
    const id = idParam(req); const n = stepOf(req);
    const b = parse(z.object({ image: z.string().max(700000).regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/, 'That picture could not be read') }), req.body);
    const m = item(id);
    const c = db.prepare('SELECT steps FROM recipe_cards WHERE item_id = ?').get(id);
    if (!c || n >= JSON.parse(c.steps).length) throw err('Save the steps first', 409);
    const [, mime, data] = b.image.match(/^data:(image\/(?:png|jpeg));base64,(.+)$/);
    db.prepare('INSERT INTO recipe_photos (item_id, step, mime, data) VALUES (?,?,?,?) ON CONFLICT(item_id, step) DO UPDATE SET mime = excluded.mime, data = excluded.data').run(id, n, mime, data);
    audit(req.user, 'recipe.photo', `${m.name} step ${n + 1}`, clientIp(req));
    res.json({ ok: true });
  });
  staff.delete('/huddle/recipes/:id/steps/:n/photo', mgr, (req, res) => {
    const id = idParam(req); const n = stepOf(req);
    const r = db.prepare('DELETE FROM recipe_photos WHERE item_id = ? AND step = ?').run(id, n);
    if (!r.changes) throw err('Not found', 404);
    res.json({ ok: true });
  });
  staff.get('/huddle/recipes/:id/steps/:n/photo', (req, res) => {
    const id = idParam(req); const n = stepOf(req);
    const p = db.prepare('SELECT mime, data FROM recipe_photos WHERE item_id = ? AND step = ?').get(id, n);
    if (!p) throw err('Not found', 404);
    res.set('Content-Type', p.mime).set('Cache-Control', 'private, max-age=60').send(Buffer.from(p.data, 'base64'));
  });
}
