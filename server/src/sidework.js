// Round 29: breakage log and glassware par, linen service counts, the chemical safety binder, fryer oil,
// meal-break compliance, staff tastings of new dishes, bar bottles weighed for pour cost, injury and
// incident reports, sidework rotation, and valet / coat check tickets with a guest link.
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { z } from 'zod';
import { db, getSettings, payWeekStartDow, audit, registerSchema, localToday, localDateOf, currentSlug, currentTz } from './db.js';
import { pushToUsers, pushToGuest } from './notify.js';
import { dayBounds } from './ops.js';
import { ageOn } from './backbar.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS ware_items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, category TEXT NOT NULL, unit_cost_cents INTEGER NOT NULL DEFAULT 0,
    on_hand INTEGER NOT NULL DEFAULT 0, par INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS breakage (id INTEGER PRIMARY KEY AUTOINCREMENT, ware_id INTEGER NOT NULL, qty INTEGER NOT NULL, cost_cents INTEGER NOT NULL, note TEXT, user_id INTEGER,
    at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS linen_types (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, unit_cost_cents INTEGER NOT NULL DEFAULT 0, par INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS linen_drops (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS linen_lines (drop_id INTEGER NOT NULL, type_id INTEGER NOT NULL, invoiced INTEGER NOT NULL, received INTEGER NOT NULL, soiled INTEGER NOT NULL,
    unit_cost_cents INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (drop_id, type_id));
  CREATE TABLE IF NOT EXISTS chemicals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, maker TEXT, use_for TEXT, hazard TEXT NOT NULL DEFAULT 'none', ppe TEXT, first_aid TEXT,
    location TEXT, active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS chemical_sheets (chem_id INTEGER PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS oil_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, equipment_id INTEGER NOT NULL, kind TEXT NOT NULL, tpm REAL, liters REAL, cost_cents INTEGER NOT NULL DEFAULT 0,
    note TEXT, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS tastings (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, notes TEXT, price_cents INTEGER, status TEXT NOT NULL DEFAULT 'open', decision TEXT,
    created_by INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT);
  CREATE TABLE IF NOT EXISTS tasting_votes (tasting_id INTEGER NOT NULL, user_id INTEGER NOT NULL, taste INTEGER NOT NULL, look INTEGER NOT NULL, value INTEGER NOT NULL,
    would_order INTEGER NOT NULL, comment TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (tasting_id, user_id));
  CREATE TABLE IF NOT EXISTS bottles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, size_ml INTEGER NOT NULL, full_g REAL NOT NULL, empty_g REAL NOT NULL,
    cost_cents INTEGER NOT NULL DEFAULT 0, pour_ml REAL NOT NULL DEFAULT 44, item_id INTEGER, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS bottle_counts (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS bottle_count_lines (count_id INTEGER NOT NULL, bottle_id INTEGER NOT NULL, full INTEGER NOT NULL, partial_g REAL NOT NULL, ml REAL NOT NULL, PRIMARY KEY (count_id, bottle_id));
  CREATE TABLE IF NOT EXISTS bottle_received (id INTEGER PRIMARY KEY AUTOINCREMENT, bottle_id INTEGER NOT NULL, qty INTEGER NOT NULL, after_count INTEGER NOT NULL DEFAULT 0, user_id INTEGER,
    at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, happened_at TEXT NOT NULL, place TEXT, description TEXT NOT NULL, injured TEXT,
    treatment TEXT NOT NULL DEFAULT 'none', witnesses TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'open', reported_by INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')),
    closed_by INTEGER, closed_at TEXT, closed_note TEXT);
  CREATE TABLE IF NOT EXISTS incident_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER NOT NULL, body TEXT NOT NULL, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS incident_photos (id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sidework_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, shift TEXT NOT NULL, area TEXT, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS sidework_days (day TEXT NOT NULL, task_id INTEGER NOT NULL, user_id INTEGER NOT NULL, done_at TEXT, done_by INTEGER, PRIMARY KEY (day, task_id));
  CREATE TABLE IF NOT EXISTS sidework_rotation (k TEXT PRIMARY KEY, n INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS claim_tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, number TEXT NOT NULL, token TEXT NOT NULL UNIQUE, guest_id INTEGER, name TEXT, phone TEXT,
    details TEXT, spot TEXT, status TEXT NOT NULL DEFAULT 'in', at TEXT NOT NULL DEFAULT (datetime('now')), requested_at TEXT, ready_at TEXT, out_at TEXT, user_id INTEGER);
  CREATE INDEX IF NOT EXISTS idx_breakage_at ON breakage(at);
  CREATE INDEX IF NOT EXISTS idx_oil_logs ON oil_logs(equipment_id, at);
  CREATE INDEX IF NOT EXISTS idx_claim_tickets ON claim_tickets(status, kind);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r1 = (x) => Math.round(x * 10) / 10;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const agoSql = (days) => new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
const minutesBetween = (a, b) => (Date.parse(`${b.replace(' ', 'T')}Z`) - Date.parse(`${a.replace(' ', 'T')}Z`)) / 60000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysQ = (v, def, max) => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= max ? n : def; };
const IMAGE = z.string().max(700000).regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/, 'That picture could not be read');
const SHEET = z.string().max(2_000_000).regex(/^data:(application\/pdf|image\/png|image\/jpeg);base64,[A-Za-z0-9+/=]+$/, 'Use a PDF, PNG or JPEG file');
const splitData = (s) => { const [, mime, data] = s.match(/^data:([a-z]+\/[a-z]+);base64,(.+)$/); return { mime, data }; };
const parseJ = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const SHIFT_ORDER = { open: 0, mid: 1, close: 2 };

export function registerSidework({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff, publicBase, publicLimiter, wrap } = h;
  const mgr = requireAuth('manager');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
  const tellManagers = (title, body, url, tag) => pushToUsers(['manager', 'owner'], { title, body, tag, url }).catch(() => {});
  const biz = () => getSettings().business_name;
  const slugQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);
  const first = (n) => (n || '').split(' ')[0];

  /* ================= breakage and glassware par ================= */
  const CATS = ['glass', 'plate', 'bowl', 'cutlery', 'other'];
  const wareSchema = z.object({ name: z.string().trim().min(1).max(60), category: z.enum(CATS), unitCostCents: z.number().int().min(0).max(1_000_000),
    onHand: z.number().int().min(0).max(100_000), par: z.number().int().min(0).max(100_000) });
  const wareView = (w) => ({ id: w.id, name: w.name, category: w.category, unitCostCents: w.unit_cost_cents, onHand: w.on_hand, par: w.par, low: w.par > 0 && w.on_hand < w.par });
  const ware = (id) => { const w = db.prepare('SELECT * FROM ware_items WHERE id = ? AND active = 1').get(id); if (!w) throw err('Not found', 404); return w; };
  const sameName = (table, name, not = 0) => db.prepare(`SELECT 1 FROM ${table} WHERE active = 1 AND LOWER(name) = LOWER(?) AND id <> ?`).get(name, not);
  staff.get('/ware', (req, res) => {
    const items = db.prepare('SELECT * FROM ware_items WHERE active = 1 ORDER BY category, name, id').all().map(wareView);
    res.json({ items, reorder: items.filter((w) => w.low).map((w) => ({ id: w.id, name: w.name, need: w.par - w.onHand, costCents: (w.par - w.onHand) * w.unitCostCents })) });
  });
  staff.post('/ware', mgr, (req, res) => {
    const b = parse(wareSchema, req.body); if (sameName('ware_items', b.name)) throw err('That item is already on the list', 409);
    const id = Number(db.prepare('INSERT INTO ware_items (name, category, unit_cost_cents, on_hand, par) VALUES (?,?,?,?,?)').run(b.name, b.category, b.unitCostCents, b.onHand, b.par).lastInsertRowid);
    audit(req.user, 'ware.add', b.name, clientIp(req)); notifyStaff('ware'); res.json({ ok: true, id });
  });
  staff.put('/ware/:id', mgr, (req, res) => {
    const w = ware(idParam(req)); const b = parse(wareSchema, req.body); if (sameName('ware_items', b.name, w.id)) throw err('That item is already on the list', 409);
    db.prepare('UPDATE ware_items SET name = ?, category = ?, unit_cost_cents = ?, on_hand = ?, par = ? WHERE id = ?').run(b.name, b.category, b.unitCostCents, b.onHand, b.par, w.id);
    audit(req.user, 'ware.edit', b.name, clientIp(req)); notifyStaff('ware'); res.json({ ok: true });
  });
  staff.delete('/ware/:id', mgr, (req, res) => {
    const w = ware(idParam(req)); db.prepare('UPDATE ware_items SET active = 0 WHERE id = ?').run(w.id);
    audit(req.user, 'ware.remove', w.name, clientIp(req)); notifyStaff('ware'); res.json({ ok: true });
  });
  staff.post('/ware/:id/broke', (req, res) => {
    const w = ware(idParam(req));
    const b = parse(z.object({ qty: z.number().int().min(1).max(500), note: z.string().trim().max(200).optional() }), req.body);
    const onHand = Math.max(0, w.on_hand - b.qty);
    db.transaction(() => {
      db.prepare('INSERT INTO breakage (ware_id, qty, cost_cents, note, user_id) VALUES (?,?,?,?,?)').run(w.id, b.qty, b.qty * w.unit_cost_cents, b.note || null, req.user.id);
      db.prepare('UPDATE ware_items SET on_hand = ? WHERE id = ?').run(onHand, w.id);
    })();
    const low = w.par > 0 && onHand < w.par;
    if (low && !(w.on_hand < w.par)) tellManagers(`${biz()}: ${w.name} below par`, `${onHand} left, par is ${w.par}. Time to reorder.`, '/breakage', `ware-${w.id}`);
    audit(req.user, 'ware.broke', `${b.qty} × ${w.name}`, clientIp(req)); notifyStaff('ware');
    res.json({ ok: true, onHand, low });
  });
  staff.get('/breakage', mgr, (req, res) => {
    const days = daysQ(req.query.days, 30, 365); const since = dayBounds(addDays(localToday(), -(days - 1))).start;
    const rows = db.prepare('SELECT b.*, w.name, u.name by_name FROM breakage b JOIN ware_items w ON w.id = b.ware_id LEFT JOIN users u ON u.id = b.user_id WHERE b.at >= ? ORDER BY b.at DESC, b.id DESC').all(since);
    const m = new Map();
    for (const r of rows) { const x = m.get(r.ware_id) || { wareId: r.ware_id, name: r.name, qty: 0, cents: 0 }; x.qty += r.qty; x.cents += r.cost_cents; m.set(r.ware_id, x); }
    res.json({ days, totals: { count: rows.reduce((a, r) => a + r.qty, 0), cents: rows.reduce((a, r) => a + r.cost_cents, 0) },
      byItem: [...m.values()].sort((a, b) => b.cents - a.cents || b.qty - a.qty || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.wareId - b.wareId),
      recent: rows.slice(0, 50).map((r) => ({ id: r.id, wareId: r.ware_id, name: r.name, qty: r.qty, costCents: r.cost_cents, note: r.note || '', by: r.by_name || null, at: r.at })) });
  });

  /* ================= linen service ================= */
  const linenSchema = z.object({ name: z.string().trim().min(1).max(60), unitCostCents: z.number().int().min(0).max(100_000), par: z.number().int().min(0).max(100_000) });
  const linen = (id) => { const t = db.prepare('SELECT * FROM linen_types WHERE id = ? AND active = 1').get(id); if (!t) throw err('Not found', 404); return t; };
  staff.get('/linens', mgr, (req, res) => {
    const types = db.prepare('SELECT * FROM linen_types WHERE active = 1 ORDER BY name, id').all().map((t) => ({ id: t.id, name: t.name, unitCostCents: t.unit_cost_cents, par: t.par }));
    const lineRows = (ids) => (ids.length ? db.prepare(`SELECT l.*, t.name FROM linen_lines l JOIN linen_types t ON t.id = l.type_id WHERE l.drop_id IN (${ids.map(() => '?').join(',')}) ORDER BY t.name, t.id`).all(...ids) : []);
    const drops = db.prepare('SELECT d.*, u.name by_name FROM linen_drops d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.at DESC, d.id DESC LIMIT 20').all();
    const lines = lineRows(drops.map((d) => d.id));
    const view = (l) => ({ typeId: l.type_id, name: l.name, invoiced: l.invoiced, received: l.received, soiled: l.soiled, short: Math.max(0, l.invoiced - l.received) });
    const since = agoSql(90);
    const recent = db.prepare('SELECT l.*, t.name FROM linen_lines l JOIN linen_drops d ON d.id = l.drop_id JOIN linen_types t ON t.id = l.type_id WHERE d.at >= ?').all(since);
    const by = new Map();
    for (const l of recent) { const s = Math.max(0, l.invoiced - l.received); if (!s) continue; const x = by.get(l.type_id) || { typeId: l.type_id, name: l.name, short: 0, cents: 0 }; x.short += s; x.cents += s * l.unit_cost_cents; by.set(l.type_id, x); }
    const byType90 = [...by.values()].sort((a, b) => b.cents - a.cents || b.short - a.short || a.typeId - b.typeId);
    res.json({ types,
      drops: drops.map((d) => { const ls = lines.filter((l) => l.drop_id === d.id); return { id: d.id, at: d.at, note: d.note || '', by: d.by_name || null, lines: ls.map(view),
        shortCount: ls.reduce((a, l) => a + Math.max(0, l.invoiced - l.received), 0), shortCents: ls.reduce((a, l) => a + Math.max(0, l.invoiced - l.received) * l.unit_cost_cents, 0) }; }),
      totals90: { drops: db.prepare('SELECT COUNT(*) n FROM linen_drops WHERE at >= ?').get(since).n, short: byType90.reduce((a, x) => a + x.short, 0), cents: byType90.reduce((a, x) => a + x.cents, 0) }, byType90 });
  });
  staff.post('/linens/types', mgr, (req, res) => {
    const b = parse(linenSchema, req.body); if (sameName('linen_types', b.name)) throw err('That linen is already on the list', 409);
    const id = Number(db.prepare('INSERT INTO linen_types (name, unit_cost_cents, par) VALUES (?,?,?)').run(b.name, b.unitCostCents, b.par).lastInsertRowid);
    notifyStaff('linens'); res.json({ ok: true, id });
  });
  staff.put('/linens/types/:id', mgr, (req, res) => {
    const t = linen(idParam(req)); const b = parse(linenSchema, req.body); if (sameName('linen_types', b.name, t.id)) throw err('That linen is already on the list', 409);
    db.prepare('UPDATE linen_types SET name = ?, unit_cost_cents = ?, par = ? WHERE id = ?').run(b.name, b.unitCostCents, b.par, t.id); notifyStaff('linens'); res.json({ ok: true });
  });
  staff.delete('/linens/types/:id', mgr, (req, res) => { const t = linen(idParam(req)); db.prepare('UPDATE linen_types SET active = 0 WHERE id = ?').run(t.id); notifyStaff('linens'); res.json({ ok: true }); });
  staff.post('/linens/drops', mgr, (req, res) => {
    const n = z.number().int().min(0).max(10_000);
    const b = parse(z.object({ note: z.string().trim().max(200).optional(), lines: z.array(z.object({ typeId: z.number().int().positive(), invoiced: n, received: n, soiled: n })).min(1, 'Count at least one item').max(50) }), req.body);
    if (new Set(b.lines.map((l) => l.typeId)).size !== b.lines.length) throw err('Each linen once');
    const types = b.lines.map((l) => { const t = db.prepare('SELECT * FROM linen_types WHERE id = ? AND active = 1').get(l.typeId); if (!t) throw err('That linen is not on the list', 404); return t; });
    let id = 0;
    db.transaction(() => {
      id = Number(db.prepare('INSERT INTO linen_drops (note, user_id) VALUES (?,?)').run(b.note || null, req.user.id).lastInsertRowid);
      b.lines.forEach((l, i) => db.prepare('INSERT INTO linen_lines (drop_id, type_id, invoiced, received, soiled, unit_cost_cents) VALUES (?,?,?,?,?,?)').run(id, l.typeId, l.invoiced, l.received, l.soiled, types[i].unit_cost_cents));
    })();
    const shortCount = b.lines.reduce((a, l) => a + Math.max(0, l.invoiced - l.received), 0);
    const shortCents = b.lines.reduce((a, l, i) => a + Math.max(0, l.invoiced - l.received) * types[i].unit_cost_cents, 0);
    audit(req.user, 'linens.drop', `${shortCount} short`, clientIp(req)); notifyStaff('linens');
    res.json({ ok: true, id, shortCount, shortCents });
  });

  /* ================= chemical safety binder ================= */
  const HAZ = ['none', 'irritant', 'corrosive', 'flammable', 'toxic', 'oxidizer'];
  const chemSchema = z.object({ name: z.string().trim().min(1).max(80), maker: z.string().trim().max(80).default(''), useFor: z.string().trim().max(120).default(''), hazard: z.enum(HAZ).default('none'),
    ppe: z.string().trim().max(200).default(''), firstAid: z.string().trim().max(500).default(''), location: z.string().trim().max(80).default('') });
  const chemList = () => db.prepare('SELECT c.*, (SELECT 1 FROM chemical_sheets s WHERE s.chem_id = c.id) has_sheet FROM chemicals c WHERE c.active = 1 ORDER BY c.name, c.id').all()
    .map((c) => ({ id: c.id, name: c.name, maker: c.maker || '', useFor: c.use_for || '', hazard: c.hazard, ppe: c.ppe || '', firstAid: c.first_aid || '', location: c.location || '', sheet: Boolean(c.has_sheet), updatedAt: c.updated_at }));
  const chem = (id) => { const c = db.prepare('SELECT * FROM chemicals WHERE id = ? AND active = 1').get(id); if (!c) throw err('Not found', 404); return c; };
  const sendSheet = (res, id) => {
    const s = db.prepare('SELECT s.mime, s.data FROM chemical_sheets s JOIN chemicals c ON c.id = s.chem_id AND c.active = 1 WHERE s.chem_id = ?').get(id); if (!s) throw err('Not found', 404);
    res.set('Content-Type', s.mime).set('Cache-Control', 'private, max-age=60').send(Buffer.from(s.data, 'base64'));
  };
  staff.get('/chemicals', (req, res) => res.json(chemList()));
  staff.post('/chemicals', mgr, (req, res) => {
    const b = parse(chemSchema, req.body);
    const id = Number(db.prepare('INSERT INTO chemicals (name, maker, use_for, hazard, ppe, first_aid, location, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(b.name, b.maker, b.useFor, b.hazard, b.ppe, b.firstAid, b.location, nowSql()).lastInsertRowid);
    audit(req.user, 'chemical.add', b.name, clientIp(req)); notifyStaff('chemicals'); res.json({ ok: true, id });
  });
  staff.put('/chemicals/:id', mgr, (req, res) => {
    const c = chem(idParam(req)); const b = parse(chemSchema, req.body);
    db.prepare('UPDATE chemicals SET name = ?, maker = ?, use_for = ?, hazard = ?, ppe = ?, first_aid = ?, location = ?, updated_at = ? WHERE id = ?').run(b.name, b.maker, b.useFor, b.hazard, b.ppe, b.firstAid, b.location, nowSql(), c.id);
    audit(req.user, 'chemical.edit', b.name, clientIp(req)); notifyStaff('chemicals'); res.json({ ok: true });
  });
  staff.delete('/chemicals/:id', mgr, (req, res) => {
    const c = chem(idParam(req)); db.prepare('UPDATE chemicals SET active = 0 WHERE id = ?').run(c.id); db.prepare('DELETE FROM chemical_sheets WHERE chem_id = ?').run(c.id);
    audit(req.user, 'chemical.remove', c.name, clientIp(req)); notifyStaff('chemicals'); res.json({ ok: true });
  });
  staff.put('/chemicals/:id/sheet', mgr, (req, res) => {
    const c = chem(idParam(req)); const { file } = parse(z.object({ file: SHEET }), req.body); const p = splitData(file);
    db.prepare('INSERT INTO chemical_sheets (chem_id, mime, data) VALUES (?,?,?) ON CONFLICT(chem_id) DO UPDATE SET mime = excluded.mime, data = excluded.data').run(c.id, p.mime, p.data);
    db.prepare('UPDATE chemicals SET updated_at = ? WHERE id = ?').run(nowSql(), c.id);
    audit(req.user, 'chemical.sheet', c.name, clientIp(req)); notifyStaff('chemicals'); res.json({ ok: true });
  });
  staff.delete('/chemicals/:id/sheet', mgr, (req, res) => {
    const c = chem(idParam(req)); const r = db.prepare('DELETE FROM chemical_sheets WHERE chem_id = ?').run(c.id); if (!r.changes) throw err('Not found', 404);
    notifyStaff('chemicals'); res.json({ ok: true });
  });
  staff.get('/chemicals/:id/sheet', (req, res) => sendSheet(res, idParam(req)));
  staff.get('/chemicals-qr', mgr, wrap(async (req, res) => {
    const link = `${publicBase(req)}/sds${slugQ()}`;
    res.json({ link, svg: await QRCode.toString(link, { type: 'svg', margin: 1, color: { dark: '#0b0b12', light: '#ffffff' } }) });
  }));
  // Safety sheets have to be reachable by every worker without a login, so the binder is public and read-only.
  app.get('/api/public/sds', publicLimiter, (req, res) => res.json({ business: biz(), list: chemList().map(({ updatedAt, ...c }) => c) }));
  app.get('/api/public/sds/:id/sheet', publicLimiter, wrap(async (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) throw err('Not found', 404); sendSheet(res, id); }));

  /* ================= fryer oil ================= */
  const oilMax = () => Number(getSettings().oil_tpm_max) || 24;
  const fryers = () => {
    const max = oilMax(); const now = nowSql();
    return db.prepare("SELECT id, name FROM equipment WHERE active = 1 AND (LOWER(name) LIKE '%fry%' OR id IN (SELECT equipment_id FROM oil_logs)) ORDER BY name, id").all().map((e) => {
      const ch = db.prepare("SELECT at FROM oil_logs WHERE equipment_id = ? AND kind = 'change' ORDER BY at DESC, id DESC LIMIT 1").get(e.id);
      const t = db.prepare("SELECT tpm, at, id FROM oil_logs WHERE equipment_id = ? AND kind = 'test' ORDER BY at DESC, id DESC LIMIT 1").get(e.id);
      const chId = ch ? db.prepare("SELECT id FROM oil_logs WHERE equipment_id = ? AND kind = 'change' ORDER BY at DESC, id DESC LIMIT 1").get(e.id).id : 0;
      const testCounts = t && t.id > chId;
      return { id: e.id, name: e.name, lastChange: ch?.at || null, daysSinceChange: ch ? Math.floor(Math.max(0, minutesBetween(ch.at, now)) / 1440) : null,
        lastTpm: testCounts ? t.tpm : null, lastTestAt: testCounts ? t.at : null, needsChange: Boolean(testCounts && t.tpm >= max) };
    });
  };
  staff.get('/oil', (req, res) => {
    const days = daysQ(req.query.days, 30, 180); const since = agoSql(days);
    const rows = db.prepare('SELECT o.*, e.name fryer, u.name by_name FROM oil_logs o JOIN equipment e ON e.id = o.equipment_id LEFT JOIN users u ON u.id = o.user_id WHERE o.at >= ? ORDER BY o.at DESC, o.id DESC').all(since);
    const cost = rows.reduce((a, r) => a + r.cost_cents, 0);
    res.json({ days, tpmMax: oilMax(), fryers: fryers(),
      recent: rows.slice(0, 50).map((r) => ({ id: r.id, equipmentId: r.equipment_id, fryer: r.fryer, kind: r.kind, tpm: r.tpm, liters: r.liters, costCents: r.cost_cents, note: r.note || '', by: r.by_name || null, at: r.at })),
      totals: { changes: rows.filter((r) => r.kind === 'change').length, filters: rows.filter((r) => r.kind === 'filter').length, tests: rows.filter((r) => r.kind === 'test').length,
        liters: r1(rows.reduce((a, r) => a + (r.liters || 0), 0)), costCents: cost, perWeekCents: Math.round((cost * 7) / days) } });
  });
  staff.post('/oil', (req, res) => {
    const b = parse(z.object({ equipmentId: z.number().int().positive(), kind: z.enum(['change', 'filter', 'test', 'topup']), tpm: z.number().min(0).max(60).optional(),
      liters: z.number().min(0).max(200).optional(), costCents: z.number().int().min(0).max(1_000_000).default(0), note: z.string().trim().max(200).optional() }), req.body);
    const e = db.prepare('SELECT id, name FROM equipment WHERE id = ? AND active = 1').get(b.equipmentId); if (!e) throw err('Not found', 404);
    if (b.kind === 'test' && b.tpm === undefined) throw err('Type the test strip reading');
    const tpm = b.kind === 'test' ? b.tpm : null; const liters = b.kind === 'change' || b.kind === 'topup' ? (b.liters ?? null) : null;
    const id = Number(db.prepare('INSERT INTO oil_logs (equipment_id, kind, tpm, liters, cost_cents, note, user_id, at) VALUES (?,?,?,?,?,?,?,?)')
      .run(e.id, b.kind, tpm, liters, isMgr(req.user) ? b.costCents : 0, b.note || null, req.user.id, nowSql()).lastInsertRowid);
    const needsChange = b.kind === 'test' && tpm >= oilMax();
    if (needsChange) tellManagers(`${biz()}: change the oil in ${e.name}`, `Test strip read ${tpm}%. The limit is ${oilMax()}%.`, '/fryer-oil', `oil-${e.id}`);
    audit(req.user, `oil.${b.kind}`, e.name, clientIp(req)); notifyStaff('oil');
    res.json({ ok: true, id, needsChange });
  });
  staff.delete('/oil/:id', mgr, (req, res) => { const r = db.prepare('DELETE FROM oil_logs WHERE id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404); notifyStaff('oil'); res.json({ ok: true }); });

  /* ================= meal-break compliance ================= */
  // Closed shifts longer than the break line (Settings, Team) with no break or a break shorter than the planned break.
  // ?weeks=1..8 looks back that many weeks (default 2); the older ?days=1..62 still works. Listed per shift with the
  // clock-in and clock-out times, per person, and per payroll week with the people who missed breaks that week.
  staff.get('/breaks/compliance', mgr, (req, res) => {
    const s = getSettings(); const after = Number(s.break_after_hours) || 6; const minM = Number(s.break_minutes_planned) || 30;
    const wq = Number(req.query.weeks);
    const days = req.query.weeks !== undefined && Number.isInteger(wq) && wq >= 1 && wq <= 8 ? wq * 7 : daysQ(req.query.days, 14, 62);
    const from = addDays(localToday(), -(days - 1)); const since = dayBounds(from).start;
    const wsDow = payWeekStartDow(s);
    const weekOf = (d) => addDays(d, -((new Date(`${d}T12:00:00Z`).getUTCDay() - wsDow + 7) % 7));
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const clockOf = (ts) => hm.format(new Date(`${String(ts).replace(' ', 'T')}Z`));
    // Staff under 18 on the shift date follow their own break rule (Settings: minor_break_after_hours, 0 = off, and minor_break_min).
    const ma = Number(s.minor_break_after_hours); const minorAfter = Number.isFinite(ma) && ma > 0 ? ma : 0; const minorMin = Number(s.minor_break_min) || 30;
    const births = new Map(db.prepare('SELECT user_id, birth_date FROM minor_staff').all().map((m) => [m.user_id, m.birth_date]));
    const rows = db.prepare('SELECT s.id, s.user_id, s.clock_in, s.clock_out, s.break_minutes, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NOT NULL AND s.clock_in >= ? ORDER BY s.clock_in DESC, s.id DESC').all(since);
    const long = rows.map((r) => {
      const date = localDateOf(r.clock_in); const b = births.get(r.user_id);
      const minor = Boolean(minorAfter && b && ageOn(b, date) < 18);
      return { ...r, date, minor, limit: minor ? minorAfter : after, need: minor ? minorMin : minM, hours: minutesBetween(r.clock_in, r.clock_out) / 60 };
    }).filter((r) => r.hours > r.limit);
    const missed = long.filter((r) => r.break_minutes < r.need).map((r) => {
      const date = r.date;
      return { shiftId: r.id, userId: r.user_id, name: r.name, date, start: clockOf(r.clock_in), end: clockOf(r.clock_out), endDate: localDateOf(r.clock_out), weekStart: weekOf(date),
        hours: r1(r.hours), breakMinutes: r.break_minutes, problem: r.break_minutes === 0 ? 'none' : 'short', minor: r.minor,
        reason: `${r.minor ? 'Under 18: needs' : 'Needs'} a ${r.need}-minute break after ${r.limit} hours` };
    });
    const byName = (a, b) => b.missed - a.missed || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.userId - b.userId;
    const by = new Map(); const weeks = new Map();
    for (const r of long) {
      const miss = r.break_minutes < r.need ? 1 : 0;
      const x = by.get(r.user_id) || { userId: r.user_id, name: r.name, shifts: 0, missed: 0 }; x.shifts += 1; x.missed += miss; by.set(r.user_id, x);
      const wk = weekOf(r.date);
      const w = weeks.get(wk) || { weekStart: wk, weekEnd: addDays(wk, 6), longShifts: 0, missed: 0, people: new Map() }; weeks.set(wk, w);
      w.longShifts += 1; w.missed += miss;
      const p = w.people.get(r.user_id) || { userId: r.user_id, name: r.name, shifts: 0, missed: 0 }; p.shifts += 1; p.missed += miss; w.people.set(r.user_id, p);
    }
    const byWeek = [...weeks.values()].sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1))
      .map((w) => ({ ...w, people: [...w.people.values()].filter((x) => x.missed > 0).sort(byName) }));
    res.json({ days, weeks: days % 7 === 0 ? days / 7 : null, from, to: localToday(), afterHours: after, minMinutes: minM, minorAfterHours: minorAfter, minorMinMinutes: minorMin, longShifts: long.length, missed: missed.slice(0, 200),
      byPerson: [...by.values()].filter((x) => x.missed > 0).sort(byName), byWeek });
  });

  /* ================= staff tastings ================= */
  const score = z.number().int().min(1).max(5);
  const tasting = (id) => { const t = db.prepare('SELECT * FROM tastings WHERE id = ?').get(id); if (!t) throw err('Not found', 404); return t; };
  staff.get('/tastings', (req, res) => {
    const mgrView = isMgr(req.user);
    const list = db.prepare("SELECT * FROM tastings ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, at DESC, id DESC LIMIT 50").all().map((t) => {
      const v = db.prepare('SELECT v.*, u.name FROM tasting_votes v LEFT JOIN users u ON u.id = v.user_id WHERE v.tasting_id = ? ORDER BY v.at, v.user_id').all(t.id);
      const avg = (k) => (v.length ? r1(v.reduce((a, x) => a + x[k], 0) / v.length) : null);
      const me = v.find((x) => x.user_id === req.user.id);
      const out = { id: t.id, name: t.name, notes: t.notes || '', priceCents: t.price_cents ?? null, status: t.status, decision: t.decision || null, at: t.at, closedAt: t.closed_at || null,
        votes: v.length, avg: { taste: avg('taste'), look: avg('look'), value: avg('value') }, wouldOrderPct: v.length ? Math.round((v.filter((x) => x.would_order).length * 100) / v.length) : null,
        mine: me ? { taste: me.taste, look: me.look, value: me.value, wouldOrder: Boolean(me.would_order), comment: me.comment || '' } : null };
      if (mgrView) out.comments = v.filter((x) => x.comment).map((x) => ({ name: x.name || '', comment: x.comment, taste: x.taste, look: x.look, value: x.value, wouldOrder: Boolean(x.would_order) }));
      return out;
    });
    res.json(list);
  });
  staff.post('/tastings', mgr, (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(80), notes: z.string().trim().max(500).optional(), priceCents: z.number().int().min(0).max(1_000_000).nullable().optional() }), req.body);
    const id = Number(db.prepare('INSERT INTO tastings (name, notes, price_cents, created_by, at) VALUES (?,?,?,?,?)').run(b.name, b.notes || null, b.priceCents ?? null, req.user.id, nowSql()).lastInsertRowid);
    pushToUsers(['staff', 'manager', 'owner'], { title: `${biz()}: taste something new`, body: `${b.name} is up for tasting. Give it your score.`, tag: `tasting-${id}`, url: '/tastings' }).catch(() => {});
    audit(req.user, 'tasting.add', b.name, clientIp(req)); notifyStaff('tastings'); res.json({ ok: true, id });
  });
  staff.post('/tastings/:id/vote', (req, res) => {
    const t = tasting(idParam(req)); if (t.status !== 'open') throw err('This tasting is closed', 409);
    const b = parse(z.object({ taste: score, look: score, value: score, wouldOrder: z.boolean(), comment: z.string().trim().max(300).optional() }), req.body);
    db.prepare(`INSERT INTO tasting_votes (tasting_id, user_id, taste, look, value, would_order, comment, at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(tasting_id, user_id) DO UPDATE SET taste = excluded.taste, look = excluded.look, value = excluded.value, would_order = excluded.would_order, comment = excluded.comment, at = excluded.at`)
      .run(t.id, req.user.id, b.taste, b.look, b.value, b.wouldOrder ? 1 : 0, b.comment || null, nowSql());
    notifyStaff('tastings'); res.json({ ok: true });
  });
  staff.post('/tastings/:id/close', mgr, (req, res) => {
    const t = tasting(idParam(req)); if (t.status !== 'open') throw err('Already closed', 409);
    const { decision } = parse(z.object({ decision: z.enum(['launch', 'rework', 'drop']) }), req.body);
    db.prepare("UPDATE tastings SET status = 'closed', decision = ?, closed_at = ? WHERE id = ?").run(decision, nowSql(), t.id);
    audit(req.user, 'tasting.close', `${t.name}: ${decision}`, clientIp(req)); notifyStaff('tastings'); res.json({ ok: true });
  });
  staff.delete('/tastings/:id', mgr, (req, res) => {
    const t = tasting(idParam(req));
    db.transaction(() => { db.prepare('DELETE FROM tasting_votes WHERE tasting_id = ?').run(t.id); db.prepare('DELETE FROM tastings WHERE id = ?').run(t.id); })();
    notifyStaff('tastings'); res.json({ ok: true });
  });

  /* ================= bar bottles by weight ================= */
  const bottleSchema = z.object({ name: z.string().trim().min(1).max(80), sizeMl: z.number().int().min(50).max(5000), fullG: z.number().min(1).max(10000), emptyG: z.number().min(1).max(10000),
    costCents: z.number().int().min(0).max(1_000_000), pourMl: z.number().min(5).max(500).default(44), itemId: z.number().int().positive().nullable().default(null) });
  const checkBottle = (b) => {
    if (b.emptyG >= b.fullG) throw err('The empty weight has to be less than the full weight');
    if (b.itemId !== null && !db.prepare('SELECT 1 FROM menu_items WHERE id = ?').get(b.itemId)) throw err('That menu item is not on the menu', 404);
  };
  const bottle = (id) => { const x = db.prepare('SELECT * FROM bottles WHERE id = ? AND active = 1').get(id); if (!x) throw err('Not found', 404); return x; };
  const pourCost = (x) => Math.round((x.cost_cents * x.pour_ml) / x.size_ml);
  staff.get('/bar/bottles', mgr, (req, res) => {
    res.json(db.prepare('SELECT b.*, m.name item_name, m.price_cents FROM bottles b LEFT JOIN menu_items m ON m.id = b.item_id WHERE b.active = 1 ORDER BY b.name, b.id').all().map((x) => ({
      id: x.id, name: x.name, sizeMl: x.size_ml, fullG: x.full_g, emptyG: x.empty_g, costCents: x.cost_cents, pourMl: x.pour_ml, itemId: x.item_id || null, itemName: x.item_name || null,
      pourCostCents: pourCost(x), priceCents: x.item_id && x.price_cents != null ? x.price_cents : null,
      pourCostPct: x.item_id && x.price_cents > 0 ? r1((pourCost(x) * 100) / x.price_cents) : null })));
  });
  staff.post('/bar/bottles', mgr, (req, res) => {
    const b = parse(bottleSchema, req.body); checkBottle(b);
    const id = Number(db.prepare('INSERT INTO bottles (name, size_ml, full_g, empty_g, cost_cents, pour_ml, item_id) VALUES (?,?,?,?,?,?,?)').run(b.name, b.sizeMl, b.fullG, b.emptyG, b.costCents, b.pourMl, b.itemId).lastInsertRowid);
    audit(req.user, 'bottle.add', b.name, clientIp(req)); notifyStaff('bar'); res.json({ ok: true, id });
  });
  staff.put('/bar/bottles/:id', mgr, (req, res) => {
    const x = bottle(idParam(req)); const b = parse(bottleSchema, req.body); checkBottle(b);
    db.prepare('UPDATE bottles SET name = ?, size_ml = ?, full_g = ?, empty_g = ?, cost_cents = ?, pour_ml = ?, item_id = ? WHERE id = ?').run(b.name, b.sizeMl, b.fullG, b.emptyG, b.costCents, b.pourMl, b.itemId, x.id);
    notifyStaff('bar'); res.json({ ok: true });
  });
  staff.delete('/bar/bottles/:id', mgr, (req, res) => { const x = bottle(idParam(req)); db.prepare('UPDATE bottles SET active = 0 WHERE id = ?').run(x.id); notifyStaff('bar'); res.json({ ok: true }); });
  const lastCountId = () => db.prepare('SELECT id FROM bottle_counts ORDER BY id DESC LIMIT 1').get()?.id || 0;
  staff.post('/bar/received', mgr, (req, res) => {
    const b = parse(z.object({ bottleId: z.number().int().positive(), qty: z.number().int().min(1).max(1000) }), req.body); const x = bottle(b.bottleId);
    db.prepare('INSERT INTO bottle_received (bottle_id, qty, after_count, user_id) VALUES (?,?,?,?)').run(x.id, b.qty, lastCountId(), req.user.id);
    audit(req.user, 'bottle.received', `${b.qty} × ${x.name}`, clientIp(req)); notifyStaff('bar'); res.json({ ok: true });
  });
  staff.post('/bar/counts', mgr, (req, res) => {
    const b = parse(z.object({ note: z.string().trim().max(200).optional(), lines: z.array(z.object({ bottleId: z.number().int().positive(), full: z.number().int().min(0).max(1000), partialG: z.number().min(0).max(10000).default(0) })).min(1, 'Count at least one bottle').max(300) }), req.body);
    if (new Set(b.lines.map((l) => l.bottleId)).size !== b.lines.length) throw err('Each bottle once');
    const lines = b.lines.map((l) => {
      const x = db.prepare('SELECT * FROM bottles WHERE id = ? AND active = 1').get(l.bottleId); if (!x) throw err('That bottle is not on the list', 404);
      const open = l.partialG > 0 ? Math.min(x.size_ml, Math.max(0, ((l.partialG - x.empty_g) / (x.full_g - x.empty_g)) * x.size_ml)) : 0;
      return { ...l, ml: r1(l.full * x.size_ml + open) };
    });
    let id = 0;
    db.transaction(() => {
      id = Number(db.prepare('INSERT INTO bottle_counts (note, user_id, at) VALUES (?,?,?)').run(b.note || null, req.user.id, nowSql()).lastInsertRowid);
      for (const l of lines) db.prepare('INSERT INTO bottle_count_lines (count_id, bottle_id, full, partial_g, ml) VALUES (?,?,?,?,?)').run(id, l.bottleId, l.full, l.partialG, l.ml);
    })();
    audit(req.user, 'bar.count', `${lines.length} bottles`, clientIp(req)); notifyStaff('bar');
    res.json({ ok: true, id, totalMl: r1(lines.reduce((a, l) => a + l.ml, 0)) });
  });
  staff.get('/bar/counts', mgr, (req, res) => {
    res.json(db.prepare('SELECT c.*, u.name by_name, (SELECT COUNT(*) FROM bottle_count_lines l WHERE l.count_id = c.id) n, (SELECT COALESCE(SUM(l.ml),0) FROM bottle_count_lines l WHERE l.count_id = c.id) ml FROM bottle_counts c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.id DESC LIMIT 20').all()
      .map((c) => ({ id: c.id, at: c.at, note: c.note || '', by: c.by_name || null, bottles: c.n, totalMl: r1(c.ml) })));
  });
  staff.get('/bar/report', mgr, (req, res) => {
    const [b, a] = db.prepare('SELECT * FROM bottle_counts ORDER BY id DESC LIMIT 2').all();
    if (!a) return res.json({ ready: false, from: null, to: null, lines: [], totals: null });
    const ml = (cid) => Object.fromEntries(db.prepare('SELECT bottle_id, ml FROM bottle_count_lines WHERE count_id = ?').all(cid).map((r) => [r.bottle_id, r.ml]));
    const prev = ml(a.id); const now = ml(b.id);
    const ids = [...new Set([...Object.keys(prev), ...Object.keys(now)].map(Number))];
    const rows = ids.map((i) => db.prepare('SELECT b.*, m.name item_name FROM bottles b LEFT JOIN menu_items m ON m.id = b.item_id WHERE b.id = ?').get(i)).filter(Boolean)
      .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0) || x.id - y.id);
    const lines = rows.map((x) => {
      const recv = db.prepare('SELECT COALESCE(SUM(qty),0) q FROM bottle_received WHERE bottle_id = ? AND after_count >= ? AND after_count < ?').get(x.id, a.id, b.id).q * x.size_ml;
      const used = r1((prev[x.id] || 0) + recv - (now[x.id] || 0));
      const sold = x.item_id ? db.prepare("SELECT COALESCE(SUM(oi.qty),0) q, COALESCE(SUM(oi.qty * oi.price_cents),0) c FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND o.status <> 'void' AND o.paid_at > ? AND o.paid_at <= ?").get(x.item_id, a.at, b.at) : null;
      const expected = sold ? r1(sold.q * x.pour_ml) : null;
      return { bottleId: x.id, name: x.name, item: x.item_name || null, prevMl: prev[x.id] || 0, receivedMl: recv, nowMl: now[x.id] || 0, usedMl: used, usedCostCents: Math.round((used * x.cost_cents) / x.size_ml),
        soldPours: sold ? sold.q : null, salesCents: sold ? sold.c : null, expectedMl: expected, varianceMl: expected === null ? null : r1(used - expected) };
    });
    const usedCost = lines.reduce((s, l) => s + l.usedCostCents, 0); const sales = lines.reduce((s, l) => s + (l.salesCents || 0), 0);
    res.json({ ready: true, from: a.at, to: b.at, lines,
      totals: { usedCostCents: usedCost, salesCents: sales, pourCostPct: sales > 0 ? r1((usedCost * 100) / sales) : null, varianceMl: r1(lines.reduce((s, l) => s + (l.varianceMl || 0), 0)) } });
  });

  /* ================= injury and incident reports ================= */
  const KINDS = ['injury', 'guest_injury', 'property', 'security', 'other'];
  const TREAT = ['none', 'first_aid', 'clinic', 'ambulance'];
  const visible = (req, id) => {
    const i = db.prepare('SELECT * FROM incidents WHERE id = ?').get(id);
    if (!i || (!isMgr(req.user) && i.reported_by !== req.user.id)) throw err('Not found', 404);
    return i;
  };
  const incSummary = (i) => ({ id: i.id, kind: i.kind, happenedAt: i.happened_at, place: i.place || '', injured: i.injured || '', treatment: i.treatment, status: i.status, by: i.by_name || null, at: i.at,
    photos: i.photos, notes: i.notes });
  staff.post('/incidents', (req, res) => {
    const b = parse(z.object({ kind: z.enum(KINDS), happenedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Say when it happened'), place: z.string().trim().max(100).default(''),
      description: z.string().trim().min(1, 'Say what happened').max(2000), injured: z.string().trim().max(100).default(''), treatment: z.enum(TREAT).default('none'),
      witnesses: z.array(z.object({ name: z.string().trim().min(1).max(60), phone: z.string().trim().max(30).default('') })).max(10).default([]) }), req.body);
    if (b.happenedAt.slice(0, 10) > localToday()) throw err("That date hasn't happened yet");
    const id = Number(db.prepare('INSERT INTO incidents (kind, happened_at, place, description, injured, treatment, witnesses, reported_by, at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(b.kind, b.happenedAt, b.place, b.description, b.injured, b.treatment, JSON.stringify(b.witnesses), req.user.id, nowSql()).lastInsertRowid);
    const serious = b.treatment === 'clinic' || b.treatment === 'ambulance';
    tellManagers(`${biz()}: ${serious ? 'URGENT ' : ''}incident report`, `${first(req.user.name)} reported ${b.kind.replace('_', ' ')}${b.injured ? ` (${b.injured})` : ''}${b.place ? ` at ${b.place}` : ''}.`, '/incidents', `incident-${id}`);
    audit(req.user, 'incident.add', `#${id} ${b.kind}`, clientIp(req)); notifyStaff('incidents');
    res.json({ ok: true, id });
  });
  staff.get('/incidents', (req, res) => {
    const all = req.query.status === 'all'; const mine = !isMgr(req.user);
    const where = [all ? '' : "i.status = 'open'", mine ? 'i.reported_by = ?' : ''].filter(Boolean);
    const list = db.prepare(`SELECT i.*, u.name by_name, (SELECT COUNT(*) FROM incident_photos p WHERE p.incident_id = i.id) photos, (SELECT COUNT(*) FROM incident_notes n WHERE n.incident_id = i.id) notes
      FROM incidents i LEFT JOIN users u ON u.id = i.reported_by ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY i.happened_at DESC, i.id DESC LIMIT 200`).all(...(mine ? [req.user.id] : []));
    res.json({ list: list.map(incSummary), openCount: mine ? db.prepare("SELECT COUNT(*) n FROM incidents WHERE status = 'open' AND reported_by = ?").get(req.user.id).n : db.prepare("SELECT COUNT(*) n FROM incidents WHERE status = 'open'").get().n });
  });
  staff.get('/incidents/:id', (req, res) => {
    const i = visible(req, idParam(req));
    const by = db.prepare('SELECT name FROM users WHERE id = ?').get(i.reported_by); const cb = i.closed_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(i.closed_by) : null;
    res.json({ id: i.id, kind: i.kind, happenedAt: i.happened_at, place: i.place || '', description: i.description, injured: i.injured || '', treatment: i.treatment, witnesses: parseJ(i.witnesses, []),
      status: i.status, by: by?.name || null, at: i.at, closedAt: i.closed_at || null, closedBy: cb?.name || null, closedNote: i.closed_note || '',
      notes: db.prepare('SELECT n.id, n.body, n.at, u.name FROM incident_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.incident_id = ? ORDER BY n.id').all(i.id).map((n) => ({ id: n.id, body: n.body, by: n.name || null, at: n.at })),
      photoIds: db.prepare('SELECT id FROM incident_photos WHERE incident_id = ? ORDER BY id').all(i.id).map((p) => p.id) });
  });
  staff.post('/incidents/:id/notes', mgr, (req, res) => {
    const i = visible(req, idParam(req)); const { body } = parse(z.object({ body: z.string().trim().min(1).max(1000) }), req.body);
    const id = Number(db.prepare('INSERT INTO incident_notes (incident_id, body, user_id, at) VALUES (?,?,?,?)').run(i.id, body, req.user.id, nowSql()).lastInsertRowid);
    notifyStaff('incidents'); res.json({ ok: true, id });
  });
  staff.post('/incidents/:id/photos', (req, res) => {
    const i = visible(req, idParam(req)); const { image } = parse(z.object({ image: IMAGE }), req.body);
    if (db.prepare('SELECT COUNT(*) n FROM incident_photos WHERE incident_id = ?').get(i.id).n >= 6) throw err('Six photos is the most', 409);
    const p = splitData(image); const id = Number(db.prepare('INSERT INTO incident_photos (incident_id, mime, data) VALUES (?,?,?)').run(i.id, p.mime, p.data).lastInsertRowid);
    notifyStaff('incidents'); res.json({ ok: true, id });
  });
  staff.get('/incidents/:id/photos/:pid', (req, res) => {
    const i = visible(req, idParam(req)); const pid = Number(req.params.pid);
    const p = Number.isInteger(pid) ? db.prepare('SELECT mime, data FROM incident_photos WHERE id = ? AND incident_id = ?').get(pid, i.id) : null; if (!p) throw err('Not found', 404);
    res.set('Content-Type', p.mime).set('Cache-Control', 'private, max-age=60').send(Buffer.from(p.data, 'base64'));
  });
  staff.post('/incidents/:id/close', mgr, (req, res) => {
    const i = visible(req, idParam(req)); if (i.status !== 'open') throw err('Already closed', 409);
    const { note } = parse(z.object({ note: z.string().trim().max(1000).optional() }), req.body);
    db.prepare("UPDATE incidents SET status = 'closed', closed_by = ?, closed_at = ?, closed_note = ? WHERE id = ?").run(req.user.id, nowSql(), note || null, i.id);
    audit(req.user, 'incident.close', `#${i.id}`, clientIp(req)); notifyStaff('incidents'); res.json({ ok: true });
  });

  /* ================= sidework rotation ================= */
  const taskSchema = z.object({ name: z.string().trim().min(1).max(80), shift: z.enum(['open', 'mid', 'close']), area: z.string().trim().max(40).default('') });
  const task = (id) => { const t = db.prepare('SELECT * FROM sidework_tasks WHERE id = ? AND active = 1').get(id); if (!t) throw err('Not found', 404); return t; };
  const dayOf = (v) => { if (v === undefined || v === '') return localToday(); if (typeof v !== 'string' || !DAY.test(v)) throw err('Pick a real day'); return v; };
  const tasksAll = () => db.prepare('SELECT * FROM sidework_tasks WHERE active = 1').all().sort((a, b) => SHIFT_ORDER[a.shift] - SHIFT_ORDER[b.shift] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.id - b.id);
  const candidates = (day) => db.prepare(`SELECT id, name FROM users WHERE active = 1 AND (id IN (SELECT user_id FROM schedule WHERE substr(start_local,1,10) = ?)
    OR (? = ? AND id IN (SELECT user_id FROM shifts WHERE clock_out IS NULL))) ORDER BY name, id`).all(day, day, localToday());
  const dayList = (day) => db.prepare('SELECT d.*, t.name, t.shift, t.area, u.name who, b.name done_name FROM sidework_days d JOIN sidework_tasks t ON t.id = d.task_id LEFT JOIN users u ON u.id = d.user_id LEFT JOIN users b ON b.id = d.done_by WHERE d.day = ?').all(day)
    .sort((a, b) => SHIFT_ORDER[a.shift] - SHIFT_ORDER[b.shift] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.task_id - b.task_id)
    .map((d) => ({ taskId: d.task_id, name: d.name, shift: d.shift, area: d.area || '', userId: d.user_id, assignee: d.who || null, done: Boolean(d.done_at), doneAt: d.done_at || null, doneBy: d.done_name || null }));
  staff.get('/sidework', (req, res) => {
    const day = dayOf(req.query.day);
    res.json({ day, tasks: tasksAll().map((t) => ({ id: t.id, name: t.name, shift: t.shift, area: t.area || '' })), assignments: dayList(day), people: candidates(day).map((u) => ({ userId: u.id, name: u.name })) });
  });
  staff.post('/sidework/tasks', mgr, (req, res) => {
    const b = parse(taskSchema, req.body);
    const id = Number(db.prepare('INSERT INTO sidework_tasks (name, shift, area) VALUES (?,?,?)').run(b.name, b.shift, b.area).lastInsertRowid); notifyStaff('sidework'); res.json({ ok: true, id });
  });
  staff.put('/sidework/tasks/:id', mgr, (req, res) => {
    const t = task(idParam(req)); const b = parse(taskSchema, req.body);
    db.prepare('UPDATE sidework_tasks SET name = ?, shift = ?, area = ? WHERE id = ?').run(b.name, b.shift, b.area, t.id); notifyStaff('sidework'); res.json({ ok: true });
  });
  staff.delete('/sidework/tasks/:id', mgr, (req, res) => {
    const t = task(idParam(req)); db.prepare('UPDATE sidework_tasks SET active = 0 WHERE id = ?').run(t.id);
    db.prepare('DELETE FROM sidework_days WHERE task_id = ? AND day >= ? AND done_at IS NULL').run(t.id, localToday()); notifyStaff('sidework'); res.json({ ok: true });
  });
  staff.post('/sidework/assign', mgr, (req, res) => {
    const day = dayOf(parse(z.object({ day: z.string().optional() }), req.body).day);
    const people = candidates(day); if (!people.length) throw err('No one is on the schedule that day', 409);
    const tasks = tasksAll(); if (!tasks.length) throw err('Add some sidework first', 409);
    const rot = db.prepare("SELECT n FROM sidework_rotation WHERE k = 'n'").get()?.n || 0;
    let assigned = 0;
    db.transaction(() => {
      tasks.forEach((t, i) => {
        const cur = db.prepare('SELECT done_at FROM sidework_days WHERE day = ? AND task_id = ?').get(day, t.id); if (cur?.done_at) return;
        db.prepare('INSERT INTO sidework_days (day, task_id, user_id) VALUES (?,?,?) ON CONFLICT(day, task_id) DO UPDATE SET user_id = excluded.user_id').run(day, t.id, people[(i + rot) % people.length].id);
        assigned += 1;
      });
      db.prepare("INSERT INTO sidework_rotation (k, n) VALUES ('n', ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n").run(rot + 1);
    })();
    audit(req.user, 'sidework.assign', `${day}: ${assigned}`, clientIp(req)); notifyStaff('sidework');
    res.json({ ok: true, assigned });
  });
  staff.put('/sidework/:day/:taskId', mgr, (req, res) => {
    const day = dayOf(req.params.day); const t = task(Number(req.params.taskId));
    const { userId } = parse(z.object({ userId: z.number().int().positive().nullable() }), req.body);
    if (userId === null) db.prepare('DELETE FROM sidework_days WHERE day = ? AND task_id = ?').run(day, t.id);
    else {
      if (!db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(userId)) throw err('Not found', 404);
      db.prepare('INSERT INTO sidework_days (day, task_id, user_id) VALUES (?,?,?) ON CONFLICT(day, task_id) DO UPDATE SET user_id = excluded.user_id').run(day, t.id, userId);
    }
    notifyStaff('sidework'); res.json({ ok: true });
  });
  const markDone = (user, day, taskId, done) => {
    const d = db.prepare('SELECT * FROM sidework_days WHERE day = ? AND task_id = ?').get(day, taskId); if (!d) throw err('Not found', 404);
    if (d.user_id !== user.id && !isMgr(user)) throw err("That one is someone else's", 403);
    db.prepare('UPDATE sidework_days SET done_at = ?, done_by = ? WHERE day = ? AND task_id = ?').run(done ? nowSql() : null, done ? user.id : null, day, taskId);
    notifyStaff('sidework');
  };
  staff.post('/sidework/:day/:taskId/done', (req, res) => {
    const day = dayOf(req.params.day); const taskId = Number(req.params.taskId); if (!Number.isInteger(taskId) || taskId <= 0) throw err('Not found', 404);
    const { done } = parse(z.object({ done: z.boolean().default(true) }), req.body);
    markDone(req.user, day, taskId, done); res.json({ ok: true });
  });
  h.sideworkFor = (uid) => dayList(localToday()).filter((d) => d.userId === uid).map(({ taskId, name, shift, area, done }) => ({ taskId, name, shift, area, done }));
  h.sideworkDone = (user, taskId, done) => markDone(user, localToday(), taskId, done);

  /* ================= valet and coat check ================= */
  const claimLink = (req, t) => `${publicBase(req)}/c/${t.token}${slugQ()}`;
  const claimView = (req, t) => ({ id: t.id, kind: t.kind, number: t.number, name: t.name || '', phone: t.phone || '', details: t.details || '', spot: t.spot || '', status: t.status, guestId: t.guest_id || null,
    at: t.at, requestedAt: t.requested_at || null, readyAt: t.ready_at || null, outAt: t.out_at || null, link: claimLink(req, t) });
  const claim = (id) => { const t = db.prepare('SELECT * FROM claim_tickets WHERE id = ?').get(id); if (!t) throw err('Not found', 404); return t; };
  const STATUS_ORDER = { requested: 0, ready: 1, in: 2 };
  staff.get('/claims', (req, res) => {
    const active = db.prepare("SELECT * FROM claim_tickets WHERE status <> 'out'").all()
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || a.id - b.id).map((t) => claimView(req, t));
    const start = dayBounds(localToday()).start;
    const done = (k) => db.prepare("SELECT COUNT(*) n FROM claim_tickets WHERE status = 'out' AND kind = ? AND out_at >= ?").get(k, start).n;
    res.json({ active, doneToday: { valet: done('valet'), coat: done('coat') } });
  });
  staff.post('/claims', (req, res) => {
    const b = parse(z.object({ kind: z.enum(['valet', 'coat']), number: z.string().trim().min(1, 'Type the ticket number').max(12), guestId: z.number().int().positive().nullable().optional(),
      name: z.string().trim().max(60).default(''), phone: z.string().trim().max(30).default(''), details: z.string().trim().max(120).default(''), spot: z.string().trim().max(40).default('') }), req.body);
    if (db.prepare("SELECT 1 FROM claim_tickets WHERE kind = ? AND number = ? AND status <> 'out'").get(b.kind, b.number)) throw err(`Ticket ${b.number} is already in use`, 409);
    let name = b.name; let phone = b.phone;
    if (b.guestId) {
      const g = db.prepare('SELECT id, name, phone FROM guests WHERE id = ?').get(b.guestId); if (!g) throw err('Not found', 404);
      name = name || g.name || ''; phone = phone || g.phone || '';
    }
    const token = crypto.randomBytes(12).toString('hex');
    const id = Number(db.prepare('INSERT INTO claim_tickets (kind, number, token, guest_id, name, phone, details, spot, user_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(b.kind, b.number, token, b.guestId || null, name, phone, b.details, b.spot, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, `claim.${b.kind}`, `#${b.number}`, clientIp(req)); notifyStaff('claims');
    res.json({ ok: true, id, link: claimLink(req, { token }) });
  });
  staff.get('/claims/:id/qr', wrap(async (req, res) => {
    const t = claim(idParam(req)); const link = claimLink(req, t);
    res.json({ link, svg: await QRCode.toString(link, { type: 'svg', margin: 1, color: { dark: '#0b0b12', light: '#ffffff' } }) });
  }));
  staff.post('/claims/:id/status', (req, res) => {
    const t = claim(idParam(req)); if (t.status === 'out') throw err('That ticket is already closed', 409);
    const { status, spot } = parse(z.object({ status: z.enum(['in', 'requested', 'ready', 'out']), spot: z.string().trim().max(40).optional() }), req.body);
    const col = { requested: 'requested_at', ready: 'ready_at', out: 'out_at' }[status];
    db.prepare(`UPDATE claim_tickets SET status = ?${col ? `, ${col} = ?` : ''}${spot !== undefined ? ', spot = ?' : ''} WHERE id = ?`).run(...[status, ...(col ? [nowSql()] : []), ...(spot !== undefined ? [spot] : []), t.id]);
    if (status === 'ready' && t.guest_id) pushToGuest(t.guest_id, { title: t.kind === 'valet' ? 'Your car is ready' : 'Your coat is ready', body: `Ticket ${t.number}. ${t.kind === 'valet' ? 'It is waiting out front.' : 'Pick it up at the coat check.'}`, tag: `claim-${t.id}` }).catch(() => {});
    notifyStaff('claims'); res.json({ ok: true });
  });
  // The guest's side: the link on the ticket shows where things are and has one button to ask for the car.
  const byToken = (token) => { const t = typeof token === 'string' && /^[a-f0-9]{24}$/.test(token) ? db.prepare('SELECT * FROM claim_tickets WHERE token = ?').get(token) : null; if (!t) throw err('Not found', 404); return t; };
  // Only ticket-shaped tokens: other /api/c/<name> pages (e.g. /api/c/marketing in team.js, registered later) must still be reached.
  const ticketOnly = (req, res, next) => next(/^[a-f0-9]{24}$/.test(req.params.token) ? undefined : 'route');
  app.get('/api/c/:token', ticketOnly, publicLimiter, wrap(async (req, res) => {
    const t = byToken(req.params.token);
    res.json({ business: biz(), kind: t.kind, number: t.number, status: t.status, requestedAt: t.requested_at || null, readyAt: t.ready_at || null });
  }));
  app.post('/api/c/:token/request', publicLimiter, wrap(async (req, res) => {
    const t = byToken(req.params.token); if (t.status === 'out') throw err('This ticket is closed', 409);
    if (t.status === 'in') {
      db.prepare("UPDATE claim_tickets SET status = 'requested', requested_at = ? WHERE id = ?").run(nowSql(), t.id);
      pushToUsers(['staff', 'manager', 'owner'], { title: t.kind === 'valet' ? `Bring car #${t.number}` : `Coat #${t.number} requested`, body: t.name ? `${t.name} is ready to go.` : 'The guest is ready to go.', tag: `claim-${t.id}`, url: '/valet' }).catch(() => {});
      notifyStaff('claims');
    }
    res.json({ ok: true, status: t.status === 'in' ? 'requested' : t.status });
  }));
}
