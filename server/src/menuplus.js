// Round 36 (menuplus): spend per guest, delivery app prices with margin after the app's fee, prix fixe and tasting
// menus rung in at the register and fired by course, and recurring theme nights with their sales lift.
import { z } from 'zod';
import { db, audit, registerSchema, localToday, localDateOf, currentTz } from './db.js';
import { dayBounds } from './ops.js';
import { priceLines, insertOrder } from './commerce.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_markups (app_id INTEGER PRIMARY KEY, markup_pct REAL NOT NULL DEFAULT 0, round_to INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS app_item_prices (app_id INTEGER NOT NULL, item_id INTEGER NOT NULL, price_cents INTEGER NOT NULL, PRIMARY KEY (app_id, item_id));
  CREATE TABLE IF NOT EXISTS prix_fixe (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', price_cents INTEGER NOT NULL, courses TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS prix_fixe_sales (order_id INTEGER PRIMARY KEY, menu_id INTEGER NOT NULL, guests INTEGER NOT NULL, cents INTEGER NOT NULL, user_id INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS theme_nights (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, dow INTEGER NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, starts_on TEXT NOT NULL,
    ends_on TEXT, note TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created_by INTEGER, at TEXT NOT NULL);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const dayField = (msg) => z.string().refine(validDay, msg);
const r1 = (x) => Math.round(x * 10) / 10;
const pj = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
const plusMin = (ts, m) => new Date(Date.parse(`${ts.replace(' ', 'T')}Z`) + m * 60000).toISOString().replace('T', ' ').slice(0, 19);
const hourFmt = new Map();
const localHour = (ts) => {
  const tz = currentTz();
  if (!hourFmt.has(tz)) hourFmt.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }));
  return Number(hourFmt.get(tz).format(new Date(`${ts.replace(' ', 'T')}Z`))) % 24;
};
const rangeQ = (q, days) => {
  const today = localToday();
  const to = validDay(q.to) && q.to <= today ? q.to : today;
  let from = validDay(q.from) && q.from <= to ? q.from : addDays(to, -(days - 1));
  if (from < addDays(to, -365)) from = addDays(to, -365);
  return { from, to, start: dayBounds(from).start, end: dayBounds(to).end };
};
const DAYPARTS = [['breakfast', 0, 11], ['lunch', 11, 15], ['afternoon', 15, 17], ['dinner', 17, 22], ['late', 22, 24]];
const daypartOf = (hr) => DAYPARTS.find(([, a, b]) => hr >= a && hr < b)[0];

