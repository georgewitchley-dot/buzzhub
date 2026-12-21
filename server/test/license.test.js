// Watchkeel licence check (license.js) against a fake Watchkeel that signs its answers.  Run: npm test (in server/)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rawMember, verified, publicKeyOf } from '../src/license.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LICENSE_KEY = 'wkl_test_0123456789abcdef0123';
const PIN = '482916';
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64'); // the raw 32 bytes, as Watchkeel gives it
const other = crypto.generateKeyPairSync('ed25519').privateKey;

/* ---------- the fake Watchkeel ---------- */
const fake = { calls: 0, keys: [], answer: null, status: 200 };
const now = () => Math.floor(Date.now() / 1000);
const lic = (over = {}) => ({ license: 'client:test', client: 'test', holder: 'Test Grill LLC', model: 'hosted', mode: 'full', reason: '', warning: '',
  warnFrom: '', updates: '', updatesUntil: '', issued: now(), expires: now() + 7 * 86400, ...over });
/** The answer the way Watchkeel's Go server writes it: license is the exact signed bytes. */
function signed(l, key = privateKey) {
  const raw = JSON.stringify(l);
  const sig = crypto.sign(null, Buffer.from(raw), key).toString('base64');
  return `{"license":${raw},"sig":"${sig}","alg":"ed25519"}\n`;
}
const wk = http.createServer((req, res) => {
  if (req.url !== '/api/license/v1/check') { res.writeHead(404); return res.end(); }
  fake.calls++; fake.keys.push(req.headers.authorization || '');
  if (fake.status !== 200) { res.writeHead(fake.status, { 'Content-Type': 'application/json' }); return res.end('{"error":"Unknown licence key."}'); }
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(fake.answer);
});

/* ---------- BuzzHub servers ---------- */
const servers = [];
async function start(env, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-lic-'))) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'test', DATA_DIR: dataDir, PORT: String(port), SETUP_CODE: '135790', WATCHKEEL_LINK_KEY: '', WATCHKEEL_LICENSE_KEY: '', WATCHKEEL_LICENSE_PUBKEY: '', WATCHKEEL_URL: '', ...env },
  });
  servers.push(p);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return { base, dataDir, proc: p }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}
