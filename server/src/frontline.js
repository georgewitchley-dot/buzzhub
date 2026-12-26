// Round 37 (frontline): walkouts, server cash-out, overtime pre-approval, employee discount with a monthly cap, and
// catering equipment lent to customers.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz } from './db.js';
import { assertOpen, assertOpenOrder } from './monthclose.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { findUserByPin } from './security.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS walkouts (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER, amount_cents INTEGER NOT NULL, table_label TEXT NOT NULL DEFAULT '', zone TEXT NOT NULL DEFAULT '',
    server_id INTEGER, happened_at TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', camera_ref TEXT NOT NULL DEFAULT '', police_ref TEXT NOT NULL DEFAULT '', recovered_cents INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS server_settles (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, user_id INTEGER NOT NULL, cash_cents INTEGER NOT NULL, cash_tips_cents INTEGER NOT NULL,
    card_tips_cents INTEGER NOT NULL, expected_cents INTEGER NOT NULL, counted_cents INTEGER NOT NULL, over_short_cents INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', settled_by INTEGER, at TEXT NOT NULL,
    UNIQUE (day, user_id));
  CREATE TABLE IF NOT EXISTS ot_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, day TEXT NOT NULL, hours REAL NOT NULL, reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', decided_by INTEGER, decided_at TEXT, used_at TEXT, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS employee_discounts (order_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, cents INTEGER NOT NULL, rung_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cater_gear (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, qty INTEGER NOT NULL, deposit_cents INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS cater_loans (id INTEGER PRIMARY KEY AUTOINCREMENT, gear_id INTEGER NOT NULL, qty INTEGER NOT NULL, client TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '',
    due_date TEXT NOT NULL, deposit_cents INTEGER NOT NULL DEFAULT 0, out_at TEXT NOT NULL, out_by INTEGER, returned_at TEXT, returned_by INTEGER, condition TEXT, refund_cents INTEGER, note TEXT NOT NULL DEFAULT '');
  CREATE INDEX IF NOT EXISTS idx_ot_requests_user ON ot_requests(user_id, day);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const dayField = (msg) => z.string().refine(validDay, msg);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const hourFmt = new Map();
