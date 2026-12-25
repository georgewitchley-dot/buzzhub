// Round 57: staff send a photo of a renewed certificate from their phone. POST /api/staff/me/certificates/renewal
// {certificateId or kind, expires, photo (a data URL, the same types and 1 MB limit as a certificate photo)}. Managers
// and owners get an alert (tag cert-renew-<id>, the "Schedule and team" alert kind) and see it in "Needs you" and on
// the Certificates page, with the photo. Approving it updates the certificate's expiry (or adds the certificate when
// there is none of that kind on file), marks it checked, makes the photo the certificate's photo and restarts its
// expiry reminders; rejecting it needs a reason, and the person is told either way.
// Round 58: the expiry reminders (desk.js certReminderSweep) open the send form for that certificate
// (/certificates?renew=<id>), or say the renewal is waiting for a manager when one is.
import { z } from 'zod';
import { db, getSettings, audit, registerSchema, localToday } from './db.js';
import { pushToUsers } from './notify.js';
import { certReminderSweep } from './desk.js';

registerSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS cert_renewals (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, certificate_id INTEGER, kind TEXT NOT NULL, expires TEXT NOT NULL,
    mime TEXT, status TEXT NOT NULL DEFAULT 'pending', reason TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), decided_by INTEGER, decided_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_cert_renewals ON cert_renewals(status, id);`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const validDay = (d) => { if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false; const t = new Date(`${d}T12:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; };
