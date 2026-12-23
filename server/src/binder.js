// Round 43: the inspector binder. One page for a health or fire inspection, gathered from what BuzzHub already keeps:
// required service visits (hood, grease trap, fire suppression) with the vendor's certificate, licenses and permits,
// fire and safety gear checks, temperature logs for the chosen period (out-of-range readings with what was done about
// them), and the team's food handler and other certificates. The page prints cleanly; the owner saves it as a PDF.
// Round 44: a read-only link for an inspector (/inspect/:token). Only a SHA-256 hash of the token is kept; the
// link shows the binder without anything private (no phone numbers, staff as first name and last initial) and stops
// working when it expires or is turned off. Every bad, expired or turned-off link gets the same answer.
import crypto from 'node:crypto';
import { z } from 'zod';
import { db, getSettings, localToday, audit, registerSchema, currentSlug, currentTz } from './db.js';
import { pushToUsers } from './notify.js';
import { dayBounds } from './ops.js';
import { ALLERGENS } from './reach.js';

registerSchema((db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS binder_links (id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE, days INTEGER NOT NULL, expires_at TEXT NOT NULL,
    created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT, revoked_by INTEGER, views INTEGER NOT NULL DEFAULT 0, last_viewed_at TEXT)`);
  // Round 45: when the link was first opened (the maker and owners get one push then)
  if (!db.prepare('PRAGMA table_info(binder_links)').all().some((c) => c.name === 'first_viewed_at')) db.exec('ALTER TABLE binder_links ADD COLUMN first_viewed_at TEXT');
});

const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
export const BINDER_LINK_GONE = 'This link has expired';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const num = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : 0);
const tokenHash = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
/** "Ann Sample" -> "Ann S."; a single name stays as it is. */
export const shortName = (n) => {
  const parts = String(n || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : `${parts[0]} ${[...parts[parts.length - 1]][0]}.`;
};

/** ?days=N: whole days back from today, 1 to 365; anything else means 30. */
export const binderDays = (v) => {
  if (typeof v !== 'string' || !/^\d{1,6}$/.test(v)) return 30;
  const n = Number(v);
  return n < 1 ? 30 : Math.min(365, n);
};

/** Round 46: the allergens on the menu. Every active dish with the allergens marked on it, only the allergens that are
 *  used, the dishes with nothing marked at all (no allergens and no diet tags), and when allergen info was last changed. */
export function binderAllergens() {
  const list = (v) => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x.filter((a) => typeof a === 'string') : []; } catch { return []; } };
  const dishes = db.prepare('SELECT id, name, category, sort, allergens, diet FROM menu_items WHERE active = 1').all()
    .map((m) => ({ id: m.id, sort: m.sort ?? 0, name: m.name, category: m.category || '', allergens: list(m.allergens), noInfo: !list(m.allergens).length && !list(m.diet).length }))
    .sort((a, b) => cmp(a.category, b.category) || a.sort - b.sort || cmp(a.name, b.name) || a.id - b.id)
    .map(({ id, sort, ...d }) => d);
  const seen = new Set(dishes.flatMap((d) => d.allergens));
  const used = [...ALLERGENS.filter((a) => seen.has(a)), ...[...seen].filter((a) => !ALLERGENS.includes(a))];
  const last = db.prepare("SELECT MAX(ts) t FROM audit WHERE action = 'menu.details'").get();
  return { used, dishes, noInfo: dishes.filter((d) => d.noInfo).length, updatedAt: last?.t || null };
}

export function registerBinder({ app, staff, h }) {
  const { requireAuth, parse, idParam, clientIp, notifyStaff, publicBase, publicLimiter } = h;
  const mgr = requireAuth('manager');

  /** The binder for the last `days` days. With `pub` (the link's token), the public version for an inspector. */
  const build = (days, pub = null) => {
    const s = getSettings();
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

    const certRows = db.prepare('SELECT c.id, c.kind, c.number, c.issued, c.expires, c.photo_version, c.verified_by, u.name FROM certificates c JOIN users u ON u.id = c.user_id WHERE u.active = 1').all()
      .sort((a, b) => cmp(a.name, b.name) || cmp(a.kind, b.kind) || a.id - b.id);
    const certificates = certRows.map((c) => {
        const left = c.expires ? daysBetween(to, c.expires) : null;
        return { name: c.name, kind: c.kind, number: c.number || null, issued: c.issued || null, expires: c.expires || null, daysLeft: left,
          status: left === null ? 'ok' : left < 0 ? 'expired' : left <= 30 ? 'soon' : 'ok', verified: c.verified_by !== null, photo: c.photo_version !== '0' ? `/api/staff/certificates/${c.id}/photo?v=${c.photo_version}` : null };
      });

    // Round 45: pest control. Sightings in the period plus any older one still open, and the pest control company's visits.
    const pestVisit = (v) => ({ day: v.day, company: v.company, technician: v.technician || null, reportNo: v.report_no || null, findings: v.findings || null,
      treatments: v.treatments || null, areas: v.areas || null, nextDue: v.next_due || null });
    const pestStatus = h.pestStatus ? h.pestStatus() : { open: 0, nextDue: null, overdue: false, daysToNext: null };
    const lastPest = db.prepare('SELECT * FROM pest_visits ORDER BY day DESC, id DESC LIMIT 1').get();
    const pest = {
      sightings: db.prepare(`SELECT s.day, s.area, s.pest, s.severity, s.note, s.resolution, s.resolved_at, u.name by_name, r.name resolved_by_name FROM pest_sightings s
        LEFT JOIN users u ON u.id = s.user_id LEFT JOIN users r ON r.id = s.resolved_by WHERE (s.day >= ? AND s.day <= ?) OR s.resolved_at IS NULL ORDER BY s.day, s.id`).all(from, to)
        .map((x) => ({ day: x.day, area: x.area, pest: x.pest, severity: x.severity, note: x.note || null, resolved: x.resolved_at !== null, resolvedAt: x.resolved_at || null,
          resolution: x.resolution || null, by: x.by_name || null, resolvedBy: x.resolved_by_name || null })),
      visits: db.prepare('SELECT * FROM pest_visits WHERE day >= ? AND day <= ? ORDER BY day, id').all(from, to).map(pestVisit),
      lastVisit: lastPest ? pestVisit(lastPest) : null,
      nextDue: pestStatus.nextDue, overdue: pestStatus.overdue, daysToNext: pestStatus.daysToNext,
    };

    const allergens = binderAllergens();
    const out = readings.filter((r) => !r.ok);
    const body = {
      business: s.business_name, address: s.business_address || '', phone: s.business_phone || '', from, to, days,
      summary: {
        servicesDue: services.filter((x) => x.status === 'overdue' || x.status === 'never').length,
        permitsExpired: permits.filter((p) => p.status === 'expired').length,
        safetyProblems: safety.filter((g) => g.status === 'problem' || g.status === 'overdue' || g.status === 'never').length,
        tempReadings: readings.length, tempsOut: out.length, tempsOutNoAction: out.filter((r) => !r.corrective).length,
        certsExpired: certificates.filter((c) => c.status === 'expired').length,
        pestOpen: pestStatus.open,
        allergensNoInfo: allergens.noInfo,
      },
      services, permits, safety,
      temps: { units: unitList, readings: readings.map(({ unitId, ...r }) => r) },
      certificates, pest, allergens,
    };
    if (!pub) return body;
    // the inspector's copy: nothing private, staff as "Ann S.", photos only through the link
    const q = currentSlug() === 'main' ? '' : `?l=${currentSlug()}`;
    const base = `/api/public/binder/${pub}`;
    return {
      ...body,
      services: services.map((x) => ({ kind: x.kind, kindLabel: x.kindLabel, name: x.name, vendor: x.vendor || null, everyDays: x.everyDays, lastVisit: x.lastVisit, nextDue: x.nextDue,
        daysLeft: x.daysLeft, overdue: x.overdue, status: x.status,
        lastCertificate: x.lastCertificate ? { number: x.lastCertificate.number || null, at: x.lastCertificate.at, photo: x.lastCertificate.hasPhoto ? `${base}/service/${x.lastCertificate.eventId}${q}` : null } : null })),
      permits: permits.map((p) => ({ name: p.name, kind: p.kind, number: p.number || null, issuer: p.issuer || null, expires_on: p.expires_on, days_left: p.days_left, status: p.status })),
      safety: safety.map((g) => ({ name: g.name, kind: g.kind, location: g.location || null, everyDays: g.everyDays, expires: g.expires, expiresIn: g.expiresIn, expiring: g.expiring,
        lastCheck: g.lastCheck ? { at: g.lastCheck.at, by: shortName(g.lastCheck.by), ok: g.lastCheck.ok, note: g.lastCheck.note || null } : null, nextDue: g.nextDue, status: g.status })),
      temps: { units: unitList, readings: readings.map(({ unitId, by, ...r }) => ({ ...r, by: shortName(by) })) },
      certificates: certificates.map((c, i) => ({ ...c, name: shortName(c.name), photo: c.photo ? `${base}/cert/${certRows[i].id}${q}` : null })),
      pest: { ...pest, sightings: pest.sightings.map((x) => ({ ...x, by: shortName(x.by), resolvedBy: shortName(x.resolvedBy) })),
        visits: pest.visits.map((v) => ({ ...v, technician: shortName(v.technician) })), lastVisit: pest.lastVisit ? { ...pest.lastVisit, technician: shortName(pest.lastVisit.technician) } : null },
    };
  };

  staff.get('/inspector-binder', mgr, (req, res) => res.json(build(binderDays(req.query.days))));

  /* ===== read-only links for an inspector ===== */
  const linkView = (l) => ({ id: l.id, days: l.days, createdAt: l.created_at, expiresAt: l.expires_at, by: l.by_name || null, views: l.views, lastViewedAt: l.last_viewed_at, firstViewedAt: l.first_viewed_at || null });
  staff.get('/inspector-binder/links', mgr, (req, res) => {
    res.json(db.prepare("SELECT l.*, u.name by_name FROM binder_links l LEFT JOIN users u ON u.id = l.created_by WHERE l.revoked_at IS NULL AND l.expires_at > datetime('now') ORDER BY l.id DESC").all().map(linkView));
  });
  staff.post('/inspector-binder/links', mgr, (req, res) => {
    const b = parse(z.object({ days: z.number().int().min(1).max(365).default(30), validDays: z.number().int().min(1).max(30).default(7) }), req.body);
    const token = crypto.randomBytes(32).toString('base64url');
    const id = Number(db.prepare("INSERT INTO binder_links (token_hash, days, expires_at, created_by) VALUES (?, ?, datetime('now', ?), ?)").run(tokenHash(token), b.days, `+${b.validDays} days`, req.user.id).lastInsertRowid);
    const l = db.prepare('SELECT * FROM binder_links WHERE id = ?').get(id);
    audit(req.user, 'binder.share', `last ${b.days} day${b.days === 1 ? '' : 's'}, works for ${b.validDays} day${b.validDays === 1 ? '' : 's'}`, clientIp(req));
    notifyStaff('binder');
    res.json({ id, token, link: `${publicBase(req)}/inspect/${token}${currentSlug() === 'main' ? '' : `?l=${currentSlug()}`}`, days: b.days, expiresAt: l.expires_at });
  });
  staff.delete('/inspector-binder/links/:id', mgr, (req, res) => {
    const l = db.prepare("SELECT * FROM binder_links WHERE id = ? AND revoked_at IS NULL AND expires_at > datetime('now')").get(idParam(req));
    if (!l) throw err('Not found', 404);
    db.prepare("UPDATE binder_links SET revoked_at = datetime('now'), revoked_by = ? WHERE id = ?").run(req.user.id, l.id);
    audit(req.user, 'binder.unshare', `link made ${l.created_at}`, clientIp(req));
    notifyStaff('binder');
    res.json({ ok: true });
  });

  /** The link for a token, or null: unknown, badly formed, turned off and expired all look the same. */
  const linkFor = (token) => {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    return db.prepare("SELECT * FROM binder_links WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > datetime('now')").get(tokenHash(token)) || null;
  };
  const gone = (res) => res.status(404).set('Cache-Control', 'no-store').json({ error: BINDER_LINK_GONE });
  const quiet = (res) => res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex, nofollow').set('Referrer-Policy', 'no-referrer');
  /** The first time a link is opened: one push to the manager who made it and to the owners. Nothing about the viewer
   *  is kept or sent, and a failed push never changes the inspector's answer. */
  const openedPush = (l) => {
    try {
      if (!db.prepare("UPDATE binder_links SET first_viewed_at = datetime('now') WHERE id = ? AND first_viewed_at IS NULL").run(l.id).changes) return;
      notifyStaff('binder');
      const made = new Intl.DateTimeFormat('en-US', { timeZone: currentTz(), month: 'short', day: 'numeric' }).format(new Date(`${String(l.created_at).replace(' ', 'T')}Z`));
      const msg = { title: `${getSettings().business_name}: binder link opened`, body: `The inspector opened your binder link (made ${made}).`, tag: `binder-open-${l.id}`, url: '/inspector-binder' };
      pushToUsers(['owner'], msg).catch(() => {});
      const by = l.created_by ? db.prepare('SELECT id, role FROM users WHERE id = ?').get(l.created_by) : null;
      if (by && by.role !== 'owner') pushToUsers([by.role], msg, by.id).catch(() => {});
    } catch { /* never break the public answer */ }
  };
  app.get('/api/public/binder/:token', publicLimiter, (req, res) => {
    const l = linkFor(req.params.token); if (!l) return gone(res);
    db.prepare("UPDATE binder_links SET views = views + 1, last_viewed_at = datetime('now') WHERE id = ?").run(l.id);
    openedPush(l);
    quiet(res).json({ ...build(l.days, req.params.token), expiresAt: l.expires_at });
  });
  const photo = (res, key) => {
    const a = db.prepare('SELECT mime, data FROM assets WHERE key = ?').get(key); if (!a) return gone(res);
    quiet(res).set('Content-Type', a.mime).set('X-Content-Type-Options', 'nosniff').send(a.data);
  };
  // a certificate photo only while the link works, and only one the binder shows
  app.get('/api/public/binder/:token/service/:id', publicLimiter, (req, res) => {
    if (!linkFor(req.params.token)) return gone(res);
    const id = num(req.params.id);
    const ok = (h.requiredServicesList ? h.requiredServicesList() : []).some((x) => x.lastCertificate?.hasPhoto && x.lastCertificate.eventId === id);
    if (!ok) return gone(res);
    photo(res, `eqcert:${id}`);
  });
  app.get('/api/public/binder/:token/cert/:id', publicLimiter, (req, res) => {
    if (!linkFor(req.params.token)) return gone(res);
    const c = db.prepare("SELECT c.id FROM certificates c JOIN users u ON u.id = c.user_id WHERE c.id = ? AND u.active = 1 AND c.photo_version <> '0'").get(num(req.params.id));
    if (!c) return gone(res);
    photo(res, `cert:${c.id}`);
  });
}
