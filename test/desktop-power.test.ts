import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { desktopPower } from '../src/desktop/power.js';
import { getWorkerSettings, powerReader, setWorkerSettings } from '../src/queue/capacity.js';
import { Queue, Worker, type Power } from '../src/queue/index.js';

class Monitor extends EventEmitter {
  battery = false;
  isOnBatteryPower() {
    return this.battery;
  }
}

test('normal tray use, snooze and plugged-in checking need no external power probes', async () => {
  using db = new DatabaseSync(':memory:');
  const monitor = new Monitor();
  let calls = 0;
  const source = desktopPower(
    monitor,
    () => getWorkerSettings(db),
    powerReader(async () => {
      calls++;
      return { plugged: false, percent: 42 };
    }),
  );
  for (let i = 0; i < 30; i++) {
    monitor.battery = i % 2 === 0;
    assert.deepEqual(await source.read(), { plugged: !monitor.battery });
  }
  setWorkerSettings(db, { batteryCutoff: 25 });
  assert.deepEqual(await source.read(), { plugged: true });
  monitor.battery = true;
  for (const snooze of ['manual', 'plugged', Date.now() + 60000] as const) {
    setWorkerSettings(db, { snooze });
    assert.deepEqual(await source.read(), { plugged: false });
  }
  setWorkerSettings(db, { enabled: false, snooze: null });
  assert.deepEqual(await source.read(), { plugged: false });
  assert.equal(calls, 0);
  setWorkerSettings(db, { enabled: true });
  const readings = await Promise.all(Array.from({ length: 12 }, source.read));
  assert.ok(readings.every((value) => value.percent === 42));
  assert.equal(calls, 1);
  source.close();
  assert.equal(monitor.eventNames().length, 0);
});

test('wake, unplug and outlet changes invalidate cached or pending battery samples', async () => {
  using db = new DatabaseSync(':memory:');
  const settings = setWorkerSettings(db, { batteryCutoff: 30 });
  const monitor = new Monitor();
  monitor.battery = true;
  let now = 20_000,
    percent = 90;
  const pending = Promise.withResolvers<Power>();
  let first = true;
  const reader = powerReader(
    async () => {
      if (first) {
        first = false;
        return pending.promise;
      }
      return { plugged: false, percent };
    },
    () => now,
  );
  const source = desktopPower(monitor, () => settings, reader);
  const stale = source.read();
  monitor.emit('suspend');
  percent = 20;
  monitor.emit('resume');
  assert.equal((await source.read()).percent, 20);
  pending.resolve({ plugged: false, percent: 90 });
  assert.deepEqual(await stale, {});
  assert.equal((await source.read()).percent, 20);
  for (const event of ['on-ac', 'on-battery', 'resume', 'suspend']) {
    percent++;
    monitor.emit(event);
    assert.equal((await source.read()).percent, percent);
  }
  percent = 48;
  now += 5000;
  assert.equal((await source.read()).percent, 48);
  now -= 1000;
  percent = 7;
  assert.equal((await source.read()).percent, 7);
  source.close();
});

test('a delayed OS sample expires even if a headless worker gets no wake signal', async () => {
  let now = 42;
  const reader = powerReader(
    async () => ({ plugged: true }),
    () => now,
  );
  const pending = reader.read();
  now += 60_000;
  assert.deepEqual(await pending, {});
  assert.deepEqual(await reader.read(), { plugged: true });
});

test('desktop worker keeps a job pending on low, missing or conflicting readings and resumes on AC', async () => {
  using db = new DatabaseSync(':memory:');
  setWorkerSettings(db, { batteryCutoff: 30 });
  const queue = new Queue(db);
  const job = queue.submit({
    projectId: 'sample',
    snapshotId: 'v1',
    checkId: 'fixture.pass',
    target: { platform: 'any' },
  });
  const monitor = new Monitor();
  monitor.battery = true;
  let sample: Power | undefined;
  const source = desktopPower(
    monitor,
    () => getWorkerSettings(db),
    powerReader(async () => {
      if (!sample) throw new Error('Power status unavailable');
      return sample;
    }),
  );
  const worker = new Worker(queue.localWorker('laptop', ['sample']), {
    db,
    power: source.read,
    sample: () => ({ cpu: 8, totalMb: 8192, freeMb: 8192, load: 0 }),
  });
  for (sample of [
    undefined,
    {},
    { plugged: true, percent: 100 },
    { plugged: false },
    { plugged: false, percent: 30 },
  ]) {
    monitor.emit('resume');
    assert.equal(await worker.tick(), null);
    assert.equal(queue.inspect('sample', job.id)?.attemptCount, 0);
  }
  setWorkerSettings(db, { snooze: 'plugged' });
  assert.equal(await worker.tick(), null);
  monitor.battery = false;
  monitor.emit('on-ac');
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(getWorkerSettings(db).snooze, null);
  assert.equal(queue.inspect('sample', job.id)?.attemptCount, 1);
  source.close();
});
