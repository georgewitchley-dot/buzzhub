// Round 30: the wine cellar (bins, vintages, open bottles by the glass), draft kegs (on tap, swaps, yield),
// CO2 and propane tanks, rules for staff under 18, standing supplier orders, event order sheets for private
// rooms and catering, and the manager on duty.
import { z } from 'zod';
import { db, getSettings, payWeekStartDow, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { heldQty } from './caterhold.js';
import { deliveryFrom, setDefaultExpected } from './supdelivery.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS wines (id INTEGER PRIMARY KEY AUTOINCREMENT, bin TEXT, name TEXT NOT NULL, producer TEXT, vintage INTEGER, region TEXT, color TEXT NOT NULL DEFAULT 'red',
    size_ml INTEGER NOT NULL DEFAULT 750, cost_cents INTEGER NOT NULL DEFAULT 0, price_cents INTEGER NOT NULL DEFAULT 0, glass_price_cents INTEGER, on_hand INTEGER NOT NULL DEFAULT 0,
    par INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS wine_moves (id INTEGER PRIMARY KEY AUTOINCREMENT, wine_id INTEGER NOT NULL, kind TEXT NOT NULL, qty INTEGER NOT NULL, note TEXT, user_id INTEGER,
    at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS wine_open (id INTEGER PRIMARY KEY AUTOINCREMENT, wine_id INTEGER NOT NULL, opened_at TEXT NOT NULL, closed_at TEXT, user_id INTEGER);
  CREATE TABLE IF NOT EXISTS keg_beers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, style TEXT, size_l REAL NOT NULL, cost_cents INTEGER NOT NULL DEFAULT 0,
    pour_ml REAL NOT NULL DEFAULT 473, item_id INTEGER, full_on_hand INTEGER NOT NULL DEFAULT 0, par INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS keg_taps (id INTEGER PRIMARY KEY AUTOINCREMENT, beer_id INTEGER NOT NULL, line TEXT NOT NULL, tapped_at TEXT NOT NULL, emptied_at TEXT, sold_pours INTEGER, user_id INTEGER);
  CREATE TABLE IF NOT EXISTS tanks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, location TEXT, full_on_hand INTEGER NOT NULL DEFAULT 0, par INTEGER NOT NULL DEFAULT 0,
    level_pct INTEGER, level_at TEXT, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS tank_swaps (id INTEGER PRIMARY KEY AUTOINCREMENT, tank_id INTEGER NOT NULL, user_id INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS minor_staff (user_id INTEGER PRIMARY KEY, birth_date TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS standing_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, name TEXT NOT NULL, dow INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'fixed',
    lines TEXT NOT NULL DEFAULT '[]', notes TEXT, active INTEGER NOT NULL DEFAULT 1, last_run TEXT, created_by INTEGER);
  CREATE TABLE IF NOT EXISTS event_sheets (id INTEGER PRIMARY KEY AUTOINCREMENT, room_booking_id INTEGER, title TEXT NOT NULL, date TEXT NOT NULL, start_time TEXT NOT NULL DEFAULT '',
    end_time TEXT NOT NULL DEFAULT '', guests INTEGER NOT NULL DEFAULT 0, contact TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', menu TEXT NOT NULL DEFAULT '[]',
    timeline TEXT NOT NULL DEFAULT '[]', setup TEXT NOT NULL DEFAULT '', staffing TEXT NOT NULL DEFAULT '', bar TEXT NOT NULL DEFAULT '', allergies TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft', updated_by INTEGER, updated_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS mod_days (day TEXT NOT NULL, slot TEXT NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (day, slot));
  CREATE INDEX IF NOT EXISTS idx_wine_moves ON wine_moves(wine_id, at);
  CREATE INDEX IF NOT EXISTS idx_keg_taps ON keg_taps(beer_id, emptied_at);
  CREATE INDEX IF NOT EXISTS idx_event_sheets ON event_sheets(date);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r1 = (x) => Math.round(x * 10) / 10;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const agoSql = (days) => new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
const minutesBetween = (a, b) => (Date.parse(`${b.replace(' ', 'T')}Z`) - Date.parse(`${a.replace(' ', 'T')}Z`)) / 60000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const parseJ = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hmMin = (t) => { const [a, b] = t.split(':').map(Number); return a * 60 + b; };
const localHM = () => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
/** Whole years from a birth date to a day. */
export const ageOn = (birth, day) => {
  const [by, bm, bd] = birth.split('-').map(Number); const [y, m, d] = day.split('-').map(Number);
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
};

export function registerBackbar({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
  const tellManagers = (title, body, url, tag) => pushToUsers(['manager', 'owner'], { title, body, tag, url }).catch(() => {});
  const biz = () => getSettings().business_name;
  const soldSince = (itemId, from, to = null) => db.prepare(`SELECT COALESCE(SUM(oi.qty),0) q FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND o.status <> 'void' AND o.paid_at > ?${to ? ' AND o.paid_at <= ?' : ''}`)
    .get(...[itemId, from, ...(to ? [to] : [])]).q;
  const checkItem = (id) => { if (id !== null && !db.prepare('SELECT 1 FROM menu_items WHERE id = ?').get(id)) throw err('That menu item is not on the menu', 404); };

  /* ================= wine cellar ================= */
  const COLORS = ['red', 'white', 'rose', 'sparkling', 'dessert', 'other'];
  const wineSchema = () => z.object({ bin: z.string().trim().max(12).default(''), name: z.string().trim().min(1).max(80), producer: z.string().trim().max(80).default(''), vintage: z.number().int().min(1900).max(new Date().getUTCFullYear() + 1).nullable().default(null),
    region: z.string().trim().max(80).default(''), color: z.enum(COLORS).default('red'), sizeMl: z.number().int().min(100).max(6000).default(750), costCents: z.number().int().min(0).max(10_000_000).default(0),
    priceCents: z.number().int().min(0).max(10_000_000).default(0), glassPriceCents: z.number().int().min(0).max(1_000_000).nullable().default(null), par: z.number().int().min(0).max(10_000).default(0) });
  const wine = (id) => { const w = db.prepare('SELECT * FROM wines WHERE id = ? AND active = 1').get(id); if (!w) throw err('Not found', 404); return w; };
  const wineView = (w, m) => ({ id: w.id, bin: w.bin || '', name: w.name, producer: w.producer || '', vintage: w.vintage ?? null, region: w.region || '', color: w.color, sizeMl: w.size_ml,
    ...(m ? { costCents: w.cost_cents } : {}), priceCents: w.price_cents, glassPriceCents: w.glass_price_cents ?? null, onHand: w.on_hand, par: w.par, low: w.par > 0 && w.on_hand < w.par,
    ...(m ? { marginPct: w.price_cents > 0 ? r1(((w.price_cents - w.cost_cents) * 100) / w.price_cents) : null } : {}) });
  staff.get('/wines', (req, res) => {
    const m = isMgr(req.user);
    const rows = db.prepare('SELECT * FROM wines WHERE active = 1').all().sort((a, b) => COLORS.indexOf(a.color) - COLORS.indexOf(b.color) || cmp(a.bin || '', b.bin || '') || cmp(a.name, b.name) || a.id - b.id);
    const out = { list: rows.map((w) => wineView(w, m)), reorder: rows.filter((w) => w.par > 0 && w.on_hand < w.par).map((w) => ({ id: w.id, name: w.name, vintage: w.vintage ?? null, need: w.par - w.on_hand })) };
    if (m) out.totals = { bottles: rows.reduce((a, w) => a + w.on_hand, 0), valueCents: rows.reduce((a, w) => a + w.on_hand * w.cost_cents, 0) };
    res.json(out);
  });
  staff.post('/wines', mgr, (req, res) => {
    const b = parse(wineSchema().extend({ onHand: z.number().int().min(0).max(10_000).default(0) }), req.body);
    const id = Number(db.prepare('INSERT INTO wines (bin, name, producer, vintage, region, color, size_ml, cost_cents, price_cents, glass_price_cents, on_hand, par) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(b.bin, b.name, b.producer, b.vintage, b.region, b.color, b.sizeMl, b.costCents, b.priceCents, b.glassPriceCents, b.onHand, b.par).lastInsertRowid);
    if (b.onHand) db.prepare("INSERT INTO wine_moves (wine_id, kind, qty, user_id, at) VALUES (?, 'received', ?, ?, ?)").run(id, b.onHand, req.user.id, nowSql());
    audit(req.user, 'wine.add', b.name, clientIp(req)); notifyStaff('wine'); res.json({ ok: true, id });
  });
  staff.put('/wines/:id', mgr, (req, res) => {
    const w = wine(idParam(req)); const b = parse(wineSchema(), req.body);
    db.prepare('UPDATE wines SET bin = ?, name = ?, producer = ?, vintage = ?, region = ?, color = ?, size_ml = ?, cost_cents = ?, price_cents = ?, glass_price_cents = ?, par = ? WHERE id = ?')
      .run(b.bin, b.name, b.producer, b.vintage, b.region, b.color, b.sizeMl, b.costCents, b.priceCents, b.glassPriceCents, b.par, w.id);
    notifyStaff('wine'); res.json({ ok: true });
  });
  staff.delete('/wines/:id', mgr, (req, res) => { const w = wine(idParam(req)); db.prepare('UPDATE wines SET active = 0 WHERE id = ?').run(w.id); notifyStaff('wine'); res.json({ ok: true }); });
  staff.post('/wines/:id/move', (req, res) => {
    const w = wine(idParam(req));
    const b = parse(z.object({ kind: z.enum(['received', 'sold', 'comp', 'broken', 'count']), qty: z.number().int().min(0).max(10_000), note: z.string().trim().max(200).optional() }), req.body);
    if (['received', 'comp', 'count'].includes(b.kind) && !isMgr(req.user)) throw err('Not allowed for your role', 403);
    if (b.kind !== 'count' && b.qty < 1) throw err('qty: Too small: expected number to be >=1');
    let next = w.on_hand; let qty = b.qty;
    if (b.kind === 'received') next += b.qty;
    else if (b.kind === 'count') { qty = b.qty - w.on_hand; next = b.qty; }
    else { if (b.qty > w.on_hand) throw err(`Only ${w.on_hand} on hand`, 409); next -= b.qty; qty = -b.qty; }
    db.transaction(() => {
      db.prepare('UPDATE wines SET on_hand = ? WHERE id = ?').run(next, w.id);
      db.prepare('INSERT INTO wine_moves (wine_id, kind, qty, note, user_id, at) VALUES (?,?,?,?,?,?)').run(w.id, b.kind, qty, b.note || null, req.user.id, nowSql());
    })();
    if (w.par > 0 && next < w.par && !(w.on_hand < w.par)) tellManagers(`${biz()}: reorder ${w.name}`, `${next} bottle${next === 1 ? '' : 's'} left, par is ${w.par}.`, '/wine', `wine-${w.id}`);
    audit(req.user, `wine.${b.kind}`, `${w.name}: ${qty > 0 ? '+' : ''}${qty}`, clientIp(req)); notifyStaff('wine');
    res.json({ ok: true, onHand: next, change: qty });
  });
  staff.get('/wines/:id/moves', mgr, (req, res) => {
    const w = wine(idParam(req));
    res.json(db.prepare('SELECT m.*, u.name by_name FROM wine_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.wine_id = ? ORDER BY m.at DESC, m.id DESC LIMIT 50').all(w.id)
      .map((m) => ({ id: m.id, kind: m.kind, qty: m.qty, note: m.note || '', by: m.by_name || null, at: m.at })));
  });
  staff.post('/wines/:id/open', (req, res) => {
    const w = wine(idParam(req)); if (w.on_hand < 1) throw err('None left to open', 409);
    const now = nowSql(); let id = 0;
    db.transaction(() => {
      db.prepare('UPDATE wines SET on_hand = on_hand - 1 WHERE id = ?').run(w.id);
      db.prepare("INSERT INTO wine_moves (wine_id, kind, qty, user_id, at) VALUES (?, 'opened', -1, ?, ?)").run(w.id, req.user.id, now);
      id = Number(db.prepare('INSERT INTO wine_open (wine_id, opened_at, user_id) VALUES (?,?,?)').run(w.id, now, req.user.id).lastInsertRowid);
    })();
    notifyStaff('wine'); res.json({ ok: true, id });
  });
  staff.get('/wines-open', (req, res) => {
    const now = nowSql();
    res.json(db.prepare('SELECT o.*, w.name, w.vintage, w.glass_price_cents FROM wine_open o JOIN wines w ON w.id = o.wine_id WHERE o.closed_at IS NULL ORDER BY o.opened_at, o.id').all()
      .map((o) => ({ id: o.id, wineId: o.wine_id, name: o.name, vintage: o.vintage ?? null, glassPriceCents: o.glass_price_cents ?? null, openedAt: o.opened_at, days: Math.floor(Math.max(0, minutesBetween(o.opened_at, now)) / 1440) })));
  });
  staff.post('/wines-open/:id/finish', (req, res) => {
    const o = db.prepare('SELECT * FROM wine_open WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404); if (o.closed_at) throw err('Already finished', 409);
    db.prepare('UPDATE wine_open SET closed_at = ? WHERE id = ?').run(nowSql(), o.id); notifyStaff('wine'); res.json({ ok: true });
  });

  /* ================= draft kegs ================= */
  const beerSchema = z.object({ name: z.string().trim().min(1).max(80), style: z.string().trim().max(60).default(''), sizeL: z.number().min(5).max(200), costCents: z.number().int().min(0).max(10_000_000).default(0),
    pourMl: z.number().min(50).max(1500).default(473), itemId: z.number().int().positive().nullable().default(null), par: z.number().int().min(0).max(1000).default(0) });
  const beer = (id) => { const x = db.prepare('SELECT * FROM keg_beers WHERE id = ? AND active = 1').get(id); if (!x) throw err('Not found', 404); return x; };
  const perKeg = (b) => Math.floor((b.size_l * 1000) / b.pour_ml);
  const closeTap = (t, b, now) => {
    const sold = b.item_id ? soldSince(b.item_id, t.tapped_at, now) : null;
    db.prepare('UPDATE keg_taps SET emptied_at = ?, sold_pours = ? WHERE id = ?').run(now, sold, t.id);
  };
  staff.get('/kegs', (req, res) => {
    const m = isMgr(req.user);
    const beers = db.prepare('SELECT * FROM keg_beers WHERE active = 1 ORDER BY name, id').all();
    const byId = Object.fromEntries(db.prepare('SELECT * FROM keg_beers').all().map((b) => [b.id, b]));
    const taps = db.prepare('SELECT * FROM keg_taps WHERE emptied_at IS NULL ORDER BY line, id').all().map((t) => {
      const b = byId[t.beer_id]; const sold = b.item_id ? soldSince(b.item_id, t.tapped_at) : null;
      return { id: t.id, beerId: b.id, name: b.name, line: t.line, tappedAt: t.tapped_at, soldPours: sold, poursPerKeg: perKeg(b),
        pctLeft: sold === null ? null : Math.max(0, Math.round(100 - (sold * b.pour_ml * 100) / (b.size_l * 1000))) };
    }).sort((a, b) => cmp(a.line, b.line) || a.id - b.id);
    const history = db.prepare('SELECT * FROM keg_taps WHERE emptied_at IS NOT NULL ORDER BY emptied_at DESC, id DESC LIMIT 20').all().map((t) => {
      const b = byId[t.beer_id];
      return { id: t.id, beerId: b.id, name: b.name, line: t.line, tappedAt: t.tapped_at, emptiedAt: t.emptied_at, days: r1(Math.max(0, minutesBetween(t.tapped_at, t.emptied_at)) / 1440),
        soldPours: t.sold_pours ?? null, poursPerKeg: perKeg(b), yieldPct: t.sold_pours === null ? null : Math.round((t.sold_pours * 100) / perKeg(b)) };
    });
    res.json({ beers: beers.map((b) => ({ id: b.id, name: b.name, style: b.style || '', sizeL: b.size_l, ...(m ? { costCents: b.cost_cents, pourCostCents: Math.round(b.cost_cents / perKeg(b)) } : {}),
      pourMl: b.pour_ml, itemId: b.item_id || null, fullOnHand: b.full_on_hand, par: b.par, low: b.par > 0 && b.full_on_hand < b.par, poursPerKeg: perKeg(b), onTap: taps.filter((t) => t.beerId === b.id).map((t) => t.line) })),
      taps, history, reorder: beers.filter((b) => b.par > 0 && b.full_on_hand < b.par).map((b) => ({ id: b.id, name: b.name, need: b.par - b.full_on_hand })) });
  });
  staff.post('/kegs', mgr, (req, res) => {
    const b = parse(beerSchema.extend({ fullOnHand: z.number().int().min(0).max(1000).default(0) }), req.body); checkItem(b.itemId);
    const id = Number(db.prepare('INSERT INTO keg_beers (name, style, size_l, cost_cents, pour_ml, item_id, full_on_hand, par) VALUES (?,?,?,?,?,?,?,?)').run(b.name, b.style, b.sizeL, b.costCents, b.pourMl, b.itemId, b.fullOnHand, b.par).lastInsertRowid);
    audit(req.user, 'keg.add', b.name, clientIp(req)); notifyStaff('kegs'); res.json({ ok: true, id });
  });
  staff.put('/kegs/:id', mgr, (req, res) => {
    const x = beer(idParam(req)); const b = parse(beerSchema, req.body); checkItem(b.itemId);
    db.prepare('UPDATE keg_beers SET name = ?, style = ?, size_l = ?, cost_cents = ?, pour_ml = ?, item_id = ?, par = ? WHERE id = ?').run(b.name, b.style, b.sizeL, b.costCents, b.pourMl, b.itemId, b.par, x.id);
    notifyStaff('kegs'); res.json({ ok: true });
  });
  staff.delete('/kegs/:id', mgr, (req, res) => {
    const x = beer(idParam(req)); if (db.prepare('SELECT 1 FROM keg_taps WHERE beer_id = ? AND emptied_at IS NULL').get(x.id)) throw err('It is still on tap', 409);
    db.prepare('UPDATE keg_beers SET active = 0 WHERE id = ?').run(x.id); notifyStaff('kegs'); res.json({ ok: true });
  });
  staff.post('/kegs/:id/received', mgr, (req, res) => {
    const x = beer(idParam(req)); const { qty } = parse(z.object({ qty: z.number().int().min(1).max(1000) }), req.body);
    db.prepare('UPDATE keg_beers SET full_on_hand = full_on_hand + ? WHERE id = ?').run(qty, x.id);
    audit(req.user, 'keg.received', `${qty} × ${x.name}`, clientIp(req)); notifyStaff('kegs'); res.json({ ok: true, fullOnHand: x.full_on_hand + qty });
  });
  staff.post('/kegs/:id/tap', (req, res) => {
    const x = beer(idParam(req)); const { line } = parse(z.object({ line: z.string().trim().min(1, 'Say which tap line').max(20) }), req.body);
    if (x.full_on_hand < 1) throw err(`No full kegs of ${x.name} left`, 409);
    const now = nowSql(); let id = 0; let replaced = null;
    db.transaction(() => {
      for (const t of db.prepare('SELECT * FROM keg_taps WHERE line = ? AND emptied_at IS NULL').all(line)) { const b = db.prepare('SELECT * FROM keg_beers WHERE id = ?').get(t.beer_id); closeTap(t, b, now); replaced = b.name; }
      db.prepare('UPDATE keg_beers SET full_on_hand = full_on_hand - 1 WHERE id = ?').run(x.id);
      id = Number(db.prepare('INSERT INTO keg_taps (beer_id, line, tapped_at, user_id) VALUES (?,?,?,?)').run(x.id, line, now, req.user.id).lastInsertRowid);
    })();
    const left = x.full_on_hand - 1;
    if (x.par > 0 && left < x.par && !(x.full_on_hand < x.par)) tellManagers(`${biz()}: order more ${x.name}`, `${left} full keg${left === 1 ? '' : 's'} left, par is ${x.par}.`, '/kegs', `keg-${x.id}`);
    audit(req.user, 'keg.tap', `${x.name} on ${line}`, clientIp(req)); notifyStaff('kegs');
    res.json({ ok: true, id, replaced, fullOnHand: left });
  });
  staff.post('/kegs/taps/:id/empty', (req, res) => {
    const t = db.prepare('SELECT * FROM keg_taps WHERE id = ?').get(idParam(req)); if (!t) throw err('Not found', 404); if (t.emptied_at) throw err('Already empty', 409);
    closeTap(t, db.prepare('SELECT * FROM keg_beers WHERE id = ?').get(t.beer_id), nowSql()); notifyStaff('kegs'); res.json({ ok: true });
  });

  /* ================= CO2 and propane tanks ================= */
  const tankSchema = z.object({ name: z.string().trim().min(1).max(60), kind: z.enum(['co2', 'propane', 'nitrogen', 'beer_gas', 'other']), location: z.string().trim().max(60).default(''), par: z.number().int().min(0).max(100).default(0) });
  const tank = (id) => { const t = db.prepare('SELECT * FROM tanks WHERE id = ? AND active = 1').get(id); if (!t) throw err('Not found', 404); return t; };
  staff.get('/tanks', (req, res) => {
    const since = agoSql(90); const now = nowSql();
    res.json(db.prepare('SELECT * FROM tanks WHERE active = 1 ORDER BY kind, name, id').all().map((t) => {
      const swaps = db.prepare('SELECT at FROM tank_swaps WHERE tank_id = ? AND at >= ? ORDER BY at, id').all(t.id, since).map((s) => s.at);
      const last = db.prepare('SELECT at FROM tank_swaps WHERE tank_id = ? ORDER BY at DESC, id DESC LIMIT 1').get(t.id)?.at || null;
      const avg = swaps.length >= 2 ? minutesBetween(swaps[0], swaps[swaps.length - 1]) / 1440 / (swaps.length - 1) : null;
      return { id: t.id, name: t.name, kind: t.kind, location: t.location || '', fullOnHand: t.full_on_hand, par: t.par, low: t.par > 0 && t.full_on_hand < t.par, levelPct: t.level_pct ?? null, levelAt: t.level_at || null,
        lastSwap: last, swaps90: swaps.length, avgDays: avg === null ? null : r1(avg), nextSwapIn: avg === null || !last ? null : r1(Math.max(0, avg - minutesBetween(last, now) / 1440)) };
    }));
  });
  staff.post('/tanks', mgr, (req, res) => {
    const b = parse(tankSchema.extend({ fullOnHand: z.number().int().min(0).max(100).default(0) }), req.body);
    const id = Number(db.prepare('INSERT INTO tanks (name, kind, location, full_on_hand, par) VALUES (?,?,?,?,?)').run(b.name, b.kind, b.location, b.fullOnHand, b.par).lastInsertRowid);
    notifyStaff('tanks'); res.json({ ok: true, id });
  });
  staff.put('/tanks/:id', mgr, (req, res) => {
    const t = tank(idParam(req)); const b = parse(tankSchema, req.body);
    db.prepare('UPDATE tanks SET name = ?, kind = ?, location = ?, par = ? WHERE id = ?').run(b.name, b.kind, b.location, b.par, t.id); notifyStaff('tanks'); res.json({ ok: true });
  });
  staff.delete('/tanks/:id', mgr, (req, res) => { const t = tank(idParam(req)); db.prepare('UPDATE tanks SET active = 0 WHERE id = ?').run(t.id); notifyStaff('tanks'); res.json({ ok: true }); });
  staff.post('/tanks/:id/swap', (req, res) => {
    const t = tank(idParam(req)); if (t.full_on_hand < 1) throw err('No full tanks left', 409);
    const now = nowSql();
    db.transaction(() => {
      db.prepare('UPDATE tanks SET full_on_hand = full_on_hand - 1, level_pct = 100, level_at = ? WHERE id = ?').run(now, t.id);
      db.prepare('INSERT INTO tank_swaps (tank_id, user_id, at) VALUES (?,?,?)').run(t.id, req.user.id, now);
    })();
    const left = t.full_on_hand - 1;
    if (t.par > 0 && left < t.par && !(t.full_on_hand < t.par)) tellManagers(`${biz()}: order ${t.name}`, `${left} full tank${left === 1 ? '' : 's'} left, par is ${t.par}.`, '/tanks', `tank-${t.id}`);
    audit(req.user, 'tank.swap', t.name, clientIp(req)); notifyStaff('tanks'); res.json({ ok: true, fullOnHand: left });
  });
  staff.post('/tanks/:id/level', (req, res) => {
    const t = tank(idParam(req)); const { pct } = parse(z.object({ pct: z.number().int().min(0).max(100) }), req.body);
    db.prepare('UPDATE tanks SET level_pct = ?, level_at = ? WHERE id = ?').run(pct, nowSql(), t.id); notifyStaff('tanks'); res.json({ ok: true });
  });
  staff.post('/tanks/:id/received', mgr, (req, res) => {
    const t = tank(idParam(req)); const { qty } = parse(z.object({ qty: z.number().int().min(1).max(100) }), req.body);
    db.prepare('UPDATE tanks SET full_on_hand = full_on_hand + ? WHERE id = ?').run(qty, t.id); notifyStaff('tanks'); res.json({ ok: true, fullOnHand: t.full_on_hand + qty });
  });

  /* ================= staff under 18 ================= */
  const rules = () => { const s = getSettings(); return { dayHours: Number(s.minor_day_hours) || 8, weekHours: Number(s.minor_week_hours) || 40, latestEnd: HM.test(s.minor_latest_end) ? s.minor_latest_end : '22:00' }; };
  const weekStart = (d) => { const s = payWeekStartDow(); return addDays(d, -((dowOf(d) - s + 7) % 7)); };
  const minorOn = (uid, day) => { const m = db.prepare('SELECT birth_date FROM minor_staff WHERE user_id = ?').get(uid); return m && ageOn(m.birth_date, day) < 18 ? m : null; };
  const spanH = (s, e) => (hmMin(e) - hmMin(s) + (e <= s ? 1440 : 0)) / 60; // an end not after the start is the next morning
  const shiftsOf = (uid, from, to) => db.prepare('SELECT id, start_local, end_local FROM schedule WHERE user_id = ? AND substr(start_local,1,10) >= ? AND substr(start_local,1,10) <= ? ORDER BY start_local, id').all(uid, from, to);
  /** What breaks the under-18 rules on this shift (extra = count it on top of what is saved). */
  const minorIssues = (uid, date, start, end, extra) => {
    if (!minorOn(uid, date)) return [];
    const r = rules(); const out = [];
    const day = shiftsOf(uid, date, date).reduce((a, s) => a + spanH(s.start_local.slice(11), s.end_local.slice(11)), 0) + (extra ? spanH(start, end) : 0);
    const ws = weekStart(date);
    const week = shiftsOf(uid, ws, addDays(ws, 6)).reduce((a, s) => a + spanH(s.start_local.slice(11), s.end_local.slice(11)), 0) + (extra ? spanH(start, end) : 0);
    if (end > r.latestEnd || end <= start) out.push(`under 18: ends after ${r.latestEnd}`);
    if (day > r.dayHours) out.push(`under 18: ${r1(day)} hours that day (limit ${r.dayHours})`);
    if (week > r.weekHours) out.push(`under 18: ${r1(week)} hours that week (limit ${r.weekHours})`);
    return out;
  };
  const baseConflicts = h.shiftConflicts;
  h.shiftConflicts = (uid, date, start, end) => [...(baseConflicts ? baseConflicts(uid, date, start, end) : []), ...minorIssues(uid, date, start, end, false)]; // the schedule row is saved before this runs
  staff.get('/minors', mgr, (req, res) => {
    const today = localToday(); const r = rules();
    const people = db.prepare('SELECT u.id, u.name, m.birth_date FROM minor_staff m JOIN users u ON u.id = m.user_id WHERE u.active = 1 ORDER BY u.name, u.id').all()
      .map((p) => ({ userId: p.id, name: p.name, birthDate: p.birth_date, age: ageOn(p.birth_date, today), turns18: `${Number(p.birth_date.slice(0, 4)) + 18}${p.birth_date.slice(4)}` }));
    const warnings = [];
    for (const p of people.filter((x) => x.age < 18)) {
      for (const s of shiftsOf(p.userId, today, addDays(today, 13))) {
        const d = s.start_local.slice(0, 10); if (d >= p.turns18) continue;
        const iss = minorIssues(p.userId, d, s.start_local.slice(11), s.end_local.slice(11), false);
        if (iss.length) warnings.push({ userId: p.userId, name: p.name, date: d, start: s.start_local.slice(11), end: s.end_local.slice(11), problems: iss });
      }
    }
    res.json({ rules: r, people: people.filter((p) => p.age < 18), warnings });
  });
  staff.put('/minors/:userId', mgr, (req, res) => {
    const uid = Number(req.params.userId); if (!Number.isInteger(uid) || uid <= 0) throw err('Not found', 404);
    const { birthDate } = parse(z.object({ birthDate: z.string().nullable() }), req.body);
    const u = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(uid); if (!u) throw err('Not found', 404);
    if (birthDate === null) { db.prepare('DELETE FROM minor_staff WHERE user_id = ?').run(uid); notifyStaff('staff'); return res.json({ ok: true }); }
    if (!validDay(birthDate)) throw err('Pick a real birth date');
    const age = ageOn(birthDate, localToday());
    if (age < 12) throw err('That makes them younger than 12');
    if (age >= 18) throw err('They are 18 or older, so these rules do not apply');
    db.prepare('INSERT INTO minor_staff (user_id, birth_date) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET birth_date = excluded.birth_date').run(uid, birthDate);
    audit(req.user, 'staff.minor', u.name, clientIp(req)); notifyStaff('staff'); res.json({ ok: true, age });
  });

  /* ================= standing supplier orders ================= */
  const soSchema = z.object({ supplierId: z.number().int().positive(), name: z.string().trim().min(1).max(60), dow: z.number().int().min(0).max(6), mode: z.enum(['fixed', 'par']).default('fixed'),
    lines: z.array(z.object({ ingredientId: z.number().int().positive(), qty: z.number().min(0).max(1e6) })).min(1, 'Add at least one item').max(100), notes: z.string().trim().max(300).default('') });
  const checkSo = (b) => {
    if (!db.prepare('SELECT 1 FROM suppliers WHERE id = ? AND active = 1').get(b.supplierId)) throw err('Pick a supplier');
    if (new Set(b.lines.map((l) => l.ingredientId)).size !== b.lines.length) throw err('Each item once');
    for (const l of b.lines) if (!db.prepare('SELECT 1 FROM ingredients WHERE id = ? AND active = 1').get(l.ingredientId)) throw err('That ingredient is not on the list', 404);
  };
  const so = (id) => { const x = db.prepare('SELECT * FROM standing_orders WHERE id = ? AND active = 1').get(id); if (!x) throw err('Not found', 404); return x; };
  const nextRun = (x, today) => { for (let i = 0; i < 7; i += 1) { const d = addDays(today, i); if (dowOf(d) === x.dow && !(i === 0 && x.last_run === today)) return d; } return addDays(today, 7); };
  const linesFor = (x) => parseJ(x.lines, []).map((l) => {
    const g = db.prepare('SELECT id, name, unit, cost_cents, stock, par FROM ingredients WHERE id = ?').get(l.ingredientId); if (!g) return null;
    // up to par: from what is available (stock less what catering holds set aside)
    const qty = x.mode === 'par' && g.par !== null && g.par !== undefined ? Math.max(0, r1(g.par - ((g.stock || 0) - heldQty(g.id)))) : l.qty;
    return { ingredientId: g.id, name: g.name, unit: g.unit, setQty: l.qty, qty, costCents: g.cost_cents };
  }).filter(Boolean);
  staff.get('/standing-orders', mgr, (req, res) => {
    const today = localToday();
    res.json(db.prepare('SELECT x.*, s.name supplier FROM standing_orders x LEFT JOIN suppliers s ON s.id = x.supplier_id WHERE x.active = 1 ORDER BY x.dow, x.name, x.id').all().map((x) => ({
      id: x.id, supplierId: x.supplier_id, supplier: x.supplier || '', name: x.name, dow: x.dow, mode: x.mode, notes: x.notes || '', lastRun: x.last_run || null, nextRun: nextRun(x, today), lines: linesFor(x),
      // round 61: the delivery day an order placed on the next run arrives (supdelivery.js), null without delivery days
      arrivesOn: deliveryFrom(db.prepare('SELECT * FROM suppliers WHERE id = ?').get(x.supplier_id), nextRun(x, today)) })));
  });
  staff.post('/standing-orders', mgr, (req, res) => {
    const b = parse(soSchema, req.body); checkSo(b);
    const id = Number(db.prepare('INSERT INTO standing_orders (supplier_id, name, dow, mode, lines, notes, created_by) VALUES (?,?,?,?,?,?,?)').run(b.supplierId, b.name, b.dow, b.mode, JSON.stringify(b.lines), b.notes, req.user.id).lastInsertRowid);
    audit(req.user, 'standing.add', b.name, clientIp(req)); notifyStaff('purchasing'); res.json({ ok: true, id });
  });
  staff.put('/standing-orders/:id', mgr, (req, res) => {
    const x = so(idParam(req)); const b = parse(soSchema, req.body); checkSo(b);
    db.prepare('UPDATE standing_orders SET supplier_id = ?, name = ?, dow = ?, mode = ?, lines = ?, notes = ? WHERE id = ?').run(b.supplierId, b.name, b.dow, b.mode, JSON.stringify(b.lines), b.notes, x.id);
    notifyStaff('purchasing'); res.json({ ok: true });
  });
  staff.delete('/standing-orders/:id', mgr, (req, res) => { const x = so(idParam(req)); db.prepare('UPDATE standing_orders SET active = 0 WHERE id = ?').run(x.id); notifyStaff('purchasing'); res.json({ ok: true }); });
  const runSo = (x, userId) => {
    const lines = linesFor(x).filter((l) => l.qty > 0);
    if (!lines.length) throw err('Everything is at par, nothing to order', 409);
    let poId = 0;
    db.transaction(() => {
      poId = Number(db.prepare('INSERT INTO purchase_orders (supplier_id, notes, created_by, created_at) VALUES (?,?,?,?)').run(x.supplier_id, `${x.name}${x.notes ? ` · ${x.notes}` : ''}`.slice(0, 300), userId, nowSql()).lastInsertRowid);
      for (const l of lines) db.prepare('INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents) VALUES (?,?,?,?)').run(poId, l.ingredientId, l.qty, l.costCents);
      db.prepare('UPDATE standing_orders SET last_run = ? WHERE id = ?').run(localToday(), x.id);
    })();
    setDefaultExpected(poId); // round 61: the supplier's next delivery day
    notifyStaff('purchasing');
    return { poId, lines: lines.length };
  };
  staff.post('/standing-orders/:id/run', mgr, (req, res) => { const x = so(idParam(req)); const r = runSo(x, req.user.id); audit(req.user, 'standing.run', x.name, clientIp(req)); res.json({ ok: true, ...r }); });
  h.standingSweep = async () => {
    const today = localToday(); if (localHM() < '06:00') return;
    for (const x of db.prepare('SELECT * FROM standing_orders WHERE active = 1 AND dow = ? AND (last_run IS NULL OR last_run <> ?)').all(dowOf(today), today)) {
      try {
        const r = runSo(x, null);
        await tellManagers(`${biz()}: ${x.name} is ready to send`, `A draft order with ${r.lines} item${r.lines === 1 ? '' : 's'} is waiting in Purchasing.`, '/purchasing', `standing-${x.id}`);
      } catch { db.prepare('UPDATE standing_orders SET last_run = ? WHERE id = ?').run(today, x.id); }
    }
  };
  // round 60: the same run tells managers once about each supplier order past its expected day, from 8:00 (poexpect.js)
  every('standing orders', 15 * 60_000, () => forEachLocation(async () => { await h.standingSweep(); if (localHM() >= '08:00') h.poLateSweep?.(); }));

  /* ================= event order sheets ================= */
  const txt = (n) => z.string().trim().max(n).default('');
  const sheetSchema = z.object({ title: z.string().trim().min(1, 'Name the event').max(120), date: z.string().refine(validDay, 'Pick a real date'), startTime: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Use a time like 18:30').default(''),
    endTime: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Use a time like 18:30').default(''), guests: z.number().int().min(0).max(5000).default(0), contact: txt(80), phone: txt(30),
    menu: z.array(z.object({ course: txt(40), item: z.string().trim().min(1).max(120), qty: z.number().int().min(0).max(5000).default(0), note: txt(200) })).max(60).default([]),
    timeline: z.array(z.object({ time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 18:30'), what: z.string().trim().min(1).max(200) })).max(40).default([]),
    setup: txt(2000), staffing: txt(1000), bar: txt(1000), allergies: txt(1000), notes: txt(2000) });
  const sheetView = (x) => ({ id: x.id, roomBookingId: x.room_booking_id || null, title: x.title, date: x.date, startTime: x.start_time, endTime: x.end_time, guests: x.guests, contact: x.contact, phone: x.phone,
    menu: parseJ(x.menu, []), timeline: parseJ(x.timeline, []), setup: x.setup, staffing: x.staffing, bar: x.bar, allergies: x.allergies, notes: x.notes, status: x.status, updatedBy: x.by_name || null, updatedAt: x.updated_at || null });
  const sheetSql = 'SELECT x.*, u.name by_name FROM event_sheets x LEFT JOIN users u ON u.id = x.updated_by';
  const sheet = (id) => { const x = db.prepare(`${sheetSql} WHERE x.id = ?`).get(id); if (!x) throw err('Not found', 404); return x; };
  staff.get('/event-sheets', (req, res) => {
    const all = req.query.all === '1';
    const rows = all ? db.prepare(`${sheetSql} ORDER BY x.date DESC, x.start_time DESC, x.id DESC LIMIT 100`).all() : db.prepare(`${sheetSql} WHERE x.date >= ? ORDER BY x.date, x.start_time, x.id`).all(localToday());
    res.json(rows.map((x) => ({ id: x.id, title: x.title, date: x.date, startTime: x.start_time, endTime: x.end_time, guests: x.guests, status: x.status, roomBookingId: x.room_booking_id || null })));
  });
  staff.get('/event-sheets/:id', (req, res) => res.json(sheetView(sheet(idParam(req)))));
  staff.post('/event-sheets', mgr, (req, res) => {
    let body = req.body || {};
    const rb = body.roomBookingId;
    if (rb !== undefined && rb !== null) {
      const id = Number(rb); const bk = Number.isInteger(id) ? db.prepare('SELECT b.*, r.name room FROM room_bookings b LEFT JOIN rooms r ON r.id = b.room_id WHERE b.id = ?').get(id) : null; if (!bk) throw err('Not found', 404);
      if (db.prepare('SELECT 1 FROM event_sheets WHERE room_booking_id = ?').get(id)) throw err('That booking already has an event sheet', 409);
      body = { title: `${bk.name}${bk.occasion ? ` · ${bk.occasion}` : ''}${bk.room ? ` (${bk.room})` : ''}`.slice(0, 120), date: bk.date, startTime: bk.start_time, endTime: bk.end_time, guests: bk.guests, contact: bk.name.slice(0, 80), phone: (bk.phone || '').slice(0, 30), notes: (bk.notes || '').slice(0, 2000), ...body };
      delete body.roomBookingId;
    }
    const b = parse(sheetSchema, body); const now = nowSql();
    const id = Number(db.prepare(`INSERT INTO event_sheets (room_booking_id, title, date, start_time, end_time, guests, contact, phone, menu, timeline, setup, staffing, bar, allergies, notes, updated_by, updated_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(rb === undefined || rb === null ? null : Number(rb), b.title, b.date, b.startTime, b.endTime, b.guests, b.contact, b.phone, JSON.stringify(b.menu), JSON.stringify([...b.timeline].sort((p, q) => cmp(p.time, q.time))), b.setup, b.staffing, b.bar, b.allergies, b.notes, req.user.id, now, now).lastInsertRowid);
    audit(req.user, 'event.sheet', b.title, clientIp(req)); notifyStaff('events'); res.json({ ok: true, id });
  });
  staff.put('/event-sheets/:id', mgr, (req, res) => {
    const x = sheet(idParam(req)); const b = parse(sheetSchema, req.body);
    db.prepare('UPDATE event_sheets SET title = ?, date = ?, start_time = ?, end_time = ?, guests = ?, contact = ?, phone = ?, menu = ?, timeline = ?, setup = ?, staffing = ?, bar = ?, allergies = ?, notes = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .run(b.title, b.date, b.startTime, b.endTime, b.guests, b.contact, b.phone, JSON.stringify(b.menu), JSON.stringify([...b.timeline].sort((p, q) => cmp(p.time, q.time))), b.setup, b.staffing, b.bar, b.allergies, b.notes, req.user.id, nowSql(), x.id);
    notifyStaff('events'); res.json({ ok: true });
  });
  staff.post('/event-sheets/:id/status', mgr, (req, res) => {
    const x = sheet(idParam(req)); const { status } = parse(z.object({ status: z.enum(['draft', 'final']) }), req.body);
    db.prepare('UPDATE event_sheets SET status = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(status, req.user.id, nowSql(), x.id);
    if (status === 'final' && x.status !== 'final' && x.date <= addDays(localToday(), 7)) pushToUsers(['staff', 'manager', 'owner'], { title: `${biz()}: event sheet ready`, body: `${x.title} on ${x.date}. Read it before the shift.`, tag: `event-${x.id}`, url: '/event-sheets' }).catch(() => {});
    notifyStaff('events'); res.json({ ok: true });
  });
  staff.delete('/event-sheets/:id', mgr, (req, res) => { const x = sheet(idParam(req)); db.prepare('DELETE FROM event_sheets WHERE id = ?').run(x.id); notifyStaff('events'); res.json({ ok: true }); });
  h.eventsOn = (day) => db.prepare('SELECT title, start_time, guests, status FROM event_sheets WHERE date = ? ORDER BY start_time, id').all(day).map((x) => ({ title: x.title, start: x.start_time, guests: x.guests, final: x.status === 'final' }));

  /* ================= manager on duty ================= */
  const split = () => (HM.test(getSettings().mod_split) ? getSettings().mod_split : '15:00');
  const modDay = (day) => {
    const set = Object.fromEntries(db.prepare('SELECT d.slot, d.user_id, u.name FROM mod_days d JOIN users u ON u.id = d.user_id WHERE d.day = ?').all(day).map((x) => [x.slot, { userId: x.user_id, name: x.name, auto: false }]));
    const mgrs = db.prepare("SELECT s.user_id, s.start_local, s.end_local, u.name FROM schedule s JOIN users u ON u.id = s.user_id WHERE substr(s.start_local,1,10) = ? AND u.active = 1 AND u.role IN ('manager','owner') ORDER BY s.start_local, s.id").all(day);
    const sp = split();
    const open = mgrs.filter((m) => m.start_local.slice(11) < sp);
    // A shift whose end is not after its start ends the next morning, so it is the latest close.
    const endAt = (m) => (m.end_local.slice(11) <= m.start_local.slice(11) ? `${addDays(day, 1)} ${m.end_local.slice(11)}` : m.end_local);
    const close = mgrs.filter((m) => endAt(m) > `${day} ${sp}`).sort((a, b) => cmp(endAt(b), endAt(a)) || cmp(a.start_local, b.start_local));
    const auto = (m) => (m ? { userId: m.user_id, name: m.name, auto: true } : null);
    return { day, open: set.open || auto(open[0]), close: set.close || auto(close[0]) };
  };
  h.modFor = (day) => { const m = modDay(day); return m.open || m.close ? { open: m.open?.name || null, close: m.close?.name || null } : null; };
  staff.get('/mod', (req, res) => {
    const from = validDay(req.query.from) ? req.query.from : localToday();
    const n = Number(req.query.days); const days = Number.isInteger(n) && n >= 1 && n <= 31 ? n : 14;
    const today = localToday(); const t = modDay(today); const sp = split();
    const nowSlot = localHM() < sp ? 'open' : 'close';
    res.json({ split: sp, days: Array.from({ length: days }, (_, i) => modDay(addDays(from, i))), now: t[nowSlot] ? { slot: nowSlot, name: t[nowSlot].name } : null });
  });
  staff.put('/mod/:day', mgr, (req, res) => {
    const day = req.params.day; if (!validDay(day)) throw err('Pick a real day');
    const b = parse(z.object({ open: z.number().int().positive().nullable().optional(), close: z.number().int().positive().nullable().optional() }), req.body);
    for (const slot of ['open', 'close']) {
      const v = b[slot]; if (v === undefined) continue;
      if (v === null) { db.prepare('DELETE FROM mod_days WHERE day = ? AND slot = ?').run(day, slot); continue; }
      if (!db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(v)) throw err('Not found', 404);
      db.prepare('INSERT INTO mod_days (day, slot, user_id) VALUES (?,?,?) ON CONFLICT(day, slot) DO UPDATE SET user_id = excluded.user_id').run(day, slot, v);
    }
    audit(req.user, 'mod.set', day, clientIp(req)); notifyStaff('mod'); notifyStaff('lineup');
    res.json(modDay(day));
  });
}