const stop = (s) => new Promise((r) => { s.proc.once('exit', r); s.proc.kill(); });
const req = async (base, method, p, { body, cookie, headers = {} } = {}) => {
  const res = await fetch(base + p, {
    method, redirect: 'manual',
    headers: { ...(method !== 'GET' ? { 'X-BuzzHub': '1' } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* html or csv */ }
  return { status: res.status, json, text, headers: res.headers };
};
const cookieOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
async function setup(base) {
  const r = await req(base, 'POST', '/api/setup', { body: { setupCode: '135790', businessName: 'Test Grill', businessType: 'restaurant', ownerName: 'Pat Owner', pin: PIN, seed: true } });
  assert.equal(r.status, 200, r.text);
  return cookieOf(r);
}
const recheck = (s, cookie) => req(s.base, 'POST', '/api/staff/license/check', { cookie });

let wkBase; let off; let on; let owner;
const licEnv = () => ({ WATCHKEEL_URL: wkBase, WATCHKEEL_LICENSE_KEY: LICENSE_KEY, WATCHKEEL_LICENSE_PUBKEY: PUB });

before(async () => {
  await new Promise((r) => wk.listen(0, '127.0.0.1', r));
  wkBase = `http://127.0.0.1:${wk.address().port}`;
  fake.answer = signed(lic());
  // "off" has the Watchkeel address and public key but no key: the module must do nothing at all
  [off, on] = await Promise.all([start({ WATCHKEEL_URL: wkBase, WATCHKEEL_LICENSE_PUBKEY: PUB }), start(licEnv())]);
  owner = await setup(on.base);
});
after(async () => { for (const p of servers) p.kill(); await new Promise((r) => wk.close(r)); wk.closeAllConnections?.(); });

/* ---------- unit: the raw bytes and the signature ---------- */
test('the exact license text is found without re-serialising', () => {
  const inner = '{ "mode" : "full",\n "holder":"A \\"B\\" {C}", "n":[1,{"license":2}] }';
  const text = ` { "alg":"ed25519", "nested": {"license": "not this"}, "license" : ${inner} , "sig":"x" } `;
  assert.equal(rawMember(text, 'license'), inner);
  assert.equal(rawMember(text, 'sig'), '"x"');
  assert.equal(rawMember('{"a":1}', 'license'), null);
  assert.equal(rawMember('not json', 'license'), null);
  const pub = publicKeyOf(PUB);
  const raw = JSON.stringify(lic({ mode: 'readonly' }));
  const sig = crypto.sign(null, Buffer.from(raw), privateKey).toString('base64');
  assert.equal(verified(raw, sig, pub).mode, 'readonly');
  assert.equal(verified(raw.replace('readonly', 'suspended'), sig, pub), null, 'changed bytes');
  assert.equal(verified(JSON.stringify(JSON.parse(raw), null, 1), sig, pub), null, 're-serialised bytes do not verify');
  assert.equal(verified(raw, crypto.sign(null, Buffer.from(raw), other).toString('base64'), pub), null, 'another key');
  assert.equal(publicKeyOf('bm90IGEga2V5'), null);
});

/* ---------- the running server ---------- */
test('no licence key: no calls, no file, writes work, nothing to show', async () => {
  await new Promise((r) => setTimeout(r, 2500)); // past the start-up check
  const keys = fake.keys.length;
  const c = await setup(off.base);
  const st = await req(off.base, 'GET', '/api/staff/license', { cookie: c });
  assert.equal(st.status, 200); assert.equal(st.json.configured, false); assert.equal(st.json.mode, 'full'); assert.equal(st.json.banner, '');
  assert.equal((await recheck(off, c)).json.configured, false);
  assert.equal(fake.keys.length, keys);
  assert.ok(!fake.keys.includes(''), 'never called without a key');
  assert.ok(!fs.existsSync(path.join(off.dataDir, '.watchkeel-license.json')));
  assert.equal((await req(off.base, 'POST', '/api/public/join', { body: { name: 'Sam', partySize: 2 } })).status, 200);
});

test('full: checks at start-up with the licence key, warning only for signed-in staff', async () => {
  assert.ok(fake.keys.includes(`Bearer ${LICENSE_KEY}`), 'start-up check sent the licence key');
  fake.answer = signed(lic({ warning: 'Invoice INV-1 is overdue.' }));
  const r = await recheck(on, owner);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.mode, 'full'); assert.equal(r.json.banner, 'Invoice INV-1 is overdue.'); assert.equal(r.json.holder, 'Test Grill LLC'); assert.ok(r.json.checkedAt);
  assert.equal((await req(on.base, 'GET', '/api/staff/license')).status, 401, 'not shown to the public');
  const pub = await req(on.base, 'GET', '/api/public/business');
  assert.ok(!pub.text.includes('overdue'));
  assert.ok(fs.existsSync(path.join(on.dataDir, '.watchkeel-license.json')), 'last answer kept on disk');
});

test('readonly: reads, sign-in, sign-out and export work; changes get 423 with the reason', async () => {
  const reason = 'This system is read-only because an invoice is more than 30 days overdue.';
  fake.answer = signed(lic({ mode: 'readonly', reason }));
  assert.equal((await recheck(on, owner)).json.mode, 'readonly');
  // staff and public can still look
  assert.equal((await req(on.base, 'GET', '/api/staff/settings', { cookie: owner })).status, 200);
  assert.equal((await req(on.base, 'GET', '/api/public/business')).status, 200);
  const csv = await req(on.base, 'GET', '/api/staff/reports/day.csv', { cookie: owner });
  assert.equal(csv.status, 200, 'export still works');
  const st = await req(on.base, 'GET', '/api/staff/license', { cookie: owner });
  assert.equal(st.json.banner, reason);
  // anything that changes data is refused
  for (const [m, p, body] of [['PUT', '/api/staff/settings', { business_name: 'X' }], ['POST', '/api/public/join', { name: 'Sam', partySize: 2 }], ['POST', '/api/staff/guests', { name: 'Sam', partySize: 2 }], ['DELETE', '/api/staff/menu/1']]) {
    const r = await req(on.base, m, p, { body, cookie: owner });
    assert.equal(r.status, 423, `${m} ${p}`); assert.equal(r.json.error, reason);
  }
  // clocking in at the lock screen is a change; looking at the time card is not
  assert.equal((await req(on.base, 'POST', '/api/auth/timecard', { body: { pin: PIN, action: 'in' } })).status, 423);
  assert.equal((await req(on.base, 'POST', '/api/auth/timecard', { body: { pin: PIN } })).status, 200);
  // sign out and back in
  assert.equal((await req(on.base, 'POST', '/api/auth/logout', { cookie: owner })).status, 200);
  const login = await req(on.base, 'POST', '/api/auth/login', { body: { pin: PIN } });
  assert.equal(login.status, 200, login.text);
  owner = cookieOf(login);
  assert.equal((await req(on.base, 'GET', '/api/staff/dashboard', { cookie: owner })).status, 200);
});

test('a bad signature is ignored', async () => {
  fake.answer = signed(lic({ mode: 'suspended', reason: 'forged' }), other);
  let r = await recheck(on, owner);
  assert.equal(r.json.mode, 'readonly'); assert.match(r.json.lastError, /not signed/);
  // a correctly signed licence with the bytes changed afterwards
  fake.answer = signed(lic({ mode: 'readonly' })).replace('"readonly"', '"suspended"');
  r = await recheck(on, owner);
  assert.equal(r.json.mode, 'readonly');
  // an answer without a signature
  fake.answer = JSON.stringify({ license: lic({ mode: 'full' }) });
  assert.equal((await recheck(on, owner)).json.mode, 'readonly');
});

test('network failure, 500 and 401 keep the last answer, also after a restart', async () => {
  fake.status = 500; assert.equal((await recheck(on, owner)).json.mode, 'readonly');
  fake.status = 401; const r = await recheck(on, owner);
  assert.equal(r.json.mode, 'readonly'); assert.match(r.json.lastError, /401/);
  fake.status = 200;
  // restart with Watchkeel unreachable: the kept answer still applies
  await stop(on);
  on = await start({ ...licEnv(), WATCHKEEL_URL: 'http://127.0.0.1:9' }, on.dataDir);
  const login = await req(on.base, 'POST', '/api/auth/login', { body: { pin: PIN } });
  owner = cookieOf(login);
  const again = await recheck(on, owner);
  assert.equal(again.json.mode, 'readonly'); assert.match(again.json.lastError, /could not reach/);
  assert.equal((await req(on.base, 'POST', '/api/public/join', { body: { name: 'Sam', partySize: 2 } })).status, 423);
  // a hand-edited file is not trusted
  await stop(on);
  const f = path.join(on.dataDir, '.watchkeel-license.json');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('readonly', 'suspended'));
  on = await start({ ...licEnv(), WATCHKEEL_URL: 'http://127.0.0.1:9' }, on.dataDir);
  owner = cookieOf(await req(on.base, 'POST', '/api/auth/login', { body: { pin: PIN } }));
  assert.equal((await req(on.base, 'GET', '/api/staff/license', { cookie: owner })).json.mode, 'full');
  await stop(on);
  on = await start(licEnv(), on.dataDir);
  owner = cookieOf(await req(on.base, 'POST', '/api/auth/login', { body: { pin: PIN } }));
});

test('suspended: guest pages show a plain 503 page; staff sign in, view and export; changes refused', async () => {
  const reason = 'This system is suspended. Contact your provider; your data is safe.';
  fake.answer = signed(lic({ mode: 'suspended', reason }));
  assert.equal((await recheck(on, owner)).json.mode, 'suspended');
  for (const p of ['/join', '/b/abc', '/order', '/pay/xyz', '/go']) {
    const r = await req(on.base, 'GET', p);
    assert.equal(r.status, 503, p); assert.match(r.text, /contact your provider/i, p); assert.match(r.headers.get('content-type'), /html/);
  }
  assert.equal((await req(on.base, 'GET', '/api/g/abc')).status, 503, 'guest API');
  assert.equal((await req(on.base, 'POST', '/api/public/join', { body: { name: 'Sam', partySize: 2 } })).status, 503);
  assert.equal((await req(on.base, 'GET', '/healthz')).status, 200);
  // the staff lock screen still loads what it needs, and staff can sign in
  for (const p of ['/api/setup/status', '/api/public/business']) assert.equal((await req(on.base, 'GET', p)).status, 200, p);
  if (fs.existsSync(path.join(ROOT, '..', 'client', 'dist', 'index.html'))) assert.equal((await req(on.base, 'GET', '/')).status, 200, 'staff app');
  assert.equal((await req(on.base, 'POST', '/api/auth/logout', { cookie: owner })).status, 200);
  const login = await req(on.base, 'POST', '/api/auth/login', { body: { pin: PIN } });
  assert.equal(login.status, 200, login.text); owner = cookieOf(login);
  assert.equal((await req(on.base, 'GET', '/api/staff/dashboard', { cookie: owner })).status, 200);
  assert.equal((await req(on.base, 'GET', '/api/staff/reports/day.csv', { cookie: owner })).status, 200, 'export');
  assert.equal((await req(on.base, 'GET', '/api/staff/license', { cookie: owner })).json.banner, reason);
  const w = await req(on.base, 'PUT', '/api/staff/settings', { body: { business_name: 'X' }, cookie: owner });
  assert.equal(w.status, 423); assert.equal(w.json.error, reason);
});

test('handover is always full; an expired answer falls back to full', async () => {
  fake.answer = signed(lic({ model: 'handover', mode: 'suspended', reason: 'x', updates: 'lapsed', warning: 'Updates ended.' }));
  let r = await recheck(on, owner);
  assert.equal(r.json.mode, 'full'); assert.equal(r.json.banner, 'Updates ended.');
  assert.equal((await req(on.base, 'GET', '/join')).status === 503, false);
  fake.answer = signed(lic({ mode: 'readonly', reason: 'late', expires: now() + 2 }));
  r = await recheck(on, owner);
  assert.equal(r.json.mode, 'readonly');
  await new Promise((res) => setTimeout(res, 2500));
  r = await req(on.base, 'GET', '/api/staff/license', { cookie: owner });
  assert.equal(r.json.mode, 'full'); assert.equal(r.json.banner, '');
  assert.equal((await req(on.base, 'POST', '/api/public/join', { body: { name: 'Sam', partySize: 2 } })).status, 200);
});

test('a system with only WATCHKEEL_LINK_KEY sends that key', async () => {
  const s = await start({ WATCHKEEL_URL: wkBase, WATCHKEEL_LICENSE_PUBKEY: PUB, WATCHKEEL_LINK_KEY: 'link-key-0123456789abcdef' });
  for (let i = 0; i < 40 && !fake.keys.includes('Bearer link-key-0123456789abcdef'); i++) await new Promise((r) => setTimeout(r, 150));
  assert.ok(fake.keys.includes('Bearer link-key-0123456789abcdef'));
  await stop(s);
});
