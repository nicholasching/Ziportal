import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { deviceQueue, trayText } from '../src/desktop/device-queue.js';
import {
  Queue,
  remoteWorker,
  serve,
  pair,
  Worker,
  setWorkerSettings,
  type WorkerClient,
  type QueueWait,
  type Capabilities,
  type Submission,
} from '../src/queue/index.js';
import { queueWaits } from '../src/queue/validation.js';

const mac: Capabilities = {
  platform: 'macos',
  arch: 'arm64',
  desktop: true,
  capacity: { cpu: 2, memoryMb: 1024 },
};
const win: Capabilities = { ...mac, platform: 'windows', arch: 'x64' };
const fixture: Submission = {
  projectId: 'alpha',
  checkId: 'fixture.pass',
  snapshotId: 'snapshot',
  target: { platform: 'any' },
  resources: { cpu: 1, memoryMb: 2048 },
};

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, queue: new Queue(db) };
}

async function waiting(client: WorkerClient, caps: Capabilities, ids?: string[]) {
  let report: QueueWait[] | undefined;
  assert.equal(
    await client.claim(caps, ids, (summary) => {
      report = summary;
    }),
    null,
  );
  assert.ok(report);
  return report;
}

test('tray totals use actual eligibility across projects beyond the history window, including flexible checks', async (t) => {
  const { queue } = setup(t);
  const laptop = queue.localWorker('laptop', ['alpha', 'beta']);
  const studio = queue.localWorker('studio', ['alpha', 'beta']);
  for (let i = 0; i < 8; i++)
    queue.submit({
      ...fixture,
      projectId: i % 2 ? 'alpha' : 'beta',
      target: { platform: i < 3 ? 'windows' : 'macos' },
    });
  for (const target of [
    { workerId: 'other' },
    { arch: 'ia32' },
    { toolchain: 'custom' },
    { runtimes: ['missing'] },
  ])
    queue.submit({ ...fixture, target: { platform: 'any', ...target } });
  queue.submit({ ...fixture, projectId: 'other' });
  for (let i = 0; i < 205; i++)
    queue.submit({ ...fixture, target: { platform: 'linux', workerId: 'third' } });
  const summary = (n: number) => [{ kind: 'memory', needed: 2048, available: 1024, count: n }];
  assert.deepEqual(await waiting(laptop, win), summary(3));
  assert.deepEqual(await waiting(studio, mac), summary(5));
  assert.deepEqual(await waiting(laptop, win, ['alpha']), summary(1));
  const any = queue.submit(fixture);
  assert.deepEqual(await waiting(laptop, win), summary(4));
  assert.deepEqual(await waiting(studio, mac), summary(6));
  const spare = queue.localWorker('spare', ['alpha']);
  assert.equal(
    await spare.claim({ ...mac, platform: 'linux', capacity: { cpu: 3, memoryMb: 4096 } }, []),
    null,
  );
  assert.equal(
    (await spare.claim({ ...mac, platform: 'linux', capacity: { cpu: 3, memoryMb: 4096 } }))?.jobId,
    any.id,
  );
  // An explicit device target is visible only on the addressed worker.
  queue.submit({ ...fixture, target: { platform: 'any', workerId: 'laptop' } });
  assert.equal(queue.inspect('alpha', any.id)?.attemptCount, 1);
  assert.deepEqual(await waiting(laptop, win), summary(4));
  assert.deepEqual(await waiting(studio, mac), summary(5));
});

test('the empty pull reports the same remaining CPU, memory and exclusive locks used to schedule', async (t) => {
  const { queue } = setup(t);
  const client = queue.localWorker('one', ['alpha', 'beta']);
  const running = queue.submit({
    ...fixture,
    projectId: 'beta',
    resources: { cpu: 1, memoryMb: 256, exclusive: ['private'] },
  });
  const lease = await client.claim(mac);
  assert.equal(lease?.jobId, running.id);
  queue.submit(fixture);
  queue.submit({ ...fixture, resources: { cpu: 1, memoryMb: 1024 } });
  queue.submit({ ...fixture, resources: { cpu: 2, memoryMb: 100 } });
  queue.submit({ ...fixture, resources: { cpu: 1, memoryMb: 100, exclusive: ['private'] } });
  const small = queue.submit({ ...fixture, resources: { cpu: 1, memoryMb: 10 } });
  const task = await client.claim(mac, undefined, () =>
    assert.fail('A partial scan is not a complete summary'),
  );
  assert.equal(task?.jobId, small.id);
  await client.complete(task!, { status: 'passed', summary: 'done' });
  const waits = await waiting(client, mac);
  assert.deepEqual(waits, [
    { kind: 'memory', count: 2, needed: 1024, available: 768 },
    { kind: 'cpu', count: 1, needed: 2, available: 1 },
    { kind: 'exclusive', count: 1 },
  ]);
  assert.deepEqual(
    await waiting(client, { ...mac, capacity: { cpu: 1, memoryMb: 768 }, accounted: [lease!.attemptId] }),
    waits,
  );
  const active = deviceQueue(waits, 1);
  assert.equal(active.pending, 4);
  assert.equal(active.blocked, false);
  assert.equal(trayText(active).title, '4');
  assert.doesNotMatch(trayText(active).tooltip, /private/);
  assert.equal(await client.claim({ ...mac, capacity: { cpu: 0, memoryMb: 0 } }), null);
});

