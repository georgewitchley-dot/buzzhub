// Petty cash box (round 64): a small cash box kept apart from the register drawer and from paid-outs (paid-outs are
// cash taken out of the drawer, ledger.js, and stay as they are). Each location has its own box (its own database).
// One table petty_cash, one row per entry (entry order = id):
//   kind 'topup'  money put in the box (amount_cents, note), dated today;
//   kind 'spend'  money spent from it (amount_cents, category = one of the monthly budget spending types in monthbudget.js,
//                 what it was for, note, the day spent: today unless given; a past day must be in an open month);
//                 the receipt photo or PDF is kept like a paid-out receipt (assets key petty:<id>, max 1 MB);
//   kind 'count'  a count of the box (amount_cents = counted, expected_cents = the balance expected then), dated today.
// Balance = the last count's amount (0 before any count) + top-ups - spends entered after it: a count sets the balance.
// A count that differs from what was expected by more than $5 pushes the owners (tag budget:petty:<id>, the "money" kind).
// Routes (managers; GET also accountants, accountant-routes.json):
//   GET /petty-cash?month=YYYY-MM (default this month): balance, last count, the month's entries, totals by spending
//     type and how many of the month's spends have no receipt.
//   POST /petty-cash/topup {amountCents, note?}; POST /petty-cash/spend {amountCents, type, what, note?, day?, receipt?};
//   PUT /petty-cash/spend/:id {amountCents?, type?, what?, note?, day?}; DELETE /petty-cash/spend/:id (both: the spend's
//   day must be in an open month, assertOpen); PUT /petty-cash/spend/:id/receipt {dataUrl}; GET /petty-cash/spend/:id/receipt;
//   POST /petty-cash/count {countedCents, note?}. All writes audited (petty.*).
// Petty cash spends count as spending in the monthly budgets (monthbudget.js, pettyCents).
// Needs you petty-receipts (info, sales/books) while 3 or more spends from the last 14 days have no receipt.
// Port: backend/internal/server/pettycash.go (migration 0095).
import { db, audit, registerSchema, localToday, getSettings } from './db.js';
import { pushToUsers } from './notify.js';
import { assertOpen } from './monthclose.js';
import { BUDGET_CATS } from './monthbudget.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS petty_cash (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, amount_cents INTEGER NOT NULL, expected_cents INTEGER,
    category TEXT, what TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', day TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_petty_cash_day ON petty_cash (day, id);`);
});

const MAX = 10_000_000; // $100,000
const ALERT_CENTS = 500; // a count off by more than $5 tells the owners
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const usd = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
const labelOf = (k) => (k ? k[0].toUpperCase() + k.slice(1) : '');
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dim = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const isObj = (b) => b && typeof b === 'object' && !Array.isArray(b);

/** The balance expected in the box now. */
export function pettyBalance() {
  const last = db.prepare("SELECT id, amount_cents FROM petty_cash WHERE kind = 'count' ORDER BY id DESC LIMIT 1").get();
  const moved = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'topup' THEN amount_cents WHEN kind = 'spend' THEN -amount_cents ELSE 0 END), 0) c FROM petty_cash WHERE id > ?").get(last ? last.id : 0).c;
  return (last ? last.amount_cents : 0) + moved;
}

const SELECT = "SELECT p.*, u.name by_name, (SELECT 1 FROM assets a WHERE a.key = 'petty:' || p.id) has_receipt FROM petty_cash p LEFT JOIN users u ON u.id = p.user_id";
function itemView(r) {
  const x = { id: r.id, kind: r.kind, day: r.day, amountCents: r.amount_cents, by: r.by_name || null, note: r.note || '', createdAt: r.created_at };
  if (r.kind === 'spend') Object.assign(x, { type: r.category, typeLabel: labelOf(r.category), what: r.what, receipt: Boolean(r.has_receipt) });
  if (r.kind === 'count') Object.assign(x, { expectedCents: r.expected_cents, diffCents: r.amount_cents - r.expected_cents });
  return x;
}
const itemOf = (id) => itemView(db.prepare(`${SELECT} WHERE p.id = ?`).get(id));

