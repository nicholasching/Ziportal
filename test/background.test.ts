import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { background } from '../src/app/background.js';
import { Portal } from '../src/app/portal.js';

function project(t: TestContext, script = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal desktop ')));
  const source = join(root, 'checkout');
  const started = join(root, 'started');
  const home = join(root, 'state');
  const portal = new Portal(home);
  t.after(() => {
    portal.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  mkdirSync(source);
  writeFileSync(join(source, 'package.json'), JSON.stringify({ scripts: { verify: 'node verify.cjs' } }));
  writeFileSync(
    join(source, 'verify.cjs'),
    `
    const fs = require('node:fs');
    const marker = ${JSON.stringify(started)};
    fs.writeFileSync(marker, process.cwd());
    const assert = require('node:assert/strict');
    assert.equal(process.env.npm_lifecycle_event, 'verify');
    assert.equal(process.env.ZIPORTAL_PROFILE, 'sandbox');
    ${script}
  `,
  );
  const { id } = portal.add(source);
  const { policy } = portal;
  const proposal = policy.propose(id, {
    suites: [
      {
        id: 'unit',
        script: 'verify',
        scriptDigest: policy.inventory(id).verify,
        resources: { cpu: 1, memoryMb: 128 },
      },
    ],
    targets: [{ platform: 'any', desktop: true }],
    rules: [{ id: 'source', paths: ['**'], checks: ['unit'] }],
    fallback: ['unit'],
    examples: [{ name: 'Edit', paths: ['verify.cjs'], expected: ['unit'] }],
  });
  const { version } = policy.approve(id, proposal.id);
  policy.trust(id, version);
  const worker = portal.worker(
    portal.local(),
    {
      capabilities: { desktop: true },
      power: () => ({ plugged: true }),
      sample: () => ({ cpu: 4, load: 0, totalMb: 4096, freeMb: 2048 }),
    },
    true,
  );
  const plan = (reserve: boolean, inspected?: string) =>
    background(home, { kind: 'plan', project: id, milestone: 'routine', reserve, inspected });
  return { portal, id, version, home, source, started, worker, plan };
}

const count = 1536;
const part = (index: number) => String(index).padStart(4, '0') + '.js';

function modules(source: string) {
  mkdirSync(join(source, 'src'));
  // Repeat module bodies to limit durable blob writes. Each path still needs its own workspace file.
  for (let i = 0; i < count; i++)
    writeFileSync(join(source, 'src', part(i)), 'export default ' + (i % 64) + ';\n//' + 'x'.repeat(1000));
}

// A tick between the first and last files isolates synchronous copying from npm's async child wait.
function copying(home: string) {
  const scratch = join(home, 'scratch');
  if (!existsSync(scratch)) return false;
  const job = readdirSync(scratch)[0];
  if (!job) return false;
  const dir = join(scratch, job, 'source', 'src');
  return existsSync(join(dir, part(0))) && !existsSync(join(dir, part(count - 1)));
}

async function measure<T>(t: TestContext, label: string, run: () => Promise<T>, pulse?: () => void) {
  const start = performance.now();
  let previous = start;
  let longest = 0;
  let ticks = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - previous);
    previous = now;
    ticks++;
    pulse?.();
  }, 2);
  try {
    const value = await run();
    assert.ok(ticks > 0, label + ' blocked the owning event loop');
    return value;
  } finally {
    clearInterval(heartbeat);
    const end = performance.now();
    const gap = Math.round(Math.max(longest, end - previous));
    t.diagnostic(`${label} took ${Math.round(end - start)} ms with ${ticks} pulses, longest gap ${gap} ms`);
  }
}

