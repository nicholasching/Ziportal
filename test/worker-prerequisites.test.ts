import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Portal } from '../src/app/portal.js';
import { missingPrerequisites, workerEnvironment } from '../src/app/prerequisites.js';
import type { Suite } from '../src/policy/types.js';
import { requirements } from '../src/policy/execution.js';
import { executionSlot } from '../src/queue/device.js';
import {
  Queue,
  Worker,
  getWorkerSettings,
  hostEnvironment,
  pair,
  remoteWorker,
  serve,
  setWorkerSettings,
  type Capabilities,
  type Submission,
} from '../src/queue/index.js';

const approval = { projectId: 'alpha', checkId: 'native', policyVersion: 1 };
const job: Submission = { ...approval, target: { platform: 'any' }, snapshotId: 'sample' };
const suite: Suite = {
  id: 'native',
  script: 'check',
  preparation: {
    version: 1,
    arch: 'arm64',
    desktop: true,
    tools: ['clang++'],
    runtimes: ['node:24', 'node-abi:137', 'npm'],
    network: true,
  },
  timeouts: { execution: 1900 },
  isolation: { filesystem: 'restricted', installation: 'online', runtime: 'offline' },
};
const report: Capabilities = {
  platform: 'macos',
  arch: 'arm64',
  desktop: true,
  tools: ['clang++'],
  network: true,
  isolation: true,
  runtimes: ['node:24', 'node-abi:137', 'npm'],
  executionVersion: 1,
  maxSeconds: 1900,
  capacity: { cpu: 4, memoryMb: 4096 },
  trusted: [approval],
};
const options = {
  power: () => ({ plugged: true }),
  sample: () => ({ cpu: 4, load: 0, totalMb: 8192, freeMb: 6144 }),
};

function temporary(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-prerequisites-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('probes only known tools in the runtime path and reports the selected Node ABI', (t) => {
  const root = temporary(t);
  const marker = join(root, 'invoked');
  for (const name of ['clang++', 'other']) {
    const windows = process.platform === 'win32';
    writeFileSync(
      join(root, name + (windows ? '.cmd' : '')),
      windows ? 'echo invoked > "' + marker + '"' : '#!/bin/sh\ntouch "' + marker + '"\n',
      { mode: 0o700 },
    );
  }
  const env = workerEnvironment(
    {
      path: root,
      fingerprint: 'unused',
      environment: hostEnvironment({ arch: 'arm64', node: '24.0.0', npm: '10.0.0', abi: '137' }),
      resolve() {
        throw new Error('Unexpected runtime launch');
      },
    },
    true,
    1900,
  );
  assert.deepEqual(env.tools, ['clang++']);
  assert.ok(env.runtimes?.includes('node-abi:137'));
  assert.equal(existsSync(marker), false);
  assert.equal(JSON.stringify(env).includes(root), false);
  assert.deepEqual(missingPrerequisites(suite, { ...env, network: true, isolation: true }), []);
});

test('incompatible workers leave jobs pending with no attempt and no scheduling fallback', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new Queue(db);
  const client = queue.localWorker('one', ['alpha']);
  const pending = queue.submit({ ...job, requirements: requirements(suite) });
  for (const [partial, reason] of [
    [{ executionVersion: undefined }, /version 1/],
    [{ arch: 'x64' }, /arm64/],
    [{ desktop: false }, /desktop/],
    [{ runtimes: ['npm', 'node:24'] }, /node-abi:137/],
    [{ tools: [] }, /clang\+\+/],
    [{ network: false }, /network/],
    [{ isolation: false }, /isolation/],
    [{ maxSeconds: 1899 }, /1900.*1899/],
  ] as const) {
    const env: Capabilities = {
      ...report,
      ...partial,
      runtimes: 'runtimes' in partial ? [...partial.runtimes] : report.runtimes,
      tools: 'tools' in partial ? [...partial.tools] : report.tools,
    };
    assert.match(missingPrerequisites(suite, env).join(', '), reason);
    assert.equal(await client.claim(env), null);
  }
  assert.equal(queue.inspect('alpha', pending.id)?.attemptCount, 0);
  const task = (await client.claim(report))!;
  assert.equal(task.jobId, pending.id);
  assert.equal('requirements' in task, false);
  const env = queue.attempts('alpha', pending.id)[0].environment;
  assert.deepEqual(missingPrerequisites(suite, env), []);
  assert.deepEqual(env.tools, ['clang++']);
  assert.equal(env.maxSeconds, 1900);
});

