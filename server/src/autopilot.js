// Autopilot and Command Center Link v1.
//
// Every background job runs through every() below. autopilot-jobs.json (the same list as the Go server's
// backend/internal/server/autopilot_jobs.json) gives each one a key, a plain name and what it does. Each has an
// on/off switch kept in the main location's autopilot_jobs table, checked before every scheduled run, and a
// record of its last run, last success, last error and how many runs failed in a row. Runs that changed
// something go into a "Handled for you" feed for 72 hours.
//
// Each job has a scope. "platform" jobs look after BuzzHub itself (device sign-in housekeeping): the switch above is
// theirs, and the Command Center and Watchkeel can pause them or run them now. "account" jobs work on one location's
// own guests, team, records and files (reminders, alerts, clean-ups): each location's owner turns them on or off for
// that location in Settings > Business > Automations (autopilot_account_jobs in that location's database, on unless
// turned off). The Command Center and Watchkeel only see their health and how many locations turned each one off.
//
// The same jobs, needs and feed power the Command Center's Today screen (/api/staff/command/autopilot) and the
// Watchkeel link (/api/watchkeel/v1/*, Bearer WATCHKEEL_LINK_KEY; 404 when the variable isn't set).
// Nothing personal goes out: counts and short titles only.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { db, registerSchema, runIn, allSlugs, getSettings, audit, setLocationSkip } from './db.js';
import { licenseAllowsWrites } from './license.js';

export const JOBS = JSON.parse(fs.readFileSync(new URL('./autopilot-jobs.json', import.meta.url), 'utf8'));
const byRun = new Map(JOBS.map((m) => [m.run, m]));
const byKey = new Map(JOBS.map((m) => [m.key, m]));
export const isAccountJob = (key) => byKey.get(key)?.scope === 'account';
export const ACCOUNT_OWNED = "Each account's administrator controls this in the app.";

registerSchema((d) => {
  d.exec(`CREATE TABLE IF NOT EXISTS autopilot_jobs (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, last_run TEXT, last_ok TEXT,
    last_err TEXT NOT NULL DEFAULT '', streak INTEGER NOT NULL DEFAULT 0, runs INTEGER NOT NULL DEFAULT 0, changed_by TEXT, changed_at TEXT)`);
  d.exec('CREATE TABLE IF NOT EXISTS autopilot_feed (id INTEGER PRIMARY KEY, job TEXT NOT NULL, at TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 1)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_autopilot_feed_at ON autopilot_feed (at)');
  // each location's own switches for the account jobs (no row = on)
  d.exec(`CREATE TABLE IF NOT EXISTS autopilot_account_jobs (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, changed_by TEXT, changed_at TEXT)`);
});

const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const iso = (v) => (v ? `${String(v).replace(' ', 'T')}Z` : null);
const inMain = (fn) => runIn('main', fn);

/* While a job runs, count the rows it changes and keep the first error it logs. A separate async context, so
   requests answered at the same time are never counted against the job. */
const jobCtx = new AsyncLocalStorage();
let hooked = false;
function hook() {
  if (hooked) return; hooked = true;
  const proto = Object.getPrototypeOf(inMain(() => db.prepare('SELECT 1')));
  const run = proto.run;
  proto.run = function patchedRun(...args) {
    const r = run.apply(this, args);
    const s = jobCtx.getStore(); if (s && r?.changes) s.changes += r.changes;
    return r;
  };
  const logErr = console.error;
  console.error = (...args) => {
    const s = jobCtx.getStore();
    if (s && !s.err) s.err = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ');
    logErr(...args);
  };
}

/* ---------- each location's own switches (account jobs) ---------- */

/** Is this account job on for the current location? On unless its owner turned it off. Platform jobs: always. */
export function accountJobOn(key) {
  if (!isAccountJob(key)) return true;
  const r = db.prepare('SELECT enabled FROM autopilot_account_jobs WHERE key = ?').get(key);
  return !r || r.enabled === 1;
}
/** The account jobs with the current location's switch, for its owner. */
export function accountJobs() {
  const off = new Set(db.prepare('SELECT key FROM autopilot_account_jobs WHERE enabled = 0').all().map((r) => r.key));
  return JOBS.filter((m) => m.scope === 'account').map((m) => ({ key: m.key, name: m.name, desc: m.desc, group: m.group, enabled: !off.has(m.key) }));
}
/** How many locations turned each account job off (counts only). */
export function accountOffCounts() {
  const n = {};
  for (const slug of allSlugs()) {
    try { runIn(slug, () => { for (const r of db.prepare('SELECT key FROM autopilot_account_jobs WHERE enabled = 0').all()) n[r.key] = (n[r.key] || 0) + 1; }); } catch { /* not counted */ }
  }
  return n;
}
/* An account job someone paused for everyone before locations had their own switches stays off: it becomes off in
   every location there is now (as that location's own setting), and the global pause is cleared. Safe to repeat. */
