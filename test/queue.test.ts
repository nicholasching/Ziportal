import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Queue, fixture, type Capabilities, type Submission } from '../src/queue/index.js';

const project = 'alpha';
const other = 'bravo';
const pass: Submission = {
  projectId: project,
  checkId: 'fixture.pass',
  snapshotId: 'v1',
  target: { platform: 'any' },
};
const mac: Capabilities = { platform: 'macos', arch: 'arm64', capacity: { cpu: 4, memoryMb: 2048 } };

function coordinator(options: { maxAttempts?: number; leaseMs?: number } = {}) {
  const db = new DatabaseSync(':memory:');
  let now = 1000;
  const queue = new Queue(db, { now: () => now, ...options });
  return {
    queue,
    db,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('submission and dispatch compose with a caller transaction, stable deduplication and fresh checks', () => {
  const { queue, db } = coordinator();
  db.exec('BEGIN IMMEDIATE');
  queue.submit(pass);
  db.exec('ROLLBACK');
  assert.deepEqual(queue.list(project), []);

  const target = { ...pass.target, runtimes: ['node', 'npm'] };
  const original = queue.submit({ ...pass, dedupeKey: 'checkpoint', target });
  const repeated = queue.submit({
    ...pass,
    dedupeKey: 'checkpoint',
    target: { ...target, runtimes: ['npm', 'node'] },
  });
  assert.equal(repeated.id, original.id);
  assert.notEqual(queue.submit({ ...pass, dedupeKey: 'checkpoint', target, clean: true }).id, original.id);
  assert.notEqual(
    queue.submit({ ...pass, dedupeKey: 'checkpoint', target, snapshotId: 'v2' }).id,
    original.id,
  );
  assert.notEqual(
    queue.submit({ ...pass, dedupeKey: 'checkpoint', target, projectId: other }).id,
    original.id,
  );
  assert.notEqual(queue.submit(pass).id, queue.submit(pass).id);
  assert.throws(() => queue.submit({ ...pass, checkId: 'run an unknown shell command' }));
  assert.throws(() => queue.submit({ ...pass, checkId: 'custom' }), /policy version/);
  assert.throws(() => queue.submit({ ...pass, origin: { hostId: 'agent', threadId: 'unknown' } }));
  assert.throws(() => fixture('custom'), /Unknown fixture/);
});

test('pending jobs ignore sleeping devices, mismatches, project boundaries and expired registrations', async () => {
  const { queue, db, advance } = coordinator();
  const target = {
    platform: 'windows' as const,
    workerId: 'preferred',
    arch: 'x64',
    runtimes: ['node'],
    desktop: true,
    toolchain: 'v1',
  };
  const job = queue.submit({ ...pass, target });
  const pc: Capabilities = {
    ...mac,
    platform: 'windows',
    arch: 'x64',
    desktop: true,
    runtimes: ['npm', 'node'],
    toolchain: 'v1',
  };
  const preferred = queue.localWorker('preferred', [project]);
  assert.equal(await queue.localWorker('different', [project]).claim(pc), null);
  assert.equal(await queue.localWorker('preferred', [other]).claim(pc), null);
  for (const mismatch of [
    { platform: 'macos' as const },
    { arch: 'arm64' },
    { desktop: false },
    { runtimes: [] },
    { toolchain: 'v2' },
    { unavailable: 'Testing off' },
  ]) {
    assert.equal(await preferred.claim({ ...pc, ...mismatch }), null);
  }
  assert.equal(queue.inspect(project, job.id)?.attemptCount, 0);
  assert.equal(queue.inspect(project, job.id)?.status, 'pending');
  queue.snooze(project, preferred.workerId, 'manual');
  assert.equal(await preferred.claim(pc), null);
  const restarted = new Queue(db, { now: () => 2000 });
  const worker = restarted.localWorker(preferred.workerId, [project]);
  assert.equal(await worker.claim(pc), null);
  restarted.resume(project, worker.workerId);
  const assigned = await worker.claim(pc);
  assert.equal(assigned?.jobId, job.id);
  assert.equal(restarted.workers(project).find((w) => w.id === 'preferred')?.online, true);
  advance(31_000);
  assert.equal(queue.workers(project).find((w) => w.id === 'preferred')?.online, false);
});

test('worker admission shares CPU, memory and exclusive resources across projects and skips blocked work', async () => {
  const { queue } = coordinator();
  const client = queue.localWorker('device', [project, other]);
  const resource = { cpu: 2, memoryMb: 1024, exclusive: ['desktop'] };
  const first = queue.submit({ ...pass, resources: resource });
  const blocked = queue.submit({ ...pass, projectId: other, resources: resource });
  const light = queue.submit({ ...pass, projectId: other, resources: { cpu: 2, memoryMb: 512 } });
  const another = queue.submit(pass);
  const a = await client.claim(mac);
  assert.equal(a?.jobId, first.id);
  const b = await client.claim(mac);
  assert.equal(b?.jobId, light.id);
  assert.equal(await client.claim(mac), null);
  assert.equal(await client.claim({ ...mac, capacity: { cpu: 8, memoryMb: 1537 } }), null);
  assert.equal((await client.claim({ ...mac, capacity: { cpu: 8, memoryMb: 4096 } }))?.jobId, another.id);
  assert.equal(await client.complete(a!, fixture('fixture.pass')), 'accepted');
  assert.equal((await client.claim({ ...mac, capacity: { cpu: 8, memoryMb: 4096 } }))?.jobId, blocked.id);
});

test('trusted custom checks pin project, check and policy, and only the enrolled project sees the projection', async () => {
  const { queue } = coordinator();
  const client = queue.localWorker('device', [project, other]);
  const grant = { projectId: project, checkId: 'check.unit', policyVersion: 3 };
  const task = queue.submit({ ...pass, ...grant });
  assert.equal(await client.claim(mac), null);
  assert.equal(await client.claim({ ...mac, trusted: [{ ...grant, projectId: other }] }), null);
  assert.equal(await client.claim({ ...mac, trusted: [{ ...grant, policyVersion: 2 }] }), null);
  const received = await client.claim({ ...mac, trusted: [grant] });
  assert.equal(received?.jobId, task.id);
  assert.deepEqual(queue.workers(project)[0].capabilities?.trusted, [grant]);
  assert.deepEqual(queue.workers(other)[0].capabilities?.trusted, []);
});

test('late, replayed, altered, cross-project and impersonated attempts cannot overwrite an accepted result', async () => {
  const { queue, advance } = coordinator({ leaseMs: 100 });
  const first = queue.localWorker('one', [project]);
  const second = queue.localWorker('two', [project]);
  const outsider = queue.localWorker('three', [other]);
  const task = queue.submit({ ...pass, checkId: 'fixture.fail' });
  const a = (await first.claim(mac))!;
  advance(70);
  assert.equal(await first.renew(a), true);
  advance(35);
  assert.equal(await second.claim(mac), null);
  assert.equal(await second.renew(a), false);
  assert.equal(await first.complete({ ...a, snapshotId: 'wrong' }, fixture('fixture.pass')), 'stale');
  await assert.rejects(outsider.complete(a, fixture('fixture.pass')), /authorization/);
  await assert.rejects(outsider.interrupt(a), /authorization/);
  assert.throws(() => queue.snooze(other, first.workerId, 'manual'), /authorization/);
  advance(65);
  assert.equal(await first.renew(a), false);
  const b = (await second.claim(mac))!;
  assert.notEqual(a.attemptId, b.attemptId);
  assert.equal(await first.complete(a, fixture('fixture.pass')), 'stale');
  assert.equal(await second.complete(b, fixture(b.checkId)), 'accepted');
  assert.equal(await second.complete(b, fixture(b.checkId)), 'duplicate');
  assert.equal(await second.complete(b, fixture('fixture.pass')), 'stale');
  assert.equal(await first.complete(a, fixture('fixture.pass')), 'stale');
  assert.equal(queue.inspect(project, task.id)?.status, 'failed');
  assert.equal(queue.result(project, task.id)?.status, 'failed');
  assert.equal(queue.result(project, task.id)?.workerId, second.workerId);
  assert.equal(queue.result(project, task.id)?.attemptId, b.attemptId);
  assert.deepEqual(
    queue.attempts(project, task.id).map((a) => a.status),
    ['expired', 'completed'],
  );
  assert.equal(queue.events(project).length, 1);
  assert.equal(queue.events(project)[0].status, 'failed');
  assert.equal(queue.inspect(other, task.id), null);
  assert.equal(queue.result(other, task.id), null);
  assert.deepEqual(queue.list(other), []);
  assert.deepEqual(queue.attempts(other, task.id), []);
  assert.deepEqual(queue.events(other), []);
});

test('interruption and lost leases have a durable retry limit distinct from a test failure', async () => {
  const { queue, advance } = coordinator({ maxAttempts: 2, leaseMs: 100 });
  const client = queue.localWorker('worker', [project]);
  const request = queue.submit(pass);
  assert.equal(await client.interrupt((await client.claim(mac))!), true);
  assert.equal(queue.inspect(project, request.id)?.status, 'pending');
  const next = (await client.claim(mac))!;
  advance(100);
  assert.equal(queue.events(project)[0].status, 'exhausted');
  assert.equal(await client.complete(next, fixture('fixture.pass')), 'stale');
  assert.equal(await client.claim(mac), null);
  assert.equal(queue.result(project, request.id), null);
  assert.equal(queue.inspect(project, request.id)?.status, 'exhausted');
  assert.equal(queue.events(project).length, 1);
  assert.deepEqual(
    queue.attempts(project, request.id).map((a) => a.status),
    ['interrupted', 'expired'],
  );
});

test('polling a device with no jobs keeps transient heartbeats out of SQLite', async () => {
  const { queue, db } = coordinator();
  const client = queue.localWorker('device', [project]);
  const changes = () => db.prepare('SELECT total_changes() AS n').get()!.n;
  const before = changes();
  for (let i = 0; i < 10; i++) await client.claim(mac);
  assert.equal(changes(), before);
});

test('process restart and concurrent real SQLite writers retain one outcome and one event', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'queue.sqlite');
  const moduleUrl = new URL('../src/queue/index.js', import.meta.url).href;
  async function child<T>(script: string): Promise<T> {
    const childSource = `
      import { DatabaseSync } from 'node:sqlite';
      import { Queue, fixture } from ${JSON.stringify(moduleUrl)};
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      const queue = new Queue(db);
      const value = await (async () => { ${script} })();
      db.close();
      console.log(JSON.stringify(value));
    `;
    const proc = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '',
      err = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk;
    });
    proc.stderr.on('data', (chunk) => {
      err += chunk;
    });
    return new Promise((resolve, reject) => {
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) reject(new Error(err));
        else {
          try {
            resolve(JSON.parse(out));
          } catch (err) {
            reject(err);
          }
        }
      });
    });
  }
  const request = await child<{ id: string; status: string }>(`return queue.submit(${JSON.stringify(pass)})`);
  assert.equal(request.status, 'pending');
  const recovered = await child<{ id: string; status: string }>('return queue.list("alpha")[0]');
  assert.deepEqual(recovered, request);
  const race = await Promise.all(
    ['one', 'two'].map((id) =>
      child<{ jobId: string } | null>(
        `return queue.localWorker("${id}", ["alpha"]).claim(${JSON.stringify(mac)})`,
      ),
    ),
  );
  assert.equal(race.filter(Boolean).length, 1);
  const winner = race.findIndex(Boolean);
  assert.equal(race[winner]?.jobId, request.id);
  const completion = `return queue.localWorker("${winner === 0 ? 'one' : 'two'}", ["alpha"])
    .complete(${JSON.stringify(race[winner])}, fixture("fixture.pass"))`;
  assert.equal(await child(completion), 'accepted');
  assert.equal(await child(completion), 'duplicate');
  assert.deepEqual(
    await child(`return [queue.result("alpha","${request.id}").status, queue.events("alpha").length]`),
    ['passed', 1],
  );
});
