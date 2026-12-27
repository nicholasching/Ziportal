import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DeviceBudget } from '../src/queue/device.js';
import {
  Queue,
  Worker,
  autoCapacity,
  fixture,
  getWorkerSettings,
  sampleHost,
  setWorkerSettings,
  type HostSample,
  type Power,
  type Submission,
  type WorkerClient,
} from '../src/queue/index.js';

const project = 'alpha';
const pass: Submission = {
  projectId: project,
  snapshotId: 'v1',
  checkId: 'fixture.pass',
  target: { platform: 'any' },
};
const trusted = [{ projectId: project, checkId: 'test.unit', policyVersion: 1 }];
const custom = { ...pass, ...trusted[0] };
const sample = () => ({ cpu: 8, totalMb: 8192, freeMb: 8192, load: 0 });
const power = () => ({ plugged: true });

function latch() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

test('automatic budgets on small and large hosts, manual limits and operating pressure', () => {
  const large = { cpu: 24, totalMb: 96 * 1024, freeMb: 96 * 1024, load: 0 };
  assert.deepEqual(autoCapacity(large), { cpu: 18, memoryMb: 72 * 1024, limiting: 'Configured capacity' });
  assert.equal(autoCapacity(large, { cpu: 4 }).cpu, 4);
  assert.equal(autoCapacity(large, { cpu: 80 }).cpu, 24);
  assert.equal(autoCapacity(large, { memoryMb: 1024 }).memoryMb, 1024);
  assert.equal(autoCapacity({ ...large, load: 23 }).cpu, 1);
  assert.equal(autoCapacity({ ...large, load: 28 }).cpu, 0);
  assert.equal(autoCapacity({ ...large, freeMb: 400 }).memoryMb, 360);
  assert.equal(autoCapacity({ ...large, cpu: 1, load: 0.2 }).cpu, 1);
  assert.equal(autoCapacity({ ...large, cpu: 2 }).cpu, 1);
  const host = sampleHost();
  assert.ok(
    host.cpu > 0 && host.load >= 0 && host.totalMb > 0 && host.freeMb >= 0 && host.freeMb <= host.totalMb,
  );
});

test('testing off, snooze, unknown power, threshold and local limits persist across companion restarts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'device.sqlite');
  const initial = new DatabaseSync(path);
  setWorkerSettings(initial, { enabled: false, batteryCutoff: 30, cpu: 2, memoryMb: 512, snooze: 'manual' });
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  assert.throws(() => setWorkerSettings(db, { batteryCutoff: 101 }));
  assert.throws(() => setWorkerSettings(db, { cpu: 0 }));
  assert.deepEqual(getWorkerSettings(db), {
    enabled: false,
    batteryCutoff: 30,
    cpu: 2,
    memoryMb: 512,
    snooze: 'manual',
  });
  let now = 100,
    samples = 0;
  let battery: Power = {};
  const queue = new Queue(new DatabaseSync(':memory:'), { now: () => now });
  const task = queue.submit(pass);
  const worker = new Worker(queue.localWorker('device', [project]), {
    db,
    power: () => battery,
    now: () => now,
    sample: () => {
      samples++;
      return sample();
    },
  });
  const blocked = async (reason: string) => {
    assert.equal(await worker.tick(), null);
    assert.equal(queue.workers(project)[0].capabilities?.unavailable, reason);
    assert.equal(queue.inspect(project, task.id)?.attemptCount, 0);
    assert.equal(samples, 0);
  };
  await blocked('Testing off');
  setWorkerSettings(db, { enabled: true });
  await blocked('Snoozed');
  setWorkerSettings(db, { snooze: 200 });
  await blocked('Snoozed');
  now = 200;
  await blocked('Unknown power state');
  battery = { plugged: false, percent: 30 };
  await blocked('Battery cutoff');
  battery = { plugged: false, percent: 31 };
  setWorkerSettings(db, { snooze: 'plugged' });
  await blocked('Snoozed');
  battery = { plugged: true, percent: 1 };
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(getWorkerSettings(db).snooze, null);
  assert.equal(queue.workers(project)[0].capabilities?.capacity.cpu, 2);
  assert.equal(queue.workers(project)[0].capabilities?.capacity.memoryMb, 512);
  assert.equal(queue.result(project, task.id)?.status, 'passed');
});

