// Ask a supplier about a price rise (round 58, Purchasing > Price watch). Ported to Go in
// backend/internal/server/pricequestion.go.
// POST /suppliers/:id/price-question {preview?, note?, days?} (managers; days 7-365, default 90, the price creep period):
// a polite email to the supplier's email on file listing every item that costs more on the last delivery than on the first
// one in the period (pricecreep.js: first and last unit price, percent up) and asking about it, with the manager's note.
//   - preview: answers {to, subject, body} and sends nothing (to is null when the supplier has no email);
//   - otherwise it is emailed the way supplier orders are (emailGuest), recorded in supplier_price_questions, audited
//     supplier.price_question, and the price creep answer shows the day as askedOn. At most one email per supplier in 7
//     days (409). 404 unknown supplier, 409 nothing went up, 409 "This supplier has no email on file.", 503 "Email is not
//     set up." like the receipt email, 502 when the send fails.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { priceCreep } from './pricecreep.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS supplier_price_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, asked_on TEXT NOT NULL,
    to_email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, items INTEGER NOT NULL DEFAULT 0, by_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')))`);
  d.exec('CREATE INDEX IF NOT EXISTS idx_supplier_price_questions ON supplier_price_questions (supplier_id, id)');
});

/** Days between two emails to the same supplier. */
export const ASK_AGAIN_DAYS = 7;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayT = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const usd = (c) => `$${(Math.round(c) / 100).toFixed(2)}`;

/** The email: {to, subject, body, items}. Throws 404 / 409 when there is nothing to ask. */
export function priceQuestion(supplierId, days, note) {
  const sup = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(supplierId);
  if (!sup) throw err('Not found', 404);
  const rep = priceCreep(days).suppliers.find((s) => s.supplierId === sup.id);
  const ups = (rep?.lines || []).filter((l) => l.up);
  if (!ups.length) throw err(`Nothing from ${sup.name} costs more than ${days} days ago, so there is nothing to ask about.`, 409);
  const per = (l) => (l.unit ? ` / ${l.unit}` : '');
  const list = ups.map((l) => `- ${l.name}: was ${usd(l.firstCents)}${per(l)}, now ${usd(l.lastCents)}${per(l)} (up ${l.pct}%)`).join('\n');
  const biz = getSettings().business_name;
  const body = `Hello ${sup.name},\n\nWe have been going over our deliveries from you in the last ${days} days and noticed that ${ups.length === 1 ? 'this price has' : 'these prices have'} gone up:\n\n${list}\n\n`
    + `Could you let us know what is behind the increase, and whether there is anything you can do on ${ups.length === 1 ? 'this price' : 'these prices'}?`
    + `${note ? `\n\n${note}` : ''}\n\nThank you,\n${biz}`;
  return { sup, to: sup.email || null, subject: 'A question about our prices', body, items: ups.length };
}

export function registerPriceQuestion({ staff, h }) {
  const { requireAuth, parse, idParam, wrap, clientIp, notifyStaff } = h;
  const mgr = requireAuth('manager');
  staff.post('/suppliers/:id/price-question', mgr, wrap(async (req, res) => {
    const b = parse(z.object({ preview: z.boolean().optional(), note: z.string().trim().max(500).optional(), days: z.number().int().min(7).max(365).optional() }), req.body || {});
    const q = priceQuestion(idParam(req), b.days ?? 90, b.note || '');
    if (b.preview) return res.json({ to: q.to, subject: q.subject, body: q.body });
    if (!q.to) throw err('This supplier has no email on file.', 409);
    if (!emailEnabled()) throw err('Email is not set up. Add SMTP settings in Railway.', 503);
    const today = localToday();
    const last = db.prepare('SELECT asked_on FROM supplier_price_questions WHERE supplier_id = ? ORDER BY asked_on DESC, id DESC LIMIT 1').get(q.sup.id);
    if (last && last.asked_on > addDays(today, -ASK_AGAIN_DAYS)) {
      throw err(`You already asked ${q.sup.name} about prices on ${dayT(last.asked_on)}. You can ask again from ${dayT(addDays(last.asked_on, ASK_AGAIN_DAYS))}.`, 409);
    }
    const s = getSettings();
    const r = await emailGuest(q.to, { kind: 'price-question', businessName: s.business_name, subject: q.subject, message: q.body, link: process.env.PUBLIC_URL || '', accent: s.accent, button: s.business_name })
      .catch(() => ({ ok: false }));
    if (!r?.ok) throw err('The email could not be sent. Try again in a minute.', 502);
    db.prepare('INSERT INTO supplier_price_questions (supplier_id, asked_on, to_email, subject, body, items, by_id) VALUES (?,?,?,?,?,?,?)')
      .run(q.sup.id, today, q.to, q.subject, q.body, q.items, req.user.id);
    audit(req.user, 'supplier.price_question', `${q.sup.name}: asked about ${q.items} price rise${q.items === 1 ? '' : 's'} (${q.to})`, clientIp(req));
    notifyStaff('menu');
    res.json({ ok: true, to: q.to, subject: q.subject, askedOn: today });
  }));
}
