// Watchkeel licence check (the contract is watchkeel-site docs/license-kit.md).
//
// Settings: WATCHKEEL_URL, WATCHKEEL_LICENSE_KEY (secret) and WATCHKEEL_LICENSE_PUBKEY (base64 Ed25519 public key).
// A system that only has WATCHKEEL_LINK_KEY sends that as the bearer instead. With no key at all this module does
// nothing: no calls, no file, every request passes as before.
//
// At start-up and once a day at a random minute: GET {WATCHKEEL_URL}/api/license/v1/check. The answer is only used
// when its Ed25519 signature over the exact bytes of "license" verifies. The last verified answer is kept in
// DATA_DIR/.watchkeel-license.json and trusted until its "expires"; after that, or with no answer ever, the mode is
// full. Network errors, timeouts, non-200 answers and 401 never change the mode (fail open).
//
// Modes: full (a warning, if any, is a banner for signed-in staff), readonly (anything that creates, changes or
// deletes is refused with 423 and the reason; viewing, signing in and out and exports still work), suspended (the
// guest-facing pages show a plain 503 page with the reason; staff can still sign in, view and export; writes 423).
// Handed-over systems (model "handover") are always full.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DAY = 24 * 60 * 60 * 1000;
const MODES = new Set(['full', 'readonly', 'suspended']);
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const READONLY_REASON = 'This system is read-only. Everything can still be viewed and exported.';
const SUSPENDED_REASON = 'This service is paused. Please contact the business.';

/* Requests that never count as a change, whatever the mode: signing in and out (staff PIN, Command Center
   password and two-step code, customer accounts), switching which location you look at, the licence re-check
   itself, and payment webhooks (they record money a guest has already paid, so they are never refused). The lock
   screen time card is allowed only to look ("check"), not to clock in or out. */
const WRITE_OK = new Set([
  '/api/auth/login', '/api/auth/logout', '/api/auth/password', '/api/auth/2fa',
  '/api/c/login', '/api/c/logout',
  '/api/staff/locations/switch', '/api/staff/license/check',
  '/api/stripe/webhook', '/api/square/webhook',
]);
/* While suspended, what someone who isn't signed in may still read: enough for the staff lock screen, the Command
   Center sign-in and Watchkeel's own link. Signed-in staff can read everything (that's how they export). */
const SUSPENDED_READ_OK = new Set([
  '/api/setup/status', '/api/auth/me', '/api/public/business', '/api/public/logo', '/api/public/locations', '/api/public/vapid',
  '/api/watchkeel/v1/status', '/api/link/overview',
]);
/* Guest-facing pages (client/src/main.tsx routes before the staff app's "/*"). While suspended they show the plain
   page instead of the app. Everything else in the browser app is the staff command center and keeps working. */
const PUBLIC_PAGES = ['/b/', '/join', '/account', '/f/', '/p/', '/order', '/t/', '/gift', '/pay/', '/r/', '/kiosk', '/i/', '/w/', '/go',
  '/screen', '/display', '/catering-order', '/timeclock', '/allergens', '/rate/', '/kds', '/print-agent', '/menuboard', '/event-rooms',
  '/event-room/', '/events', '/ticket/', '/sds', '/c/', '/spot/'];
const isPublicPage = (p) => PUBLIC_PAGES.some((x) => (x.endsWith('/') ? p.startsWith(x) : p === x || p.startsWith(`${x}/`)));

/* ---------- settings ---------- */
function config() {
  const env = process.env;
  const key = (env.WATCHKEEL_LICENSE_KEY || '').trim() || (env.WATCHKEEL_LINK_KEY || '').trim();
  return { key, url: (env.WATCHKEEL_URL || '').trim().replace(/\/+$/, ''), pub: (env.WATCHKEEL_LICENSE_PUBKEY || '').trim() };
}
const dataDir = () => process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const stateFile = () => path.join(dataDir(), '.watchkeel-license.json');

