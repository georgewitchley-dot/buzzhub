// Choose your own pushes: each manager or owner can turn kinds of phone alerts off for themselves (Security page,
// Notifications). push-kinds.json (the same file as the Go server's backend/internal/server/push_kinds.json) lists
// the kinds; every alert's tag picks its kind: an exact tag first, then the longest tag start ending in "*", else
// "other". Kinds marked "always" (safety and security) cannot be turned off. pushToUsers (notify.js) skips managers
// and owners who turned the alert's kind off. Staff accounts get every alert meant for them, as before.
//
// Quiet hours: each manager or owner can also pick quiet hours (business time, default 23:00 to 07:00, may cross
// midnight). During them their alerts are not sent but kept (push_held, one per tag, the newest), except safety and
// security, which always come through. When quiet hours end (the "push quiet hours" job, every 15 minutes, or when
// they change their quiet hours) they get one summary push, and the alerts stay in their "Held overnight" list until
// they clear it.
import fs from 'node:fs';
import { db, audit, registerSchema, currentTz, forEachLocation } from './db.js';
import { every } from './autopilot.js';
import { pushToOneUser } from './notify.js';

export const PUSH_KINDS = JSON.parse(fs.readFileSync(new URL('./push-kinds.json', import.meta.url), 'utf8')).kinds;
const BY_KEY = new Map(PUSH_KINDS.map((k) => [k.key, k]));
const EXACT = new Map();
const PREFIX = [];
for (const k of PUSH_KINDS) for (const t of k.tags) { if (t.endsWith('*')) PREFIX.push([t.slice(0, -1), k.key]); else EXACT.set(t, k.key); }
PREFIX.sort((a, b) => b[0].length - a[0].length);

/** The kind of an alert from its tag ('other' when nothing matches). */
export function pushKindOf(tag) {
  const t = String(tag ?? '');
  if (EXACT.has(t)) return EXACT.get(t);
  for (const [p, k] of PREFIX) if (t.startsWith(p)) return k;
  return 'other';
}
export const pushKindAlways = (key) => Boolean(BY_KEY.get(key)?.always);

registerSchema((d) => {
  d.exec('CREATE TABLE IF NOT EXISTS push_choices_off (user_id INTEGER NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, kind))');
  d.exec(`CREATE TABLE IF NOT EXISTS push_quiet (user_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, start_hm TEXT NOT NULL DEFAULT '23:00',
    end_hm TEXT NOT NULL DEFAULT '07:00', at TEXT NOT NULL)`);
  d.exec(`CREATE TABLE IF NOT EXISTS push_held (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, sent_at TEXT)`);
  d.exec('CREATE INDEX IF NOT EXISTS idx_push_held_user ON push_held (user_id)');
});

/* ---------- quiet hours ---------- */
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const localHM = () => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
/** Is HH:MM inside quiet hours from start to end (end not included; may cross midnight)? */
export const quietAt = (start, end, hm) => (start < end ? hm >= start && hm < end : hm >= start || hm < end);
function quietOf(uid) {
  const r = db.prepare('SELECT enabled, start_hm, end_hm FROM push_quiet WHERE user_id = ?').get(uid);
  return r ? { on: r.enabled === 1, start: r.start_hm, end: r.end_hm } : { on: false, start: '23:00', end: '07:00' };
}
const quietNow = (q) => q.on && quietAt(q.start, q.end, localHM());
const HELD_KEEP = 50;

/** pushToUsers: the managers and owners in their quiet hours who would get this alert. It is kept for them instead
 *  (one per tag, the newest). Returns their ids. Never for always-on kinds. */
