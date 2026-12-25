// Round 61: the weekly report by email, with its spreadsheet. Ported to Go in backend/internal/server/weeklymail.go.
// Settings (owners change them): weekly_report_emails (up to 5 addresses, comma-separated) and weekly_report_mail
// ('0' default / '1'). (The older weekly_report / report_email settings keep sending the plain report and the phone
// alert; on Mondays an address that is on both lists only gets this one.)
// - Job "weekly report email" (every 15 minutes, both job lists): every Monday from 7:00 (Tuesday or Wednesday when the
//   server was off) last week's report (owner.js weeklyReport, the same as GET /weekly-report) goes to each address,
//   once per week: the report text plus "The full report is attached as a spreadsheet." and weekly-report-<from>.csv
//   attached, through emailGuest kind 'weekly-report' (sent emails log). Each send is kept in weekly_report_mails
//   (one row per week and address); a failed send is tried again the next run, at most 3 times.
// - GET /weekly-report/email (owners): settings, the week that is due, the sends, next day it goes out.
// - POST /weekly-report/email/send-now {week?} (owners): sends now to every address (audited report.weekly_email).
// - POST /weekly-report/email/check {asOf?} (owners): runs the job now as on day asOf (any hour).
import { z } from 'zod';
import { db, getSettings, audit, localToday, currentTz, registerSchema, forEachLocation } from './db.js';
import { emailEnabled, emailGuest } from './notify.js';
import { every } from './autopilot.js';
import { weeklyReport, reportText } from './owner.js';

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS weekly_report_mails (id INTEGER PRIMARY KEY AUTOINCREMENT, week_from TEXT NOT NULL, to_addr TEXT NOT NULL, status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, auto INTEGER NOT NULL DEFAULT 0, by_id INTEGER, error TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (week_from, to_addr))`);
});

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TRIES = 3;
const SEND_FAILED = 'The email could not be sent.';
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dowOf = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
/** Monday of the week before the week of day (the week the report covers). */
const reportWeek = (day) => addDays(day, -((dowOf(day) + 6) % 7) - 7);

const mailOn = () => getSettings().weekly_report_mail === '1';
/** The addresses, as typed, each once. */
export function weeklyEmails() {
  const out = [];
  for (const x of String(getSettings().weekly_report_emails || '').split(',').map((v) => v.trim()).filter(Boolean)) if (!out.some((y) => y.toLowerCase() === x.toLowerCase())) out.push(x);
  return out;
}

const money = (c) => (Math.round(Number(c) || 0) / 100).toFixed(2);
const csvCell = (v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? `'${s}` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** The weekly report as a spreadsheet: the numbers for the week and the week before, then the top sellers. */
export function weeklyCsv(r) {
  const n = r.now; const p = r.prev; const pct = (v) => (v === null || v === undefined ? '' : String(v));
  const rating = (x) => (x.rating?.n ? String(x.rating.r) : '');
  const rows = [['Measure', 'This week', 'Week before'],
    ['Week', `${r.from} to ${r.to}`, `${addDays(r.from, -7)} to ${addDays(r.from, -1)}`],
    ['Sales', money(n.salesCents), money(p.salesCents)], ['Orders', n.orders, p.orders], ['Average ticket', money(n.avgCents), money(p.avgCents)],
    ['Tips', money(n.tipsCents), money(p.tipsCents)], ['Labor', money(n.laborCents), money(p.laborCents)], ['Labor % of sales', pct(n.laborPct), pct(p.laborPct)],
    ['Food cost %', pct(n.foodCostPct), pct(p.foodCostPct)], ['Waste', money(n.wasteCents), money(p.wasteCents)], ['Best day', n.bestDay || '', p.bestDay || ''],
    ['Guest rating', rating(n), rating(p)]];
  if (n.top.length) rows.push([], ['Top seller', 'Sold', 'Sales'], ...n.top.map((t) => [t.name, t.q, money(t.c)]));
  return rows.map((x) => x.map(csvCell).join(',')).join('\n');
}

const rowOf = (week, to) => db.prepare('SELECT * FROM weekly_report_mails WHERE week_from = ? AND to_addr = ?').get(week, to);
const sendView = (r) => ({ weekFrom: r.week_from, weekTo: addDays(r.week_from, 6), to: r.to_addr, status: r.status, attempts: Number(r.attempts), auto: Number(r.auto) === 1, by: r.by_name ?? null, error: r.error ?? null, at: r.at });