test('paired queue summaries are opt-in, scoped by grant and trust, and clear when released', async (t) => {
  const { queue } = setup(t);
  const server = await serve(queue);
  t.after(() => server.close());
  const projectId = 'alpha';
  const token = { projectId, checkId: 'project.test', policyVersion: 2 };
  const check = queue.submit({ ...fixture, ...token });
  const short = remoteWorker(await pair(server.url, queue.issuePairing([projectId]).code, 'Limited'));
  const full = remoteWorker(
    await pair(server.url, queue.issuePairing([projectId], undefined, true).code, 'Laptop'),
  );
  const report = { ...win, trusted: [token] };
  assert.equal(await full.claim(report), null);
  assert.deepEqual(await waiting(short, report), []);
  assert.deepEqual(await waiting(full, { ...win, trusted: [{ ...token, policyVersion: 1 }] }), []);
  assert.deepEqual(await waiting(full, report, []), []);
  const held = await waiting(full, report);
  assert.deepEqual(held, [{ kind: 'memory', count: 1, needed: 2048, available: 1024 }]);
  assert.equal(queue.inspect(projectId, check.id)?.attemptCount, 0);
  queue.snooze(projectId, full.workerId, 'manual');
  assert.deepEqual(await waiting(full, report), [{ kind: 'coordinator', count: 1 }]);
  queue.resume(projectId, full.workerId);
  const task = await full.claim({ ...report, capacity: { cpu: 1, memoryMb: 2048 } });
  assert.equal(task?.jobId, check.id);
  assert.deepEqual(await waiting(full, report), []);
  queue.revoke(full.workerId);
  await assert.rejects(waiting(full, report), /authorization/);
});

test('desktop workers report pauses and power holds without leasing approved scripts', async (t) => {
  const { db, queue } = setup(t);
  const token = { projectId: 'alpha', checkId: 'custom', policyVersion: 1 };
  const task = queue.submit({ ...fixture, ...token });
  const client = queue.localWorker('mac', ['alpha']);
  let summary: QueueWait[] = [];
  let power: { plugged?: boolean; percent?: number } = {};
  const worker = new Worker(client, {
    db,
    capabilities: mac,
    power: () => power,
    trusted: [token],
    runner: async () => assert.fail('held checks should never run'),
    onWaiting: (waits) => {
      summary = waits;
    },
  });
  setWorkerSettings(db, { enabled: false });
  await worker.tick();
  assert.deepEqual(summary, [{ kind: 'off', count: 1 }]);
  setWorkerSettings(db, { enabled: true, snooze: 'manual' });
  await worker.tick();
  assert.deepEqual(summary, [{ kind: 'snoozed', count: 1 }]);
  setWorkerSettings(db, { snooze: null, batteryCutoff: 25 });
  await worker.tick();
  assert.deepEqual(summary, [{ kind: 'power', count: 1 }]);
  power = { plugged: false, percent: 25 };
  await worker.tick();
  assert.deepEqual(summary, [{ kind: 'battery', count: 1 }]);
  assert.equal(queue.inspect('alpha', task.id)?.attemptCount, 0);
});
test('tray formatting distinguishes idle holds, omits empty badges and rejects malformed network summaries', () => {
  assert.deepEqual(trayText(deviceQueue([], 0)), { title: '', tooltip: 'Ziportal' });
  const wait: QueueWait = { kind: 'memory', count: 5, needed: 3072, available: 1000 };
  const summary = deviceQueue([wait, wait, { kind: 'cpu', count: 1, needed: 3, available: 0 }], 0);
  assert.equal(summary.reasons[0].count, 10);
  assert.equal(summary.pending, 11);
  const display = trayText(summary);
  assert.equal(display.title, '11 RAM');
  assert.match(display.tooltip, /3 GiB needed, 1,000 MiB available/);
  assert.ok(display.tooltip.length <= 127);
  for (const malformed of [
    null,
    {},
    [wait, wait],
    [{ kind: 'unsafe', count: 1 }],
    [{ ...wait, count: -1 }],
    [{ ...wait, needed: 1 }],
  ])
    assert.throws(() => queueWaits(malformed));
});
