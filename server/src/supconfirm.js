// Round 62: the supplier confirms an emailed order from a link. Ported to Go in backend/internal/server/supconfirm.go.
// - When a supplier order is emailed (POST /purchase-orders/:id/send {email: true}, back.js), the order gets a random
//   link /supplier-order/<token> (table po_supplier_links, one row per order; made once, kept if the order is emailed
//   again) and the email says "Confirm the order or give us a different delivery date" with that link as its button.
// - The supplier's page: GET /api/supplier-order/:token (public, publicLimiter): business name, order number, the lines
//   (item, quantity, unit; no prices), the notes, the expected day and what they answered before. No staff data.
//   404 for a bad link; 410 once the order is received or cancelled.
// - POST /api/supplier-order/:token/confirm {date?, note?} (public): date not in the past (business day), note up to 300
//   characters; at most 10 answers per order in an hour (429, counted in po_supplier_replies). Kept: confirmed_at,
//   confirmed_on (business day), confirmed_date, supplier_note, date_changed (stays on once the supplier changed the date). A different date moves the order's
//   expected_on (and it can be warned about as late again), audited po.expected by "Supplier". Audited
//   po.supplier_confirm (by "Supplier"); managers and owners get one push (tag stock-confirm-<id>, "Stock and orders").
// - Order answers add supplierConfirm: null, or {path (the link without the site address), emailedOn, confirmed, confirmedOn, confirmedDate, note,
//   dateChanged, text} ("Confirmed by supplier Mar 3, delivering Mar 6").
// - Needs you: an order emailed 2 or more days ago, still sent and not confirmed: po-unconfirmed-<id> (store/orders).
// - Round 63: reminded_on / reminded_at: the one reminder to confirm (pofollow.js), shown as "Reminder sent Mar 3".
import crypto from 'node:crypto';
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentSlug } from './db.js';
import { pushToUsers } from './notify.js';
import { poDay, deliverBy } from './poexpect.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS po_supplier_links (
  po_id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, emailed_on TEXT, confirmed_at TEXT, confirmed_on TEXT, confirmed_date TEXT,
  supplier_note TEXT, date_changed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS po_supplier_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT, po_id INTEGER NOT NULL, date TEXT, note TEXT, changed INTEGER NOT NULL DEFAULT 0, ip TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_po_supplier_replies ON po_supplier_replies (po_id, at);`);
  // round 63: one reminder to confirm (pofollow.js): the business day it went out and when
  const cols = new Set(d.prepare('PRAGMA table_info(po_supplier_links)').all().map((c) => c.name));
  for (const c of ['reminded_on', 'reminded_at']) if (!cols.has(c)) d.exec(`ALTER TABLE po_supplier_links ADD COLUMN ${c} TEXT`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const locQ = () => (currentSlug() === 'main' ? '' : `?l=${currentSlug()}`);
const short = (t, n) => (t.length > n ? `${t.slice(0, n - 3)}...` : t);
const SUPPLIER = { id: null, name: 'Supplier' };
export const REPLIES_PER_HOUR = 10;
const TOKEN = /^[A-Za-z0-9_-]{20,40}$/;

const linkRow = (poId) => db.prepare('SELECT * FROM po_supplier_links WHERE po_id = ?').get(poId);
const linkUrl = (base, token) => `${base}/supplier-order/${token}${locQ()}`;

/** The supplier's link for an order (made the first time). Used by the order email (back.js). */
export function supplierLink(poId, base) {
  let r = linkRow(poId);
  if (!r) {
    db.prepare('INSERT INTO po_supplier_links (po_id, token) VALUES (?, ?)').run(poId, crypto.randomBytes(18).toString('base64url'));
    r = linkRow(poId);
  }
  return linkUrl(base, r.token);
}
/** The order email went out: the day it did (for Needs you). */
export function supplierLinkEmailed(poId) {
  db.prepare('UPDATE po_supplier_links SET emailed_on = ? WHERE po_id = ?').run(localToday(), poId);
}

/** What every order answer adds (back.js poView). */
export function supplierConfirmFields(po) {
  const r = linkRow(po.id);
  if (!r) return { supplierConfirm: null };
  const confirmed = Boolean(r.confirmed_at);
  let text;
  if (confirmed) text = `Confirmed by supplier ${poDay(r.confirmed_on)}${r.confirmed_date ? `, delivering ${poDay(r.confirmed_date)}` : ''}${r.date_changed ? ' (a new date)' : ''}`;
  else text = r.emailed_on ? 'Waiting for the supplier to confirm' : 'Not confirmed yet';
  // round 63: the reminder to confirm (pofollow.js)
  const canRemind = po.status === 'sent' && !confirmed && r.reminded_on !== localToday();
  return { supplierConfirm: { path: `/supplier-order/${r.token}${locQ()}`, emailedOn: r.emailed_on || null, confirmed, confirmedOn: r.confirmed_on || null,
    confirmedDate: r.confirmed_date || null, note: r.supplier_note || null, dateChanged: Boolean(r.date_changed), text,
    remindedOn: r.reminded_on || null, reminderText: r.reminded_on ? `Reminder sent ${poDay(r.reminded_on)}` : null, canRemind } };
}

/** Emailed orders not confirmed 2 or more days later, still sent (Needs you). */
export function poUnconfirmedList(today = localToday()) {
  return db.prepare(`SELECT p.id, p.expected_on, k.emailed_on, k.reminded_on, s.name FROM po_supplier_links k JOIN purchase_orders p ON p.id = k.po_id LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.status = 'sent' AND k.confirmed_at IS NULL AND k.emailed_on IS NOT NULL AND k.emailed_on <= ? ORDER BY k.emailed_on, p.id`).all(today)
    .filter((p) => daysBetween(p.emailed_on, today) >= 2).map((p) => ({
      poId: p.id, supplier: p.name || null, emailedOn: p.emailed_on,
      title: `${p.name || 'The supplier'} has not confirmed order #${p.id}`,
      detail: `It was emailed on ${poDay(p.emailed_on)}${p.expected_on ? ` for delivery on ${poDay(p.expected_on)}` : ''}.${p.reminded_on ? ` Reminder sent ${poDay(p.reminded_on)}.` : ''} Call them to check it is coming.`,
    }));
}