test('old workers can claim legacy jobs and a device cap covers default scripts but exempts fixtures', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new Queue(db);
  const client = queue.localWorker('one', ['alpha']);
  for (const value of [0, 0.5, 86401, NaN]) assert.throws(() => setWorkerSettings(db, { maxSeconds: value }));
  setWorkerSettings(db, { maxSeconds: 60 });
  assert.equal(getWorkerSettings(db).maxSeconds, 60);
  setWorkerSettings(db, { maxSeconds: null });
  assert.equal(getWorkerSettings(db).maxSeconds, null);
  const legacy = queue.submit(job);
  const fixture = queue.submit({ ...job, checkId: 'fixture.pass' });
  assert.equal((await client.claim({ ...report, maxSeconds: 60 }))?.jobId, fixture.id);
  assert.equal(
    (await client.claim({ ...report, executionVersion: undefined, maxSeconds: undefined }))?.jobId,
    legacy.id,
  );
  assert.throws(() => queue.submit({ ...job, requirements: { seconds: 0 } }));
  await assert.rejects(client.claim({ ...report, tools: ['../tool'] }));
  await assert.rejects(client.claim({ ...report, maxSeconds: 86401 }));
});

test('planning identifies the missing budget, a later claim uses the current cap, and a desktop worker sees the same ABI', async (t) => {
  const root = temporary(t);
  const source = join(root, 'checkout');
  mkdirSync(source);
  writeFileSync(join(source, 'package.json'), JSON.stringify({ scripts: { check: 'node check.cjs' } }));
  writeFileSync(join(source, 'check.cjs'), 'require("node:fs").writeFileSync("scratch-only", "pass")');
  const portal = new Portal(join(root, 'home'));
  try {
    const { id } = portal.add(source);
    const runtime = portal.scriptRuntime().environment;
    const proposal = portal.policy.propose(id, {
      suites: [
        {
          id: 'native',
          script: 'check',
          scriptDigest: portal.policy.inventory(id).check,
          preparation: {
            version: 1,
            arch: runtime.arch,
            desktop: true,
            runtimes: ['node', 'npm', 'node-abi:' + runtime.toolchain!.split('-abi-').at(-1)],
          },
          timeouts: { overall: 60 },
          resources: { cpu: 1, memoryMb: 128 },
        },
      ],
      rules: [{ id: 'code', paths: ['**'], checks: ['native'] }],
      fallback: ['native'],
      examples: [{ name: 'edit', paths: ['check.cjs'], expected: ['native'] }],
    });
    portal.policy.trust(id, portal.policy.approve(id, proposal.id).version);
    const worker = portal.worker(portal.local(), { ...options, capabilities: { desktop: true } }, true);
    setWorkerSettings(portal.state.db, { maxSeconds: 40 });
    assert.equal(await worker.tick(), null);
    const preview = portal.plan(id).plan;
    assert.match(preview.checks[0].missingPrerequisites!.join(), /60 s.*40 s/);
    const { plan, jobs } = portal.plan(id, { reserve: true }, { inspected: preview.id });
    assert.equal(jobs[0].requirements?.seconds, 60);
    assert.equal(await worker.tick(), null);
    assert.equal(portal.queue.inspect(id, jobs[0].id)?.attemptCount, 0);
    assert.equal(portal.gate(id, plan.id).verified, false);
    setWorkerSettings(portal.state.db, { maxSeconds: 60 });
    assert.equal(await worker.tick(), 'accepted');
    const result = portal.queue.result(id, jobs[0].id)!;
    assert.equal(result.status, 'passed', result.summary);
    assert.equal(result.environment.maxSeconds, 60);
    assert.equal(result.environment.desktop, true);
    assert.equal(portal.gate(id, plan.id).verified, true);
    assert.equal(existsSync(join(source, 'scratch-only')), false);
  } finally {
    portal.close();
  }
});

