// Round 37 (menulife): seasonal menu dates, the first 30 days of a new dish, health inspection results, dormant gift
// card balances, and dessert / drink / side attach rate by server.
import { z } from 'zod';
import { db, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS menu_seasons (item_id INTEGER PRIMARY KEY, start_md TEXT NOT NULL, end_md TEXT NOT NULL, applied TEXT, changed_at TEXT);
  CREATE TABLE IF NOT EXISTS dish_launches (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL UNIQUE, launched_on TEXT NOT NULL, tasting_id INTEGER, target_cost_pct REAL,
    note TEXT NOT NULL DEFAULT '', created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS health_inspections (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, agency TEXT NOT NULL, inspector TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'routine',
    score REAL, grade TEXT NOT NULL DEFAULT '', result TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', reinspect_due TEXT, created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS health_violations (id INTEGER PRIMARY KEY AUTOINCREMENT, inspection_id INTEGER NOT NULL, code TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
    critical INTEGER NOT NULL DEFAULT 0, fix_by TEXT, fixed_at TEXT, fixed_by INTEGER, fix_note TEXT NOT NULL DEFAULT '');
  CREATE INDEX IF NOT EXISTS idx_inspection_violations ON health_violations(inspection_id, id);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const dayField = (msg) => z.string().refine(validDay, msg);
const r1 = (x) => Math.round(x * 10) / 10;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const MD = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const validMd = (s) => MD.test(s) && validDay(`2024-${s}`);
const inSeason = (md, a, b) => (a <= b ? md >= a && md <= b : md >= a || md <= b);
const rangeQ = (q, days) => {
  const today = localToday();
  const to = validDay(q.to) && q.to <= today ? q.to : today;
  let from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -(days - 1));
  if (from < addDays(to, -365)) from = addDays(to, -365);
  return { from, to, start: dayBounds(from).start, end: dayBounds(to).end };
};

export function registerMenuLife({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');

  /* ================= seasonal menu ================= */
  /** Turns seasonal dishes on when their season starts and off when it ends; only acts when the season state changes. */
  h.seasonSweep = () => {
    const md = localToday().slice(5); let changed = 0;
    for (const s of db.prepare('SELECT s.*, m.stock FROM menu_seasons s JOIN menu_items m ON m.id = s.item_id').all()) {
      const want = inSeason(md, s.start_md, s.end_md) ? 'on' : 'off';
      if (s.applied === want) continue;
      db.prepare('UPDATE menu_items SET active = ? WHERE id = ?').run(want === 'on' && (s.stock === null || s.stock > 0) ? 1 : 0, s.item_id);
      db.prepare('UPDATE menu_seasons SET applied = ?, changed_at = ? WHERE item_id = ?').run(want, nowSql(), s.item_id);
      audit(null, want === 'on' ? 'menu.season_on' : 'menu.season_off', `item ${s.item_id}`, null); changed += 1;
    }
    if (changed) notifyStaff('menu');
    return changed;
  };
  every('season sweep', 10 * 60 * 1000, () => forEachLocation(() => h.seasonSweep()).catch(() => {}));
  const nextChange = (s, today) => {
    const now = inSeason(today.slice(5), s.start_md, s.end_md);
    for (let i = 1; i <= 366; i += 1) { const d = addDays(today, i); if (inSeason(d.slice(5), s.start_md, s.end_md) !== now) return d; }
    return null;
  };
  staff.get('/menu-seasons', mgr, (req, res) => {
    const today = localToday();
    res.json(db.prepare('SELECT s.*, m.name, m.category, m.active FROM menu_seasons s JOIN menu_items m ON m.id = s.item_id ORDER BY s.start_md, m.name, s.item_id').all().map((s) => ({
      itemId: s.item_id, name: s.name, category: s.category, start: s.start_md, end: s.end_md, inSeason: inSeason(today.slice(5), s.start_md, s.end_md), active: Boolean(s.active), nextChange: nextChange(s, today), changedAt: s.changed_at })));
  });
  staff.put('/menu-seasons/:itemId', mgr, (req, res) => {
    const m = db.prepare('SELECT id, name FROM menu_items WHERE id = ?').get(Number(req.params.itemId)); if (!m) throw err('Not found', 404);
    const b = parse(z.object({ start: z.string().refine(validMd, 'Pick a start like 10-01'), end: z.string().refine(validMd, 'Pick an end like 11-30') }), req.body);
    if (b.start === b.end) throw err('The season has to be longer than one day');
    db.prepare('INSERT INTO menu_seasons (item_id, start_md, end_md) VALUES (?,?,?) ON CONFLICT(item_id) DO UPDATE SET start_md = excluded.start_md, end_md = excluded.end_md, applied = NULL').run(m.id, b.start, b.end);
    audit(req.user, 'menu.season', `${m.name} ${b.start}..${b.end}`, clientIp(req)); h.seasonSweep(); notifyStaff('menu'); res.json({ ok: true });
  });
  staff.delete('/menu-seasons/:itemId', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM menu_seasons WHERE item_id = ?').run(Number(req.params.itemId)); if (!r.changes) throw err('Not found', 404);
    audit(req.user, 'menu.season_clear', `item ${req.params.itemId}`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });

  /* ================= new dish: the first 30 days ================= */
  const launchView = (l, today) => {
    const end = addDays(l.launched_on, 29); const to = end < today ? end : today;
    const days = Math.max(0, daysBetween(l.launched_on, to) + 1);
    const m = db.prepare('SELECT id, name, category, price_cents, active FROM menu_items WHERE id = ?').get(l.item_id) || { name: '(removed)', category: '', price_cents: 0, active: 0 };
    if (!days) return { id: l.id, itemId: l.item_id, name: m.name, category: m.category, launchedOn: l.launched_on, daysIn: 0, done: false, note: l.note, tastingId: l.tasting_id, targetCostPct: l.target_cost_pct, units: 0, salesCents: 0, perDay: 0, categoryPerDay: null, rank: null, of: null, remakes: 0, remakePct: null, costPct: null, weeks: [] };
    const { start } = dayBounds(l.launched_on); const fin = dayBounds(to).end;
    const sold = db.prepare(`SELECT oi.item_id, SUM(oi.qty) q, SUM(oi.qty * oi.price_cents) c FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.status <> 'void' AND o.paid_at IS NOT NULL AND o.created_at >= ? AND o.created_at < ? AND oi.price_cents > 0 GROUP BY oi.item_id`).all(start, fin);
    const mine = sold.find((s) => s.item_id === l.item_id) || { q: 0, c: 0 };
    const peers = db.prepare('SELECT id FROM menu_items WHERE category = ? AND active = 1 AND id <> ?').all(m.category, l.item_id).map((x) => x.id);
    const peerQ = peers.map((id) => sold.find((s) => s.item_id === id)?.q || 0);
    const all = [...peerQ, mine.q].sort((a, b) => b - a);
    const remakes = db.prepare("SELECT COALESCE(SUM(oi.qty),0) n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND oi.note LIKE 'REMAKE:%' AND o.created_at >= ? AND o.created_at < ?").get(l.item_id, start, fin).n;
    const cost = db.prepare('SELECT SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?').get(l.item_id).c;
    const weeks = [];
    for (let w = 0; w * 7 < days; w += 1) {
      const a = addDays(l.launched_on, w * 7); const b = addDays(a, 6) < to ? addDays(a, 6) : to;
      const q = db.prepare(`SELECT COALESCE(SUM(oi.qty),0) q FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.item_id = ? AND oi.price_cents > 0 AND o.status <> 'void' AND o.paid_at IS NOT NULL AND o.created_at >= ? AND o.created_at < ?`)
        .get(l.item_id, dayBounds(a).start, dayBounds(b).end).q;
      weeks.push({ from: a, to: b, units: q });
    }
    return { id: l.id, itemId: l.item_id, name: m.name, category: m.category, launchedOn: l.launched_on, daysIn: days, done: end < today, note: l.note, tastingId: l.tasting_id, targetCostPct: l.target_cost_pct,
      units: mine.q, salesCents: mine.c, perDay: r1(mine.q / days), categoryPerDay: peers.length ? r1(peerQ.reduce((a, x) => a + x, 0) / peers.length / days) : null,
      rank: all.indexOf(mine.q) + 1, of: all.length, remakes, remakePct: mine.q ? r1((remakes * 100) / mine.q) : null,
      costPct: cost !== null && m.price_cents ? r1((cost * 100) / m.price_cents) : null, weeks };
  };
  staff.get('/dish-launches', mgr, (req, res) => {
    const today = localToday();
    res.json(db.prepare('SELECT * FROM dish_launches ORDER BY launched_on DESC, id DESC').all().map((l) => launchView(l, today)));
  });
  staff.post('/dish-launches', mgr, (req, res) => {
    const b = parse(z.object({ itemId: z.number().int(), launchedOn: dayField('Pick a valid launch date'), tastingId: z.number().int().nullable().default(null),
      targetCostPct: z.number().min(1).max(100).nullable().default(null), note: z.string().trim().max(200).default('') }), req.body);
    const m = db.prepare('SELECT id, name FROM menu_items WHERE id = ?').get(b.itemId); if (!m) throw err('Pick a dish');
    if (b.launchedOn > localToday()) throw err('That date is in the future');
    if (b.tastingId && !db.prepare('SELECT 1 FROM tastings WHERE id = ?').get(b.tastingId)) throw err('Pick a tasting');
    if (db.prepare('SELECT 1 FROM dish_launches WHERE item_id = ?').get(m.id)) throw err('That dish is already being tracked', 409);
    const id = db.prepare('INSERT INTO dish_launches (item_id, launched_on, tasting_id, target_cost_pct, note, created_by, at) VALUES (?,?,?,?,?,?,?)').run(m.id, b.launchedOn, b.tastingId, b.targetCostPct, b.note, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'dish.launch', `${m.name} ${b.launchedOn}`, clientIp(req)); notifyStaff('menu'); res.json({ id });
  });
  staff.delete('/dish-launches/:id', mgr, (req, res) => {
    const r = db.prepare('DELETE FROM dish_launches WHERE id = ?').run(idParam(req)); if (!r.changes) throw err('Not found', 404);
    notifyStaff('menu'); res.json({ ok: true });
  });

  /* ================= health inspection results ================= */
  const vSchema = z.object({ code: z.string().trim().max(20).default(''), description: z.string().trim().min(1, 'Describe the violation').max(300), critical: z.boolean().default(false), fixBy: dayField('Pick a valid fix-by date').nullable().default(null) });
  const inspSchema = z.object({ day: dayField('Pick a valid inspection date'), agency: z.string().trim().min(1, 'Name the agency').max(80), inspector: z.string().trim().max(60).default(''),
    kind: z.enum(['routine', 'follow_up', 'complaint', 'opening']).default('routine'), score: z.number().min(0).max(1000).nullable().default(null), grade: z.string().trim().max(10).default(''),
    result: z.enum(['pass', 'conditional', 'fail']), notes: z.string().trim().max(1000).default(''), reinspectDue: dayField('Pick a valid re-inspection date').nullable().default(null),
    violations: z.array(vSchema).max(60).default([]) });
  staff.get('/inspections', mgr, (req, res) => {
    const today = localToday();
    const list = db.prepare('SELECT i.*, u.name created_by_name FROM health_inspections i LEFT JOIN users u ON u.id = i.created_by ORDER BY i.day DESC, i.id DESC LIMIT 60').all();
    const vio = db.prepare('SELECT v.*, u.name fixed_by_name FROM health_violations v LEFT JOIN users u ON u.id = v.fixed_by WHERE v.inspection_id = ? ORDER BY v.critical DESC, v.id');
    const out = list.map((i) => { const v = vio.all(i.id); return { ...i, violations: v.map((x) => ({ ...x, critical: Boolean(x.critical), overdue: !x.fixed_at && Boolean(x.fix_by) && x.fix_by < today })), open: v.filter((x) => !x.fixed_at).length, critical: v.filter((x) => x.critical).length }; });
    const open = out.flatMap((i) => i.violations.filter((v) => !v.fixed_at));
    const due = out.map((i) => i.reinspect_due).filter((d) => d && d >= today).sort()[0] || null;
    // repeat violations: the same code cited on two or more inspections
    const codes = new Map(); for (const i of out) for (const v of i.violations) if (v.code) { const s = codes.get(v.code) || new Set(); s.add(i.id); codes.set(v.code, s); }
    res.json({ inspections: out, openViolations: open.length, overdueFixes: open.filter((v) => v.overdue).length, nextReinspect: due, lastScore: out.find((i) => i.score !== null)?.score ?? null,
      repeats: [...codes.entries()].filter(([, s]) => s.size > 1).map(([code, s]) => ({ code, times: s.size })).sort((a, b) => b.times - a.times || cmp(a.code, b.code)) });
  });
  staff.post('/inspections', mgr, (req, res) => {
    const b = parse(inspSchema, req.body);
    if (b.day > localToday()) throw err('That date is in the future');
    if (b.reinspectDue && b.reinspectDue <= b.day) throw err('The re-inspection must be after the inspection');
    const id = db.transaction(() => {
      const iid = db.prepare('INSERT INTO health_inspections (day, agency, inspector, kind, score, grade, result, notes, reinspect_due, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(b.day, b.agency, b.inspector, b.kind, b.score, b.grade, b.result, b.notes, b.reinspectDue, req.user.id, nowSql()).lastInsertRowid;
      for (const v of b.violations) db.prepare('INSERT INTO health_violations (inspection_id, code, description, critical, fix_by) VALUES (?,?,?,?,?)').run(iid, v.code, v.description, v.critical ? 1 : 0, v.fixBy);
      return iid;
    })();
    audit(req.user, 'inspection.add', `${b.day} ${b.agency} ${b.result}${b.score !== null ? ` ${b.score}` : ''}`, clientIp(req)); notifyStaff('inspections'); res.json({ id });
  });
  staff.post('/inspections/:id/violations', mgr, (req, res) => {
    const i = db.prepare('SELECT id FROM health_inspections WHERE id = ?').get(idParam(req)); if (!i) throw err('Not found', 404);
    const v = parse(vSchema, req.body);
    const id = db.prepare('INSERT INTO health_violations (inspection_id, code, description, critical, fix_by) VALUES (?,?,?,?,?)').run(i.id, v.code, v.description, v.critical ? 1 : 0, v.fixBy).lastInsertRowid;
    notifyStaff('inspections'); res.json({ id });
  });
  staff.post('/inspection-violations/:id/fix', mgr, (req, res) => {
    const v = db.prepare('SELECT * FROM health_violations WHERE id = ?').get(idParam(req)); if (!v) throw err('Not found', 404);
    if (v.fixed_at) throw err('Already fixed', 409);
    const b = parse(z.object({ note: z.string().trim().min(1, 'Say what was done').max(300) }), req.body);
    db.prepare('UPDATE health_violations SET fixed_at = ?, fixed_by = ?, fix_note = ? WHERE id = ?').run(nowSql(), req.user.id, b.note, v.id);
    audit(req.user, 'inspection.fix', `${v.code || '#' + v.id}: ${b.note}`, clientIp(req)); notifyStaff('inspections'); res.json({ ok: true });
  });
  staff.delete('/inspections/:id', mgr, (req, res) => {
    const i = db.prepare('SELECT * FROM health_inspections WHERE id = ?').get(idParam(req)); if (!i) throw err('Not found', 404);
    db.transaction(() => { db.prepare('DELETE FROM health_violations WHERE inspection_id = ?').run(i.id); db.prepare('DELETE FROM health_inspections WHERE id = ?').run(i.id); })();
    audit(req.user, 'inspection.delete', `${i.day} ${i.agency}`, clientIp(req)); notifyStaff('inspections'); res.json({ ok: true });
  });

  /* ================= dormant gift cards ================= */
  staff.get('/gift-cards/dormant', mgr, (req, res) => {
    const n = Number(req.query.days); const days = Number.isInteger(n) && n >= 30 && n <= 3650 ? n : 365;
    const today = localToday();
    const cards = db.prepare(`SELECT c.id, c.code, c.initial_cents, c.balance_cents, c.name, c.created_at, MAX(COALESCE((SELECT MAX(t.at) FROM gift_txns t WHERE t.card_id = c.id), c.created_at), c.created_at) last_at
      FROM gift_cards c WHERE c.status = 'active' AND c.balance_cents > 0`).all();
    const rows = cards.map((c) => ({ ...c, idleDays: Math.max(0, daysBetween(c.last_at.slice(0, 10), today)) }));
    const BUCKETS = [[0, 180, 'Used in the last 6 months'], [181, 365, '6 to 12 months'], [366, 730, '1 to 2 years'], [731, 1e9, 'Over 2 years']];
    const buckets = BUCKETS.map(([a, b, label]) => { const xs = rows.filter((r) => r.idleDays >= a && r.idleDays <= b); return { label, cards: xs.length, balanceCents: xs.reduce((s, r) => s + r.balance_cents, 0) }; });
    const dormant = rows.filter((r) => r.idleDays >= days).sort((a, b) => b.idleDays - a.idleDays || b.balance_cents - a.balance_cents || a.id - b.id)
      .map((r) => ({ id: r.id, code: `•••• ${r.code.slice(-4)}`, name: r.name, initialCents: r.initial_cents, balanceCents: r.balance_cents, issued: r.created_at, lastUsed: r.last_at, idleDays: r.idleDays }));
    res.json({ days, outstandingCents: rows.reduce((s, r) => s + r.balance_cents, 0), cards: rows.length, dormantCents: dormant.reduce((s, r) => s + r.balanceCents, 0), buckets, dormant: dormant.slice(0, 200) });
  });

  /* ================= attach rate by server ================= */
  staff.get('/attach-rate', mgr, (req, res) => {
    const r = rangeQ(req.query, 28);
    const lines = db.prepare(`SELECT o.id order_id, o.created_by, u.name, m.category FROM orders o JOIN users u ON u.id = o.created_by JOIN order_items oi ON oi.order_id = o.id JOIN menu_items m ON m.id = oi.item_id
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.created_at >= ? AND o.created_at < ? AND oi.price_cents > 0`).all(r.start, r.end);
    const checks = new Map(); // order -> {uid, name, cats:Set}
    for (const l of lines) { const c = checks.get(l.order_id) || { uid: l.created_by, name: l.name, cats: new Set() }; c.cats.add(l.category); checks.set(l.order_id, c); }
    const catCount = new Map(); for (const c of checks.values()) for (const k of c.cats) catCount.set(k, (catCount.get(k) || 0) + 1);
    const total = checks.size;
    const categories = [...catCount.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).map(([name, n]) => ({ name, checks: n, pct: total ? r1((n * 100) / total) : 0 }));
    const by = new Map(); for (const c of checks.values()) { const s = by.get(c.uid) || { userId: c.uid, name: c.name, checks: 0, counts: {} }; s.checks += 1; for (const k of c.cats) s.counts[k] = (s.counts[k] || 0) + 1; by.set(c.uid, s); }
    const servers = [...by.values()].sort((a, b) => b.checks - a.checks || cmp(a.name, b.name)).map((s) => ({ userId: s.userId, name: s.name, checks: s.checks,
      rates: Object.fromEntries(categories.map((c) => [c.name, r1(((s.counts[c.name] || 0) * 100) / s.checks)])) }));
    res.json({ from: r.from, to: r.to, checks: total, categories, servers });
  });
}
