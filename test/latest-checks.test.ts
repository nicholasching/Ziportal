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
  assert.deepEqual(ids(latestChecks(history)), ['active', 'retry', 'failure', 'finished']);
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

test('a newly queued batch stays visible with stable ties and gives way as work progresses', () => {
  const batch = Array.from({ length: 20 }, (_, i) => job('queued-' + i, 'pending', 100));
  const old = Array.from({ length: 20 }, (_, i) => job('old-' + i, 'passed', i));
  assert.deepEqual(latestChecks([...batch, ...old]), batch.slice(0, 4));
  const first = job('queued-19', 'running', 110, 100);
  const second = job('queued-18', 'passed', 130, 100);
  assert.deepEqual(latestChecks([...batch.slice(0, 18), second, first, ...old]), [
    first,
    second,
    batch[0],
    batch[1],
  ]);
  assert.deepEqual(latestChecks([]), []);
  assert.deepEqual(latestChecks([second]), [second]);
});

test('an expanded card keeps its position through status changes and resumes ranking when closed', () => {
  const batch = Array.from({ length: 5 }, (_, i) => job('check-' + i, 'pending', 100));
  const selected = batch[2].id;
  const running = job(selected, 'running', 130, 100);
  const active = latestChecks(batch.with(2, running), selected, 2);
  assert.deepEqual(active, [batch[0], batch[1], running, batch[3]]);
  const finished = job(selected, 'passed', 150, 100);
  const newer = Array.from({ length: 4 }, (_, i) => job('new-' + i, 'passed', 200));
  const history = [...newer, finished, ...batch.slice(3)];
  assert.deepEqual(latestChecks(history, selected, 2), [newer[0], newer[1], finished, newer[2]]);
  assert.deepEqual(latestChecks(history), newer);
  assert.deepEqual(latestChecks(newer, selected, 2), newer);
});
