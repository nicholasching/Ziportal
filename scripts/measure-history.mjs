import { Portal } from '../dist/src/app/portal.js';
import { maintenance } from '../dist/src/app/companion.js';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = mkdtempSync(join(tmpdir(), 'ziportal-history-'));
const portal = new Portal(join(root, 'store'));
try {
  const dir = join(root, 'example');
  mkdirSync(dir);
  writeFileSync(join(dir, 'index.html'), '<p>tiny project</p>');
  const project = portal.add(dir, 'Example');
  const projectId = project.id;
  const snapshotId = portal.capture(projectId).id;
  const worker = portal.local([projectId]);
  const origin = { hostId: portal.state.hostId };
  const messenger = {
    status() {
      throw new Error('Unexpected message');
    },
    send() {
      throw new Error('Unexpected send');
    },
  };
  const { db } = portal.state;
  const counts = () => db.prepare('select total_changes() as n').get().n;
  const noop = { platform: 'macos', arch: 'arm64', capacity: { cpu: 4, memoryMb: 4096 } };
  const rounds = 21;
  for (const goal of [200, 5000]) {
    const initial = portal.queue.list(projectId).length;
    db.exec('BEGIN IMMEDIATE');
    for (let i = initial; i < goal; i++) {
      const job = portal.queue.submit({
        projectId,
        snapshotId,
        checkId: 'fixture.pass',
        target: { platform: 'any' },
        origin,
      });
      portal.delivery.watch(projectId, [job], origin, 'local');
      const task = await worker.claim(noop);
      assert.equal(task.jobId, job.id);
      assert.equal(await worker.complete(task, { status: 'passed', summary: 'Fixture passed' }), 'accepted');
    }
    const all = portal.reconcile(projectId);
    assert.equal(all.length, goal);
    db.prepare(
      "UPDATE zp_notices SET data=json_set(data,'$.seen',json('true')) WHERE json_extract(data,'$.seen')=0",
    ).run();
    db.exec('COMMIT');
    const start = counts();
    for (const [name, task] of [
      ['idle', () => maintenance(portal, messenger)],
      ['visible', () => portal.reconcile(projectId, 200)],
    ]) {
      const times = [];
      for (let i = 0; i < rounds + 4; i++) {
        const before = performance.now();
        await task();
        if (i >= 4) times.push(performance.now() - before);
      }
      times.sort((a, b) => a - b);
      console.log({ goal, kind: name, medianMs: times[10], p95Ms: times[19], rowChanges: counts() - start });
    }
    assert.equal(start, counts());
  }
} finally {
  portal.close();
  rmSync(root, { recursive: true, force: true });
}