test('coordinator-side until-plugged and timed sleeps survive worker reconnect and do not debit attempts', async () => {
  let now = 100;
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db, { now: () => now });
  const client = queue.localWorker('device', [project]);
  const task = queue.submit(pass);
  let plugged = false;
  const worker = new Worker(client, { db, sample, power: () => ({ plugged }) });
  queue.snooze(project, 'device', 200);
  assert.equal(await worker.tick(), null);
  now = 200;
  assert.equal(queue.workers(project)[0].snooze, null);
  queue.snooze(project, 'device', 'plugged');
  assert.equal(await worker.tick(), null);
  assert.equal(queue.inspect(project, task.id)?.attemptCount, 0);
  plugged = true;
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(queue.workers(project)[0].snooze, null);
});

test('capacity shrinks immediately and recovers gradually without interrupting work', async () => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db);
  let now = 0;
  let host: HostSample = sample();
  const worker = new Worker(queue.localWorker('device', [project]), {
    db,
    power,
    sample: () => host,
    now: () => now,
  });
  const cpu = async () => {
    await worker.tick();
    return queue.workers(project)[0].capabilities!.capacity.cpu;
  };
  assert.equal(await cpu(), 6);
  host = { ...sample(), load: 8 };
  assert.equal(await cpu(), 0);
  host = sample();
  assert.equal(await cpu(), 0);
  now += 2000;
  assert.equal(await cpu(), 1);
  now += 10_000;
  assert.equal(await cpu(), 6);
});

for (const lostReply of [false, true]) {
  test(`durable worker outbox reconciles ${lostReply ? 'lost receipt' : 'offline result'} before new work after a restart`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-outbox-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'device.sqlite');
    const queue = new Queue(new DatabaseSync(':memory:'));
    const client = queue.localWorker('device', [project]);
    const a = queue.submit(custom);
    const b = queue.submit(custom);
    let executions = 0;
    const runner = async () => {
      executions++;
      return fixture('fixture.pass');
    };
    const interrupted: WorkerClient = {
      ...client,
      complete: async (lease, outcome) => {
        if (lostReply) await client.complete(lease, outcome);
        throw new Error('Network disconnected');
      },
    };
    const first = new DatabaseSync(path);
    const worker = new Worker(interrupted, { db: first, sample, power, trusted, runner });
    await assert.rejects(worker.tick(), /disconnected/);
    assert.equal(executions, 1);
    assert.equal(queue.events(project).length, lostReply ? 1 : 0);
    first.close();
    const db = new DatabaseSync(path);
    t.after(() => db.close());
    const recovered = new Worker(
      {
        ...client,
        claim: async (caps) => {
          assert.equal(queue.result(project, a.id)?.status, 'passed');
          return client.claim(caps);
        },
      },
      { db, sample, power, trusted, runner },
    );
    assert.equal(await recovered.tick(), 'accepted');
    assert.equal(executions, 2);
    assert.equal(queue.result(project, b.id)?.status, 'passed');
    assert.equal(queue.events(project).length, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM queue_outbox').get()!.n, 0);
  });
}

test('the device enforces local trust again after claim and before launching any code', async () => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db);
  const task = queue.submit(custom);
  const client = queue.localWorker('worker', [project]);
  let approved = true,
    executed = false;
  const worker = new Worker(
    {
      ...client,
      claim: async (c) => {
        const assignment = await client.claim(c);
        approved = false;
        return assignment;
      },
    },
    {
      db,
      sample,
      power,
      trusted: () => (approved ? trusted : []),
      runner: async () => {
        executed = true;
        return fixture('fixture.pass');
      },
    },
  );
  await assert.rejects(worker.tick(), /trusted/);
  assert.equal(executed, false);
  assert.equal(queue.inspect(project, task.id)?.status, 'pending');
  assert.equal(queue.attempts(project, task.id)[0].status, 'interrupted');
  assert.equal(await worker.tick(), null);
});

