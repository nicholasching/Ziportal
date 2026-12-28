import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DisplayJob } from '../src/desktop/contract.js';
import { latestChecks } from '../src/ui/latest-checks.js';

function job(id: string, status: DisplayJob['status'], updatedAt: number, createdAt = updatedAt): DisplayJob {
  return {
    id,
    checkId: id,
    snapshotId: 'snapshot',
    target: { platform: 'any' },
    status,
    createdAt,
    updatedAt,
    attemptCount: status === 'pending' && updatedAt === createdAt ? 0 : 1,
    maxAttempts: 3,
  };
}

const ids = (jobs: DisplayJob[]) => jobs.map((job) => job.id);

test('running checks and recent transitions surface from the whole history without reordering Activity', () => {
  const waiting = Array.from({ length: 196 }, (_, i) => job('waiting-' + i, 'pending', 100));
  const history = Object.freeze([
    ...waiting,
    job('finished', 'passed', 140, 5),
    job('failure', 'failed', 170, 4),
    job('retry', 'pending', 180, 3),
    job('active', 'running', 80, 2),
  ]);
  assert.deepEqual(ids(latestChecks(history)), ['active', 'failure', 'retry', 'finished']);
  assert.equal(history[0], waiting[0]);
  assert.equal(history.at(-1)?.id, 'active');
});

test('a busy queue leaves room for a recent completion but not a stale one', () => {
  const busy = Array.from({ length: 6 }, (_, i) => job('active-' + i, 'running', 110 + i, 100));
  const stale = job('old', 'passed', 90);
  const result = job('interrupted', 'exhausted', 105, 80);
  assert.deepEqual(ids(latestChecks([...busy, stale])), ['active-5', 'active-4', 'active-3', 'active-2']);
  assert.deepEqual(ids(latestChecks([...busy, result, stale])), [
    'active-5',
    'active-4',
    'active-3',
    'interrupted',
  ]);
});

test('a newly queued batch follows FIFO for tied submissions and gives way as work progresses', () => {
  const batch = Array.from({ length: 20 }, (_, i) => job('queued-' + i, 'pending', 100));
  const old = Array.from({ length: 20 }, (_, i) => job('old-' + i, 'passed', i));
  assert.deepEqual(latestChecks([...batch, ...old]), batch.slice(-4).reverse());
  const first = job('queued-19', 'running', 110, 100);
  const second = job('queued-18', 'passed', 130, 100);
  assert.deepEqual(latestChecks([...batch.slice(0, 18), second, first, ...old]), [
    first,
    second,
    batch[17],
    batch[16],
  ]);
  assert.deepEqual(latestChecks([]), []);
  assert.deepEqual(latestChecks([second]), [second]);
});

test('one or two runners never crowd out the queue or its latest completed result', () => {
  const waiting = Array.from({ length: 16 }, (_, i) => job('queued-' + i, 'pending', 100 - i));
  const completed = Array.from({ length: 4 }, (_, i) => job('passed-' + i, 'passed', 130 - i, 60));
  const running = job('running', 'running', 150, 70);
  const history = [running, ...waiting, ...completed];
  assert.deepEqual(ids(latestChecks(history)), ['running', 'passed-0', 'queued-15', 'passed-1']);
  waiting[5].queueHead = true;
  assert.deepEqual(ids(latestChecks(history)), ['running', 'passed-0', 'queued-5', 'passed-1']);
  const parallel = [job('other', 'running', 140, 65), ...history];
  assert.deepEqual(ids(latestChecks(parallel)), ['running', 'other', 'passed-0', 'queued-5']);
  assert.deepEqual(ids(latestChecks(parallel, 'passed-3', 0)), [
    'passed-3',
    'running',
    'passed-0',
    'queued-5',
  ]);
});

test('a large live plan reserves space for each state and keeps earlier results from that plan', () => {
  const runners = Array.from({ length: 5 }, (_, i) => job('run-' + i, 'running', 200 + i, 100));
  const latest = { ...job('failed', 'failed', 99), planId: 'plan' };
  const waiting = { ...job('waiting', 'pending', 100), planId: 'plan' };
  assert.deepEqual(ids(latestChecks([waiting, ...runners, latest])), ['run-4', 'run-3', 'failed', 'waiting']);
});

test('an expanded card keeps its position through status changes and resumes ranking when closed', () => {
  const batch = Array.from({ length: 5 }, (_, i) => job('check-' + i, 'pending', 100));
  const selected = batch[2].id;
  const running = job(selected, 'running', 130, 100);
  const active = latestChecks(batch.with(2, running), selected, 2);
  assert.deepEqual(active, [batch[4], batch[3], running, batch[1]]);
  const finished = job(selected, 'passed', 150, 100);
  const newer = Array.from({ length: 4 }, (_, i) => job('new-' + i, 'passed', 200));
  const history = [...newer, finished, ...batch.slice(3)];
  assert.deepEqual(latestChecks(history, selected, 2), [newer[0], batch[4], finished, newer[1]]);
  assert.deepEqual(latestChecks(history), [newer[0], batch[4], newer[1], newer[2]]);
  assert.deepEqual(latestChecks(newer, selected, 2), newer);
});

test('a recent retirement stays visible alongside the newest result, runner and next job', () => {
  const history = [
    job('running', 'running', 145, 80),
    job('waiting', 'pending', 70),
    job('retired', 'superseded', 140),
    ...Array.from({ length: 5 }, (_, i) => job('done-' + i, 'passed', 120 - i, 80)),
  ];
  assert.deepEqual(ids(latestChecks(history)), ['running', 'done-0', 'waiting', 'retired']);
});
