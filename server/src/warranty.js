// Equipment warranties (round 58). The equipment list (owner.js) already had warranty_until; this adds warranty_note (what
// it covers, who to call) and warranty_warned_for (the warranty end date owners and managers were last told about).
// Ported to Go in backend/internal/server/warranty.go.
// - GET /equipment and /equipment/:id add warrantyUntil, warrantyDaysLeft (days from today, negative once it ended, null
//   without a date) and underWarranty (true up to and including the last day).
// - Logging an issue or a repair on a machine that is still under warranty answers with `warranty`: "Still under warranty
//   until Mar 3, 2027 — call <vendor> before paying for a repair." (the Equipment page shows it).
// - Job "equipment warranty" (hourly, acts from 9:00 business time): a warranty that ends within 30 days gets one phone
//   alert to owners and managers (push tag eq-warranty-<id>, kind "Food safety and equipment checks"), audited
//   equipment.warranty_soon, once per machine and end date (a new end date is warned about again).
//   POST /equipment/warranty-check runs it now (managers).
import { db, getSettings, audit, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { every } from './autopilot.js';
import { replaceSweep } from './equipcare.js';

/** How many days before a warranty ends owners and managers are told. */
export const WARRANTY_WARN_DAYS = 30;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Mar 3, 2027" */
export const warrantyDay = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** The warranty fields the equipment answers add. */
export function warrantyFields(e, today = localToday()) {
  const until = e.warranty_until || null;
  return { warrantyUntil: until, warrantyDaysLeft: until ? daysBetween(today, until) : null, underWarranty: Boolean(until) && until >= today };
}

/** Who to call: "Cool Air Repair (555-0100)", or "the vendor". */
const whoToCall = (e) => (e.vendor ? `${e.vendor}${e.vendor_phone ? ` (${e.vendor_phone})` : ''}` : `the vendor${e.vendor_phone ? ` (${e.vendor_phone})` : ''}`);

/** The reminder when an issue or a repair is logged on a machine still under warranty, else null. */
export function warrantyRepairText(e, today = localToday()) {
  if (!warrantyFields(e, today).underWarranty) return null;
  return `Still under warranty until ${warrantyDay(e.warranty_until)} — call ${whoToCall(e)} before paying for a repair.${e.warranty_note ? ` Warranty note: ${e.warranty_note}` : ''}`;
}

/** Tells owners and managers about warranties ending within WARRANTY_WARN_DAYS days, once per machine and end date. */
export function warrantySweep(today = localToday()) {
  const biz = getSettings().business_name;
  const due = db.prepare(`SELECT * FROM equipment WHERE active = 1 AND warranty_until IS NOT NULL AND warranty_until >= ? AND warranty_until <= ?
    AND (warranty_warned_for IS NULL OR warranty_warned_for <> warranty_until) ORDER BY warranty_until, id`).all(today, addDays(today, WARRANTY_WARN_DAYS));
  const out = [];
  for (const e of due) {
    const n = daysBetween(today, e.warranty_until);
    const when = n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
    const text = `${e.name}: the warranty ends on ${warrantyDay(e.warranty_until)} (${when}). If anything isn't working right, call ${whoToCall(e)} before then.`;
    db.prepare('UPDATE equipment SET warranty_warned_for = warranty_until WHERE id = ?').run(e.id);
    audit(null, 'equipment.warranty_soon', text, null);
    pushToUsers(['manager', 'owner'], { title: `${biz}: a warranty ends soon`, body: text, tag: `eq-warranty-${e.id}`, url: '/equipment' }).catch(() => {});
    out.push({ id: e.id, name: e.name, warrantyUntil: e.warranty_until, daysLeft: n, text });
  }
  return out;
}

const HOUR = new Map();
/** From 9:00 in the business time zone. */
function warrantyDue(now = new Date()) {
  const tz = currentTz();
  if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return Number(HOUR.get(tz).format(now)) >= 9;
}

export function registerWarranty({ staff, h }) {
  const mgr = h.requireAuth('manager');
  staff.post('/equipment/warranty-check', mgr, (req, res) => {
    const warned = warrantySweep();
    if (warned.length) h.notifyStaff('equipment');
    res.json({ days: WARRANTY_WARN_DAYS, count: warned.length, warned });
  });
  // round 59: the same hourly run tells owners about machines that may be worth replacing (equipcare.js)
  every('equipment warranty', 60 * 60_000, () => forEachLocation(() => { if (warrantyDue() && (warrantySweep().length + replaceSweep().length)) h.notifyStaff('equipment'); }).catch(() => {}));
}
