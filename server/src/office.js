// Round 25: back office. Licenses and permits with renewal alerts, service contacts, lost and found,
// keys and gear sign-out, menu price history, customer privacy requests (export / erase),
// opening hours and closed days, staff quizzes, and a guest watch list.
// (Settings backup and restore is done in the browser with the normal settings routes.)
import crypto from 'node:crypto';
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS permits (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'license', number TEXT, issuer TEXT, expires_on TEXT, cost_cents INTEGER NOT NULL DEFAULT 0, notes TEXT, alerted TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS office_contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, company TEXT, category TEXT NOT NULL DEFAULT 'other', phone TEXT, email TEXT, notes TEXT, emergency INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS lost_items (id INTEGER PRIMARY KEY AUTOINCREMENT, description TEXT NOT NULL, found_where TEXT, notes TEXT, found_by INTEGER, found_at TEXT NOT NULL DEFAULT (datetime('now')), status TEXT NOT NULL DEFAULT 'held', claimed_name TEXT, claimed_contact TEXT, closed_how TEXT, closed_by INTEGER, closed_at TEXT);
  CREATE TABLE IF NOT EXISTS gear (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'key', tag TEXT, notes TEXT, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS gear_loans (id INTEGER PRIMARY KEY AUTOINCREMENT, gear_id INTEGER NOT NULL, user_id INTEGER NOT NULL, out_at TEXT NOT NULL DEFAULT (datetime('now')), out_by INTEGER, back_at TEXT, back_by INTEGER);
  CREATE TABLE IF NOT EXISTS price_seen (item_id INTEGER PRIMARY KEY, cents INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS price_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, name TEXT NOT NULL, old_cents INTEGER NOT NULL, new_cents INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS privacy_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL, note TEXT, user_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS closures (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL UNIQUE, reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS quizzes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, pass_pct INTEGER NOT NULL DEFAULT 80, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS quiz_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, quiz_id INTEGER NOT NULL, q TEXT NOT NULL, choices TEXT NOT NULL, answer INTEGER NOT NULL, sort INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS quiz_attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, quiz_id INTEGER NOT NULL, user_id INTEGER NOT NULL, score_pct INTEGER NOT NULL, passed INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS watch_list (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT, email TEXT, level TEXT NOT NULL DEFAULT 'warn', reason TEXT NOT NULL, user_id INTEGER, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_gear_loans ON gear_loans(gear_id, back_at);
  CREATE INDEX IF NOT EXISTS idx_quiz_attempts ON quiz_attempts(quiz_id, user_id);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const dayDiff = (a, b) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86400000);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const hoursSince = (sql) => Math.max(0, Math.round((Date.now() - Date.parse(`${String(sql).replace(' ', 'T')}Z`)) / 360000) / 10);
const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const opt = (max) => z.string().trim().max(max).optional();
const blank = (v) => (v === undefined || v === '' ? null : v);

export const PERMIT_KINDS = ['license', 'permit', 'insurance', 'inspection', 'lease', 'other'];
export const CONTACT_KINDS = ['repair', 'supplier', 'utility', 'landlord', 'security', 'tech', 'other'];
export const GEAR_KINDS = ['key', 'fob', 'alarm_code', 'device', 'radio', 'uniform', 'tool', 'other'];
// Alarm codes are tracked as "who has a code" only; the code itself is never stored.
export const NO_ALARM_CODE = "Don't type the alarm code itself. Just say which panel and slot, like: Front door panel, user slot 4";

/** The weekly opening hours setting: 7 entries (Sunday first), each {open, close} or null for closed. */
export function hoursWeek(s = getSettings()) {
  try { const a = JSON.parse(s.hours_week || '[]'); return Array.isArray(a) && a.length === 7 ? a : []; } catch { return []; }
}

export function registerOffice({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff, publicLimiter } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');
  const fmt = (c) => `$${(c / 100).toFixed(2)}`;

  /* ===== 1. licenses and permits ===== */
  const permitView = (p, today = localToday()) => {
    const left = p.expires_on ? dayDiff(p.expires_on, today) : null;
    const soon = Number(getSettings().permit_alert_days || 30);
    return { id: p.id, name: p.name, kind: p.kind, number: p.number, issuer: p.issuer, expires_on: p.expires_on, cost_cents: p.cost_cents, notes: p.notes,
      days_left: left, status: left === null ? 'none' : left < 0 ? 'expired' : left <= soon ? 'soon' : 'ok' };
  };
  h.permitView = permitView; // the inspector binder reads this too
  const permitSchema = z.object({ name: z.string().trim().min(1).max(80), kind: z.enum(PERMIT_KINDS).default('license'), number: opt(60), issuer: opt(80),
    expiresOn: z.string().regex(DAY, 'Pick the expiry date').nullable().optional(), costCents: z.number().int().min(0).max(10_000_000).default(0), notes: opt(500) });
  const permitArgs = (b) => [b.name, b.kind, blank(b.number), blank(b.issuer), b.expiresOn || null, b.costCents, blank(b.notes)];
  staff.get('/office/permits', mgr, (req, res) => {
    const today = localToday();
    res.json(db.prepare('SELECT * FROM permits WHERE active = 1 ORDER BY expires_on IS NULL, expires_on, id').all().map((p) => permitView(p, today)));
  });
  staff.post('/office/permits', mgr, (req, res) => {
    const b = parse(permitSchema, req.body);
    const id = db.prepare('INSERT INTO permits (name, kind, number, issuer, expires_on, cost_cents, notes) VALUES (?,?,?,?,?,?,?)').run(...permitArgs(b)).lastInsertRowid;
    audit(req.user, 'permit.add', b.name, clientIp(req)); notifyStaff('office'); res.json({ id: Number(id) });
  });
  staff.put('/office/permits/:id', mgr, (req, res) => {
    const id = idParam(req); const b = parse(permitSchema, req.body);
    const p = db.prepare('SELECT * FROM permits WHERE id = ? AND active = 1').get(id); if (!p) throw err('Not found', 404);
    db.prepare('UPDATE permits SET name=?, kind=?, number=?, issuer=?, expires_on=?, cost_cents=?, notes=?, alerted = CASE WHEN expires_on = ? THEN alerted ELSE NULL END WHERE id=?').run(...permitArgs(b), b.expiresOn || null, id);
    audit(req.user, 'permit.update', b.name, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.delete('/office/permits/:id', mgr, (req, res) => {
    const id = idParam(req); const p = db.prepare('SELECT * FROM permits WHERE id = ? AND active = 1').get(id); if (!p) throw err('Not found', 404);
    db.prepare('UPDATE permits SET active = 0 WHERE id = ?').run(id); audit(req.user, 'permit.remove', p.name, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  /** Alert owners once when a permit enters the warning window, again a week out, and when it lapses. */
  h.permitAlerts = () => {
    const s = getSettings(); const today = localToday(); const soon = Number(s.permit_alert_days || 30); let sent = 0;
    for (const p of db.prepare('SELECT * FROM permits WHERE active = 1 AND expires_on IS NOT NULL ORDER BY id').all()) {
      const left = dayDiff(p.expires_on, today); if (left > soon) continue;
      const stage = `${p.expires_on}:${left < 0 ? 'expired' : left <= 7 ? 'week' : 'soon'}`;
      if (p.alerted === stage) continue;
      db.prepare('UPDATE permits SET alerted = ? WHERE id = ?').run(stage, p.id); sent += 1;
      h.alertOwners?.(`${s.business_name}: ${p.name} ${left < 0 ? 'has expired' : 'is due for renewal'}`, left < 0 ? `It expired on ${p.expires_on}. Renew it as soon as you can.` : `It expires on ${p.expires_on} (${left} day${left === 1 ? '' : 's'}).${p.cost_cents ? ` Last cost ${fmt(p.cost_cents)}.` : ''}`, `permit-${p.id}`);
    }
    return sent;
  };
  every('permit alerts', 60 * 60_000, () => forEachLocation(() => { try { h.permitAlerts(); } catch (e) { console.error('permit alerts', e.message); } }));

  /* ===== 2. service contacts ===== */
  const contactSchema = z.object({ name: z.string().trim().min(1).max(80), company: opt(80), category: z.enum(CONTACT_KINDS).default('other'), phone: opt(30), email: z.string().trim().max(120).refine((v) => !v || /^\S+@\S+\.\S+$/.test(v), 'Email looks wrong').optional(), notes: opt(500), emergency: z.boolean().default(false) });
  const contactArgs = (b) => [b.name, blank(b.company), b.category, blank(b.phone), blank(b.email), blank(b.notes), b.emergency ? 1 : 0];
  staff.get('/office/contacts', (req, res) => res.json(db.prepare('SELECT * FROM office_contacts ORDER BY emergency DESC, category, name, id').all()));
  staff.post('/office/contacts', mgr, (req, res) => {
    const b = parse(contactSchema, req.body);
    const id = db.prepare('INSERT INTO office_contacts (name, company, category, phone, email, notes, emergency) VALUES (?,?,?,?,?,?,?)').run(...contactArgs(b)).lastInsertRowid;
    audit(req.user, 'contact.add', b.name, clientIp(req)); notifyStaff('office'); res.json({ id: Number(id) });
  });
  staff.put('/office/contacts/:id', mgr, (req, res) => {
    const id = idParam(req); const b = parse(contactSchema, req.body);
    if (!db.prepare('SELECT 1 FROM office_contacts WHERE id = ?').get(id)) throw err('Not found', 404);
    db.prepare('UPDATE office_contacts SET name=?, company=?, category=?, phone=?, email=?, notes=?, emergency=? WHERE id=?').run(...contactArgs(b), id);
    notifyStaff('office'); res.json({ ok: true });
  });
  staff.delete('/office/contacts/:id', mgr, (req, res) => {
    const id = idParam(req); const c = db.prepare('SELECT * FROM office_contacts WHERE id = ?').get(id); if (!c) throw err('Not found', 404);
    db.prepare('DELETE FROM office_contacts WHERE id = ?').run(id); audit(req.user, 'contact.remove', c.name, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });

  /* ===== 3. lost and found ===== */
  staff.get('/office/lost', (req, res) => {
    const status = ['held', 'claimed', 'disposed', 'all'].includes(req.query.status) ? req.query.status : 'held';
    const keep = Number(getSettings().lost_keep_days || 30); const today = localToday();
    const rows = db.prepare(`SELECT l.*, u.name found_by_name, c.name closed_by_name FROM lost_items l LEFT JOIN users u ON u.id = l.found_by LEFT JOIN users c ON c.id = l.closed_by ${status === 'all' ? '' : 'WHERE l.status = ?'} ORDER BY l.id DESC LIMIT 300`).all(...(status === 'all' ? [] : [status]));
    res.json(rows.map((l) => { const days = dayDiff(today, localDay(l.found_at)); return { ...l, days_held: days, overdue: l.status === 'held' && days >= keep }; }));
  });
  const localDay = (sql) => new Intl.DateTimeFormat('en-CA', { timeZone: getSettings().timezone || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.parse(`${String(sql).replace(' ', 'T')}Z`)));
  staff.post('/office/lost', (req, res) => {
    const b = parse(z.object({ description: z.string().trim().min(1).max(200), foundWhere: opt(80), notes: opt(300) }), req.body);
    const id = db.prepare('INSERT INTO lost_items (description, found_where, notes, found_by) VALUES (?,?,?,?)').run(b.description, blank(b.foundWhere), blank(b.notes), req.user.id).lastInsertRowid;
    audit(req.user, 'lost.add', b.description, clientIp(req)); notifyStaff('office'); res.json({ id: Number(id) });
  });
  const heldItem = (req) => { const l = db.prepare('SELECT * FROM lost_items WHERE id = ?').get(idParam(req)); if (!l) throw err('Not found', 404); if (l.status !== 'held') throw err('This item is already closed', 409); return l; };
  staff.post('/office/lost/:id/claim', (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(60), contact: opt(80) }), req.body); const l = heldItem(req);
    db.prepare("UPDATE lost_items SET status = 'claimed', claimed_name = ?, claimed_contact = ?, closed_how = 'returned', closed_by = ?, closed_at = datetime('now') WHERE id = ?").run(b.name, blank(b.contact), req.user.id, l.id);
    audit(req.user, 'lost.claim', `${l.description} → ${b.name}`, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.post('/office/lost/:id/dispose', mgr, (req, res) => {
    const b = parse(z.object({ how: z.enum(['donated', 'discarded', 'kept']) }), req.body); const l = heldItem(req);
    db.prepare("UPDATE lost_items SET status = 'disposed', closed_how = ?, closed_by = ?, closed_at = datetime('now') WHERE id = ?").run(b.how, req.user.id, l.id);
    audit(req.user, 'lost.dispose', `${l.description} (${b.how})`, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });

  /* ===== 4. keys and gear ===== */
  staff.get('/office/gear', (req, res) => {
    const rows = db.prepare('SELECT g.*, l.id loan_id, l.user_id, l.out_at, u.name user_name FROM gear g LEFT JOIN gear_loans l ON l.gear_id = g.id AND l.back_at IS NULL LEFT JOIN users u ON u.id = l.user_id WHERE g.active = 1 ORDER BY g.kind, g.name, g.id').all();
    res.json(rows.map((g) => ({ id: g.id, name: g.name, kind: g.kind, tag: g.tag, notes: g.notes, out: g.loan_id ? { loanId: g.loan_id, userId: g.user_id, userName: g.user_name, outAt: g.out_at, hours: hoursSince(g.out_at), mine: g.user_id === req.user.id } : null })));
  });
  staff.post('/office/gear', mgr, (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(60), kind: z.enum(GEAR_KINDS).default('key'), tag: opt(30), notes: opt(200) }), req.body);
    if (b.kind === 'alarm_code' && [b.name, b.tag, b.notes].some((x) => /\d{4,}/.test(x || ''))) throw err(NO_ALARM_CODE);
    const id = db.prepare('INSERT INTO gear (name, kind, tag, notes) VALUES (?,?,?,?)').run(b.name, b.kind, blank(b.tag), blank(b.notes)).lastInsertRowid;
    audit(req.user, 'gear.add', b.name, clientIp(req)); notifyStaff('office'); res.json({ id: Number(id) });
  });
  const gearItem = (req) => { const g = db.prepare('SELECT * FROM gear WHERE id = ? AND active = 1').get(idParam(req)); if (!g) throw err('Not found', 404); return g; };
  const openLoan = (id) => db.prepare('SELECT l.*, u.name user_name FROM gear_loans l LEFT JOIN users u ON u.id = l.user_id WHERE l.gear_id = ? AND l.back_at IS NULL').get(id);
  staff.delete('/office/gear/:id', mgr, (req, res) => {
    const g = gearItem(req); if (openLoan(g.id)) throw err('Check it back in first', 409);
    db.prepare('UPDATE gear SET active = 0 WHERE id = ?').run(g.id); audit(req.user, 'gear.remove', g.name, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.post('/office/gear/:id/out', mgr, (req, res) => {
    const b = parse(z.object({ userId: z.number().int().min(1) }), req.body); const g = gearItem(req);
    const l = openLoan(g.id); if (l) throw err(`Already signed out to ${l.user_name || 'someone'}`, 409);
    const u = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(b.userId); if (!u) throw err('Pick someone on the team', 400);
    db.prepare('INSERT INTO gear_loans (gear_id, user_id, out_by) VALUES (?,?,?)').run(g.id, u.id, req.user.id);
    audit(req.user, 'gear.out', `${g.name} → ${u.name}`, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.post('/office/gear/:id/back', (req, res) => {
    const g = gearItem(req); const l = openLoan(g.id); if (!l) throw err('It is not signed out', 409);
    db.prepare("UPDATE gear_loans SET back_at = datetime('now'), back_by = ? WHERE id = ?").run(req.user.id, l.id);
    audit(req.user, 'gear.back', `${g.name} from ${l.user_name || 'someone'}`, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.get('/office/gear/:id/history', mgr, (req, res) => {
    const g = gearItem(req);
    res.json(db.prepare('SELECT l.id, l.out_at, l.back_at, u.name user_name, o.name out_by_name, b.name back_by_name FROM gear_loans l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN users o ON o.id = l.out_by LEFT JOIN users b ON b.id = l.back_by WHERE l.gear_id = ? ORDER BY l.id DESC LIMIT 50').all(g.id));
  });
  /** What a person still has signed out (shown when they clock out or are disabled). */
  h.gearHeldBy = (userId) => db.prepare('SELECT g.id, g.name, g.kind, g.tag FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL ORDER BY g.name').all(userId);
  staff.get('/office/gear/mine', (req, res) => res.json(h.gearHeldBy(req.user.id)));
  /** Gear still signed out to people who are no longer on the team: go and collect it. */
  staff.get('/office/gear/collect', mgr, (req, res) => {
    res.json(db.prepare('SELECT g.id, g.name, g.kind, g.tag, l.user_id, u.name user_name, l.out_at FROM gear_loans l JOIN gear g ON g.id = l.gear_id JOIN users u ON u.id = l.user_id WHERE l.back_at IS NULL AND g.active = 1 AND u.active = 0 ORDER BY u.id, g.id').all()
      .map((r) => ({ gearId: r.id, name: r.name, kind: r.kind, tag: r.tag, userId: r.user_id, userName: r.user_name, outAt: r.out_at, hours: hoursSince(r.out_at) })));
  });
  /** When someone is turned off: what they still hold, and a heads-up to owners and managers. */
  h.leftWithGear = (user) => {
    const held = db.prepare('SELECT g.id, g.name, g.kind, g.tag FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.user_id = ? AND l.back_at IS NULL AND g.active = 1 ORDER BY g.id').all(user.id);
    if (!held.length) return held;
    const list = held.map((g) => (g.kind === 'alarm_code' ? `${g.name} (alarm code)` : g.name)).join(', ');
    const code = held.some((g) => g.kind === 'alarm_code') ? ' Delete their alarm code at the panel.' : '';
    h.lockChangesForLeaver?.(user.id); // a task to change the lock, reprogram the fob or change the code
    h.alertOwners?.(`${getSettings().business_name}: ${user.name} still has keys or codes`, `${user.name} left and still has: ${list}.${code}`, 'gear');
    return held;
  };

  /* ===== 5. menu price history ===== */
  h.priceSweep = () => {
    const seen = Object.fromEntries(db.prepare('SELECT item_id, cents FROM price_seen').all().map((r) => [r.item_id, r.cents]));
    let n = 0;
    for (const m of db.prepare('SELECT id, name, price_cents FROM menu_items ORDER BY id').all()) {
      if (seen[m.id] === undefined) { db.prepare('INSERT OR IGNORE INTO price_seen (item_id, cents) VALUES (?,?)').run(m.id, m.price_cents); continue; }
      if (seen[m.id] === m.price_cents) continue;
      db.prepare('INSERT INTO price_changes (item_id, name, old_cents, new_cents) VALUES (?,?,?,?)').run(m.id, m.name, seen[m.id], m.price_cents);
      db.prepare('UPDATE price_seen SET cents = ? WHERE item_id = ?').run(m.price_cents, m.id); n += 1;
    }
    return n;
  };
  every('price sweep', 10 * 60_000, () => forEachLocation(() => { try { h.priceSweep(); } catch (e) { if (!/no such/.test(e.message)) console.error('price sweep', e.message); } }));
  staff.get('/office/prices', mgr, (req, res) => {
    h.priceSweep();
    const days = Math.min(730, Math.max(1, Number.parseInt(req.query.days, 10) || 90));
    const rows = db.prepare("SELECT * FROM price_changes WHERE at >= datetime('now', ?) ORDER BY id DESC LIMIT 300").all(`-${days} days`);
    const changes = rows.map((r) => ({ ...r, pct: r.old_cents ? Math.round(((r.new_cents - r.old_cents) / r.old_cents) * 1000) / 10 : null }));
    res.json({ days, changes, items: new Set(changes.map((c) => c.item_id)).size, ups: changes.filter((c) => c.new_cents > c.old_cents).length, downs: changes.filter((c) => c.new_cents < c.old_cents).length });
  });
  staff.get('/office/prices/:id', mgr, (req, res) => {
    h.priceSweep(); const id = idParam(req);
    const m = db.prepare('SELECT id, name, price_cents FROM menu_items WHERE id = ?').get(id); if (!m) throw err('Not found', 404);
    res.json({ item: m, changes: db.prepare('SELECT * FROM price_changes WHERE item_id = ? ORDER BY id DESC LIMIT 100').all(id) });
  });

  /* ===== 6. customer privacy requests ===== */
  const custLabel = (c) => `#${c.id}`;
  staff.get('/office/privacy', owner, (req, res) => res.json(db.prepare('SELECT p.*, u.name by_name FROM privacy_requests p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 200').all()));
  staff.get('/office/privacy/search', owner, (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 60); if (q.length < 2) return res.json([]);
    res.json(db.prepare("SELECT id, name, email, phone, created_at FROM customers WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? ORDER BY id LIMIT 20").all(`%${q}%`, `%${q}%`, `%${q}%`));
  });
  const customer = (req) => { const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(idParam(req)); if (!c) throw err('Not found', 404); return c; };
  staff.get('/office/privacy/:id/export', owner, (req, res) => {
    const c = customer(req);
    const { pw_hash: _p, session_version: _s, card_token: _t, ...profile } = c; // eslint-disable-line no-unused-vars
    const data = {
      exportedAt: new Date().toISOString().slice(0, 19).replace('T', ' '), business: getSettings().business_name, customer: profile,
      bookings: db.prepare('SELECT id, start_local, party_size, service_name, status, notes, created_at FROM bookings WHERE customer_id = ? ORDER BY id').all(c.id),
      orders: db.prepare('SELECT id, number, created_at, status, total_cents, tip_cents, paid_at FROM orders WHERE customer_id = ? ORDER BY id').all(c.id),
      feedback: db.prepare('SELECT id, rating, comment, responded_at FROM feedback WHERE customer_id = ? ORDER BY id').all(c.id),
      memberships: db.prepare('SELECT id, plan_id, status, started_at, current_until FROM memberships WHERE customer_id = ? ORDER BY id').all(c.id),
      rewards: db.prepare('SELECT id, title, status, created_at, redeemed_at FROM rewards WHERE customer_id = ? ORDER BY id').all(c.id),
    };
    db.prepare("INSERT INTO privacy_requests (customer_id, label, kind, note, user_id) VALUES (?,?,'export',?,?)").run(c.id, custLabel(c), blank(String(req.query.note || '').trim().slice(0, 200)), req.user.id);
    audit(req.user, 'privacy.export', custLabel(c), clientIp(req));
    res.json(data);
  });
  staff.post('/office/privacy/:id/erase', owner, (req, res) => {
    const b = parse(z.object({ confirm: z.string().refine((v) => v === 'ERASE', 'Type ERASE to confirm'), note: opt(200) }), req.body); const c = customer(req);
    if (/^erased-\d+@erased\.invalid$/.test(c.email)) throw err('This customer was already erased', 409);
    db.prepare("UPDATE customers SET name = 'Erased customer', email = ?, phone = NULL, pw_hash = ?, session_version = session_version + 1, birthday = NULL, notes = NULL, tags = '[]', marketing_opt_in = 0, card_token = NULL WHERE id = ?")
      .run(`erased-${c.id}@erased.invalid`, crypto.randomBytes(24).toString('hex'), c.id);
    db.prepare("UPDATE bookings SET notes = NULL WHERE customer_id = ?").run(c.id);
    db.prepare("UPDATE feedback SET comment = NULL WHERE customer_id = ?").run(c.id);
    db.prepare('DELETE FROM push_subs WHERE customer_id = ?').run(c.id);
    db.prepare("INSERT INTO privacy_requests (customer_id, label, kind, note, user_id) VALUES (?,?,'erase',?,?)").run(c.id, custLabel(c), blank(b.note), req.user.id);
    audit(req.user, 'privacy.erase', custLabel(c), clientIp(req)); notifyStaff('customers'); res.json({ ok: true });
  });

  /* ===== 7. opening hours and closed days ===== */
  const hoursToday = (s, today) => {
    const week = hoursWeek(s); const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const shut = db.prepare('SELECT reason FROM closures WHERE day = ?').get(today);
    const slot = week.length ? week[dow] : undefined;
    return { day: today, closed: Boolean(shut) || slot === null, reason: shut ? shut.reason : null, open: slot ? slot.open : null, close: slot ? slot.close : null };
  };
  app.get('/api/public/hours', publicLimiter, (req, res) => {
    const s = getSettings(); const today = localToday();
    res.json({ week: hoursWeek(s), today: hoursToday(s, today), closures: db.prepare('SELECT day, reason FROM closures WHERE day >= ? AND day <= ? ORDER BY day').all(today, addDays(today, 60)) });
  });
  staff.get('/office/closures', (req, res) => {
    const today = localToday();
    res.json({ today: hoursToday(getSettings(), today), closures: db.prepare('SELECT * FROM closures WHERE day >= ? ORDER BY day').all(addDays(today, -30)) });
  });
  staff.post('/office/closures', mgr, (req, res) => {
    const b = parse(z.object({ day: z.string().regex(DAY, 'Pick a day'), reason: z.string().trim().min(1).max(80) }), req.body);
    if (b.day < localToday()) throw err('Pick today or a day ahead', 400);
    db.prepare('INSERT INTO closures (day, reason) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET reason = excluded.reason').run(b.day, b.reason);
    audit(req.user, 'closure.add', `${b.day} ${b.reason}`, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.delete('/office/closures/:id', mgr, (req, res) => {
    const id = idParam(req); const c = db.prepare('SELECT * FROM closures WHERE id = ?').get(id); if (!c) throw err('Not found', 404);
    db.prepare('DELETE FROM closures WHERE id = ?').run(id); audit(req.user, 'closure.remove', c.day, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });

  /* ===== 8. staff quizzes ===== */
  const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
  const questionsOf = (id) => db.prepare('SELECT id, q, choices, answer FROM quiz_questions WHERE quiz_id = ? ORDER BY sort, id').all(id).map((q) => ({ ...q, choices: JSON.parse(q.choices) }));
  staff.get('/office/quizzes', (req, res) => {
    const rows = db.prepare('SELECT q.*, (SELECT COUNT(*) FROM quiz_questions x WHERE x.quiz_id = q.id) questions FROM quizzes q WHERE q.active = 1 ORDER BY q.id').all();
    res.json(rows.map((q) => {
      const me = db.prepare('SELECT MAX(score_pct) best, MAX(passed) passed, COUNT(*) n FROM quiz_attempts WHERE quiz_id = ? AND user_id = ?').get(q.id, req.user.id);
      const team = db.prepare('SELECT COUNT(DISTINCT user_id) n FROM quiz_attempts WHERE quiz_id = ? AND passed = 1').get(q.id).n;
      return { id: q.id, title: q.title, pass_pct: q.pass_pct, questions: q.questions, myBest: me.n ? me.best : null, passed: Boolean(me.passed), teamPassed: team };
    }));
  });
  const quizItem = (req) => { const q = db.prepare('SELECT * FROM quizzes WHERE id = ? AND active = 1').get(idParam(req)); if (!q) throw err('Not found', 404); return q; };
  staff.get('/office/quizzes/:id', (req, res) => {
    const q = quizItem(req); const full = isMgr(req.user);
    res.json({ id: q.id, title: q.title, pass_pct: q.pass_pct, questions: questionsOf(q.id).map((x) => (full ? x : { id: x.id, q: x.q, choices: x.choices })) });
  });
  const quizSchema = z.object({ title: z.string().trim().min(1).max(80), passPct: z.number().int().min(10).max(100).default(80),
    questions: z.array(z.object({ q: z.string().trim().min(1).max(300), choices: z.array(z.string().trim().min(1).max(120)).min(2).max(6), answer: z.number().int().min(0) })).min(1).max(40) });
  const saveQuestions = (id, qs) => {
    qs.forEach((x, i) => { if (x.answer >= x.choices.length) throw err(`Question ${i + 1}: pick the right answer`, 400); });
    db.prepare('DELETE FROM quiz_questions WHERE quiz_id = ?').run(id);
    qs.forEach((x, i) => db.prepare('INSERT INTO quiz_questions (quiz_id, q, choices, answer, sort) VALUES (?,?,?,?,?)').run(id, x.q, JSON.stringify(x.choices), x.answer, i));
  };
  staff.post('/office/quizzes', mgr, (req, res) => {
    const b = parse(quizSchema, req.body);
    b.questions.forEach((x, i) => { if (x.answer >= x.choices.length) throw err(`Question ${i + 1}: pick the right answer`, 400); });
    const id = Number(db.prepare('INSERT INTO quizzes (title, pass_pct) VALUES (?,?)').run(b.title, b.passPct).lastInsertRowid);
    saveQuestions(id, b.questions); audit(req.user, 'quiz.add', b.title, clientIp(req)); notifyStaff('office'); res.json({ id });
  });
  staff.put('/office/quizzes/:id', mgr, (req, res) => {
    const b = parse(quizSchema, req.body); const q = quizItem(req);
    b.questions.forEach((x, i) => { if (x.answer >= x.choices.length) throw err(`Question ${i + 1}: pick the right answer`, 400); });
    db.prepare('UPDATE quizzes SET title = ?, pass_pct = ? WHERE id = ?').run(b.title, b.passPct, q.id); saveQuestions(q.id, b.questions);
    audit(req.user, 'quiz.update', b.title, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.delete('/office/quizzes/:id', mgr, (req, res) => {
    const q = quizItem(req); db.prepare('UPDATE quizzes SET active = 0 WHERE id = ?').run(q.id);
    audit(req.user, 'quiz.remove', q.title, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  staff.post('/office/quizzes/:id/attempt', (req, res) => {
    const b = parse(z.object({ answers: z.array(z.number().int().min(0)).max(40) }), req.body); const q = quizItem(req);
    const qs = questionsOf(q.id); if (b.answers.length !== qs.length) throw err('Answer every question', 400);
    const correct = qs.map((x, i) => b.answers[i] === x.answer); const right = correct.filter(Boolean).length;
    const score = Math.round((right / qs.length) * 100); const passed = score >= q.pass_pct;
    db.prepare('INSERT INTO quiz_attempts (quiz_id, user_id, score_pct, passed) VALUES (?,?,?,?)').run(q.id, req.user.id, score, passed ? 1 : 0);
    audit(req.user, 'quiz.attempt', `${q.title}: ${score}%`, clientIp(req)); notifyStaff('office');
    res.json({ scorePct: score, passed, right, total: qs.length, correct });
  });
  staff.get('/office/quizzes/:id/results', mgr, (req, res) => {
    const q = quizItem(req);
    const rows = db.prepare('SELECT u.id user_id, u.name, MAX(a.score_pct) best, COUNT(a.id) attempts, MAX(a.passed) passed, MAX(a.at) last_at FROM users u LEFT JOIN quiz_attempts a ON a.user_id = u.id AND a.quiz_id = ? WHERE u.active = 1 GROUP BY u.id, u.name ORDER BY u.name, u.id').all(q.id);
    res.json({ id: q.id, title: q.title, pass_pct: q.pass_pct, people: rows.map((r) => ({ ...r, best: r.attempts ? r.best : null, passed: Boolean(r.passed) })) });
  });

  /* ===== 9. guest watch list ===== */
  const watchSchema = z.object({ name: opt(60), phone: opt(30), email: opt(120), level: z.enum(['note', 'warn', 'ban']).default('warn'), reason: z.string().trim().min(1).max(300) });
  staff.get('/office/watch', mgr, (req, res) => res.json(db.prepare('SELECT w.*, u.name by_name FROM watch_list w LEFT JOIN users u ON u.id = w.user_id WHERE w.active = 1 ORDER BY w.id DESC').all()));
  staff.post('/office/watch', mgr, (req, res) => {
    const b = parse(watchSchema, req.body);
    if (!b.name && !digits(b.phone) && !b.email) throw err('Add a name, phone or email', 400);
    const id = db.prepare('INSERT INTO watch_list (name, phone, email, level, reason, user_id) VALUES (?,?,?,?,?,?)').run(blank(b.name), digits(b.phone) || null, b.email ? b.email.toLowerCase() : null, b.level, b.reason, req.user.id).lastInsertRowid;
    audit(req.user, 'watch.add', `${b.level}: ${b.name || b.email || b.phone}`, clientIp(req)); notifyStaff('office'); res.json({ id: Number(id) });
  });
  staff.delete('/office/watch/:id', mgr, (req, res) => {
    const id = idParam(req); const w = db.prepare('SELECT * FROM watch_list WHERE id = ? AND active = 1').get(id); if (!w) throw err('Not found', 404);
    db.prepare('UPDATE watch_list SET active = 0 WHERE id = ?').run(id); audit(req.user, 'watch.remove', w.name || w.email || w.phone, clientIp(req)); notifyStaff('office'); res.json({ ok: true });
  });
  /** Entries that match a name, phone or email. Names must match in full (case ignored). */
  h.watchCheck = ({ name, phone, email }) => {
    const n = String(name || '').trim().toLowerCase(); const p = digits(phone); const e = String(email || '').trim().toLowerCase();
    if (!n && p.length < 7 && !e) return [];
    return db.prepare('SELECT id, name, level, reason FROM watch_list WHERE active = 1 AND ((? <> \'\' AND lower(name) = ?) OR (? <> \'\' AND phone = ?) OR (? <> \'\' AND email = ?)) ORDER BY CASE level WHEN \'ban\' THEN 0 WHEN \'warn\' THEN 1 ELSE 2 END, id')
      .all(n, n, p.length >= 7 ? p : '', p, e, e);
  };
  staff.get('/office/watch/check', (req, res) => res.json(h.watchCheck({ name: req.query.name, phone: req.query.phone, email: req.query.email })));

  /* ===== summary for the back office page ===== */
  staff.get('/office/summary', (req, res) => {
    const today = localToday(); const s = getSettings(); const soon = Number(s.permit_alert_days || 30); const keep = Number(s.lost_keep_days || 30);
    const permits = db.prepare('SELECT expires_on FROM permits WHERE active = 1 AND expires_on IS NOT NULL').all().map((p) => dayDiff(p.expires_on, today));
    const lost = db.prepare("SELECT found_at FROM lost_items WHERE status = 'held'").all();
    res.json({
      permitsSoon: permits.filter((d) => d >= 0 && d <= soon).length, permitsExpired: permits.filter((d) => d < 0).length,
      lostHeld: lost.length, lostOverdue: lost.filter((l) => dayDiff(today, localDay(l.found_at)) >= keep).length,
      gearOut: db.prepare('SELECT COUNT(*) n FROM gear_loans l JOIN gear g ON g.id = l.gear_id WHERE l.back_at IS NULL AND g.active = 1').get().n,
      myGear: db.prepare('SELECT COUNT(*) n FROM gear_loans WHERE user_id = ? AND back_at IS NULL').get(req.user.id).n,
      quizzesToDo: db.prepare('SELECT COUNT(*) n FROM quizzes q WHERE q.active = 1 AND NOT EXISTS (SELECT 1 FROM quiz_attempts a WHERE a.quiz_id = q.id AND a.user_id = ? AND a.passed = 1)').get(req.user.id).n,
      today: hoursToday(s, today),
    });
  });
}