test(
  'active lease renews, then cooperative interruption returns it to the queue',
  { timeout: 5000 },
  async () => {
    const db = new DatabaseSync(':memory:');
    let now = 100;
    const queue = new Queue(db, { now: () => now, leaseMs: 90 });
    const client = queue.localWorker('device', [project]);
    const task = queue.submit(custom);
    const renewed = latch();
    const worker = new Worker(
      {
        ...client,
        renew: async (lease) => {
          now += 50;
          const ok = await client.renew(lease);
          renewed.release();
          return ok;
        },
      },
      {
        db,
        sample,
        power,
        trusted,
        now: () => now,
        runner: async (_task, signal) => {
          await delay(4000, undefined, { signal });
          return fixture('fixture.pass');
        },
      },
    );
    const running = worker.tick();
    await renewed.ready;
    assert.equal(queue.inspect(project, task.id)?.leaseUntil, now + 90);
    worker.interrupt();
    assert.equal(await running, null);
    assert.equal(queue.inspect(project, task.id)?.status, 'pending');
    assert.equal(queue.result(project, task.id), null);
    const retry = new Worker(client, {
      db,
      sample,
      power,
      trusted,
      runner: async () => fixture('fixture.pass'),
    });
    assert.equal(await retry.tick(), 'accepted');
    assert.equal(queue.events(project).length, 1);
  },
);

test('two companion connections share local CPU, memory and exclusive slots across identities', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'device.sqlite');
  const db1 = new DatabaseSync(path);
  const db2 = new DatabaseSync(path);
  t.after(() => {
    db1.close();
    db2.close();
  });
  const queue = new Queue(new DatabaseSync(':memory:'));
  const started = latch(),
    finish = latch();
  const a = queue.localWorker('device-a', [project]);
  const b = queue.localWorker('device-b', ['bravo']);
  queue.submit({ ...custom, resources: { cpu: 4, memoryMb: 4096, exclusive: ['desktop'] } });
  const first = new Worker(a, {
    db: db1,
    sample,
    power,
    trusted,
    runner: async () => {
      started.release();
      await finish.ready;
      return fixture('fixture.pass');
    },
  });
  const second = new Worker(b, { db: db2, sample, power });
  const running = first.tick();
  await started.ready;
  try {
    const other = { ...pass, projectId: 'bravo' };
    const blocked = [
      queue.submit({ ...other, resources: { cpu: 3, memoryMb: 512 } }),
      queue.submit({ ...other, resources: { cpu: 1, memoryMb: 3000 } }),
      queue.submit({ ...other, resources: { cpu: 1, memoryMb: 512, exclusive: ['desktop'] } }),
    ];
    assert.equal(await second.tick(), null);
    const eligible = queue.submit(other);
    assert.equal(await second.tick(), 'accepted');
    assert.equal(queue.result('bravo', eligible.id)?.status, 'passed');
    assert.ok(blocked.every((job) => queue.inspect('bravo', job.id)?.attemptCount === 0));
  } finally {
    finish.release();
    await running;
  }
  assert.equal(await second.tick(), 'accepted');
});

test('after simulated sleep, a stale live attempt remains exclusive until its runner exits', async () => {
  const db = new DatabaseSync(':memory:');
  let now = 100;
  const queue = new Queue(db, { now: () => now, leaseMs: 60_000 });
  const client = queue.localWorker('device', [project]);
  const task = queue.submit({ ...custom, resources: { cpu: 1, memoryMb: 256, exclusive: ['screen'] } });
  const started = latch(),
    finish = latch();
  const opts = { db, power, sample, trusted, now: () => now };
  const sleeping = new Worker(client, {
    ...opts,
    runner: async () => {
      started.release();
      await finish.ready;
      return fixture('fixture.fail');
    },
  });
  const awake = new Worker(client, { ...opts, runner: async () => fixture('fixture.pass') });
  const late = sleeping.tick();
  await started.ready;
  try {
    now += 60_001;
    assert.equal(queue.inspect(project, task.id)?.status, 'pending');
    assert.equal(await awake.tick(), null);
    const independent = queue.submit(pass);
    assert.equal(await awake.tick(), 'accepted');
    assert.equal(queue.result(project, independent.id)?.status, 'passed');
    assert.equal(queue.inspect(project, task.id)?.attemptCount, 1);
  } finally {
    finish.release();
    assert.equal(await late, 'stale');
  }
  assert.equal(await awake.tick(), 'accepted');
  assert.equal(queue.result(project, task.id)?.status, 'passed');
  db.close();
});

