// The test-only payment server address (fakeproviders.js) must never be used outside a test run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { refusal } from '../src/fakeproviders.js';

test('test payment server address is refused outside tests', () => {
  const keep = { ...process.env };
  try {
    for (const k of Object.keys(process.env)) if (k.startsWith('RAILWAY_')) delete process.env[k];
    delete process.env.NODE_ENV; delete process.env.APP_ENV; delete process.env.BUZZHUB_TEST_PROVIDERS;
    const local = 'http://127.0.0.1:8129';
    assert.equal(refusal(true, local), 'BUZZHUB_TEST_PROVIDERS=1 is not set');
    process.env.BUZZHUB_TEST_PROVIDERS = '1';
    assert.equal(refusal(true, local), '');
    assert.equal(refusal(true, 'http://localhost:9000/v1'), '');
    for (const u of ['https://evil.example.com', 'http://127.0.0.1.example.com', 'http://10.0.0.5:8129', 'ftp://127.0.0.1']) assert.equal(refusal(true, u), 'it must be on localhost or 127.0.0.1', u);
    assert.equal(refusal(true, '127.0.0.1:8129'), 'it is not a web address');
    assert.equal(refusal(false, local), 'the provider is not in test (sandbox) mode');
    process.env.NODE_ENV = 'production';
    assert.equal(refusal(true, local), 'this is a production server');
    delete process.env.NODE_ENV;
    process.env.RAILWAY_PROJECT_ID = 'x';
    assert.equal(refusal(true, local), 'this server runs on Railway');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});
