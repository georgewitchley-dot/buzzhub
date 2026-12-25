// Round 59: repair or replace, and warranty claims (equipment). Ported to Go in backend/internal/server/equipcare.go.
// Repair or replace: equipment has purchase_cents and purchased_on (columns added in owner.js). The equipment answers
// add repairs12mCents / repairs12mCount (repair and service logs in the last 365 days) and replaceHint: a sentence once
// those costs reach equipment_replace_pct percent of the purchase price (default 50, 0 = off) or the machine is
// equipment_life_years old (default 0 = off). Owners are told once per machine when it first crosses
// (equipment.replace_warned_at; push tag eq-replace-<id>, audited equipment.replace_hint): right after a repair or
// service is logged or the machine is saved, by the hourly "equipment warranty" job, and by POST /equipment/replace-check.
// Warranty claims (equipment_claims): managers open one on a machine (allowed after the warranty ended, with a warning
// in the answer), change its status (open, waiting, approved, denied, closed) and list them. Claims still open or
// waiting with no change for more than 14 days are a Needs you item. Routes: POST /equipment/:id/claims, PUT
// /equipment-claims/:id (the Go router cannot have /equipment/claims/:id next to /equipment/:id/items), GET /equipment/claims.
// Round 60: a replacement plan for a year (GET /equipment/replace-plan?year=), and warranty claim reminders: a claim can
// have the vendor's email (vendor_email) and, while it is open or waiting, the daily job "warranty claim reminders"
// (hourly, acts from 9:00) emails the vendor a polite reminder 7 days after the last change or reminder, at most 4 per
// claim (reminders_sent, last_reminder_on), unless managers turned reminders off for it (remind = 0). Sent through
// emailGuest (kind 'warranty-claim', so the sent emails log keeps it), audited equipment.claim_reminder.
// POST /equipment-claims/remind-check runs it now (managers, any time of day).
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers, emailGuest, emailEnabled } from './notify.js';
import { warrantyDay } from './warranty.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS equipment_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, equipment_id INTEGER NOT NULL, issue TEXT NOT NULL,
    claim_number TEXT, vendor_contact TEXT, opened_on TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', outcome TEXT, refund_cents INTEGER, note TEXT,
    by_id INTEGER, changed_on TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_equipment_claims ON equipment_claims (equipment_id, id);`);
  const cols = new Set(db.prepare('PRAGMA table_info(equipment_claims)').all().map((c) => c.name));
  for (const [c, def] of [['vendor_email', 'TEXT'], ['remind', 'INTEGER NOT NULL DEFAULT 1'], ['reminders_sent', 'INTEGER NOT NULL DEFAULT 0'], ['last_reminder_on', 'TEXT']]) {
    if (!cols.has(c)) db.exec(`ALTER TABLE equipment_claims ADD COLUMN ${c} ${def}`);
  }
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const validDay = (d) => { const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
/** "$1,240": whole dollars with thousands commas. */
const wholeDollars = (cents) => `$${String(Math.round(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
const money = (c) => `$${(c / 100).toFixed(2)}`;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export const CLAIM_STATUSES = ['open', 'waiting', 'approved', 'denied', 'closed'];
/** A claim gets a Needs you item after this many days without a change. */
export const CLAIM_QUIET_DAYS = 14;
/** Days between reminders to the vendor, and the most reminders one claim gets. */
export const CLAIM_REMIND_DAYS = 7;
export const CLAIM_REMIND_MAX = 4;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** "Mar 3" */
const shortDay = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;

/** Full years from the purchase day to today. */
const yearsOld = (from, today) => Number(today.slice(0, 4)) - Number(from.slice(0, 4)) - (today.slice(5) < from.slice(5) ? 1 : 0);

/** repairs12mCents, repairs12mCount, replaceHint and openClaims for an equipment row. */
export function equipReplaceFields(e, today = localToday()) {
  const r = db.prepare("SELECT COALESCE(SUM(cost_cents),0) c, COUNT(*) n FROM equipment_events WHERE equipment_id = ? AND kind IN ('repair','service') AND at > datetime('now','-365 days')").get(e.id);
  const openClaims = db.prepare("SELECT COUNT(*) n FROM equipment_claims WHERE equipment_id = ? AND status IN ('open','waiting')").get(e.id).n;
  const s = getSettings();
  const pctSet = num(s.equipment_replace_pct); const life = num(s.equipment_life_years);
  const price = num(e.purchase_cents);
  const pctHit = pctSet > 0 && price > 0 && r.c > 0 && r.c * 100 >= pctSet * price;
  const age = e.purchased_on && /^\d{4}-\d{2}-\d{2}$/.test(e.purchased_on) && e.purchased_on <= today ? yearsOld(e.purchased_on, today) : null;
  const ageHit = life > 0 && age !== null && age >= life;
  let replaceHint = null;
  if (pctHit) {
    const pct = Math.round((r.c * 100) / price);
    replaceHint = `Repairs in the last 12 months cost ${wholeDollars(r.c)}, ${pct}% of what it cost new${ageHit ? `, and it is ${age} years old` : ''}. Think about replacing it.`;
  } else if (ageHit) {
    replaceHint = `It is ${age} years old, past the ${life} ${life === 1 ? 'year' : 'years'} you expect a machine to last${r.c > 0 ? `, and repairs in the last 12 months cost ${wholeDollars(r.c)}` : ''}. Think about replacing it.`;
  }
  return { repairs12mCents: r.c, repairs12mCount: r.n, replaceHint, openClaims };
}

/** Tells owners once per machine when it first may be worth replacing. Returns who was told. */
export function replaceSweep(today = localToday()) {
  const biz = getSettings().business_name;
  const out = [];
  for (const e of db.prepare('SELECT * FROM equipment WHERE active = 1 AND replace_warned_at IS NULL ORDER BY id').all()) {
    const { replaceHint } = equipReplaceFields(e, today);
    if (!replaceHint) continue;
    db.prepare("UPDATE equipment SET replace_warned_at = datetime('now') WHERE id = ?").run(e.id);
    audit(null, 'equipment.replace_hint', `${e.name}: ${replaceHint}`, null);
    pushToUsers(['owner'], { title: `${biz}: replace ${e.name}?`, body: replaceHint, tag: `eq-replace-${e.id}`, url: '/equipment' }).catch(() => {});
    out.push({ id: e.id, name: e.name, text: replaceHint });
  }
  return out;
}

/** One claim as the answers show it. */
function claimView(c, today = localToday()) {
  const last = c.changed_on || c.opened_on;
  const quiet = daysBetween(last, today);
  const active = c.status === 'open' || c.status === 'waiting';
  const sent = Number(c.reminders_sent) || 0;
  const remind = c.remind === undefined || c.remind === null ? true : Number(c.remind) === 1;
  const base = c.last_reminder_on && c.last_reminder_on > last ? c.last_reminder_on : last;
  const next = active && remind && c.vendor_email && sent < CLAIM_REMIND_MAX ? addDays(base, CLAIM_REMIND_DAYS) : null;
  return {
    id: c.id, equipmentId: c.equipment_id, equipment: c.equipment_name || null, issue: c.issue, claimNumber: c.claim_number || null, vendorContact: c.vendor_contact || null,
    openedOn: c.opened_on, status: c.status, outcome: c.outcome || null, refundCents: c.refund_cents ?? null, note: c.note || null, byName: c.by_name || null,
    lastChangeOn: last, quietDays: quiet, stale: active && quiet > CLAIM_QUIET_DAYS,
    vendorEmail: c.vendor_email || null, remind, remindersSent: sent, remindMax: CLAIM_REMIND_MAX, lastReminderOn: c.last_reminder_on || null, nextReminderOn: next,
    reminderText: c.last_reminder_on ? `Last reminder sent ${shortDay(c.last_reminder_on)} (${sent} of ${CLAIM_REMIND_MAX})` : null,
    afterWarranty: Boolean(c.warranty_until) && c.opened_on > c.warranty_until, createdAt: c.created_at, updatedAt: c.updated_at,
  };
}
const CLAIM_SQL = `SELECT c.*, e.name equipment_name, e.warranty_until, e.serial equipment_serial, u.name by_name FROM equipment_claims c LEFT JOIN equipment e ON e.id = c.equipment_id
  LEFT JOIN users u ON u.id = c.by_id`;
export const claimsFor = (equipmentId) => db.prepare(`${CLAIM_SQL} WHERE c.equipment_id = ? ORDER BY c.id DESC`).all(equipmentId).map((c) => claimView(c));

/** Open or waiting claims with no change for more than CLAIM_QUIET_DAYS days (Needs you). */
export function claimsStale(today = localToday()) {
  return db.prepare(`${CLAIM_SQL} WHERE c.status IN ('open','waiting') ORDER BY c.id`).all().map((c) => claimView(c, today)).filter((c) => c.stale)
    .map((c) => ({ id: c.id, title: `Warranty claim for ${c.equipment || 'a machine'} has had no answer for ${c.quietDays} days`,
      detail: `Opened on ${warrantyDay(c.openedOn)}${c.vendorContact ? ` with ${c.vendorContact}` : ''}. Chase it up, then update the claim on the Equipment page.` }));
}

/* ================= replacement plan ================= */
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** Machines to plan to replace in a year: the ones with a replace hint today (repairs reached equipment_replace_pct of
 * the price, or past equipment_life_years), and the ones whose expected life ends that year. Each with why, what it
 * cost new (null when unknown: "Set the price") and a suggested month: the month its life ends, else next month this
 * year (January for a later year). Total budget = the known prices. */
export function replacePlan(year, today = localToday()) {
  const s = getSettings(); const life = num(s.equipment_life_years); const pct = num(s.equipment_replace_pct);
  const cy = Number(today.slice(0, 4)); const cm = Number(today.slice(5, 7));
  const items = [];
  for (const e of db.prepare('SELECT * FROM equipment WHERE active = 1 ORDER BY name, id').all()) {
    const f = equipReplaceFields(e, today);
    const bought = e.purchased_on && /^\d{4}-\d{2}-\d{2}$/.test(e.purchased_on) && validDay(e.purchased_on) ? e.purchased_on : null;
    const endsThisYear = life > 0 && bought !== null && Number(bought.slice(0, 4)) + life === year;
    if (!f.replaceHint && !endsThisYear) continue;
    const month = f.replaceHint ? (year === cy ? Math.min(12, cm + 1) : 1) : Number(bought.slice(5, 7));
    const why = f.replaceHint || `Its expected life of ${life} ${life === 1 ? 'year' : 'years'} ends in ${MONTH_NAMES[month - 1]} ${year}.`;
    const price = num(e.purchase_cents) > 0 ? num(e.purchase_cents) : null;
    items.push({ id: e.id, name: e.name, location: e.location || null, why, purchaseCents: price, needsPrice: price === null, purchasedOn: bought,
      repairs12mCents: f.repairs12mCents, month, monthName: MONTH_NAMES[month - 1] });
  }
  items.sort((a, b) => a.month - b.month || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.id - b.id);
  const totalCents = items.reduce((t, x) => t + (x.purchaseCents || 0), 0);
  const noPrice = items.filter((x) => x.needsPrice).length;
  const n = items.length;
  const text = !n ? `Nothing to replace in ${year}.`
    : `${n} ${n === 1 ? 'machine' : 'machines'} to replace in ${year}, ${wholeDollars(totalCents)} in all${noPrice ? ` (${noPrice} without a price yet)` : ''}.`;
  return { year, lifeYears: life, replacePct: pct, count: n, totalCents, noPriceCount: noPrice, items, text };
}

/* ================= warranty claim reminders ================= */
/** The reminder email to the vendor. */
export function claimReminderEmail(c, n, biz) {
  const machine = c.equipment_name || 'machine';
  return {
    subject: `Warranty claim ${c.claim_number ? `${c.claim_number} ` : ''}for our ${machine}`,
    message: `Hello,\n\nWe are following up on our warranty claim for the ${machine}.\n\nSerial number: ${c.equipment_serial || 'not on file'}\nClaim number: ${c.claim_number || 'not given yet'}\nThe issue: ${c.issue}\nOpened on: ${warrantyDay(c.opened_on)}\n\nCould you let us know where the claim stands and what happens next?${n > 1 ? ` This is reminder ${n} of ${CLAIM_REMIND_MAX}.` : ''}\n\nThank you,\n${biz}`,
  };
}
/** Emails each vendor whose claim is due a reminder. Returns what was sent. */
export async function claimReminderSweep(today = localToday()) {
  const s = getSettings();
  const out = [];
  const due = db.prepare(`${CLAIM_SQL} WHERE c.status IN ('open','waiting') AND c.remind = 1 AND c.reminders_sent < ? AND c.vendor_email IS NOT NULL AND c.vendor_email <> '' ORDER BY c.id`)
    .all(CLAIM_REMIND_MAX).filter((c) => { const v = claimView(c, today); return v.nextReminderOn && v.nextReminderOn <= today; });
  for (const c of due) {
    const n = (Number(c.reminders_sent) || 0) + 1;
    const m = claimReminderEmail(c, n, s.business_name);
    const r = await emailGuest(c.vendor_email, { kind: 'warranty-claim', businessName: s.business_name, subject: m.subject, message: m.message, link: process.env.PUBLIC_URL || '', accent: s.accent, button: s.business_name }).catch(() => ({ ok: false }));
    if (!r?.ok) continue;
    db.prepare('UPDATE equipment_claims SET reminders_sent = ?, last_reminder_on = ? WHERE id = ?').run(n, today, c.id);
    audit(null, 'equipment.claim_reminder', `${c.equipment_name || 'Machine'}: reminder ${n} of ${CLAIM_REMIND_MAX} sent`, null);
    out.push({ id: c.id, equipment: c.equipment_name || null, n, text: `Reminder ${n} of ${CLAIM_REMIND_MAX} sent about the ${c.equipment_name || 'machine'}` });
  }
  return out;
}
const HOUR9 = new Map();
/** From 9:00 in the business time zone. */
function remindDue(now = new Date()) {
  const tz = currentTz();
  if (!HOUR9.has(tz)) HOUR9.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return Number(HOUR9.get(tz).format(now)) >= 9;
}

export function registerEquipCare({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff, wrap } = h;
  const mgr = requireAuth('manager');

  staff.post('/equipment/replace-check', mgr, (req, res) => {
    const warned = replaceSweep();
    if (warned.length) notifyStaff('equipment');
    const s = getSettings();
    res.json({ pct: num(s.equipment_replace_pct), years: num(s.equipment_life_years), count: warned.length, warned });
  });

  // registered before owner.js, so /equipment/claims is not read as a machine id
  staff.get('/equipment/claims', mgr, (req, res) => {
    const st = String(req.query.status || '');
    if (st && st !== 'active' && !CLAIM_STATUSES.includes(st)) throw err('Unknown status');
    const where = !st ? '' : st === 'active' ? " WHERE c.status IN ('open','waiting')" : ' WHERE c.status = ?';
    const claims = db.prepare(`${CLAIM_SQL}${where} ORDER BY c.id DESC`).all(...(st && st !== 'active' ? [st] : [])).map((c) => claimView(c));
    const all = db.prepare(`${CLAIM_SQL} WHERE c.status IN ('open','waiting')`).all().map((c) => claimView(c));
    res.json({ claims, count: claims.length, openCount: all.length, staleCount: all.filter((c) => c.stale).length });
  });

  // round 60: the plan for a year (owners and managers)
  staff.get('/equipment/replace-plan', mgr, (req, res) => {
    const today = localToday(); const cy = Number(today.slice(0, 4));
    const y = req.query.year === undefined || req.query.year === '' ? String(cy) : String(req.query.year);
    if (!/^\d{4}$/.test(y) || Number(y) < cy || Number(y) > cy + 10) throw err('Pick a year from this year up to 10 years ahead');
    res.json(replacePlan(Number(y), today));
  });

  staff.post('/equipment-claims/remind-check', mgr, wrap(async (req, res) => {
    const sent = await claimReminderSweep();
    if (sent.length) notifyStaff('equipment');
    res.json({ count: sent.length, sent, emailEnabled: emailEnabled() });
  }));

  staff.post('/equipment/:id/claims', mgr, (req, res) => {
    const b = parse(z.object({ issue: z.string().trim().min(1).max(500), claimNumber: z.string().trim().max(60).optional(), vendorContact: z.string().trim().max(120).optional(),
      openedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')), vendorEmail: z.string().trim().email().max(120).optional().or(z.literal('')), remind: z.boolean().optional() }), req.body);
    const e = db.prepare('SELECT * FROM equipment WHERE id = ? AND active = 1').get(idParam(req)); if (!e) throw err('Not found', 404);
    const today = localToday();
    const opened = b.openedOn || today;
    if (!validDay(opened)) throw err('That date is not a real day');
    if (opened > today) throw err("The claim can't start in the future");
    if (daysBetween(opened, today) > 730) throw err('That date is more than 2 years ago');
    const id = Number(db.prepare('INSERT INTO equipment_claims (equipment_id, issue, claim_number, vendor_contact, opened_on, by_id, vendor_email, remind) VALUES (?,?,?,?,?,?,?,?)')
      .run(e.id, b.issue, b.claimNumber || null, b.vendorContact || null, opened, req.user.id, b.vendorEmail || null, b.remind === false ? 0 : 1).lastInsertRowid);
    let warning = null;
    if (!e.warranty_until) warning = `There is no warranty end date on file for ${e.name}. Check with the vendor that it is still covered.`;
    else if (opened > e.warranty_until) warning = `The warranty on ${e.name} ended on ${warrantyDay(e.warranty_until)}, before this claim was opened. The vendor may still say no.`;
    audit(req.user, 'equipment.claim_open', `${e.name}: ${b.issue}`, clientIp(req)); notifyStaff('equipment');
    res.json({ ok: true, id, warning, claim: claimView(db.prepare(`${CLAIM_SQL} WHERE c.id = ?`).get(id), today) });
  });

  staff.put('/equipment-claims/:id', mgr, (req, res) => {
    const b = parse(z.object({ status: z.enum(CLAIM_STATUSES).optional(), outcome: z.string().trim().max(300).optional(), refundCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
      note: z.string().trim().max(500).optional(), vendorEmail: z.string().trim().email().max(120).optional().or(z.literal('')), remind: z.boolean().optional() }), req.body);
    const c = db.prepare(`${CLAIM_SQL} WHERE c.id = ?`).get(idParam(req)); if (!c) throw err('Not found', 404);
    const outcome = b.outcome !== undefined ? b.outcome || null : c.outcome;
    const refund = b.refundCents !== undefined ? b.refundCents : c.refund_cents;
    const note = b.note !== undefined ? b.note || null : c.note;
    const status = b.status ?? c.status;
    const vendorEmail = b.vendorEmail !== undefined ? b.vendorEmail || null : c.vendor_email;
    const remind = b.remind !== undefined ? (b.remind ? 1 : 0) : c.remind;
    db.prepare("UPDATE equipment_claims SET status = ?, outcome = ?, refund_cents = ?, note = ?, vendor_email = ?, remind = ?, changed_on = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, outcome, refund, note, vendorEmail, remind, localToday(), c.id);
    audit(req.user, 'equipment.claim_update', `${c.equipment_name || 'Machine'}: ${status}${refund ? ` (${money(refund)} back)` : ''}${b.remind !== undefined && (b.remind ? 1 : 0) !== Number(c.remind) ? `, reminders ${b.remind ? 'on' : 'off'}` : ''}`, clientIp(req)); notifyStaff('equipment');
    res.json({ ok: true, claim: claimView(db.prepare(`${CLAIM_SQL} WHERE c.id = ?`).get(c.id)) });
  });

  h.equipClaimsStale = claimsStale; // "Needs you" (autopilot.js)
  every('warranty claim reminders', 60 * 60_000, () => forEachLocation(async () => { if (remindDue() && (await claimReminderSweep()).length) notifyStaff('equipment'); }).catch(() => {}));
}
