// Round 34: server section history. Who worked which floor section and when, with sales and tips per section,
// how evenly the best sections are shared, and a suggested rotation for the people on the clock now.
// The log is kept by a sync (every minute and on each read) that compares each section's tables with who is
// assigned to them, so it catches the one-tap section assign, the floor page and anything else that sets a server.
import { db, registerSchema, localToday, localDateOf, forEachLocation } from './db.js';
import { dayBounds } from './ops.js';
import { every } from './autopilot.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS section_log (id INTEGER PRIMARY KEY AUTOINCREMENT, section_id INTEGER NOT NULL, section_name TEXT NOT NULL, user_id INTEGER NOT NULL, start_at TEXT NOT NULL, end_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_section_log ON section_log(start_at);
  CREATE INDEX IF NOT EXISTS idx_section_log_open ON section_log(end_at, section_id);`);
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const ms = (ts) => Date.parse(`${ts.replace(' ', 'T')}Z`);
const minsBetween = (a, b) => Math.floor((ms(b) - ms(a)) / 60000);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const MIN_MINUTES = 10; // shorter closed stints are treated as mis-taps and left out

export function registerSectionLog({ staff, h }) {
  const { requireAuth } = h;
  const mgr = requireAuth('manager');

  h.syncSections = () => {
    const now = nowSql();
    const want = db.prepare('SELECT DISTINCT s.id section_id, s.name, t.server_id user_id FROM floor_sections s JOIN floor_section_tables st ON st.section_id = s.id JOIN tables t ON t.id = st.table_id WHERE t.server_id IS NOT NULL').all();
    const key = (r) => `${r.section_id}:${r.user_id}`;
    const wanted = new Map(want.map((r) => [key(r), r]));
    const open = db.prepare('SELECT * FROM section_log WHERE end_at IS NULL').all();
    const have = new Set(open.map(key));
    db.transaction(() => {
      for (const o of open) if (!wanted.has(key(o))) db.prepare('UPDATE section_log SET end_at = ? WHERE id = ?').run(now, o.id);
      for (const w of [...wanted.values()].sort((a, b) => a.section_id - b.section_id || a.user_id - b.user_id)) {
        if (!have.has(key(w))) db.prepare('INSERT INTO section_log (section_id, section_name, user_id, start_at) VALUES (?,?,?,?)').run(w.section_id, w.name, w.user_id, now);
      }
    })();
  };
  every('section log', 60_000, () => forEachLocation(() => h.syncSections()).catch(() => {}));

  staff.get('/section-history', mgr, (req, res) => {
    h.syncSections();
    const today = localToday(); const now = nowSql();
    const to = validDay(req.query.to) && req.query.to <= today ? req.query.to : today;
    let from = validDay(req.query.from) && req.query.from <= to ? req.query.from : addDays(to, -27);
    if (from < addDays(to, -91)) from = addDays(to, -91);
    const start = dayBounds(from).start; const end = dayBounds(to).end;
    const users = Object.fromEntries(db.prepare('SELECT id, name FROM users').all().map((u) => [u.id, u.name]));
    const secs = db.prepare('SELECT id, name, color, sort FROM floor_sections ORDER BY sort, id').all().map((s) => ({ ...s, removed: false }));
    const rows = db.prepare('SELECT * FROM section_log WHERE start_at >= ? AND start_at < ? ORDER BY start_at, id').all(start, end)
      .map((r) => ({ ...r, stop: r.end_at || now })).filter((r) => !r.end_at || minsBetween(r.start_at, r.end_at) >= MIN_MINUTES);
    // sections deleted since keep their history, under the name they last had
    for (const r of [...rows].reverse()) if (!secs.some((s) => s.id === r.section_id)) secs.push({ id: r.section_id, name: r.section_name, color: null, sort: 1e9, removed: true });
    const secOf = Object.fromEntries(secs.map((s) => [s.id, s]));
    // each paid order on a sectioned table goes to the stint covering when it was opened (the stint of whoever rang it in first, else the earliest)
    const tableSec = Object.fromEntries(db.prepare('SELECT table_id, section_id FROM floor_section_tables').all().map((t) => [t.table_id, t.section_id]));
    const orders = db.prepare("SELECT id, table_id, created_by, created_at, subtotal_cents, tip_cents FROM orders WHERE status = 'paid' AND table_id IS NOT NULL AND created_at >= ? AND created_at < ? ORDER BY id").all(start, end);
    const tally = new Map(rows.map((r) => [r.id, { orders: 0, sales: 0, tips: 0 }]));
    for (const o of orders) {
      const sid = tableSec[o.table_id]; if (!sid) continue;
      const cover = rows.filter((r) => r.section_id === sid && r.start_at <= o.created_at && o.created_at < r.stop);
      if (!cover.length) continue;
      const r = cover.find((x) => x.user_id === o.created_by) || cover[0];
      const t = tally.get(r.id); t.orders += 1; t.sales += o.subtotal_cents || 0; t.tips += o.tip_cents || 0;
    }
    const shifts = rows.map((r) => {
      const t = tally.get(r.id); const s = secOf[r.section_id];
      return { id: r.id, day: localDateOf(r.start_at), sectionId: r.section_id, section: s.removed ? r.section_name : s.name, color: s.color, userId: r.user_id, name: users[r.user_id] || 'Unknown',
        startAt: r.start_at, endAt: r.end_at || null, open: !r.end_at, minutes: minsBetween(r.start_at, r.stop), orders: t.orders, salesCents: t.sales, tipsCents: t.tips };
    });
    const perHour = (sales, minutes) => (minutes > 0 ? Math.round((sales * 60) / minutes) : 0);
    const sections = secs.map((s) => {
      const x = shifts.filter((y) => y.sectionId === s.id);
      const minutes = x.reduce((a, y) => a + y.minutes, 0); const sales = x.reduce((a, y) => a + y.salesCents, 0);
      return { id: s.id, name: s.name, color: s.color, removed: s.removed, shifts: x.length, minutes, orders: x.reduce((a, y) => a + y.orders, 0), salesCents: sales, tipsCents: x.reduce((a, y) => a + y.tipsCents, 0), salesPerHourCents: perHour(sales, minutes) };
    }).sort((a, b) => b.salesPerHourCents - a.salesPerHourCents || cmp(a.name, b.name) || a.id - b.id);
    const top = sections.find((s) => s.shifts > 0) || null;
    const ids = [...new Set(shifts.map((x) => x.userId))];
    const servers = ids.map((uid) => {
      const x = shifts.filter((y) => y.userId === uid);
      const counts = sections.map((s) => ({ sectionId: s.id, section: s.name, shifts: x.filter((y) => y.sectionId === s.id).length })).filter((c) => c.shifts);
      const topShifts = top ? x.filter((y) => y.sectionId === top.id).length : 0;
      return { userId: uid, name: users[uid] || 'Unknown', shifts: x.length, minutes: x.reduce((a, y) => a + y.minutes, 0), salesCents: x.reduce((a, y) => a + y.salesCents, 0), tipsCents: x.reduce((a, y) => a + y.tipsCents, 0),
        counts, topShifts, topShare: x.length ? Math.round((topShifts / x.length) * 100) : 0 };
    }).sort((a, b) => b.shifts - a.shifts || cmp(a.name, b.name) || a.userId - b.userId);
    // suggested rotation for the people on the clock: best section first, to whoever has worked it least
    const onClock = db.prepare('SELECT DISTINCT u.id, u.name FROM shifts s JOIN users u ON u.id = s.user_id WHERE s.clock_out IS NULL ORDER BY u.name, u.id').all();
    const used = new Set(); const suggest = [];
    for (const s of sections.filter((x) => !x.removed)) {
      const pick = onClock.filter((u) => !used.has(u.id)).map((u) => {
        const x = shifts.filter((y) => y.userId === u.id);
        return { u, here: x.filter((y) => y.sectionId === s.id).length, all: x.length };
      }).sort((a, b) => a.here - b.here || a.all - b.all || cmp(a.u.name, b.u.name) || a.u.id - b.u.id)[0];
      if (!pick) break;
      used.add(pick.u.id); suggest.push({ sectionId: s.id, section: s.name, userId: pick.u.id, name: pick.u.name, timesHere: pick.here });
    }
    res.json({ from, to, minMinutes: MIN_MINUTES, count: shifts.length, sections, servers, suggest, shifts: [...shifts].reverse().slice(0, 300) });
  });
}