test('a crashed companion loses its expired resource reservation across real processes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-slot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'state.sqlite');
  const active = {
    projectId: project,
    jobId: 'job',
    checkId: 'fixture.pass',
    attemptId: 'first',
    snapshotId: 'v1',
    leaseMs: 1000,
    leaseUntil: 1000,
    resources: { cpu: 1, memoryMb: 256, exclusive: ['screen'] },
  };
  const capacity = { cpu: 4, memoryMb: 2048 };
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { DeviceBudget } from ${JSON.stringify(new URL('../src/queue/device.js', import.meta.url).href)};
    const budget = new DeviceBudget(new DatabaseSync(${JSON.stringify(path)}),'one');
    if (!budget.reserve(${JSON.stringify(active)}, ${JSON.stringify(capacity)}, 0)) process.exit(1);
    console.log('ready');
    process.stdin.once('data', () => process.exit(0));
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const done = once(owner, 'close');
  let observer: DatabaseSync | undefined;
  try {
    const [message] = await Promise.race([once(owner.stdout, 'data'), done]);
    assert.equal(String(message).trim(), 'ready');
    observer = new DatabaseSync(path);
    const next = new DeviceBudget(observer, 'two');
    const replacement = { ...active, attemptId: 'replacement' };
    assert.equal(next.advertise(capacity, 2000).capacity.cpu, 3);
    assert.equal(next.reserve(replacement, capacity, 2000), false);
    owner.stdin.end('stop');
    assert.equal((await done)[0], 0);
    assert.equal(next.advertise(capacity, 2000).capacity.cpu, 4);
    assert.equal(next.reserve(replacement, capacity, 2000), true);
    next.release(replacement);
  } finally {
    if (owner.exitCode === null) owner.kill();
    await done;
    observer?.close();
  }
});

test(
  'the long running loop reconnects, admits multiple jobs, drains gracefully and exits on revocation',
  { timeout: 5000 },
  async () => {
    const db = new DatabaseSync(':memory:');
    const queue = new Queue(db);
    const client = queue.localWorker('worker', [project]);
    for (let i = 0; i < 5; i++) queue.submit({ ...custom, resources: { cpu: 2, memoryMb: 1024 } });
    let offline = true,
      maximum = 0,
      live = 0,
      errors = 0,
      connected = false;
    const stop = new AbortController();
    const worker = new Worker(
      {
        ...client,
        claim: async (caps) => {
          if (offline) {
            offline = false;
            throw new Error('Temporary outage');
          }
          if (queue.events(project).length === 5) stop.abort();
          return client.claim(caps);
        },
      },
      {
        db,
        sample,
        power,
        trusted,
        pollMs: 5,
        onError: () => {
          errors++;
        },
        onConnected: () => {
          connected = true;
        },
        runner: async () => {
          maximum = Math.max(maximum, ++live);
          await delay(25);
          live--;
          return fixture('fixture.pass');
        },
      },
    );
    await worker.run(stop.signal);
    assert.equal(errors, 1);
    assert.equal(connected, true);
    assert.equal(maximum, 3);
    assert.equal(queue.events(project).length, 5);
    queue.revoke('worker');
    await assert.rejects(worker.run(new AbortController().signal), /authorization/);
  },
);

