// Planned price changes (Price Desk): set a new price for one dish, or a planner change for the menu, a category or
// picked dishes, to start at a date and time (the location's own time). They wait as 'pending'; when they come due the
// autopilot job "scheduled prices" applies them through the same code as an immediate change (applyPrices in
// pricedesk.js: price_changes batch, audit, menu refresh, and the 14-day "Did it work?" result and push that follow).
// A dish whose price was changed by hand since the change was planned, or that is no longer on the menu, is left as it
// is and the owner is told. Pending changes can be cancelled.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { applyPrices, readPlan, pricePlan, describe } from './pricedesk.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS price_schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, start_local TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    note TEXT, batch TEXT, user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT, done_by INTEGER);
  CREATE INDEX IF NOT EXISTS idx_price_schedules_status ON price_schedules (status, start_local);
  CREATE TABLE IF NOT EXISTS price_schedule_items (id INTEGER PRIMARY KEY AUTOINCREMENT, schedule_id INTEGER NOT NULL, item_id INTEGER NOT NULL, name TEXT NOT NULL,
    old_cents INTEGER NOT NULL, new_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', note TEXT);
  CREATE INDEX IF NOT EXISTS idx_price_schedule_items ON price_schedule_items (schedule_id);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const usd = (c) => `$${(c / 100).toFixed(2)}`;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const validDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
/** The location's date and time now, "YYYY-MM-DD HH:MM". */
export const localStampNow = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
export const GONE = 'This dish is no longer on the menu';
export const BY_HAND = 'The price was changed by hand since this was planned';

/** Why a dish of a planned change can't be changed now (null when it can). */
function blockOf(it) {
  const m = db.prepare('SELECT price_cents, active FROM menu_items WHERE id = ?').get(it.item_id);
  if (!m || m.active !== 1) return { nowCents: m ? m.price_cents : null, note: GONE };
  return { nowCents: m.price_cents, note: m.price_cents !== it.old_cents ? BY_HAND : null };
}

function view(s) {
  const pending = s.status === 'pending';
  const items = db.prepare('SELECT * FROM price_schedule_items WHERE schedule_id = ? ORDER BY id').all(s.id).map((it) => {
    const blk = blockOf(it);
    return { itemId: it.item_id, name: it.name, oldCents: it.old_cents, newCents: it.new_cents, nowCents: blk.nowCents, status: it.status, note: pending ? blk.note : it.note || null };
  });
  return { id: s.id, startLocal: s.start_local, summary: s.summary, status: s.status, note: s.note || null, batch: s.batch || null, by: nameOf(s.user_id),
    createdAt: s.created_at, doneAt: s.done_at || null, doneBy: nameOf(s.done_by), count: items.length, upCents: items.reduce((a, i) => a + i.newCents - i.oldCents, 0), items };
}
export function scheduleList() {
  return { now: localStampNow(), pending: db.prepare("SELECT * FROM price_schedules WHERE status = 'pending' ORDER BY start_local, id").all().map(view),
    done: db.prepare("SELECT * FROM price_schedules WHERE status <> 'pending' ORDER BY id DESC LIMIT 20").all().map(view) };
}

/** Applies the planned changes that are due. Gives { applied: changes applied (in full or in part), skipped: dishes left as they are }. */
export function scheduleSweep(h) {
  const due = db.prepare("SELECT * FROM price_schedules WHERE status = 'pending' AND start_local <= ? ORDER BY start_local, id").all(localStampNow());
  if (!due.length) return { applied: 0, skipped: 0 };
  if (h.priceSweep) h.priceSweep();
  let applied = 0; let skippedN = 0;
  for (const s of due) {
    const items = db.prepare('SELECT * FROM price_schedule_items WHERE schedule_id = ? ORDER BY id').all(s.id);
    const change = []; const skipped = [];
    for (const it of items) {
      const blk = blockOf(it);
      if (blk.note) skipped.push({ it, note: blk.note });
      else change.push({ id: it.item_id, name: it.name, currentCents: it.old_cents, newCents: it.new_cents });
    }
    const user = s.user_id ? db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(s.user_id) || null : null;
    const batch = change.length ? applyPrices(change, user, null, `${s.summary} (planned for ${s.start_local})`, h.notifyStaff) : null;
    db.transaction(() => {
      for (const c of change) db.prepare("UPDATE price_schedule_items SET status = 'applied' WHERE schedule_id = ? AND item_id = ?").run(s.id, c.id);
      for (const x of skipped) db.prepare("UPDATE price_schedule_items SET status = 'skipped', note = ? WHERE id = ?").run(x.note, x.it.id);
      db.prepare("UPDATE price_schedules SET status = ?, batch = ?, note = ?, done_at = datetime('now') WHERE id = ?")
        .run(change.length ? 'applied' : 'skipped', batch, skipped.length ? `${skipped.length} of ${items.length} left as ${skipped.length === 1 ? 'it was' : 'they were'}` : null, s.id);
    })();
    if (change.length) applied += 1;
    if (skipped.length) {
      skippedN += skipped.length;
      audit(null, 'menu.price_schedule_skip', `${s.summary}: ${skipped.map((x) => x.it.name).join(', ')}`.slice(0, 500), null);
      const biz = getSettings().business_name;
      const why = (x) => `${x.it.name} (${x.note === GONE ? 'no longer on the menu' : 'price changed by hand since'})`;
      pushToUsers(['owner'], { title: change.length ? `${biz}: some planned prices were not changed` : `${biz}: a planned price change was skipped`,
        body: `Left as ${skipped.length === 1 ? 'it was' : 'they were'}: ${skipped.slice(0, 5).map(why).join(', ')}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}. Plan a new change in the Price Desk if you still want it.`,
        tag: 'price-schedule', url: '/price-desk' }).catch(() => {});
    }
  }
  return { applied, skipped: skippedN };
}

export function registerPriceSchedule({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');

  staff.get('/price-schedule', mgr, (req, res) => res.json(scheduleList()));
  staff.post('/price-schedule', owner, (req, res) => {
    const w = parse(z.object({ date: z.string().max(20).default(''), time: z.string().max(10).default(''), itemId: z.number().int().optional(),
      newCents: z.number().int().min(0).max(10000000).optional() }), req.body);
    if (!validDay(w.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.time)) throw err('Pick a date and time');
    const start = `${w.date} ${w.time}`;
    if (start <= localStampNow()) throw err('Pick a time later than now');
    if (w.date > addDays(localToday(), 366)) throw err('Pick a date within a year');
    let change; let summary;
    if (w.itemId !== undefined) {
      if (w.newCents === undefined) throw err('Enter the new price');
      const m = db.prepare('SELECT id, name, price_cents FROM menu_items WHERE id = ? AND active = 1').get(w.itemId);
      if (!m) throw err('That dish was not found', 404);
      if (m.price_cents === w.newCents) throw err('That is already the price');
      change = [{ id: m.id, name: m.name, currentCents: m.price_cents, newCents: w.newCents }];
      summary = `${m.name}: ${usd(m.price_cents)} to ${usd(w.newCents)}`;
    } else {
      const b = readPlan(req.body, parse);
      change = pricePlan(b).items.filter((r) => r.changeCents !== 0).map((r) => ({ id: r.id, name: r.name, currentCents: r.currentCents, newCents: r.newCents }));
      if (!change.length) throw err('None of these prices would change');
      summary = describe(b);
    }
    for (const c of change) {
      const p = db.prepare("SELECT s.start_local FROM price_schedule_items i JOIN price_schedules s ON s.id = i.schedule_id WHERE i.item_id = ? AND s.status = 'pending' ORDER BY s.start_local LIMIT 1").get(c.id);
      if (p) throw err(`${c.name} already has a price change planned for ${p.start_local}. Cancel that one first.`, 409);
    }
    const id = db.transaction(() => {
      const sid = Number(db.prepare('INSERT INTO price_schedules (start_local, summary, user_id) VALUES (?,?,?)').run(start, summary, req.user.id).lastInsertRowid);
      for (const c of change) db.prepare('INSERT INTO price_schedule_items (schedule_id, item_id, name, old_cents, new_cents) VALUES (?,?,?,?,?)').run(sid, c.id, c.name, c.currentCents, c.newCents);
      return sid;
    })();
    audit(req.user, 'menu.price_schedule', `${change.length} price${change.length === 1 ? '' : 's'} on ${start}: ${summary}`, clientIp(req)); notifyStaff('menu');
    res.json(view(db.prepare('SELECT * FROM price_schedules WHERE id = ?').get(id)));
  });
  staff.post('/price-schedule/check', owner, (req, res) => res.json({ ...scheduleSweep(h), ...scheduleList() }));
  staff.post('/price-schedule/:id/cancel', owner, (req, res) => {
    const s = db.prepare('SELECT * FROM price_schedules WHERE id = ?').get(idParam(req));
    if (!s) throw err('Not found', 404);
    if (s.status !== 'pending') throw err('This change is no longer waiting', 409);
    db.transaction(() => {
      db.prepare("UPDATE price_schedules SET status = 'cancelled', done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.id, s.id);
      db.prepare("UPDATE price_schedule_items SET status = 'cancelled' WHERE schedule_id = ?").run(s.id);
    })();
    audit(req.user, 'menu.price_schedule_cancel', `${s.start_local}: ${s.summary}`, clientIp(req)); notifyStaff('menu');
    res.json(view(db.prepare('SELECT * FROM price_schedules WHERE id = ?').get(s.id)));
  });
  every('scheduled prices', 60_000, () => forEachLocation(() => { scheduleSweep(h); }).catch(() => {}));
}
