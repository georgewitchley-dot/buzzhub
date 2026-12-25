// Round 32 (books and back room): recurring bills (rent, loans, insurance, subscriptions), a storage map so the stock
// count follows the walk through the building, a local events calendar with how busy similar days were, and reasons
// for every void and comp with totals by person and by reason.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { assertOpen, assertOpenOrder } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS recurring_bills (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, category TEXT NOT NULL, amount_cents INTEGER NOT NULL, every TEXT NOT NULL,
    next_due TEXT NOT NULL, due_day INTEGER NOT NULL, autopay INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS recurring_paid (id INTEGER PRIMARY KEY AUTOINCREMENT, bill_id INTEGER NOT NULL, due_on TEXT NOT NULL, paid_on TEXT NOT NULL, amount_cents INTEGER NOT NULL, user_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS recurring_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS storage_areas (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS storage_spots (ingredient_id INTEGER PRIMARY KEY, area_id INTEGER NOT NULL, shelf TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS local_events (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, end_day TEXT NOT NULL, venue TEXT NOT NULL DEFAULT '',
    size TEXT NOT NULL DEFAULT 'medium', notes TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS void_log (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, order_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL, reason TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    user_id INTEGER, approved_by INTEGER, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_recurring_paid ON recurring_paid(bill_id, id);
  CREATE INDEX IF NOT EXISTS idx_void_log ON void_log(at);
  CREATE INDEX IF NOT EXISTS idx_local_events ON local_events(day);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const dayField = (msg) => z.string().refine(validDay, msg);
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
// Move a date forward by whole months, landing on dueDay (or the month's last day when it is shorter).
const addMonths = (d, n, dueDay) => { const y = Number(d.slice(0, 4)); const m = Number(d.slice(5, 7)) - 1 + n; const ny = y + Math.floor(m / 12); const nm = (m % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(dueDay, dim(ny, nm))).padStart(2, '0')}`; };

export const VOID_REASONS = ['mistake', 'changed_mind', 'quality', 'long_wait', 'duplicate', 'test', 'vip', 'birthday', 'staff_meal', 'other', 'none'];

export function registerBooks({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager'); const owner = requireAuth('owner');
  const biz = () => getSettings().business_name;

  /* ================= recurring bills ================= */
  const CATS = ['rent', 'loan', 'lease', 'insurance', 'utilities', 'subscription', 'tax', 'other'];
  const EVERY = { weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 };
  const billSchema = z.object({ name: z.string().trim().min(1, 'Name it').max(60), category: z.enum(CATS), amountCents: z.number().int().min(1, 'Enter the amount').max(100_000_000),
    every: z.enum(Object.keys(EVERY)), nextDue: dayField('Pick the next due date'), autopay: z.boolean().default(false), notes: z.string().trim().max(300).default('') });
  const bill = (id) => { const b = db.prepare('SELECT * FROM recurring_bills WHERE id = ? AND active = 1').get(id); if (!b) throw err('Not found', 404); return b; };
  const advance = (b, d) => (b.every === 'weekly' ? addDays(d, 7) : addMonths(d, b.every === 'monthly' ? 1 : b.every === 'quarterly' ? 3 : 12, b.due_day));
  const monthly = (b) => Math.round(b.amount_cents * EVERY[b.every]);
  const billView = (b, today) => {
    const dueIn = daysBetween(today, b.next_due);
    const last = db.prepare('SELECT paid_on, amount_cents FROM recurring_paid WHERE bill_id = ? ORDER BY id DESC LIMIT 1').get(b.id);
    return { id: b.id, name: b.name, category: b.category, amountCents: b.amount_cents, every: b.every, nextDue: b.next_due, autopay: !!b.autopay, notes: b.notes, monthlyCents: monthly(b), dueIn,
      status: dueIn < 0 ? 'overdue' : dueIn <= 7 ? 'due' : 'ok', lastPaid: last ? { on: last.paid_on, amountCents: last.amount_cents } : null };
  };
  staff.get('/recurring-bills', owner, (req, res) => {
    const today = localToday();
    const list = db.prepare('SELECT * FROM recurring_bills WHERE active = 1').all().sort((a, b) => cmp(a.next_due, b.next_due) || cmp(a.name, b.name) || a.id - b.id).map((b) => billView(b, today));
    const byCat = new Map(); for (const b of list) byCat.set(b.category, (byCat.get(b.category) || 0) + b.monthlyCents);
    // what falls due in the next 30 days, counting weekly bills more than once
    let next30 = 0; const end = addDays(today, 30);
    for (const raw of db.prepare('SELECT * FROM recurring_bills WHERE active = 1').all()) { let d = raw.next_due; for (let i = 0; i < 10 && d <= end; i++) { next30 += raw.amount_cents; d = advance(raw, d); } }
    res.json({ list, monthlyTotalCents: list.reduce((a, b) => a + b.monthlyCents, 0), next30Cents: next30, overdue: list.filter((b) => b.status === 'overdue').length,
      byCategory: [...byCat.entries()].map(([category, monthlyCents]) => ({ category, monthlyCents })).sort((a, b) => b.monthlyCents - a.monthlyCents || cmp(a.category, b.category)) });
  });
  staff.post('/recurring-bills', owner, (req, res) => {
    const b = parse(billSchema, req.body);
    const id = Number(db.prepare('INSERT INTO recurring_bills (name, category, amount_cents, every, next_due, due_day, autopay, notes) VALUES (?,?,?,?,?,?,?,?)')
      .run(b.name, b.category, b.amountCents, b.every, b.nextDue, Number(b.nextDue.slice(8)), b.autopay ? 1 : 0, b.notes).lastInsertRowid);
    audit(req.user, 'bill.add', `${b.name} ${(b.amountCents / 100).toFixed(2)} ${b.every}`, clientIp(req)); res.json({ id });
  });
  staff.put('/recurring-bills/:id', owner, (req, res) => {
    const cur = bill(idParam(req)); const b = parse(billSchema, req.body);
    db.prepare('UPDATE recurring_bills SET name = ?, category = ?, amount_cents = ?, every = ?, next_due = ?, due_day = ?, autopay = ?, notes = ? WHERE id = ?')
      .run(b.name, b.category, b.amountCents, b.every, b.nextDue, b.nextDue === cur.next_due ? cur.due_day : Number(b.nextDue.slice(8)), b.autopay ? 1 : 0, b.notes, cur.id);
    res.json({ ok: true });
  });
  staff.delete('/recurring-bills/:id', owner, (req, res) => { const b = bill(idParam(req)); db.prepare('UPDATE recurring_bills SET active = 0 WHERE id = ?').run(b.id); audit(req.user, 'bill.remove', b.name, clientIp(req)); res.json({ ok: true }); });
  staff.post('/recurring-bills/:id/paid', owner, (req, res) => {
    const b = bill(idParam(req));
    const p = parse(z.object({ paidOn: dayField('Pick a real date').optional(), amountCents: z.number().int().min(1).max(100_000_000).optional() }), req.body || {});
    const paidOn = p.paidOn || localToday(); const next = advance(b, b.next_due);
    assertOpen(paidOn); // round 62
    db.transaction(() => {
      db.prepare('INSERT INTO recurring_paid (bill_id, due_on, paid_on, amount_cents, user_id, created_at) VALUES (?,?,?,?,?,?)').run(b.id, b.next_due, paidOn, p.amountCents ?? b.amount_cents, req.user.id, nowSql());
      db.prepare('UPDATE recurring_bills SET next_due = ? WHERE id = ?').run(next, b.id);
    })();
    audit(req.user, 'bill.paid', `${b.name} due ${b.next_due}`, clientIp(req)); res.json({ ok: true, nextDue: next });
  });
  staff.get('/recurring-bills/:id/payments', owner, (req, res) => {
    const b = bill(idParam(req));
    res.json(db.prepare('SELECT p.id, p.due_on, p.paid_on, p.amount_cents, u.name by_name FROM recurring_paid p LEFT JOIN users u ON u.id = p.user_id WHERE p.bill_id = ? ORDER BY p.id DESC LIMIT 60').all(b.id)
      .map((p) => ({ id: p.id, dueOn: p.due_on, paidOn: p.paid_on, amountCents: p.amount_cents, by: p.by_name || null })));
  });
  // Undo the latest payment only, which puts the due date back.
  staff.delete('/recurring-paid/:id', owner, (req, res) => {
    const p = db.prepare('SELECT * FROM recurring_paid WHERE id = ?').get(idParam(req)); if (!p) throw err('Not found', 404);
    const latest = db.prepare('SELECT id FROM recurring_paid WHERE bill_id = ? ORDER BY id DESC LIMIT 1').get(p.bill_id);
    if (latest.id !== p.id) throw err('Only the latest payment can be undone', 409);
    assertOpen(p.paid_on); // round 62
    db.transaction(() => { db.prepare('DELETE FROM recurring_paid WHERE id = ?').run(p.id); db.prepare('UPDATE recurring_bills SET next_due = ? WHERE id = ?').run(p.due_on, p.bill_id); })();
    res.json({ ok: true });
  });
  h.billsSweep = async () => {
    const today = localToday();
    for (const b of db.prepare('SELECT * FROM recurring_bills WHERE active = 1 AND autopay = 0 AND next_due <= ?').all(addDays(today, 3))) {
      const key = `bill:${b.id}:${b.next_due}`;
      if (!db.prepare('INSERT OR IGNORE INTO recurring_alerts (key, at) VALUES (?,?)').run(key, nowSql()).changes) continue;
      const dueIn = daysBetween(today, b.next_due);
      await pushToUsers(['owner'], { title: `${biz()}: ${b.name} ${dueIn < 0 ? 'is overdue' : dueIn === 0 ? 'is due today' : `is due in ${dueIn} day${dueIn === 1 ? '' : 's'}`}`,
        body: `$${(b.amount_cents / 100).toFixed(2)} due ${b.next_due}.`, tag: key, url: '/recurring-bills' }).catch(() => {});
    }
  };
  every('recurring bills', 60 * 60_000, () => forEachLocation(() => h.billsSweep()).catch(() => {}));

  /* ================= storage map ================= */
  const area = (id) => { const a = db.prepare('SELECT * FROM storage_areas WHERE id = ? AND active = 1').get(id); if (!a) throw err('Not found', 404); return a; };
  const areas = () => db.prepare('SELECT * FROM storage_areas WHERE active = 1 ORDER BY sort, id').all();
  const walk = () => {
    const ings = db.prepare('SELECT i.id, i.name, i.unit, i.stock, i.barcode, s.area_id, s.shelf, s.sort FROM ingredients i LEFT JOIN storage_spots s ON s.ingredient_id = i.id WHERE i.active = 1').all();
    const as = areas(); const pos = new Map(as.map((a, i) => [a.id, i]));
    const placed = ings.filter((x) => pos.has(x.area_id)).sort((a, b) => pos.get(a.area_id) - pos.get(b.area_id) || a.sort - b.sort || cmp(a.name, b.name) || a.id - b.id);
    const loose = ings.filter((x) => !pos.has(x.area_id)).sort((a, b) => cmp(a.name, b.name) || a.id - b.id);
    return { as, placed, loose };
  };
  staff.get('/storage-map', mgr, (req, res) => {
    const { as, placed, loose } = walk();
    res.json({ areas: as.map((a) => ({ id: a.id, name: a.name, items: placed.filter((x) => x.area_id === a.id).map((x) => ({ ingredientId: x.id, name: x.name, unit: x.unit, shelf: x.shelf })) })),
      unplaced: loose.map((x) => ({ ingredientId: x.id, name: x.name, unit: x.unit })) });
  });
  // The stock count in walking order: area by area, shelf by shelf, then anything not on the map.
  staff.get('/count-walk', mgr, (req, res) => {
    const { as, placed, loose } = walk(); const name = new Map(as.map((a) => [a.id, a.name]));
    res.json([...placed, ...loose].map((x) => ({ id: x.id, name: x.name, unit: x.unit, stock: x.stock, barcode: x.barcode, area: name.get(x.area_id) || null, shelf: name.has(x.area_id) ? x.shelf : '' })));
  });
  const areaName = z.object({ name: z.string().trim().min(1, 'Name it').max(40) });
  staff.post('/storage-areas', mgr, (req, res) => {
    const b = parse(areaName, req.body);
    const sort = (db.prepare('SELECT MAX(sort) m FROM storage_areas WHERE active = 1').get().m ?? -1) + 1;
    res.json({ id: Number(db.prepare('INSERT INTO storage_areas (name, sort) VALUES (?,?)').run(b.name, sort).lastInsertRowid) });
  });
  staff.put('/storage-areas/order', mgr, (req, res) => {
    const b = parse(z.object({ ids: z.array(z.number().int().positive()).max(200) }), req.body);
    const have = areas().map((a) => a.id);
    if (b.ids.length !== have.length || new Set(b.ids).size !== have.length || b.ids.some((id) => !have.includes(id))) throw err('List every area once');
    db.transaction(() => b.ids.forEach((id, i) => db.prepare('UPDATE storage_areas SET sort = ? WHERE id = ?').run(i, id)))();
    res.json({ ok: true });
  });
  staff.put('/storage-areas/:id', mgr, (req, res) => { const a = area(idParam(req)); db.prepare('UPDATE storage_areas SET name = ? WHERE id = ?').run(parse(areaName, req.body).name, a.id); res.json({ ok: true }); });
  staff.delete('/storage-areas/:id', mgr, (req, res) => {
    const a = area(idParam(req));
    db.transaction(() => { db.prepare('UPDATE storage_areas SET active = 0 WHERE id = ?').run(a.id); db.prepare('DELETE FROM storage_spots WHERE area_id = ?').run(a.id); })();
    res.json({ ok: true });
  });
  // Put the items of one area in walking order (shelves are labels; the order is what the count follows).
  staff.put('/storage-areas/:id/items', mgr, (req, res) => {
    const a = area(idParam(req)); const b = parse(z.object({ ids: z.array(z.number().int().positive()).max(1000) }), req.body);
    const have = db.prepare('SELECT ingredient_id FROM storage_spots WHERE area_id = ?').all(a.id).map((r) => r.ingredient_id);
    if (b.ids.length !== have.length || new Set(b.ids).size !== have.length || b.ids.some((id) => !have.includes(id))) throw err('List every item in this area once');
    db.transaction(() => b.ids.forEach((id, i) => db.prepare('UPDATE storage_spots SET sort = ? WHERE ingredient_id = ?').run(i, id)))();
    res.json({ ok: true });
  });
  staff.put('/storage-spots/:ingredientId', mgr, (req, res) => {
    const iid = Number(req.params.ingredientId);
    if (!Number.isInteger(iid) || iid <= 0 || !db.prepare('SELECT 1 FROM ingredients WHERE id = ? AND active = 1').get(iid)) throw err('Not found', 404);
    const b = parse(z.object({ areaId: z.number().int().positive().nullable(), shelf: z.string().trim().max(30).default('') }), req.body);
    if (b.areaId === null) { db.prepare('DELETE FROM storage_spots WHERE ingredient_id = ?').run(iid); return res.json({ ok: true }); }
    area(b.areaId);
    const cur = db.prepare('SELECT * FROM storage_spots WHERE ingredient_id = ?').get(iid);
    if (cur && cur.area_id === b.areaId) db.prepare('UPDATE storage_spots SET shelf = ? WHERE ingredient_id = ?').run(b.shelf, iid);
    else {
      const sort = (db.prepare('SELECT MAX(sort) m FROM storage_spots WHERE area_id = ?').get(b.areaId).m ?? -1) + 1;
      db.prepare('INSERT INTO storage_spots (ingredient_id, area_id, shelf, sort) VALUES (?,?,?,?) ON CONFLICT(ingredient_id) DO UPDATE SET area_id = excluded.area_id, shelf = excluded.shelf, sort = excluded.sort').run(iid, b.areaId, b.shelf, sort);
    }
    res.json({ ok: true });
  });

  /* ================= local events ================= */
  const EKINDS = ['concert', 'sports', 'festival', 'convention', 'holiday', 'school', 'other'];
  const eventSchema = z.object({ name: z.string().trim().min(1, 'Name it').max(80), kind: z.enum(EKINDS), day: dayField('Pick the day'), endDay: dayField('Pick a real date').optional(),
    venue: z.string().trim().max(60).default(''), size: z.enum(['small', 'medium', 'large']).default('medium'), notes: z.string().trim().max(300).default('') })
    .refine((b) => !b.endDay || (b.endDay >= b.day && daysBetween(b.day, b.endDay) <= 13), { message: 'Ends before it starts, or runs over two weeks', path: ['endDay'] });
  const dayStats = (d) => { const b = dayBounds(d); return db.prepare("SELECT COUNT(*) c, COALESCE(SUM(total_cents),0) s FROM orders WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?").get(b.start, b.end); };
  // A day against the same weekday in the four weeks before it.
  const dayVsUsual = (d) => {
    const x = dayStats(d); const base = [7, 14, 21, 28].map((n) => dayStats(addDays(d, -n)));
    const bo = base.reduce((a, r) => a + r.c, 0) / 4; const bs = base.reduce((a, r) => a + r.s, 0) / 4;
    return { day: d, orders: x.c, salesCents: x.s, usualOrders: Math.round(bo * 10) / 10, usualSalesCents: Math.round(bs), liftPct: bs > 0 ? Math.round(((x.s - bs) / bs) * 100) : null };
  };
  const eventView = (e, today) => {
    const days = []; for (let d = e.day; d <= e.end_day; d = addDays(d, 1)) days.push(d);
    const history = days.filter((d) => d < today).map(dayVsUsual);
    const lifts = history.filter((x) => x.liftPct !== null).map((x) => x.liftPct);
    return { id: e.id, name: e.name, kind: e.kind, day: e.day, endDay: e.end_day, venue: e.venue, size: e.size, notes: e.notes, past: e.end_day < today, history,
      liftPct: lifts.length ? Math.round(lifts.reduce((a, b) => a + b, 0) / lifts.length) : null };
  };
  staff.get('/local-events', mgr, (req, res) => {
    const today = localToday();
    const from = validDay(req.query.from) ? req.query.from : addDays(today, -30); const to = validDay(req.query.to) ? req.query.to : addDays(today, 90);
    if (to < from || daysBetween(from, to) > 366) throw err('Pick up to a year');
    const list = db.prepare('SELECT * FROM local_events WHERE end_day >= ? AND day <= ?').all(from, to).sort((a, b) => cmp(a.day, b.day) || cmp(a.name, b.name) || a.id - b.id).map((e) => eventView(e, today));
    // what similar past events did, by kind and size, for the ones still coming
    const past = db.prepare('SELECT * FROM local_events WHERE end_day < ? AND day >= ?').all(today, addDays(today, -730)).map((e) => eventView(e, today)).filter((e) => e.liftPct !== null);
    for (const e of list) {
      if (e.past) continue;
      const same = past.filter((p) => p.kind === e.kind && p.id !== e.id); const sameSize = same.filter((p) => p.size === e.size); const pool = sameSize.length ? sameSize : same;
      e.expect = pool.length ? { liftPct: Math.round(pool.reduce((a, p) => a + p.liftPct, 0) / pool.length), basedOn: pool.length, sameSize: !!sameSize.length } : null;
    }
    res.json({ from, to, today, list });
  });
  staff.post('/local-events', mgr, (req, res) => {
    const b = parse(eventSchema, req.body);
    const id = Number(db.prepare('INSERT INTO local_events (name, kind, day, end_day, venue, size, notes) VALUES (?,?,?,?,?,?,?)').run(b.name, b.kind, b.day, b.endDay || b.day, b.venue, b.size, b.notes).lastInsertRowid);
    notifyStaff('events'); res.json({ id });
  });
  staff.put('/local-events/:id', mgr, (req, res) => {
    const id = idParam(req); if (!db.prepare('SELECT 1 FROM local_events WHERE id = ?').get(id)) throw err('Not found', 404);
    const b = parse(eventSchema, req.body);
    db.prepare('UPDATE local_events SET name = ?, kind = ?, day = ?, end_day = ?, venue = ?, size = ?, notes = ? WHERE id = ?').run(b.name, b.kind, b.day, b.endDay || b.day, b.venue, b.size, b.notes, id);
    notifyStaff('events'); res.json({ ok: true });
  });
  staff.delete('/local-events/:id', mgr, (req, res) => { const id = idParam(req); if (!db.prepare('DELETE FROM local_events WHERE id = ?').run(id).changes) throw err('Not found', 404); notifyStaff('events'); res.json({ ok: true }); });
  // For the pre-shift lineup and forecasts: what is on nearby today.
  h.localEventsOn = (d) => db.prepare('SELECT name, kind, venue, size FROM local_events WHERE day <= ? AND end_day >= ? ORDER BY day, name, id').all(d, d);

  /* ================= void and comp reasons ================= */
  // Older callers send a free-text reason; anything not on the list is kept as 'other' with the text as the note.
  const reasonSchema = z.object({ reason: z.string().trim().max(200).optional(), note: z.string().trim().max(200).default('') }).passthrough();
  // Checked before the void happens so a missing reason stops it.
  h.voidReason = (body) => {
    const b = parse(reasonSchema, body || {});
    let reason = b.reason === 'none' ? '' : b.reason || ''; let note = b.note;
    if (reason && !VOID_REASONS.includes(reason)) { note = note || reason; reason = 'other'; }
    if (reason === 'other' && !note) throw err('Say why');
    if (!reason && getSettings().void_reason_required === '1') throw err('Pick a reason for the void');
    return { reason: reason || 'none', note };
  };
  h.voidLogged = (o, why, user, approvedBy) => {
    db.prepare('INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, approved_by, at) VALUES (?,?,?,?,?,?,?,?)').run('void', o.id, o.total_cents, why.reason, why.note, user.id, approvedBy?.id || null, nowSql());
  };
  const compSchema = z.object({ amountCents: z.number().int().min(1).max(10_000_000).optional(), percent: z.number().min(1).max(100).optional(),
    reason: z.enum(VOID_REASONS.filter((r) => r !== 'none'), { errorMap: () => ({ message: 'Pick a reason' }) }), note: z.string().trim().max(200).default('') })
    .refine((b) => (b.amountCents === undefined) !== (b.percent === undefined), { message: 'Give an amount or a percent' })
    .refine((b) => b.reason !== 'other' || b.note, { message: 'Say why', path: ['note'] });
  staff.post('/orders/:id/comp', (req, res, next) => h.managerOr('discount')(req, res, next), (req, res) => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404);
    const b = parse(compSchema, req.body);
    if (o.status === 'void') throw err('That order is void', 409);
    if (o.paid_at) throw err('That order is paid. Refund it instead.', 409);
    assertOpenOrder(o); // round 62: not on an order from a closed month
    const sub = db.prepare('SELECT COALESCE(SUM(qty * price_cents),0) c FROM order_items WHERE order_id = ?').get(o.id).c;
    const room = sub - Math.min(o.discount_cents, sub);
    if (room <= 0) throw err('Nothing left to comp', 409);
    const want = b.amountCents ?? Math.round((sub * b.percent) / 100); const amount = Math.min(want, room);
    const overOk = h.compCheck?.(req, amount);
    const disc = Math.min(o.discount_cents, sub) + amount;
    const tax = o.tax_exempt ? 0 : Math.round(((sub - disc) * Number(getSettings().tax_rate)) / 100);
    db.transaction(() => {
      db.prepare('UPDATE orders SET subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ? WHERE id = ?').run(sub, disc, tax, sub - disc + tax + (o.fee_cents || 0), o.id);
      db.prepare('INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, approved_by, at) VALUES (?,?,?,?,?,?,?,?)').run('comp', o.id, amount, b.reason, b.note, req.user.id, req.approvedBy?.id || null, nowSql());
    })();
    audit(req.user, 'order.comp', `#${o.number} ${(amount / 100).toFixed(2)} ${b.reason}${req.approvedBy ? ` (approved by ${req.approvedBy.name})` : ''}`, clientIp(req));
    if (overOk) audit(req.user, 'comp.over_ok', `#${o.number} ${(amount / 100).toFixed(2)} over the monthly allowance, approved by ${overOk.name}`, clientIp(req));
    notifyStaff('orders');
    res.json({ ok: true, compCents: amount, totalCents: sub - disc + tax + (o.fee_cents || 0) });
  });
  staff.get('/voids-comps', mgr, (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
    const to = localToday(); const from = addDays(to, -(days - 1));
    const rows = db.prepare('SELECT v.*, o.number, u.name by_name, a.name ok_name FROM void_log v LEFT JOIN orders o ON o.id = v.order_id LEFT JOIN users u ON u.id = v.user_id LEFT JOIN users a ON a.id = v.approved_by WHERE v.at >= ? AND v.at < ? ORDER BY v.at DESC, v.id DESC')
      .all(dayBounds(from).start, dayBounds(to).end);
    const tally = (key, init) => { const m = new Map(); for (const r of rows) { const k = key(r); const t = m.get(k) || { ...init(r), voids: 0, voidCents: 0, comps: 0, compCents: 0 };
      if (r.kind === 'void') { t.voids += 1; t.voidCents += r.amount_cents; } else { t.comps += 1; t.compCents += r.amount_cents; } m.set(k, t); } return [...m.values()]; };
    const total = (t) => t.voidCents + t.compCents;
    const byReason = tally((r) => r.reason, (r) => ({ reason: r.reason })).sort((a, b) => total(b) - total(a) || cmp(a.reason, b.reason));
    const byStaff = tally((r) => r.user_id || 0, (r) => ({ userId: r.user_id || null, name: r.by_name || 'Unknown' })).sort((a, b) => total(b) - total(a) || cmp(a.name, b.name));
    const sum = (k) => rows.filter((r) => r.kind === k).reduce((a, r) => a + r.amount_cents, 0);
    res.json({ from, to, required: getSettings().void_reason_required === '1',
      voids: { count: rows.filter((r) => r.kind === 'void').length, cents: sum('void') }, comps: { count: rows.filter((r) => r.kind === 'comp').length, cents: sum('comp') },
      noReason: rows.filter((r) => r.reason === 'none').length, byReason, byStaff,
      recent: rows.slice(0, 100).map((r) => ({ id: r.id, kind: r.kind, orderId: r.order_id, number: r.number ?? null, at: r.at, cents: r.amount_cents, reason: r.reason, note: r.note, by: r.by_name || null, approvedBy: r.ok_name || null })) });
  });
}