test('desktop inspection, dispatch and npm workspace creation keep the owner responsive', async (t) => {
  const { portal, id, home, source, started, worker, plan } = project(
    t,
    `
    assert.equal(fs.readdirSync('src').length, ${count});
    fs.writeFileSync('scratch-only', 'ok');
  `,
  );
  modules(source);
  const preview = await measure(t, 'Inspect', () => plan(false));
  assert.equal(preview.plan.reserved, false);
  assert.deepEqual(preview.jobs, []);
  assert.deepEqual(portal.queue.list(id), []);
  const dispatch = await measure(t, 'Dispatch', () => plan(true, preview.plan.id));
  assert.equal(dispatch.plan.snapshotId, preview.plan.snapshotId);
  assert.equal(dispatch.jobs.length, 1);
  assert.equal(dispatch.jobs[0].target.desktop, true);
  let copyingTicks = 0;
  const result = await measure(
    t,
    'Run',
    () => worker.tick(),
    () => {
      if (!existsSync(started) && copying(home)) copyingTicks++;
    },
  );
  t.diagnostic(`${copyingTicks} pulses during materialization of ${count} modules`);
  assert.ok(copyingTicks > 0);
  assert.equal(result, 'accepted');
  const outcome = portal.queue.result(id, dispatch.jobs[0].id);
  assert.equal(outcome?.status, 'passed', outcome?.diagnostics);
  assert.equal(outcome?.environment.desktop, true);
  assert.equal(portal.gate(id, dispatch.plan.id).verified, true);
  assert.equal(portal.gate(id, preview.plan.id).verified, false);
  assert.ok(!existsSync(readFileSync(started, 'utf8')));
  assert.ok(!existsSync(join(source, 'scratch-only')));
  assert.deepEqual(readdirSync(join(home, 'scratch')), []);
  // Same source and revision, different required work after the new passing result.
  await assert.rejects(plan(true, preview.plan.id), /preview the plan again/i);
  assert.equal(portal.queue.list(id).length, 1);
});

test('inspection binds dispatch to its source, milestone and current trust', async (t) => {
  const { portal, id, source, started, version, plan } = project(t);
  const inspected = (await plan(false)).plan.id;
  const stale = /preview the plan again/i;
  assert.throws(() => portal.plan(id, { reserve: true, milestone: 'full' }, { inspected }), stale);
  writeFileSync(join(source, 'changed.js'), 'export default 1');
  await assert.rejects(plan(true, inspected), stale);
  const current = await plan(false);
  portal.removeTrust(id, version);
  await assert.rejects(plan(true, current.plan.id), stale);
  assert.deepEqual(portal.queue.list(id), []);
  assert.equal(portal.state.get('last-plan.' + id), undefined);
  assert.ok(!existsSync(started));
});

test('withdrawing trust while the desktop copies inputs prevents npm execution', async (t) => {
  const { portal, id, version, home, source, started, worker, plan } = project(t);
  modules(source);
  const { jobs } = await plan(true);
  let withdrawn = false;
  const running = measure(
    t,
    'Revoke',
    () => worker.tick(),
    () => {
      if (!withdrawn && copying(home)) {
        portal.removeTrust(id, version);
        withdrawn = true;
      }
    },
  );
  await assert.rejects(running, /trust|access|review/i);
  assert.ok(withdrawn);
  assert.ok(!existsSync(started));
  assert.equal(portal.queue.result(id, jobs[0].id), null);
  assert.deepEqual(readdirSync(join(home, 'scratch')), []);
});

test('a cancelled assignment or changed Node installation cannot start a background script', async (t) => {
  const { portal, id, version, home, started, plan } = project(t);
  await plan(true);
  const client = portal.local();
  const runtime = portal.scriptRuntime();
  const assignment = await client.claim({
    ...runtime.environment,
    desktop: true,
    capacity: { cpu: 2, memoryMb: 1024 },
    trusted: [{ projectId: id, policyVersion: version, checkId: 'unit' }],
  });
  assert.ok(assignment);
  const task = {
    kind: 'run' as const,
    assignment,
    workerId: client.workerId,
    fingerprint: runtime.fingerprint,
  };
  await assert.rejects(async () => background(home, task, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(background(home, { ...task, fingerprint: 'changed' }), /runner changed/i);
  assert.ok(!existsSync(started));
  assert.equal(portal.queue.result(id, assignment.jobId), null);
  await client.interrupt(assignment);
});

test('interrupting a running desktop script discards the attempt and disposes its workspace', async (t) => {
  const { portal, id, home, started, worker, plan } = project(
    t,
    "setTimeout(() => fs.writeFileSync(marker + '.finished', 'yes'), 10000);",
  );
  const { jobs } = await plan(true);
  let interrupted = false;
  const result = await measure(
    t,
    'Cancel',
    () => worker.tick(),
    () => {
      if (!interrupted && existsSync(started)) {
        worker.interrupt();
        interrupted = true;
      }
    },
  );
  assert.ok(interrupted);
  assert.ok(!existsSync(started + '.finished'), 'the script was stopped before normal completion');
  assert.equal(result, null);
  assert.equal(worker.activeCount, 0);
  assert.equal(portal.queue.result(id, jobs[0].id), null);
  assert.equal(portal.queue.attempts(id, jobs[0].id)[0].status, 'interrupted');
  assert.deepEqual(readdirSync(join(home, 'scratch')), []);
});
