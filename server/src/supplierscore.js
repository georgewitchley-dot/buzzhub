// Round 59: supplier scorecard, recording a supplier's answer to a price question as agreed prices, and flagging
// deliveries charged above an agreed price. Ported to Go in backend/internal/server/supplierscore.go.
//
// Scorecard: GET /suppliers/scorecard?days=90 (managers; 30-365, default 90). Per supplier with received orders in the
// period (purchase_orders status 'received', received_at in the period):
//   - orders, lines, shortOrders / shortLines: a line is short when less was received than ordered
//     (COALESCE(received_qty, qty) < qty), an order is short when any line is; shortPct = short lines in % of lines,
//     shortCents = what the missing amounts were worth at the price paid;
//   - from the price creep report for the same days (pricecreep.js): avgPct, upCount, compared;
//   - score 0-100: 100, less half the % of orders that came short (at most 50), less 3 points per % prices went up on
//     average (at most 50); reasons in plain words ("3 of 20 deliveries short", "prices up 7%") and text.
//   Sorted worst first (lowest score, then name).
//   Round 60: orders can have an expected delivery day (poexpect.js). An order received (local day of received_at) after
//   it is late: lateOrders, latePct (of orders), less 2 points per % of orders late (at most 30), reason "2 of 12 orders
//   came late". lateCounted is true when any order received in the period has an expected day; otherwise `note` says
//   late deliveries are not counted.
//
// Supplier answer: after asking a supplier about a price rise (pricequestion.js), GET /suppliers/price-questions (managers;
// the last 50, newest first) and POST /suppliers/price-questions/:id/answer {answer, prices: [{ingredientId, agreedCents,
// until?}]} (managers, once per question, 409 after). The agreed prices go into the supplier contracts with agreed prices
// (backline.js: supplier_contracts / contract_prices), one contract per "until" day (default a year from today), starting
// today, named "Agreed prices (asked Mar 3)", with the answer as its note and 14 days' notice. Audited supplier.price_answer.
//
// Over the agreed price: receiving a supplier order (back.js POST /purchase-orders/:id/receive) checks each line against
// the agreed prices of that supplier's contracts that cover the day (the lowest when several do). A line paid more than
// half a cent above it is flagged on the receive answer (overContract [{...}] and overContractText, only when there is
// one) and, for 7 days, in the Command Center's Needs you ("<supplier> charged more than agreed", h.overContractRecent).
// The contract itself keeps listing these as overcharges (backline.js contractView).
import { z } from 'zod';
import { db, audit, registerSchema, localToday, currentTz } from './db.js';
import { priceCreep } from './pricecreep.js';
import './pricequestion.js'; // its table first

