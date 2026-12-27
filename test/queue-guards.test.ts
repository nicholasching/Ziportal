import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DeviceBudget } from '../src/queue/device.js';
import {
  fixture,
  hasActiveReservation,
  ProtocolError,
  Queue,
  Worker,
  type Assignment,
  type Submission,
  type WorkerClient,
} from '../src/queue/index.js';

const project = 'alpha',
  sibling = 'bravo';
const sample = () => ({ cpu: 8, totalMb: 8192, freeMb: 8192, load: 0 });
const power = () => ({ plugged: true });
const task = (projectId: string): Submission => ({
  projectId,
  checkId: 'fixture.pass',
  snapshotId: 'sample',
  target: { platform: 'any' },
});
const assignment: Assignment = {
  projectId: project,
  checkId: 'fixture.pass',
  jobId: 'job',
  attemptId: 'first',
  snapshotId: 'sample',
  leaseMs: 1000,
  leaseUntil: 1000,
  resources: { cpu: 1, memoryMb: 256 },
};

test('reservation guards allow an unused home, distinguish projects and keep sleeping checks protected', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.equal(hasActiveReservation(db, project), false);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='queue_slots'").get(), undefined);
  const budget = new DeviceBudget(db, 'worker');
  assert.equal(budget.reserve(assignment, { cpu: 4, memoryMb: 2048 }, 0), true);
  assert.equal(hasActiveReservation(db, project), true);
  assert.equal(hasActiveReservation(db, sibling), false);
  budget.release(assignment);
  assert.equal(hasActiveReservation(db, project), false);
  const legacy = (resources: object, expiry: number) =>
    db
      .prepare('INSERT OR REPLACE INTO queue_slots VALUES(?,?,?,?)')
      .run('old', 'worker', JSON.stringify({ cpu: 1, memoryMb: 256, ...resources }), expiry);
  legacy({}, Date.now() + 60_000);
  assert.equal(hasActiveReservation(db, project), true);
  assert.equal(hasActiveReservation(db, sibling), true);
  legacy({}, 0);
  assert.equal(hasActiveReservation(db, project), false);
  legacy({ ownerPid: process.pid }, 0);
  assert.equal(hasActiveReservation(db, sibling), true);
  const exited = spawnSync(process.execPath, ['--eval', 'process.exit(0)']);
  assert.equal(exited.status, 0);
  legacy({ ownerPid: exited.pid }, 0);
  const changes = () => db.prepare('SELECT total_changes() AS n').get()!.n;
  const before = changes();
  assert.equal(hasActiveReservation(db, project), false);
  assert.equal(hasActiveReservation(db, sibling), false);
  assert.equal(changes(), before);
});

test('a companion that loses a project between sampling and reservation cannot start it or reclaim its fixtures', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-guard-'));
  const db = new DatabaseSync(join(root, 'companion.sqlite')),
    other = new DatabaseSync(join(root, 'companion.sqlite'));
  const authority = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    other.close();
    authority.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec("CREATE TABLE enabled (project TEXT PRIMARY KEY); INSERT INTO enabled VALUES ('alpha'),('bravo')");
  const queue = new Queue(authority);
  const owner = queue.localWorker('device', [project, sibling]);
  let locked = false,
    samples = 0,
    starts = 0;
  const client: WorkerClient = {
    ...owner,
    get projectIds() {
      if (db.isTransaction) locked = true;
      return db
        .prepare('SELECT project FROM enabled ORDER BY project')
        .all()
        .map((row) => String(row.project));
    },
  };
  const approval = { projectId: project, checkId: 'suite.check', policyVersion: 1 };
  const active = queue.submit({ ...task(project), ...approval });
  const waiting = queue.submit(task(project));
  const allowed = queue.submit(task(sibling));
  const worker = new Worker(client, {
    db,
    power,
    trusted: [approval],
    sample: () => {
      if (++samples === 2) {
        other.exec('BEGIN IMMEDIATE');
        assert.equal(hasActiveReservation(other, project), false);
        other.prepare('DELETE FROM enabled WHERE project=?').run(project);
        other.exec('COMMIT');
      }
      return sample();
    },
    runner: async () => {
      starts++;
      return fixture('fixture.pass');
    },
  });
  assert.equal(await worker.tick(), null);
  assert.equal(locked, true);
  assert.equal(starts, 0);
  assert.equal(queue.attempts(project, active.id)[0].status, 'interrupted');
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(queue.result(sibling, allowed.id)?.status, 'passed');
  assert.equal(queue.inspect(project, waiting.id)?.attemptCount, 0);
});

test('a retired outbox receipt cannot block a sibling and a temporary failure remains durable', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new Queue(db);
  const owner = queue.localWorker('device', [project, sibling]);
  const first = queue.submit(task(project));
  const next = queue.submit(task(sibling));
  const opts = { db, sample, power };
  const lost = new Worker(
    {
      ...owner,
      complete: async (lease, result) => {
        assert.equal(await owner.complete(lease, result), 'accepted');
        throw new Error('Lost reply');
      },
    },
    opts,
  );
  await assert.rejects(lost.tick(), /Lost reply/);
  assert.equal(queue.result(project, first.id)?.status, 'passed');
  queue.retire(project);
  const saved = () =>
    db
      .prepare("SELECT json_extract(lease,'$.projectId') AS project FROM queue_outbox ORDER BY rowid")
      .all()
      .map((row) => String(row.project));
  assert.deepEqual(saved(), [project]);
  const reconnecting = new Worker(
    {
      ...owner,
      complete: async (lease, result) => {
        if (lease.projectId === sibling) throw new ProtocolError('Temporary failure', 503);
        return owner.complete(lease, result);
      },
    },
    opts,
  );
  await assert.rejects(reconnecting.tick(), /Temporary failure/);
  assert.deepEqual(saved(), [sibling]);
  assert.equal(await new Worker(owner, opts).tick(), 'accepted');
  assert.deepEqual(saved(), []);
  assert.equal(queue.result(sibling, next.id)?.status, 'passed');
  assert.equal(queue.inspect(sibling, next.id)?.attemptCount, 1);
});

test('an asynchronous operation losing its scope reports retirement instead of invalidating sibling access', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new Queue(db);
  const gate = Promise.withResolvers<void>();
  const grant = queue.pair(queue.issuePairing([project, sibling]).code, 'Device');
  const client = queue.authenticate(grant.token, async ({ projectId }) => {
    await gate.promise;
    if (projectId === project) throw new ProtocolError('Access changed', 403);
    return projectId;
  });
  const inFlight = client.request(project, 'catalog');
  queue.retire(project);
  gate.resolve();
  await assert.rejects(inFlight, (error: unknown) => error instanceof ProtocolError && error.status === 410);
  assert.equal(await client.request(sibling, 'catalog'), sibling);
});
