// Command Center Link v1, Autopilot switches and the /command/ redirects.  Run: npm test (in server/)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'wk-test-key-0123456789abcdef';
const servers = [];

async function start(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-link-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env: { ...process.env, NODE_ENV: 'test', DATA_DIR: dataDir, PORT: String(port), SETUP_CODE: '135790', WATCHKEEL_LINK_KEY: '', ...env }, stdio: 'ignore' });
  servers.push(p);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return { base, dataDir, proc: p }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}
const req = async (base, method, p, { key, body, headers = {}, cookie } = {}) => {
  const res = await fetch(base + p, {
    method, redirect: 'manual',
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
};

let off; let on;
before(async () => { [off, on] = await Promise.all([start({}), start({ WATCHKEEL_LINK_KEY: KEY })]); });
after(() => { for (const p of servers) p.kill(); });

test('no WATCHKEEL_LINK_KEY: the link does not exist (404)', async () => {
  assert.equal((await req(off.base, 'GET', '/api/watchkeel/v1/status', { key: 'anything' })).status, 404);
  assert.equal((await req(off.base, 'POST', '/api/watchkeel/v1/jobs/tab-close', { key: 'anything', body: { enabled: false } })).status, 404);
});

test('wrong or missing key: 401, no-store', async () => {
  for (const key of [undefined, 'wrong', `${KEY}x`]) {
    const r = await req(on.base, 'GET', '/api/watchkeel/v1/status', { key });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await req(on.base, 'POST', '/api/watchkeel/v1/jobs/tab-close', { key: 'wrong', body: { enabled: false } })).status, 401);
});

test('status, job switches and nothing personal in the payload', async () => {
  const setup = await req(on.base, 'POST', '/api/setup', { headers: { 'X-BuzzHub': '1' }, body: { setupCode: '135790', businessName: 'Test Grill', businessType: 'restaurant', ownerName: 'Pat Owner', pin: '482916', seed: true } });
  assert.equal(setup.status, 200, setup.text);
  const cookie = setup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const r = await req(on.base, 'GET', '/api/watchkeel/v1/status', { key: KEY });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const s = r.json;
  assert.equal(s.app, 'buzzhub'); assert.equal(s.name, 'BuzzHub');
  assert.match(s.command, /\/command\/$/);
  assert.equal(s.health.status, 'up');
  assert.ok(s.kpis.length >= 3 && s.kpis.length <= 6);
  const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'autopilot-jobs.json'), 'utf8'));
  assert.equal(s.jobs.length, list.length);
  for (const j of s.jobs) for (const k of ['key', 'name', 'desc', 'enabled', 'every', 'lastRun', 'lastOk', 'lastErr', 'streak']) assert.ok(k in j, `${j.key}.${k}`);
  for (const bad of ['@', 'Pat Owner']) assert.ok(!r.text.includes(bad), `payload contains ${bad}`);

  for (const j of s.jobs) {
    assert.ok(['platform', 'account'].includes(j.scope), j.key);
    if (j.scope === 'account') assert.equal(j.accountsOff, 0, j.key); else assert.ok(!('accountsOff' in j), j.key);
  }

  // switch a platform job off from Watchkeel (no browser header needed), unknown job 404, empty body 400
  let j = await req(on.base, 'POST', '/api/watchkeel/v1/jobs/device-cleanup', { key: KEY, body: { enabled: false } });
  assert.equal(j.status, 200, j.text); assert.equal(j.json.enabled, false); assert.equal(j.json.key, 'device-cleanup'); assert.equal(j.json.scope, 'platform');
  assert.equal((await req(on.base, 'POST', '/api/watchkeel/v1/jobs/no-such-job', { key: KEY, body: { enabled: false } })).status, 404);
  assert.equal((await req(on.base, 'POST', '/api/watchkeel/v1/jobs/device-cleanup', { key: KEY, body: {} })).status, 400);
  const again = (await req(on.base, 'GET', '/api/watchkeel/v1/status', { key: KEY })).json;
  assert.equal(again.jobs.find((x) => x.key === 'device-cleanup').enabled, false);
  // run now records a run
  j = await req(on.base, 'POST', '/api/watchkeel/v1/jobs/device-cleanup', { key: KEY, body: { run: true } });
  assert.equal(j.status, 200); assert.ok(j.json.lastRun); assert.ok(j.json.lastOk); assert.equal(j.json.streak, 0);

  // account jobs belong to each account: no switch and no run now from Watchkeel, and nothing changes
  for (const body of [{ enabled: false }, { run: true }, { enabled: true, run: true }]) {
    j = await req(on.base, 'POST', '/api/watchkeel/v1/jobs/tab-close', { key: KEY, body });
    assert.equal(j.status, 409, JSON.stringify(body)); assert.deepEqual(j.json, { error: "Each account's administrator controls this in the app." });
  }
  const tab = (await req(on.base, 'GET', '/api/watchkeel/v1/status', { key: KEY })).json.jobs.find((x) => x.key === 'tab-close');
  assert.equal(tab.enabled, true); assert.equal(tab.lastRun, null); assert.equal(tab.accountsOff, 0);

  // the Command Center's own endpoints: signed-in owner, browser header required for changes
  assert.equal((await req(on.base, 'GET', '/api/staff/command/autopilot')).status, 401);
  const ap = await req(on.base, 'GET', '/api/staff/command/autopilot', { cookie });
  assert.equal(ap.status, 200); assert.equal(ap.json.link.configured, true); assert.equal(ap.json.jobs.length, list.length);
  assert.equal((await req(on.base, 'POST', '/api/staff/command/jobs/device-cleanup', { cookie, body: { enabled: true } })).status, 403);
  j = await req(on.base, 'POST', '/api/staff/command/jobs/device-cleanup', { cookie, body: { enabled: true }, headers: { 'X-BuzzHub': '1' } });
  assert.equal(j.status, 200); assert.equal(j.json.enabled, true);
  j = await req(on.base, 'POST', '/api/staff/command/jobs/auto-vip', { cookie, body: { enabled: false }, headers: { 'X-BuzzHub': '1' } });
  assert.equal(j.status, 409); assert.equal(j.json.error, "Each account's administrator controls this in the app.");

  // Settings > Automations: the owner turns an account job off for this location
  const H = { 'X-BuzzHub': '1' };
  let a = await req(on.base, 'GET', '/api/staff/automations', { cookie });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.json.jobs.length, list.filter((m) => m.scope === 'account').length);
  assert.ok(a.json.jobs.every((x) => x.enabled === true && x.name && x.desc));
  assert.ok(!a.json.jobs.some((x) => x.key === 'device-cleanup'));
  a = await req(on.base, 'PUT', '/api/staff/automations/auto-vip', { cookie, body: { enabled: false }, headers: H });
  assert.equal(a.status, 200, a.text); assert.equal(a.json.key, 'auto-vip'); assert.equal(a.json.enabled, false);
  assert.equal((await req(on.base, 'PUT', '/api/staff/automations/device-cleanup', { cookie, body: { enabled: false }, headers: H })).status, 404);
  assert.equal((await req(on.base, 'PUT', '/api/staff/automations/auto-vip', { cookie, body: { enabled: 'no' }, headers: H })).status, 400);
  const vip = (await req(on.base, 'GET', '/api/watchkeel/v1/status', { key: KEY })).json.jobs.find((x) => x.key === 'auto-vip');
  assert.equal(vip.accountsOff, 1); assert.equal(vip.enabled, true);

  // managers and staff can't see or change the account's automations
  assert.equal((await req(on.base, 'POST', '/api/staff/users', { cookie, body: { name: 'Max Manager', role: 'manager', pin: '730194' }, headers: H })).status, 200);
  const login = await req(on.base, 'POST', '/api/auth/login', { body: { pin: '730194' }, headers: H });
  assert.equal(login.status, 200, login.text);
  const mgr = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  assert.equal((await req(on.base, 'GET', '/api/staff/automations', { cookie: mgr })).status, 403);
  assert.equal((await req(on.base, 'PUT', '/api/staff/automations/auto-vip', { cookie: mgr, body: { enabled: true }, headers: H })).status, 403);
  assert.equal((await req(on.base, 'GET', '/api/staff/automations')).status, 401);
});

test('old owner addresses redirect to /command/; customer pages stay', async () => {
  for (const p of ['/command', '/admin', '/owner', '/dashboard', '/command/some/old/link']) {
    const r = await req(on.base, 'GET', p);
    if (p === '/command/some/old/link' && !fs.existsSync(path.join(ROOT, '..', 'client', 'dist', 'command', 'index.html'))) continue;
    assert.equal(r.status, 302, p); assert.equal(r.headers.get('location'), '/command/', p);
  }
  if (fs.existsSync(path.join(ROOT, '..', 'client', 'dist', 'command', 'index.html'))) {
    const r = await req(on.base, 'GET', '/command/');
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
    assert.match(r.text, /manifest\.webmanifest/);
    for (const p of ['/', '/order', '/join']) assert.equal((await req(on.base, 'GET', p)).status, 200, p);
  }
});
