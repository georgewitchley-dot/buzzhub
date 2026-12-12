// Round 35 (guest desk): house accounts (business tabs with a limit, payments and a monthly statement), a do-not-seat
// list checked against the waitlist and bookings, check-back reminders after food is ready, and a "tell me if a time
// opens" waitlist for full booking days.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, localDateOf, forEachLocation } from './db.js';
import { pushToUsers, pushToCustomer, emailEnabled, emailGuest } from './notify.js';
import { dueOf } from './commerce.js';
import { dayBounds } from './ops.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS house_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '', limit_cents INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS account_charges (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, order_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by_user INTEGER);
  CREATE TABLE IF NOT EXISTS account_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL, method TEXT NOT NULL,
    reference TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by_user INTEGER);
  CREATE TABLE IF NOT EXISTS dns_guests (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL, decided_by INTEGER, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS checkbacks (order_id INTEGER PRIMARY KEY, user_id INTEGER, ready_at TEXT NOT NULL, due_at TEXT NOT NULL, pushed_at TEXT, done_at TEXT, done_by INTEGER);
  CREATE TABLE IF NOT EXISTS booking_wishes (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, day TEXT NOT NULL, from_time TEXT NOT NULL, to_time TEXT NOT NULL,
    party_size INTEGER NOT NULL DEFAULT 2, status TEXT NOT NULL DEFAULT 'active', slot TEXT, created_at TEXT NOT NULL, notified_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_account_charges ON account_charges(account_id, at);
  CREATE INDEX IF NOT EXISTS idx_account_payments ON account_payments(account_id, at);
  CREATE INDEX IF NOT EXISTS idx_checkbacks_due ON checkbacks(due_at);
  CREATE INDEX IF NOT EXISTS idx_booking_wishes ON booking_wishes(status, day);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const ms = (ts) => Date.parse(`${ts.replace(' ', 'T')}Z`);
const sqlAt = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const nextMonth = (m) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };

export function registerGuestDesk({ app, staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;
  const names = () => new Map(db.prepare('SELECT id, name FROM users').all().map((u) => [u.id, u.name]));

  /* ================= house accounts ================= */
  const balanceOf = (id, before = null) => {
    const ch = db.prepare(`SELECT COALESCE(SUM(amount_cents),0) s FROM account_charges WHERE account_id = ?${before ? ' AND at < ?' : ''}`).get(...[id, ...(before ? [before] : [])]).s;
    const pd = db.prepare(`SELECT COALESCE(SUM(amount_cents),0) s FROM account_payments WHERE account_id = ?${before ? ' AND at < ?' : ''}`).get(...[id, ...(before ? [before] : [])]).s;
    return ch - pd;
  };
  const accountView = (a) => {
    const balance = balanceOf(a.id);
    const last = db.prepare('SELECT MAX(at) at FROM account_charges WHERE account_id = ?').get(a.id).at;
    const lastPay = db.prepare('SELECT MAX(at) at FROM account_payments WHERE account_id = ?').get(a.id).at;
    return { id: a.id, name: a.name, contact: a.contact, email: a.email, phone: a.phone, limitCents: a.limit_cents, active: Boolean(a.active), note: a.note,
      balanceCents: balance, availableCents: a.limit_cents > 0 ? Math.max(0, a.limit_cents - balance) : null, overLimit: a.limit_cents > 0 && balance > a.limit_cents,
      lastChargeAt: last || null, lastPaymentAt: lastPay || null };
  };
  const account = (id) => { const a = db.prepare('SELECT * FROM house_accounts WHERE id = ?').get(id); if (!a) throw err('Not found', 404); return a; };
  const acctSchema = z.object({
    name: z.string().trim().min(1, 'Give the account a name').max(80), contact: z.string().trim().max(80).default(''),
    email: z.string().trim().toLowerCase().max(120).email('Email looks wrong').or(z.literal('')).default(''),
    phone: z.string().trim().max(20).regex(/^[+\d\s()-]*$/, 'Phone looks wrong').default(''),
    limitCents: z.number().int().min(0).max(10_000_000).default(0), note: z.string().trim().max(300).default(''),
  });
  const nameTaken = (name, except = 0) => db.prepare('SELECT 1 FROM house_accounts WHERE lower(name) = lower(?) AND id != ?').get(name, except);

  staff.get('/house-accounts', (req, res) => {
    const list = db.prepare('SELECT * FROM house_accounts ORDER BY active DESC, name COLLATE NOCASE, id').all().map(accountView);
    res.json({ list, owedCents: list.reduce((s, a) => s + Math.max(0, a.balanceCents), 0) });
  });
  staff.post('/house-accounts', mgr, (req, res) => {
    const b = parse(acctSchema, req.body);
    if (nameTaken(b.name)) throw err('An account with that name already exists', 409);
    const id = Number(db.prepare('INSERT INTO house_accounts (name, contact, email, phone, limit_cents, note, created_at) VALUES (?,?,?,?,?,?,?)').run(b.name, b.contact, b.email, b.phone, b.limitCents, b.note, nowSql()).lastInsertRowid);
    audit(req.user, 'account.create', b.name, clientIp(req)); notifyStaff('accounts');
    res.json(accountView(account(id)));
  });
  staff.put('/house-accounts/:id', mgr, (req, res) => {
    const a = account(idParam(req));
    const b = parse(acctSchema.partial().extend({ active: z.boolean().optional() }), req.body);
    if (b.name !== undefined && nameTaken(b.name, a.id)) throw err('An account with that name already exists', 409);
    const n = { name: b.name ?? a.name, contact: b.contact ?? a.contact, email: b.email ?? a.email, phone: b.phone ?? a.phone, limit: b.limitCents ?? a.limit_cents, note: b.note ?? a.note, active: b.active === undefined ? a.active : (b.active ? 1 : 0) };
    db.prepare('UPDATE house_accounts SET name=?, contact=?, email=?, phone=?, limit_cents=?, note=?, active=? WHERE id=?').run(n.name, n.contact, n.email, n.phone, n.limit, n.note, n.active, a.id);
    audit(req.user, 'account.update', n.name, clientIp(req)); notifyStaff('accounts');
    res.json(accountView(account(a.id)));
  });
  // Statement for one month (YYYY-MM in local time): opening balance, every charge and payment, closing balance.
  staff.get('/house-accounts/:id', mgr, (req, res) => {
    const a = account(idParam(req));
    const month = String(req.query.month || localToday().slice(0, 7));
    if (!MONTH.test(month)) throw err('Use a month like 2026-05');
    const start = dayBounds(`${month}-01`).start; const end = dayBounds(`${nextMonth(month)}-01`).start;
    const who = names();
    const opening = balanceOf(a.id, start);
    const charges = db.prepare('SELECT c.*, o.number FROM account_charges c LEFT JOIN orders o ON o.id = c.order_id WHERE c.account_id = ? AND c.at >= ? AND c.at < ? ORDER BY c.at, c.id').all(a.id, start, end)
      .map((c) => ({ id: c.id, orderId: c.order_id, number: c.number ?? null, amountCents: c.amount_cents, note: c.note, at: c.at, day: localDateOf(c.at), by: who.get(c.by_user) || '' }));
    const payments = db.prepare('SELECT * FROM account_payments WHERE account_id = ? AND at >= ? AND at < ? ORDER BY at, id').all(a.id, start, end)
      .map((p) => ({ id: p.id, amountCents: p.amount_cents, method: p.method, reference: p.reference, at: p.at, day: localDateOf(p.at), by: who.get(p.by_user) || '' }));
    const chargedCents = charges.reduce((s, c) => s + c.amountCents, 0); const paidCents = payments.reduce((s, p) => s + p.amountCents, 0);
    res.json({ account: accountView(a), month, business: biz(), openingCents: opening, chargedCents, paidCents, closingCents: opening + chargedCents - paidCents, charges, payments });
  });
  // Put an open order on the account: the order closes as paid with method "account" and the account balance goes up.
  staff.post('/house-accounts/:id/charge', (req, res) => {
    const a = account(idParam(req));
    const b = parse(z.object({ orderId: z.number().int().positive(), tipCents: z.number().int().min(0).max(1_000_000).default(0), note: z.string().trim().max(120).default('') }), req.body);
    if (!a.active) throw err('That account is closed', 409);
    let o = db.prepare('SELECT * FROM orders WHERE id = ?').get(b.orderId);
    if (!o) throw err('Unknown order', 404);
    if (['paid', 'void'].includes(o.status) || o.paid_at) throw err('Order already closed', 409);
    if (o.prepaid) throw err('This order was already paid online', 409);
    if (o.tax_exempt && o.tax_cents) { db.prepare('UPDATE orders SET tax_cents = 0 WHERE id = ?').run(o.id); o = db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id); }
    // no card surcharge on an account charge; drop any left from an earlier card attempt
    if (o.surcharge_cents) { db.prepare('UPDATE orders SET fee_cents = COALESCE(fee_cents,0) - ?, surcharge_cents = 0 WHERE id = ?').run(o.surcharge_cents, o.id); o = db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id); }
    const owed = dueOf(o) + b.tipCents;
    const balance = balanceOf(a.id);
    if (a.limit_cents > 0 && balance + owed > a.limit_cents) throw err(`That would put ${a.name} over its limit by ${money(balance + owed - a.limit_cents)}`, 409);
    const total = o.subtotal_cents - o.discount_cents + o.tax_cents + (o.fee_cents || 0) + b.tipCents;
    const stillCooking = ['sent', 'open', 'held'].includes(o.status);
    const at = nowSql();
    db.transaction(() => {
      db.prepare('UPDATE orders SET status=?, prepaid=?, tip_cents=?, total_cents=?, payment_method=?, paid_at=?, sent_at=COALESCE(sent_at, ?) WHERE id=?')
        .run(stillCooking ? (o.status === 'held' ? 'sent' : o.status) : 'paid', stillCooking ? 1 : 0, b.tipCents, total, o.gift_cents ? 'account+gift' : 'account', at, at, o.id);
      db.prepare('INSERT INTO account_charges (account_id, order_id, amount_cents, note, at, by_user) VALUES (?,?,?,?,?,?)').run(a.id, o.id, owed, b.note, at, req.user.id);
    })();
    if (o.guest_id && o.source !== 'guest') { db.prepare("UPDATE guests SET status='done', closed_at=? WHERE id=? AND kind='order' AND status IN ('waiting','buzzed','acknowledged')").run(at, o.guest_id); h.pushGuest?.(o.guest_id); }
    audit(req.user, 'order.pay', `#${o.number} account ${a.name} ${(total / 100).toFixed(2)}`, clientIp(req));
    notifyStaff('orders'); notifyStaff('guests'); notifyStaff('accounts');
    res.json({ ok: true, totalCents: owed, account: accountView(account(a.id)) });
  });
  staff.post('/house-accounts/:id/payments', mgr, (req, res) => {
    const a = account(idParam(req));
    const b = parse(z.object({ amountCents: z.number().int().min(1, 'Enter the amount').max(10_000_000), method: z.enum(['cash', 'card', 'check', 'transfer']), reference: z.string().trim().max(60).default('') }), req.body);
    const id = Number(db.prepare('INSERT INTO account_payments (account_id, amount_cents, method, reference, at, by_user) VALUES (?,?,?,?,?,?)').run(a.id, b.amountCents, b.method, b.reference, nowSql(), req.user.id).lastInsertRowid);
    audit(req.user, 'account.payment', `${a.name} ${money(b.amountCents)} ${b.method}`, clientIp(req)); notifyStaff('accounts');
    res.json({ id, account: accountView(account(a.id)) });
  });
  staff.delete('/house-accounts/payments/:id', mgr, (req, res) => {
    const p = db.prepare('SELECT * FROM account_payments WHERE id = ?').get(idParam(req)); if (!p) throw err('Not found', 404);
    db.prepare('DELETE FROM account_payments WHERE id = ?').run(p.id);
    audit(req.user, 'account.payment.delete', `#${p.account_id} ${money(p.amount_cents)}`, clientIp(req)); notifyStaff('accounts');
    res.json({ ok: true });
  });
  staff.post('/house-accounts/:id/send', mgr, sendStatement);
  async function sendStatement(req, res, next) {
    try {
      const a = account(idParam(req));
      const month = String(req.body?.month || localToday().slice(0, 7));
      if (!MONTH.test(month)) throw err('Use a month like 2026-05');
      if (!a.email) throw err('Add an email to this account first', 409);
      if (!emailEnabled()) throw err('Email is not set up on this server', 409);
      const bal = balanceOf(a.id);
      await emailGuest(a.email, { businessName: biz(), subject: `${biz()} statement for ${month}`, message: `Hello ${a.contact || a.name}, your house account balance is ${money(bal)}. Thank you for your business.`, link: '', button: 'Statement' });
      audit(req.user, 'account.statement', `${a.name} ${month}`, clientIp(req));
      res.json({ ok: true });
    } catch (e) { next(e); }
  }

  /* ================= do-not-seat list ================= */
  const dnsView = (d, who) => ({ id: d.id, name: d.name, phone: d.phone, email: d.email, reason: d.reason, decidedBy: who.get(d.decided_by) || '', active: Boolean(d.active), createdAt: d.created_at, day: localDateOf(d.created_at) });
  const dnsSchema = z.object({
    name: z.string().trim().max(80).default(''), phone: z.string().trim().max(20).regex(/^[+\d\s()-]*$/, 'Phone looks wrong').default(''),
    email: z.string().trim().toLowerCase().max(120).email('Email looks wrong').or(z.literal('')).default(''), reason: z.string().trim().min(1, 'Say why').max(300),
  });
  // A guest matches on phone (last 10 digits, at least 7), email, or exact name. A name-only match is flagged so the host double-checks.
  const dnsMatch = ({ name = '', phone = '', email = '' }) => {
    const p = digits(phone); const e = String(email).trim().toLowerCase(); const n = String(name).trim().toLowerCase();
    const who = names(); const out = [];
    for (const d of db.prepare('SELECT * FROM dns_guests WHERE active = 1 ORDER BY id').all()) {
      let match = null;
      if (p.length >= 7 && digits(d.phone).length >= 7 && digits(d.phone) === p) match = 'phone';
      else if (e && d.email && d.email === e) match = 'email';
      else if (n && d.name && d.name.toLowerCase() === n) match = 'name';
      if (match) out.push({ ...dnsView(d, who), match });
    }
    return out;
  };
  h.dnsMatch = dnsMatch;
  staff.get('/dns', mgr, (req, res) => {
    const who = names();
    res.json({ list: db.prepare('SELECT * FROM dns_guests ORDER BY active DESC, id DESC').all().map((d) => dnsView(d, who)) });
  });
  staff.post('/dns', mgr, (req, res) => {
    const b = parse(dnsSchema, req.body);
    if (!b.name && !b.phone && !b.email) throw err('Give a name, phone or email');
    if (b.phone && digits(b.phone).length < 7) throw err('Phone looks wrong');
    const id = Number(db.prepare('INSERT INTO dns_guests (name, phone, email, reason, decided_by, created_at) VALUES (?,?,?,?,?,?)').run(b.name, b.phone, b.email, b.reason, req.user.id, nowSql()).lastInsertRowid);
    audit(req.user, 'dns.add', b.name || b.phone || b.email, clientIp(req)); notifyStaff('dns');
    res.json(dnsView(db.prepare('SELECT * FROM dns_guests WHERE id = ?').get(id), names()));
  });
  staff.put('/dns/:id', mgr, (req, res) => {
    const d = db.prepare('SELECT * FROM dns_guests WHERE id = ?').get(idParam(req)); if (!d) throw err('Not found', 404);
    const b = parse(dnsSchema.partial().extend({ active: z.boolean().optional() }), req.body);
    const n = { name: b.name ?? d.name, phone: b.phone ?? d.phone, email: b.email ?? d.email, reason: b.reason ?? d.reason, active: b.active === undefined ? d.active : (b.active ? 1 : 0) };
    if (!n.name && !n.phone && !n.email) throw err('Give a name, phone or email');
    if (n.phone && digits(n.phone).length < 7) throw err('Phone looks wrong');
    db.prepare('UPDATE dns_guests SET name=?, phone=?, email=?, reason=?, active=? WHERE id=?').run(n.name, n.phone, n.email, n.reason, n.active, d.id);
    audit(req.user, 'dns.update', `${n.name || n.phone || n.email}${n.active ? '' : ' (lifted)'}`, clientIp(req)); notifyStaff('dns');
    res.json(dnsView(db.prepare('SELECT * FROM dns_guests WHERE id = ?').get(d.id), names()));
  });
  staff.delete('/dns/:id', mgr, (req, res) => {
    const d = db.prepare('SELECT * FROM dns_guests WHERE id = ?').get(idParam(req)); if (!d) throw err('Not found', 404);
    db.prepare('DELETE FROM dns_guests WHERE id = ?').run(d.id);
    audit(req.user, 'dns.delete', d.name || d.phone || d.email, clientIp(req)); notifyStaff('dns');
    res.json({ ok: true });
  });
  staff.get('/dns/check', (req, res) => {
    const q = { name: String(req.query.name || '').slice(0, 80), phone: String(req.query.phone || '').slice(0, 20), email: String(req.query.email || '').slice(0, 120) };
    res.json({ matches: dnsMatch(q) });
  });
  // Today's waitlist and bookings checked against the list, for the host stand.
  staff.get('/dns/today', (req, res) => {
    const today = localToday(); const out = [];
    for (const g of db.prepare("SELECT id, name, phone, party_size, created_at FROM guests WHERE kind = 'table' AND status IN ('waiting','buzzed','acknowledged') ORDER BY id").all()) {
      for (const m of dnsMatch({ name: g.name, phone: g.phone })) out.push({ kind: 'waitlist', id: g.id, name: g.name, partySize: g.party_size, when: g.created_at, dnsId: m.id, match: m.match, reason: m.reason });
    }
    for (const bk of db.prepare("SELECT b.id, b.start_local, b.party_size, c.name, c.phone, c.email FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE substr(b.start_local,1,10) = ? AND b.status IN ('booked','checked_in') ORDER BY b.start_local, b.id").all(today)) {
      for (const m of dnsMatch({ name: bk.name, phone: bk.phone, email: bk.email })) out.push({ kind: 'booking', id: bk.id, name: bk.name, partySize: bk.party_size, when: bk.start_local, dnsId: m.id, match: m.match, reason: m.reason });
    }
    res.json({ day: today, list: out });
  });

  /* ================= check-back reminders ================= */
  const cbMinutes = () => Number(getSettings().checkback_minutes) || 0;
  // Table orders whose food came out in the last 3 hours each get one check-back, due N minutes after ready.
  h.checkbackSync = () => {
    const n = cbMinutes(); if (!n) return;
    const since = sqlAt(Date.now() - 3 * 3600_000);
    const rows = db.prepare("SELECT o.id, o.ready_at, o.created_by, t.server_id FROM orders o JOIN tables t ON t.id = o.table_id WHERE o.ready_at IS NOT NULL AND o.ready_at >= ? AND o.status != 'void' AND NOT EXISTS (SELECT 1 FROM checkbacks c WHERE c.order_id = o.id) ORDER BY o.id").all(since);
    const ins = db.prepare('INSERT OR IGNORE INTO checkbacks (order_id, user_id, ready_at, due_at) VALUES (?,?,?,?)');
    for (const r of rows) ins.run(r.id, r.server_id || r.created_by || null, r.ready_at, sqlAt(ms(r.ready_at) + n * 60_000));
  };
  h.checkbackSweep = async () => {
    h.checkbackSync();
    const due = db.prepare("SELECT c.*, o.number, t.label FROM checkbacks c JOIN orders o ON o.id = c.order_id LEFT JOIN tables t ON t.id = o.table_id WHERE c.done_at IS NULL AND c.pushed_at IS NULL AND c.due_at <= ? AND c.due_at >= ? ORDER BY c.due_at").all(nowSql(), sqlAt(Date.now() - 3 * 3600_000));
    for (const c of due) {
      db.prepare('UPDATE checkbacks SET pushed_at = ? WHERE order_id = ?').run(nowSql(), c.order_id);
      if (c.user_id) await pushToUsers(['staff', 'manager', 'owner'], { title: `Check back: ${c.label || `#${c.number}`}`, body: 'Food has been out a couple of minutes. Ask how everything is.', tag: `checkback-${c.order_id}`, url: '/checkbacks' }, c.user_id).catch(() => {});
    }
    if (due.length) notifyStaff('checkbacks');
  };
  const cbView = (c, who, now) => ({ orderId: c.order_id, number: c.number, table: c.label || '', userId: c.user_id || null, server: who.get(c.user_id) || '', readyAt: c.ready_at, dueAt: c.due_at,
    due: ms(c.due_at) <= now, overdueMinutes: Math.max(0, Math.floor((now - ms(c.due_at)) / 60000)), pushed: Boolean(c.pushed_at), doneAt: c.done_at || null });
  staff.get('/checkbacks', (req, res) => {
    h.checkbackSync();
    const now = Date.now(); const who = names();
    const manager = ['manager', 'owner'].includes(req.user.role);
    const mine = req.query.mine === '1' || !manager;
    const rows = db.prepare(`SELECT c.*, o.number, t.label FROM checkbacks c JOIN orders o ON o.id = c.order_id LEFT JOIN tables t ON t.id = o.table_id WHERE c.done_at IS NULL AND c.ready_at >= ?${mine ? ' AND c.user_id = ?' : ''} ORDER BY c.due_at, c.order_id`)
      .all(...[sqlAt(now - 3 * 3600_000), ...(mine ? [req.user.id] : [])]);
    res.json({ minutes: cbMinutes(), mine, list: rows.map((c) => cbView(c, who, now)) });
  });
  staff.post('/checkbacks/:orderId/done', (req, res) => {
    h.checkbackSync();
    const id = Number(req.params.orderId); if (!Number.isInteger(id) || id <= 0) throw err('Not found', 404);
    const c = db.prepare('SELECT * FROM checkbacks WHERE order_id = ?').get(id); if (!c) throw err('Not found', 404);
    if (c.done_at) throw err('Already checked back', 409);
    db.prepare('UPDATE checkbacks SET done_at = ?, done_by = ? WHERE order_id = ?').run(nowSql(), req.user.id, id);
    notifyStaff('checkbacks'); res.json({ ok: true });
  });
  // Check-back rate per server: how many of their tables they checked on, and how long after the food came out.
  staff.get('/checkbacks/report', mgr, (req, res) => {
    h.checkbackSync();
    const today = localToday();
    const to = req.query.to ? String(req.query.to) : today; const from = req.query.from ? String(req.query.from) : addDays(to, -13);
    if (!validDay(from) || !validDay(to)) throw err('Bad date');
    if (from > to) throw err('From must be before to');
    if (to > today) throw err('That date is in the future');
    if (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`) > 91 * 86400000) throw err('Pick 92 days or fewer');
    const start = dayBounds(from).start; const end = dayBounds(addDays(to, 1)).start;
    const who = names(); const by = new Map();
    for (const c of db.prepare('SELECT * FROM checkbacks WHERE ready_at >= ? AND ready_at < ? ORDER BY order_id').all(start, end)) {
      const k = c.user_id || 0; const t = by.get(k) || { userId: c.user_id || null, name: who.get(c.user_id) || 'No server', total: 0, done: 0, onTime: 0, mins: 0 };
      t.total += 1;
      if (c.done_at) { t.done += 1; const m = (ms(c.done_at) - ms(c.ready_at)) / 60000; t.mins += m; if (c.done_at <= sqlAt(ms(c.due_at) + 5 * 60_000)) t.onTime += 1; }
      by.set(k, t);
    }
    const list = [...by.values()].map((t) => ({ userId: t.userId, name: t.name, total: t.total, done: t.done, onTime: t.onTime, ratePct: Math.round((t.done / t.total) * 100), avgMinutes: t.done ? Math.round((t.mins / t.done) * 10) / 10 : null }))
      .sort((a, b) => b.ratePct - a.ratePct || b.total - a.total || cmp(a.name, b.name));
    const total = list.reduce((s, x) => s + x.total, 0); const done = list.reduce((s, x) => s + x.done, 0);
    res.json({ from, to, minutes: cbMinutes(), total, done, ratePct: total ? Math.round((done / total) * 100) : 0, list });
  });

  /* ================= booking waitlist ("tell me if a time opens") ================= */
  const wishView = (w, c = null) => ({ id: w.id, day: w.day, from: w.from_time, to: w.to_time, partySize: w.party_size, status: w.status, slot: w.slot || null, createdAt: w.created_at, notifiedAt: w.notified_at || null,
    ...(c ? { customer: c.name, email: c.email, phone: c.phone || '' } : {}) });
  const openIn = (day, from, to) => (h.slotsFor ? h.slotsFor(day, getSettings()) : []).find((s) => s.left > 0 && s.time >= from && s.time <= to) || null;
  h.wishSweep = async () => {
    const today = localToday();
    db.prepare("UPDATE booking_wishes SET status = 'expired' WHERE status = 'active' AND day < ?").run(today);
    const s = getSettings();
    for (const w of db.prepare("SELECT * FROM booking_wishes WHERE status = 'active' ORDER BY id").all()) {
      const slot = openIn(w.day, w.from_time, w.to_time);
      if (!slot) continue;
      db.prepare("UPDATE booking_wishes SET status = 'notified', slot = ?, notified_at = ? WHERE id = ?").run(slot.time, nowSql(), w.id);
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(w.customer_id);
      const msg = `A table opened on ${w.day} at ${slot.time}. Book it before someone else does.`;
      Promise.resolve(pushToCustomer(w.customer_id, { title: `${s.business_name}: a time opened`, body: msg, tag: `wish-${w.id}`, url: '/account' })).catch(() => {});
      if (c?.email && emailEnabled()) emailGuest(c.email, { businessName: s.business_name, subject: `A time opened at ${s.business_name}`, message: msg, link: '', button: 'Book now' }).catch(() => {});
    }
  };
  // a cancellation frees a slot: check the waiting list right away instead of on the next sweep
  const prevCancel = h.onBookingCancel;
  h.onBookingCancel = async (...a) => { const r = prevCancel ? await prevCancel(...a) : null; setTimeout(() => { h.wishSweep().catch(() => {}); }, 0); return r; };
  const requireCustomer = h.requireCustomer;
  app.get('/api/c/bookings/wishes', requireCustomer, (req, res) => {
    const today = localToday();
    res.json({ list: db.prepare("SELECT * FROM booking_wishes WHERE customer_id = ? AND day >= ? AND status IN ('active','notified') ORDER BY day, from_time, id").all(req.customer.id, today).map((w) => wishView(w)) });
  });
  app.post('/api/c/bookings/wishes', requireCustomer, (req, res, next) => {
    try {
      const s = getSettings();
      if (s.booking_enabled !== '1') throw err('Online booking is turned off.', 403);
      const b = parse(z.object({ date: z.string().refine(validDay, 'Pick a date'), from: z.string().regex(TIME, 'Use a time like 18:00'), to: z.string().regex(TIME, 'Use a time like 20:00'), partySize: z.number().int().min(1).max(20).default(2) }), req.body);
      const today = localToday();
      if (b.date < today) throw err('That date has passed');
      if (b.date > addDays(today, Number(s.booking_days_ahead))) throw err('That date is too far ahead');
      if (b.from > b.to) throw err('The earliest time must be before the latest');
      if (!(h.slotsFor ? h.slotsFor(b.date, s) : []).length) throw err('We are not taking bookings that day');
      const open = openIn(b.date, b.from, b.to);
      if (open) throw err(`${open.time} is open now. Book it.`, 409);
      if (db.prepare("SELECT COUNT(*) c FROM booking_wishes WHERE customer_id = ? AND status = 'active'").get(req.customer.id).c >= 3) throw err('You are already waiting on 3 times. Remove one first.', 409);
      if (db.prepare("SELECT 1 FROM booking_wishes WHERE customer_id = ? AND status = 'active' AND day = ?").get(req.customer.id, b.date)) throw err('You are already on the list for that day', 409);
      const id = Number(db.prepare('INSERT INTO booking_wishes (customer_id, day, from_time, to_time, party_size, created_at) VALUES (?,?,?,?,?,?)').run(req.customer.id, b.date, b.from, b.to, b.partySize, nowSql()).lastInsertRowid);
      audit(null, 'booking.wish', `${req.customer.name} ${b.date} ${b.from}-${b.to}`, clientIp(req)); notifyStaff('bookings');
      res.json(wishView(db.prepare('SELECT * FROM booking_wishes WHERE id = ?').get(id)));
    } catch (e) { next(e); }
  });
  app.delete('/api/c/bookings/wishes/:id', requireCustomer, (req, res, next) => {
    try {
      const w = db.prepare('SELECT * FROM booking_wishes WHERE id = ? AND customer_id = ?').get(Number(req.params.id) || 0, req.customer.id); if (!w) throw err('Not found', 404);
      db.prepare("UPDATE booking_wishes SET status = 'cancelled' WHERE id = ?").run(w.id); notifyStaff('bookings');
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  staff.get('/booking-wishes', mgr, async (req, res, next) => {
    try {
      await h.wishSweep();
      const today = localToday();
      const rows = db.prepare("SELECT w.*, c.name, c.email, c.phone FROM booking_wishes w JOIN customers c ON c.id = w.customer_id WHERE w.day >= ? AND w.status IN ('active','notified') ORDER BY w.day, w.from_time, w.id").all(today);
      res.json({ list: rows.map((w) => wishView(w, w)) });
    } catch (e) { next(e); }
  });

  setInterval(() => forEachLocation(() => h.checkbackSweep()).catch(() => {}), 30_000).unref();
  setInterval(() => forEachLocation(() => h.wishSweep()).catch(() => {}), 60_000).unref();
}