export function moveGlobalPauses() {
  const paused = inMain(() => db.prepare('SELECT key FROM autopilot_jobs WHERE enabled = 0').all()).map((r) => r.key).filter(isAccountJob);
  if (!paused.length) return 0;
  const now = nowSql();
  for (const slug of allSlugs()) {
    runIn(slug, () => {
      const put = db.prepare("INSERT INTO autopilot_account_jobs (key, enabled, changed_by, changed_at) VALUES (?, 0, 'Moved from the Command Center', ?) ON CONFLICT (key) DO NOTHING");
      for (const key of paused) put.run(key, now);
    });
  }
  inMain(() => { for (const key of paused) db.prepare("UPDATE autopilot_jobs SET enabled = 1, changed_by = 'Moved to each location', changed_at = ? WHERE key = ?").run(now, key); });
  console.log(`Autopilot: ${paused.join(', ')} paused for everyone; now off in each of ${allSlugs().length} location(s) as their own setting`);
  return paused.length;
}

const jobs = new Map(); // key -> { meta, fn, running }
let linkSeen = null; // when Watchkeel last called with the right key (since this process started)

const enabled = (key) => {
  const r = inMain(() => db.prepare('SELECT enabled FROM autopilot_jobs WHERE key = ?').get(key));
  return r ? r.enabled === 1 : true; // every job ran before switches existed
};

function record(key, error, changed) {
  inMain(() => {
    const now = nowSql(); const msg = error ? String(error).split('\n')[0].slice(0, 160) : '';
    db.prepare(`INSERT INTO autopilot_jobs (key, enabled, last_run, last_ok, last_err, streak, runs) VALUES (?, 1, ?, ?, ?, ?, 1)
      ON CONFLICT (key) DO UPDATE SET last_run = excluded.last_run, last_ok = COALESCE(excluded.last_ok, autopilot_jobs.last_ok), last_err = excluded.last_err,
      streak = CASE WHEN excluded.last_err = '' THEN 0 ELSE autopilot_jobs.streak + 1 END, runs = autopilot_jobs.runs + 1`).run(key, now, error ? null : now, msg, error ? 1 : 0);
    if (!changed || error) return;
    // one feed line per job per hour, counting the runs that changed something
    const last = db.prepare("SELECT id FROM autopilot_feed WHERE job = ? AND at >= datetime('now','-1 hour') ORDER BY at DESC, id DESC LIMIT 1").get(key);
    if (last) db.prepare('UPDATE autopilot_feed SET at = ?, n = n + 1 WHERE id = ?').run(now, last.id);
    else {
      db.prepare('INSERT INTO autopilot_feed (job, at, n) VALUES (?, ?, 1)').run(key, now);
      db.prepare("DELETE FROM autopilot_feed WHERE at < datetime('now','-72 hours')").run();
    }
  });
}

/** Run a job once. Scheduled runs skip a job that is off or still running; an owner's "run now" waits for it. */
export async function runJob(key, manual = false) {
  const j = jobs.get(key); if (!j) return;
  if (j.running) { if (!manual) return; await j.running.catch(() => {}); }
  if (!manual && !isAccountJob(key) && !enabled(key)) return; // account jobs are switched per location (forEachLocation)
  if (!manual && !licenseAllowsWrites()) return; // read-only or suspended licence: nothing runs on its own
  hook();
  const s = { key, changes: 0, err: null };
  j.running = jobCtx.run(s, async () => {
    try { await j.fn(); } catch (e) { s.err = s.err || e?.message || String(e); }
  });
  try { await j.running; } finally { j.running = null; }
  try { record(key, s.err, s.changes); } catch (e) { console.error('autopilot record', e.message); }
}