/** Watchkeel's public key as a KeyObject, from base64 of the raw 32 bytes (or of the 44-byte SPKI DER). */
export function publicKeyOf(b64) {
  let raw;
  try { raw = Buffer.from(String(b64 || '').trim(), 'base64'); } catch { return null; }
  let der = null;
  if (raw.length === 32) der = Buffer.concat([SPKI_PREFIX, raw]);
  else if (raw.length === 44 && raw.subarray(0, 12).equals(SPKI_PREFIX)) der = raw;
  if (!der) return null;
  try { return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' }); } catch { return null; }
}

/* ---------- the answer ---------- */
/** The exact text of a top-level member of a JSON object (no re-serialising), or null. */
export function rawMember(text, name) {
  const s = String(text); let i = 0;
  const ws = () => { while (i < s.length && ' \t\r\n'.includes(s[i])) i++; };
  const str = () => { // at a '"'; returns the decoded string and moves past it
    const start = i; i++;
    while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
    if (i >= s.length) throw new Error('bad json');
    i++; return JSON.parse(s.slice(start, i));
  };
  const value = () => { // skips one value, returns [start, end)
    ws(); const start = i;
    if (s[i] === '"') { str(); return [start, i]; }
    if (s[i] === '{' || s[i] === '[') {
      let depth = 0;
      while (i < s.length) {
        const c = s[i];
        if (c === '"') { str(); continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') { depth--; if (depth === 0) { i++; return [start, i]; } }
        i++;
      }
      throw new Error('bad json');
    }
    while (i < s.length && !',}] \t\r\n'.includes(s[i])) i++;
    if (i === start) throw new Error('bad json');
    return [start, i];
  };
  try {
    ws(); if (s[i] !== '{') return null; i++;
    let found = null;
    for (;;) {
      ws(); if (s[i] === '}') break;
      if (s[i] !== '"') return null;
      const k = str(); ws(); if (s[i] !== ':') return null; i++;
      const [a, b] = value();
      if (k === name && found === null) found = s.slice(a, b);
      ws(); if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') break;
      return null;
    }
    return found;
  } catch { return null; }
}

/** A verified licence object from the exact license bytes and signature, or null. */
export function verified(raw, sigB64, pubKey) {
  if (!raw || !sigB64 || !pubKey) return null;
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(raw, 'utf8'), pubKey, Buffer.from(String(sigB64), 'base64')); } catch { ok = false; }
  if (!ok) return null;
  let lic; try { lic = JSON.parse(raw); } catch { return null; }
  if (!lic || typeof lic !== 'object' || Array.isArray(lic) || !MODES.has(lic.mode) || !Number.isFinite(lic.expires)) return null;
  return lic;
}

/* ---------- state ---------- */
let state = null; // { raw, sig, license, checkedAt } of the last verified answer
let last = { at: null, ok: null, error: '' }; // the last attempt, verified or not
let loaded = false;
let timer = null;

function load(pubKey) {
  loaded = true; state = null;
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const license = verified(s.raw, s.sig, pubKey); // checked again, so a hand-edited file is ignored
    if (license) state = { raw: s.raw, sig: s.sig, license, checkedAt: s.checkedAt || null };
  } catch { /* no answer kept yet */ }
}
function save() {
  try {
    const f = stateFile(); const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ raw: state.raw, sig: state.sig, checkedAt: state.checkedAt }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch (e) { console.error('licence: could not save the answer:', e.message); }
}

/** Is the check switched on (a key, the address and a usable public key)? */
export function licenseConfigured() {
  const c = config();
  return Boolean(c.key && c.url && publicKeyOf(c.pub));
}

/** What the system does right now. */
export function licenseNow(nowMs = Date.now()) {
  const c = config();
  if (!c.key) return { configured: false, mode: 'full', reason: '', warning: '' };
  const pub = publicKeyOf(c.pub);
  if (!c.url || !pub) return { configured: false, mode: 'full', reason: '', warning: '' };
  if (!loaded) load(pub);
  const L = state?.license;
  const base = { configured: true, holder: L?.holder || '', model: L?.model || '', updates: L?.updates || '', updatesUntil: L?.updatesUntil || '',
    checkedAt: state?.checkedAt || null, expires: L ? new Date(L.expires * 1000).toISOString() : null,
    lastTry: last.at, lastTryOk: last.ok, lastError: last.error };
  if (!L || L.expires * 1000 <= nowMs) return { ...base, mode: 'full', reason: '', warning: '', expired: Boolean(L) };
  const mode = L.model === 'handover' ? 'full' : L.mode;
  const reason = mode === 'full' ? '' : (String(L.reason || '').trim() || (mode === 'readonly' ? READONLY_REASON : SUSPENDED_REASON));
  return { ...base, mode, reason, warning: String(L.warning || '').trim() };
}