export function registerSupConfirm({ app, h }) {
  const { parse, clientIp, notifyStaff, publicLimiter } = h;
  h.supplierLink = supplierLink;
  h.supplierLinkEmailed = supplierLinkEmailed;
  h.supplierConfirmFields = supplierConfirmFields;
  h.poUnconfirmedList = poUnconfirmedList; // Needs you (autopilot.js)

  const byToken = (t) => {
    if (!TOKEN.test(String(t || ''))) return null;
    const k = db.prepare('SELECT * FROM po_supplier_links WHERE token = ?').get(String(t));
    if (!k) return null;
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(k.po_id);
    return po ? { k, po } : null;
  };
  const find = (t) => {
    const x = byToken(t);
    if (!x) throw err('This order link is not valid. Ask us for a new one.', 404);
    if (x.po.status === 'received') throw err('This order was already delivered. Thank you!', 410);
    if (x.po.status === 'cancelled') throw err('This order was cancelled. Contact us if you have questions.', 410);
    return x;
  };
  const publicView = ({ k, po }) => {
    const s = getSettings();
    const sup = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(po.supplier_id);
    const lines = db.prepare('SELECT l.qty, g.name, g.unit FROM po_lines l JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id').all(po.id);
    return {
      business: { name: s.business_name, accent: s.accent || '' }, number: po.id, supplier: sup?.name || null, notes: po.notes || null,
      lines: lines.map((l) => ({ item: l.name, qty: round(l.qty), unit: l.unit })),
      expectedOn: po.expected_on || null, expectedDay: po.expected_on ? deliverBy(po.expected_on) : null, today: localToday(),
      confirmed: k.confirmed_at ? { on: k.confirmed_on, date: k.confirmed_date || null, day: k.confirmed_date ? deliverBy(k.confirmed_date) : null, note: k.supplier_note || null, changed: Boolean(k.date_changed) } : null,
    };
  };

  app.get('/api/supplier-order/:token', publicLimiter, (req, res) => {
    const x = find(req.params.token);
    res.set('Cache-Control', 'no-store');
    res.json(publicView(x));
  });

  app.post('/api/supplier-order/:token/confirm', publicLimiter, (req, res) => {
    const { k, po } = find(req.params.token);
    const b = parse(z.object({ date: z.string().nullable().optional(), note: z.string().max(5000).nullable().optional() }), req.body);
    const recent = db.prepare('SELECT COUNT(*) n FROM po_supplier_replies WHERE po_id = ? AND at >= ?').get(po.id, sqlTs(Date.now() - 3600_000)).n;
    if (recent >= REPLIES_PER_HOUR) throw err('You have answered a lot in the last hour. Wait a little, or call us.', 429);
    const today = localToday();
    let date = null;
    if (b.date !== undefined && b.date !== null && b.date !== '') {
      if (!validDay(b.date)) throw err('Pick a real delivery date');
      if (b.date < today) throw err('Pick a delivery date that is not in the past');
      date = b.date;
    }
    const note = String(b.note || '').trim();
    if (note.length > 300) throw err('Keep your note under 300 characters');
    const changed = Boolean(date && date !== po.expected_on);
    const final = date || po.expected_on || null;
    const ip = clientIp(req) || null;
    db.transaction(() => {
      if (changed) db.prepare('UPDATE purchase_orders SET expected_on = ?, late_warned_at = NULL WHERE id = ?').run(date, po.id);
      db.prepare("UPDATE po_supplier_links SET confirmed_at = datetime('now'), confirmed_on = ?, confirmed_date = ?, supplier_note = ?, date_changed = ? WHERE po_id = ?")
        .run(today, final, note || null, changed || k.date_changed ? 1 : 0, po.id);
      db.prepare('INSERT INTO po_supplier_replies (po_id, date, note, changed, ip) VALUES (?,?,?,?,?)').run(po.id, date, note || null, changed ? 1 : 0, ip);
    })();
    if (changed) audit(SUPPLIER, 'po.expected', `PO ${po.id}: expected ${poDay(date)} (the supplier changed the date)`, ip);
    audit(SUPPLIER, 'po.supplier_confirm', `PO ${po.id}: confirmed by the supplier${final ? `, delivering ${poDay(final)}` : ''}${note ? `: ${short(note, 200)}` : ''}`, ip);
    notifyStaff('purchasing');
    const s = getSettings();
    const sup = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(po.supplier_id)?.name || 'The supplier';
    pushToUsers(['manager', 'owner'], { title: `${s.business_name}: order #${po.id} confirmed`,
      body: `${sup} confirmed order #${po.id}${final ? `, delivering ${deliverBy(final)}` : ''}${changed ? ' (a new date)' : ''}.${note ? ` Note: "${short(note, 140)}"` : ''}`,
      tag: `stock-confirm-${po.id}`, url: '/purchasing' }).catch(() => {});
    res.json({ ok: true, text: changed ? 'Thank you! We have your new delivery date.' : 'Thank you! The order is confirmed.', ...publicView(byToken(req.params.token)) });
  });
}
