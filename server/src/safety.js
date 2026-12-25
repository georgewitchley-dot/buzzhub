// Round 31: fire and safety gear checks (extinguishers, first-aid kits, AED, eyewash, alarms) with due dates and
// expiry, and delivery app payouts (paste the app's order report, enter each payout, see what doesn't add up).
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, localDateOf, forEachLocation } from './db.js';
import { assertOpen } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS safety_gear (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', every_days INTEGER NOT NULL,
    expires TEXT, notes TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS safety_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, gear_id INTEGER NOT NULL, ok INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS safety_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS delivery_apps (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, commission_pct REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS app_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL, ref TEXT NOT NULL, day TEXT NOT NULL, subtotal_cents INTEGER NOT NULL, tax_cents INTEGER NOT NULL DEFAULT 0,
    tip_cents INTEGER NOT NULL DEFAULT 0, commission_cents INTEGER NOT NULL DEFAULT 0, fees_cents INTEGER NOT NULL DEFAULT 0, adjust_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE (app_id, ref));
  CREATE TABLE IF NOT EXISTS app_payouts (id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL, period_from TEXT NOT NULL, period_to TEXT NOT NULL, amount_cents INTEGER NOT NULL, received_on TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_by INTEGER, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_safety_checks ON safety_checks(gear_id, at);
  CREATE INDEX IF NOT EXISTS idx_app_orders ON app_orders(app_id, day);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r1 = (x) => Math.round(x * 10) / 10;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const dayField = (msg) => z.string().refine(validDay, msg);

export function registerSafety({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;
  const tellManagers = (title, body, url, tag) => pushToUsers(['manager', 'owner'], { title, body, tag, url }).catch(() => {});

  /* ================= fire and safety gear ================= */
  const KINDS = { extinguisher: 30, first_aid: 30, aed: 30, eyewash: 7, alarm: 30, sprinkler: 90, emergency_light: 30, other: 30 };
  const gearSchema = z.object({ name: z.string().trim().min(1, 'Name it').max(60), kind: z.enum(Object.keys(KINDS)), location: z.string().trim().max(60).default(''),
    everyDays: z.number().int().min(1).max(365).optional(), expires: dayField('Pick a real date').nullable().default(null), notes: z.string().trim().max(300).default('') });
  const gear = (id) => { const g = db.prepare('SELECT * FROM safety_gear WHERE id = ? AND active = 1').get(id); if (!g) throw err('Not found', 404); return g; };
  const lastCheck = (gid) => db.prepare('SELECT c.*, u.name by_name FROM safety_checks c LEFT JOIN users u ON u.id = c.user_id WHERE c.gear_id = ? ORDER BY c.at DESC, c.id DESC LIMIT 1').get(gid);
  const gearView = (g, today) => {
    const l = lastCheck(g.id);
    const nextDue = l ? addDays(localDateOf(l.at), g.every_days) : null;
    const status = !l ? 'never' : !l.ok ? 'problem' : nextDue < today ? 'overdue' : nextDue <= addDays(today, 3) ? 'due' : 'ok';
    const expiresIn = g.expires ? daysBetween(today, g.expires) : null;
    return { id: g.id, name: g.name, kind: g.kind, location: g.location, everyDays: g.every_days, expires: g.expires || null, expiresIn, expiring: expiresIn !== null && expiresIn <= 30, notes: g.notes,
      lastCheck: l ? { at: l.at, by: l.by_name || null, ok: !!l.ok, note: l.note } : null, nextDue, status };
  };
  const allGear = () => {
    const today = localToday();
    return db.prepare('SELECT * FROM safety_gear WHERE active = 1').all().sort((a, b) => cmp(a.kind, b.kind) || cmp(a.location, b.location) || cmp(a.name, b.name) || a.id - b.id).map((g) => gearView(g, today));
  };
  h.safetyGearList = allGear; // the inspector binder reads this too
  staff.get('/safety-gear', (req, res) => {
    const list = allGear();
    res.json({ list, counts: { overdue: list.filter((g) => g.status === 'overdue' || g.status === 'never').length, due: list.filter((g) => g.status === 'due').length,
      problems: list.filter((g) => g.status === 'problem').length, expiring: list.filter((g) => g.expiring).length } });
  });
  staff.post('/safety-gear', mgr, (req, res) => {
    const b = parse(gearSchema, req.body);
    const id = Number(db.prepare('INSERT INTO safety_gear (name, kind, location, every_days, expires, notes) VALUES (?,?,?,?,?,?)').run(b.name, b.kind, b.location, b.everyDays ?? KINDS[b.kind], b.expires, b.notes).lastInsertRowid);
    audit(req.user, 'safety.add', b.name, clientIp(req)); notifyStaff('safety'); res.json({ ok: true, id });
  });
  staff.put('/safety-gear/:id', mgr, (req, res) => {
    const g = gear(idParam(req)); const b = parse(gearSchema, req.body);
    db.prepare('UPDATE safety_gear SET name = ?, kind = ?, location = ?, every_days = ?, expires = ?, notes = ? WHERE id = ?').run(b.name, b.kind, b.location, b.everyDays ?? KINDS[b.kind], b.expires, b.notes, g.id);
    notifyStaff('safety'); res.json({ ok: true });
  });
  staff.delete('/safety-gear/:id', mgr, (req, res) => { const g = gear(idParam(req)); db.prepare('UPDATE safety_gear SET active = 0 WHERE id = ?').run(g.id); notifyStaff('safety'); res.json({ ok: true }); });
  staff.post('/safety-gear/:id/check', (req, res) => {
    const g = gear(idParam(req));
    const b = parse(z.object({ ok: z.boolean().default(true), note: z.string().trim().max(300).default('') }), req.body);
    if (!b.ok && !b.note) throw err("Say what's wrong");
    db.prepare('INSERT INTO safety_checks (gear_id, ok, note, user_id, at) VALUES (?,?,?,?,?)').run(g.id, b.ok ? 1 : 0, b.note, req.user.id, nowSql());
    if (!b.ok) tellManagers(`${biz()}: problem with ${g.name}`, `${req.user.name}: ${b.note}`, '/safety-gear', `safety-${g.id}`);
    audit(req.user, b.ok ? 'safety.check' : 'safety.problem', g.name, clientIp(req)); notifyStaff('safety');
    res.json({ ok: true, nextDue: b.ok ? addDays(localToday(), g.every_days) : null });
  });
  staff.get('/safety-gear/:id/checks', (req, res) => {
    const g = gear(idParam(req));
    res.json(db.prepare('SELECT c.*, u.name by_name FROM safety_checks c LEFT JOIN users u ON u.id = c.user_id WHERE c.gear_id = ? ORDER BY c.at DESC, c.id DESC LIMIT 24').all(g.id)
      .map((c) => ({ id: c.id, at: c.at, by: c.by_name || null, ok: !!c.ok, note: c.note })));
  });
  /** Once per due date: tell managers what's overdue, and what expires within 14 days. */
  h.safetySweep = async () => {
    const once = (key) => db.prepare('INSERT OR IGNORE INTO safety_alerts (key, at) VALUES (?, ?)').run(key, nowSql()).changes > 0;
    const list = allGear();
    const late = list.filter((g) => g.status === 'overdue' && once(`due-${g.id}-${g.nextDue}`));
    if (late.length) await tellManagers(`${biz()}: safety checks overdue`, late.map((g) => `${g.name}${g.location ? ` (${g.location})` : ''}`).join(', '), '/safety-gear', 'safety-due');
    const exp = list.filter((g) => g.expiresIn !== null && g.expiresIn <= 14 && once(`exp-${g.id}-${g.expires}`));
    if (exp.length) await tellManagers(`${biz()}: safety gear expiring`, exp.map((g) => `${g.name} ${g.expiresIn < 0 ? 'expired' : `expires in ${g.expiresIn} day${g.expiresIn === 1 ? '' : 's'}`}`).join(', '), '/safety-gear', 'safety-exp');
  };
  every('safety gear', 60 * 60_000, () => forEachLocation(() => h.safetySweep()));

  /* ================= delivery app payouts ================= */
  const app = (id) => { const a = db.prepare('SELECT * FROM delivery_apps WHERE id = ? AND active = 1').get(id); if (!a) throw err('Not found', 404); return a; };
  const appSchema = z.object({ name: z.string().trim().min(1, 'Name the app').max(40), commissionPct: z.number().min(0).max(50).default(0) });
  const net = (o) => o.subtotal_cents + o.tax_cents + o.tip_cents - o.commission_cents - o.fees_cents + o.adjust_cents;
  const expComm = (o, a) => Math.round((o.subtotal_cents * a.commission_pct) / 100);
  const covered = (appId) => db.prepare('SELECT period_from, period_to FROM app_payouts WHERE app_id = ?').all(appId);
  const isPaid = (o, cov) => cov.some((p) => o.day >= p.period_from && o.day <= p.period_to);
  const checkName = (name, id = 0) => { if (db.prepare('SELECT 1 FROM delivery_apps WHERE active = 1 AND LOWER(name) = LOWER(?) AND id <> ?').get(name, id)) throw err('That app is already on the list', 409); };
  staff.get('/delivery-apps', mgr, (req, res) => {
    const n = Number(req.query.days); const days = Number.isInteger(n) && n >= 1 && n <= 366 ? n : 30;
    const today = localToday(); const from = addDays(today, -(days - 1)); const lateBefore = addDays(today, -14);
    res.json(db.prepare('SELECT * FROM delivery_apps WHERE active = 1 ORDER BY name, id').all().map((a) => {
      const all = db.prepare('SELECT * FROM app_orders WHERE app_id = ?').all(a.id); const cov = covered(a.id);
      const os = all.filter((o) => o.day >= from && o.day <= today);
      const sum = (k) => os.reduce((t, o) => t + o[k], 0);
      const sales = sum('subtotal_cents'); const cut = sum('commission_cents') + sum('fees_cents');
      const unpaid = all.filter((o) => !isPaid(o, cov));
      return { id: a.id, name: a.name, commissionPct: a.commission_pct, orders: os.length, salesCents: sales, taxCents: sum('tax_cents'), tipCents: sum('tip_cents'), commissionCents: sum('commission_cents'),
        feesCents: sum('fees_cents'), adjustCents: sum('adjust_cents'), netCents: os.reduce((t, o) => t + net(o), 0), feePct: sales ? r1((cut * 100) / sales) : null,
        overcharged: os.filter((o) => o.commission_cents > expComm(o, a) + 1).length, refunds: os.filter((o) => o.adjust_cents < 0).length,
        unpaidOrders: unpaid.length, unpaidCents: unpaid.reduce((t, o) => t + net(o), 0), lateOrders: unpaid.filter((o) => o.day < lateBefore).length };
    }));
  });
  staff.post('/delivery-apps', mgr, (req, res) => {
    const b = parse(appSchema, req.body); checkName(b.name);
    const id = Number(db.prepare('INSERT INTO delivery_apps (name, commission_pct) VALUES (?,?)').run(b.name, b.commissionPct).lastInsertRowid);
    audit(req.user, 'apps.add', b.name, clientIp(req)); notifyStaff('apppay'); res.json({ ok: true, id });
  });
  staff.put('/delivery-apps/:id', mgr, (req, res) => {
    const a = app(idParam(req)); const b = parse(appSchema, req.body); checkName(b.name, a.id);
    db.prepare('UPDATE delivery_apps SET name = ?, commission_pct = ? WHERE id = ?').run(b.name, b.commissionPct, a.id); notifyStaff('apppay'); res.json({ ok: true });
  });
  staff.delete('/delivery-apps/:id', mgr, (req, res) => { const a = app(idParam(req)); db.prepare('UPDATE delivery_apps SET active = 0 WHERE id = ?').run(a.id); notifyStaff('apppay'); res.json({ ok: true }); });
  const cents = (min = 0) => z.number().int().min(min).max(10_000_000);
  const rowSchema = z.object({ ref: z.string().trim().min(1, 'Every row needs an order number').max(60), day: dayField('Every row needs a real date'), subtotalCents: cents(),
    taxCents: cents().default(0), tipCents: cents().default(0), commissionCents: cents().default(0), feesCents: cents().default(0), adjustCents: cents(-10_000_000).default(0) });
  staff.post('/delivery-apps/:id/orders', mgr, (req, res) => {
    const a = app(idParam(req));
    const { rows } = parse(z.object({ rows: z.array(rowSchema).min(1, 'Nothing to add').max(2000) }), req.body);
    for (const r of rows) assertOpen(r.day); // round 62
    let added = 0; const now = nowSql();
    db.transaction(() => {
      const ins = db.prepare('INSERT OR IGNORE INTO app_orders (app_id, ref, day, subtotal_cents, tax_cents, tip_cents, commission_cents, fees_cents, adjust_cents, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const r of rows) added += ins.run(a.id, r.ref, r.day, r.subtotalCents, r.taxCents, r.tipCents, r.commissionCents, r.feesCents, r.adjustCents, now).changes;
    })();
    audit(req.user, 'apps.import', `${a.name}: ${added}`, clientIp(req)); notifyStaff('apppay');
    res.json({ ok: true, added, skipped: rows.length - added });
  });
  staff.get('/delivery-apps/:id/orders', mgr, (req, res) => {
    const a = app(idParam(req)); const today = localToday();
    const to = validDay(req.query.to) ? req.query.to : today; const from = validDay(req.query.from) ? req.query.from : addDays(to, -29);
    const cov = covered(a.id);
    res.json(db.prepare('SELECT * FROM app_orders WHERE app_id = ? AND day >= ? AND day <= ? ORDER BY day DESC, id DESC LIMIT 1000').all(a.id, from, to).map((o) => ({
      id: o.id, ref: o.ref, day: o.day, subtotalCents: o.subtotal_cents, taxCents: o.tax_cents, tipCents: o.tip_cents, commissionCents: o.commission_cents, feesCents: o.fees_cents, adjustCents: o.adjust_cents,
      netCents: net(o), expectedCommissionCents: expComm(o, a), overcharged: o.commission_cents > expComm(o, a) + 1, paid: isPaid(o, cov) })));
  });
  staff.delete('/delivery-apps/:id/orders/:orderId', mgr, (req, res) => {
    const a = app(idParam(req)); const oid = Number(req.params.orderId);
    const was = Number.isInteger(oid) ? db.prepare('SELECT day FROM app_orders WHERE id = ? AND app_id = ?').get(oid, a.id) : null; if (was) assertOpen(was.day); // round 62
    if (!Number.isInteger(oid) || !db.prepare('DELETE FROM app_orders WHERE id = ? AND app_id = ?').run(oid, a.id).changes) throw err('Not found', 404);
    notifyStaff('apppay'); res.json({ ok: true });
  });
  const payoutView = (p) => {
    const os = db.prepare('SELECT * FROM app_orders WHERE app_id = ? AND day >= ? AND day <= ?').all(p.app_id, p.period_from, p.period_to);
    const expected = os.reduce((t, o) => t + net(o), 0); const diff = p.amount_cents - expected;
    return { id: p.id, appId: p.app_id, app: p.app_name, from: p.period_from, to: p.period_to, amountCents: p.amount_cents, receivedOn: p.received_on, ref: p.ref, note: p.note,
      orders: os.length, expectedCents: expected, diffCents: diff, status: Math.abs(diff) <= 5 ? 'match' : diff < 0 ? 'short' : 'over' };
  };
  const paySql = 'SELECT p.*, a.name app_name FROM app_payouts p JOIN delivery_apps a ON a.id = p.app_id';
  staff.post('/delivery-apps/:id/payouts', mgr, (req, res) => {
    const a = app(idParam(req));
    const b = parse(z.object({ from: dayField('Pick the first day it covers'), to: dayField('Pick the last day it covers'), amountCents: cents(-10_000_000), receivedOn: dayField('Pick a real date').optional(),
      ref: z.string().trim().max(60).default(''), note: z.string().trim().max(200).default('') }), req.body);
    if (b.to < b.from) throw err('The last day is before the first');
    if (daysBetween(b.from, b.to) > 62) throw err('A payout can cover at most 63 days');
    if (db.prepare('SELECT 1 FROM app_payouts WHERE app_id = ? AND period_from <= ? AND period_to >= ?').get(a.id, b.to, b.from)) throw err('Another payout already covers some of those days', 409);
    const id = Number(db.prepare('INSERT INTO app_payouts (app_id, period_from, period_to, amount_cents, received_on, ref, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(a.id, b.from, b.to, b.amountCents, b.receivedOn || localToday(), b.ref, b.note, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'apps.payout', `${a.name} ${b.from}..${b.to}`, clientIp(req)); notifyStaff('apppay');
    res.json(payoutView(db.prepare(`${paySql} WHERE p.id = ?`).get(id)));
  });
  staff.get('/delivery-payouts', mgr, (req, res) => {
    const aid = Number(req.query.appId);
    const rows = Number.isInteger(aid) && aid > 0 ? db.prepare(`${paySql} WHERE p.app_id = ? ORDER BY p.period_to DESC, p.id DESC LIMIT 100`).all(aid) : db.prepare(`${paySql} ORDER BY p.period_to DESC, p.id DESC LIMIT 100`).all();
    res.json(rows.map(payoutView));
  });
  staff.delete('/delivery-payouts/:id', mgr, (req, res) => {
    if (!db.prepare('DELETE FROM app_payouts WHERE id = ?').run(idParam(req)).changes) throw err('Not found', 404);
    notifyStaff('apppay'); res.json({ ok: true });
  });
}
