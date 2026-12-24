// Command Center sign-in: owners and managers can sign in from anywhere at /command with their own email and
// password, like the owner Command Center in the other apps. The PIN lock screen stays the way in at the store.
// Two-step codes and device approval (guard.js) apply the same way as after a PIN.
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db, getSettings, setSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { activeRules } from './plus.js';
import { ROLE_RANK } from './security.js';

registerSchema((db) => {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('login_email')) db.exec('ALTER TABLE users ADD COLUMN login_email TEXT');
  if (!cols.includes('pw_hash')) db.exec('ALTER TABLE users ADD COLUMN pw_hash TEXT');
  if (!cols.includes('pw_set_at')) db.exec('ALTER TABLE users ADD COLUMN pw_set_at TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_email ON users(login_email) WHERE login_email IS NOT NULL');
  // Each person's own Command Center layout: which sections show, in what order.
  db.exec('CREATE TABLE IF NOT EXISTS command_layouts (user_id INTEGER PRIMARY KEY, sections TEXT NOT NULL, updated_at TEXT NOT NULL)');
  // The owner's sales goal for each weekday (0 = Sunday), for the goal line on Sales by the hour.
  db.exec('CREATE TABLE IF NOT EXISTS command_goals (wd INTEGER PRIMARY KEY, cents INTEGER NOT NULL)');
  db.exec("CREATE TABLE IF NOT EXISTS command_goal_days (day TEXT PRIMARY KEY, cents INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '')");
  // One push a day about yesterday against its goal; the goal is kept as it was that day.
  db.exec('CREATE TABLE IF NOT EXISTS command_goal_results (day TEXT PRIMARY KEY, goal_cents INTEGER NOT NULL, sales_cents INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL)');
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
// Compared against when no account matches, so a wrong email takes as long as a wrong password.
const DUMMY = bcrypt.hashSync('not-a-real-password-for-timing', 12);

// Who was on the clock in each hour of today: every shift is walked in five-minute steps from its clock-in to its
// clock-out (or now), and each step that falls on today marks its hour. Shifts left open count back 36 hours at most.
// Shared with the "send someone home" nudge (nudges.js).
const STEP = 5 * 60 * 1000;
const addDay = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export function staffByHour(today) { // today: any local day, YYYY-MM-DD
  const tz = currentTz();
  const dayF = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const hourF = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
  const out = Array.from({ length: 24 }, () => new Set());
  const now = Date.now();
  const ms = (ts) => Date.parse(`${String(ts).replace(' ', 'T')}Z`);
  const lo = ms(`${addDay(today, -1)} 00:00:00`);
  for (const s of db.prepare('SELECT user_id, clock_in, clock_out FROM shifts WHERE (clock_out IS NULL OR clock_out >= ?) AND clock_in < ? ORDER BY id').all(`${addDay(today, -1)} 00:00:00`, `${addDay(today, 2)} 00:00:00`)) {
    const end = Math.min(s.clock_out ? ms(s.clock_out) : now, now);
    // A closed shift is walked from the day before at the earliest; one left open counts back 36 hours at most.
    const start = s.clock_out ? Math.max(ms(s.clock_in), lo) : Math.max(ms(s.clock_in), now - 36 * 3600 * 1000);
    if (!(start < end)) continue;
    for (let t = start; t < end; t += STEP) {
      const d = new Date(t);
      if (dayF.format(d) === today) out[Number(hourF.format(d))].add(s.user_id);
    }
  }
  return out;
}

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
  const overviewData = () => {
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
    return {
      today, sales: { today: t, yesterday: y, week: w, weekBefore: wp, month: m, monthBefore: mp, avgCheckCents: m.checks ? Math.round(m.cents / m.checks) : 0 },
      days, channels, top,
      products: { total: items.length, active: on.length, off: off.length, soldOut: soldOut.length, low: low.length, offItems: off.map(pick), soldOutItems: soldOut.map(pick), lowItems: low.map(pick) },
      online: { level: rush.level || 'normal', manual: Boolean(rush.manual), until: rush.until || null, reason: rush.reason || '', enabled: getSettings().online_enabled === '1' },
      customers: { total: cust.total, new30: cust.new30 },
      openOrders: db.prepare("SELECT COUNT(*) c FROM orders WHERE status IN ('open','sent','ready')").get().c,
      close: lastClose(), priceRules: priceRulesNow(),
    };
  };
  h.commandOverview = overviewData; // autopilot.js: Today and the Watchkeel link
  staff.get('/command/overview', mgr, (req, res) => res.json(overviewData()));

  /* Last night's close: the closing checklists of the latest day that has any, the last drawer closed, and
     temperatures out of range in the last 24 hours. Read from the existing checklists, cash drawer and temp logs. */
  const lastClose = () => {
    const last = db.prepare("SELECT r.day FROM checklist_runs r JOIN checklist_templates t ON t.id = r.template_id WHERE t.kind = 'close' ORDER BY r.day DESC LIMIT 1").get();
    let checklists = [];
    if (last) {
      checklists = db.prepare("SELECT t.name, t.items, r.done, r.completed_at, u.name by_name FROM checklist_runs r JOIN checklist_templates t ON t.id = r.template_id LEFT JOIN users u ON u.id = r.completed_by WHERE t.kind = 'close' AND r.day = ? ORDER BY t.sort, t.id").all(last.day)
        .map((r) => { let items = []; let done = {}; try { items = JSON.parse(r.items); } catch { /* bad row */ } try { done = JSON.parse(r.done); } catch { /* bad row */ } return { name: r.name, done: items.filter((_, i) => done[i]).length, total: items.length, completedAt: r.completed_at || null, by: r.by_name || null }; });
    }
    const cs = db.prepare('SELECT c.closed_at, c.counted_cents, c.expected_cents, u.name by_name FROM cash_sessions c LEFT JOIN users u ON u.id = c.closed_by WHERE c.closed_at IS NOT NULL ORDER BY c.closed_at DESC, c.id DESC LIMIT 1').get();
    const temps = db.prepare("SELECT COUNT(*) c FROM temp_logs WHERE ok = 0 AND at >= datetime('now', '-24 hours')").get().c;
    return {
      day: last ? last.day : null, checklists,
      drawer: cs ? { closedAt: cs.closed_at, by: cs.by_name || null, countedCents: cs.counted_cents ?? 0, expectedCents: cs.expected_cents ?? 0, diffCents: (cs.counted_cents ?? 0) - (cs.expected_cents ?? 0) } : null,
      tempsOut24h: temps,
    };
  };
  /* Price rules (happy hour and the like, from plus.js): which are switched on, and which are running right now. */
  const priceRulesNow = () => {
    const live = new Set(activeRules().map((r) => r.id));
    return db.prepare('SELECT id, name, start_time, end_time, kind, value, active FROM price_rules ORDER BY active DESC, start_time, id').all()
      .map((r) => ({ id: r.id, name: r.name, start: r.start_time, end: r.end_time, kind: r.kind, value: r.value, on: Boolean(r.active), live: live.has(r.id) }));
  };
  staff.post('/command/price-rules/:id/active', mgr, (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    const r = db.prepare('SELECT id, name FROM price_rules WHERE id = ?').get(idParam(req)); if (!r) throw err('Not found', 404);
    db.prepare('UPDATE price_rules SET active = ? WHERE id = ?').run(on ? 1 : 0, r.id);
    audit(req.user, 'pricing.rule', `${r.name} ${on ? 'on' : 'off'}`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });

  /* ===== Sales by the hour: today against a normal day (the same weekday over the last four weeks) ===== */
  const PAID = "paid_at IS NOT NULL AND status <> 'void'";
  const hourOf = (ts) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', hourCycle: 'h23' }).format(new Date(`${String(ts).replace(' ', 'T')}Z`)));
  // "13:05": the time of a timestamp in the business's time zone
  const clockOf = (ts) => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(`${String(ts).replace(' ', 'T')}Z`));
  const localDayOfTs = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(`${String(ts).replace(' ', 'T')}Z`));
  const weekdayOf = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  staff.get('/command/hours', mgr, (req, res) => {
    const today = localToday(); const hourNow = hourOf(new Date().toISOString().replace('T', ' ').slice(0, 19));
    const hours = Array.from({ length: 24 }, (_, hr) => ({ h: hr, cents: 0, checks: 0, usual: 0 }));
    for (const r of db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).all(today)) { const x = hours[hourOf(r.paid_at)]; x.cents += r.total_cents; x.checks += 1; }
    const sum = Array(24).fill(0); let weeks = 0;
    for (let k = 1; k <= 4; k += 1) {
      const rows = db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).all(shift(today, -7 * k));
      if (!rows.length) continue;
      weeks += 1;
      for (const r of rows) sum[hourOf(r.paid_at)] += r.total_cents;
    }
    for (const x of hours) x.usual = weeks ? Math.floor(sum[x.h] / weeks + 0.5) : 0;
    const onClock = staffByHour(today);
    for (const x of hours) x.staff = onClock[x.h].size;
    const upTo = hours.filter((x) => x.h <= hourNow);
    let peak = null;
    for (const x of hours) if (x.usual > 0 && (!peak || x.usual > peak.usual)) peak = x;
    // The same weekday a year ago (52 weeks back), hour by hour.
    const lyDay = shift(today, -364);
    for (const x of hours) x.lastYear = 0;
    let lyChecks = 0;
    for (const r of db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).all(lyDay)) { hours[hourOf(r.paid_at)].lastYear += r.total_cents; lyChecks += 1; }
    const lastYear = lyChecks ? { day: lyDay, cents: hours.reduce((a, x) => a + x.lastYear, 0), soFar: hours.filter((x) => x.h <= hourNow).reduce((a, x) => a + x.lastYear, 0), checks: lyChecks } : null;
    // The owner's sales goal for today (a goal set for this date, else the weekday's), spread over the hours the way a normal day sells.
    const usualDay = hours.reduce((a, x) => a + x.usual, 0);
    const goalDay = goalOn(today);
    for (const x of hours) x.goal = goalDay > 0 && usualDay > 0 ? Math.floor((goalDay * x.usual) / usualDay + 0.5) : 0;
    res.json({ today, weekday: weekdayOf(today), hourNow, weeks, hours,
      soFar: { cents: upTo.reduce((a, x) => a + x.cents, 0), usual: upTo.reduce((a, x) => a + x.usual, 0), goal: upTo.reduce((a, x) => a + x.goal, 0) },
      usualDay, peakHour: peak ? peak.h : null, goalDay, lastYear });
  });

  /* ===== Sales goal per weekday (owner); Sunday is 0 ===== */
  const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const wdOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
  const goalFor = (wd) => db.prepare('SELECT cents FROM command_goals WHERE wd = ?').get(wd)?.cents || 0;
  // A goal set for one date (a holiday, a game day) wins over the weekday's goal; 0 there means no goal that day.
  const goalDayRow = (day) => db.prepare('SELECT cents, note FROM command_goal_days WHERE day = ?').get(day);
  const goalOn = (day) => { const r = goalDayRow(day); return r ? r.cents : goalFor(wdOf(day)); };
  const goalDays = () => db.prepare('SELECT day, cents, note FROM command_goal_days WHERE day >= ? ORDER BY day').all(shift(localToday(), -30))
    .map((r) => ({ day: r.day, weekday: WD[wdOf(r.day)], cents: r.cents, note: r.note, usualCents: goalFor(wdOf(r.day)) }));
  const goalsView = () => ({ goals: WD.map((name, wd) => ({ wd, name, cents: goalFor(wd) })), days: goalDays() });
  staff.get('/command/goals', mgr, (req, res) => res.json(goalsView()));
  staff.put('/command/goals', owner, (req, res) => {
    const b = parse(z.object({ goals: z.array(z.object({ wd: z.number().int().min(0).max(6), cents: z.number().int().min(0).max(100_000_000) })).min(1).max(7) }), req.body);
    if (new Set(b.goals.map((g) => g.wd)).size !== b.goals.length) throw err('Each day can be listed once');
    for (const g of b.goals) {
      if (g.cents > 0) db.prepare('INSERT INTO command_goals (wd, cents) VALUES (?, ?) ON CONFLICT (wd) DO UPDATE SET cents = excluded.cents').run(g.wd, g.cents);
      else db.prepare('DELETE FROM command_goals WHERE wd = ?').run(g.wd);
    }
    audit(req.user, 'command.goals', 'Changed the daily sales goals', clientIp(req));
    res.json(goalsView());
  });
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
  staff.put('/command/goals/day', owner, (req, res) => {
    const b = parse(z.object({ day: z.string(), cents: z.number().int().min(0).max(100_000_000), note: z.string().trim().max(80).optional() }), req.body);
    if (!isDay(b.day)) throw err('Pick a date');
    const today = localToday();
    if (b.day < today) throw err('Pick today or a later day', 409);
    if (b.day > shift(today, 366)) throw err('Pick a day within the next year', 409);
    db.prepare('INSERT INTO command_goal_days (day, cents, note) VALUES (?, ?, ?) ON CONFLICT (day) DO UPDATE SET cents = excluded.cents, note = excluded.note').run(b.day, b.cents, b.note || '');
    audit(req.user, 'command.goal_day', `Set the sales goal for ${b.day} to ${b.cents ? usd(b.cents) : 'no goal'}${b.note ? ` (${b.note})` : ''}`, clientIp(req));
    res.json(goalsView());
  });
  staff.delete('/command/goals/day/:day', owner, (req, res) => {
    const day = String(req.params.day);
    if (!isDay(day)) throw err('Pick a date');
    if (!db.prepare('DELETE FROM command_goal_days WHERE day = ?').run(day).changes) throw err('No goal is set for that day', 404);
    audit(req.user, 'command.goal_day', `Removed the sales goal for ${day}; the weekday goal applies again`, clientIp(req));
    res.json(goalsView());
  });

  /* ===== Goal results: the last days against their goals, and one push a day about yesterday ===== */
  const salesOn = (day) => db.prepare(`SELECT COALESCE(SUM(total_cents), 0) c, COUNT(*) n FROM orders WHERE ${PAID} AND localdate(paid_at) = ?`).get(day);
  const usd = (c) => `$${(Math.abs(c) / 100).toFixed(2)}`;
  // Days in a row the goal was hit, counting back from yesterday (up to a year); days without a goal are skipped.
  const goalStreak = (today, kept) => {
    let streak = 0;
    for (let k = 1; k <= 366; k += 1) {
      const day = shift(today, -k); const goal = kept.has(day) ? kept.get(day) : goalOn(day);
      if (goal <= 0) continue;
      if (salesOn(day).c >= goal) streak += 1; else break;
    }
    return streak;
  };
  const keptGoals = () => new Map(db.prepare('SELECT day, goal_cents FROM command_goal_results').all().map((r) => [r.day, r.goal_cents]));
  const goalResults = (n) => {
    const today = localToday(); const kept = keptGoals();
    const days = [];
    for (let k = n - 1; k >= 0; k -= 1) {
      const day = shift(today, -k); const wd = wdOf(day); const s = salesOn(day);
      const goal = kept.has(day) ? kept.get(day) : goalOn(day);
      days.push({ day, weekday: WD[wd], note: goalDayRow(day)?.note || '', goalCents: goal, salesCents: s.c, checks: s.n, today: day === today, hit: goal > 0 ? s.c >= goal : null, lastYearCents: salesOn(shift(day, -364)).c });
    }
    const streak = goalStreak(today, kept);
    const past = days.filter((d) => !d.today && d.goalCents > 0);
    return { days, streak, hitDays: past.filter((d) => d.hit).length, goalDays: past.length };
  };
  // The same weekday a year ago (52 weeks back), when it had sales: "Last year: $X (up 12%)."
  const lastYearText = (day, sales) => {
    const ly = salesOn(shift(day, -364)).c;
    if (ly <= 0) return '';
    const pc = Math.round((Math.abs(sales - ly) * 100) / ly);
    return ` Last year: ${usd(ly)}${pc === 0 ? ', the same' : ` (${sales >= ly ? 'up' : 'down'} ${pc}%)`}.`;
  };
  const goalText = (day, goal, sales, streak) => {
    const pc = Math.round((sales * 100) / goal);
    if (sales >= goal) return `${WD[wdOf(day)]}: ${usd(sales)}, goal ${usd(goal)}. Goal hit by ${usd(sales - goal)}${streak > 1 ? `, ${streak} days in a row` : ''}.${lastYearText(day, sales)}`;
    return `${WD[wdOf(day)]}: ${usd(sales)}, goal ${usd(goal)}. Missed by ${usd(goal - sales)} (${pc}% of the goal).${lastYearText(day, sales)}`;
  };
  h.goalResultSweep = () => {
    const day = shift(localToday(), -1); const goal = goalOn(day);
    if (goal <= 0 || db.prepare('SELECT 1 FROM command_goal_results WHERE day = ?').get(day)) return 0;
    const sales = salesOn(day).c;
    const streak = goalStreak(localToday(), keptGoals());
    const text = goalText(day, goal, sales, streak);
    if (!db.prepare('INSERT OR IGNORE INTO command_goal_results (day, goal_cents, sales_cents, text, at) VALUES (?, ?, ?, ?, ?)').run(day, goal, sales, text, new Date().toISOString().replace('T', ' ').slice(0, 19)).changes) return 0;
    pushToUsers(['owner', 'manager'], { title: `${getSettings().business_name}: yesterday's sales goal`, body: text, tag: `goal-${day}`, url: '/command/#sales/when' }).catch(() => {});
    return 1;
  };
  every('goal results', 60 * 60_000, () => forEachLocation(() => h.goalResultSweep()).catch(() => {}));
  const goalView = (req) => {
    const raw = String(req.query.days ?? '');
    const n = /^\d{1,2}$/.test(raw) && Number(raw) >= 1 ? Math.min(28, Number(raw)) : 7;
    const r = goalResults(n);
    const last = db.prepare('SELECT day, text, at FROM command_goal_results ORDER BY day DESC LIMIT 1').get();
    return { ...r, lastPush: last ? { day: last.day, text: last.text, at: last.at } : null };
  };
  // A week (Monday to Sunday) against the same days a year ago (52 weeks back); ago=0 is this week.
  staff.get('/command/week-vs-last-year', mgr, (req, res) => {
    const raw = String(req.query.ago ?? '');
    const ago = /^\d{1,2}$/.test(raw) ? Math.min(52, Number(raw)) : 0;
    const today = localToday();
    const monday = shift(today, -((wdOf(today) + 6) % 7) - 7 * ago);
    const days = []; const tot = { cents: 0, checks: 0, lastYearCents: 0, lastYearChecks: 0 };
    for (let i = 0; i < 7; i += 1) {
      const day = shift(monday, i); const ly = shift(day, -364);
      const future = day > today;
      const a = future ? { c: 0, n: 0 } : salesOn(day); const b = salesOn(ly);
      days.push({ day, weekday: WD[wdOf(day)], cents: a.c, checks: a.n, lastYearDay: ly, lastYearCents: b.c, lastYearChecks: b.n, future, today: day === today });
      if (!future) { tot.cents += a.c; tot.checks += a.n; tot.lastYearCents += b.c; tot.lastYearChecks += b.n; }
    }
    const pct = tot.lastYearCents > 0 ? Math.round(((tot.cents - tot.lastYearCents) * 1000) / tot.lastYearCents) / 10 : null;
    res.json({ ago, weekStart: monday, days, totals: { ...tot, changePct: pct } });
  });
  // Suggested goals: each weekday's average sales over the last N weeks, plus a percentage, rounded to whole dollars.
  staff.get('/command/goals/suggest', mgr, (req, res) => {
    const rw = String(req.query.weeks ?? ''); const rp = String(req.query.pct ?? '');
    const weeks = /^\d{1,2}$/.test(rw) && Number(rw) >= 1 ? Math.min(26, Number(rw)) : 8;
    const pct = /^-?\d{1,2}$/.test(rp) ? Math.max(-50, Math.min(50, Number(rp))) : 5;
    const today = localToday();
    // from=lastyear: the same weeks a year ago (52 weeks back, from today on), counting only days that had sales then.
    const lastYear = req.query.from === 'lastyear';
    const first = lastYear ? shift(today, -364) : shift(today, -weeks * 7);
    const last = shift(first, weeks * 7 - 1);
    const goals = WD.map((name, wd) => {
      let sum = 0; let n = 0;
      for (let k = 0; k < weeks * 7; k += 1) {
        const d = shift(first, k); if (wdOf(d) !== wd) continue;
        const x = salesOn(d); if (lastYear && x.n === 0) continue;
        sum += x.c; n += 1;
      }
      const avg = n ? Math.floor(sum / n + 0.5) : 0;
      const cents = avg > 0 ? Math.floor((avg * (100 + pct)) / 10000 + 0.5) * 100 : 0;
      return { wd, name, avgCents: avg, cents, nowCents: goalFor(wd), days: n };
    });
    res.json({ weeks, pct, from: lastYear ? 'lastyear' : 'recent', firstDay: first, lastDay: last, goals });
  });
  staff.get('/command/goals/results', mgr, (req, res) => res.json(goalView(req)));
  staff.post('/command/goals/results/check', mgr, (req, res) => { const sent = h.goalResultSweep(); res.json({ sent, ...goalView(req) }); });

  /* ===== When the store sells: average sales and people on the clock by weekday and hour ===== */
  staff.get('/command/heatmap', mgr, (req, res) => {
    const raw = String(req.query.weeks ?? '');
    const weeks = /^\d{1,2}$/.test(raw) && Number(raw) >= 1 ? Math.min(26, Number(raw)) : 8;
    const today = localToday(); const to = shift(today, -1); const from = shift(today, -7 * weeks);
    const sums = Array.from({ length: 7 }, () => Array(24).fill(0)); const staffSum = Array.from({ length: 7 }, () => Array(24).fill(0));
    const days = Array(7).fill(0);
    for (let d = from; d <= to; d = shift(d, 1)) {
      const wd = wdOf(d); days[wd] += 1;
      const clock = staffByHour(d);
      for (let hr = 0; hr < 24; hr += 1) staffSum[wd][hr] += clock[hr].size;
    }
    for (const r of db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) BETWEEN ? AND ?`).all(from, to)) {
      const d = localDayOfTs(r.paid_at); sums[wdOf(d)][hourOf(r.paid_at)] += r.total_cents;
    }
    const cells = []; let max = 0;
    for (let wd = 0; wd < 7; wd += 1) for (let hr = 0; hr < 24; hr += 1) {
      const n = days[wd]; const cents = n ? Math.floor(sums[wd][hr] / n + 0.5) : 0; const staffAvg = n ? Math.round((staffSum[wd][hr] * 10) / n) / 10 : 0;
      if (cents > max) max = cents;
      if (cents > 0 || staffAvg > 0) cells.push({ wd, h: hr, cents, staff: staffAvg, perPerson: staffAvg > 0 ? Math.floor(cents / staffAvg + 0.5) : null });
    }
    res.json({ weeks, from, to, days: WD.map((name, wd) => ({ wd, name, count: days[wd] })), cells, max });
  });

  // One hour of today: the checks paid in it and who was on the clock.
  staff.get('/command/hours/:hour', mgr, (req, res) => {
    const raw = String(req.params.hour);
    if (!/^\d{1,2}$/.test(raw) || Number(raw) > 23) throw err('Pick an hour from 0 to 23');
    const hr = Number(raw); const today = localToday();
    const orders = db.prepare(`SELECT id, number, paid_at, total_cents, tip_cents, COALESCE(source,'staff') source, customer_name,
        (SELECT COALESCE(SUM(qty),0) FROM order_items WHERE order_id = orders.id) items,
        (SELECT name FROM users WHERE id = orders.created_by) taken_by
      FROM orders WHERE ${PAID} AND localdate(paid_at) = ? ORDER BY paid_at, id`).all(today)
      .filter((o) => hourOf(o.paid_at) === hr)
      .map((o) => ({ id: o.id, number: o.number, paidAt: o.paid_at, clock: clockOf(o.paid_at), cents: o.total_cents, tipCents: o.tip_cents, source: o.source,
        customer: o.customer_name || null, items: Number(o.items), takenBy: o.taken_by || null }));
    const namesOf = (set) => { const ids = [...set]; return ids.length ? db.prepare(`SELECT name FROM users WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name, id`).all(...ids).map((u) => u.name) : []; };
    const people = namesOf(staffByHour(today)[hr]);
    // The same hour a week ago, to compare.
    const week = shift(today, -7);
    const before = db.prepare(`SELECT paid_at, total_cents FROM orders WHERE ${PAID} AND localdate(paid_at) = ? ORDER BY paid_at, id`).all(week).filter((o) => hourOf(o.paid_at) === hr);
    const lastWeek = { day: week, cents: before.reduce((a, o) => a + o.total_cents, 0), checks: before.length, staff: namesOf(staffByHour(week)[hr]) };
    res.json({ today, h: hr, cents: orders.reduce((a, o) => a + o.cents, 0), checks: orders.length, orders, staff: people, lastWeek });
  });

  /* ===== Each person's Today page in the Command Center: which widgets show, and in what order ===== */
  const SECTIONS = ['needs', 'kpi', 'hours', 'autopilot', 'inspect', 'chart', 'best', 'products', 'close', 'rules', 'live', 'locations'];
  const SHOWN = new Set(['needs', 'kpi', 'hours', 'autopilot', 'inspect']); // the standard layout; the rest start hidden
  // The owner can set a standard layout for the team (kept as user 0); a person's own layout wins over it.
  const TEAM = 0;
  const layoutOf = (userId) => {
    const r = db.prepare('SELECT sections FROM command_layouts WHERE user_id = ?').get(userId);
    const t = db.prepare('SELECT sections FROM command_layouts WHERE user_id = ?').get(TEAM);
    let saved = [];
    try { saved = (r || t) ? JSON.parse((r || t).sections) : []; } catch { saved = []; }
    if (!Array.isArray(saved)) saved = [];
    const seen = new Set(); const out = [];
    for (const x of saved) if (SECTIONS.includes(x?.id) && !seen.has(x.id)) { seen.add(x.id); out.push({ id: x.id, hidden: Boolean(x.hidden) }); }
    for (const id of SECTIONS) if (!seen.has(id)) out.push({ id, hidden: !SHOWN.has(id) });
    return { sections: out, custom: Boolean(r), teamStandard: Boolean(t) };
  };
  const sectionsBody = (body) => {
    const b = parse(z.object({ sections: z.array(z.object({ id: z.enum(SECTIONS), hidden: z.boolean().default(false) })).min(1).max(SECTIONS.length) }), body);
    if (new Set(b.sections.map((x) => x.id)).size !== b.sections.length) throw err('Each section can be listed once');
    if (b.sections.every((x) => x.hidden)) throw err('Keep at least one section showing');
    return JSON.stringify(b.sections.map((x) => ({ id: x.id, hidden: x.hidden })));
  };
  const saveLayout = (userId, json) => db.prepare('INSERT INTO command_layouts (user_id, sections, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET sections = excluded.sections, updated_at = excluded.updated_at')
    .run(userId, json, nowSql());
  staff.get('/command/layout', mgr, (req, res) => res.json(layoutOf(req.user.id)));
  staff.put('/command/layout', mgr, (req, res) => {
    saveLayout(req.user.id, sectionsBody(req.body));
    res.json(layoutOf(req.user.id));
  });
  staff.delete('/command/layout', mgr, (req, res) => {
    db.prepare('DELETE FROM command_layouts WHERE user_id = ?').run(req.user.id);
    res.json(layoutOf(req.user.id));
  });
  staff.put('/command/layout/standard', owner, (req, res) => {
    saveLayout(TEAM, sectionsBody(req.body));
    audit(req.user, 'command.layout', 'Set the standard Command Center layout', clientIp(req));
    res.json(layoutOf(req.user.id));
  });
  staff.delete('/command/layout/standard', owner, (req, res) => {
    db.prepare('DELETE FROM command_layouts WHERE user_id = ?').run(TEAM);
    audit(req.user, 'command.layout', 'Cleared the standard Command Center layout', clientIp(req));
    res.json(layoutOf(req.user.id));
  });
}