/** The month's view. */
export function pettyView(ym, today = localToday()) {
  const first = `${ym}-01`; const last = `${ym}-${String(dim(ym)).padStart(2, '0')}`;
  const rows = db.prepare(`${SELECT} WHERE p.day >= ? AND p.day <= ? ORDER BY p.day DESC, p.id DESC`).all(first, last).map(itemView);
  const spends = rows.filter((x) => x.kind === 'spend');
  const byType = BUDGET_CATS.map((k) => { const xs = spends.filter((x) => x.type === k); return { key: k, label: labelOf(k), count: xs.length, cents: xs.reduce((a, x) => a + x.amountCents, 0) }; })
    .filter((t) => t.count > 0);
  const lc = db.prepare(`${SELECT} WHERE p.kind = 'count' ORDER BY p.id DESC LIMIT 1`).get();
  return { month: ym, monthName: `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`, today, balanceCents: pettyBalance(), lastCount: lc ? itemView(lc) : null,
    totals: { toppedUpCents: rows.filter((x) => x.kind === 'topup').reduce((a, x) => a + x.amountCents, 0), spentCents: spends.reduce((a, x) => a + x.amountCents, 0),
      spends: spends.length, countDiffCents: rows.filter((x) => x.kind === 'count').reduce((a, x) => a + x.diffCents, 0) },
    byType, missingReceipts: spends.filter((x) => !x.receipt).length, alertCents: ALERT_CENTS,
    types: BUDGET_CATS.map((k) => ({ key: k, label: labelOf(k) })), list: rows };
}

/** Needs you: 3 or more spends from the last 14 days without a receipt. */
export function pettyReceiptsDue(today = localToday()) {
  const n = db.prepare("SELECT COUNT(*) n FROM petty_cash p WHERE p.kind = 'spend' AND p.day >= ? AND p.day <= ? AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.key = 'petty:' || p.id)")
    .get(addDays(today, -13), today).n;
  if (n < 3) return null;
  return { count: n, title: `${n} petty cash spends have no receipt`, detail: 'From the last 14 days. Add a photo of each receipt on the Petty cash page.' };
}

const amountOf = (v, msg) => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX) throw err(msg); return v; };
const noteOf = (v) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' || v.trim().length > 200) throw err('Keep the note under 200 characters');
  return v.trim();
};
const typeOf = (v) => { if (typeof v !== 'string' || !BUDGET_CATS.includes(v)) throw err('Pick what kind of spending it was'); return v; };
const whatOf = (v) => {
  const w = typeof v === 'string' ? v.trim() : '';
  if (!w) throw err('Say what it was for');
  if (w.length > 80) throw err('Keep what it was for under 80 characters');
  return w;
};
const dayOf = (v, today) => {
  if (v === undefined || v === null || v === '') return today;
  if (!validDay(v)) throw err('Pick the day it was spent');
  if (v > today) throw err("The day can't be in the future");
  return v;
};
/** A receipt data URL checked like a paid-out receipt: { mime, buf }. */
function receiptOf(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 1_400_000) throw err('Upload a photo or a PDF');
  const x = /^data:(image\/(png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl); if (!x) throw err('Upload a photo or a PDF');
  const buf = Buffer.from(x[3], 'base64');
  const sig = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff], webp: [0x52, 0x49, 0x46, 0x46], undefined: [0x25, 0x50, 0x44, 0x46] }[x[2]];
  if (buf.length > 1_000_000 || !sig.every((v, i) => buf[i] === v)) throw err('That file is not valid (max 1 MB)');
  return { mime: x[1], buf };
}
const saveReceipt = (id, r) => db.prepare("INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')").run(`petty:${id}`, r.mime, r.buf);

