// Round 43: the inspector binder. One page for a health or fire inspection, gathered from what BuzzHub already keeps:
// required service visits (hood, grease trap, fire suppression) with the vendor's certificate, licenses and permits,
// fire and safety gear checks, temperature logs for the chosen period (out-of-range readings with what was done about
// them), and the team's food handler and other certificates. The page prints cleanly; the owner saves it as a PDF.
import { db, getSettings, localToday } from './db.js';
import { dayBounds } from './ops.js';

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** ?days=N: whole days back from today, 1 to 365; anything else means 30. */
export const binderDays = (v) => {
  if (typeof v !== 'string' || !/^\d{1,6}$/.test(v)) return 30;
  const n = Number(v);
  return n < 1 ? 30 : Math.min(365, n);
};

export function registerBinder({ staff, h }) {
  const { requireAuth } = h;
  const mgr = requireAuth('manager');

  staff.get('/inspector-binder', mgr, (req, res) => {
    const s = getSettings();
    const days = binderDays(req.query.days);
    const to = localToday(); const from = addDays(to, -(days - 1));
    const start = dayBounds(from).start; const end = dayBounds(to).end;

    const services = h.requiredServicesList ? h.requiredServicesList() : [];
    const permits = db.prepare('SELECT * FROM permits WHERE active = 1 ORDER BY expires_on IS NULL, expires_on, id').all().map((p) => h.permitView(p, to));
    const safety = h.safetyGearList ? h.safetyGearList() : [];

    const units = db.prepare('SELECT id, name, scale, min_temp, max_temp FROM temp_units WHERE active = 1 ORDER BY id').all();
    const readings = db.prepare(`SELECT l.at, l.value, l.ok, l.note, l.corrective, l.unit_id, t.name unit, t.scale, t.min_temp, t.max_temp, u.name by_name
      FROM temp_logs l JOIN temp_units t ON t.id = l.unit_id LEFT JOIN users u ON u.id = l.user_id WHERE l.at >= ? AND l.at < ? ORDER BY l.at, l.id`).all(start, end)
      .map((r) => ({ at: r.at, unit: r.unit, unitId: r.unit_id, value: r.value, scale: r.scale, min: r.min_temp, max: r.max_temp, ok: r.ok === 1, note: r.note || null, corrective: r.corrective || null, by: r.by_name || null }));
    const unitList = units.map((u) => {
      const mine = readings.filter((r) => r.unitId === u.id);
      return { name: u.name, scale: u.scale, min: u.min_temp, max: u.max_temp, readings: mine.length, outOfRange: mine.filter((r) => !r.ok).length };
    });

    const certificates = db.prepare('SELECT c.id, c.kind, c.number, c.issued, c.expires, c.photo_version, c.verified_by, u.name FROM certificates c JOIN users u ON u.id = c.user_id WHERE u.active = 1').all()
      .sort((a, b) => cmp(a.name, b.name) || cmp(a.kind, b.kind) || a.id - b.id)
      .map((c) => {
        const left = c.expires ? daysBetween(to, c.expires) : null;
        return { name: c.name, kind: c.kind, number: c.number || null, issued: c.issued || null, expires: c.expires || null, daysLeft: left,
          status: left === null ? 'ok' : left < 0 ? 'expired' : left <= 30 ? 'soon' : 'ok', verified: c.verified_by !== null, photo: c.photo_version !== '0' ? `/api/staff/certificates/${c.id}/photo?v=${c.photo_version}` : null };
      });

    const out = readings.filter((r) => !r.ok);
    res.json({
      business: s.business_name, address: s.business_address || '', phone: s.business_phone || '', from, to, days,
      summary: {
        servicesDue: services.filter((x) => x.status === 'overdue' || x.status === 'never').length,
        permitsExpired: permits.filter((p) => p.status === 'expired').length,
        safetyProblems: safety.filter((g) => g.status === 'problem' || g.status === 'overdue' || g.status === 'never').length,
        tempReadings: readings.length, tempsOut: out.length, tempsOutNoAction: out.filter((r) => !r.corrective).length,
        certsExpired: certificates.filter((c) => c.status === 'expired').length,
      },
      services, permits, safety,
      temps: { units: unitList, readings: readings.map(({ unitId, ...r }) => r) },
      certificates,
    });
  });
}