/** Ask Watchkeel now. Resolves to licenseNow(); never throws, and only a verified answer changes anything. */
export async function checkLicense({ fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const c = config(); const pub = publicKeyOf(c.pub);
  if (!c.key) return licenseNow();
  if (!c.url || !pub) { console.error('licence: WATCHKEEL_URL and a valid WATCHKEEL_LICENSE_PUBKEY are needed for the licence check'); return licenseNow(); }
  if (!loaded) load(pub);
  last = { at: new Date().toISOString(), ok: false, error: '' };
  try {
    const res = await fetchImpl(`${c.url}/api/license/v1/check`, {
      headers: { Authorization: `Bearer ${c.key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    const text = await res.text();
    if (res.status === 401) { last.error = 'Watchkeel does not know this licence key (401)'; console.error(`licence: ${last.error}`); return licenseNow(); }
    if (res.status !== 200) { last.error = `Watchkeel answered ${res.status}`; console.error(`licence: ${last.error}`); return licenseNow(); }
    let body; try { body = JSON.parse(text); } catch { body = null; }
    const raw = rawMember(text, 'license');
    const license = body && body.alg === 'ed25519' && raw ? verified(raw, body.sig, pub) : null;
    if (!license) { last.error = 'the answer was not signed by Watchkeel, so it was ignored'; console.error(`licence: ${last.error}`); return licenseNow(); }
    state = { raw, sig: body.sig, license, checkedAt: new Date().toISOString() };
    save();
    last.ok = true;
  } catch (e) {
    last.error = e?.name === 'TimeoutError' ? 'Watchkeel did not answer in time' : `could not reach Watchkeel (${e?.message || e})`;
    console.error(`licence: ${last.error}`);
  }
  return licenseNow();
}

/** Check at start-up, then once a day at a random minute. Does nothing without a key. */
export function startLicenseChecks() {
  if (timer || !config().key) return;
  const run = () => { checkLicense().catch(() => {}); };
  setTimeout(run, 2_000).unref();
  const first = Math.floor(Math.random() * DAY); // a random minute of the day, then every 24 hours
  timer = setTimeout(() => { run(); timer = setInterval(run, DAY).unref(); }, first).unref();
}

/** Background jobs skip their scheduled runs while the system is read-only or suspended. */
export const licenseAllowsWrites = () => licenseNow().mode === 'full';

/* ---------- the gate ---------- */
const plainPage = (reason) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Unavailable</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f6f6f4;color:#222}main{max-width:32rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}</style></head>
<body><main><h1>This service is unavailable</h1><p>${String(reason).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)}</p></main></body></html>`;

/**
 * Express middleware, mounted before every route. `isStaff(req)` says whether the request has a signed-in staff
 * session. With no licence key it is a plain next().
 */
export function licenseGate({ isStaff }) {
  return (req, res, next) => {
    if (!config().key) return next();
    const L = licenseNow();
    if (L.mode === 'full') return next();
    const p = req.path; const read = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
    const api = p.startsWith('/api/');
    if (L.mode === 'suspended' && !api) {
      if (read && isPublicPage(p)) return res.status(503).set('Cache-Control', 'no-store').type('html').send(plainPage(L.reason));
      return next(); // the staff app, its files and /healthz
    }
    if (!api) return next();
    if (read) {
      if (L.mode === 'readonly' || SUSPENDED_READ_OK.has(p) || p.startsWith('/api/staff/') || isStaff(req)) return next();
      return res.status(503).json({ error: L.reason, license: L.mode });
    }
    if (WRITE_OK.has(p)) return next();
    if (p === '/api/auth/timecard' && (req.body?.action === undefined || req.body?.action === 'check')) return next();
    if (L.mode === 'suspended' && !isStaff(req)) return res.status(503).json({ error: L.reason, license: L.mode });
    return res.status(423).json({ error: L.reason, license: L.mode });
  };
}

/** Staff routes: GET /api/staff/license (anyone signed in) and POST /api/staff/license/check (managers). */
export function registerLicense({ staff, requireAuth }) {
  const view = (L) => ({
    configured: L.configured, mode: L.mode, reason: L.reason || '', warning: L.warning || '', holder: L.holder || '', model: L.model || '',
    updates: L.updates || '', updatesUntil: L.updatesUntil || '', checkedAt: L.checkedAt || null, expires: L.expires || null,
    lastTry: L.lastTry || null, lastTryOk: L.lastTryOk ?? null, lastError: L.lastError || '',
    banner: L.mode !== 'full' ? L.reason : (L.warning || ''),
  });
  staff.get('/license', (req, res) => res.json(view(licenseNow())));
  staff.post('/license/check', requireAuth('manager'), async (req, res) => res.json(view(await checkLicense())));
}

/** For tests: forget what was loaded so the next call reads the file again. */
export function _resetLicenseForTests() { state = null; loaded = false; last = { at: null, ok: null, error: '' }; if (timer) { clearTimeout(timer); clearInterval(timer); timer = null; } }
