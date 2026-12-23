// Catering holds: set ingredients aside for a catering event ("Set aside for this event" on the Scale for catering page).
// A hold has an event name, an event date and an amount per ingredient. While it is active (status 'held' and the event
// is today or later) its amounts are not available: low-stock alerts, automatic reorders, the Purchasing suggestions,
// standing orders up to par and the catering "use what's on hand" all count stock less what is held (heldMap below), and
// Purchasing shows "Held for <event>". A hold can be released, or marked "Used" on or after the event day, which takes
// the amounts off stock the same way a stock adjustment does (h.adjustStock in back.js: move, audit, low check). Holds
// still not acted on 2 days after the event let go on their own (autopilot job "catering holds") and managers are told.
// On the prep day (the event day, or the day before when "Prep the day before" is ticked) the hold shows on that day's
// prep list as its own group "For <event>" (cateringPrep below), and the kitchen ticks its lines off like other prep
// (prep_log kind 'catering'). Released and expired holds drop off the list.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS catering_holds (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, event_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'held',
    user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT, done_by INTEGER);
  CREATE INDEX IF NOT EXISTS idx_catering_holds_status ON catering_holds (status, event_date);
  CREATE TABLE IF NOT EXISTS catering_hold_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, ingredient_id INTEGER NOT NULL, name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'each', qty REAL NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_catering_hold_lines ON catering_hold_lines (hold_id);`);
  // "Prep the day before": the hold's ingredients show on the prep list the day before the event instead of on the day.
  if (!d.prepare('PRAGMA table_info(catering_holds)').all().some((c) => c.name === 'prep_day_before')) d.exec('ALTER TABLE catering_holds ADD COLUMN prep_day_before INTEGER NOT NULL DEFAULT 0');
});

/** Holds still not marked used or released this many days after the event let go on their own. */
export const HOLD_RELEASE_DAYS = 2;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r2 = (x) => Math.round(x * 100) / 100;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const validDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);

/** What active holds set aside, per ingredient: Map(ingredientId -> { qty, holds: [{ holdId, name, eventDate, qty }] }).
 * Active: not released or used, and the event is today or later. exceptHoldId leaves one hold out (the event being planned). */
export function heldMap(exceptHoldId = null) {
  const rows = db.prepare(`SELECT l.ingredient_id, l.qty, h.id hold_id, h.name, h.event_date FROM catering_hold_lines l JOIN catering_holds h ON h.id = l.hold_id
    WHERE h.status = 'held' AND h.event_date >= ? ORDER BY h.event_date, h.id, l.id`).all(localToday());
  const m = new Map();
  for (const r of rows) {
    if (exceptHoldId !== null && r.hold_id === exceptHoldId) continue;
    const e = m.get(r.ingredient_id) || { qty: 0, holds: [] };
    e.qty += r.qty; e.holds.push({ holdId: r.hold_id, name: r.name, eventDate: r.event_date, qty: r2(r.qty) });
    m.set(r.ingredient_id, e);
  }
  return m;
}
/** The catering groups on one day's prep list: holds still held (or already marked used) whose prep day is that date.
 * Each line says who ticked it off that day on any kitchen screen (doneBy). */
export function cateringPrep(date) {
  const holds = db.prepare(`SELECT * FROM catering_holds WHERE status IN ('held','used') AND ((prep_day_before = 0 AND event_date = ?) OR (prep_day_before = 1 AND event_date = ?))
    ORDER BY event_date, id`).all(date, addDays(date, 1));
  return holds.map((x) => ({ holdId: x.id, name: x.name, title: `For ${x.name}`, eventDate: x.event_date, dayBefore: x.event_date !== date,
    lines: db.prepare(`SELECT l.id, l.ingredient_id, l.name, l.unit, l.qty, (SELECT p.by_label FROM prep_log p WHERE p.kind = 'catering' AND p.ref_id = l.id AND p.day = ? ORDER BY p.id LIMIT 1) done_by
      FROM catering_hold_lines l WHERE l.hold_id = ? ORDER BY l.id`).all(date, x.id)
      .map((l) => ({ id: l.id, ingredientId: l.ingredient_id, name: l.name, unit: l.unit, qty: r2(l.qty), doneBy: l.done_by || null })) }));
}

/** How much of one ingredient active holds set aside. */
export const heldQty = (ingredientId) => heldMap().get(ingredientId)?.qty || 0;

function holdView(h, today = localToday()) {
  const lines = db.prepare('SELECT l.*, g.stock, g.active FROM catering_hold_lines l LEFT JOIN ingredients g ON g.id = l.ingredient_id WHERE l.hold_id = ? ORDER BY l.id').all(h.id);
  const held = h.status === 'held';
  return { id: h.id, name: h.name, eventDate: h.event_date, status: h.status, active: held && h.event_date >= today, canUse: held && today >= h.event_date,
    releaseOn: addDays(h.event_date, HOLD_RELEASE_DAYS),
    prepDayBefore: h.prep_day_before === 1, prepOn: h.prep_day_before === 1 ? addDays(h.event_date, -1) : h.event_date, by: nameOf(h.user_id), createdAt: h.created_at, doneAt: h.done_at || null, doneBy: nameOf(h.done_by),
    lines: lines.map((l) => ({ ingredientId: l.ingredient_id, name: l.name, unit: l.unit, qty: r2(l.qty), tracked: l.stock !== null && l.stock !== undefined && l.active === 1,
      stock: l.stock === null || l.stock === undefined ? null : r2(l.stock) })) };
}

/** Lets go of holds still waiting HOLD_RELEASE_DAYS after their event, and tells managers. Returns how many. */
export function holdReleaseSweep() {
  const cut = addDays(localToday(), -HOLD_RELEASE_DAYS);
  const due = db.prepare("SELECT * FROM catering_holds WHERE status = 'held' AND event_date <= ? ORDER BY event_date, id").all(cut);
  if (!due.length) return 0;
  for (const h of due) {
    db.prepare("UPDATE catering_holds SET status = 'expired', done_at = datetime('now') WHERE id = ?").run(h.id);
    audit(null, 'catering.hold_expired', `${h.name} (${h.event_date})`, null);
  }
  const biz = getSettings().business_name; const one = due[0];
  const msg = due.length === 1
    ? { title: `${biz}: catering hold let go`, body: `Nobody marked "${one.name}" (${one.event_date}) as used or released, so what was set aside for it counts as available again. If it was used, count the stock in Purchasing.` }
    : { title: `${biz}: catering holds let go`, body: `${due.length} catering holds were not marked used or released 2 days after their event, so what was set aside counts as available again. If they were used, count the stock in Purchasing.` };
  pushToUsers(['manager', 'owner'], { ...msg, tag: 'catering-hold', url: '/catering-scale' }).catch(() => {});
  return due.length;
}

export function registerCaterHold({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const lowCheck = (ids) => { for (const id of ids) h.lowCheck?.(id); };

  const list = () => {
    const today = localToday();
    const open = db.prepare("SELECT * FROM catering_holds WHERE status = 'held' ORDER BY event_date, id").all().map((x) => holdView(x, today));
    const done = db.prepare("SELECT * FROM catering_holds WHERE status <> 'held' ORDER BY id DESC LIMIT 20").all().map((x) => holdView(x, today));
    return { today, releaseDays: HOLD_RELEASE_DAYS, holds: open, done };
  };
  const hold = (req) => { const x = db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(idParam(req)); if (!x) throw err('Not found', 404); return x; };

  staff.get('/catering-holds', mgr, (req, res) => res.json(list()));
  staff.post('/catering-holds', mgr, (req, res) => {
    const b = parse(z.object({ name: z.string().max(200).default(''), eventDate: z.string().max(20).default(''),
      lines: z.array(z.object({ ingredientId: z.number().int(), qty: z.number().min(0).max(1e6) })).max(100).default([]), prepDayBefore: z.boolean().default(false) }), req.body);
    const name = b.name.trim();
    if (!name) throw err('Give the event a name');
    if (name.length > 80) throw err('Keep the event name under 80 characters');
    if (!validDay(b.eventDate)) throw err('Pick the event date');
    const today = localToday();
    if (b.eventDate < today) throw err('Pick today or a later date');
    if (b.eventDate > addDays(today, 366)) throw err('Pick a date within a year');
    const lines = b.lines.filter((l) => l.qty > 0);
    if (!lines.length) throw err('Set aside at least one ingredient');
    if (new Set(lines.map((l) => l.ingredientId)).size !== lines.length) throw err('Each ingredient once');
    const ings = lines.map((l) => {
      const g = db.prepare('SELECT id, name, unit FROM ingredients WHERE id = ? AND active = 1').get(l.ingredientId);
      if (!g) throw err('That ingredient is not on the list', 404);
      return { g, qty: l.qty };
    });
    const id = db.transaction(() => {
      const hid = Number(db.prepare('INSERT INTO catering_holds (name, event_date, user_id, prep_day_before) VALUES (?,?,?,?)').run(name, b.eventDate, req.user.id, b.prepDayBefore ? 1 : 0).lastInsertRowid);
      for (const x of ings) db.prepare('INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (?,?,?,?,?)').run(hid, x.g.id, x.g.name, x.g.unit, x.qty);
      return hid;
    })();
    lowCheck(ings.map((x) => x.g.id));
    audit(req.user, 'catering.hold', `${name} on ${b.eventDate}: ${ings.length} ingredient${ings.length === 1 ? '' : 's'}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(id)));
  });
  staff.post('/catering-holds/check', mgr, (req, res) => {
    const released = holdReleaseSweep();
    if (released) notifyStaff('menu');
    res.json({ released, ...list() });
  });
  staff.post('/catering-holds/:id/release', mgr, (req, res) => {
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    db.prepare("UPDATE catering_holds SET status = 'released', done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.id, x.id);
    lowCheck(db.prepare('SELECT ingredient_id FROM catering_hold_lines WHERE hold_id = ? ORDER BY id').all(x.id).map((l) => l.ingredient_id));
    audit(req.user, 'catering.hold_release', `${x.name} (${x.event_date})`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.post('/catering-holds/:id/prep-day', mgr, (req, res) => {
    const { dayBefore } = parse(z.object({ dayBefore: z.boolean() }), req.body);
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    db.prepare('UPDATE catering_holds SET prep_day_before = ? WHERE id = ?').run(dayBefore ? 1 : 0, x.id);
    audit(req.user, 'catering.hold_prep_day', `${x.name} (${x.event_date}): ${dayBefore ? 'prep the day before' : 'prep on the day'}`, clientIp(req)); notifyStaff('menu');
    res.json(holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)));
  });
  staff.post('/catering-holds/:id/used', mgr, (req, res) => {
    const x = hold(req);
    if (x.status !== 'held') throw err('This hold is already closed', 409);
    if (localToday() < x.event_date) throw err(`You can mark it used on or after the event day (${x.event_date}). To free the ingredients now, release it.`, 409);
    const taken = []; const untracked = [];
    db.transaction(() => {
      db.prepare("UPDATE catering_holds SET status = 'used', done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.id, x.id);
      for (const l of db.prepare('SELECT * FROM catering_hold_lines WHERE hold_id = ? ORDER BY id').all(x.id)) {
        const g = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(l.ingredient_id);
        if (!g || g.stock === null || g.active !== 1) { untracked.push(l.name); continue; }
        const next = h.adjustStock(g, g.stock - l.qty, 'catering', 'ingredient.catering', req.user, clientIp(req), ` (${x.name})`);
        taken.push({ ingredientId: g.id, name: g.name, unit: g.unit, qty: r2(l.qty), stock: next });
      }
    })();
    audit(req.user, 'catering.hold_used', `${x.name} (${x.event_date}): ${taken.length} taken off stock`, clientIp(req)); notifyStaff('menu');
    res.json({ ...holdView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(x.id)), taken, untracked });
  });
  every('catering holds', 60 * 60_000, () => forEachLocation(() => { if (holdReleaseSweep()) notifyStaff('menu'); }).catch(() => {}));
}
