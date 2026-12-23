// Staff and guest watch (read-only reports, no tables of its own):
//  - Discounts, comps, voids and refunds by employee, each as a share of the sales they rang, with flags for
//    anyone well above the team.
//  - Guest return rate: guests grouped by the month of their first visit, and how many came back within 30/60/90 days.
//
// Where the numbers come from (the most reliable record for each):
//  - Sales: orders.subtotal_cents (before discounts) of orders that are not void, credited to orders.created_by
//    (the person who rang the order), by the local day the order was made.
//  - Comps: void_log rows with kind 'comp' (written by POST /orders/:id/comp with who did it and the amount),
//    credited to void_log.user_id. Comps are also added into orders.discount_cents, so they are taken back out below.
//  - Discounts: orders.discount_cents on orders that are not void, minus the comps logged on that order, credited to
//    the person who rang the order (discounts at order entry, promo codes, member and employee discounts, the cash
//    discount, punch cards and make-goods all land in discount_cents).
//  - Voids: void_log rows with kind 'void' (whole orders voided, with the amount and who voided it). The app voids whole
//    orders only; there is no separate record of single items taken off, so voids are counted per order.
//  - Refunds: the refunds table (amount and who refunded it), credited to refunds.user_id.
import { db } from './db.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const qInt = (v, def, lo, hi) => { const n = Number(v); if (!Number.isFinite(n) || n === 0) return def; return Math.min(hi, Math.max(lo, Math.floor(n))); };
const pct = (part, whole) => (whole > 0 ? Math.round((part * 1000) / whole) / 10 : null);
const strCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const WATCH_METRICS = ['discount', 'comp', 'void', 'refund'];
export const WATCH_MIN_EVENTS = 3;
export const WATCH_RETURN_WINDOWS = [30, 60, 90];

