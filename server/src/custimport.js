// Adding a business's existing customers in bulk (a list from their old system). Used by Watchkeel's "Customer list" step.
// It only ever adds: a customer who is already here is left exactly as they are. Nobody added here gets a login, an email,
// a text or a welcome gift, and offers stay off unless their row says yes.
import { z } from 'zod';
import { db, audit } from './db.js';

export const IMPORT_MAX = 200; // rows per request; send the list in batches
const NO_LOGIN = '!'; // not a password hash, so no password can ever match it
const ODD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/; // eslint-disable-line no-control-regex
const digitsOf = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 7 ? d.slice(-10) : ''; };

const FIELDS = [
  ['name', z.string().trim().min(1).max(40), 'No name, or it is longer than 40 characters'],
  ['email', z.string().trim().toLowerCase().max(120).email(), 'Email looks wrong'],
  ['phone', z.string().trim().max(20).regex(/^[+\d\s()-]*$/).nullable().optional(), 'Phone looks wrong'],
  ['birthday', z.string().regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).or(z.literal('')).nullable().optional(), 'Birthday looks wrong'],
  ['notes', z.string().trim().max(500).nullable().optional(), 'Notes are longer than 500 characters'],
  ['marketing', z.boolean().nullable().optional(), 'The yes or no for offers looks wrong'],
];
function readRow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'This row is empty' };
  if (typeof raw.email !== 'string' || !raw.email.trim()) return { reason: 'No email. Customers are kept by their email address.' };
  if ([raw.name, raw.email, raw.phone, raw.notes].some((v) => typeof v === 'string' && ODD.test(v))) return { reason: 'It has characters that can\'t be kept' };
  const out = {};
  for (const [k, schema, reason] of FIELDS) {
    const r = schema.safeParse(raw[k]);
    if (!r.success) return { reason };
    out[k] = r.data;
  }
  return { row: out };
}

/** Takes over an imported row when that person makes their own account. Only a row nobody has used: no sign-in and no
 *  history, because an email typed on the sign-up page isn't proof of who is typing. What the list said about them (phone,
 *  birthday, offers) is replaced by what they typed, so sign-up never shows a stranger someone else's details. */
export function claimImported(b, pwHash) {
  const has = (t) => `EXISTS (SELECT 1 FROM ${t} x WHERE x.customer_id = customers.id)`;
  const c = db.prepare(`SELECT id FROM customers WHERE email = ? AND pw_hash = '${NO_LOGIN}' AND last_login_at IS NULL AND visits = 0 AND card_token IS NULL
    AND NOT (${['orders', 'bookings', 'guests', 'memberships', 'punch_cards', 'rewards', 'feedback', 'booking_wishes'].map(has).join(' OR ')})`).get(b.email);
  if (!c) return null;
  const r = db.prepare(`UPDATE customers SET name = ?, phone = ?, pw_hash = ?, birthday = NULL, marketing_opt_in = 0 WHERE id = ? AND pw_hash = '${NO_LOGIN}'`)
    .run(b.name, b.phone || null, pwHash, c.id);
  return r.changes ? c.id : null;
}
export const importedNoLogin = (email) => Boolean(db.prepare(`SELECT 1 FROM customers WHERE email = ? AND pw_hash = '${NO_LOGIN}'`).get(email));

export function registerCustImport({ staff, h }) {
  const { parse, clientIp, requireAuth, notifyStaff } = h;
  staff.post('/customers/import', requireAuth('manager'), (req, res) => {
    const b = parse(z.object({ dryRun: z.boolean().optional(), rows: z.array(z.unknown()).min(1).max(IMPORT_MAX) }), req.body);
    const dryRun = Boolean(b.dryRun);
    const out = { dryRun, added: 0, there: 0, bad: 0, results: [] };
    db.transaction(() => {
      const emails = new Set(); const phones = new Set();
      for (const c of db.prepare('SELECT email, phone FROM customers').all()) { emails.add(String(c.email).toLowerCase()); const d = digitsOf(c.phone); if (d) phones.add(d); }
      const add = db.prepare('INSERT OR IGNORE INTO customers (name, email, phone, pw_hash, birthday, notes, marketing_opt_in) VALUES (?, ?, ?, ?, ?, ?, ?)');
      b.rows.forEach((raw, i) => {
        const { row, reason } = readRow(raw);
        if (reason) { out.bad++; out.results.push({ i, status: 'bad', reason }); return; }
        const d = digitsOf(row.phone);
        const match = emails.has(row.email) ? 'email' : d && phones.has(d) ? 'phone' : '';
        if (match) { out.there++; out.results.push({ i, status: 'there', match }); return; }
        if (!dryRun && !add.run(row.name, row.email, row.phone || null, NO_LOGIN, row.birthday || null, row.notes || null, row.marketing === true ? 1 : 0).changes) {
          out.there++; out.results.push({ i, status: 'there', match: 'email' }); return;
        }
        emails.add(row.email); if (d) phones.add(d);
        out.added++; out.results.push({ i, status: 'new' });
      });
      // numbers only: the activity log never repeats the list
      if (!dryRun) audit(req.user, 'customer.import', `${out.added} added, ${out.there} already here, ${out.bad} not used`, clientIp(req));
    })();
    if (!dryRun && out.added) notifyStaff('customers');
    res.json(out);
  });
}