test('a slow pull rechecks settings, host pressure, lease age and explicit interruption before admission', async () => {
  for (const reason of ['automatic', 'pressure', 'late', 'interrupt', 'battery', 'snooze']) {
    const db = new DatabaseSync(':memory:');
    try {
      let now = 10,
        pulled = false,
        starts = 0;
      const queue = new Queue(db, { now: () => now, leaseMs: 2000 });
      const client = queue.localWorker('worker', [project]);
      setWorkerSettings(db, { cpu: 8, batteryCutoff: 30 });
      const job = queue.submit({ ...custom, resources: { cpu: 7, memoryMb: 256 } });
      const worker = new Worker(
        {
          ...client,
          claim: async (report) => {
            const task = await client.claim(report);
            assert.ok(task);
            pulled = true;
            if (reason === 'automatic') setWorkerSettings(db, { cpu: null });
            if (reason === 'snooze') setWorkerSettings(db, { snooze: 'manual' });
            if (reason === 'late') now += 2001;
            if (reason === 'interrupt') worker.interrupt();
            return task;
          },
        },
        {
          db,
          trusted,
          now: () => now,
          sample: () => ({ ...sample(), load: pulled && reason === 'pressure' ? 8 : 0 }),
          power: () => (pulled && reason === 'battery' ? { plugged: false, percent: 15 } : power()),
          runner: async () => {
            starts++;
            return fixture('fixture.pass');
          },
        },
      );
      assert.equal(await worker.tick(), null, reason);
      assert.equal(starts, 0, reason);
      assert.equal(queue.inspect(project, job.id)?.status, 'pending', reason);
      assert.equal(db.prepare('SELECT count(*) AS n FROM queue_slots').get()!.n, 0);
    } finally {
      db.close();
    }
  }
});

test(
  'a hung renewal cancels the runner after the last confirmed lease and ignores a delayed reply',
  { timeout: 5000 },
  async () => {
    const db = new DatabaseSync(':memory:');
    const queue = new Queue(db, { leaseMs: 300 });
    const client = queue.localWorker('device', [project]);
    const job = queue.submit(custom);
    const hold = latch();
    let renewals = 0,
      stopped = false;
    const worker = new Worker(
      {
        ...client,
        renew: async () => {
          renewals++;
          await hold.ready;
          return true;
        },
      },
      {
        db,
        sample,
        power,
        trusted,
        runner: async (_task, signal) => {
          try {
            await delay(2000, undefined, { signal });
          } finally {
            stopped = signal.aborted;
          }
          return fixture('fixture.fail');
        },
      },
    );
    try {
      assert.equal(await worker.tick(), null);
      assert.equal(stopped, true);
      assert.equal(renewals, 1);
      assert.equal(queue.inspect(project, job.id)?.status, 'pending');
      assert.equal(queue.result(project, job.id), null);
      assert.equal(db.prepare('SELECT count(*) AS n FROM queue_slots').get()!.n, 0);
      const next = new Worker(client, {
        db,
        sample,
        power,
        trusted,
        runner: async () => fixture('fixture.pass'),
      });
      assert.equal(await next.tick(), 'accepted');
      assert.equal(queue.events(project).length, 1);
    } finally {
      db.close();
      hold.release();
    }
  },
);

test(
  'a transient missed renewal recovers and keeps a long check on its original lease',
  { timeout: 5000 },
  async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const queue = new Queue(db, { leaseMs: 600 });
      const client = queue.localWorker('device', [project]);
      const job = queue.submit(custom);
      let attempts = 0;
      const recovered = latch();
      const worker = new Worker(
        {
          ...client,
          renew: async (lease) => {
            if (++attempts === 1) throw new Error('Brief connection loss');
            const ok = await client.renew(lease);
            if (attempts === 4) recovered.release();
            return ok;
          },
        },
        {
          db,
          sample,
          power,
          trusted,
          runner: async (_task, signal) => {
            const timeout = new AbortController();
            try {
              await Promise.race([
                recovered.ready,
                delay(3000, undefined, { signal: AbortSignal.any([signal, timeout.signal]) }),
              ]);
            } finally {
              timeout.abort();
            }
            return fixture('fixture.pass');
          },
        },
      );
      assert.equal(await worker.tick(), 'accepted');
      assert.ok(attempts >= 4);
      assert.equal(queue.inspect(project, job.id)?.attemptCount, 1);
      assert.equal(queue.result(project, job.id)?.status, 'passed');
    } finally {
      db.close();
    }
  },
);