test('execution rechecks a missing tool even when a stale worker report says it is available', async (t) => {
  const root = temporary(t);
  const source = join(root, 'checkout');
  mkdirSync(source);
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({ scripts: { check: 'node -e "process.exit(0)"' } }),
  );
  const portal = new Portal(join(root, 'home'));
  try {
    const { id } = portal.add(source);
    const proposal = portal.policy.propose(id, {
      suites: [
        {
          id: 'native',
          script: 'check',
          scriptDigest: portal.policy.inventory(id).check,
          preparation: { version: 1, tools: ['absent-tool'] },
          resources: { cpu: 1, memoryMb: 128 },
        },
      ],
      rules: [{ id: 'code', paths: ['**'], checks: ['native'] }],
      fallback: ['native'],
      examples: [{ name: 'edit', paths: ['check.cjs'], expected: ['native'] }],
    });
    portal.policy.trust(id, portal.policy.approve(id, proposal.id).version);
    const { plan, jobs } = portal.plan(id, { reserve: true });
    assert.match(plan.checks[0].missingPrerequisites!.join(), /absent-tool/);
    const worker = portal.worker(portal.local(), { ...options, capabilities: { tools: ['absent-tool'] } });
    assert.equal(await worker.tick(), 'accepted');
    const result = portal.queue.result(id, jobs[0].id)!;
    assert.equal(result.status, 'failed');
    assert.match(result.summary, /absent-tool/);
    assert.equal(portal.gate(id, plan.id).verified, false);
  } finally {
    portal.close();
  }
});

test('progress crosses an authenticated heartbeat and is retired with its own attempt', async (t) => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db, { leaseMs: 1500 });
  const server = await serve(queue);
  t.after(async () => {
    await server.close();
    db.close();
  });
  const code = queue.issuePairing(['alpha'], undefined, true).code;
  const client = remoteWorker(await pair(server.url, code, 'Worker'));
  const queued = queue.submit({ ...job, requirements: requirements(suite) });
  const worker = new Worker(client, {
    db,
    ...options,
    capabilities: report,
    trusted: [approval],
    runner: async (task) => {
      const slot = executionSlot(db, client.workerId, task)!;
      assert.equal(executionSlot(db, 'another', task), undefined);
      assert.equal(executionSlot(db, client.workerId, { ...task, snapshotId: 'another' }), undefined);
      assert.equal(executionSlot(db, client.workerId, { ...task, checkId: 'another' }), undefined);
      slot.onPhase('preparation', 3000);
      for (let i = 0; i < 100 && !queue.inspect('alpha', queued.id)?.phase; i++) await delay(20);
      const phase = queue.inspect('alpha', queued.id)!.phase!;
      assert.equal(phase.name, 'preparation');
      assert.equal(phase.limitMs, 3000);
      await assert.rejects(client.renew({ ...task, phase: { ...phase, limitMs: 0 } }));
      assert.equal(
        await client.renew({ ...task, attemptId: 'old', phase: { ...phase, name: 'cleanup' } }),
        false,
      );
      assert.deepEqual(new Queue(db).inspect('alpha', queued.id)?.phase, phase);
      return { status: 'passed', summary: 'Done' };
    },
  });
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(queue.inspect('alpha', queued.id)?.phase, undefined);
});

test('upgrading an existing queue preserves old jobs and discards progress on retry', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const existing = new Queue(db).submit(job);
  db.exec('ALTER TABLE queue_jobs DROP COLUMN phase');
  const queue = new Queue(db);
  const client = queue.localWorker('worker', ['alpha']);
  const first = (await client.claim(report))!;
  assert.equal(first.jobId, existing.id);
  const phase = { name: 'execution' as const, startedAt: Date.now(), limitMs: 900000 };
  assert.equal(await client.renew({ ...first, phase }), true);
  assert.deepEqual(queue.inspect('alpha', existing.id)?.phase, phase);
  assert.equal(await client.interrupt(first), true);
  const retry = (await client.claim(report))!;
  assert.notEqual(first.attemptId, retry.attemptId);
  assert.equal(await client.renew({ ...first, phase }), false);
  assert.equal(queue.inspect('alpha', existing.id)?.phase, undefined);
});
