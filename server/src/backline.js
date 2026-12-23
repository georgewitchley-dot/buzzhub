// Round 40 (backline): repeat no-show flags on bookings, donation and sponsorship requests,
// ingredient substitutions with allergen warnings, utility meter readings, and supplier contracts with agreed prices.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { ALLERGENS } from './reach.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS donation_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, org TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '', event_day TEXT, ask TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new', kind TEXT, value_cents INTEGER NOT NULL DEFAULT 0, gift_card_id INTEGER, note TEXT NOT NULL DEFAULT '', decided_by INTEGER, decided_at TEXT,
    created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS substitutions (id INTEGER PRIMARY KEY AUTOINCREMENT, ingredient_id INTEGER NOT NULL, sub_name TEXT NOT NULL, adds_allergens TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '', until_day TEXT, created_by INTEGER, at TEXT NOT NULL, ended_at TEXT, ended_by INTEGER);
  CREATE TABLE IF NOT EXISTS utility_meters (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, cost_per_unit_cents REAL NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meter_readings (id INTEGER PRIMARY KEY AUTOINCREMENT, meter_id INTEGER NOT NULL, day TEXT NOT NULL, value REAL NOT NULL, user_id INTEGER, at TEXT NOT NULL,
    UNIQUE (meter_id, day));
  CREATE TABLE IF NOT EXISTS supplier_contracts (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, title TEXT NOT NULL, starts_on TEXT NOT NULL, ends_on TEXT NOT NULL,
    notice_days INTEGER NOT NULL DEFAULT 30, note TEXT NOT NULL DEFAULT '', created_by INTEGER, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS contract_prices (contract_id INTEGER NOT NULL, ingredient_id INTEGER NOT NULL, cents REAL NOT NULL, PRIMARY KEY (contract_id, ingredient_id));
  CREATE TABLE IF NOT EXISTS contract_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r2 = (x) => Math.round(x * 100) / 100;
const nameOf = (id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
const dayField = (msg) => z.string().refine(validDay, msg);
const localDayOf = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: currentTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(`${ts.replace(' ', 'T')}Z`));

/** No-shows in the last year for one guest account (bookings), used to flag and, if set, stop online booking. */
export function noShowCount(customerId) {
  return db.prepare("SELECT COUNT(*) c FROM bookings WHERE customer_id = ? AND status = 'noshow' AND start_local >= ?").get(customerId, `${addDays(localToday(), -365)} 00:00`).c;
}
/** The reason online booking is refused for this guest, or null. */
export function noShowBlock(customerId) {
  const s = getSettings(); const n = Number(s.noshow_flag_count) || 0;
  if (s.noshow_block !== '1' || !n) return null;
  return noShowCount(customerId) >= n ? 'Please call us to book.' : null;
}

export function registerBackLine({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const owner = requireAuth('owner');

  /* ================= repeat no-show flags ================= */
  staff.get('/no-shows', mgr, (req, res) => {
    const s = getSettings(); const flagAt = Number(s.noshow_flag_count) || 0; const today = localToday();
    const d = Number(req.query.days); const days = Number.isInteger(d) && d >= 30 && d <= 730 ? d : 365;
    const since = `${addDays(today, -(days - 1))} 00:00`;
    const rows = db.prepare(`SELECT c.id, c.name, c.phone, c.email, SUM(CASE WHEN b.status = 'noshow' THEN 1 ELSE 0 END) ns, SUM(CASE WHEN b.status IN ('done','checked_in') THEN 1 ELSE 0 END) kept,
      MAX(CASE WHEN b.status = 'noshow' THEN b.start_local END) last FROM customers c JOIN bookings b ON b.customer_id = c.id WHERE b.start_local >= ? GROUP BY c.id, c.name, c.phone, c.email`).all(since)
      .filter((r) => r.ns > 0);
    const guests = rows.map((r) => ({ customerId: r.id, name: r.name, phone: r.phone || '', email: r.email, noShows: r.ns, kept: r.kept, lastNoShow: r.last,
      upcoming: db.prepare("SELECT COUNT(*) c FROM bookings WHERE customer_id = ? AND status = 'booked' AND start_local >= ?").get(r.id, `${today} 00:00`).c,
      flagged: Boolean(flagAt && r.ns >= flagAt) })).sort((a, b) => b.noShows - a.noShows || cmp(b.lastNoShow || '', a.lastNoShow || '') || cmp(a.name, b.name));
    const flaggedIds = new Set(guests.filter((g) => g.flagged).map((g) => g.customerId));
    const upcoming = db.prepare("SELECT b.id, b.customer_id, c.name, b.start_local, b.party_size FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.status = 'booked' AND b.start_local >= ? ORDER BY b.start_local, b.id")
      .all(`${today} 00:00`).filter((b) => flaggedIds.has(b.customer_id)).map((b) => ({ bookingId: b.id, customerId: b.customer_id, name: b.name, start: b.start_local, partySize: b.party_size, noShows: guests.find((g) => g.customerId === b.customer_id).noShows }));
    const all = db.prepare("SELECT COUNT(*) n, SUM(CASE WHEN status = 'noshow' THEN 1 ELSE 0 END) ns FROM bookings WHERE start_local >= ? AND start_local < ? AND status <> 'cancelled'").get(since, `${addDays(today, 1)} 00:00`);
    res.json({ days, flagAt, block: s.noshow_block === '1', guests, upcoming, totals: { bookings: all.n || 0, noShows: all.ns || 0, rate: all.n ? r2(((all.ns || 0) * 100) / all.n) : 0, flagged: flaggedIds.size } });
  });
  staff.get('/no-show-flags', (req, res) => {
    const n = Number(getSettings().noshow_flag_count) || 0; if (!n) return res.json({ flagAt: 0, customers: {} });
    const rows = db.prepare("SELECT customer_id, COUNT(*) c FROM bookings WHERE status = 'noshow' AND start_local >= ? GROUP BY customer_id").all(`${addDays(localToday(), -365)} 00:00`);
    res.json({ flagAt: n, customers: Object.fromEntries(rows.filter((r) => r.c >= n).map((r) => [String(r.customer_id), r.c])) });
  });

  /* ================= donation and sponsorship requests ================= */
  const KINDS = ['gift_card', 'food', 'cash', 'other'];
  const donView = (d) => {
    const card = d.gift_card_id ? db.prepare('SELECT code, initial_cents, balance_cents FROM gift_cards WHERE id = ?').get(d.gift_card_id) : null;
    return { id: d.id, org: d.org, contact: d.contact, eventDay: d.event_day, ask: d.ask, status: d.status, kind: d.kind, valueCents: d.value_cents, note: d.note,
      decidedBy: nameOf(d.decided_by), decidedAt: d.decided_at, at: d.at, card: card ? { code: card.code, valueCents: card.initial_cents, usedCents: card.initial_cents - card.balance_cents } : null };
  };
  const donation = (id) => { const d = db.prepare('SELECT * FROM donation_requests WHERE id = ?').get(id); if (!d) throw err('Not found', 404); return d; };
  staff.get('/donations', mgr, (req, res) => {
    const y = /^\d{4}$/.test(String(req.query.year || '')) ? String(req.query.year) : localToday().slice(0, 4);
    const list = db.prepare("SELECT * FROM donation_requests WHERE status IN ('new','approved') OR substr(COALESCE(decided_at, at), 1, 4) = ? ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, COALESCE(event_day, '9999'), id DESC").all(y).map(donView);
    const given = list.filter((d) => d.status === 'fulfilled' && (d.decidedAt || d.at).slice(0, 4) === y);
    const cards = given.filter((d) => d.card);
    const budget = Number(getSettings().donation_budget_cents) || 0; const spent = given.reduce((a, d) => a + d.valueCents, 0);
    res.json({ year: y, budgetCents: budget, spentCents: spent, leftCents: budget ? budget - spent : null, requests: list,
      kinds: KINDS.map((k) => ({ kind: k, count: given.filter((d) => d.kind === k).length, cents: given.filter((d) => d.kind === k).reduce((a, d) => a + d.valueCents, 0) })),
      cards: { issued: cards.length, valueCents: cards.reduce((a, d) => a + d.card.valueCents, 0), usedCents: cards.reduce((a, d) => a + d.card.usedCents, 0), used: cards.filter((d) => d.card.usedCents > 0).length },
      counts: { new: list.filter((d) => d.status === 'new').length, approved: list.filter((d) => d.status === 'approved').length, declined: list.filter((d) => d.status === 'declined').length, fulfilled: given.length } });
  });
  staff.post('/donations', mgr, (req, res) => {
    const b = parse(z.object({ org: z.string().trim().min(1, 'Name the group').max(80), contact: z.string().trim().max(120).default(''), eventDay: dayField('Pick a valid date').nullable().default(null),
      ask: z.string().trim().max(300).default('') }), req.body);
    const id = Number(db.prepare('INSERT INTO donation_requests (org, contact, event_day, ask, created_by, at) VALUES (?,?,?,?,?,?)').run(b.org, b.contact, b.eventDay, b.ask, req.user.id, nowSql()).lastInsertRowid);
    notifyStaff('donations'); res.json({ id });
  });
  staff.post('/donations/:id/decide', mgr, (req, res) => {
    const d = donation(idParam(req)); if (d.status !== 'new') throw err('This request was already answered', 409);
    const b = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(200).default('') }), req.body);
    db.prepare('UPDATE donation_requests SET status = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(b.approve ? 'approved' : 'declined', b.note, req.user.id, nowSql(), d.id);
    audit(req.user, 'donation.decide', `${d.org}: ${b.approve ? 'approved' : 'declined'}`, clientIp(req)); notifyStaff('donations'); res.json({ ok: true });
  });
  staff.post('/donations/:id/fulfil', mgr, (req, res) => {
    const d = donation(idParam(req)); if (d.status !== 'approved') throw err(d.status === 'new' ? 'Approve it first' : 'This request is closed', 409);
    const b = parse(z.object({ kind: z.enum(KINDS), valueCents: z.number().int().min(1, 'Enter what it was worth').max(1_000_000), note: z.string().trim().max(200).default('') }), req.body);
    const budget = Number(getSettings().donation_budget_cents) || 0;
    if (budget) {
      const spent = db.prepare("SELECT COALESCE(SUM(value_cents),0) c FROM donation_requests WHERE status = 'fulfilled' AND substr(decided_at, 1, 4) = ?").get(localToday().slice(0, 4)).c;
      if (spent + b.valueCents > budget && req.user.role !== 'owner') throw Object.assign(err(`That goes over this year's giving budget (${money(budget - spent)} left)`, 403), { needsManager: true });
    }
    let card = null;
    db.transaction(() => {
      if (b.kind === 'gift_card') card = h.issueCard({ cents: b.valueCents, name: `Donation: ${d.org}`, source: 'donation', userId: req.user.id, method: 'comp' });
      db.prepare("UPDATE donation_requests SET status = 'fulfilled', kind = ?, value_cents = ?, gift_card_id = ?, note = CASE WHEN ? = '' THEN note ELSE ? END, decided_at = ? WHERE id = ?")
        .run(b.kind, b.valueCents, card?.id || null, b.note, b.note, nowSql(), d.id);
    })();
    audit(req.user, 'donation.give', `${d.org}: ${b.kind} ${money(b.valueCents)}`, clientIp(req)); notifyStaff('donations'); if (card) notifyStaff('giftcards');
    res.json({ ok: true, code: card?.code || null });
  });
  staff.delete('/donations/:id', mgr, (req, res) => {
    const d = donation(idParam(req)); if (['approved', 'fulfilled'].includes(d.status)) throw err('Keep approved and given requests on record', 409);
    db.prepare('DELETE FROM donation_requests WHERE id = ?').run(d.id); notifyStaff('donations'); res.json({ ok: true });
  });

  /* ================= ingredient substitutions ================= */
  const subActive = (x, today) => !x.ended_at && (!x.until_day || x.until_day >= today);
  const subView = (x, today) => {
    const ing = db.prepare('SELECT name, unit FROM ingredients WHERE id = ?').get(x.ingredient_id);
    const adds = JSON.parse(x.adds_allergens);
    const dishes = db.prepare('SELECT m.id, m.name, m.category, m.allergens FROM item_recipes r JOIN menu_items m ON m.id = r.item_id WHERE r.ingredient_id = ? AND m.active = 1 ORDER BY m.name, m.id').all(x.ingredient_id)
      .map((m) => { const has = JSON.parse(m.allergens || '[]'); return { itemId: m.id, name: m.name, category: m.category || '', newAllergens: adds.filter((a) => !has.includes(a)) }; });
    return { id: x.id, ingredientId: x.ingredient_id, ingredient: ing?.name || '?', subName: x.sub_name, addsAllergens: adds, note: x.note, untilDay: x.until_day, active: subActive(x, today),
      by: nameOf(x.created_by), at: x.at, endedAt: x.ended_at, endedBy: nameOf(x.ended_by), dishes, warn: dishes.some((d) => d.newAllergens.length) };
  };
  staff.get('/substitutions', (req, res) => {
    const today = localToday();
    const rows = db.prepare('SELECT * FROM substitutions WHERE ended_at IS NULL OR ended_at >= ? ORDER BY id DESC').all(`${addDays(today, -90)} 00:00:00`).map((x) => subView(x, today));
    res.json({ active: rows.filter((r) => r.active), past: rows.filter((r) => !r.active).slice(0, 30), allergens: ALLERGENS });
  });
  staff.post('/substitutions', mgr, (req, res) => {
    const b = parse(z.object({ ingredientId: z.number().int(), subName: z.string().trim().min(1, 'Say what it is swapped for').max(80), addsAllergens: z.array(z.enum(ALLERGENS)).max(9).default([]),
      note: z.string().trim().max(300).default(''), untilDay: dayField('Pick a valid date').nullable().default(null) }), req.body);
    const ing = db.prepare('SELECT id, name FROM ingredients WHERE id = ?').get(b.ingredientId); if (!ing) throw err('Pick the ingredient that ran out');
    if (b.untilDay && b.untilDay < localToday()) throw err('That date is in the past');
    const today = localToday();
    if (db.prepare('SELECT * FROM substitutions WHERE ingredient_id = ?').all(ing.id).some((x) => subActive(x, today))) throw err(`${ing.name} already has a swap. End it first.`, 409);
    const id = Number(db.prepare('INSERT INTO substitutions (ingredient_id, sub_name, adds_allergens, note, until_day, created_by, at) VALUES (?,?,?,?,?,?,?)')
      .run(ing.id, b.subName, JSON.stringify([...new Set(b.addsAllergens)].sort()), b.note, b.untilDay, req.user.id, nowSql()).lastInsertRowid);
    const v = subView(db.prepare('SELECT * FROM substitutions WHERE id = ?').get(id), today);
    audit(req.user, 'kitchen.substitution', `${ing.name} → ${b.subName}`, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: `Swap: ${ing.name}`, body: `${ing.name} is out; we are using ${b.subName}.${v.warn ? ` Allergens change on ${v.dishes.filter((d) => d.newAllergens.length).map((d) => d.name).join(', ')}.` : ''}`, tag: `sub-${ing.id}`, url: '/substitutions' }).catch(() => {});
    notifyStaff('menu'); res.json({ id });
  });
  staff.post('/substitutions/:id/end', mgr, (req, res) => {
    const x = db.prepare('SELECT * FROM substitutions WHERE id = ?').get(idParam(req)); if (!x) throw err('Not found', 404);
    if (x.ended_at) throw err('It already ended', 409);
    db.prepare('UPDATE substitutions SET ended_at = ?, ended_by = ? WHERE id = ?').run(nowSql(), req.user.id, x.id); notifyStaff('menu'); res.json({ ok: true });
  });

  /* ================= utility meter readings ================= */
  const MKINDS = ['electric', 'gas', 'water', 'other'];
  const meter = (id) => { const m = db.prepare('SELECT * FROM utility_meters WHERE id = ?').get(id); if (!m) throw err('Not found', 404); return m; };
  const checksBetween = (from, to) => db.prepare("SELECT COUNT(*) c FROM orders WHERE status <> 'void' AND paid_at IS NOT NULL AND paid_at >= ? AND paid_at < ?").get(dayBounds(addDays(from, 1)).start, dayBounds(to).end).c;
  const meterView = (m) => {
    const rs = db.prepare('SELECT * FROM meter_readings WHERE meter_id = ? ORDER BY day').all(m.id);
    const periods = [];
    for (let i = 1; i < rs.length; i += 1) {
      const a = rs[i - 1]; const b = rs[i]; const days = daysBetween(a.day, b.day); const use = r2(b.value - a.value); const checks = checksBetween(a.day, b.day);
      periods.push({ from: a.day, to: b.day, days, usage: use, perDay: r2(use / days), costCents: Math.round(use * m.cost_per_unit_cents), checks, perCheck: checks ? r2(use / checks) : null, spike: false });
    }
    for (let i = 0; i < periods.length; i += 1) {
      const prev = periods.slice(Math.max(0, i - 4), i); if (prev.length < 2) continue;
      const avg = prev.reduce((a, p) => a + p.perDay, 0) / prev.length; periods[i].spike = avg > 0 && periods[i].perDay > avg * 1.5;
      periods[i].vsAvgPct = avg > 0 ? Math.round(((periods[i].perDay - avg) * 100) / avg) : null;
    }
    const last = periods[periods.length - 1] || null;
    return { id: m.id, name: m.name, kind: m.kind, unit: m.unit, costPerUnitCents: m.cost_per_unit_cents, active: Boolean(m.active), lastReading: rs.length ? { id: rs[rs.length - 1].id, day: rs[rs.length - 1].day, value: rs[rs.length - 1].value } : null,
      readings: rs.slice(-12).reverse().map((r) => ({ id: r.id, day: r.day, value: r.value, by: nameOf(r.user_id) })), periods: periods.slice(-12).reverse(), last, spike: Boolean(last?.spike) };
  };
  staff.get('/meters', mgr, (req, res) => {
    const meters = db.prepare('SELECT * FROM utility_meters ORDER BY active DESC, kind, name, id').all().map(meterView);
    res.json({ meters, spikes: meters.filter((m) => m.spike).length, costPerDayCents: meters.filter((m) => m.last).reduce((a, m) => a + Math.round(m.last.costCents / m.last.days), 0) });
  });
  const meterSchema = z.object({ name: z.string().trim().min(1, 'Name the meter').max(40), kind: z.enum(MKINDS), unit: z.string().trim().min(1, 'Enter the unit').max(12), costPerUnitCents: z.number().min(0).max(100_000).default(0), active: z.boolean().default(true) });
  staff.post('/meters', mgr, (req, res) => {
    const b = parse(meterSchema, req.body);
    const id = Number(db.prepare('INSERT INTO utility_meters (name, kind, unit, cost_per_unit_cents, active, at) VALUES (?,?,?,?,?,?)').run(b.name, b.kind, b.unit, b.costPerUnitCents, b.active ? 1 : 0, nowSql()).lastInsertRowid);
    notifyStaff('meters'); res.json({ id });
  });
  staff.put('/meters/:id', mgr, (req, res) => {
    const m = meter(idParam(req)); const b = parse(meterSchema, req.body);
    db.prepare('UPDATE utility_meters SET name = ?, kind = ?, unit = ?, cost_per_unit_cents = ?, active = ? WHERE id = ?').run(b.name, b.kind, b.unit, b.costPerUnitCents, b.active ? 1 : 0, m.id); notifyStaff('meters'); res.json({ ok: true });
  });
  staff.post('/meters/:id/readings', (req, res) => {
    const m = meter(idParam(req)); if (!m.active) throw err('That meter is off', 409);
    const b = parse(z.object({ day: dayField('Pick the day'), value: z.number().min(0).max(1_000_000_000) }), req.body);
    if (b.day > localToday()) throw err('That day has not happened yet');
    const before = db.prepare('SELECT day, value FROM meter_readings WHERE meter_id = ? AND day < ? ORDER BY day DESC LIMIT 1').get(m.id, b.day);
    const after = db.prepare('SELECT day, value FROM meter_readings WHERE meter_id = ? AND day > ? ORDER BY day LIMIT 1').get(m.id, b.day);
    if (before && b.value < before.value) throw err(`That is lower than the ${before.day} reading (${before.value})`);
    if (after && b.value > after.value) throw err(`That is higher than the ${after.day} reading (${after.value})`);
    db.prepare('INSERT INTO meter_readings (meter_id, day, value, user_id, at) VALUES (?,?,?,?,?) ON CONFLICT(meter_id, day) DO UPDATE SET value = excluded.value, user_id = excluded.user_id, at = excluded.at').run(m.id, b.day, b.value, req.user.id, nowSql());
    notifyStaff('meters'); res.json(meterView(m));
  });
  staff.delete('/meter-readings/:id', mgr, (req, res) => {
    const r = db.prepare('SELECT * FROM meter_readings WHERE id = ?').get(idParam(req)); if (!r) throw err('Not found', 404);
    db.prepare('DELETE FROM meter_readings WHERE id = ?').run(r.id); notifyStaff('meters'); res.json({ ok: true });
  });

  /* ================= supplier contracts ================= */
  const contract = (id) => { const c = db.prepare('SELECT * FROM supplier_contracts WHERE id = ?').get(id); if (!c) throw err('Not found', 404); return c; };
  const contractView = (c, today) => {
    const sup = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(c.supplier_id);
    const prices = db.prepare('SELECT p.ingredient_id, p.cents, i.name, i.unit FROM contract_prices p LEFT JOIN ingredients i ON i.id = p.ingredient_id WHERE p.contract_id = ? ORDER BY i.name, p.ingredient_id').all(c.id)
      .map((p) => ({ ingredientId: p.ingredient_id, name: p.name || '?', unit: p.unit || '', cents: p.cents }));
    const agreed = new Map(prices.map((p) => [p.ingredientId, p.cents]));
    const lines = db.prepare(`SELECT l.po_id, l.ingredient_id, l.qty, l.received_qty, l.cost_cents, po.received_at, i.name FROM po_lines l JOIN purchase_orders po ON po.id = l.po_id LEFT JOIN ingredients i ON i.id = l.ingredient_id
      WHERE po.supplier_id = ? AND po.status = 'received' AND po.received_at IS NOT NULL ORDER BY po.received_at, l.id`).all(c.supplier_id);
    const over = [];
    for (const l of lines) {
      if (!agreed.has(l.ingredient_id)) continue; const day = localDayOf(l.received_at); if (day < c.starts_on || day > c.ends_on) continue;
      const a = agreed.get(l.ingredient_id); if (l.cost_cents <= a + 0.5) continue;
      const qty = l.received_qty ?? l.qty;
      over.push({ poId: l.po_id, day, ingredient: l.name || '?', qty, paidCents: l.cost_cents, agreedCents: a, overCents: Math.round((l.cost_cents - a) * qty) });
    }
    const status = today < c.starts_on ? 'upcoming' : today > c.ends_on ? 'ended' : daysBetween(today, c.ends_on) <= c.notice_days ? 'expiring' : 'active';
    return { id: c.id, supplierId: c.supplier_id, supplier: sup?.name || '?', title: c.title, startsOn: c.starts_on, endsOn: c.ends_on, noticeDays: c.notice_days, note: c.note, status,
      daysLeft: status === 'ended' ? null : daysBetween(today, c.ends_on), prices, overcharges: over.reverse(), overCents: over.reduce((a, o) => a + o.overCents, 0) };
  };
  staff.get('/supplier-contracts', mgr, (req, res) => {
    const today = localToday();
    const list = db.prepare('SELECT * FROM supplier_contracts ORDER BY ends_on, id').all().map((c) => contractView(c, today));
    const order = { expiring: 0, active: 1, upcoming: 2, ended: 3 };
    list.sort((a, b) => order[a.status] - order[b.status] || cmp(a.endsOn, b.endsOn) || a.id - b.id);
    res.json({ contracts: list, expiring: list.filter((c) => c.status === 'expiring').length, overCents: list.reduce((a, c) => a + c.overCents, 0) });
  });
  const cSchema = z.object({ supplierId: z.number().int(), title: z.string().trim().min(1, 'Name the contract').max(80), startsOn: dayField('Pick the start date'), endsOn: dayField('Pick the end date'),
    noticeDays: z.number().int().min(0).max(180).default(30), note: z.string().trim().max(500).default(''), prices: z.array(z.object({ ingredientId: z.number().int(), cents: z.number().min(0).max(10_000_000) })).max(100).default([]) });
  const checkC = (b) => {
    if (b.endsOn <= b.startsOn) throw err('The end date has to be after the start date');
    if (!db.prepare('SELECT 1 FROM suppliers WHERE id = ?').get(b.supplierId)) throw err('Pick the supplier');
    const ids = b.prices.map((p) => p.ingredientId); if (new Set(ids).size !== ids.length) throw err('Each item once');
    for (const id of ids) if (!db.prepare('SELECT 1 FROM ingredients WHERE id = ?').get(id)) throw err('Pick items from your ingredients');
  };
  const savePrices = (cid, prices) => { db.prepare('DELETE FROM contract_prices WHERE contract_id = ?').run(cid); for (const p of prices) db.prepare('INSERT INTO contract_prices (contract_id, ingredient_id, cents) VALUES (?,?,?)').run(cid, p.ingredientId, p.cents); };
  staff.post('/supplier-contracts', mgr, (req, res) => {
    const b = parse(cSchema, req.body); checkC(b);
    const id = db.transaction(() => { const cid = Number(db.prepare('INSERT INTO supplier_contracts (supplier_id, title, starts_on, ends_on, notice_days, note, created_by, at) VALUES (?,?,?,?,?,?,?,?)')
      .run(b.supplierId, b.title, b.startsOn, b.endsOn, b.noticeDays, b.note, req.user.id, nowSql()).lastInsertRowid); savePrices(cid, b.prices); return cid; })();
    audit(req.user, 'supplier.contract', `${b.title} until ${b.endsOn}`, clientIp(req)); notifyStaff('purchasing'); res.json({ id });
  });
  staff.put('/supplier-contracts/:id', mgr, (req, res) => {
    const c = contract(idParam(req)); const b = parse(cSchema, req.body); checkC(b);
    db.transaction(() => { db.prepare('UPDATE supplier_contracts SET supplier_id = ?, title = ?, starts_on = ?, ends_on = ?, notice_days = ?, note = ? WHERE id = ?').run(b.supplierId, b.title, b.startsOn, b.endsOn, b.noticeDays, b.note, c.id); savePrices(c.id, b.prices); })();
    notifyStaff('purchasing'); res.json({ ok: true });
  });
  staff.delete('/supplier-contracts/:id', owner, (req, res) => {
    const c = contract(idParam(req));
    db.transaction(() => { db.prepare('DELETE FROM contract_prices WHERE contract_id = ?').run(c.id); db.prepare('DELETE FROM supplier_contracts WHERE id = ?').run(c.id); })();
    notifyStaff('purchasing'); res.json({ ok: true });
  });
  h.contractSweep = () => {
    const today = localToday(); let n = 0;
    for (const c of db.prepare('SELECT * FROM supplier_contracts WHERE ends_on >= ?').all(today)) {
      if (daysBetween(today, c.ends_on) > c.notice_days) continue;
      const r = db.prepare('INSERT OR IGNORE INTO contract_alerts (key, at) VALUES (?, ?)').run(`${c.id}:${c.ends_on}`, nowSql()); if (!r.changes) continue; n += 1;
      const sup = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(c.supplier_id)?.name || 'A supplier';
      pushToUsers(['manager', 'owner'], { title: `${getSettings().business_name}: contract ending`, body: `${sup}: "${c.title}" ends on ${c.ends_on}. Time to renew or shop around.`, tag: `contract-${c.id}`, url: '/supplier-contracts' }).catch(() => {});
    }
    return n;
  };
  every('contract expiry sweep', 60 * 60 * 1000, () => forEachLocation(() => h.contractSweep()).catch(() => {}));
}