export function registerWatchReports({ staff, h }) {
  const mgr = h.requireAuth('manager');
  const today = () => db.prepare('SELECT localtoday() d').get().d;

  staff.get('/watch-reports/staff', mgr, (req, res) => {
    const days = qInt(req.query.days, 30, 7, 90);
    const to = today(); const from = addDays(to, -(days - 1));
    const people = new Map();
    const person = (uid) => {
      let p = people.get(uid);
      if (!p) { p = { uid, sales: 0, checks: 0 }; for (const k of WATCH_METRICS) p[k] = { cents: 0, count: 0 }; people.set(uid, p); }
      return p;
    };
    for (const r of db.prepare("SELECT created_by uid, COUNT(*) checks, COALESCE(SUM(subtotal_cents),0) sales FROM orders WHERE status <> 'void' AND created_by IS NOT NULL AND localdate(created_at) BETWEEN ? AND ? GROUP BY created_by").all(from, to)) {
      const p = person(r.uid); p.sales = r.sales; p.checks = r.checks;
    }
    const discRows = db.prepare(`SELECT o.created_by uid, o.discount_cents d, (SELECT COALESCE(SUM(v.amount_cents),0) FROM void_log v WHERE v.order_id = o.id AND v.kind = 'comp') c
      FROM orders o WHERE o.status <> 'void' AND o.created_by IS NOT NULL AND o.discount_cents > 0 AND localdate(o.created_at) BETWEEN ? AND ?`).all(from, to);
    for (const r of discRows) { const d = r.d - r.c; if (d <= 0) continue; const p = person(r.uid); p.discount.cents += d; p.discount.count += 1; }
    for (const r of db.prepare("SELECT user_id uid, kind, COUNT(*) n, COALESCE(SUM(amount_cents),0) cents FROM void_log WHERE user_id IS NOT NULL AND kind IN ('void','comp') AND localdate(at) BETWEEN ? AND ? GROUP BY user_id, kind").all(from, to)) {
      const p = person(r.uid); p[r.kind].cents += r.cents; p[r.kind].count += r.n;
    }
    for (const r of db.prepare('SELECT user_id uid, COUNT(*) n, COALESCE(SUM(amount_cents),0) cents FROM refunds WHERE user_id IS NOT NULL AND localdate(at) BETWEEN ? AND ? GROUP BY user_id').all(from, to)) {
      const p = person(r.uid); p.refund.cents += r.cents; p.refund.count += r.n;
    }
    const all = [...people.values()];
    const team = { salesCents: all.reduce((a, p) => a + p.sales, 0), checks: all.reduce((a, p) => a + p.checks, 0) };
    for (const k of WATCH_METRICS) {
      const cents = all.reduce((a, p) => a + p[k].cents, 0);
      team[k] = { cents, count: all.reduce((a, p) => a + p[k].count, 0), pct: pct(cents, team.salesCents) };
    }
    const names = new Map(all.length ? db.prepare(`SELECT id, name, role FROM users WHERE id IN (${all.map(() => '?').join(',')})`).all(...all.map((p) => p.uid)).map((u) => [u.id, u]) : []);
    const list = all.map((p) => {
      const u = names.get(p.uid);
      const out = { userId: p.uid, name: u ? u.name : 'Unknown', role: u ? u.role : null, salesCents: p.sales, checks: p.checks, flags: 0 };
      for (const k of WATCH_METRICS) {
        const m = p[k]; const t = team[k];
        // At least twice the team's share of sales, and enough times that it is not a one-off.
        const flag = m.count >= WATCH_MIN_EVENTS && p.sales > 0 && team.salesCents > 0 && t.cents > 0 && m.cents / p.sales >= 2 * (t.cents / team.salesCents);
        out[k] = { cents: m.cents, count: m.count, pct: pct(m.cents, p.sales), flag };
        if (flag) out.flags += 1;
      }
      return out;
    }).sort((a, b) => b.flags - a.flags || b.salesCents - a.salesCents || strCmp(a.name, b.name) || a.userId - b.userId);
    res.json({ days, from, to, minEvents: WATCH_MIN_EVENTS, team, people: list });
  });

  // One person's discounts, comps, voids and refunds in the period, one line each, read from exactly the same records
  // (and with the same rules) as the totals above, so the lines add up to that person's totals.
  staff.get('/watch-reports/staff/:id', mgr, (req, res) => {
    const uid = h.idParam(req);
    const days = qInt(req.query.days, 30, 7, 90);
    const to = today(); const from = addDays(to, -(days - 1));
    const u = db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(uid);
    const events = [];
    for (const r of db.prepare(`SELECT o.id oid, o.number, o.created_at at, o.discount_cents d, o.promo_code, (SELECT COALESCE(SUM(v.amount_cents),0) FROM void_log v WHERE v.order_id = o.id AND v.kind = 'comp') c
      FROM orders o WHERE o.status <> 'void' AND o.created_by = ? AND o.discount_cents > 0 AND localdate(o.created_at) BETWEEN ? AND ?`).all(uid, from, to)) {
      const d = r.d - r.c; if (d <= 0) continue;
      events.push({ kind: 'discount', rid: r.oid, at: r.at, orderId: r.oid, orderNumber: r.number, amountCents: d, reason: '', note: r.promo_code ? `Promo code ${r.promo_code}` : '', approvedBy: null });
    }
    for (const r of db.prepare(`SELECT v.id, v.kind, v.order_id, o.number, v.amount_cents, v.reason, v.note, v.approved_by, v.at FROM void_log v LEFT JOIN orders o ON o.id = v.order_id
      WHERE v.user_id = ? AND v.kind IN ('void','comp') AND localdate(v.at) BETWEEN ? AND ?`).all(uid, from, to)) {
      events.push({ kind: r.kind, rid: r.id, at: r.at, orderId: r.order_id, orderNumber: r.number ?? null, amountCents: r.amount_cents, reason: r.reason || '', note: r.note || '', approvedBy: r.approved_by });
    }
    for (const r of db.prepare(`SELECT f.id, f.order_id, o.number, f.amount_cents, f.reason, f.method, f.approved_by, f.at FROM refunds f LEFT JOIN orders o ON o.id = f.order_id
      WHERE f.user_id = ? AND localdate(f.at) BETWEEN ? AND ?`).all(uid, from, to)) {
      events.push({ kind: 'refund', rid: r.id, at: r.at, orderId: r.order_id, orderNumber: r.number ?? null, amountCents: r.amount_cents, reason: r.reason || '', note: r.method ? `Refunded by ${r.method}` : '', approvedBy: r.approved_by });
    }
    const nameOf = db.prepare('SELECT name FROM users WHERE id = ?');
    const itemsOf = db.prepare('SELECT name, qty FROM order_items WHERE order_id = ? ORDER BY id');
    events.sort((a, b) => strCmp(b.at, a.at) || strCmp(a.kind, b.kind) || b.rid - a.rid);
    const totals = {};
    for (const k of WATCH_METRICS) totals[k] = { cents: 0, count: 0 };
    const list = events.map(({ rid, ...e }) => {
      totals[e.kind].cents += e.amountCents; totals[e.kind].count += 1;
      return { ...e, items: itemsOf.all(e.orderId).map((i) => ({ name: i.name, qty: i.qty })), approvedBy: e.approvedBy ? nameOf.get(e.approvedBy)?.name || 'Unknown' : null };
    });
    res.json({ userId: uid, name: u ? u.name : 'Unknown', role: u ? u.role : null, days, from, to, totals, events: list });
  });

  staff.get('/watch-reports/returns', mgr, (req, res) => {
    const months = qInt(req.query.months, 6, 3, 12);
    const t = today();
    const y0 = Number(t.slice(0, 4)); const m0 = Number(t.slice(5, 7));
    const cohorts = [];
    for (let i = months - 1; i >= 0; i -= 1) {
      const idx = y0 * 12 + (m0 - 1) - i; const y = Math.floor(idx / 12); const m = (idx % 12) + 1;
      const first = `${y}-${String(m).padStart(2, '0')}-01`;
      const nidx = idx + 1; const next = `${Math.floor(nidx / 12)}-${String((nidx % 12) + 1).padStart(2, '0')}-01`;
      cohorts.push({ month: first.slice(0, 7), first, last: addDays(next, -1) });
    }
    // A visit is an order (not void) linked to the customer, or a booking they showed up for.
    const visits = db.prepare(`SELECT customer_id cid, localdate(created_at) d FROM orders WHERE customer_id IS NOT NULL AND status <> 'void'
      UNION SELECT customer_id cid, substr(start_local, 1, 10) d FROM bookings WHERE customer_id IS NOT NULL AND status IN ('done','checked_in')`).all();
    const byCustomer = new Map();
    for (const v of visits) { if (!v.d || v.d > t) continue; const l = byCustomer.get(v.cid) || []; l.push(v.d); byCustomer.set(v.cid, l); }
    const rows = cohorts.map((c) => ({ ...c, newGuests: 0, back: WATCH_RETURN_WINDOWS.map(() => 0) }));
    for (const ds of byCustomer.values()) {
      const first = ds.reduce((a, d) => (d < a ? d : a));
      const row = rows.find((r) => first >= r.first && first <= r.last); if (!row) continue;
      row.newGuests += 1;
      WATCH_RETURN_WINDOWS.forEach((n, i) => { const until = addDays(first, n); if (ds.some((d) => d > first && d <= until)) row.back[i] += 1; });
    }
    const out = rows.map((r) => {
      const o = { month: r.month, newGuests: r.newGuests };
      WATCH_RETURN_WINDOWS.forEach((n, i) => {
        // The window has fully passed only when the last guest of the month has had all n days (before today).
        const passed = addDays(r.last, n) < t;
        o[`back${n}`] = passed ? r.back[i] : null; o[`pct${n}`] = passed ? pct(r.back[i], r.newGuests) : null;
      });
      return o;
    });
    const overall = { newGuests: out.reduce((a, r) => a + r.newGuests, 0) };
    for (const n of WATCH_RETURN_WINDOWS) {
      const done = out.filter((r) => r[`back${n}`] !== null);
      const base = done.reduce((a, r) => a + r.newGuests, 0); const back = done.reduce((a, r) => a + r[`back${n}`], 0);
      overall[`base${n}`] = base; overall[`back${n}`] = done.length ? back : null; overall[`pct${n}`] = done.length ? pct(back, base) : null;
    }
    res.json({ months, today: t, windows: WATCH_RETURN_WINDOWS, cohorts: out, overall });
  });
}