const localHour = (ts) => {
  const tz = currentTz();
  if (!hourFmt.has(tz)) hourFmt.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }));
  return Number(hourFmt.get(tz).format(new Date(`${ts.replace(' ', 'T')}Z`))) % 24;
};
const rangeQ = (q, days) => {
  const today = localToday();
  const to = validDay(q.to) && q.to <= today ? q.to : today;
  let from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -(days - 1));
  if (from < addDays(to, -365)) from = addDays(to, -365);
  return { from, to, start: dayBounds(from).start, end: dayBounds(to).end };
};
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function registerFrontline({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const tellMgrs = (title, body, url) => pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: ${title}`, body, tag: url, url }).catch(() => {});

  /* ================= walkouts ================= */
  const woSchema = z.object({ orderId: z.number().int().nullable().default(null), amountCents: z.number().int().min(1).max(10_000_000).optional(), serverId: z.number().int().nullable().default(null),
    tableLabel: z.string().trim().max(20).default(''), description: z.string().trim().max(300).default(''), cameraRef: z.string().trim().max(80).default(''), policeRef: z.string().trim().max(40).default('') });
  staff.post('/walkouts', mgr, (req, res) => {
    const b = parse(woSchema, req.body);
    let amount = b.amountCents; let table = b.tableLabel; let zone = ''; let server = b.serverId; let when = nowSql(); let orderTotal = null;
    if (b.orderId) {
      const o = db.prepare('SELECT o.*, t.label, t.zone FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?').get(b.orderId);
      if (!o) throw err('Order not found', 404);
      if (o.paid_at || o.status === 'paid') throw err('That order is paid', 409);
      if (o.status === 'void') throw err('That order is void', 409);
      if (db.prepare('SELECT 1 FROM walkouts WHERE order_id = ?').get(o.id)) throw err('That walkout is already logged', 409);
      orderTotal = o.total_cents;
      amount = o.subtotal_cents - o.discount_cents + o.tax_cents + (o.fee_cents || 0) - (o.gift_cents || 0);
      table = o.label || table; zone = o.zone || ''; server = o.created_by ?? server;
    } else if (!amount) throw err('Pick the order, or enter the amount');
    else if (table) zone = db.prepare('SELECT zone FROM tables WHERE label = ? ORDER BY id LIMIT 1').get(table)?.zone || '';
    if (server && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(server)) throw err('Pick a server');
    // void the order only once every check has passed, so a refused walkout leaves the order open
    if (b.orderId) db.transaction(() => {
      db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").run(b.orderId);
      db.prepare('INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, approved_by, at) VALUES (?,?,?,?,?,?,?,?)').run('void', b.orderId, orderTotal, 'other', 'Walkout', req.user.id, null, when);
    })();
    const id = db.prepare('INSERT INTO walkouts (order_id, amount_cents, table_label, zone, server_id, happened_at, description, camera_ref, police_ref, created_by, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(b.orderId, amount, table, zone, server, when, b.description, b.cameraRef, b.policeRef, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'walkout.log', `${table || 'no table'} ${money(amount)}`, clientIp(req));
    tellMgrs('walkout', `${table ? `Table ${table}` : 'A guest'} left without paying ${money(amount)}.`, '/walkouts');
    notifyStaff('orders'); res.json({ id, amountCents: amount });
  });
  staff.post('/walkouts/:id/recovered', mgr, (req, res) => {
    const w = db.prepare('SELECT * FROM walkouts WHERE id = ?').get(idParam(req)); if (!w) throw err('Not found', 404);
    const b = parse(z.object({ cents: z.number().int().min(0).max(10_000_000) }), req.body);
    if (b.cents > w.amount_cents) throw err('That is more than the walkout');
    db.prepare('UPDATE walkouts SET recovered_cents = ? WHERE id = ?').run(b.cents, w.id);
    audit(req.user, 'walkout.recovered', `#${w.id} ${money(b.cents)}`, clientIp(req)); notifyStaff('orders'); res.json({ ok: true });
  });
  staff.delete('/walkouts/:id', mgr, (req, res) => {
    const w = db.prepare('SELECT * FROM walkouts WHERE id = ?').get(idParam(req)); if (!w) throw err('Not found', 404);
    if (w.order_id) throw err('This walkout closed an order. Keep it for the record.', 409);
    db.prepare('DELETE FROM walkouts WHERE id = ?').run(w.id); audit(req.user, 'walkout.delete', `#${w.id}`, clientIp(req)); notifyStaff('orders'); res.json({ ok: true });
  });
  staff.get('/walkouts', mgr, (req, res) => {
    const r = rangeQ(req.query, 90);
    const list = db.prepare('SELECT w.*, u.name server FROM walkouts w LEFT JOIN users u ON u.id = w.server_id WHERE w.happened_at >= ? AND w.happened_at < ? ORDER BY w.happened_at DESC, w.id DESC').all(r.start, r.end);
    const group = (key) => { const m = new Map(); for (const w of list) { const k = key(w); const g = m.get(k) || { label: k, count: 0, lostCents: 0 }; g.count += 1; g.lostCents += w.amount_cents - w.recovered_cents; m.set(k, g); } return [...m.values()].sort((a, b) => b.count - a.count || b.lostCents - a.lostCents || cmp(a.label, b.label)); };
    const hours = new Map(); for (const w of list) { const hr = localHour(w.happened_at); hours.set(hr, (hours.get(hr) || 0) + 1); }
    res.json({ from: r.from, to: r.to, walkouts: list, totals: { count: list.length, amountCents: list.reduce((a, w) => a + w.amount_cents, 0), recoveredCents: list.reduce((a, w) => a + w.recovered_cents, 0) },
      byServer: group((w) => w.server || 'Unknown'), byZone: group((w) => w.zone || 'No section'), byHour: [...hours.entries()].sort((a, b) => a[0] - b[0]).map(([hour, count]) => ({ hour, count })) });
  });

  /* ================= server cash-out ================= */
  // The numbers come from the server checkout (station.js h.serverCheckout), so this page and the Server checkouts panel
  // always agree; this adds the count, the over / short and the sign-off.
  const serverDay = (day) => {
    const { start, end } = dayBounds(day);
    const rows = db.prepare(`SELECT DISTINCT o.created_by uid, u.name FROM orders o JOIN users u ON u.id = o.created_by
      WHERE o.paid_at >= ? AND o.paid_at < ? AND o.status <> 'void' AND o.driver_id IS NULL`).all(start, end);
    const settles = Object.fromEntries(db.prepare('SELECT s.*, u.name settled_by_name FROM server_settles s LEFT JOIN users u ON u.id = s.settled_by WHERE s.day = ?').all(day).map((s) => [s.user_id, s]));
    return rows.sort((a, b) => cmp(a.name, b.name) || a.uid - b.uid).map((r) => {
      const c = h.serverCheckout(r.uid, day); const s = settles[r.uid];
      return { userId: r.uid, name: r.name, checks: c.checks, cashCents: c.cashCollectedCents, cashTipsCents: c.cashTipsCents, cardTipsCents: c.cardTipsCents, expectedCents: c.dueToHouseCents,
        settled: s ? { id: s.id, countedCents: s.counted_cents, expectedCents: s.expected_cents, overShortCents: s.over_short_cents, note: s.note, by: s.settled_by_name, at: s.at } : null };
    });
  };
  const dayQ = (q) => { const d = validDay(q) ? q : localToday(); if (d > localToday()) throw err('That date is in the future'); return d; };
  staff.get('/server-cashout', mgr, (req, res) => {
    const day = dayQ(req.query.day); const list = serverDay(day);
    res.json({ day, servers: list, totals: { cashCents: list.reduce((a, s) => a + s.cashCents, 0), cardTipsCents: list.reduce((a, s) => a + s.cardTipsCents, 0), expectedCents: list.reduce((a, s) => a + s.expectedCents, 0),
      open: list.filter((s) => !s.settled).length, overShortCents: list.reduce((a, s) => a + (s.settled?.overShortCents || 0), 0) } });
  });
  staff.post('/server-cashout/settle', mgr, (req, res) => {
    const b = parse(z.object({ userId: z.number().int(), day: dayField('Pick a valid date').optional(), countedCents: z.number().int().min(-10_000_000).max(10_000_000), note: z.string().trim().max(200).default('') }), req.body);
    const day = dayQ(b.day); assertOpen(day); // round 62
    const s = serverDay(day).find((x) => x.userId === b.userId);
    if (!s) throw err('That server closed no checks that day', 404);
    if (s.settled) throw err('That server is already cashed out for the day', 409);
    const over = b.countedCents - s.expectedCents;
    if (over !== 0 && !b.note) throw err(`The count is ${over > 0 ? 'over' : 'short'} by ${money(Math.abs(over))}. Add a note.`);
    const id = db.prepare('INSERT INTO server_settles (day, user_id, cash_cents, cash_tips_cents, card_tips_cents, expected_cents, counted_cents, over_short_cents, note, settled_by, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(day, b.userId, s.cashCents, s.cashTipsCents, s.cardTipsCents, s.expectedCents, b.countedCents, over, b.note, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'server.cashout', `${s.name} ${day}: ${money(b.countedCents)} vs ${money(s.expectedCents)}`, clientIp(req)); notifyStaff('orders'); res.json({ id, overShortCents: over });
  });
  staff.delete('/server-cashout/settle/:id', mgr, (req, res) => {
    const s = db.prepare('SELECT * FROM server_settles WHERE id = ?').get(idParam(req)); if (!s) throw err('Not found', 404);
    assertOpen(s.day); // round 62
    db.prepare('DELETE FROM server_settles WHERE id = ?').run(s.id); audit(req.user, 'server.cashout_undo', `user ${s.user_id} ${s.day}`, clientIp(req)); notifyStaff('orders'); res.json({ ok: true });
  });

  /* ================= overtime pre-approval ================= */
  const otSchema = z.object({ day: dayField('Pick a valid date'), hours: z.number().min(0.25).max(16), reason: z.string().trim().min(1, 'Say why').max(200) });
  staff.post('/me/ot-requests', (req, res) => {
    const b = parse(otSchema, req.body);
    if (b.day < localToday()) throw err('Pick today or a later day');
    if (b.day > addDays(localToday(), 30)) throw err('Ask at most 30 days ahead');
    if (db.prepare("SELECT 1 FROM ot_requests WHERE user_id = ? AND day = ? AND status IN ('pending','approved')").get(req.user.id, b.day)) throw err('You already asked for that day', 409);
    const id = db.prepare('INSERT INTO ot_requests (user_id, day, hours, reason, at) VALUES (?,?,?,?,?)').run(req.user.id, b.day, b.hours, b.reason, nowSql()).lastInsertRowid;
    audit(req.user, 'overtime.request', `${b.day} +${b.hours}h`, clientIp(req));
    tellMgrs('overtime request', `${req.user.name} asks to work ${b.hours} extra hours on ${b.day}: ${b.reason}`, '/overtime-requests');
    notifyStaff('shifts'); res.json({ id });
  });
  staff.get('/me/ot-requests', (req, res) => res.json(db.prepare('SELECT r.*, u.name decided_by_name FROM ot_requests r LEFT JOIN users u ON u.id = r.decided_by WHERE r.user_id = ? AND r.day >= ? ORDER BY r.day, r.id').all(req.user.id, addDays(localToday(), -14))));
  staff.delete('/me/ot-requests/:id', (req, res) => {
    const r = db.prepare("UPDATE ot_requests SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status IN ('pending','approved') AND used_at IS NULL").run(idParam(req), req.user.id);
    if (!r.changes) throw err('Nothing to cancel', 409); notifyStaff('shifts'); res.json({ ok: true });
  });
  staff.get('/ot-requests', mgr, (req, res) => {
    const list = db.prepare(`SELECT r.*, u.name, d.name decided_by_name FROM ot_requests r JOIN users u ON u.id = r.user_id LEFT JOIN users d ON d.id = r.decided_by
      WHERE r.status = 'pending' OR r.day >= ? ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.day, r.id LIMIT 200`).all(addDays(localToday(), -14));
    res.json({ otGuard: getSettings().ot_guard === '1', requests: list });
  });
  staff.post('/ot-requests/:id/decide', mgr, (req, res) => {
    const b = parse(z.object({ approve: z.boolean() }), req.body);
    const r = db.prepare('SELECT r.*, u.name FROM ot_requests r JOIN users u ON u.id = r.user_id WHERE r.id = ?').get(idParam(req)); if (!r) throw err('Not found', 404);
    if (r.status !== 'pending') throw err('Already decided', 409);
    if (r.user_id === req.user.id && req.user.role !== 'owner') throw err('Another manager has to decide your own request', 403);
    db.prepare('UPDATE ot_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(b.approve ? 'approved' : 'declined', req.user.id, nowSql(), r.id);
    audit(req.user, b.approve ? 'overtime.preapprove' : 'overtime.decline', `${r.name} ${r.day} +${r.hours}h`, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: `Overtime ${b.approve ? 'approved' : 'declined'}`, body: `${req.user.name} ${b.approve ? 'approved' : 'declined'} your ${r.hours} extra hours on ${r.day}.`, tag: 'team', url: '/my-shifts' }, r.user_id).catch(() => {});
    notifyStaff('shifts'); res.json({ ok: true });
  });
  // An approved request for today lets the clock-in overtime guard (crew.js) through without a manager PIN.
  const guard = h.punchGuard;
  if (guard) {
    h.punchGuard = async (args) => {
      if (['in', 'auto'].includes(args.action) && !args.approvedBy && !args.managerPin) {
        const pre = db.prepare("SELECT r.*, u.name decided_name FROM ot_requests r LEFT JOIN users u ON u.id = r.decided_by WHERE r.user_id = ? AND r.day = ? AND r.status = 'approved' ORDER BY r.id DESC LIMIT 1").get(args.user.id, localToday());
        if (pre) {
          try { return await guard(args); } catch (e) {
            if (!e.needsManager || !e.overtime) throw e;
            if (args.where !== 'check') db.prepare('UPDATE ot_requests SET used_at = COALESCE(used_at, ?) WHERE id = ?').run(nowSql(), pre.id);
            if (args.where !== 'check') audit(args.user, 'overtime.preapproved', `${args.user.name}: ${e.overtime.projected} h, approved ahead by ${pre.decided_name || 'a manager'}`, args.ip);
            return { approvedBy: pre.decided_name || 'a manager', preApproved: true };
          }
        }
      }
      return guard(args);
    };
  }

  /* ================= employee discount ================= */
  const monthStart = () => dayBounds(`${localToday().slice(0, 8)}01`).start;
  const usedBy = (uid) => db.prepare('SELECT COALESCE(SUM(cents),0) c FROM employee_discounts WHERE user_id = ? AND at >= ?').get(uid, monthStart()).c;
  staff.post('/orders/:id/employee-discount', async (req, res) => {
    const s = getSettings(); const pct = Number(s.employee_discount_pct) || 0; const cap = Number(s.employee_discount_cap_cents) || 0;
    if (!pct) throw err('The employee discount is off. Turn it on in Settings.', 409);
    const b = parse(z.object({ pin: z.string().regex(/^\d{4,8}$/, 'Enter the PIN of the person it is for') }), req.body);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(idParam(req)); if (!o) throw err('Not found', 404);
    if (o.status === 'void') throw err('That order is void', 409);
    if (o.paid_at) throw err('That order is paid', 409);
    if (db.prepare('SELECT 1 FROM employee_discounts WHERE order_id = ?').get(o.id)) throw err('This order already has an employee discount', 409);
    assertOpenOrder(o); // round 62
    const who = await findUserByPin(b.pin); if (!who) throw err('Wrong PIN', 401);
    const sub = db.prepare('SELECT COALESCE(SUM(qty * price_cents),0) c FROM order_items WHERE order_id = ?').get(o.id).c;
    const room = sub - Math.min(o.discount_cents, sub); if (room <= 0) throw err('Nothing left to discount', 409);
    let amount = Math.round((room * pct) / 100);
    if (cap) { const left = Math.max(0, cap - usedBy(who.id)); if (!left) throw err(`${who.name} has used their ${money(cap)} employee discount for this month`, 409); amount = Math.min(amount, left); }
    const disc = Math.min(o.discount_cents, sub) + amount;
    const tax = o.tax_exempt ? 0 : Math.round(((sub - disc) * Number(s.tax_rate)) / 100);
    const total = sub - disc + tax + (o.fee_cents || 0);
    db.transaction(() => {
      db.prepare('UPDATE orders SET subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ? WHERE id = ?').run(sub, disc, tax, total, o.id);
      db.prepare('INSERT INTO employee_discounts (order_id, user_id, cents, rung_by, at) VALUES (?,?,?,?,?)').run(o.id, who.id, amount, req.user.id, nowSql());
    })();
    audit(req.user, 'order.employee_discount', `#${o.number} ${who.name} ${money(amount)}`, clientIp(req)); notifyStaff('orders');
    res.json({ ok: true, name: who.name, discountCents: amount, totalCents: total, leftCents: cap ? Math.max(0, cap - usedBy(who.id)) : null });
  });
  staff.get('/employee-discounts', mgr, (req, res) => {
    const s = getSettings(); const cap = Number(s.employee_discount_cap_cents) || 0;
    const rows = db.prepare('SELECT d.user_id, u.name, COUNT(*) n, SUM(d.cents) c FROM employee_discounts d JOIN users u ON u.id = d.user_id WHERE d.at >= ? GROUP BY d.user_id, u.name ORDER BY c DESC, u.name').all(monthStart());
    const recent = db.prepare('SELECT d.order_id, o.number, d.cents, d.at, u.name, r.name rung_by_name FROM employee_discounts d JOIN users u ON u.id = d.user_id LEFT JOIN users r ON r.id = d.rung_by LEFT JOIN orders o ON o.id = d.order_id ORDER BY d.at DESC, d.order_id DESC LIMIT 30').all();
    res.json({ pct: Number(s.employee_discount_pct) || 0, capCents: cap, month: localToday().slice(0, 7), people: rows.map((r) => ({ userId: r.user_id, name: r.name, orders: r.n, usedCents: r.c, leftCents: cap ? Math.max(0, cap - r.c) : null })),
      totalCents: rows.reduce((a, r) => a + r.c, 0), recent });
  });

  /* ================= catering equipment loans ================= */
  const gearSchema = z.object({ name: z.string().trim().min(1, 'Name it').max(60), qty: z.number().int().min(1).max(1000), depositCents: z.number().int().min(0).max(1_000_000).default(0), active: z.boolean().default(true) });
  const outQty = (gid) => db.prepare('SELECT COALESCE(SUM(qty),0) n FROM cater_loans WHERE gear_id = ? AND returned_at IS NULL').get(gid).n;
  staff.get('/cater-gear', mgr, (req, res) => {
    const today = localToday();
    const gear = db.prepare('SELECT * FROM cater_gear ORDER BY active DESC, name, id').all().map((g) => ({ id: g.id, name: g.name, qty: g.qty, depositCents: g.deposit_cents, active: Boolean(g.active), out: outQty(g.id), available: g.qty - outQty(g.id) }));
    const loans = db.prepare(`SELECT l.*, g.name gear FROM cater_loans l JOIN cater_gear g ON g.id = l.gear_id WHERE l.returned_at IS NULL OR l.returned_at >= ? ORDER BY l.returned_at IS NOT NULL, l.due_date, l.id`).all(dayBounds(addDays(today, -30)).start)
      .map((l) => ({ ...l, overdue: !l.returned_at && l.due_date < today }));
    res.json({ gear, loans, overdue: loans.filter((l) => l.overdue).length, depositsHeldCents: loans.filter((l) => !l.returned_at).reduce((a, l) => a + l.deposit_cents, 0) });
  });
  staff.post('/cater-gear', mgr, (req, res) => {
    const b = parse(gearSchema, req.body);
    const id = db.prepare('INSERT INTO cater_gear (name, qty, deposit_cents, active) VALUES (?,?,?,?)').run(b.name, b.qty, b.depositCents, b.active ? 1 : 0).lastInsertRowid;
    audit(req.user, 'catergear.add', b.name, clientIp(req)); notifyStaff('catering'); res.json({ id });
  });
  staff.put('/cater-gear/:id', mgr, (req, res) => {
    const g = db.prepare('SELECT * FROM cater_gear WHERE id = ?').get(idParam(req)); if (!g) throw err('Not found', 404);
    const b = parse(gearSchema, req.body);
    if (b.qty < outQty(g.id)) throw err(`${outQty(g.id)} are out on loan right now`, 409);
    db.prepare('UPDATE cater_gear SET name = ?, qty = ?, deposit_cents = ?, active = ? WHERE id = ?').run(b.name, b.qty, b.depositCents, b.active ? 1 : 0, g.id);
    audit(req.user, 'catergear.edit', b.name, clientIp(req)); notifyStaff('catering'); res.json({ ok: true });
  });
  staff.post('/cater-loans', mgr, (req, res) => {
    const b = parse(z.object({ gearId: z.number().int(), qty: z.number().int().min(1).max(1000), client: z.string().trim().min(1, 'Who is borrowing it?').max(80), phone: z.string().trim().max(20).default(''),
      dueDate: dayField('Pick a valid return date'), depositCents: z.number().int().min(0).max(10_000_000).optional(), note: z.string().trim().max(200).default('') }), req.body);
    const g = db.prepare('SELECT * FROM cater_gear WHERE id = ? AND active = 1').get(b.gearId); if (!g) throw err('Pick a piece of equipment');
    if (b.dueDate < localToday()) throw err('The return date has passed');
    const avail = g.qty - outQty(g.id); if (b.qty > avail) throw err(`Only ${avail} ${g.name} available`, 409);
    const dep = b.depositCents ?? g.deposit_cents * b.qty;
    const id = db.prepare('INSERT INTO cater_loans (gear_id, qty, client, phone, due_date, deposit_cents, out_at, out_by, note) VALUES (?,?,?,?,?,?,?,?,?)').run(g.id, b.qty, b.client, b.phone, b.dueDate, dep, nowSql(), req.user.id, b.note).lastInsertRowid;
    audit(req.user, 'catergear.lend', `${b.qty} ${g.name} to ${b.client}`, clientIp(req)); notifyStaff('catering'); res.json({ id, depositCents: dep });
  });
  staff.post('/cater-loans/:id/return', mgr, (req, res) => {
    const l = db.prepare('SELECT l.*, g.name gear FROM cater_loans l JOIN cater_gear g ON g.id = l.gear_id WHERE l.id = ?').get(idParam(req)); if (!l) throw err('Not found', 404);
    if (l.returned_at) throw err('Already returned', 409);
    const b = parse(z.object({ condition: z.enum(['ok', 'damaged', 'missing']), refundCents: z.number().int().min(0).max(10_000_000).optional(), note: z.string().trim().max(200).default('') }), req.body);
    const refund = b.refundCents ?? (b.condition === 'ok' ? l.deposit_cents : 0);
    if (refund > l.deposit_cents) throw err('That is more than the deposit');
    if (b.condition !== 'ok' && !b.note) throw err('Say what was wrong');
    db.prepare('UPDATE cater_loans SET returned_at = ?, returned_by = ?, condition = ?, refund_cents = ?, note = CASE WHEN ? = \'\' THEN note ELSE ? END WHERE id = ?').run(nowSql(), req.user.id, b.condition, refund, b.note, b.note, l.id);
    audit(req.user, 'catergear.return', `${l.qty} ${l.gear} from ${l.client}: ${b.condition}`, clientIp(req)); notifyStaff('catering'); res.json({ ok: true, refundCents: refund, keptCents: l.deposit_cents - refund });
  });
}
