// Command Center sign-in: owners and managers can sign in from anywhere at /command with their own email and
// password, like the owner Command Center in the other apps. The PIN lock screen stays the way in at the store.
// Two-step codes and device approval (guard.js) apply the same way as after a PIN.
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db, getSettings, setSettings, audit, registerSchema } from './db.js';
import { ROLE_RANK } from './security.js';

registerSchema((db) => {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('login_email')) db.exec('ALTER TABLE users ADD COLUMN login_email TEXT');
  if (!cols.includes('pw_hash')) db.exec('ALTER TABLE users ADD COLUMN pw_hash TEXT');
  if (!cols.includes('pw_set_at')) db.exec('ALTER TABLE users ADD COLUMN pw_set_at TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_email ON users(login_email) WHERE login_email IS NOT NULL');
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
// Compared against when no account matches, so a wrong email takes as long as a wrong password.
const DUMMY = bcrypt.hashSync('not-a-real-password-for-timing', 12);

export function registerCommand({ app, staff, h }) {
  const { wrap, parse, idParam, clientIp, requireAuth, notifyStaff, authLimiter, issueSession, loginBlocked, recordLoginFail, clearLoginFails } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');

  app.post('/api/auth/password', authLimiter, wrap(async (req, res) => {
    const ip = clientIp(req);
    const wait = loginBlocked(ip);
    if (wait) return res.status(429).json({ error: `Too many tries. Try again in ${wait}s.`, lockedFor: wait });
    if (getSettings().command_login === '0') return res.status(403).json({ error: 'Signing in from outside the store is turned off. Ask the owner.' });
    const b = parse(z.object({ email: z.string().trim().max(200), password: z.string().max(200) }), req.body);
    const user = db.prepare('SELECT * FROM users WHERE login_email = ? AND active = 1').get(b.email.toLowerCase());
    const ok = await bcrypt.compare(b.password, user?.pw_hash || DUMMY);
    if (!user || !user.pw_hash || !ok || ROLE_RANK[user.role] < ROLE_RANK.manager) {
      const r = recordLoginFail(ip);
      audit(null, 'auth.fail', `Command Center sign-in${user ? ` for ${user.name}` : ''} (${r.remaining} left)`, ip);
      return res.status(401).json({ error: r.lockedFor ? `Too many tries. Locked for ${r.lockedFor}s.` : 'Wrong email or password', remaining: r.remaining, lockedFor: r.lockedFor });
    }
    if (!h.authGate(req, res, user)) return;
    clearLoginFails(ip);
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowSql(), user.id);
    issueSession(res, user);
    audit(user, 'auth.login', 'Command Center (email and password)', ip);
    res.json({ user: { id: user.id, name: user.name, role: user.role } });
  }));

  staff.get('/me/login', mgr, (req, res) => {
    const u = db.prepare('SELECT login_email, pw_hash, pw_set_at FROM users WHERE id = ?').get(req.user.id);
    res.json({ email: u.login_email || '', hasPassword: Boolean(u.pw_hash), setAt: u.pw_set_at || null, enabled: getSettings().command_login !== '0' });
  });
  staff.put('/me/login', mgr, wrap(async (req, res) => {
    const b = parse(z.object({ email: z.string().trim().toLowerCase().email('Enter a valid email').max(200), password: z.string().max(200).default(''), pin: z.string().max(8) }), req.body);
    const wait = loginBlocked(clientIp(req));
    if (wait) return res.status(429).json({ error: `Too many tries. Try again in ${wait}s.`, lockedFor: wait });
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!(await bcrypt.compare(b.pin, u.pin_hash))) { recordLoginFail(clientIp(req)); throw err('Your PIN is not right', 401); }
    if (!b.password && !u.pw_hash) throw err('Choose a password');
    if (b.password && b.password.length < 10) throw err('Use at least 10 characters for the password');
    if (b.password && b.password.toLowerCase() === b.email) throw err('The password cannot be your email');
    const taken = db.prepare('SELECT id FROM users WHERE login_email = ? AND id <> ?').get(b.email, u.id);
    if (taken) throw err('Someone else already uses that email', 409);
    if (b.password) db.prepare('UPDATE users SET login_email = ?, pw_hash = ?, pw_set_at = ? WHERE id = ?').run(b.email, await bcrypt.hash(b.password, 12), nowSql(), u.id);
    else db.prepare('UPDATE users SET login_email = ? WHERE id = ?').run(b.email, u.id);
    audit(req.user, 'security.command_login', b.password ? 'set email and password' : 'changed email', clientIp(req));
    h.alertOwners?.(`${getSettings().business_name}: Command Center sign-in`, `${u.name} ${b.password ? 'set a Command Center password' : 'changed their Command Center email'}.`);
    notifyStaff('security'); res.json({ ok: true });
  }));
  staff.delete('/me/login', mgr, (req, res) => {
    db.prepare('UPDATE users SET login_email = NULL, pw_hash = NULL, pw_set_at = NULL WHERE id = ?').run(req.user.id);
    audit(req.user, 'security.command_login', 'removed', clientIp(req)); notifyStaff('security'); res.json({ ok: true });
  });
  staff.get('/command-logins', owner, (req, res) => {
    res.json(db.prepare("SELECT id, name, role, login_email, pw_set_at, last_login_at FROM users WHERE active = 1 AND role IN ('owner','manager') ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, name, id").all()
      .map((u) => ({ userId: u.id, name: u.name, role: u.role, email: u.login_email || '', hasPassword: Boolean(u.pw_set_at), setAt: u.pw_set_at || null, lastLoginAt: u.last_login_at || null })));
  });
  staff.post('/command-logins/enabled', owner, (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    setSettings({ command_login: on ? '1' : '0' });
    audit(req.user, 'security.command_login', on ? 'turned on' : 'turned off', clientIp(req)); notifyStaff('security'); res.json({ ok: true });
  });
  staff.delete('/users/:id/login', owner, (req, res) => {
    const u = db.prepare('SELECT id, name FROM users WHERE id = ?').get(idParam(req)); if (!u) throw err('Not found', 404);
    db.prepare('UPDATE users SET login_email = NULL, pw_hash = NULL, pw_set_at = NULL, session_version = session_version + 1 WHERE id = ?').run(u.id);
    audit(req.user, 'security.command_login', `removed for ${u.name}`, clientIp(req)); notifyStaff('security'); res.json({ ok: true });
  });
  /* The Command Center overview: sales against the period before, what is on the menu and what is off or
     sold out, online ordering, best sellers and customers, in one call for the phone. */
  const shift = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  staff.get('/command/overview', mgr, (req, res) => {
    const today = db.prepare('SELECT localtoday() d').get().d;
    const paid = "paid_at IS NOT NULL AND status <> 'void'";
    const span = (from, to) => {
      const r = db.prepare(`SELECT COALESCE(SUM(total_cents),0) cents, COUNT(*) checks FROM orders WHERE ${paid} AND localdate(paid_at) BETWEEN ? AND ?`).get(from, to);
      return { cents: r.cents, checks: r.checks };
    };
    const t = span(today, today); const y = span(shift(today, -1), shift(today, -1));
    const w = span(shift(today, -6), today); const wp = span(shift(today, -13), shift(today, -7));
    const m = span(shift(today, -29), today); const mp = span(shift(today, -59), shift(today, -30));
    const byDay = new Map(db.prepare(`SELECT localdate(paid_at) d, SUM(total_cents) cents, COUNT(*) checks FROM orders WHERE ${paid} AND localdate(paid_at) BETWEEN ? AND ? GROUP BY d`).all(shift(today, -13), today).map((r) => [r.d, r]));
    const days = Array.from({ length: 14 }, (_, i) => { const d = shift(today, i - 13); const r = byDay.get(d); return { d, cents: r ? r.cents : 0, checks: r ? r.checks : 0 }; });
    const channels = db.prepare(`SELECT COALESCE(source,'staff') source, SUM(total_cents) cents, COUNT(*) checks FROM orders WHERE ${paid} AND localdate(paid_at) BETWEEN ? AND ? GROUP BY 1 ORDER BY cents DESC, source`).all(shift(today, -29), today);
    const top = db.prepare(`SELECT oi.name, SUM(oi.qty) qty FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND localdate(o.paid_at) BETWEEN ? AND ? GROUP BY oi.name ORDER BY qty DESC, oi.name LIMIT 8`).all(shift(today, -29), today);
    const items = db.prepare('SELECT id, name, category, price_cents, active, stock, low_stock FROM menu_items ORDER BY category, sort, id').all();
    const pick = (x) => ({ id: x.id, name: x.name, category: x.category, priceCents: x.price_cents, stock: x.stock });
    const off = items.filter((x) => !x.active); const on = items.filter((x) => x.active);
    const soldOut = on.filter((x) => x.stock !== null && x.stock <= 0); const low = on.filter((x) => x.stock !== null && x.stock > 0 && x.stock <= x.low_stock);
    const rush = h.rushState ? h.rushState() : { level: 'normal' };
    const cust = db.prepare("SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN localdate(created_at) >= ? THEN 1 ELSE 0 END),0) new30 FROM customers").get(shift(today, -29));
    res.json({
      today, sales: { today: t, yesterday: y, week: w, weekBefore: wp, month: m, monthBefore: mp, avgCheckCents: m.checks ? Math.round(m.cents / m.checks) : 0 },
      days, channels, top,
      products: { total: items.length, active: on.length, off: off.length, soldOut: soldOut.length, low: low.length, offItems: off.map(pick), soldOutItems: soldOut.map(pick), lowItems: low.map(pick) },
      online: { level: rush.level || 'normal', manual: Boolean(rush.manual), until: rush.until || null, reason: rush.reason || '', enabled: getSettings().online_enabled === '1' },
      customers: { total: cust.total, new30: cust.new30 },
      openOrders: db.prepare("SELECT COUNT(*) c FROM orders WHERE status IN ('open','sent','ready')").get().c,
    });
  });
}