export function registerPettyCash({ staff, h }) {
  const { idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  h.pettyReceiptsDue = pettyReceiptsDue; // Needs you (autopilot.js)
  const spendRow = (req) => { const r = db.prepare("SELECT * FROM petty_cash WHERE id = ? AND kind = 'spend'").get(idParam(req)); if (!r) throw err('Not found', 404); return r; };

  staff.get('/petty-cash', mgr, (req, res) => {
    const q = req.query.month;
    let ym = localToday().slice(0, 7);
    if (q !== undefined) {
      if (typeof q !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(q) || q < '2000-01' || q > '2100-12') throw err('Pick a month like 2026-01');
      ym = q;
    }
    res.json(pettyView(ym));
  });
  staff.post('/petty-cash/topup', mgr, (req, res) => {
    const b = isObj(req.body) ? req.body : {};
    const amount = amountOf(b.amountCents, 'Give an amount from $0.01 to $100,000');
    const note = noteOf(b.note);
    const id = db.prepare("INSERT INTO petty_cash (kind, amount_cents, note, day, user_id) VALUES ('topup', ?, ?, ?, ?)").run(amount, note, localToday(), req.user.id).lastInsertRowid;
    audit(req.user, 'petty.topup', `${usd(amount)}${note ? `: ${note}` : ''}`, clientIp(req)); notifyStaff('cash');
    res.json({ ...itemOf(id), balanceCents: pettyBalance() });
  });
  staff.post('/petty-cash/spend', mgr, (req, res) => {
    const b = isObj(req.body) ? req.body : {};
    const amount = amountOf(b.amountCents, 'Give an amount from $0.01 to $100,000');
    const type = typeOf(b.type); const what = whatOf(b.what); const note = noteOf(b.note);
    const today = localToday(); const day = dayOf(b.day, today);
    const rec = b.receipt === undefined || b.receipt === null || b.receipt === '' ? null : receiptOf(b.receipt);
    assertOpen(day);
    const id = db.transaction(() => {
      const nid = db.prepare("INSERT INTO petty_cash (kind, amount_cents, category, what, note, day, user_id) VALUES ('spend', ?, ?, ?, ?, ?, ?)").run(amount, type, what, note, day, req.user.id).lastInsertRowid;
      if (rec) saveReceipt(nid, rec);
      return nid;
    })();
    audit(req.user, 'petty.spend', `${usd(amount)} ${labelOf(type)}: ${what} (${day})${rec ? ', with receipt' : ''}`, clientIp(req)); notifyStaff('cash');
    res.json({ ...itemOf(id), balanceCents: pettyBalance() });
  });
  staff.put('/petty-cash/spend/:id', mgr, (req, res) => {
    const r = spendRow(req);
    const b = isObj(req.body) ? req.body : {};
    const amount = b.amountCents === undefined ? r.amount_cents : amountOf(b.amountCents, 'Give an amount from $0.01 to $100,000');
    const type = b.type === undefined ? r.category : typeOf(b.type);
    const what = b.what === undefined ? r.what : whatOf(b.what);
    const note = b.note === undefined ? r.note : noteOf(b.note);
    const today = localToday(); const day = b.day === undefined ? r.day : dayOf(b.day, today);
    assertOpen(r.day); if (day !== r.day) assertOpen(day);
    db.prepare('UPDATE petty_cash SET amount_cents = ?, category = ?, what = ?, note = ?, day = ?, updated_at = ? WHERE id = ?').run(amount, type, what, note, day, nowSql(), r.id);
    audit(req.user, 'petty.spend_edit', `${usd(amount)} ${labelOf(type)}: ${what} (${day})${amount !== r.amount_cents ? `, was ${usd(r.amount_cents)}` : ''}`, clientIp(req)); notifyStaff('cash');
    res.json({ ...itemOf(r.id), balanceCents: pettyBalance() });
  });
  staff.delete('/petty-cash/spend/:id', mgr, (req, res) => {
    const r = spendRow(req);
    assertOpen(r.day);
    db.transaction(() => {
      db.prepare('DELETE FROM petty_cash WHERE id = ?').run(r.id);
      db.prepare('DELETE FROM assets WHERE key = ?').run(`petty:${r.id}`);
    })();
    audit(req.user, 'petty.spend_delete', `${usd(r.amount_cents)} ${labelOf(r.category)}: ${r.what} (${r.day})`, clientIp(req)); notifyStaff('cash');
    res.json({ ok: true, balanceCents: pettyBalance() });
  });
  staff.put('/petty-cash/spend/:id/receipt', mgr, (req, res) => {
    const r = spendRow(req);
    const b = isObj(req.body) ? req.body : {};
    const rec = receiptOf(b.dataUrl);
    saveReceipt(r.id, rec);
    audit(req.user, 'petty.receipt', `${usd(r.amount_cents)} ${labelOf(r.category)}: ${r.what} (${r.day})`, clientIp(req)); notifyStaff('cash');
    res.json(itemOf(r.id));
  });
  staff.get('/petty-cash/spend/:id/receipt', mgr, (req, res) => {
    const a = db.prepare('SELECT mime, data FROM assets WHERE key = ?').get(`petty:${idParam(req)}`); if (!a) return res.status(404).json({ error: 'Not found' });
    res.set('Content-Type', a.mime).set('Cache-Control', 'private, max-age=3600').send(a.data);
  });
  staff.post('/petty-cash/count', mgr, (req, res) => {
    const b = isObj(req.body) ? req.body : {};
    const v = b.countedCents;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX) throw err('Give the amount counted, from $0 to $100,000');
    const note = noteOf(b.note);
    const expected = pettyBalance(); const diff = v - expected;
    const id = db.prepare("INSERT INTO petty_cash (kind, amount_cents, expected_cents, note, day, user_id) VALUES ('count', ?, ?, ?, ?, ?)").run(v, expected, note, localToday(), req.user.id).lastInsertRowid;
    const off = diff === 0 ? 'matches' : `${diff > 0 ? 'over' : 'short'} by ${usd(Math.abs(diff))}`;
    audit(req.user, 'petty.count', `Counted ${usd(v)}, expected ${usd(expected)}: ${off}${note ? ` (${note})` : ''}`, clientIp(req)); notifyStaff('cash');
    const alerted = Math.abs(diff) > ALERT_CENTS;
    if (alerted) {
      pushToUsers(['owner'], { title: `${getSettings().business_name}: petty cash is ${diff > 0 ? 'over' : 'short'}`,
        body: `${req.user.name} counted ${usd(v)} in the petty cash box; ${usd(expected)} was expected (${off}).`, tag: `budget:petty:${id}`, url: '/petty-cash' }).catch(() => {});
    }
    res.json({ ...itemOf(id), balanceCents: pettyBalance(), alerted });
  });
}
