// Round 62 (lane D): what accountants looked at. Ported to Go in backend/internal/server/acctaccess.go.
// - Every request an accountant makes that the allowlist lets through (requireAuth in security.js / a.staff in Go) is
//   recorded in accountant_access: who, when, method and path, IP. The query is dropped except month, from and to
//   (dates only), so nothing personal is kept. Repeats of the same request by the same person within 10 minutes of
//   the first one are folded into that row (hits, last_at).
// - Kept 180 days (job "accountant access cleanup", daily).
// - Sign-ins and sign-outs come from the existing audit entries (auth.login, auth.lock).
// - GET /accountant-access?days=30 (owner only; 1 to 180 days): the list, and per accountant the last sign-in.
import { db, registerSchema, forEachLocation } from './db.js';
import { every } from './autopilot.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS accountant_access (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, user_name TEXT, method TEXT NOT NULL, path TEXT NOT NULL, ip TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now')), last_at TEXT NOT NULL DEFAULT (datetime('now')), hits INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_accountant_access_at ON accountant_access(at);
CREATE INDEX IF NOT EXISTS idx_accountant_access_user ON accountant_access(user_id, method, path);`);
});

export const ACCESS_KEEP_DAYS = 180;
const KEEP_QUERY = ['month', 'from', 'to'];
const DATEISH = /^\d{4}-\d{2}(-\d{2})?$/;

/** The path to record: the full path plus only month/from/to when they look like dates. */
export function accessPath(fullPath, rawQuery) {
  const q = new URLSearchParams(rawQuery || '');
  const kept = KEEP_QUERY.filter((k) => DATEISH.test(q.get(k) || '')).map((k) => `${k}=${q.get(k)}`);
  return (kept.length ? `${fullPath}?${kept.join('&')}` : fullPath).slice(0, 300);
}

/** Record one accountant request (folded into the same person's same request from the last 10 minutes). */
export function logAccountantRequest(user, method, fullPath, rawQuery, ip) {
  const m = method === 'HEAD' ? 'GET' : method;
  const path = accessPath(fullPath, rawQuery);
  const r = db.prepare("SELECT id FROM accountant_access WHERE user_id = ? AND method = ? AND path = ? AND at >= datetime('now', '-10 minutes') ORDER BY id DESC LIMIT 1").get(user.id, m, path);
  if (r) db.prepare("UPDATE accountant_access SET hits = hits + 1, last_at = datetime('now') WHERE id = ?").run(r.id);
  else db.prepare('INSERT INTO accountant_access (user_id, user_name, method, path, ip) VALUES (?, ?, ?, ?, ?)').run(user.id, user.name, m, path, ip || null);
}

export function registerAcctAccess({ staff, h }) {
  const { requireAuth } = h;
  staff.get('/accountant-access', requireAuth('owner'), (req, res) => {
    const n = Number(req.query.days);
    const days = Number.isInteger(n) && n >= 1 && n <= ACCESS_KEEP_DAYS ? n : 30;
    const since = `-${days} days`;
    const list = db.prepare("SELECT * FROM accountant_access WHERE last_at >= datetime('now', ?) ORDER BY last_at DESC, id DESC LIMIT 500").all(since)
      .map((r) => ({ id: r.id, userId: r.user_id, name: r.user_name || '', method: r.method, path: r.path, ip: r.ip || '', at: r.at, lastAt: r.last_at, hits: r.hits }));
    const signs = db.prepare(`SELECT a.user_id, a.action, a.ts, a.ip FROM audit a JOIN users u ON u.id = a.user_id
      WHERE u.role = 'accountant' AND a.action IN ('auth.login', 'auth.lock') AND a.ts >= datetime('now', ?) ORDER BY a.ts DESC, a.id DESC LIMIT 200`).all(since);
    const accountants = db.prepare("SELECT id, name, active FROM users WHERE role = 'accountant' ORDER BY active DESC, name, id").all().map((u) => {
      const last = (action) => db.prepare('SELECT ts FROM audit WHERE user_id = ? AND action = ? ORDER BY ts DESC, id DESC LIMIT 1').get(u.id, action)?.ts || null;
      const mine = list.filter((x) => x.userId === u.id);
      return { id: u.id, name: u.name, active: !!u.active, lastSignIn: last('auth.login'), lastSignOut: last('auth.lock'),
        requests: mine.reduce((a, x) => a + x.hits, 0), lastSeen: mine.length ? mine.reduce((a, x) => (x.lastAt > a ? x.lastAt : a), '') : null };
    });
    const names = new Map(accountants.map((u) => [u.id, u.name]));
    res.json({ days, keepDays: ACCESS_KEEP_DAYS, accountants, list,
      signIns: signs.map((s) => ({ userId: s.user_id, name: names.get(s.user_id) || '', what: s.action === 'auth.login' ? 'in' : 'out', at: s.ts, ip: s.ip || '' })) });
  });
  every('accountant access cleanup', 24 * 60 * 60_000, () => forEachLocation(() => {
    db.prepare("DELETE FROM accountant_access WHERE last_at < datetime('now', ?)").run(`-${ACCESS_KEEP_DAYS} days`);
  }).catch(() => {}));
}