/** Emails the report for week to one address and records it. Answers {to, status, attempts, error}. */
async function sendTo(r, text, csv, to, user) {
  const s = getSettings();
  let error = null;
  try {
    const x = await emailGuest(to, { kind: 'weekly-report', businessName: s.business_name, subject: `Weekly report, ${r.from} to ${r.to}`, message: text, accent: s.accent,
      button: 'Open the command center', link: process.env.PUBLIC_URL || '', attachments: [{ filename: `weekly-report-${r.from}.csv`, contentType: 'text/csv', content: csv }] });
    if (!x?.ok) error = SEND_FAILED;
  } catch { error = SEND_FAILED; }
  db.prepare(`INSERT INTO weekly_report_mails (week_from, to_addr, status, attempts, auto, by_id, error, at) VALUES (?, ?, ?, 1, ?, ?, ?, datetime('now'))
    ON CONFLICT (week_from, to_addr) DO UPDATE SET status = excluded.status, attempts = weekly_report_mails.attempts + 1, auto = excluded.auto, by_id = excluded.by_id,
    error = excluded.error, at = excluded.at`).run(r.from, to, error ? 'failed' : 'sent', user ? 0 : 1, user?.id ?? null, error);
  return { to, status: error ? 'failed' : 'sent', attempts: Number(rowOf(r.from, to).attempts), error };
}
const report = (week) => { const r = weeklyReport(week); return { r, text: `${reportText(r)}\n\nThe full report is attached as a spreadsheet.`, csv: weeklyCsv(r) }; };

/** Addresses still due for the week: not sent and tried fewer than 3 times. */
const dueFor = (week) => weeklyEmails().filter((to) => { const x = rowOf(week, to); return !x || (x.status !== 'sent' && Number(x.attempts) < MAX_TRIES); });

/** The weekly job: Monday (up to Wednesday), last week's report to each address still due. Answers what was tried. */
export async function weeklyMailSweep(day = localToday()) {
  if (!mailOn() || !emailEnabled()) return [];
  const dow = dowOf(day); if (dow < 1 || dow > 3) return [];
  const week = reportWeek(day);
  const due = dueFor(week); if (!due.length) return [];
  const { r, text, csv } = report(week);
  const out = [];
  for (const to of due) {
    const x = await sendTo(r, text, csv, to, null);
    audit(null, 'report.weekly_email', x.status === 'sent' ? `Weekly report for ${r.from} to ${r.to} emailed to ${to}` : `Weekly report for ${r.from} to ${r.to} could not be sent to ${to} (try ${x.attempts} of ${MAX_TRIES})`, null);
    out.push({ weekFrom: r.from, ...x });
  }
  return out;
}

const HOUR = new Map();
const localHour = () => { const tz = currentTz(); if (!HOUR.has(tz)) HOUR.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' })); return Number(HOUR.get(tz).format(new Date())); };

export function registerWeeklyMail({ staff, h }) {
  const { requireAuth, parse, wrap, clientIp } = h;
  const owner = requireAuth('owner');
  staff.get('/weekly-report/email', owner, (req, res) => {
    const today = localToday(); const week = reportWeek(today); const on = mailOn(); const emails = weeklyEmails();
    const sends = db.prepare('SELECT m.*, u.name by_name FROM weekly_report_mails m LEFT JOIN users u ON u.id = m.by_id ORDER BY m.week_from DESC, m.id DESC LIMIT 20').all().map(sendView);
    const dow = dowOf(today);
    const nextOn = !on || !emails.length ? null : dow >= 1 && dow <= 3 && dueFor(week).length ? today : addDays(today, ((8 - dow) % 7) || 7);
    const text = !on ? 'Off. Turn it on to email the weekly report every Monday.' : !emails.length ? 'On, but there is no email address to send it to yet.'
      : `Emailed every Monday from 7:00 to ${emails.join(', ')}, with a spreadsheet attached.`;
    res.json({ on, emails, emailEnabled: emailEnabled(), week: { from: week, to: addDays(week, 6) }, nextOn, sends, text });
  });
  staff.post('/weekly-report/email/send-now', owner, wrap(async (req, res) => {
    const b = parse(z.object({ week: z.string().regex(DATE_RE, 'Pick the week as YYYY-MM-DD').optional() }), req.body || {});
    const emails = weeklyEmails();
    if (!emails.length) throw err('Add an email address for the weekly report first.', 409);
    if (!emailEnabled()) throw err('Email is not set up. Add SMTP settings in Railway.', 503);
    const week = b.week || reportWeek(localToday());
    const { r, text, csv } = report(week);
    const results = [];
    for (const to of emails) results.push(await sendTo(r, text, csv, to, req.user));
    const sent = results.filter((x) => x.status === 'sent').length;
    audit(req.user, 'report.weekly_email', `Weekly report for ${r.from} to ${r.to} emailed to ${sent} of ${emails.length}`, clientIp(req));
    if (!sent) throw err('The email could not be sent. It is listed in Sent emails, where you can try again.', 502);
    res.json({ ok: sent === emails.length, week: { from: r.from, to: r.to }, sent, failed: emails.length - sent, results });
  }));
  staff.post('/weekly-report/email/check', owner, wrap(async (req, res) => {
    const b = parse(z.object({ asOf: z.string().regex(DATE_RE, 'Pick a day as YYYY-MM-DD').optional() }), req.body || {});
    const today = localToday();
    if (b.asOf && b.asOf > today) throw err('Pick today or a day before it');
    const sent = await weeklyMailSweep(b.asOf || today);
    res.json({ on: mailOn(), emails: weeklyEmails(), emailEnabled: emailEnabled(), sent });
  }));
  every('weekly report email', 15 * 60_000, () => forEachLocation(async () => {
    const d = localToday(); if (dowOf(d) === 1 && localHour() < 7) return;
    await weeklyMailSweep(d);
  }).catch(() => {}));
}