// forEachLocation leaves out a location whose owner turned the running account job off.
setLocationSkip(() => { const s = jobCtx.getStore(); return Boolean(s?.key) && !accountJobOn(s.key); });

/** setInterval for a background job listed in autopilot-jobs.json (by the same name the Go server uses). */
export function every(run, ms, fn) {
  const meta = byRun.get(run);
  if (!meta) throw new Error(`background job "${run}" is not listed in autopilot-jobs.json`);
  jobs.set(meta.key, { meta, fn, running: null });
  return setInterval(() => { runJob(meta.key).catch((e) => console.error('autopilot', e.message)); }, ms).unref();
}

/* ---------- views ---------- */
// account jobs: "enabled" is always true here (each location has its own switch); accountsOff counts the locations
// that turned it off
const jobView = (m, r, off) => ({
  key: m.key, name: m.name, desc: m.desc, group: m.group, every: m.every, enabled: m.scope === 'account' || !r ? true : r.enabled === 1,
  lastRun: iso(r?.last_run), lastOk: iso(r?.last_ok), lastErr: r?.last_err || '', streak: r?.streak || 0,
  scope: m.scope, ...(m.scope === 'account' ? { accountsOff: off?.[m.key] || 0 } : {}),
});
export function jobList() {
  const rows = new Map(inMain(() => db.prepare('SELECT * FROM autopilot_jobs').all()).map((r) => [r.key, r]));
  const off = accountOffCounts();
  return JOBS.map((m) => jobView(m, rows.get(m.key), off));
}
const feedText = (name, n) => (n > 1 ? `${name} made updates (${n} runs)` : `${name} made updates`);
export function feedList() {
  return inMain(() => db.prepare("SELECT job, at, n FROM autopilot_feed WHERE at >= datetime('now','-72 hours') ORDER BY at DESC, id DESC LIMIT 30").all())
    .filter((r) => byKey.has(r.job)).map((r) => ({ at: iso(r.at), text: feedText(byKey.get(r.job).name, r.n), path: '/command/#autopilot' }));
}

