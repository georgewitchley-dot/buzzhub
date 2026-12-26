// Allergy check on catering events (round 62). An event can list the dishes it serves (catering_hold_dishes: the menu
// item, its name when it was added and the portions, optional). They are sent as `dishes` [{itemId, portions}] when the
// event is set aside from the Scale for catering page, carried over by Book again, and changed with
// PUT /catering-holds/:id/dishes (the whole list is replaced; audited). Each dish's allergens and diet tags are read from
// the menu (menu_items.allergens / diet, reach.js) every time, so a change on the menu shows at once.
// Warnings (`dietaryWarnings` on the event, the staff event list and the kitchen prep groups; NOT on the client's quote
// page or the invoice), against the event's dietary needs (caterdiet.js), one per need and dish:
//   nut allergy > 0  -> dishes with tree nuts or peanuts   ("3 guests need nut-free; Pesto pasta contains tree nuts")
//   gluten-free > 0  -> dishes with wheat
//   dairy-free > 0   -> dishes with milk
//   vegan > 0        -> dishes marked "Contains meat", or with milk, eggs, fish or shellfish
//   vegetarian > 0   -> dishes marked "Contains meat", or with fish or shellfish
//   (round 63: "Contains meat" is menu_items.contains_meat, set in Menu details; it is not an allergen, so it does not
//   count as allergen info for the note below)
// Dishes with no allergens and no diet tags marked count as "no allergen info": one note, `allergyNote`
// ("2 dishes have no allergen info"), when the event has dietary needs.
// "Checked": POST /catering-holds/:id/allergy-checked (managers, audited catering.allergy_checked) keeps who and when,
// with the dishes and dietary needs it was for (allergy_checked_for). A later change to the dishes or the dietary needs
// clears it (going back to exactly the dishes and needs that were checked counts as checked again). Needs you: an upcoming booked event (held, today to 14 days ahead) with warnings that nobody marked checked
// shows "Check allergies for <event>" (cat-allergy-<id>, store/catering).
// Kitchen prep: dietTotals(groups) adds up the day's catering events for the prep list (GET /prep, /api/kds/prep):
// guests, each dietary count, the "other" notes with the event name and every warning.
// Port: backend/internal/server/caterallergy.go (migration 0086).
import { z } from 'zod';
import { db, registerSchema, localToday, audit } from './db.js';
import { ALLERGENS } from './reach.js';
import { DIET_KEYS, dietOf, dietText } from './caterdiet.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS catering_hold_dishes (id INTEGER PRIMARY KEY AUTOINCREMENT, hold_id INTEGER NOT NULL, item_id INTEGER NOT NULL, name TEXT NOT NULL,
    portions REAL);
  CREATE INDEX IF NOT EXISTS idx_catering_hold_dishes ON catering_hold_dishes (hold_id);`);
  // the "Checked" columns on catering_holds (allergy_checked_at / _by / _for) are added with the others in caterhold.js
});

export const ALLERGY_DAYS = 14;
export const DISHES_MAX = 60;
/** What each dietary need can't have: [key, how many guests "need" it, allergens]. */
const NEEDS = [['nutAllergy', 'nut-free', ['tree nuts', 'peanuts']], ['glutenFree', 'gluten-free', ['wheat']], ['dairyFree', 'dairy-free', ['milk']],
  ['vegan', 'vegan', ['meat', 'milk', 'eggs', 'fish', 'shellfish']], ['vegetarian', 'vegetarian', ['meat', 'fish', 'shellfish']]];
/** Whether a dish has one of the things a need can't have ("meat" is the dish's Contains meat marker). */
const hasBad = (d, a) => (a === 'meat' ? d.containsMeat === true : d.allergens.includes(a));
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const andList = (a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const list = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; } };
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d) => `${DOW[new Date(`${d}T12:00:00Z`).getUTCDay()]}, ${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;

/** The dishes sent with a create or PUT /dishes: undefined when left out, else [{ itemId, portions, name }] (checked against the menu). */
export function dishField(v) {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v)) throw err('Give the dishes as a list');
  if (v.length > DISHES_MAX) throw err(`Keep it to ${DISHES_MAX} dishes or fewer`);
  const out = [];
  for (const x of v) {
    if (!x || typeof x !== 'object' || Array.isArray(x) || typeof x.itemId !== 'number' || !Number.isInteger(x.itemId)) throw err('Pick each dish from the menu');
    const p = x.portions;
    if (p !== undefined && p !== null && (typeof p !== 'number' || !Number.isFinite(p) || p <= 0 || p > 100000)) throw err('Give the portions as a number above 0, up to 100000');
    out.push({ itemId: x.itemId, portions: p ?? null });
  }
  if (new Set(out.map((x) => x.itemId)).size !== out.length) throw err('Each dish once');
  for (const x of out) {
    const m = db.prepare('SELECT name FROM menu_items WHERE id = ?').get(x.itemId);
    if (!m) throw err('That dish is not on the menu', 404);
    x.name = m.name;
  }
  return out;
}
/** Replaces the event's dishes. */
export function saveDishes(holdId, dishes) {
  db.prepare('DELETE FROM catering_hold_dishes WHERE hold_id = ?').run(holdId);
  for (const x of dishes) db.prepare('INSERT INTO catering_hold_dishes (hold_id, item_id, name, portions) VALUES (?,?,?,?)').run(holdId, x.itemId, x.name, x.portions);
}
/** Book again: the same dishes on the new event. */
export function copyDishes(fromId, toId) {
  for (const x of db.prepare('SELECT * FROM catering_hold_dishes WHERE hold_id = ? ORDER BY id').all(fromId)) {
    db.prepare('INSERT INTO catering_hold_dishes (hold_id, item_id, name, portions) VALUES (?,?,?,?)').run(toId, x.item_id, x.name, x.portions);
  }
}

