// Round 28: staff birthdays and work anniversaries, equipment downtime that 86s the dishes it feeds,
// quoted versus actual waits, delivery check-in problems (photo, then a supplier credit once agreed),
// missed temperature checks, and photos in lost and found.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS user_dates (user_id INTEGER PRIMARY KEY, birthday TEXT, hired_on TEXT);
  CREATE TABLE IF NOT EXISTS equipment_items (equipment_id INTEGER NOT NULL, item_id INTEGER NOT NULL, PRIMARY KEY (equipment_id, item_id));
  CREATE TABLE IF NOT EXISTS equipment_holds (item_id INTEGER PRIMARY KEY, equipment_id INTEGER NOT NULL, prev_stock INTEGER);
  CREATE TABLE IF NOT EXISTS equipment_downtime (id INTEGER PRIMARY KEY AUTOINCREMENT, equipment_id INTEGER NOT NULL, down_at TEXT NOT NULL DEFAULT (datetime('now')), up_at TEXT,
    note TEXT, fix_note TEXT, cost_cents INTEGER NOT NULL DEFAULT 0, down_by INTEGER, up_by INTEGER);
  CREATE TABLE IF NOT EXISTS wait_quotes (guest_id INTEGER PRIMARY KEY, minutes INTEGER NOT NULL, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS po_issues (id INTEGER PRIMARY KEY AUTOINCREMENT, po_id INTEGER NOT NULL, line_id INTEGER NOT NULL, ingredient_id INTEGER NOT NULL, supplier_id INTEGER,
    kind TEXT NOT NULL, qty REAL NOT NULL, credit_cents INTEGER NOT NULL DEFAULT 0, note TEXT, status TEXT NOT NULL DEFAULT 'open', resolved_note TEXT,
    created_by INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')), resolved_by INTEGER, resolved_at TEXT, credit_id INTEGER);
  CREATE TABLE IF NOT EXISTS po_issue_photos (issue_id INTEGER PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lost_photos (item_id INTEGER PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS temp_overdue_alerts (unit_id INTEGER PRIMARY KEY, last_log_id INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_equipment_downtime ON equipment_downtime(equipment_id, down_at);
  CREATE INDEX IF NOT EXISTS idx_po_issues ON po_issues(status, at);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MD = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const validMD = (md) => { if (!MD.test(md)) return false; const [m, d] = md.split('-').map(Number); return d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]; };
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const r1 = (x) => Math.round(x * 10) / 10;
const minutesBetween = (a, b) => (Date.parse(`${b.replace(' ', 'T')}Z`) - Date.parse(`${a.replace(' ', 'T')}Z`)) / 60000;
const localHour = (sql) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', hourCycle: 'h23' }).format(new Date(`${sql.replace(' ', 'T')}Z`)));
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const IMAGE = z.string().max(700000).regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/, 'That picture could not be read');
const splitImage = (s) => { const [, mime, data] = s.match(/^data:(image\/(?:png|jpeg));base64,(.+)$/); return { mime, data }; };

/** The next time a month-day comes round, on or after `today`. Feb 29 falls on Feb 28 in other years. */
export function nextOccurrence(md, today) {
  let y = Number(today.slice(0, 4));
  for (let i = 0; i < 2; i += 1, y += 1) {
    const d = md === '02-29' && !isLeap(y) ? `${y}-02-28` : `${y}-${md}`;
    if (d >= today) return d;
  }
  return null;
}

/** Birthdays and work anniversaries from today through today + days - 1. */
export function celebrations(today, days) {
  const end = addDays(today, days - 1);
  const rows = db.prepare('SELECT u.id, u.name, d.birthday, d.hired_on FROM users u JOIN user_dates d ON d.user_id = u.id WHERE u.active = 1').all();
  const out = [];
  for (const r of rows) {
    if (r.birthday) { const d = nextOccurrence(r.birthday, today); if (d && d <= end) out.push({ userId: r.id, name: r.name, kind: 'birthday', date: d, inDays: dayDiff(today, d), years: null }); }
    if (r.hired_on) {
      const d = nextOccurrence(r.hired_on.slice(5), today);
      const years = d ? Number(d.slice(0, 4)) - Number(r.hired_on.slice(0, 4)) : 0;
      if (d && d <= end && years >= 1) out.push({ userId: r.id, name: r.name, kind: 'anniversary', date: d, inDays: dayDiff(today, d), years });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.userId - b.userId);
}

export function registerUpkeep({ app, staff, io, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
  const tellManagers = (title, body, url, tag = 'upkeep') => pushToUsers(['manager', 'owner'], { title, body, tag, url }).catch(() => {});

  /* ---------- birthdays and work anniversaries ---------- */
  h.celebrationsToday = () => (getSettings().celebrate_lineup === '0' ? [] : celebrations(localToday(), 1).map((c) => ({ name: c.name, kind: c.kind, years: c.years })));
  staff.get('/celebrations', (req, res) => {
    const n = Number(req.query.days);
    const days = Number.isInteger(n) && n >= 1 && n <= 60 ? n : 14;
    const out = { days, upcoming: celebrations(localToday(), days) };
    if (isMgr(req.user)) out.people = db.prepare('SELECT u.id, u.name, d.birthday, d.hired_on FROM users u LEFT JOIN user_dates d ON d.user_id = u.id WHERE u.active = 1 ORDER BY u.name, u.id').all()
      .map((u) => ({ userId: u.id, name: u.name, birthday: u.birthday || null, hiredOn: u.hired_on || null }));
    res.json(out);
  });
  staff.put('/celebrations/:userId', mgr, (req, res) => {
    const uid = Number(req.params.userId); if (!Number.isInteger(uid) || uid <= 0) throw err('Not found', 404);
    const b = parse(z.object({ birthday: z.string().nullable(), hiredOn: z.string().nullable() }), req.body);
    if (b.birthday !== null && !validMD(b.birthday)) throw err('Pick a real birthday');
    if (b.hiredOn !== null && !validDay(b.hiredOn)) throw err('Pick a real start date');
    if (b.hiredOn !== null && b.hiredOn > localToday()) throw err("That start date hasn't happened yet");
    const u = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(uid); if (!u) throw err('Not found', 404);
    db.prepare('INSERT INTO user_dates (user_id, birthday, hired_on) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET birthday = excluded.birthday, hired_on = excluded.hired_on').run(uid, b.birthday, b.hiredOn);
    audit(req.user, 'staff.dates', u.name, clientIp(req)); notifyStaff('staff');
    res.json({ ok: true });
  });

  /* ---------- equipment downtime ---------- */
  const unit = (id) => { const e = db.prepare('SELECT id, name FROM equipment WHERE id = ? AND active = 1').get(id); if (!e) throw err('Not found', 404); return e; };
  const openDown = (id) => db.prepare('SELECT * FROM equipment_downtime WHERE equipment_id = ? AND up_at IS NULL').get(id);
  const linked = (id) => db.prepare('SELECT m.id, m.name FROM equipment_items x JOIN menu_items m ON m.id = x.item_id WHERE x.equipment_id = ? ORDER BY m.name, m.id').all(id);
  h.equipmentDown = () => db.prepare('SELECT e.id, e.name, d.down_at FROM equipment_downtime d JOIN equipment e ON e.id = d.equipment_id WHERE d.up_at IS NULL ORDER BY d.down_at, e.id').all()
    .map((x) => ({ id: x.id, name: x.name, since: x.down_at }));
  staff.get('/equipment-down', (req, res) => {
    const now = nowSql();
    res.json(h.equipmentDown().map((x) => ({ ...x, minutes: Math.max(0, Math.round(minutesBetween(x.since, now))), items: linked(x.id) })));
  });
  staff.get('/equipment/:id/downtime', (req, res) => {
    const e = unit(idParam(req)); const d = openDown(e.id); const now = nowSql();
    const hist = db.prepare('SELECT d.*, a.name down_name, b.name up_name FROM equipment_downtime d LEFT JOIN users a ON a.id = d.down_by LEFT JOIN users b ON b.id = d.up_by WHERE d.equipment_id = ? ORDER BY d.down_at DESC, d.id DESC LIMIT 50').all(e.id)
      .map((x) => ({ id: x.id, downAt: x.down_at, upAt: x.up_at, minutes: Math.max(0, Math.round(minutesBetween(x.down_at, x.up_at || now))), note: x.note || '', fixNote: x.fix_note || '', costCents: x.cost_cents, downBy: x.down_name || null, upBy: x.up_name || null }));
    const since = new Date(Date.now() - 90 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const recent = hist.filter((x) => x.downAt >= since);
    res.json({ id: e.id, name: e.name, down: Boolean(d), since: d ? d.down_at : null, items: linked(e.id), history: hist,
      last90: { count: recent.length, minutes: recent.reduce((a, x) => a + x.minutes, 0), costCents: recent.reduce((a, x) => a + x.costCents, 0) } });
  });
  staff.put('/equipment/:id/items', mgr, (req, res) => {
    const e = unit(idParam(req));
    const { itemIds } = parse(z.object({ itemIds: z.array(z.number().int().positive()).max(100) }), req.body);
    db.transaction(() => {
      db.prepare('DELETE FROM equipment_items WHERE equipment_id = ?').run(e.id);
      const ins = db.prepare('INSERT INTO equipment_items (equipment_id, item_id) SELECT ?, id FROM menu_items WHERE id = ? ON CONFLICT DO NOTHING');
      for (const i of itemIds) ins.run(e.id, i);
    })();
    audit(req.user, 'equipment.items', e.name, clientIp(req)); notifyStaff('equipment');
    res.json({ ok: true, items: linked(e.id) });
  });
  staff.post('/equipment/:id/down', (req, res) => {
    const e = unit(idParam(req));
    const b = parse(z.object({ note: z.string().trim().max(300).optional() }), req.body);
    if (openDown(e.id)) throw err('Already marked out of service', 409);
    const out = [];
    db.transaction(() => {
      db.prepare('INSERT INTO equipment_downtime (equipment_id, note, down_by) VALUES (?,?,?)').run(e.id, b.note || null, req.user.id);
      db.prepare("INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, user_id) VALUES (?, 'issue', ?, 0, 'open', ?)").run(e.id, `Out of service${b.note ? `: ${b.note}` : ''}`, req.user.id);
      for (const m of db.prepare('SELECT m.id, m.name, m.stock FROM equipment_items x JOIN menu_items m ON m.id = x.item_id WHERE x.equipment_id = ? ORDER BY m.name, m.id').all(e.id)) {
        if (db.prepare('SELECT 1 FROM equipment_holds WHERE item_id = ?').get(m.id)) continue;
        db.prepare('INSERT INTO equipment_holds (item_id, equipment_id, prev_stock) VALUES (?,?,?)').run(m.id, e.id, m.stock);
        db.prepare('UPDATE menu_items SET stock = 0 WHERE id = ?').run(m.id);
        out.push(m.name);
      }
    })();
    tellManagers(`${getSettings().business_name}: ${e.name} is down`, `${req.user.name.split(' ')[0]} marked it out of service${b.note ? `: ${b.note}` : ''}.${out.length ? ` 86'd: ${out.join(', ')}.` : ''}`, '/equipment', `eqdown-${e.id}`);
    audit(req.user, 'equipment.down', e.name, clientIp(req)); notifyStaff('equipment'); notifyStaff('menu');
    res.json({ ok: true, eightySixed: out });
  });
  staff.post('/equipment/:id/up', (req, res) => {
    const e = unit(idParam(req));
    const b = parse(z.object({ fixNote: z.string().trim().max(300).optional(), costCents: z.number().int().min(0).max(10_000_000).default(0) }), req.body);
    const d = openDown(e.id); if (!d) throw err("It isn't marked out of service", 409);
    const cost = isMgr(req.user) ? b.costCents : 0;
    const now = nowSql(); const restored = [];
    db.transaction(() => {
      db.prepare('UPDATE equipment_downtime SET up_at = ?, fix_note = ?, cost_cents = ?, up_by = ? WHERE id = ?').run(now, b.fixNote || null, cost, req.user.id, d.id);
      db.prepare("INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, user_id) VALUES (?, 'repair', ?, ?, 'done', ?)").run(e.id, `Back in service${b.fixNote ? `: ${b.fixNote}` : ''}`, cost, req.user.id);
      db.prepare("UPDATE equipment_events SET status = 'done' WHERE equipment_id = ? AND status = 'open'").run(e.id);
      for (const hold of db.prepare('SELECT x.item_id, x.prev_stock, m.name, m.stock FROM equipment_holds x JOIN menu_items m ON m.id = x.item_id WHERE x.equipment_id = ? ORDER BY m.name, m.id').all(e.id)) {
        // still needed by another unit that is down: hand the hold over instead of putting it back
        const other = db.prepare('SELECT x.equipment_id FROM equipment_items x JOIN equipment_downtime d ON d.equipment_id = x.equipment_id AND d.up_at IS NULL WHERE x.item_id = ? AND x.equipment_id <> ? ORDER BY x.equipment_id LIMIT 1').get(hold.item_id, e.id);
        if (other) { db.prepare('UPDATE equipment_holds SET equipment_id = ? WHERE item_id = ?').run(other.equipment_id, hold.item_id); continue; }
        db.prepare('DELETE FROM equipment_holds WHERE item_id = ?').run(hold.item_id);
        if (hold.stock === 0) { db.prepare('UPDATE menu_items SET stock = ? WHERE id = ?').run(hold.prev_stock, hold.item_id); restored.push(hold.name); }
      }
    })();
    const minutes = Math.max(0, Math.round(minutesBetween(d.down_at, now)));
    audit(req.user, 'equipment.up', `${e.name} after ${minutes} min`, clientIp(req)); notifyStaff('equipment'); notifyStaff('menu');
    res.json({ ok: true, minutes, restored });
  });

  /* ---------- quoted versus actual waits ---------- */
  staff.post('/guests/:id/quote', (req, res) => {
    const id = idParam(req);
    const { minutes } = parse(z.object({ minutes: z.number().int().min(0).max(240) }), req.body);
    const g = db.prepare("SELECT id, status, kind FROM guests WHERE id = ? AND kind = 'table'").get(id); if (!g) throw err('Not found', 404);
    if (!['waiting', 'buzzed', 'acknowledged'].includes(g.status)) throw err('This party has already been seated', 409);
    db.prepare('INSERT INTO wait_quotes (guest_id, minutes, user_id) VALUES (?,?,?) ON CONFLICT(guest_id) DO UPDATE SET minutes = excluded.minutes, user_id = excluded.user_id, at = excluded.at').run(id, minutes, req.user.id);
    res.json({ ok: true });
  });
  const stats = (rows) => {
    const n = rows.length; if (!n) return { parties: 0, avgQuoted: 0, avgActual: 0, avgOverBy: 0, withinPct: 0, longerPct: 0, shorterPct: 0 };
    const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
    return { parties: n, avgQuoted: r1(sum((r) => r.quoted) / n), avgActual: r1(sum((r) => r.actual) / n), avgOverBy: r1(sum((r) => r.actual - r.quoted) / n),
      withinPct: Math.round((rows.filter((r) => Math.abs(r.actual - r.quoted) <= 5).length * 100) / n),
      longerPct: Math.round((rows.filter((r) => r.actual - r.quoted > 5).length * 100) / n),
      shorterPct: Math.round((rows.filter((r) => r.quoted - r.actual > 5).length * 100) / n) };
  };
  staff.get('/wait-accuracy', mgr, (req, res) => {
    const n = Number(req.query.days);
    const days = Number.isInteger(n) && n >= 1 && n <= 180 ? n : 30;
    const { start } = dayBounds(addDays(localToday(), -(days - 1)));
    const rows = db.prepare(`SELECT g.id, g.name, g.party_size, g.created_at, g.seated_at, q.minutes, q.user_id, u.name host FROM wait_quotes q JOIN guests g ON g.id = q.guest_id LEFT JOIN users u ON u.id = q.user_id
      WHERE g.seated_at IS NOT NULL AND g.created_at >= ? ORDER BY g.seated_at DESC, g.id DESC`).all(start)
      .map((g) => ({ guestId: g.id, name: g.name, partySize: g.party_size, quoted: g.minutes, actual: r1(Math.max(0, minutesBetween(g.created_at, g.seated_at))), userId: g.user_id, host: g.host || null, at: g.seated_at, hour: localHour(g.created_at) }));
    const group = (key, label) => { const m = new Map(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return [...m.entries()].map(([k, list]) => ({ ...label(k, list), ...stats(list) })); };
    const size = (p) => (p <= 2 ? '1-2' : p <= 4 ? '3-4' : p <= 6 ? '5-6' : '7+');
    res.json({ days, overall: stats(rows),
      byHost: group((r) => r.userId ?? 0, (k, l) => ({ userId: k || null, name: l[0].host || 'Unknown' })).sort((a, b) => b.parties - a.parties || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      bySize: ['1-2', '3-4', '5-6', '7+'].map((s) => ({ size: s, ...stats(rows.filter((r) => size(r.partySize) === s)) })).filter((x) => x.parties > 0),
      byHour: group((r) => r.hour, (k) => ({ hour: k })).sort((a, b) => a.hour - b.hour).map(({ hour, parties, avgOverBy }) => ({ hour, parties, avgOverBy })),
      recent: rows.slice(0, 20).map(({ hour, userId, ...r }) => r) });
  });

  /* ---------- delivery check-in problems and supplier credits ---------- */
  const issueView = (x) => ({ id: x.id, poId: x.po_id, supplier: x.supplier_id ? { id: x.supplier_id, name: x.supplier_name || '', email: x.supplier_email || '' } : null, ingredient: x.ing_name, unit: x.ing_unit,
    kind: x.kind, qty: x.qty, creditCents: x.credit_cents, note: x.note || '', status: x.status, resolvedNote: x.resolved_note || '', photo: Boolean(x.has_photo), at: x.at, resolvedAt: x.resolved_at || null, by: x.by_name || null, creditId: x.credit_id || null });
  const issueSql = `SELECT i.*, s.name supplier_name, s.email supplier_email, g.name ing_name, g.unit ing_unit, u.name by_name, (SELECT 1 FROM po_issue_photos p WHERE p.issue_id = i.id) has_photo
    FROM po_issues i LEFT JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN ingredients g ON g.id = i.ingredient_id LEFT JOIN users u ON u.id = i.created_by`;
  staff.get('/purchase-orders/:id/issues', mgr, (req, res) => {
    const po = db.prepare('SELECT id FROM purchase_orders WHERE id = ?').get(idParam(req)); if (!po) throw err('Not found', 404);
    res.json(db.prepare(`${issueSql} WHERE i.po_id = ? ORDER BY i.id`).all(po.id).map(issueView));
  });
  staff.post('/purchase-orders/:id/issues', mgr, (req, res) => {
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(idParam(req)); if (!po) throw err('Not found', 404);
    if (po.status === 'cancelled') throw err('This order was cancelled', 409);
    const b = parse(z.object({ lineId: z.number().int().positive(), kind: z.enum(['short', 'damaged', 'wrong', 'quality']), qty: z.number().min(0.01).max(1e6), note: z.string().trim().max(300).optional(), photo: IMAGE.optional() }), req.body);
    const line = db.prepare('SELECT * FROM po_lines WHERE id = ? AND po_id = ?').get(b.lineId, po.id); if (!line) throw err('That item is not on this order', 404);
    const credit = Math.round(b.qty * (line.cost_cents || 0));
    const id = Number(db.prepare('INSERT INTO po_issues (po_id, line_id, ingredient_id, supplier_id, kind, qty, credit_cents, note, created_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(po.id, line.id, line.ingredient_id, po.supplier_id || null, b.kind, b.qty, credit, b.note || null, req.user.id).lastInsertRowid);
    if (b.photo) { const p = splitImage(b.photo); db.prepare('INSERT INTO po_issue_photos (issue_id, mime, data) VALUES (?,?,?)').run(id, p.mime, p.data); }
    audit(req.user, 'po.issue', `PO ${po.id}: ${b.kind} ${b.qty}`, clientIp(req)); notifyStaff('purchasing');
    res.json({ ok: true, id, creditCents: credit });
  });
  staff.get('/delivery-issues', mgr, (req, res) => {
    const all = req.query.status === 'all';
    const list = db.prepare(`${issueSql}${all ? '' : " WHERE i.status = 'open'"} ORDER BY i.at DESC, i.id DESC LIMIT 300`).all().map(issueView);
    const open = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(credit_cents),0) c FROM po_issues WHERE status = 'open'").get();
    const since = new Date(Date.now() - 90 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const got = db.prepare("SELECT COALESCE(SUM(credit_cents),0) c FROM po_issues WHERE status = 'credited' AND resolved_at >= ?").get(since).c;
    res.json({ list, totals: { openCount: open.n, openCents: open.c, creditedCents90: got } });
  });
  staff.post('/delivery-issues/:id/resolve', mgr, (req, res) => {
    const i = db.prepare('SELECT * FROM po_issues WHERE id = ?').get(idParam(req)); if (!i) throw err('Not found', 404);
    if (i.status !== 'open') throw err('This one is already settled', 409);
    const b = parse(z.object({ status: z.enum(['credited', 'declined']), note: z.string().trim().max(300).optional(), creditCents: z.number().int().min(0).max(10_000_000).optional() }), req.body);
    const credit = b.status === 'credited' ? (b.creditCents ?? i.credit_cents) : i.credit_cents;
    let creditId = null;
    db.transaction(() => {
      // a credit the supplier agreed to becomes a supplier credit, ready to take off their next bill
      if (b.status === 'credited' && credit > 0 && i.supplier_id) {
        const g = db.prepare('SELECT name FROM ingredients WHERE id = ?').get(i.ingredient_id);
        creditId = Number(db.prepare('INSERT INTO supplier_credits (supplier_id, po_id, amount_cents, reason, items, created_by) VALUES (?,?,?,?,?,?)')
          .run(i.supplier_id, i.po_id, credit, i.kind === 'wrong' ? 'wrong item' : i.kind, JSON.stringify([{ name: (g?.name || '').slice(0, 60), qty: i.qty, ...(i.note ? { note: i.note.slice(0, 80) } : {}) }]), req.user.id).lastInsertRowid);
      }
      db.prepare('UPDATE po_issues SET status = ?, resolved_note = ?, credit_cents = ?, resolved_by = ?, resolved_at = ?, credit_id = ? WHERE id = ?').run(b.status, b.note || null, credit, req.user.id, nowSql(), creditId, i.id);
    })();
    audit(req.user, `po.issue.${b.status}`, `#${i.id}`, clientIp(req)); notifyStaff('purchasing'); if (creditId) notifyStaff('bills');
    res.json({ ok: true, creditId });
  });
  staff.get('/delivery-issues/:id/photo', mgr, (req, res) => {
    const p = db.prepare('SELECT mime, data FROM po_issue_photos WHERE issue_id = ?').get(idParam(req)); if (!p) throw err('Not found', 404);
    res.set('Content-Type', p.mime).set('Cache-Control', 'private, max-age=60').send(Buffer.from(p.data, 'base64'));
  });

  /* ---------- the guest card on the floor ---------- */
  staff.get('/tables/:id/guest', (req, res) => {
    const t = db.prepare('SELECT t.id, t.guest_id, g.customer_id FROM tables t LEFT JOIN guests g ON g.id = t.guest_id WHERE t.id = ?').get(idParam(req)); if (!t) throw err('Not found', 404);
    res.json({ guestId: t.guest_id || null, customerId: t.customer_id || null });
  });

  /* ---------- photos in lost and found ---------- */
  staff.get('/office/lost-photos', (req, res) => res.json(db.prepare('SELECT item_id FROM lost_photos ORDER BY item_id').all().map((x) => x.item_id)));
  staff.put('/office/lost/:id/photo', (req, res) => {
    const l = db.prepare('SELECT id, description FROM lost_items WHERE id = ?').get(idParam(req)); if (!l) throw err('Not found', 404);
    const { image } = parse(z.object({ image: IMAGE }), req.body); const p = splitImage(image);
    db.prepare('INSERT INTO lost_photos (item_id, mime, data) VALUES (?,?,?) ON CONFLICT(item_id) DO UPDATE SET mime = excluded.mime, data = excluded.data').run(l.id, p.mime, p.data);
    audit(req.user, 'lost.photo', l.description, clientIp(req)); notifyStaff('office');
    res.json({ ok: true });
  });
  staff.delete('/office/lost/:id/photo', (req, res) => {
    const r = db.prepare('DELETE FROM lost_photos WHERE item_id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404);
    notifyStaff('office'); res.json({ ok: true });
  });
  staff.get('/office/lost/:id/photo', (req, res) => {
    const p = db.prepare('SELECT mime, data FROM lost_photos WHERE item_id = ?').get(idParam(req)); if (!p) throw err('Not found', 404);
    res.set('Content-Type', p.mime).set('Cache-Control', 'private, max-age=60').send(Buffer.from(p.data, 'base64'));
  });

  /* ---------- missed temperature checks ---------- */
  const overdueTemps = () => {
    const hrs = Number(getSettings().temp_check_hours) || 0; if (!hrs) return [];
    const now = nowSql();
    return db.prepare('SELECT u.id, u.name, (SELECT l.id FROM temp_logs l WHERE l.unit_id = u.id ORDER BY l.id DESC LIMIT 1) last_id, (SELECT l.at FROM temp_logs l WHERE l.unit_id = u.id ORDER BY l.id DESC LIMIT 1) last_at FROM temp_units u WHERE u.active = 1 ORDER BY u.id').all()
      .map((u) => ({ unitId: u.id, name: u.name, lastId: u.last_id || 0, lastAt: u.last_at || null, hoursSince: u.last_at ? r1(minutesBetween(u.last_at, now) / 60) : null }))
      .filter((u) => u.hoursSince === null || u.hoursSince >= hrs);
  };
  staff.get('/temps/overdue', (req, res) => res.json({ everyHours: Number(getSettings().temp_check_hours) || 0, overdue: overdueTemps().map(({ lastId, ...u }) => u) }));
  h.tempOverdueSweep = async () => {
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
    if (hm < '07:00' || hm > '23:00') return;
    for (const u of overdueTemps()) {
      const a = db.prepare('SELECT last_log_id FROM temp_overdue_alerts WHERE unit_id = ?').get(u.unitId);
      if (a && a.last_log_id === u.lastId) continue; // already told them about this gap
      db.prepare('INSERT INTO temp_overdue_alerts (unit_id, last_log_id) VALUES (?,?) ON CONFLICT(unit_id) DO UPDATE SET last_log_id = excluded.last_log_id').run(u.unitId, u.lastId);
      await tellManagers(`${getSettings().business_name}: temperature check missed`, `${u.name} ${u.lastAt ? `hasn't been checked for ${u.hoursSince} hours` : 'has never been checked'}.`, '/checklists', `tempdue-${u.unitId}`);
    }
  };
  every('temp overdue', 15 * 60_000, () => forEachLocation(() => h.tempOverdueSweep()));
}