registerSchema((d) => {
  const cols = new Set(d.prepare('PRAGMA table_info(supplier_price_questions)').all().map((c) => c.name));
  for (const [c, def] of [['answer', 'TEXT'], ['answered_on', 'TEXT'], ['answered_by', 'INTEGER'], ['answered_at', 'TEXT'], ['agreed', 'TEXT']]) {
    if (!cols.has(c)) d.exec(`ALTER TABLE supplier_price_questions ADD COLUMN ${c} ${def}`);
  }
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayT = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const usd = (c) => `$${(Math.round(c) / 100).toFixed(2)}`;
const round1 = (x) => Math.round(x * 10) / 10;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
const localDayOf = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(`${ts.replace(' ', 'T')}Z`));
const EPS = 0.0001;

export const SCORE_NOTE = 'Late deliveries are not counted: no order in this period has an expected delivery date.';
export const LATE_NOTE = 'An order is late when it was received after its expected delivery date. Orders without an expected date are never late.';
/** Days an over-contract delivery stays in Needs you. */
export const OVER_SHOWN_DAYS = 7;

/* ================= scorecard ================= */
export function supplierScorecard(days, now = Date.now()) {
  const since = sqlTs(now - days * 86400000);
  const rows = db.prepare(`SELECT p.id po_id, p.supplier_id, s.name, p.expected_on, p.received_at, l.qty, COALESCE(l.received_qty, l.qty) got, l.cost_cents
    FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN po_lines l ON l.po_id = p.id
    WHERE p.status = 'received' AND p.received_at >= ? AND l.qty > 0 ORDER BY p.supplier_id, p.id, l.id`).all(since);
  const sups = new Map();
  let lateCounted = false;
  for (const r of rows) {
    if (!sups.has(r.supplier_id)) sups.set(r.supplier_id, { supplierId: r.supplier_id, name: r.name, orders: new Set(), short: new Set(), late: new Set(), lines: 0, shortLines: 0, shortCents: 0 });
    const s = sups.get(r.supplier_id);
    s.orders.add(r.po_id); s.lines += 1;
    if (r.expected_on) {
      lateCounted = true;
      if (!s.late.has(r.po_id) && r.received_at && localDayOf(r.received_at) > r.expected_on) s.late.add(r.po_id);
    }
    if (r.got < r.qty - EPS) { s.short.add(r.po_id); s.shortLines += 1; s.shortCents += (r.qty - r.got) * r.cost_cents; }
  }
  const creep = new Map(priceCreep(days, now).suppliers.map((s) => [s.supplierId, s]));
  const out = [];
  for (const s of sups.values()) {
    const orders = s.orders.size; const shortOrders = s.short.size;
    const c = creep.get(s.supplierId);
    const avgPct = c ? c.avgPct : null; const upCount = c ? c.upCount : 0; const compared = c ? c.compared : 0;
    const shortPen = Math.min(50, Math.round((shortOrders * 100) / orders / 2));
    const pricePen = avgPct !== null && avgPct > 0 ? Math.min(50, Math.round(avgPct * 3)) : 0;
    const lateOrders = s.late.size;
    const latePen = Math.min(30, Math.round((lateOrders * 200) / orders));
    const score = Math.max(0, 100 - shortPen - pricePen - latePen);
    const reasons = [];
    if (shortOrders) reasons.push(`${shortOrders} of ${orders} deliver${orders === 1 ? 'y' : 'ies'} short`);
    if (lateOrders) reasons.push(`${lateOrders} of ${orders} order${orders === 1 ? '' : 's'} came late`);
    if (avgPct !== null && avgPct > 0) reasons.push(`prices up ${Math.round(avgPct) >= 1 ? `${Math.round(avgPct)}%` : 'less than 1%'}${upCount ? ` (${upCount} item${upCount === 1 ? '' : 's'})` : ''}`);
    const none = lateCounted ? 'no short or late deliveries' : 'no short deliveries';
    if (!reasons.length) reasons.push(avgPct !== null && avgPct < 0 ? `${none}, prices down ${Math.round(-avgPct) >= 1 ? `${Math.round(-avgPct)}%` : 'less than 1%'}` : `${none} and no price rises`);
    out.push({ supplierId: s.supplierId, name: s.name, orders, lines: s.lines, shortOrders, shortLines: s.shortLines, shortPct: round1((s.shortLines * 100) / s.lines),
      shortCents: Math.round(s.shortCents), avgPct, upCount, compared, lateOrders, latePct: round1((lateOrders * 100) / orders), score, reasons, text: `${s.name}: ${score} out of 100. ${reasons.map((r, i) => (i ? r : r[0].toUpperCase() + r.slice(1))).join(', ')}.` });
  }
  out.sort((a, b) => a.score - b.score || cmp(a.name, b.name) || a.supplierId - b.supplierId);
  return { days, lateCounted, note: lateCounted ? LATE_NOTE : SCORE_NOTE, suppliers: out };
}

/* ================= over the agreed price ================= */
/** Lines of one received order paid above an agreed contract price for that day. */
export function overContract(poId) {
  const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(poId);
  if (!po || po.status !== 'received' || !po.received_at) return [];
  const day = localDayOf(po.received_at);
  const agreed = new Map();
  for (const p of db.prepare(`SELECT p.ingredient_id, p.cents, c.id cid, c.title, c.ends_on FROM contract_prices p JOIN supplier_contracts c ON c.id = p.contract_id
    WHERE c.supplier_id = ? AND c.starts_on <= ? AND c.ends_on >= ? ORDER BY p.cents, c.id`).all(po.supplier_id, day, day)) {
    if (!agreed.has(p.ingredient_id)) agreed.set(p.ingredient_id, p);
  }
  if (!agreed.size) return [];
  const out = [];
  for (const l of db.prepare('SELECT l.*, g.name, g.unit FROM po_lines l LEFT JOIN ingredients g ON g.id = l.ingredient_id WHERE l.po_id = ? ORDER BY l.id').all(po.id)) {
    const a = agreed.get(l.ingredient_id); const qty = l.received_qty ?? l.qty;
    if (!a || !(qty > 0) || l.cost_cents <= a.cents + 0.5) continue;
    const unit = l.unit ? ` / ${l.unit}` : '';
    out.push({ lineId: l.id, ingredientId: l.ingredient_id, ingredient: l.name || '?', unit: l.unit || '', qty, paidCents: l.cost_cents, agreedCents: a.cents,
      overCents: Math.round((l.cost_cents - a.cents) * qty), contractId: a.cid, contract: a.title, until: a.ends_on,
      text: `${l.name || '?'}: charged ${usd(l.cost_cents)}${unit}, agreed ${usd(a.cents)}${unit} until ${dayT(a.ends_on)}.` });
  }
  return out;
}
const overText = (list) => `${list.length === 1 ? '1 item costs' : `${list.length} items cost`} more than the agreed price, ${usd(list.reduce((t, o) => t + o.overCents, 0))} extra on this delivery. ${list.map((o) => o.text).join(' ')}`;
/** What the receive answer adds (nothing when no line is over). */
export function overContractAnswer(poId) {
  const list = overContract(poId);
  return list.length ? { overContract: list, overContractText: overText(list) } : {};
}
/** Orders received in the last OVER_SHOWN_DAYS days with a line over the agreed price (for Needs you). */
export function overContractRecent(now = Date.now()) {
  return db.prepare("SELECT p.id, p.supplier_id, s.name FROM purchase_orders p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.status = 'received' AND p.received_at >= ? ORDER BY p.received_at, p.id")
    .all(sqlTs(now - OVER_SHOWN_DAYS * 86400000))
    .map((p) => ({ poId: p.id, supplierId: p.supplier_id, supplier: p.name || 'A supplier', list: overContract(p.id) }))
    .filter((x) => x.list.length)
    .map((x) => ({ poId: x.poId, supplierId: x.supplierId, supplier: x.supplier, count: x.list.length, overCents: x.list.reduce((t, o) => t + o.overCents, 0), text: overText(x.list) }));
}

/* ================= the supplier's answer ================= */
function questionView(q) {
  const sup = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(q.supplier_id);
  let agreed = []; try { agreed = JSON.parse(q.agreed || '[]'); } catch { agreed = []; }
  const ing = (id) => db.prepare('SELECT name, unit FROM ingredients WHERE id = ?').get(id);
  return { id: q.id, supplierId: q.supplier_id, supplier: sup?.name || '?', askedOn: q.asked_on, to: q.to_email, subject: q.subject, body: q.body, items: q.items,
    answered: Boolean(q.answered_on), answer: q.answer || null, answeredOn: q.answered_on || null, answeredBy: nameOf(q.answered_by),
    prices: agreed.map((p) => { const g = ing(p.ingredientId); return { ingredientId: p.ingredientId, name: g?.name || '?', unit: g?.unit || '', agreedCents: p.agreedCents, until: p.until, contractId: p.contractId }; }) };
}

export function registerSupplierScore({ staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff } = h;
  const mgr = requireAuth('manager');
  h.overContractAnswer = overContractAnswer;
  h.overContractRecent = overContractRecent;

  staff.get('/suppliers/scorecard', mgr, (req, res) => {
    let days = Math.floor(Number(req.query.days));
    if (!Number.isFinite(days) || days <= 0) days = 90;
    days = Math.min(365, Math.max(30, days));
    res.json(supplierScorecard(days));
  });

  staff.get('/suppliers/price-questions', mgr, (req, res) => {
    const list = db.prepare('SELECT * FROM supplier_price_questions ORDER BY id DESC LIMIT 50').all().map(questionView);
    res.json({ questions: list, open: list.filter((q) => !q.answered).length });
  });

  const answerSchema = z.object({ answer: z.string().trim().min(1, 'Write down what they said').max(2000),
    prices: z.array(z.object({ ingredientId: z.number().int(), agreedCents: z.number().min(0).max(10_000_000), until: z.string().nullable().optional() })).max(50).default([]) });
  staff.post('/suppliers/price-questions/:id/answer', mgr, (req, res) => {
    const q = db.prepare('SELECT * FROM supplier_price_questions WHERE id = ?').get(idParam(req));
    if (!q) throw err('Not found', 404);
    const b = parse(answerSchema, req.body || {});
    if (q.answered_on) throw err('Their answer is already recorded. Change the agreed prices on the Supplier contracts page.', 409);
    const today = localToday();
    const ids = b.prices.map((p) => p.ingredientId);
    if (new Set(ids).size !== ids.length) throw err('Each item once');
    for (const id of ids) if (!db.prepare('SELECT 1 FROM ingredients WHERE id = ?').get(id)) throw err('Pick items from your ingredients');
    const prices = b.prices.map((p) => {
      if (p.until && !validDay(p.until)) throw err('Pick a valid date');
      if (p.until && p.until <= today) throw err('The agreed price has to last past today');
      return { ingredientId: p.ingredientId, agreedCents: p.agreedCents, until: p.until || addDays(today, 365) };
    });
    const sup = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(q.supplier_id)?.name || 'The supplier';
    const title = `Agreed prices (asked ${dayT(q.asked_on)})`;
    const contracts = [];
    db.transaction(() => {
      for (const until of [...new Set(prices.map((p) => p.until))].sort()) {
        const group = prices.filter((p) => p.until === until);
        const cid = Number(db.prepare('INSERT INTO supplier_contracts (supplier_id, title, starts_on, ends_on, notice_days, note, created_by, at) VALUES (?,?,?,?,?,?,?,?)')
          .run(q.supplier_id, title, today, until, 14, b.answer.slice(0, 500), req.user.id, sqlTs(Date.now())).lastInsertRowid);
        for (const p of group) { db.prepare('INSERT INTO contract_prices (contract_id, ingredient_id, cents) VALUES (?,?,?)').run(cid, p.ingredientId, p.agreedCents); p.contractId = cid; }
        contracts.push({ id: cid, title, endsOn: until, count: group.length });
      }
      db.prepare('UPDATE supplier_price_questions SET answer = ?, answered_on = ?, answered_by = ?, answered_at = ?, agreed = ? WHERE id = ?')
        .run(b.answer, today, req.user.id, sqlTs(Date.now()), JSON.stringify(prices), q.id);
    })();
    const n = prices.length;
    audit(req.user, 'supplier.price_answer', `${sup}: answer recorded${n ? `, ${n} agreed price${n === 1 ? '' : 's'}` : ''}`, clientIp(req));
    notifyStaff('purchasing');
    const text = n ? `Saved. ${n} agreed price${n === 1 ? ' is' : 's are'} now on ${sup}'s contract${contracts.length === 1 ? '' : 's'}. A delivery charged more than that is flagged.` : 'Saved.';
    res.json({ ok: true, question: questionView(db.prepare('SELECT * FROM supplier_price_questions WHERE id = ?').get(q.id)), contracts, text });
  });
}