/** The event's dishes with their allergens from the menu. */
export function holdDishes(holdId) {
  return db.prepare(`SELECT d.item_id, d.name, d.portions, m.name menu_name, m.allergens, m.diet, m.contains_meat FROM catering_hold_dishes d LEFT JOIN menu_items m ON m.id = d.item_id
    WHERE d.hold_id = ? ORDER BY d.id`).all(holdId).map((r) => {
    const has = list(r.allergens);
    const allergens = [...ALLERGENS.filter((a) => has.includes(a)), ...has.filter((a) => !ALLERGENS.includes(a))];
    return { itemId: r.item_id, name: r.menu_name || r.name, portions: r.portions ?? null, allergens, containsMeat: r.contains_meat === 1, noInfo: !allergens.length && !list(r.diet).length };
  });
}
/** One menu item's allergens (in the menu's order) and whether nothing is marked on it, for the Scale for catering sheet. */
export function dishAllergyInfo(itemId) {
  const m = db.prepare('SELECT allergens, diet, contains_meat FROM menu_items WHERE id = ?').get(itemId);
  const has = list(m?.allergens);
  const allergens = [...ALLERGENS.filter((a) => has.includes(a)), ...has.filter((a) => !ALLERGENS.includes(a))];
  return { allergens, containsMeat: m?.contains_meat === 1, noAllergenInfo: !allergens.length && !list(m?.diet).length };
}
/** One warning per dietary need and dish that has something that need can't have. */
export function warningsOf(dishes, diet) {
  const out = [];
  if (!diet) return out;
  for (const [k, label, bad] of NEEDS) {
    const n = diet[k];
    if (!(n > 0)) continue;
    for (const d of dishes) {
      const found = bad.filter((a) => hasBad(d, a));
      if (!found.length) continue;
      const who = k === 'vegan' || k === 'vegetarian' ? `${n} guest${n === 1 ? ' is' : 's are'} ${label}` : `${n} guest${n === 1 ? ' needs' : 's need'} ${label}`;
      out.push({ need: k, label, guests: n, itemId: d.itemId, dish: d.name, allergen: andList(found), allergens: found, text: `${who}; ${d.name} contains ${andList(found)}` });
    }
  }
  return out;
}
/** What a "Checked" was for: the dishes and the dietary needs. */
const sigOf = (dishes, diet) => `${dishes.map((d) => d.itemId).join(',')}|${dietText(diet) || ''}`;
const noteOf = (dishes, diet) => {
  const n = diet ? dishes.filter((d) => d.noInfo).length : 0;
  return n ? `${n} dish${n === 1 ? ' has' : 'es have'} no allergen info` : null;
};