export function registerMenuPlus({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');

  /* ================= spend per guest ================= */
  staff.get('/spend-per-guest', mgr, (req, res) => {
    const r = rangeQ(req.query, 28);
    const orders = db.prepare(`SELECT o.id, o.created_at, o.created_by, o.subtotal_cents - o.discount_cents sales, u.name server,
        COALESCE((SELECT g.id FROM guests g WHERE g.id = o.guest_id AND g.kind = 'table'),
          (SELECT g.id FROM guests g WHERE o.table_id IS NOT NULL AND g.table_id = o.table_id AND g.kind = 'table' AND g.seated_at IS NOT NULL AND g.seated_at <= o.created_at
             AND (g.closed_at IS NULL OR g.closed_at >= o.created_at) ORDER BY g.seated_at DESC, g.id DESC LIMIT 1)) party
      FROM orders o LEFT JOIN users u ON u.id = o.created_by
      WHERE o.paid_at IS NOT NULL AND o.status <> 'void' AND o.created_at >= ? AND o.created_at < ? ORDER BY o.created_at, o.id`).all(r.start, r.end);
    const parties = new Map(); let unOrders = 0; let unSales = 0;
    for (const o of orders) {
      if (!o.party) { unOrders += 1; unSales += o.sales; continue; }
      const p = parties.get(o.party);
      if (p) { p.sales += o.sales; p.orders += 1; continue; }
      parties.set(o.party, { first: o.created_at, server: o.server || 'Unknown', serverId: o.created_by, sales: o.sales, orders: 1 });
    }
    const size = db.prepare('SELECT party_size FROM guests WHERE id = ?');
    const bucket = (m, key, label, p) => { const b = m.get(key) || { key, label, parties: 0, guests: 0, salesCents: 0 }; b.parties += 1; b.guests += p.guests; b.salesCents += p.sales; m.set(key, b); };
    const dp = new Map(); const wd = new Map(); const sv = new Map(); const wk = new Map();
    let tot = { parties: 0, guests: 0, salesCents: 0 };
    for (const [id, p] of parties) {
      p.guests = Math.max(1, size.get(id)?.party_size || 1);
      const day = localDateOf(p.first); const hr = localHour(p.first);
      const part = daypartOf(hr); bucket(dp, part, part, p);
      const dw = dowOf(day); bucket(wd, dw, DOW[dw], p);
      bucket(sv, p.serverId ?? 0, p.server, p);
      const mon = addDays(day, -((dw + 6) % 7)); bucket(wk, mon, mon, p);
      tot = { parties: tot.parties + 1, guests: tot.guests + p.guests, salesCents: tot.salesCents + p.sales };
    }
    const fin = (b) => ({ ...b, perGuestCents: b.guests ? Math.round(b.salesCents / b.guests) : 0, perPartyCents: b.parties ? Math.round(b.salesCents / b.parties) : 0 });
    const order = (m, cmp) => [...m.values()].sort(cmp).map(fin);
    const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const byDaypart = order(dp, (a, b) => DAYPARTS.findIndex((d) => d[0] === a.key) - DAYPARTS.findIndex((d) => d[0] === b.key));
    const byServer = order(sv, (a, b) => b.salesCents - a.salesCents || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)).map(({ key, ...b }) => ({ ...b, userId: key || null }));
    const byWeek = order(wk, byKey);
    const overall = fin(tot);
    res.json({ from: r.from, to: r.to, overall, byDaypart, byWeekday: order(wd, byKey), byServer: byServer.map((s) => ({ ...s, vsAvgPct: overall.perGuestCents ? r1(((s.perGuestCents - overall.perGuestCents) * 100) / overall.perGuestCents) : null })),
      byWeek, trendPct: byWeek.length >= 2 && byWeek[0].perGuestCents ? r1(((byWeek[byWeek.length - 1].perGuestCents - byWeek[0].perGuestCents) * 100) / byWeek[0].perGuestCents) : null,
      unmatched: { orders: unOrders, salesCents: unSales } });
  });

  /* ================= delivery app prices ================= */
  const appOf = (id) => { const a = db.prepare('SELECT * FROM delivery_apps WHERE id = ?').get(id); if (!a) throw err('Not found', 404); return a; };
  const appPrices = (a) => {
    const mk = db.prepare('SELECT * FROM app_markups WHERE app_id = ?').get(a.id) || { markup_pct: 0, round_to: 0 };
    const over = Object.fromEntries(db.prepare('SELECT item_id, price_cents FROM app_item_prices WHERE app_id = ?').all(a.id).map((x) => [x.item_id, x.price_cents]));
    const cost = Object.fromEntries(db.prepare('SELECT r.item_id id, SUM(r.qty * g.cost_cents) c FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id GROUP BY r.item_id').all().map((x) => [x.id, x.c]));
    const items = db.prepare('SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 ORDER BY category, sort, id').all().map((m) => {
      let auto = Math.round((m.price_cents * (100 + mk.markup_pct)) / 100);
      if (mk.round_to > 0) auto = Math.ceil(auto / mk.round_to) * mk.round_to;
      const price = over[m.id] ?? auto; const fee = Math.round((price * a.commission_pct) / 100); const net = price - fee;
      const c = cost[m.id] === undefined ? null : Math.round(cost[m.id]);
      return { itemId: m.id, name: m.name, category: m.category, inHouseCents: m.price_cents, appCents: price, custom: over[m.id] !== undefined, feeCents: fee, netCents: net,
        costCents: c, marginCents: c === null ? null : net - c, marginPct: c === null || !price ? null : r1(((net - c) * 100) / price),
        inHouseMarginCents: c === null ? null : m.price_cents - c, vsInHouseCents: net - m.price_cents };
    });
    return { app: { id: a.id, name: a.name, commissionPct: a.commission_pct }, markupPct: mk.markup_pct, roundTo: mk.round_to, items,
      summary: { items: items.length, belowInHouse: items.filter((i) => i.netCents < i.inHouseCents).length, avgMarkupPct: items.length ? r1(items.reduce((s, i) => s + (i.inHouseCents ? ((i.appCents - i.inHouseCents) * 100) / i.inHouseCents : 0), 0) / items.length) : 0 } };
  };
  staff.get('/delivery-apps/:id/prices', mgr, (req, res) => {
    const p = appPrices(appOf(idParam(req)));
    if (req.query.format === 'csv') {
      const cell = (v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? `'${s}` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const rows = [['Item', 'Category', 'In-house price', `${p.app.name} price`], ...p.items.map((i) => [i.name, i.category, (i.inHouseCents / 100).toFixed(2), (i.appCents / 100).toFixed(2)])];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${p.app.name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-prices.csv"`);
      return res.send(`${rows.map((r) => r.map(cell).join(',')).join('\n')}\n`);
    }
    res.json(p);
  });
  staff.put('/delivery-apps/:id/markup', mgr, (req, res) => {
    const a = appOf(idParam(req));
    const b = parse(z.object({ markupPct: z.number().min(0).max(100), roundTo: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(25), z.literal(50), z.literal(100)]).default(0) }), req.body);
    db.prepare('INSERT INTO app_markups (app_id, markup_pct, round_to) VALUES (?,?,?) ON CONFLICT(app_id) DO UPDATE SET markup_pct = excluded.markup_pct, round_to = excluded.round_to').run(a.id, b.markupPct, b.roundTo);
    audit(req.user, 'apps.markup', `${a.name} ${b.markupPct}%`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });
  staff.put('/delivery-apps/:id/prices/:itemId', mgr, (req, res) => {
    const a = appOf(idParam(req));
    const b = parse(z.object({ priceCents: z.number().int().min(0).max(1_000_000).nullable() }), req.body);
    const m = db.prepare('SELECT id, name FROM menu_items WHERE id = ?').get(Number(req.params.itemId)); if (!m) throw err('Not found', 404);
    if (b.priceCents === null) db.prepare('DELETE FROM app_item_prices WHERE app_id = ? AND item_id = ?').run(a.id, m.id);
    else db.prepare('INSERT INTO app_item_prices (app_id, item_id, price_cents) VALUES (?,?,?) ON CONFLICT(app_id, item_id) DO UPDATE SET price_cents = excluded.price_cents').run(a.id, m.id, b.priceCents);
    audit(req.user, 'apps.price', `${a.name} ${m.name}: ${b.priceCents === null ? 'markup' : (b.priceCents / 100).toFixed(2)}`, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });

  /* ================= prix fixe and tasting menus ================= */
  const courseSchema = z.object({ name: z.string().trim().min(1, 'Name each course').max(40), fire: z.number().int().min(1).max(3), itemIds: z.array(z.number().int()).min(1, 'Give each course at least one dish').max(30) });
  const pfSchema = z.object({ name: z.string().trim().min(1, 'Name the menu').max(60), description: z.string().trim().max(300).default(''), priceCents: z.number().int().min(100).max(10_000_000),
    courses: z.array(courseSchema).min(2, 'A set menu needs at least two courses').max(8), active: z.boolean().default(true) });
  const checkItems = (b) => {
    const ids = [...new Set(b.courses.flatMap((c) => c.itemIds))];
    const found = db.prepare(`SELECT COUNT(*) n FROM menu_items WHERE id IN (${ids.map(() => '?').join(',')})`).get(...ids).n;
    if (found !== ids.length) throw err('A dish on that menu is not on the menu list');
  };
  const pfView = (p) => {
    const courses = pj(p.courses, []);
    const names = new Map(db.prepare('SELECT id, name, active FROM menu_items').all().map((m) => [m.id, m]));
    const since = new Date(Date.now() - 30 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const s = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(guests),0) g, COALESCE(SUM(cents),0) c FROM prix_fixe_sales WHERE menu_id = ? AND at >= ?').get(p.id, since);
    return { id: p.id, name: p.name, description: p.description, priceCents: p.price_cents, active: Boolean(p.active),
      courses: courses.map((c) => ({ ...c, items: c.itemIds.map((id) => ({ id, name: names.get(id)?.name || '(removed)', available: Boolean(names.get(id)?.active) })) })),
      last30: { orders: s.n, guests: s.g, salesCents: s.c } };
  };
  staff.get('/prix-fixe', (req, res) => {
    const all = ['manager', 'owner'].includes(req.user.role);
    res.json(db.prepare(`SELECT * FROM prix_fixe ${all ? '' : 'WHERE active = 1'} ORDER BY active DESC, name, id`).all().map(pfView));
  });
  staff.post('/prix-fixe', mgr, (req, res) => {
    const b = parse(pfSchema, req.body); checkItems(b);
    const id = db.prepare('INSERT INTO prix_fixe (name, description, price_cents, courses, active, created_at) VALUES (?,?,?,?,?,?)').run(b.name, b.description, b.priceCents, JSON.stringify(b.courses), b.active ? 1 : 0, nowSql()).lastInsertRowid;
    audit(req.user, 'prixfixe.add', b.name, clientIp(req)); notifyStaff('menu'); res.json({ id });
  });
  staff.put('/prix-fixe/:id', mgr, (req, res) => {
    const p = db.prepare('SELECT * FROM prix_fixe WHERE id = ?').get(idParam(req)); if (!p) throw err('Not found', 404);
    const b = parse(pfSchema, req.body); checkItems(b);
    db.prepare('UPDATE prix_fixe SET name = ?, description = ?, price_cents = ?, courses = ?, active = ? WHERE id = ?').run(b.name, b.description, b.priceCents, JSON.stringify(b.courses), b.active ? 1 : 0, p.id);
    audit(req.user, 'prixfixe.edit', b.name, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });
  staff.delete('/prix-fixe/:id', mgr, (req, res) => {
    const p = db.prepare('SELECT * FROM prix_fixe WHERE id = ?').get(idParam(req)); if (!p) throw err('Not found', 404);
    db.prepare('UPDATE prix_fixe SET active = 0 WHERE id = ?').run(p.id);
    audit(req.user, 'prixfixe.off', p.name, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });
  const pfOrder = z.object({ tableId: z.number().int().nullable().default(null), customerName: z.string().trim().max(40).default(''),
    guests: z.array(z.object({ picks: z.array(z.number().int()).min(1).max(8), note: z.string().trim().max(80).default('') })).min(1, 'Add at least one guest').max(20) });
  staff.post('/prix-fixe/:id/order', (req, res) => {
    const p = db.prepare('SELECT * FROM prix_fixe WHERE id = ? AND active = 1').get(idParam(req)); if (!p) throw err('That set menu is not available', 404);
    const b = parse(pfOrder, req.body); const courses = pj(p.courses, []);
    if (b.tableId && !db.prepare('SELECT 1 FROM tables WHERE id = ?').get(b.tableId)) throw err('Pick a table');
    const want = [];
    b.guests.forEach((g, gi) => {
      if (g.picks.length !== courses.length) throw err(`Choose one dish for each course for guest ${gi + 1}`);
      g.picks.forEach((id, ci) => { if (!courses[ci].itemIds.includes(id)) throw err(`That dish isn't part of the ${courses[ci].name} course`); want.push({ gi, ci, id }); });
    });
    const priced = priceLines(want.map((w) => ({ itemId: w.id, qty: 1, course: courses[w.ci].fire })));
    const lines = [];
    b.guests.forEach((g, gi) => {
      const mine = want.map((w, i) => ({ ...w, l: priced[i] })).filter((w) => w.gi === gi);
      const sum = mine.reduce((a, w) => a + w.l.price_cents, 0) || 1;
      let left = p.price_cents;
      mine.forEach((w, k) => {
        const share = k === mine.length - 1 ? left : Math.round((p.price_cents * w.l.price_cents) / sum); left -= share;
        lines.push({ item_id: w.id, name: `${w.l.name} (${p.name})`, qty: 1, price_cents: share, note: k === 0 && g.note ? g.note : null, mods: [], course: courses[w.ci].fire, seat: gi + 1 });
      });
    });
    const made = insertOrder({ lines, status: 'sent', source: 'staff', tableId: b.tableId, customerName: b.customerName || null, createdBy: req.user.id });
    const cents = p.price_cents * b.guests.length;
    db.prepare('INSERT INTO prix_fixe_sales (order_id, menu_id, guests, cents, user_id, at) VALUES (?,?,?,?,?,?)').run(made.id, p.id, b.guests.length, cents, req.user.id, nowSql());
    if (b.tableId) { h.applySeatAllergies?.(made.id, b.tableId); h.applySeatNames?.(made.id, b.tableId); }
    audit(req.user, 'prixfixe.order', `#${made.number} ${p.name} x${b.guests.length}`, clientIp(req)); notifyStaff('orders');
    res.json({ id: made.id, number: made.number, totalCents: db.prepare('SELECT total_cents FROM orders WHERE id = ?').get(made.id).total_cents });
  });

  /* ================= theme nights ================= */
  const tnSchema = z.object({ name: z.string().trim().min(1, 'Name the night').max(60), dow: z.number().int().min(0).max(6), start: z.string().regex(HM, 'Pick a start time'),
    end: z.string().regex(HM, 'Pick an end time'), startsOn: dayField('Pick a valid first night'), endsOn: dayField('Pick a valid last night').nullable().default(null), note: z.string().trim().max(200).default('') })
    .refine((b) => b.end > b.start, { message: 'The end time is before the start time', path: ['end'] })
    .refine((b) => !b.endsOn || b.endsOn >= b.startsOn, { message: 'The last night is before the first', path: ['endsOn'] });
  const firstOn = (from, dow) => addDays(from, (dow - dowOf(from) + 7) % 7);
  const windowSales = (t, d) => {
    const st = dayBounds(d).start;
    return db.prepare("SELECT COUNT(*) n, COALESCE(SUM(subtotal_cents - discount_cents),0) c FROM orders WHERE paid_at IS NOT NULL AND status <> 'void' AND created_at >= ? AND created_at < ?")
      .get(plusMin(st, mins(t.start_time)), plusMin(st, mins(t.end_time)));
  };
  const tnView = (t) => {
    const today = localToday(); const next = [];
    for (let d = firstOn(t.starts_on > today ? t.starts_on : today, t.dow); next.length < 4 && (!t.ends_on || d <= t.ends_on); d = addDays(d, 7)) next.push(d);
    return { id: t.id, name: t.name, dow: t.dow, weekday: DOW[t.dow], start: t.start_time, end: t.end_time, startsOn: t.starts_on, endsOn: t.ends_on, note: t.note, active: Boolean(t.active), next: t.active ? next : [] };
  };
  staff.get('/theme-nights', (req, res) => {
    const list = db.prepare('SELECT * FROM theme_nights WHERE active = 1 AND (ends_on IS NULL OR ends_on >= ?) ORDER BY dow, start_time, id').all(localToday()).map(tnView);
    const today = localToday(); const cal = [];
    for (let i = 0; i < 28; i += 1) { const d = addDays(today, i); const n = list.filter((t) => t.next.includes(d)).map((t) => ({ id: t.id, name: t.name, start: t.start, end: t.end })); if (n.length) cal.push({ day: d, nights: n }); }
    res.json({ nights: list, calendar: cal });
  });
  staff.post('/theme-nights', mgr, (req, res) => {
    const b = parse(tnSchema, req.body);
    if (b.endsOn && b.endsOn < localToday()) throw err('Those nights have passed');
    if (firstOn(b.startsOn, b.dow) > (b.endsOn || '9999-12-31')) throw err(`There is no ${DOW[b.dow]} between those dates`);
    const id = db.prepare('INSERT INTO theme_nights (name, dow, start_time, end_time, starts_on, ends_on, note, created_by, at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(b.name, b.dow, b.start, b.end, b.startsOn, b.endsOn, b.note, req.user.id, nowSql()).lastInsertRowid;
    audit(req.user, 'themenight.add', `${b.name} ${DOW[b.dow]}`, clientIp(req)); notifyStaff('menu'); res.json({ id });
  });
  staff.delete('/theme-nights/:id', mgr, (req, res) => {
    const t = db.prepare('SELECT * FROM theme_nights WHERE id = ?').get(idParam(req)); if (!t) throw err('Not found', 404);
    db.prepare('UPDATE theme_nights SET active = 0 WHERE id = ?').run(t.id);
    audit(req.user, 'themenight.off', t.name, clientIp(req)); notifyStaff('menu'); res.json({ ok: true });
  });
  staff.get('/theme-nights/:id/lift', mgr, (req, res) => {
    const t = db.prepare('SELECT * FROM theme_nights WHERE id = ?').get(idParam(req)); if (!t) throw err('Not found', 404);
    const today = localToday(); const first = firstOn(t.starts_on, t.dow); const occ = [];
    for (let d = first; d < today && (!t.ends_on || d <= t.ends_on); d = addDays(d, 7)) occ.push(d);
    const nights = occ.slice(-12).map((d) => { const s = windowSales(t, d); return { day: d, orders: s.n, salesCents: s.c }; });
    const baseline = [];
    for (let k = 8; k >= 1; k -= 1) { const d = addDays(first, -7 * k); const s = windowSales(t, d); baseline.push({ day: d, orders: s.n, salesCents: s.c }); }
    const avg = (xs, f) => (xs.length ? Math.round(xs.reduce((a, x) => a + f(x), 0) / xs.length) : 0);
    const base = baseline.filter((x) => x.orders > 0);
    const a = avg(nights, (x) => x.salesCents); const ba = avg(base, (x) => x.salesCents);
    res.json({ night: tnView(t), nights, baseline, avgCents: a, avgOrders: nights.length ? r1(nights.reduce((s, x) => s + x.orders, 0) / nights.length) : 0,
      baselineAvgCents: ba, baselineNights: base.length, liftCents: nights.length && base.length ? a - ba : null, liftPct: nights.length && ba ? r1(((a - ba) * 100) / ba) : null });
  });
}
