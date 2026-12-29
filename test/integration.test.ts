import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Portal } from '../src/app/portal.js';
import type { Recipe } from '../src/policy/index.js';
import { panelBounds } from '../src/desktop/layout.js';
import { connectors, groupJobs, timeline } from '../src/ui/timeline.js';

function scenario(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-integrated-')));
  const source = join(root, 'Atlas');
  const destination = join(root, 'Offline');
  cpSync(resolve('examples/atlas'), source, {
    recursive: true,
    filter: (path) => !path.endsWith('.ziportal-running') && !path.endsWith('node_modules'),
  });
  const recipe: Recipe = JSON.parse(readFileSync('examples/atlas-policy.json', 'utf8'));
  const home = join(root, 'host');
  const client = new Portal(join(root, 'peer'));
  let host = new Portal(home);
  const id = host.add(source).id;
  const proposal = host.policy.propose(id, recipe);
  const project = host.policy.approve(id, proposal.id);
  host.policy.trust(id, project.version);
  t.after(() => {
    client.close();
    host.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    source,
    id,
    destination,
    client,
    host,
    recipe,
    restart: () => {
      host.close();
      host = new Portal(home);
      return host;
    },
  };
}

const resources = {
  sample: () => ({ cpu: 4, load: 0, totalMb: 4096, freeMb: 2048 }),
  power: () => ({ plugged: true }),
};

test('a pinned project check survives restart, runs on the selected peer, and publishes only the proven source', async (t) => {
  const { id, host, client, source, destination, restart } = scenario(t);
  const origin = { hostId: host.state.hostId, threadId: randomUUID() };
  assert.throws(() => host.submit(id, 'atlas.notes', { platform: 'any' }), /plan/);
  assert.throws(() => host.submit(id, 'fixture.pass', { platform: 'any' }, { mode: 'codex' }), /validated/);
  assert.throws(
    () => host.submit(id, 'fixture.pass', { platform: 'any' }, { origin: { hostId: randomUUID() } }),
    /originating/,
  );
  const first = host.plan(id, { reserve: true }, { origin, mode: 'codex' });
  const again = host.plan(id, { reserve: true }, { origin, mode: 'codex' });
  assert.equal(first.jobs.length, 1);
  assert.equal(first.jobs[0].id, again.jobs[0].id);
  assert.equal(first.plan.id, again.plan.id);
  assert.equal(host.delivery.list(id).length, 1);
  assert.throws(() => host.publish(id, 'too early', first.plan.id), /gate/);
  const coordinator = restart();
  const server = await coordinator.serve();
  let closed = false;
  t.after(async () => {
    if (!closed) await server.close();
  });
  const credentials = await client.pair(server.url, coordinator.invite([id], true).code, 'Test companion');
  client.link(id, { store: destination });
  const worker = client.worker(client.remote(), resources);
  await worker.tick();
  assert.equal(coordinator.queue.inspect(id, first.jobs[0].id)?.attemptCount, 0);
  client.policy.trust(id, credentials.projects[0].version);
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(coordinator.gate(id, first.plan.id).verified, true);
  const record = coordinator.delivery.list(id)[0];
  assert.equal(record.status, 'ready');
  assert.equal(record.origin.threadId, origin.threadId);
  let count = 0;
  const messenger = {
    status: async () => 'idle' as const,
    send: async (thread: string, message: string) => {
      assert.equal(thread, origin.threadId);
      assert.ok(message.includes(first.plan.id));
      count++;
      return 'receipt-private';
    },
  };
  await coordinator.delivery.flush(id, messenger);
  await coordinator.delivery.flush(id, messenger);
  assert.equal(count, 1);
  const original = readFileSync(join(source, 'renderer', 'app.js'), 'utf8');
  writeFileSync(join(source, 'renderer', 'app.js'), original + '\n// After verification\n');
  const proof = coordinator.publish(id, 'Ready', first.plan.id);
  assert.equal(proof.snapshotId, first.plan.snapshotId);
  const active = await client.sync(id);
  assert.equal(active.snapshotId, proof.snapshotId);
  assert.equal(readFileSync(join(destination, 'renderer', 'app.js'), 'utf8'), original);
  assert.equal(existsSync(join(destination, '.git')), false);
  assert.equal(client.queue.list(id).length, 0, 'smoke is not gate evidence');
  assert.equal(coordinator.queue.list(id).length, 1);
  const newer = coordinator.plan(id, { reserve: true, milestone: 'release' });
  const other = coordinator.plan(id, { reserve: true, milestone: 'release' });
  assert.notEqual(newer.jobs[0].id, other.jobs[0].id);
  assert.equal(coordinator.gate(id, newer.plan.id).verified, false);
  // A preview can opt in to newer source, but an approved smoke still needs to succeed.
  writeFileSync(join(source, 'test', 'notes.test.js'), 'throw new Error("sample regression");');
  coordinator.publish(id, 'Failing candidate');
  assert.equal((await client.sync(id)).snapshotId, proof.snapshotId);
  await assert.rejects(client.sync(id, true), /Approved script exited/);
  assert.equal(client.storage.status(id, destination).snapshotId, active.snapshotId);
  assert.equal(readFileSync(join(destination, 'renderer', 'app.js'), 'utf8'), original);
  assert.equal(
    readFileSync(join(source, 'test', 'notes.test.js'), 'utf8'),
    'throw new Error("sample regression");',
  );
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  pkg.scripts.test = 'node --version';
  writeFileSync(join(source, 'package.json'), JSON.stringify(pkg));
  coordinator.publish(id, 'Changed test body');
  await assert.rejects(client.sync(id, true), /pinned npm script/);
  assert.equal(client.storage.status(id, destination).snapshotId, active.snapshotId);
  await server.close();
  closed = true;
  assert.equal(readFileSync(join(destination, 'renderer', 'app.js'), 'utf8'), original);
});

test('command review requires source access and filters proposals, unrelated scripts and changed bodies', async (t) => {
  const { host, id, client, source, recipe } = scenario(t);
  const proposed = host.policy.propose(id, recipe);
  assert.deepEqual(await host.bridge.reviewCommands(id, 2, proposed.id), { test: 'node --test' });
  await assert.rejects(host.bridge.reviewCommands(id, 1), /current revision/);
  await assert.rejects(host.bridge.reviewCommands(id, 2, 'unknown'), /current proposal/);
  const server = await host.serve();
  t.after(server.close);
  await client.pair(server.url, host.invite([id], false).code, 'Fixture companion');
  await assert.rejects(client.bridge.reviewCommands(id, 2), /does not grant/);
  await assert.rejects(client.remote().request(id, 'review-commands', { version: 2 }));
  client.disconnect();
  await client.pair(server.url, host.invite([id], true).code, 'Trusted source companion');
  assert.equal(client.project(id).trusted, false);
  await assert.rejects(client.bridge.reviewCommands(id, 2, proposed.id), /does not grant/);
  const before = client.state.db.prepare('SELECT total_changes() AS n').get()!.n;
  assert.deepEqual(await client.bridge.reviewCommands(id, 2), { test: 'node --test' });
  assert.equal(client.state.db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(client.project(id).trusted, false);
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  pkg.scripts.test = 'node --version';
  writeFileSync(join(source, 'package.json'), JSON.stringify(pkg));
  assert.deepEqual(await host.bridge.reviewCommands(id, 2, proposed.id), {});
  assert.deepEqual(await client.bridge.reviewCommands(id, 2), {});
  host.queue.revoke(client.credentials()!.workerId);
  await assert.rejects(client.bridge.reviewCommands(id, 2), /authorization/);
});

test('the timeline derives progress and retry positions from scoped jobs and attempts', async (t) => {
  const { id, host } = scenario(t);
  const a = host.submit(id, 'fixture.fail', { platform: 'any' });
  const b = host.submit(id, 'fixture.pass', { platform: 'windows' });
  assert.equal(groupJobs([b, a]).length, 2);
  assert.equal(groupJobs([b, { ...a, planId: 'other' }]).length, 1);
  assert.equal(groupJobs([b, { ...a, snapshotId: 'other' }], a.id).length, 1);
  const client = host.local();
  const caps = { platform: 'macos' as const, arch: 'arm64', capacity: { cpu: 3, memoryMb: 1024 } };
  const first = await client.claim(caps);
  assert.ok(first);
  await client.interrupt(first);
  const second = await client.claim(caps);
  assert.ok(second);
  await client.complete(second, { status: 'failed', summary: 'Expected failure' });
  const jobs = host.queue.list(id);
  const attempts = host.queue.attempts(id, a.id);
  const trace = timeline(jobs, attempts, Date.now() + 1000);
  assert.equal(trace.progress, 50);
  assert.equal(trace.devices, 1);
  assert.equal(trace.retries, 1);
  assert.equal(trace.errors, 1);
  assert.equal(trace.waiting, 1);
  assert.deepEqual(
    trace.rows.map((r) => r.status),
    ['pending', 'interrupted', 'failed'],
  );
  for (const lane of trace.rows) assert.ok(0 <= lane.start && lane.start <= lane.end && lane.end <= 100);
  assert.equal(timeline([], [], 0).progress, 0);
});

test('simultaneous lanes share one connector, with exact timings preserved for retries and separate jobs', (t) => {
  const { host, id } = scenario(t);
  const job = host.submit(id, 'fixture.pass', { platform: 'any' });
  const first = { ...job, createdAt: 100, updatedAt: 100, planId: 'same' };
  const second = { ...first, id: 'second', createdAt: 104, updatedAt: 104 };
  const queued = timeline([first, second], [], 300);
  assert.deepEqual(
    queued.rows.map((r) => [r.from, r.duration]),
    [
      [0, 200],
      [0, 196],
    ],
  );
  assert.deepEqual(
    connectors(queued.rows).map((w) => [w.offset, w.index]),
    [[0, 1]],
  );
  const separate = timeline(
    [first, second].map((j) => ({ ...j, planId: undefined })),
    [],
    300,
  );
  assert.deepEqual(
    connectors(separate.rows).map((w) => w.offset),
    [0, 4],
  );
  const retry = timeline(
    [{ ...first, attemptCount: 1, updatedAt: 210 }],
    [
      {
        id: 'attempt',
        jobId: first.id,
        workerId: 'studio',
        startedAt: 125,
        endedAt: 210,
        leaseUntil: 1000,
        status: 'interrupted',
        environment: { platform: 'macos', arch: 'arm64' },
      },
    ],
    300,
  );
  assert.deepEqual(
    connectors(retry.rows).map((w) => [w.offset, w.index]),
    [
      [25, 0],
      [110, 1],
    ],
  );
  assert.equal(retry.rows[0].end, retry.rows[1].start);
  assert.equal(retry.rows[1].duration, 90);
});

test('tray placement stays in the selected monitor work area with top, side and bottom taskbars', () => {
  for (const area of [
    { x: 0, y: 25, width: 1440, height: 851 },
    { x: -1024, y: -96, width: 1024, height: 620 },
    { x: 35, y: 0, width: 800, height: 480 },
  ]) {
    for (const x of [area.x - 14, area.x + area.width / 2, area.x + area.width + 6]) {
      for (const y of [area.y - 23, area.y + area.height / 2, area.y + area.height + 1]) {
        for (const height of [300, 483, 650, 820]) {
          const rect = panelBounds({ x, y, width: 24, height: 18 }, area, 374, height);
          assert.ok(rect.x >= area.x && rect.y >= area.y);
          assert.ok(
            rect.x + rect.width <= area.x + area.width && rect.y + rect.height <= area.y + area.height,
          );
        }
      }
    }
  }
});

test('CLI and desktop share explicit session choices and relinking retires the old source', async (t) => {
  const { host, client, id, source, restart, destination } = scenario(t);
  const main = host.selectedSession(id)!;
  const alternate = join(source, '..', 'Worktree');
  const replacement = join(source, '..', 'Replacement');
  cpSync(source, alternate, { recursive: true });
  cpSync(source, replacement, { recursive: true });
  const extra = host.addSession(id, alternate);
  assert.equal(host.selectedSession(id), undefined, 'select among distinct checkouts');
  assert.throws(() => host.add(alternate, 'Cross project'), /overlaps|bound/);
  assert.throws(() => host.removeSession(id, main.id), /main checkout/);
  host.link(id, { store: destination });
  host.preferSession(id, extra.id);
  const next = restart();
  assert.equal(next.selectedSession(id)?.id, extra.id);
  const server = await next.serve();
  t.after(() => server.close());
  await client.pair(server.url, next.invite([id], true).code, 'Preview companion');
  assert.equal(client.selectedSession(id), undefined);
  assert.equal(client.selectedSession(id, main.id)?.checkout, undefined);
  client.preferSession(id, main.id);
  assert.equal(client.selectedSession(id)?.id, main.id);
  assert.throws(() => client.addSession(id, alternate), /source coordinator/);
  assert.equal(next.selectedSession(id)?.id, extra.id, 'preference stays on each device');
  next.link(id, { checkout: replacement });
  assert.equal(next.selectedSession(id)?.checkout, replacement);
  assert.equal(next.selectedSession(id, main.id), undefined);
  assert.equal(next.project(id).trusted, false);
  await client.bridge.refresh();
  assert.equal(client.selectedSession(id), undefined, 'removed source is never reused');
  assert.equal(client.selectedSession(id, main.id), undefined);
  next.removeSession(id, extra.id);
  assert.ok(existsSync(join(alternate, 'package.json')));
  assert.equal(next.bridge.sessions(id).length, 1);
  await client.bridge.refresh();
  assert.equal(client.selectedSession(id)?.id, next.selectedSession(id)?.id);
  assert.equal(client.selectedSession(id, extra.id), undefined);
});

test('tray totals follow only the last dispatched plan on both devices', async (t) => {
  const { host, id, client } = scenario(t);
  const server = await host.serve();
  try {
    await client.pair(server.url, host.invite([id], true).code, 'Tray');
    const worker = host.local();
    const caps = {
      ...host.scriptRuntime().environment,
      capacity: { cpu: 20, memoryMb: 32768 },
      trusted: [{ checkId: 'atlas.notes', projectId: id, policyVersion: 2 }],
    };
    const check = async (issues: number, passed: number) => {
      const jobs = await client.bridge.jobs(id);
      assert.deepEqual(host.bridge.planCounts(id), { issues, passed });
      assert.deepEqual(client.state.get('plan-counts.' + id), { issues, passed });
      assert.deepEqual(await client.bridge.jobs(id), jobs);
      assert.ok(Array.isArray(await client.remote().request(id, 'jobs')));
    };
    host.plan(id, { reserve: true, milestone: 'full' });
    await worker.complete((await worker.claim(caps))!, { status: 'failed', summary: 'Old failure' });
    host.plan(id, { milestone: 'release' });
    await check(1, 0);
    host.plan(id, { reserve: true, milestone: 'full' });
    await check(0, 0);
    await worker.complete((await worker.claim(caps))!, { status: 'passed', summary: 'Latest passed' });
    await check(0, 1);
    const next = host.plan(id, { reserve: true, milestone: 'full' });
    host.cancelJob(id, next.jobs[0].id);
    await check(0, 0);
  } finally {
    await server.close();
  }
});

test('a limited activity window leaves out-of-view checks, evidence and notices intact', async (t) => {
  const { host, id, restart } = scenario(t);
  const old = host.plan(id, { reserve: true });
  assert.equal(old.jobs.length, 1);
  for (let i = 0; i < 205; i++)
    host.queue.submit({
      projectId: id,
      snapshotId: old.plan.snapshotId,
      target: { platform: 'windows', workerId: 'disconnected' },
      checkId: 'fixture.pass',
    });
  const current = restart();
  assert.equal(current.delivery.pendingLocal(id).length, 0);
  assert.equal(await current.worker(current.local(), resources).tick(), 'accepted');
  const visible = current.reconcile(id, 200);
  assert.equal(visible.length, 200);
  assert.ok(visible.every((job) => job.status === 'pending'));
  assert.deepEqual(current.bridge.planCounts(id), { issues: 0, passed: 1 });
  assert.equal(current.gateStatus(id, old.plan.id, visible).verified, true);
  const [notice] = current.delivery.pendingLocal(id);
  assert.equal(notice.ref, old.plan.id);
  assert.deepEqual(current.delivery.pendingLocal('elsewhere'), []);
  assert.equal(current.delivery.update(id, notice.id, 'seen'), true);
  assert.deepEqual(current.reconcile(id, 0), []);
  assert.deepEqual(current.delivery.pendingLocal(id), []);
  assert.equal(current.reconcile(id).length, 206);
  assert.equal(current.gate(id, old.plan.id).verified, true);
});

test('a reserved plan survives restart without jobs and an exhausted plan offers a fresh verification', async (t) => {
  const { host, id, restart } = scenario(t);
  const task = host.plan(id, { reserve: true });
  const client = host.local();
  const env = host.scriptRuntime().environment;
  const caps = {
    ...env,
    capacity: { cpu: 20, memoryMb: 32768 },
    trusted: [{ checkId: 'atlas.notes', projectId: id, policyVersion: 2 }],
  };
  for (let i = 0; i < task.jobs[0].maxAttempts; i++) {
    const attempt = await client.claim(caps);
    assert.ok(attempt);
    assert.ok(await client.interrupt(attempt));
  }
  const blocked = host.gate(id, task.plan.id);
  assert.equal(blocked.verified, false);
  assert.match(blocked.blocked.join(' '), /Retry limit reached for atlas.notes/);
  assert.equal(blocked.pending.length, 1);
  assert.deepEqual(host.bridge.planCounts(id), { issues: 1, passed: 0 });
  const fresh = host.plan(id, { reserve: true, milestone: 'full' });
  assert.deepEqual(host.bridge.planCounts(id), { issues: 0, passed: 0 });
  assert.notEqual(fresh.jobs[0].id, task.jobs[0].id);
  const assigned = await client.claim(caps);
  assert.ok(assigned);
  await client.complete(assigned, { status: 'passed', summary: 'Simulated approval' });
  assert.equal(host.gate(id, fresh.plan.id).verified, true);
  assert.deepEqual(host.bridge.planCounts(id), { issues: 0, passed: 1 });
  assert.equal(host.gate(id, task.plan.id).verified, false);
  const verified = host.plan(id, { reserve: true });
  assert.equal(verified.jobs.length, 0);
  host.plan(id, { milestone: 'release' });
  const next = restart();
  assert.equal(next.state.get('last-plan.' + id), verified.plan.id);
  assert.equal(next.gate(id, verified.plan.id).verified, true);
});

test('upgrading a policy retires only queued checks and replans the current source without rewriting history', async (t) => {
  const { host, id, recipe, source, restart } = scenario(t);
  recipe.suites[0].resources!.memoryMb = 2048;
  const advance = () => {
    const p = host.policy.approve(id, host.policy.propose(id, recipe).id);
    host.policy.trust(id, p.version);
  };
  advance();
  const old = host.plan(id, { reserve: true, milestone: 'full', targets: [{ platform: 'windows' }] });
  const job = old.jobs[0];
  const independent = host.queue.submit({
    projectId: 'different',
    checkId: 'fixture.pass',
    target: { platform: 'any' },
    snapshotId: 'other',
    policyVersion: 1,
  });
  recipe.suites[0].resources!.memoryMb = 1280;
  advance();
  const app = restart();
  const retired = app.queue.inspect(id, job.id)!;
  assert.equal(retired.status, 'superseded');
  assert.deepEqual(app.bridge.planCounts(id), { issues: 0, passed: 0 });
  assert.equal(retired.supersededBy, 4);
  assert.equal(retired.resources.memoryMb, 2048);
  assert.equal(retired.policyVersion, 3);
  assert.equal(app.queue.inspect('different', independent.id)?.status, 'pending');
  assert.equal(app.queue.result(id, job.id), null);
  const gate = app.gate(id, old.plan.id);
  assert.equal(gate.verified, false);
  assert.equal(gate.pending.length, 0);
  assert.equal(gate.passed.length, 0);
  assert.equal(app.delivery.list(id)[0].status, 'stale');
  assert.throws(() => app.cancelJob(id, job.id), /queued/);
  assert.throws(
    () =>
      app.queue.submit({
        projectId: id,
        snapshotId: job.snapshotId,
        target: job.target,
        checkId: 'atlas.notes',
        policyVersion: 3,
      }),
    /Policy changed/,
  );
  const preview = app.replan(id, old.plan.id);
  assert.equal(preview.jobs.length, 0);
  assert.equal(preview.plan.milestone, 'full');
  assert.equal(preview.plan.checks[0].resources?.memoryMb, 1280);
  writeFileSync(join(source, 'renderer', 'notes.js'), '// new source');
  assert.throws(() => app.replan(id, old.plan.id, true, { inspected: preview.plan.id }), /changed/);
  const replacement = app.replan(id, old.plan.id, true);
  assert.equal(replacement.jobs.length, 1);
  assert.equal(replacement.jobs[0].target.platform, 'windows');
  assert.equal(replacement.jobs[0].resources.memoryMb, 1280);
  assert.notEqual(replacement.plan.snapshotId, old.plan.snapshotId);
  assert.equal(replacement.plan.version, 4);
  const trace = timeline([retired], [], Date.now());
  assert.equal(trace.active, false);
  assert.equal(trace.errors, 0);
  assert.equal(trace.waiting, 0);
});

test('an old running attempt may finish, while an interruption cannot recreate obsolete work', async (t) => {
  const { host, id, recipe } = scenario(t);
  const client = host.local();
  const caps = {
    ...host.scriptRuntime().environment,
    capacity: { cpu: 8, memoryMb: 8192 },
    trusted: [{ projectId: id, policyVersion: 2, checkId: 'atlas.notes' }],
  };
  const first = host.plan(id, { reserve: true, milestone: 'full' }).jobs[0];
  const second = host.plan(id, { reserve: true, milestone: 'full' }).jobs[0];
  const a = await client.claim(caps),
    b = await client.claim(caps);
  assert.ok(a && b);
  assert.throws(() => host.cancelJob(id, first.id), /queued/);
  host.policy.approve(id, host.policy.propose(id, recipe).id);
  assert.equal(host.queue.inspect(id, first.id)?.status, 'running');
  await client.complete(a, { status: 'passed', summary: 'OK' });
  await client.interrupt(b);
  assert.equal(host.queue.result(id, first.id)?.status, 'passed');
  assert.equal(host.gate(id, first.planId!).pending.length, 0);
  assert.equal(host.gate(id, first.planId!).verified, false);
  assert.equal(host.queue.inspect(id, second.id)?.status, 'superseded');
  assert.equal(host.queue.attempts(id, second.id)[0].status, 'interrupted');
  assert.equal(await client.claim(caps), null);
});

test('a cancelled routine releases deduplication and never takes credit for a later pass', async (t) => {
  const { host, id } = scenario(t);
  const first = host.plan(id, { reserve: true });
  const job = first.jobs[0];
  assert.throws(() => host.queue.cancel('unrelated', job.id), /queued/);
  assert.equal(host.cancelJob(id, job.id).status, 'cancelled');
  assert.equal(host.delivery.list(id)[0].status, 'stale');
  assert.equal(host.gate(id, first.plan.id).pending.length, 0);
  const next = host.replan(id, first.plan.id, true);
  assert.notEqual(next.jobs[0].id, job.id);
  assert.notEqual(next.plan.id, first.plan.id);
  assert.equal(await host.worker(host.local(), resources).tick(), 'accepted');
  assert.equal(host.gate(id, next.plan.id).verified, true);
  const original = host.gate(id, first.plan.id);
  assert.equal(original.verified, false);
  assert.equal(original.passed.length, 0);
  assert.match(original.blocked.join(' '), /cancelled/);
});

test('first upgrade repairs stale jobs beyond the Activity window and keeps current queued work', (t) => {
  const { host, id, recipe, restart } = scenario(t);
  const stale = host.plan(id, { reserve: true }).jobs[0];
  host.state.db.exec(
    'DROP TRIGGER zp_policy_upgrade; DROP TRIGGER zp_policy_retry; DROP TRIGGER zp_policy_dispatch; ALTER TABLE queue_jobs DROP COLUMN superseded_by; ALTER TABLE queue_jobs DROP COLUMN retirement',
  );
  const current = host.policy.approve(id, host.policy.propose(id, recipe).id);
  for (let i = 0; i < 205; i++)
    host.queue.submit({
      projectId: id,
      checkId: 'fixture.pass',
      target: { platform: 'any' },
      snapshotId: stale.snapshotId,
      policyVersion: current.version,
    });
  const app = restart();
  assert.equal(app.queue.inspect(id, stale.id)?.status, 'superseded');
  assert.equal(app.queue.list(id).filter((j) => j.status === 'pending').length, 205);
});

test('inspection distinguishes the same work on changed snapshots without disturbing active plans', (t) => {
  const { host, id, source } = scenario(t);
  const origin = { hostId: host.state.hostId, threadId: randomUUID() };
  const first = host.plan(id, { reserve: true, milestone: 'full' }, { origin });
  const inspect = () => host.plan(id, { milestone: 'full' }, { origin }).plan.overlaps?.[0];
  assert.deepEqual(inspect(), {
    planId: first.plan.id,
    snapshotId: first.plan.snapshotId,
    milestone: 'full',
    sameSnapshot: true,
    sameThread: true,
    queued: 1,
    running: 0,
  });
  assert.equal(host.plan(id, { milestone: 'full', lineage: 'other' }, { origin }).plan.overlaps, undefined);
  assert.equal(host.plan(id, { milestone: 'full' }).plan.overlaps?.[0].sameThread, false);
  writeFileSync(join(source, 'renderer', 'notes.js'), '// later edit');
  assert.equal(inspect()?.sameSnapshot, false);
  assert.equal(host.queue.list(id).length, 1);
  assert.equal(host.queue.inspect(id, first.jobs[0].id)?.status, 'pending');
});

test('agents can preview and cancel a plan queue without stopping claimed work or unrelated plans', async (t) => {
  const { host, id } = scenario(t);
  const first = host.plan(id, {
    reserve: true,
    milestone: 'full',
    targets: [{ platform: 'any' }, { platform: 'windows' }, { platform: 'linux' }],
  });
  const next = host.plan(id, { reserve: true, milestone: 'full' });
  const planId = first.plan.id;
  const cancel = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [resolve('dist/src/cli.js'), '--home', host.state.home, '-p', id, 'cancel', ...args],
      { encoding: 'utf8' },
    );
  for (const args of [
    [],
    ['--plan', 'unknown'],
    ['--plan', planId, '--all-pending'],
    [first.jobs[0].id, '--all-pending'],
  ]) {
    assert.equal(cancel(...args).status, 1);
  }
  const preview = cancel('--plan', planId, '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).count, 3);
  assert.equal(host.queue.pending(id).length, 4);
  const client = host.local();
  const a = await client.claim({
    ...host.scriptRuntime().environment,
    capacity: { cpu: 8, memoryMb: 8192 },
    trusted: [{ projectId: id, policyVersion: 2, checkId: 'atlas.notes' }],
  });
  assert.ok(a && first.jobs.some((j) => j.id === a.jobId));
  const result = cancel('--plan', planId);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).count, 2);
  assert.equal(host.cancelPending(id, { planId }).count, 0);
  for (const job of first.jobs)
    assert.equal(host.queue.inspect(id, job.id)?.status, job.id === a.jobId ? 'running' : 'cancelled');
  assert.equal(host.queue.inspect(id, next.jobs[0].id)?.status, 'pending');
  await client.complete(a, { status: 'passed', summary: 'OK' });
  const gate = host.gate(id, planId);
  assert.equal(gate.passed.length, 1);
  assert.equal(gate.pending.length, 0);
  assert.equal(gate.verified, false);
  assert.match(gate.blocked.join(' '), /cancelled/);
  assert.equal(host.plan(id, { milestone: 'full' }).plan.overlaps?.length, 1);
  assert.equal(cancel(next.jobs[0].id).status, 0);
  assert.equal(host.plan(id, { milestone: 'full' }).plan.overlaps, undefined);
});

test('plan cancellation skips shared checks and explicit project cancellation stays within the project', (t) => {
  const { host, id } = scenario(t);
  const a = host.plan(id, { reserve: true });
  const b = host.plan(id, { reserve: true, milestone: 'full' });
  const shared = a.jobs[0].id;
  host.state.db
    .prepare('INSERT INTO zp_plan_jobs(project,plan,job) VALUES (?,?,?)')
    .run(id, b.plan.id, shared);
  assert.deepEqual(host.cancelPending(id, { planId: a.plan.id }).shared, [shared]);
  assert.equal(host.queue.inspect(id, shared)?.status, 'pending');
  const fixture = host.submit(id, 'fixture.pass', { platform: 'any' });
  const other = host.queue.submit({
    projectId: 'other',
    checkId: 'fixture.pass',
    snapshotId: 'snapshot',
    target: { platform: 'any' },
  });
  assert.equal(host.cancelPending(id, { allPending: true }, true).count, 3);
  assert.equal(host.cancelPending(id, { allPending: true }).count, 3);
  assert.equal(host.queue.inspect(id, fixture.id)?.status, 'cancelled');
  assert.equal(host.queue.inspect('other', other.id)?.status, 'pending');
  assert.equal(host.queue.pending(id).length, 0);
});