/** The fields added to the event and the staff event list. */
export function allergyView(h, today = localToday()) {
  const dishes = holdDishes(h.id); const diet = dietOf(h);
  const warnings = warningsOf(dishes, diet);
  const checked = h.allergy_checked_at && h.allergy_checked_for === sigOf(dishes, diet) ? { at: h.allergy_checked_at, by: nameOf(h.allergy_checked_by) } : null;
  const due = warnings.length > 0 && !checked && h.status === 'held' && h.event_date >= today && h.event_date <= addDays(today, ALLERGY_DAYS);
  return { dishes, dietaryWarnings: warnings, allergyNote: noteOf(dishes, diet), allergyChecked: checked, allergyCheckDue: due };
}
/** The fields added to a kitchen prep group. */
export function allergyPrep(h) {
  const dishes = holdDishes(h.id); const diet = dietOf(h);
  return { dishes: dishes.map((d) => d.name), dietaryWarnings: warningsOf(dishes, diet), allergyNote: noteOf(dishes, diet) };
}
/** Marks the event's warnings checked (for its current dishes and dietary needs). Returns how many warnings. */
export function markChecked(h, userId) {
  const dishes = holdDishes(h.id); const diet = dietOf(h);
  const n = warningsOf(dishes, diet).length;
  if (!n) throw err('Nothing to check: no dish on this event clashes with the dietary needs');
  db.prepare("UPDATE catering_holds SET allergy_checked_at = datetime('now'), allergy_checked_by = ?, allergy_checked_for = ? WHERE id = ?").run(userId, sigOf(dishes, diet), h.id);
  return n;
}
/** Needs you: booked events in the next ALLERGY_DAYS days with warnings nobody marked checked. */
export function cateringAllergyDue(today = localToday()) {
  return db.prepare("SELECT * FROM catering_holds WHERE status = 'held' AND event_date >= ? AND event_date <= ? ORDER BY event_date, id").all(today, addDays(today, ALLERGY_DAYS))
    .map((h) => ({ h, v: allergyView(h, today) })).filter((x) => x.v.allergyCheckDue).map(({ h, v }) => {
      const w = v.dietaryWarnings; const more = w.length - 1;
      return { id: h.id, name: h.name, eventDate: h.event_date, count: w.length, title: `Check allergies for ${h.name}`,
        detail: `${w[0].text}${more ? ` (and ${more} more)` : ''}. The event is on ${dayLabel(h.event_date)}. Tell the kitchen, then press Checked on the Scale for catering page.` };
    });
}

/** The day's dietary totals across the catering groups on one prep list (null when there are none). */
export function dietTotals(groups) {
  if (!groups.length) return null;
  const t = { events: groups.length, guests: 0, noGuestCount: 0 };
  for (const [k] of DIET_KEYS) t[k] = 0;
  const other = []; const warnings = [];
  for (const g of groups) {
    const x = db.prepare('SELECT guests, dietary FROM catering_holds WHERE id = ?').get(g.holdId);
    if (x?.guests > 0) t.guests += x.guests; else t.noGuestCount += 1;
    const d = dietOf(x);
    if (d) {
      for (const [k] of DIET_KEYS) t[k] += d[k];
      if (d.other) other.push({ holdId: g.holdId, event: g.name, text: d.other, allergy: /allerg/i.test(d.other) });
    }
    for (const w of g.dietaryWarnings || []) warnings.push({ holdId: g.holdId, event: g.name, ...w });
  }
  const counts = DIET_KEYS.filter(([k]) => t[k] > 0).map(([k, , word]) => `${t[k]} ${word}`).join(', ');
  const ev = `${t.events} event${t.events === 1 ? '' : 's'}`;
  return { ...t, other, warnings, allergy: t.nutAllergy > 0 || other.some((o) => o.allergy) || warnings.length > 0,
    guestsText: t.guests ? `${t.guests} guest${t.guests === 1 ? '' : 's'} across ${ev}${t.noGuestCount ? ` (${t.noGuestCount} without a guest count)` : ''}` : `${ev}, no guest count`,
    text: counts || 'No dietary needs counted' };
}

export function registerCaterAllergy({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  h.cateringAllergyDue = cateringAllergyDue; // Needs you (autopilot.js)
  const hold = (req) => { const x = db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(idParam(req)); if (!x) throw err('Not found', 404); return x; };
  const view = (id) => h.cateringHoldView(db.prepare('SELECT * FROM catering_holds WHERE id = ?').get(id));

  staff.put('/catering-holds/:id/dishes', mgr, (req, res) => {
    const b = parse(z.object({ dishes: z.any().optional() }), req.body);
    const x = hold(req);
    if (!['held', 'used'].includes(x.status)) throw err('This event is no longer booked', 409);
    if (b.dishes === undefined) throw err('Give the dishes as a list');
    const dishes = dishField(b.dishes);
    db.transaction(() => saveDishes(x.id, dishes))();
    audit(req.user, 'catering.dishes', `${x.name} (${x.event_date}): ${dishes.length ? dishes.map((d) => d.name).join(', ') : 'no dishes'}`, clientIp(req));
    notifyStaff('menu');
    res.json(view(x.id));
  });
  staff.post('/catering-holds/:id/allergy-checked', mgr, (req, res) => {
    const x = hold(req);
    if (!['held', 'used'].includes(x.status)) throw err('This event is no longer booked', 409);
    const n = markChecked(x, req.user.id);
    audit(req.user, 'catering.allergy_checked', `${x.name} (${x.event_date}): ${n} allergy warning${n === 1 ? '' : 's'} checked`, clientIp(req));
    notifyStaff('menu');
    res.json(view(x.id));
  });
}
