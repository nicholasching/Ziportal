import assert from 'node:assert/strict';
import test from 'node:test';
import type { DisplayJob } from '../src/desktop/contract.js';
import type { Attempt } from '../src/queue/types.js';
import { connectors, groupJobs, runTitle, timeline, traceReader } from '../src/ui/timeline.js';

function check(index: number, status: DisplayJob['status'] = 'passed'): DisplayJob {
  return {
    id: 'job-' + index,
    planId: 'plan',
    milestone: 'full',
    snapshotId: 'snapshot',
    checkId: 'suite.' + Math.floor(index / 2),
    target: { platform: index % 2 ? 'macos' : 'windows' },
    status,
    createdAt: 100,
    updatedAt: 200 + index,
    attemptCount: status === 'pending' ? 0 : 1,
    maxAttempts: 3,
  };
}

function attempt(job: DisplayJob): Attempt {
  const mac = job.target.platform === 'macos';
  return {
    id: 'attempt-' + job.id,
    jobId: job.id,
    workerId: mac ? 'device-a' : 'device-b',
    status: job.status === 'running' ? 'running' : 'completed',
    startedAt: 150,
    endedAt: job.status === 'running' ? undefined : job.updatedAt,
    leaseUntil: 1000,
    environment: { platform: mac ? 'macos' : 'windows', arch: mac ? 'arm64' : 'x64' },
  };
}

test('all 20 checks stay in the selected plan across platforms, retries and focus changes', async () => {
  const jobs = Array.from({ length: 20 }, (_, i) =>
    check(i, i < 14 ? 'passed' : i === 14 ? 'failed' : i < 17 ? 'running' : 'pending'),
  );
  jobs[0].attemptCount = 2;
  jobs[17].attemptCount = 1;
  const history = jobs.toReversed();
  assert.deepEqual(groupJobs(history), jobs);
  history.unshift({ ...check(99), planId: 'other' });
  for (const focus of ['job-0', 'job-10', 'job-19']) assert.deepEqual(groupJobs(history, focus), jobs);
  assert.equal(runTitle(jobs[0]), 'Full · Verification plan');
  assert.equal(runTitle({ ...jobs[0], milestone: undefined }), 'Verification plan');
  assert.equal(runTitle({ ...jobs[0], planId: undefined }), 'Snapshot checks');

  const attempts = jobs.slice(0, 17).map(attempt);
  attempts.push({ ...attempt(jobs[0]), id: 'retry', status: 'interrupted', startedAt: 110, endedAt: 120 });
  attempts.push({ ...attempt(jobs[17]), status: 'expired' });
  const batches: string[][] = [];
  const read = traceReader(async (ids) => {
    batches.push(ids);
    return attempts.filter((a) => ids.includes(a.jobId));
  });
  const run = timeline(jobs, await read(jobs), 300);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [8, 8, 2],
  );
  assert.deepEqual(
    batches.flat(),
    jobs.slice(0, 18).map((job) => job.id),
  );
  assert.deepEqual(
    [run.complete, run.progress, run.errors, run.waiting, run.devices, run.retries],
    [15, 75, 1, 3, 2, 1],
  );
  assert.equal(run.rows.length, 22);
  assert.deepEqual(
    run.rows.slice(0, 2).map((row) => row.status),
    ['interrupted', 'passed'],
  );
  assert.deepEqual(
    run.rows.slice(-4).map((row) => row.status),
    ['expired', 'pending', 'pending', 'pending'],
  );
  assert.ok(connectors(run.rows).some((wire) => wire.index === 21));
});

test('trace reads serialize refreshes, skip unstarted checks and reuse unchanged histories', async () => {
  const jobs = Array.from({ length: 20 }, (_, i) => check(i));
  const batches: string[][] = [];
  let active = 0;
  const read = traceReader(async (ids) => {
    assert.equal(active++, 0);
    batches.push(ids);
    await Promise.resolve();
    active--;
    return jobs.filter((job) => ids.includes(job.id)).map(attempt);
  });
  assert.deepEqual(await read([check(22, 'pending')]), []);
  const changed = jobs.with(12, { ...jobs[12], updatedAt: 400 });
  const [first, second] = await Promise.all([read(jobs), read(changed)]);
  assert.equal(first.length, 20);
  assert.deepEqual(second, first);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [8, 8, 4, 1],
  );
  assert.deepEqual(batches.at(-1), [jobs[12].id]);
});

test('a partial batch failure can be retried and the final visible check keeps the plan active', async () => {
  const jobs = Array.from({ length: 200 }, (_, i) => check(i, i === 199 ? 'running' : 'passed'));
  let calls = 0;
  const read = traceReader(async (ids) => {
    if (++calls === 2) throw new Error('offline');
    return jobs.filter((job) => ids.includes(job.id)).map(attempt);
  });
  await assert.rejects(read(jobs), /offline/);
  const group = groupJobs(jobs.toReversed(), jobs[0].id);
  const run = timeline(group, await read(group), 400);
  assert.equal(calls, 26);
  assert.equal(run.rows.length, 200);
  assert.equal(run.complete, 199);
  assert.equal(run.active, true);
  assert.equal(run.progress, 99);
});