export function holdForQuiet(roles, payload, kind, onlyUser = null) {
  const rows = db.prepare(`SELECT u.id, q.start_hm, q.end_hm FROM push_quiet q JOIN users u ON u.id = q.user_id
    WHERE q.enabled = 1 AND u.active = 1 AND u.role IN ('manager','owner') AND u.role IN (${roles.map(() => '?').join(',')}) ${onlyUser ? 'AND u.id = ?' : ''}
    AND NOT EXISTS (SELECT 1 FROM push_choices_off o WHERE o.user_id = u.id AND o.kind = ?) ORDER BY u.id`)
    .all(...roles, ...(onlyUser ? [onlyUser] : []), kind);
  const hm = localHM();
  const ids = rows.filter((r) => quietAt(r.start_hm, r.end_hm, hm)).map((r) => r.id);
  const tag = typeof payload?.tag === 'string' ? payload.tag : '';
  const text = (v) => (typeof v === 'string' ? v : '');
  const at = nowSql();
  for (const id of ids) {
    if (tag) db.prepare('DELETE FROM push_held WHERE user_id = ? AND tag = ?').run(id, tag);
    db.prepare('INSERT INTO push_held (user_id, kind, title, body, tag, url, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, kind, text(payload?.title), text(payload?.body), tag, text(payload?.url), at);
    db.prepare('DELETE FROM push_held WHERE user_id = ? AND id NOT IN (SELECT id FROM push_held WHERE user_id = ? ORDER BY id DESC LIMIT ?)').run(id, id, HELD_KEEP);
  }
  return ids;
}

/** The one push sent when quiet hours end: how many alerts were held and of which kinds. */
function heldSummary(items) {
  const n = items.length;
  const labels = [...new Set(items.map((i) => BY_KEY.get(i.kind)?.label || 'Everything else'))];
  const shown = labels.slice(0, 3).join(', ') + (labels.length > 3 ? ` and ${labels.length - 3} more` : '');
  const urls = new Set(items.map((i) => i.url));
  return {
    title: `While you were off: ${n === 1 ? '1 alert' : `${n} alerts`}`,
    body: `${shown}. See them under Security, Notifications.`,
    tag: 'quiet-summary',
    url: urls.size === 1 && items[0].url ? items[0].url : '/command/',
  };
}

/** Send one person's held alerts as one summary push, unless they are still in quiet hours. Returns how many. */
function releaseHeld(uid) {
  const u = db.prepare('SELECT role, active FROM users WHERE id = ?').get(uid);
  if (u && u.active === 1 && (u.role === 'manager' || u.role === 'owner') && quietNow(quietOf(uid))) return 0;
  const items = db.prepare('SELECT kind, url FROM push_held WHERE user_id = ? AND sent_at IS NULL ORDER BY id DESC').all(uid);
  if (!items.length) return 0;
  db.prepare('UPDATE push_held SET sent_at = ? WHERE user_id = ? AND sent_at IS NULL').run(nowSql(), uid);
  pushToOneUser(uid, heldSummary(items)).catch(() => {});
  return items.length;
}

/** The "push quiet hours" job: summaries for everyone whose quiet hours ended; sent alerts leave the list after 3 days. */
function releaseDue() {
  for (const r of db.prepare('SELECT DISTINCT user_id FROM push_held WHERE sent_at IS NULL ORDER BY user_id').all()) releaseHeld(r.user_id);
  db.prepare("DELETE FROM push_held WHERE sent_at IS NOT NULL AND sent_at < datetime('now','-3 days')").run();
}

const offOf = (uid) => new Set(db.prepare('SELECT kind FROM push_choices_off WHERE user_id = ?').all(uid).map((r) => r.kind));
function choicesView(uid) {
  const off = offOf(uid);
  return {
    kinds: PUSH_KINDS.map((k) => ({ key: k.key, label: k.label, help: k.help, always: Boolean(k.always), on: Boolean(k.always) || !off.has(k.key) })),
    phones: db.prepare('SELECT COUNT(*) c FROM push_subs WHERE user_id = ?').get(uid).c,
    quietHours: quietOf(uid),
    quietNow: quietNow(quietOf(uid)),
    held: db.prepare('SELECT kind, title, body, url, created_at, sent_at FROM push_held WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(uid, HELD_KEEP)
      .map((r) => ({ kind: r.kind, label: BY_KEY.get(r.kind)?.label || 'Everything else', title: r.title, body: r.body, url: r.url, at: r.created_at, sent: r.sent_at !== null })),
  };
}

export function registerPushChoices({ staff, h }) {
  const { clientIp, requireAuth } = h;
  const mgr = requireAuth('manager');
  const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

  staff.get('/me/push-choices', mgr, (req, res) => res.json(choicesView(req.user.id)));

  every('push quiet hours', 15 * 60_000, () => forEachLocation(() => releaseDue()));

  // Body: { off: [kinds] } and/or { quietHours: { on, start: "HH:MM", end: "HH:MM" } } (start and end may be left out).
  staff.put('/me/push-choices', mgr, (req, res) => {
    const hasQ = req.body?.quietHours !== undefined;
    let quiet = null;
    let cur = null;
    if (hasQ) {
      const q = req.body.quietHours;
      if (!q || typeof q !== 'object' || Array.isArray(q) || typeof q.on !== 'boolean') throw err('Say whether quiet hours are on or off');
      for (const f of ['start', 'end']) if (q[f] !== undefined && (typeof q[f] !== 'string' || !HM.test(q[f]))) throw err('Use a time like 23:00');
      cur = quietOf(req.user.id);
      quiet = { on: q.on, start: q.start ?? cur.start, end: q.end ?? cur.end };
      if (quiet.start === quiet.end) throw err('Quiet hours need different start and end times');
    }
    if (hasQ && req.body?.off === undefined) {
      if (cur.on !== quiet.on || cur.start !== quiet.start || cur.end !== quiet.end) saveQuiet(req, quiet);
      releaseHeld(req.user.id);
      return res.json(choicesView(req.user.id));
    }
    const list = req.body?.off;
    if (!Array.isArray(list) || list.length > 30 || list.some((k) => typeof k !== 'string')) throw err('Send the kinds to turn off');
    const off = [...new Set(list)];
    for (const k of off) {
      const kind = BY_KEY.get(k);
      if (!kind) throw err('Unknown kind of alert');
      if (kind.always) throw err(`${kind.label} alerts are always on`);
    }
    if (hasQ) {
      if (cur.on !== quiet.on || cur.start !== quiet.start || cur.end !== quiet.end) saveQuiet(req, quiet);
      releaseHeld(req.user.id);
    }
    const before = offOf(req.user.id);
    const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    db.transaction(() => {
      db.prepare('DELETE FROM push_choices_off WHERE user_id = ?').run(req.user.id);
      for (const k of off) db.prepare('INSERT INTO push_choices_off (user_id, kind, at) VALUES (?,?,?)').run(req.user.id, k, at);
    })();
    const now = new Set(off);
    if (before.size !== now.size || [...now].some((k) => !before.has(k))) {
      const labels = PUSH_KINDS.filter((k) => now.has(k.key)).map((k) => k.label);
      audit(req.user, 'push.choices', labels.length ? `Off: ${labels.join(', ')}` : 'All alerts on', clientIp(req));
    }
    res.json(choicesView(req.user.id));
  });

  // Clear my "Held overnight" list (nothing is sent).
  staff.delete('/me/push-held', mgr, (req, res) => {
    const n = db.prepare('DELETE FROM push_held WHERE user_id = ?').run(req.user.id).changes;
    if (n) audit(req.user, 'push.held.clear', `Cleared ${n === 1 ? '1 held alert' : `${n} held alerts`}`, clientIp(req));
    res.json(choicesView(req.user.id));
  });

  function saveQuiet(req, q) {
    db.prepare(`INSERT INTO push_quiet (user_id, enabled, start_hm, end_hm, at) VALUES (?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, start_hm = excluded.start_hm, end_hm = excluded.end_hm, at = excluded.at`)
      .run(req.user.id, q.on ? 1 : 0, q.start, q.end, nowSql());
    audit(req.user, 'push.quiet', q.on ? `Quiet hours ${q.start} to ${q.end}` : 'Quiet hours off', clientIp(req));
  }

  // Owners: who would get an alert of this kind (or with this tag) on their phone. Names only.
  staff.get('/push-choices/preview', requireAuth('owner'), (req, res) => {
    const key = req.query.tag !== undefined ? pushKindOf(req.query.tag) : String(req.query.kind || '');
    const kind = BY_KEY.get(key);
    if (!kind) throw err('Pick a kind of alert');
    const people = db.prepare("SELECT id, name FROM users WHERE active = 1 AND role IN ('manager','owner') ORDER BY name, id").all();
    const offIds = new Set(db.prepare('SELECT user_id FROM push_choices_off WHERE kind = ?').all(kind.key).map((r) => r.user_id));
    const gets = (p) => Boolean(kind.always) || !offIds.has(p.id);
    res.json({ kind: kind.key, label: kind.label, always: Boolean(kind.always), on: people.filter(gets).map((p) => p.name), off: people.filter((p) => !gets(p)).map((p) => p.name) });
  });
}