const PHOTO = /^data:(image\/(png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
const isMgr = (u) => u.role === 'manager' || u.role === 'owner';
const photoPath = (id) => `/api/staff/certificates/renewals/${id}/photo`;

/** Renewals waiting for a manager, of people still on the team, oldest first. */
export function pendingRenewals() {
  return db.prepare(`SELECT r.*, u.name, c.expires old_expires FROM cert_renewals r JOIN users u ON u.id = r.user_id LEFT JOIN certificates c ON c.id = r.certificate_id
    WHERE r.status = 'pending' AND u.active = 1 ORDER BY r.id`).all();
}

export function registerCertRenew({ staff, h }) {
  const { parse, requireAuth, idParam, clientIp, notifyStaff } = h;
  const mgr = requireAuth('manager');
  h.pendingRenewals = pendingRenewals; // "Needs you" in the Command Center (autopilot.js)

  // Round 58: send the certificate reminders that are due now (the "desk-alerts" job does this from 9 am) and see them.
  staff.post('/certificates/reminders/check', mgr, h.wrap(async (req, res) => {
    const sent = await certReminderSweep();
    res.json({ count: sent.length, sent });
  }));

  const sendBody = z.object({ certificateId: z.number().int().optional(), kind: z.string().trim().max(40).optional(), expires: z.string().refine(validDay, 'Pick the new expiry date'),
    photo: z.string().min(1, 'Add a photo of the renewed certificate').max(1_400_000) });
  staff.post('/me/certificates/renewal', (req, res) => {
    const b = parse(sendBody, req.body);
    let cert = null; let kind = b.kind || '';
    if (b.certificateId) {
      cert = db.prepare('SELECT * FROM certificates WHERE id = ? AND user_id = ?').get(b.certificateId, req.user.id);
      if (!cert) throw err('That certificate is not on file for you', 404);
      kind = cert.kind;
    } else {
      if (!kind) throw err('Pick which certificate you renewed');
      cert = db.prepare("SELECT * FROM certificates WHERE user_id = ? AND kind = ? ORDER BY COALESCE(expires, '') DESC, id DESC LIMIT 1").get(req.user.id, kind) || null;
    }
    if (b.expires <= localToday()) throw err('The new expiry date has to be after today');
    const m = PHOTO.exec(b.photo); if (!m) throw err('Upload a photo or a PDF');
    const buf = Buffer.from(m[3], 'base64'); if (buf.length > 1_000_000) throw err('Max 1 MB');
    if (db.prepare("SELECT 1 FROM cert_renewals WHERE user_id = ? AND kind = ? AND status = 'pending'").get(req.user.id, kind)) {
      throw err(`You already sent a renewed ${kind}. A manager will look at it soon.`, 409);
    }
    const id = Number(db.prepare('INSERT INTO cert_renewals (user_id, certificate_id, kind, expires, mime) VALUES (?, ?, ?, ?, ?)').run(req.user.id, cert ? cert.id : null, kind, b.expires, m[1]).lastInsertRowid);
    db.prepare("INSERT INTO assets (key, mime, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')").run(`certrenew:${id}`, m[1], buf);
    audit(req.user, 'cert.renewal_send', `${kind}, new expiry ${b.expires}`, clientIp(req));
    const s = getSettings();
    pushToUsers(['manager', 'owner'], { title: `${s.business_name}: renewed certificate`, body: `${req.user.name} sent a renewed ${kind}, good until ${b.expires}. Check it on the Certificates page.`, tag: `cert-renew-${id}`, url: '/certificates' }).catch(() => {});
    notifyStaff('certs');
    res.json({ id, kind, text: 'Sent. A manager will check it and update your certificate.' });
  });
  staff.get('/me/certificates/renewals', (req, res) => {
    res.json({ renewals: db.prepare('SELECT * FROM cert_renewals WHERE user_id = ? ORDER BY id DESC LIMIT 10').all(req.user.id)
      .map((r) => ({ id: r.id, kind: r.kind, expires: r.expires, status: r.status, reason: r.reason || null, sentAt: r.created_at, photo: photoPath(r.id) })) });
  });
  staff.get('/certificates/renewals', mgr, (req, res) => {
    res.json({ renewals: pendingRenewals().map((r) => ({ id: r.id, userId: r.user_id, name: r.name, certificateId: r.certificate_id || null, kind: r.kind, expires: r.expires,
      oldExpires: r.old_expires || null, sentAt: r.created_at, photo: photoPath(r.id), isPdf: r.mime === 'application/pdf' })) });
  });
  staff.get('/certificates/renewals/:id/photo', (req, res) => {
    const r = db.prepare('SELECT * FROM cert_renewals WHERE id = ?').get(idParam(req));
    if (!r || (r.user_id !== req.user.id && !isMgr(req.user))) return res.status(404).end();
    const a = db.prepare('SELECT mime, data FROM assets WHERE key = ?').get(`certrenew:${r.id}`); if (!a) return res.status(404).end();
    res.set('Content-Type', a.mime).set('Cache-Control', 'private, max-age=3600').send(a.data);
  });
  const getPending = (req) => {
    const r = db.prepare('SELECT r.*, u.name FROM cert_renewals r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = ?').get(idParam(req));
    if (!r) throw err('That renewal is not there any more', 404);
    if (r.status !== 'pending') throw err(`That renewal was already ${r.status}`, 409);
    return r;
  };
  staff.post('/certificates/renewals/:id/approve', mgr, (req, res) => {
    const r = getPending(req);
    let certId = r.certificate_id;
    const version = String(Date.now());
    db.transaction(() => {
      const cert = certId ? db.prepare('SELECT * FROM certificates WHERE id = ? AND user_id = ?').get(certId, r.user_id) : null;
      if (cert) db.prepare('UPDATE certificates SET expires = ?, verified_by = ?, photo_version = ? WHERE id = ?').run(r.expires, req.user.id, version, cert.id);
      else certId = Number(db.prepare('INSERT INTO certificates (user_id, kind, expires, verified_by, photo_version) VALUES (?, ?, ?, ?, ?)').run(r.user_id, r.kind, r.expires, req.user.id, version).lastInsertRowid);
      db.prepare("INSERT INTO assets (key, mime, data) SELECT ?, mime, data FROM assets WHERE key = ? ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=datetime('now')").run(`cert:${certId}`, `certrenew:${r.id}`);
      db.prepare("DELETE FROM desk_alerts WHERE key LIKE ?").run(`cert:${certId}:%`); // the reminders start again for the new date
      db.prepare("UPDATE cert_renewals SET status = 'approved', certificate_id = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?").run(certId, req.user.id, r.id);
    })();
    const name = r.name || 'Someone';
    audit(req.user, 'cert.renewal_approve', `${name}'s ${r.kind}, now good until ${r.expires}`, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: 'Your certificate', body: `Your renewed ${r.kind} was approved. It is good until ${r.expires}.`, tag: `mycert-${certId}`, url: '/certificates' }, r.user_id).catch(() => {});
    notifyStaff('certs');
    res.json({ ok: true, certificateId: certId, text: `${name}'s ${r.kind} is now good until ${r.expires}.` });
  });
  const rejectBody = z.object({ reason: z.string().trim().min(1, 'Say why, so they know what to fix').max(200) });
  staff.post('/certificates/renewals/:id/reject', mgr, (req, res) => {
    const r = getPending(req);
    const b = parse(rejectBody, req.body);
    db.prepare("UPDATE cert_renewals SET status = 'rejected', reason = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?").run(b.reason, req.user.id, r.id);
    const name = r.name || 'Someone';
    audit(req.user, 'cert.renewal_reject', `${name}'s ${r.kind}: ${b.reason}`, clientIp(req));
    pushToUsers(['staff', 'manager', 'owner'], { title: 'Your certificate', body: `Your renewed ${r.kind} was not accepted: "${b.reason}". Please send it again.`, tag: `mycert-renew-${r.id}`, url: '/certificates' }, r.user_id).catch(() => {});
    notifyStaff('certs');
    res.json({ ok: true, text: `${name.split(' ')[0]} gets an alert with your reason.` });
  });
}
