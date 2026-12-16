// Autopilot switches are kept and respected by scheduled runs. In-process, on a temporary data folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-autopilot-'));
const { db, runIn } = await import('../src/db.js');
const { every, runJob, jobList, feedList } = await import('../src/autopilot.js');

test('a switched-off job skips scheduled runs; run now still runs it; changes go in the feed', async () => {
  let runs = 0;
  const t = every('auto-vip', 3_600_000, () => runIn('main', () => { runs++; db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('autopilot_test', ?)").run(String(runs)); }));
  clearInterval(t);
  await runJob('auto-vip');
  assert.equal(runs, 1);
  let j = jobList().find((x) => x.key === 'auto-vip');
  assert.ok(j.lastRun && j.lastOk); assert.equal(j.enabled, true);
  assert.equal(feedList()[0].text, 'Spot VIPs made updates');

  runIn('main', () => db.prepare("INSERT INTO autopilot_jobs (key, enabled) VALUES ('auto-vip', 0) ON CONFLICT (key) DO UPDATE SET enabled = 0").run());
  await runJob('auto-vip');
  assert.equal(runs, 1, 'a switched-off job must not run on its schedule');
  assert.equal(jobList().find((x) => x.key === 'auto-vip').enabled, false);
  await runJob('auto-vip', true);
  assert.equal(runs, 2, 'run now runs it anyway');
});

test('a failing job counts its streak and keeps the error short', async () => {
  const t = every('tab sweep', 3_600_000, () => { throw new Error('boom\nSQL: SELECT secret'); });
  clearInterval(t);
  for (let i = 0; i < 3; i++) await runJob('tab-close');
  const j = jobList().find((x) => x.key === 'tab-close');
  assert.equal(j.streak, 3); assert.equal(j.lastErr, 'boom'); assert.equal(j.lastOk, null);
});

test('unlisted jobs are refused', () => {
  assert.throws(() => every('not a real job', 1000, () => {}), /not listed/);
});