const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function registerAutopilot({ app, staff, h }) {
  const { requireAuth, parse, publicBase, clientIp } = h;
  const linkLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many requests. Slow down.' } });

  /* One location's key numbers and what needs the owner there. */
  const location = (prefix) => {
    const o = h.commandOverview(); const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const needs = [];
    const add = (id, severity, title, detail, at, hash) => needs.push({ id: `${h.currentSlug()}:${id}`, severity, title: prefix + title, detail, at, path: `/command/#${hash}` });
    const P = o.products; const cl = o.close;
    if (P.soldOut) add('sold-out', 'urgent', plural(P.soldOut, 'menu item is sold out', 'menu items are sold out'), 'Still on the menu. Take them off or restock.', now, 'menu');
    if (cl.tempsOut24h) add('temps', 'urgent', plural(cl.tempsOut24h, 'temperature out of range', 'temperatures out of range'), 'Logged in the last 24 hours.', now, 'store');
    if (P.low) add('low-stock', 'soon', plural(P.low, 'menu item is running low', 'menu items are running low'), 'Restock before they sell out.', now, 'menu');
    if (o.online.enabled && o.online.level === 'paused') add('online-paused', 'soon', 'Online ordering is paused', "Guests can't order online until it resumes.", now, 'menu');
    const pace = h.paceView();
    if (pace.behind) add('pace', 'soon', `Sales are at ${pace.ratio}% of a normal ${WEEKDAY[new Date(`${pace.today}T12:00:00Z`).getUTCDay()]}`, 'Counted up to this time of day.', now, 'sales');
    const locks = h.lockChangesLate ? h.lockChangesLate() : 0;
    if (locks) add('lock-changes', 'soon', plural(locks, 'lock or alarm code still to change', 'locks or alarm codes still to change'), 'A key, fob or code went missing over a week ago. See Back office, Keys and gear.', now, 'store');
    const pest = h.pestStatus ? h.pestStatus() : null;
    if (pest?.overdue) add('pest-visit', 'soon', 'Pest control visit is overdue', `It was due on ${pest.nextDue}. Book it, then log the visit in the Pest control log.`, now, 'store');
    else if (pest?.nextDue && pest.daysToNext <= 7) {
      add('pest-visit', 'info', pest.daysToNext === 0 ? 'Pest control visit is due today' : `Pest control visit due in ${plural(pest.daysToNext, 'day', 'days')}`, `Due on ${pest.nextDue}. Check it is booked.`, now, 'store');
    }
    for (const x of h.cateringOwed ? h.cateringOwed() : []) {
      add(`catering-owed-${x.id}`, 'soon', `Balance owed for ${x.name}`, `${money(x.owedCents)} still to collect. The event was on ${x.eventDate}. Record payments on the Scale for catering page.`, now, 'store');
    }
    for (const x of h.cateringRequestsOpen ? h.cateringRequestsOpen() : []) add(`cat-request-${x.id}`, 'soon', x.title, x.detail, now, 'store/catering');
    for (const x of h.cateringAllergyDue ? h.cateringAllergyDue() : []) add(`cat-allergy-${x.id}`, 'soon', x.title, x.detail, now, 'store/catering');
    // round 63: a spending type at or over its monthly budget (monthbudget.js); no Command Center section for budgets, so Suppliers
    for (const x of h.monthBudgetsOver ? h.monthBudgetsOver() : []) add(`budget-over-${x.key}`, 'soon', x.title, x.detail, now, 'sales/books');
    // round 64: petty cash spends without a receipt (pettycash.js)
    const petty = h.pettyReceiptsDue ? h.pettyReceiptsDue() : null;
    if (petty) add('petty-receipts', 'info', petty.title, petty.detail, now, 'sales/books');
    for (const x of h.cateringNoDeposit ? h.cateringNoDeposit() : []) {
      add(`catering-deposit-${x.id}`, 'soon', `No deposit yet for ${x.name}`, `${money(x.priceCents)} quoted and nothing paid yet. The event is on ${x.eventDate}. Record the deposit on the Scale for catering page.`, now, 'store');
    }
    for (const x of h.overtimeHeadsUp ? h.overtimeHeadsUp().people.filter((p) => !p.covered) : []) {
      add(`overtime-${x.userId}`, 'soon', x.already ? `${x.name} is in overtime` : `${x.name} goes into overtime at ${x.crossLabel}`, x.text, now, 'store');
    }
    const waste = h.wasteWatch ? h.wasteWatch() : null;
    if (waste?.over) add('waste', 'soon', `Waste is at ${waste.pct}% of sales`, `${waste.text} Your line is ${waste.alertPct}%. See the Waste log.`, now, 'store');
    for (const x of h.priceCreepFlagged ? h.priceCreepFlagged() : []) {
      add(`price-creep-${x.supplierId}`, 'info', `${x.name} prices are creeping up`, `${x.text} See Purchasing, Price watch.`, now, 'store');
    }
    const rs = h.refundsStuck ? h.refundsStuck() : null;
    if (rs?.count) add('refunds-stuck', 'soon', rs.count === 1 ? 'A refund has no clear answer yet' : `${rs.count} refunds have no clear answer yet`, `${rs.text} Then mark each one refunded or not refunded.`, now, 'store/stuckref');
    for (const x of h.expiredCertificates ? h.expiredCertificates() : []) {
      add(`cert-expired-${x.id}`, 'soon', `${x.name}'s ${x.kind} has expired`, `It expired on ${x.expires}. Once it is renewed, add the new one on the Certificates page.`, now, 'store');
    }
    for (const x of h.pendingRenewals ? h.pendingRenewals() : []) {
      add(`cert-renewal-${x.id}`, 'soon', `${x.name} sent a renewed ${x.kind}`, `New expiry date ${x.expires}. Check the photo, then approve it on the Certificates page.`, now, 'store');
    }
    for (const x of h.salesTaxDue ? h.salesTaxDue() : []) add(`salestax-${x.period}`, x.late ? 'urgent' : 'soon', x.title, x.text, now, 'sales/tax');
    for (const x of h.templateAutoSkipped ? h.templateAutoSkipped() : []) add(`template-auto-${x.id}`, 'soon', x.title, x.detail, now, 'store');
    for (const x of h.equipClaimsStale ? h.equipClaimsStale() : []) add(`eq-claim-${x.id}`, 'soon', x.title, x.detail, now, 'store/equipment');
    for (const x of h.invoicesOverdue ? h.invoicesOverdue() : []) add(`inv-overdue-${x.id}`, 'soon', x.title, x.detail, now, 'sales/invoices');
    for (const x of h.plansOutOfStep ? h.plansOutOfStep() : []) add(`inv-plan-step-${x.id}`, 'soon', x.title, x.detail, now, 'sales/invoices');
    for (const x of h.overContractRecent ? h.overContractRecent() : []) add(`over-contract-${x.poId}`, 'soon', `${x.supplier} charged more than agreed`, `${x.text} See Purchasing, Supplier contracts.`, now, 'store/suppliers');
    for (const x of h.poLateList ? h.poLateList() : []) add(`po-late-${x.poId}`, 'soon', x.title, x.detail, now, 'store/orders');
    for (const x of h.poUnconfirmedList ? h.poUnconfirmedList() : []) add(`po-unconfirmed-${x.poId}`, 'soon', x.title, x.detail, now, 'store/orders');
    for (const x of h.poCreditStaleList ? h.poCreditStaleList() : []) add(`po-credit-stale-${x.poId}`, 'soon', x.title, x.detail, now, 'store/orders');
    const depUnc = h.depositsUncovered ? h.depositsUncovered() : null; // round 63: shown on the Books card
    if (depUnc) add('dep-uncovered', 'soon', depUnc.title, depUnc.detail, now, 'sales/books');
    const mailFail = h.emailsFailing ? h.emailsFailing() : null;
    if (mailFail) add('emails-failed', 'soon', mailFail.title, mailFail.text, now, 'store/emails');
    if (cl.drawer && Math.abs(cl.drawer.diffCents) >= 500) {
      add('drawer', 'info', `Last cash drawer was ${cl.drawer.diffCents > 0 ? 'over' : 'short'} ${money(Math.abs(cl.drawer.diffCents))}`, 'Check the count in Cash.', iso(cl.drawer.closedAt), 'store');
    }
    return { k: { today: o.sales.today.cents, week: o.sales.week.cents, monthCents: o.sales.month.cents, monthChecks: o.sales.month.checks, open: o.openOrders, soldOut: P.soldOut }, needs };
  };

  const status = (base) => {
    const t0 = Date.now(); let dbOk = true; let jobsNow = []; let feed = [];
    try { inMain(() => db.prepare('SELECT 1').get()); jobsNow = jobList(); feed = feedList(); } catch { dbOk = false; }
    const ms = Date.now() - t0;
    const slugs = allSlugs(); const tot = { today: 0, week: 0, monthCents: 0, monthChecks: 0, open: 0, soldOut: 0 }; let needs = [];
    for (const slug of slugs) {
      try {
        runIn(slug, () => {
          const r = location(slugs.length > 1 ? `${getSettings().business_name}: ` : '');
          for (const k of Object.keys(tot)) tot[k] += Number(r.k[k]) || 0;
          needs.push(...r.needs);
        });
      } catch (e) { console.error('autopilot status', slug, e.message); dbOk = false; }
    }
    const failing = jobsNow.filter((j) => j.enabled && j.streak >= 3);
    needs = [...failing.map((j) => ({ id: `job:${j.key}`, severity: 'urgent', title: `${j.name} keeps failing`, detail: `The last ${j.streak} runs failed. The next run tries again.`, at: j.lastRun, path: '/command/#autopilot' })), ...needs];
    const rank = { urgent: 0, soon: 1, info: 2 };
    needs.sort((a, b) => rank[a.severity] - rank[b.severity]); // stable
    const avg = tot.monthChecks ? Math.round(tot.monthCents / tot.monthChecks) : 0;
    const v = (process.env.APP_VERSION || process.env.RAILWAY_GIT_COMMIT_SHA || process.env.SOURCE_VERSION || 'dev').trim().slice(0, 12);
    return {
      app: 'buzzhub', name: 'BuzzHub', version: v, at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      command: `${base.replace(/\/+$/, '')}/command/`,
      health: { status: !dbOk ? 'down' : failing.length ? 'degraded' : 'up', checks: [{ name: 'Database', ok: dbOk, ms }, { name: 'Autopilot', ok: !failing.length, ms: 0 }] },
      kpis: [
        { key: 'sales_today', label: 'Sales today', value: tot.today, unit: 'cents' },
        { key: 'sales_7d', label: 'Last 7 days', value: tot.week, unit: 'cents' },
        { key: 'avg_check_30d', label: 'Average check, 30 days', value: avg, unit: 'cents' },
        { key: 'open_orders', label: 'Open orders', value: tot.open, unit: 'count' },
        { key: 'sold_out', label: 'Sold out', value: tot.soldOut, unit: 'count' },
      ],
      needs, jobs: jobsNow, feed,
    };
  };

  const jobBody = z.object({ enabled: z.boolean().optional(), run: z.boolean().optional() });
  const setJob = async (key, b, who) => {
    const meta = byKey.get(key);
    if (!meta || !jobs.has(key)) throw Object.assign(new Error('No job with that name'), { status: 404 });
    if (meta.scope !== 'platform') throw Object.assign(new Error(ACCOUNT_OWNED), { status: 409 }); // changes nothing
    if (b.enabled === undefined && b.run !== true) throw Object.assign(new Error('Send {"enabled": true|false} or {"run": true}'), { status: 400 });
    if (typeof b.enabled === 'boolean') {
      inMain(() => {
        db.prepare(`INSERT INTO autopilot_jobs (key, enabled, changed_by, changed_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled, changed_by = excluded.changed_by, changed_at = excluded.changed_at`).run(key, b.enabled ? 1 : 0, who, nowSql());
        audit(null, 'autopilot.switch', `${meta.name} ${b.enabled ? 'on' : 'off'} (${who})`, null);
      });
    }
    if (b.run === true) await Promise.race([runJob(key, true), new Promise((r) => { setTimeout(r, 60_000).unref(); })]);
    return jobView(meta, inMain(() => db.prepare('SELECT * FROM autopilot_jobs WHERE key = ?').get(key)));
  };
  moveGlobalPauses();

  // The Watchkeel link: "Authorization: Bearer <WATCHKEEL_LINK_KEY>". With no key set the link doesn't exist (404).
  const linkAuth = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const key = process.env.WATCHKEEL_LINK_KEY || '';
    if (!key) return res.status(404).json({ error: 'Not found' });
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    const a = crypto.createHash('sha256').update(m ? m[1].trim() : '').digest(); const b = crypto.createHash('sha256').update(key).digest();
    if (!m || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'That link key is not right' });
    linkSeen = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    next();
  };
  const answer = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' });
  app.get('/api/watchkeel/v1/status', linkLimiter, linkAuth, (req, res) => {
    try { res.json(status(publicBase(req))); } catch (e) { console.error('watchkeel status', e.message); answer(res, {}); }
  });
  app.post('/api/watchkeel/v1/jobs/:key', linkLimiter, linkAuth, async (req, res) => {
    let b; try { b = parse(jobBody, req.body ?? {}); } catch (e) { return answer(res, { status: 400, message: e.message }); }
    try { res.json(await setJob(req.params.key, b, 'Watchkeel')); } catch (e) { answer(res, e); }
  });

  // The Command Center's own view of the same thing (signed-in owners and managers).
  staff.get('/command/autopilot', requireAuth('manager'), (req, res) => {
    res.json({ ...status(publicBase(req)), link: { configured: Boolean(process.env.WATCHKEEL_LINK_KEY), lastSeen: linkSeen } });
  });
  staff.post('/command/jobs/:key', requireAuth('owner'), async (req, res) => {
    res.json(await setJob(req.params.key, parse(jobBody, req.body), req.user.name));
  });

  // Settings > Business > Automations: this location's owner turns the account jobs on or off for this location.
  staff.get('/automations', requireAuth('owner'), (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ jobs: accountJobs() });
  });
  const autoBody = z.object({ enabled: z.boolean() });
  staff.put('/automations/:key', requireAuth('owner'), (req, res) => {
    const meta = byKey.get(req.params.key);
    if (!meta || meta.scope !== 'account') return res.status(404).json({ error: 'No automation with that name' });
    const { enabled: on } = parse(autoBody, req.body);
    db.prepare(`INSERT INTO autopilot_account_jobs (key, enabled, changed_by, changed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled, changed_by = excluded.changed_by, changed_at = excluded.changed_at`).run(meta.key, on ? 1 : 0, req.user.name, nowSql());
    audit(req.user, 'automation.switch', `${meta.name} ${on ? 'on' : 'off'}`, clientIp(req));
    res.set('Cache-Control', 'private, no-store');
    res.json(accountJobs().find((j) => j.key === meta.key));
  });
}
