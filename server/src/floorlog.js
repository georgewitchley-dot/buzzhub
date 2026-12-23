// Round 33 (floor log): the two-stage food cooling log, an online review tracker, high chairs and accessibility needs
// on bookings and the waitlist, and a history of every 86 with roughly what it cost in sales.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday, localDateOf, currentTz, forEachLocation } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS cooling_batches (id INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, amount TEXT NOT NULL DEFAULT '', start_temp REAL NOT NULL, start_at TEXT NOT NULL,
    stage1_at TEXT, stage2_at TEXT, action TEXT, action_note TEXT NOT NULL DEFAULT '', action_at TEXT, user_id INTEGER);
  CREATE TABLE IF NOT EXISTS cooling_temps (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER NOT NULL, temp REAL NOT NULL, at TEXT NOT NULL, user_id INTEGER);
  CREATE TABLE IF NOT EXISTS cooling_alerts (key TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, rating INTEGER NOT NULL, author TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', day TEXT NOT NULL,
    replied_at TEXT, reply_note TEXT NOT NULL DEFAULT '', created_by INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS guest_needs (kind TEXT NOT NULL, ref_id INTEGER NOT NULL, high_chairs INTEGER NOT NULL DEFAULT 0, boosters INTEGER NOT NULL DEFAULT 0, wheelchair INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '', PRIMARY KEY (kind, ref_id));
  CREATE TABLE IF NOT EXISTS eightysix_log (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, name TEXT NOT NULL, price_cents INTEGER NOT NULL DEFAULT 0, out_at TEXT NOT NULL, back_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_cooling_temps ON cooling_temps(batch_id, at);
  CREATE INDEX IF NOT EXISTS idx_reviews_day ON reviews(day);
  CREATE INDEX IF NOT EXISTS idx_86_log ON eightysix_log(item_id, out_at);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const r1 = (x) => Math.round(x * 10) / 10;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const dayField = (msg) => z.string().refine(validDay, msg);
const ms = (ts) => Date.parse(`${ts.replace(' ', 'T')}Z`);
const sqlOf = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
const minsBetween = (a, b) => Math.floor((ms(b) - ms(a)) / 60000);
const localHMOf = (ts) => new Intl.DateTimeFormat('en-GB', { timeZone: currentTz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(`${ts.replace(' ', 'T')}Z`));

export function registerFloorLog({ staff, h }) {
  const { parse, idParam, clientIp, requireAuth, notifyStaff } = h;
  const mgr = requireAuth('manager');
  const biz = () => getSettings().business_name;

  /* ================= food cooling log ================= */
  // Cooked food: from 135°F down to 70°F within 2 hours, then to 41°F within 6 hours of the start.
  const HOT = 135; const MID = 70; const COLD = 41; const STAGE1 = 120; const STAGE2 = 360; const EVERY = 30;
  const batch = (id) => { const b = db.prepare('SELECT * FROM cooling_batches WHERE id = ?').get(id); if (!b) throw err('Not found', 404); return b; };
  const batchView = (b, now) => {
    const temps = db.prepare('SELECT t.temp, t.at, u.name by_name FROM cooling_temps t LEFT JOIN users u ON u.id = t.user_id WHERE t.batch_id = ? ORDER BY t.at, t.id').all(b.id)
      .map((t) => ({ temp: t.temp, at: t.at, time: localHMOf(t.at), by: t.by_name || null }));
    const last = temps[temps.length - 1];
    const elapsed = minsBetween(b.start_at, now);
    let status; let problem = '';
    if (b.action) status = b.action;
    else if (b.stage2_at) status = 'done';
    else if (!b.stage1_at && elapsed > STAGE1) { status = 'failed'; problem = `Not down to ${MID}°F within 2 hours`; }
    else if (b.stage1_at && elapsed > STAGE2) { status = 'failed'; problem = `Not down to ${COLD}°F within 6 hours`; }
    else status = 'cooling';
    const deadline = status === 'cooling' ? sqlOf(ms(b.start_at) + (b.stage1_at ? STAGE2 : STAGE1) * 60000) : null;
    const nextCheck = status === 'cooling' ? sqlOf(Math.min(ms(last ? last.at : b.start_at) + EVERY * 60000, ms(deadline))) : null;
    return { id: b.id, item: b.item, amount: b.amount, startTemp: b.start_temp, startAt: b.start_at, stage1At: b.stage1_at || null, stage2At: b.stage2_at || null, status, problem,
      stage: b.stage2_at ? 2 : b.stage1_at ? 1 : 0, elapsedMin: elapsed, deadline, minutesLeft: deadline ? minsBetween(now, deadline) : null, nextCheck, checkDue: !!nextCheck && nextCheck <= now,
      lastTemp: last ? last.temp : b.start_temp, temps, action: b.action || null, actionNote: b.action_note, actionAt: b.action_at || null };
  };
  staff.get('/cooling', (req, res) => {
    const days = Math.min(90, Math.max(1, Math.floor(Number(req.query.days)) || 7));
    const now = nowSql(); const since = dayBounds(addDays(localToday(), -(days - 1))).start;
    const rows = db.prepare('SELECT * FROM cooling_batches WHERE start_at >= ? OR (stage2_at IS NULL AND action IS NULL) ORDER BY start_at DESC, id DESC').all(since).map((b) => batchView(b, now));
    const active = rows.filter((b) => b.status === 'cooling' || b.status === 'failed');
    res.json({ rules: { hot: HOT, mid: MID, cold: COLD, stage1Min: STAGE1, stage2Min: STAGE2, everyMin: EVERY }, active, recent: rows.filter((b) => !active.includes(b)),
      counts: { cooling: rows.filter((b) => b.status === 'cooling').length, failed: rows.filter((b) => b.status === 'failed').length, done: rows.filter((b) => b.status === 'done').length } });
  });
  staff.post('/cooling', (req, res) => {
    const b = parse(z.object({ item: z.string().trim().min(1, 'What is cooling?').max(60), amount: z.string().trim().max(40).default(''), temp: z.number().min(0).max(250) }), req.body);
    if (b.temp < HOT) throw err(`Start the log while it's still at ${HOT}°F or hotter`);
    const id = Number(db.prepare('INSERT INTO cooling_batches (item, amount, start_temp, start_at, user_id) VALUES (?,?,?,?,?)').run(b.item, b.amount, b.temp, nowSql(), req.user.id).lastInsertRowid);
    notifyStaff('cooling'); res.json({ id });
  });
  staff.post('/cooling/:id/temp', (req, res) => {
    const c = batch(idParam(req)); const b = parse(z.object({ temp: z.number().min(-20).max(250) }), req.body);
    const now = nowSql(); const v = batchView(c, now);
    if (v.status !== 'cooling') throw err(v.status === 'failed' ? 'Out of time. Reheat it to 165°F or throw it out.' : 'This batch is finished', 409);
    db.transaction(() => {
      db.prepare('INSERT INTO cooling_temps (batch_id, temp, at, user_id) VALUES (?,?,?,?)').run(c.id, b.temp, now, req.user.id);
      if (!c.stage1_at && b.temp <= MID) db.prepare('UPDATE cooling_batches SET stage1_at = ? WHERE id = ?').run(now, c.id);
      if (b.temp <= COLD) db.prepare('UPDATE cooling_batches SET stage1_at = COALESCE(stage1_at, ?), stage2_at = ? WHERE id = ?').run(now, now, c.id);
    })();
    notifyStaff('cooling'); res.json(batchView(batch(c.id), now));
  });
  staff.post('/cooling/:id/action', (req, res) => {
    const c = batch(idParam(req)); const b = parse(z.object({ action: z.enum(['reheated', 'discarded']), note: z.string().trim().max(200).default('') }), req.body);
    if (c.action) throw err('Already handled', 409);
    if (c.stage2_at) throw err('This batch cooled in time', 409);
    db.prepare('UPDATE cooling_batches SET action = ?, action_note = ?, action_at = ? WHERE id = ?').run(b.action, b.note, nowSql(), c.id);
    audit(req.user, `cooling.${b.action}`, `${c.item}${b.note ? `: ${b.note}` : ''}`, clientIp(req)); notifyStaff('cooling'); res.json({ ok: true });
  });
  h.coolingSweep = async () => {
    const now = nowSql();
    for (const c of db.prepare('SELECT * FROM cooling_batches WHERE stage2_at IS NULL AND action IS NULL').all()) {
      const v = batchView(c, now);
      const fire = async (key, title, body) => { if (db.prepare('INSERT OR IGNORE INTO cooling_alerts (key, at) VALUES (?,?)').run(key, now).changes) await pushToUsers(['staff', 'manager', 'owner'], { title, body, tag: key, url: '/cooling' }).catch(() => {}); };
      if (v.status === 'failed') await fire(`cool-fail:${c.id}:${v.stage}`, `${biz()}: ${c.item} missed its cooling time`, `${v.problem}. Reheat to 165°F or throw it out.`);
      else if (v.minutesLeft !== null && v.minutesLeft <= 15) await fire(`cool-soon:${c.id}:${v.stage}`, `${biz()}: check ${c.item}`, `${v.minutesLeft} minutes left to get it under ${v.stage ? COLD : MID}°F.`);
      else if (v.checkDue) await fire(`cool-check:${c.id}:${v.temps.length}`, `${biz()}: temp check`, `Time to take the temperature of ${c.item}.`);
    }
  };
  every('cooling log', 60_000, () => forEachLocation(() => h.coolingSweep()).catch(() => {}));

  /* ================= online reviews ================= */
  const SOURCES = ['google', 'yelp', 'tripadvisor', 'facebook', 'opentable', 'other'];
  const reviewSchema = z.object({ source: z.enum(SOURCES), rating: z.number().int().min(1, 'Pick 1 to 5 stars').max(5, 'Pick 1 to 5 stars'), author: z.string().trim().max(60).default(''),
    body: z.string().trim().max(4000).default(''), day: dayField('Pick the date') });
  const review = (id) => { const r = db.prepare('SELECT * FROM reviews WHERE id = ?').get(id); if (!r) throw err('Not found', 404); return r; };
  const reviewView = (r) => ({ id: r.id, source: r.source, rating: r.rating, author: r.author, body: r.body, day: r.day, replied: !!r.replied_at, repliedAt: r.replied_at || null, replyNote: r.reply_note });
  const avg = (rows) => (rows.length ? r1(rows.reduce((a, r) => a + r.rating, 0) / rows.length) : null);
  staff.get('/reviews', mgr, (req, res) => {
    const days = Math.min(730, Math.max(1, Math.floor(Number(req.query.days)) || 90));
    const today = localToday(); const from = addDays(today, -(days - 1));
    const source = SOURCES.includes(req.query.source) ? req.query.source : null;
    const all = db.prepare('SELECT * FROM reviews WHERE day >= ? ORDER BY day DESC, id DESC').all(from);
    const rows = source ? all.filter((r) => r.source === source) : all;
    const bySource = SOURCES.map((s) => { const x = all.filter((r) => r.source === s); return { source: s, count: x.length, avg: avg(x), unanswered: x.filter((r) => !r.replied_at).length }; }).filter((s) => s.count);
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(`${today.slice(0, 7)}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - i); const m = d.toISOString().slice(0, 7);
      const y = source ? db.prepare('SELECT rating FROM reviews WHERE substr(day,1,7) = ? AND source = ?').all(m, source) : db.prepare('SELECT rating FROM reviews WHERE substr(day,1,7) = ?').all(m);
      months.push({ month: m, count: y.length, avg: avg(y) });
    }
    const stars = [5, 4, 3, 2, 1].map((n) => ({ stars: n, count: rows.filter((r) => r.rating === n).length }));
    res.json({ from, to: today, source, count: rows.length, avg: avg(rows), unanswered: rows.filter((r) => !r.replied_at).length, unansweredLow: rows.filter((r) => !r.replied_at && r.rating <= 3).length,
      stars, bySource, months, list: rows.slice(0, 200).map(reviewView) });
  });
  staff.post('/reviews', mgr, (req, res) => {
    const b = parse(reviewSchema, req.body);
    if (b.day > localToday()) throw err('That date is in the future');
    const id = Number(db.prepare('INSERT INTO reviews (source, rating, author, body, day, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(b.source, b.rating, b.author, b.body, b.day, req.user.id, nowSql()).lastInsertRowid);
    if (b.rating <= 2) pushToUsers(['manager', 'owner'], { title: `${biz()}: ${b.rating}-star ${b.source} review`, body: (b.body || 'No text').slice(0, 140), tag: `review-${id}`, url: '/reviews' }).catch(() => {});
    res.json({ id });
  });
  staff.put('/reviews/:id', mgr, (req, res) => {
    const r = review(idParam(req)); const b = parse(reviewSchema, req.body);
    if (b.day > localToday()) throw err('That date is in the future');
    db.prepare('UPDATE reviews SET source = ?, rating = ?, author = ?, body = ?, day = ? WHERE id = ?').run(b.source, b.rating, b.author, b.body, b.day, r.id); res.json({ ok: true });
  });
  staff.delete('/reviews/:id', mgr, (req, res) => { const r = review(idParam(req)); db.prepare('DELETE FROM reviews WHERE id = ?').run(r.id); res.json({ ok: true }); });
  staff.post('/reviews/:id/reply', mgr, (req, res) => {
    const r = review(idParam(req)); const b = parse(z.object({ replied: z.boolean().default(true), note: z.string().trim().max(2000).default('') }), req.body);
    db.prepare('UPDATE reviews SET replied_at = ?, reply_note = ? WHERE id = ?').run(b.replied ? nowSql() : null, b.replied ? b.note : '', r.id); res.json({ ok: true });
  });

  /* ================= high chairs and accessibility ================= */
  const needSchema = z.object({ highChairs: z.number().int().min(0).max(10).default(0), boosters: z.number().int().min(0).max(10).default(0), wheelchair: z.boolean().default(false), note: z.string().trim().max(120).default('') });
  const setNeeds = (kind, id, b) => {
    if (!b.highChairs && !b.boosters && !b.wheelchair && !b.note) db.prepare('DELETE FROM guest_needs WHERE kind = ? AND ref_id = ?').run(kind, id);
    else db.prepare('INSERT INTO guest_needs (kind, ref_id, high_chairs, boosters, wheelchair, note) VALUES (?,?,?,?,?,?) ON CONFLICT(kind, ref_id) DO UPDATE SET high_chairs = excluded.high_chairs, boosters = excluded.boosters, wheelchair = excluded.wheelchair, note = excluded.note')
      .run(kind, id, b.highChairs, b.boosters, b.wheelchair ? 1 : 0, b.note);
  };
  staff.put('/needs/booking/:id', (req, res) => {
    const id = idParam(req); if (!db.prepare('SELECT 1 FROM bookings WHERE id = ?').get(id)) throw err('Not found', 404);
    setNeeds('booking', id, parse(needSchema, req.body)); notifyStaff('bookings'); res.json({ ok: true });
  });
  staff.put('/needs/guest/:id', (req, res) => {
    const id = idParam(req); if (!db.prepare('SELECT 1 FROM guests WHERE id = ?').get(id)) throw err('Not found', 404);
    setNeeds('guest', id, parse(needSchema, req.body)); notifyStaff('guests'); res.json({ ok: true });
  });
  // Today's bookings and everyone on the floor or the waitlist, with what they need and when you'd run short.
  staff.get('/needs', (req, res) => {
    const s = getSettings(); const date = validDay(req.query.date) ? req.query.date : localToday();
    const have = { highChairs: Number(s.high_chairs) || 0, boosters: Number(s.boosters) || 0 };
    const dur = Number(s.booking_duration_minutes) || 90;
    const need = (kind, id) => db.prepare('SELECT * FROM guest_needs WHERE kind = ? AND ref_id = ?').get(kind, id);
    const view = (n) => ({ highChairs: n?.high_chairs || 0, boosters: n?.boosters || 0, wheelchair: !!n?.wheelchair, note: n?.note || '' });
    const bookings = db.prepare("SELECT b.id, b.party_size, b.start_local, b.status, c.name FROM bookings b LEFT JOIN customers c ON c.id = b.customer_id WHERE substr(b.start_local,1,10) = ? AND b.status IN ('booked','checked_in') ORDER BY b.start_local, b.id").all(date)
      .map((b) => ({ kind: 'booking', id: b.id, name: b.name || 'Guest', partySize: b.party_size, time: b.start_local.slice(11), status: b.status, ...view(need('booking', b.id)) }));
    const walkins = date !== localToday() ? [] : db.prepare("SELECT id, name, party_size, status, created_at FROM guests WHERE kind = 'table' AND status IN ('waiting','buzzed','acknowledged','seated') ORDER BY created_at, id").all()
      .map((g) => ({ kind: 'guest', id: g.id, name: g.name, partySize: g.party_size, time: localHMOf(g.created_at), status: g.status, ...view(need('guest', g.id)) }));
    const mins = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
    // walk-ins count as in use from now for a normal table time; bookings from their time for the booking length
    const spans = [...bookings.map((b) => ({ ...b, from: mins(b.time), to: mins(b.time) + dur })), ...walkins.map((g) => ({ ...g, from: mins(g.time), to: Math.max(mins(g.time), mins(localHMOf(nowSql()))) + dur }))];
    const hmOf = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const peak = (key) => {
      let best = { count: 0, at: null };
      for (const p of [...spans].sort((a, b) => a.from - b.from)) {
        const n = spans.filter((q) => q.from <= p.from && q.to > p.from).reduce((a, q) => a + q[key], 0);
        if (n > best.count) best = { count: n, at: hmOf(p.from) };
      }
      return best;
    };
    const pk = { highChairs: peak('highChairs'), boosters: peak('boosters') };
    const list = [...bookings, ...walkins].sort((a, b) => cmp(a.time, b.time) || cmp(a.kind, b.kind) || a.id - b.id);
    res.json({ date, have, bookingMinutes: dur, peak: pk, short: { highChairs: have.highChairs > 0 && pk.highChairs.count > have.highChairs, boosters: have.boosters > 0 && pk.boosters.count > have.boosters },
      wheelchairs: list.filter((x) => x.wheelchair).length, list, withNeeds: list.filter((x) => x.highChairs || x.boosters || x.wheelchair || x.note).length });
  });
  h.needsFor = (kind, id) => db.prepare('SELECT high_chairs, boosters, wheelchair, note FROM guest_needs WHERE kind = ? AND ref_id = ?').get(kind, id) || null;

  /* ================= 86 history ================= */
  // Anything sold out (stock at 0 or below) is logged when it's first seen, and closed when it comes back.
  h.sync86 = () => {
    const now = nowSql();
    const out = new Map(db.prepare('SELECT id, name, price_cents FROM menu_items WHERE stock IS NOT NULL AND stock <= 0').all().map((m) => [m.id, m]));
    const open = db.prepare('SELECT * FROM eightysix_log WHERE back_at IS NULL').all();
    db.transaction(() => {
      for (const o of open) if (!out.has(o.item_id)) db.prepare('UPDATE eightysix_log SET back_at = ? WHERE id = ?').run(now, o.id);
      const openIds = new Set(open.map((o) => o.item_id));
      for (const m of out.values()) if (!openIds.has(m.id)) db.prepare('INSERT INTO eightysix_log (item_id, name, price_cents, out_at) VALUES (?,?,?,?)').run(m.id, m.name, m.price_cents || 0, now);
    })();
  };
  every('86 history', 60_000, () => forEachLocation(() => h.sync86()).catch(() => {}));
  // What the item usually sells in the same window on the same weekday over the four weeks before.
  const usualIn = (itemId, from, to) => {
    let q = 0;
    for (const n of [7, 14, 21, 28]) {
      const a = sqlOf(ms(from) - n * 86400000); const b = sqlOf(ms(to) - n * 86400000);
      q += db.prepare("SELECT COALESCE(SUM(i.qty),0) q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.item_id = ? AND o.status <> 'void' AND o.created_at >= ? AND o.created_at < ?").get(itemId, a, b).q;
    }
    return q / 4;
  };
  h.usualIn86 = usualIn; // the Sold out too early report (soldearly.js) uses the same estimate
  staff.get('/eighty-six', mgr, (req, res) => {
    h.sync86();
    const days = Math.min(90, Math.max(1, Math.floor(Number(req.query.days)) || 30));
    const now = nowSql(); const from = addDays(localToday(), -(days - 1));
    const rows = db.prepare('SELECT * FROM eightysix_log WHERE out_at >= ? ORDER BY out_at DESC, id DESC').all(dayBounds(from).start);
    const list = rows.map((r) => {
      const end = r.back_at || now; const minutes = minsBetween(r.out_at, end);
      const missed = usualIn(r.item_id, r.out_at, sqlOf(Math.min(ms(end), ms(r.out_at) + 86400000)));
      return { id: r.id, itemId: r.item_id, name: r.name, outAt: r.out_at, backAt: r.back_at || null, day: localDateOf(r.out_at), time: localHMOf(r.out_at), minutes, stillOut: !r.back_at,
        missedQty: r1(missed), lostCents: Math.round(missed * r.price_cents) };
    });
    const by = new Map();
    for (const x of list) { const t = by.get(x.itemId) || { itemId: x.itemId, name: x.name, times: 0, minutes: 0, lostCents: 0, hours: {} }; t.times += 1; t.minutes += x.minutes; t.lostCents += x.lostCents;
      const hr = x.time.slice(0, 2); t.hours[hr] = (t.hours[hr] || 0) + 1; by.set(x.itemId, t); }
    const items = [...by.values()].map(({ hours, ...t }) => { const top = Object.entries(hours).sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]; return { ...t, usualHour: top ? `${top[0]}:00` : null }; })
      .sort((a, b) => b.times - a.times || b.lostCents - a.lostCents || cmp(a.name, b.name));
    res.json({ from, to: localToday(), count: list.length, stillOut: list.filter((x) => x.stillOut).length, lostCents: list.reduce((a, x) => a + x.lostCents, 0), items, list: list.slice(0, 200) });
  });
}
