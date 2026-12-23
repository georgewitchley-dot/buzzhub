// Adding a business's existing customers in bulk (custimport.js).  Run: npm test (in server/)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-import-'));
let proc; let base; let owner;
const req = async (method, p, { body, cookie } = {}) => {
  const res = await fetch(base + p, { method, headers: { 'X-BuzzHub': '1', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
};
const load = (rows, dryRun, cookie = owner) => req('POST', '/api/staff/customers/import', { cookie, body: { rows, ...(dryRun ? { dryRun: true } : {}) } });
const kinds = (r) => r.json.results.map((x) => x.status + (x.match ? `:${x.match}` : ''));
const sql = (q, ...a) => {
  const file = fs.readdirSync(dataDir, { recursive: true }).map(String).find((f) => f.endsWith('.db'));
  const d = new Database(path.join(dataDir, file), { readonly: true });
  try { return d.prepare(q).all(...a); } finally { d.close(); }
};

before(async () => {
  const port = 20000 + Math.floor(Math.random() * 20000); base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env: { ...process.env, NODE_ENV: 'test', DATA_DIR: dataDir, PORT: String(port), SETUP_CODE: '135790', WATCHKEEL_LINK_KEY: '' }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  const s = await req('POST', '/api/setup', { body: { setupCode: '135790', businessName: 'Test Grill', businessType: 'restaurant', ownerName: 'Pat Owner', pin: '482916', seed: true } });
  assert.equal(s.status, 200); owner = s.cookie;
});
after(() => proc.kill());

const list = [
  { name: 'Ann Sample', email: 'Ann@Sample.example', phone: '(717) 555-0101', birthday: '03-14', notes: 'Window seat', marketing: true },
  { name: 'Pat Example', email: 'pat@example.example', phone: '717-555-0102' },
  { name: 'Same Phone', email: 'other@example.example', phone: '+1 717 555 0102' },
  { name: 'Ann Again', email: 'ann@sample.example' },
  { name: 'No Email', phone: '717-555-0109' },
  { name: 'Bad Email', email: 'not-an-email' },
  { name: '', email: 'noname@example.example' },
  { name: 'Bad Yes', email: 'badyes@example.example', marketing: 'yes' },
  null,
];
const want = ['new', 'new', 'there:phone', 'there:email', 'bad', 'bad', 'bad', 'bad', 'bad'];

test('managers only, and a batch has a limit', async () => {
  assert.equal((await load([list[0]], true, '')).status, 401);
  const u = await req('POST', '/api/staff/users', { cookie: owner, body: { name: 'Sam Server', role: 'staff', pin: '736251' } });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  const s = await req('POST', '/api/auth/login', { body: { pin: '736251' } });
  assert.equal(s.status, 200, JSON.stringify(s.json));
  assert.equal((await load([list[0]], true, s.cookie)).status, 403);
  assert.equal((await load([])).status, 400);
  assert.equal((await load(Array(201).fill(list[0]))).status, 400);
  assert.equal(sql('SELECT COUNT(*) n FROM customers')[0].n, 0);
});

test('a dry run says what would happen and adds nobody', async () => {
  const r = await load(list, true);
  assert.equal(r.status, 200); assert.deepEqual(kinds(r), want);
  assert.deepEqual([r.json.added, r.json.there, r.json.bad], [2, 2, 5]);
  assert.equal(sql('SELECT COUNT(*) n FROM customers')[0].n, 0);
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action = 'customer.import'")[0].n, 0);
});

test('the real run adds once, changes nobody, and leaves offers off unless the row says yes', async () => {
  assert.deepEqual(kinds(await load(list)), want);
  const again = await load([{ ...list[0], name: 'Changed Name', notes: 'changed', marketing: false }, ...list.slice(1)]);
  assert.equal(again.json.added, 0);
  assert.deepEqual(sql('SELECT name, email, phone, birthday, notes, marketing_opt_in m, pw_hash, last_login_at l FROM customers ORDER BY id'), [
    { name: 'Ann Sample', email: 'ann@sample.example', phone: '(717) 555-0101', birthday: '03-14', notes: 'Window seat', m: 1, pw_hash: '!', l: null },
    { name: 'Pat Example', email: 'pat@example.example', phone: '717-555-0102', birthday: null, notes: null, m: 0, pw_hash: '!', l: null },
  ]);
  const log = sql("SELECT detail FROM audit WHERE action = 'customer.import' ORDER BY id").map((x) => x.detail);
  assert.deepEqual(log, ['2 added, 2 already here, 5 not used', '0 added, 4 already here, 5 not used']);
  assert.equal(sql('SELECT COUNT(*) n FROM rewards')[0].n, 0);
});

test('nobody can sign in as an added customer; making an account starts clean', async () => {
  for (const password of ['!', 'long-enough-pass-1']) assert.equal((await req('POST', '/api/c/login', { body: { email: 'ann@sample.example', password } })).status, 401);
  const r = await req('POST', '/api/c/register', { body: { name: 'Ann S', email: 'ann@sample.example', password: 'long-enough-pass-1' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.customer.name, r.json.customer.phone], ['Ann S', null]); // the list's phone is never shown to whoever typed the email
  assert.equal((await req('GET', '/api/c/profile', { cookie: r.cookie })).json.birthday, null);
  assert.equal(sql("SELECT marketing_opt_in m FROM customers WHERE email = 'ann@sample.example'")[0].m, 0);
  assert.equal(sql('SELECT COUNT(*) n FROM customers')[0].n, 2);
  assert.equal((await req('POST', '/api/c/register', { body: { name: 'Someone', email: 'ann@sample.example', password: 'long-enough-pass-2' } })).status, 409);
});

test('an added customer with history here is not handed to whoever types the email', async () => {
  const file = fs.readdirSync(dataDir, { recursive: true }).map(String).find((f) => f.endsWith('.db'));
  const d = new Database(path.join(dataDir, file)); d.pragma('busy_timeout = 5000');
  d.prepare("INSERT INTO rewards (customer_id, title, code) SELECT id, 'Free coffee', 'TESTCODE' FROM customers WHERE email = 'pat@example.example'").run(); d.close();
  const r = await req('POST', '/api/c/register', { body: { name: 'Stranger', email: 'pat@example.example', password: 'long-enough-pass-1' } });
  assert.equal(r.status, 409); assert.match(r.json.error, /ask our team/);
  assert.equal(sql("SELECT pw_hash p FROM customers WHERE email = 'pat@example.example'")[0].p, '!');
});
