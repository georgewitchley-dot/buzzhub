// Autopilot switches are kept and respected by scheduled runs. In-process, on a temporary data folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-autopilot-'));
const { db, runIn, createLocationDb, forEachLocation, currentSlug } = await import('../src/db.js');
const { every, runJob, jobList, feedList, JOBS, isAccountJob, accountJobOn, accountJobs, moveGlobalPauses } = await import('../src/autopilot.js');

test('a switched-off job skips scheduled runs; run now still runs it; changes go in the feed', async () => {
  let runs = 0;
  const t = every('device-cleanup', 3_600_000, () => runIn('main', () => { runs++; db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('autopilot_test', ?)").run(String(runs)); }));
  clearInterval(t);
  await runJob('device-cleanup');
  assert.equal(runs, 1);
  let j = jobList().find((x) => x.key === 'device-cleanup');
  assert.ok(j.lastRun && j.lastOk); assert.equal(j.enabled, true); assert.equal(j.scope, 'platform'); assert.ok(!('accountsOff' in j));
  assert.equal(feedList()[0].text, 'Clear unapproved devices made updates');

  runIn('main', () => db.prepare("INSERT INTO autopilot_jobs (key, enabled) VALUES ('device-cleanup', 0) ON CONFLICT (key) DO UPDATE SET enabled = 0").run());
  await runJob('device-cleanup');
  assert.equal(runs, 1, 'a switched-off job must not run on its schedule');
  assert.equal(jobList().find((x) => x.key === 'device-cleanup').enabled, false);
  await runJob('device-cleanup', true);
  assert.equal(runs, 2, 'run now runs it anyway');
});

test('every job is either a platform job or an account job', () => {
  for (const m of JOBS) assert.ok(['platform', 'account'].includes(m.scope), m.key);
  assert.deepEqual(JOBS.filter((m) => m.scope === 'platform').map((m) => m.key), ['device-cleanup']);
  for (const k of ['booking-reminders', 'certificates-and-catering', 'punch-photo-cleanup', 'plate-photo-cleanup', 'push-cleanup', 'owner-reminders']) assert.ok(isAccountJob(k), k);
  assert.equal(isAccountJob('device-cleanup'), false);
  assert.equal(isAccountJob('no-such-job'), false);
});

test('a location that turned an account job off is skipped; other locations still run it', async () => {
  runIn('main', () => createLocationDb('second', 'Second'));
  const seen = [];
  const t = every('auto-vip', 3_600_000, () => forEachLocation(() => { seen.push(currentSlug()); }));
  clearInterval(t);
  await runJob('auto-vip');
  assert.deepEqual(seen, ['main', 'second']);
  runIn('second', () => db.prepare("INSERT INTO autopilot_account_jobs (key, enabled) VALUES ('auto-vip', 0)").run());
  assert.equal(runIn('second', () => accountJobOn('auto-vip')), false);
  assert.equal(runIn('main', () => accountJobOn('auto-vip')), true);
  assert.equal(runIn('second', () => accountJobs().find((j) => j.key === 'auto-vip').enabled), false);
  assert.ok(runIn('second', () => accountJobs().every((j) => isAccountJob(j.key))));
  seen.length = 0;
  await runJob('auto-vip');
  assert.deepEqual(seen, ['main'], 'the location that turned it off is left out');
  const j = jobList().find((x) => x.key === 'auto-vip');
  assert.equal(j.scope, 'account'); assert.equal(j.accountsOff, 1); assert.equal(j.enabled, true);
  // a global switch row (from before accounts had their own) does not stop an account job
  runIn('main', () => db.prepare("INSERT INTO autopilot_jobs (key, enabled) VALUES ('auto-vip', 0) ON CONFLICT (key) DO UPDATE SET enabled = 0").run());
  seen.length = 0;
  await runJob('auto-vip');
  assert.deepEqual(seen, ['main']);
  runIn('main', () => db.prepare("UPDATE autopilot_jobs SET enabled = 1 WHERE key = 'auto-vip'").run());
});

test('an account job paused for everyone becomes off in each existing location, once', () => {
  runIn('main', () => db.prepare("INSERT INTO autopilot_jobs (key, enabled) VALUES ('check-backs', 0) ON CONFLICT (key) DO UPDATE SET enabled = 0").run());
  // already set by its owner: kept as it is
  runIn('second', () => db.prepare("INSERT INTO autopilot_account_jobs (key, enabled) VALUES ('check-backs', 1)").run());
  assert.equal(moveGlobalPauses(), 1);
  assert.equal(runIn('main', () => accountJobOn('check-backs')), false);
  assert.equal(runIn('second', () => accountJobOn('check-backs')), true);
  assert.equal(runIn('main', () => db.prepare("SELECT enabled FROM autopilot_jobs WHERE key = 'check-backs'").get().enabled), 1, 'global pause cleared');
  assert.equal(moveGlobalPauses(), 0, 'nothing left to move');
  // a platform job's pause stays where it is
  assert.equal(runIn('main', () => db.prepare("SELECT enabled FROM autopilot_jobs WHERE key = 'device-cleanup'").get().enabled), 0);
  // a location added later starts with everything on
  runIn('main', () => createLocationDb('third', 'Third'));
  assert.equal(runIn('third', () => accountJobOn('check-backs')), true);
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
