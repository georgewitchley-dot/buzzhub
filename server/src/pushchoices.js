// Choose your own pushes: each manager or owner can turn kinds of phone alerts off for themselves (Security page,
// Notifications). push-kinds.json (the same file as the Go server's backend/internal/server/push_kinds.json) lists
// the kinds; every alert's tag picks its kind: an exact tag first, then the longest tag start ending in "*", else
// "other". Kinds marked "always" (safety and security) cannot be turned off. pushToUsers (notify.js) skips managers
// and owners who turned the alert's kind off. Staff accounts get every alert meant for them, as before.
import fs from 'node:fs';
import { db, audit, registerSchema } from './db.js';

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
});

const offOf = (uid) => new Set(db.prepare('SELECT kind FROM push_choices_off WHERE user_id = ?').all(uid).map((r) => r.kind));
function choicesView(uid) {
  const off = offOf(uid);
  return {
    kinds: PUSH_KINDS.map((k) => ({ key: k.key, label: k.label, help: k.help, always: Boolean(k.always), on: Boolean(k.always) || !off.has(k.key) })),
    phones: db.prepare('SELECT COUNT(*) c FROM push_subs WHERE user_id = ?').get(uid).c,
  };
}

export function registerPushChoices({ staff, h }) {
  const { clientIp, requireAuth } = h;
  const mgr = requireAuth('manager');
  const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

  staff.get('/me/push-choices', mgr, (req, res) => res.json(choicesView(req.user.id)));

  staff.put('/me/push-choices', mgr, (req, res) => {
    const list = req.body?.off;
    if (!Array.isArray(list) || list.length > 30 || list.some((k) => typeof k !== 'string')) throw err('Send the kinds to turn off');
    const off = [...new Set(list)];
    for (const k of off) {
      const kind = BY_KEY.get(k);
      if (!kind) throw err('Unknown kind of alert');
      if (kind.always) throw err(`${kind.label} alerts are always on`);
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
