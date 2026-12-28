import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Companion, liveWorkers, maintenance, pairedClient, Presence } from '../src/app/companion.js';
import { Portal } from '../src/app/portal.js';
import { Requests } from '../src/app/requests.js';
import {
  fixture,
  PROTOCOL_VERSION,
  Queue,
  hostEnvironment,
  pair,
  remoteWorker,
  serve,
  setWorkerSettings,
  type Capabilities,
  type ServerHandle,
  type WorkerInfo,
} from '../src/queue/index.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const target = hostEnvironment().platform === 'windows' ? 'macos' : 'windows';
const desktop: Capabilities = {
  platform: target,
  arch: 'x64',
  desktop: true,
  capacity: { cpu: 4, memoryMb: 4096 },
};

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-remote-')));
  const a = new Portal(join(root, 'authority'));
  const b = new Portal(join(root, 'peer'));
  const cleanup: (() => Promise<void>)[] = [];
  const enroll = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, 'index.html'), '<p>Sample</p>');
    return a.add(path, name);
  };
  const p = enroll('alpha'),
    other = enroll('bravo');
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    b.close();
    a.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  async function listen() {
    const server = await a.serve();
    cleanup.push(server.close);
    return server;
  }
  return { root, a, b, p, other, cleanup, listen };
}

function run(home: string, ...args: string[]) {
  const env = { ...process.env, ZIPORTAL_HOME: home, CODEX_THREAD_ID: '', ZIPORTAL_PAIR_CODE: '' };
  const child = spawn(process.execPath, [cli, '--json', ...args], {
    env,
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '',
    errors = '';
  child.stdout.on('data', (part) => {
    out += part;
  });
  child.stderr.on('data', (part) => {
    errors += part;
  });
  const done = new Promise<{ code: number | null; out: string; errors: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, errors }));
  });
  return { child, done, output: () => out, errors: () => errors };
}

async function command(home: string, code: number, ...args: string[]) {
  const result = await run(home, ...args).done;
  assert.equal(result.code, code, JSON.stringify(result));
  return result.out.trim() ? JSON.parse(result.out) : result.errors;
}

async function eventually(check: () => boolean, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= end) assert.fail('Expected condition was not observed in time.');
    await delay(20);
  }
}

test('paired CLI inspect and result preserve scope, exit status, waiting and terminal interruptions', async (t) => {
  const { a, b, p, other, cleanup } = setup(t);
  let inspections = 0;
  const server = await serve(a.queue, {
    extension: (req) => {
      if (req.path === 'inspect') inspections++;
      return a.bridge.receive(req);
    },
  });
  cleanup.push(server.close);
  await b.pair(server.url, a.invite([p.id, other.id], false).code, 'Worker');
  const client = a.local([p.id]);
  const request = {
    projectId: p.id,
    target: { platform: 'any' as const },
    snapshotId: 'one',
    checkId: 'fixture.fail',
    origin: { hostId: a.state.hostId },
    dedupeKey: 'private',
  };
  const job = a.queue.submit(request);
  const read = (code: number, ...args: string[]) => command(b.state.home, code, '-p', p.id, ...args);
  assert.deepEqual(await read(2, 'result', job.id), { id: job.id, status: 'pending' });
  const first = (await client.claim(desktop))!;
  const visible = await read(0, 'inspect', job.id);
  assert.equal(visible.job.id, job.id);
  assert.equal(visible.job.origin, undefined);
  assert.equal(visible.job.dedupeKey, undefined);
  assert.equal(visible.attempts[0].id, first.attemptId);
  await client.complete(first, fixture('fixture.fail'));
  assert.equal((await read(1, 'result', job.id)).status, 'failed');
  for (const action of ['inspect', 'result']) {
    assert.match(await command(b.state.home, 1, '-p', other.id, action, job.id), /not found/);
  }
  const waiting = a.queue.submit({ ...request, checkId: 'fixture.pass' });
  const second = (await client.claim(desktop))!;
  inspections = 0;
  const waiter = read(0, 'result', waiting.id, '--wait', '4');
  await eventually(() => inspections >= 2);
  await client.complete(second, fixture('fixture.pass'));
  assert.equal((await waiter).status, 'passed');
  const exhausted = a.queue.submit({ ...request, snapshotId: 'interrupted' });
  for (let i = 0; i < exhausted.maxAttempts; i++) await client.interrupt((await client.claim(desktop))!);
  assert.equal((await read(2, 'result', exhausted.id, '--wait', '15')).status, 'exhausted');
});

test('local trust withdrawal preserves pairing, scoped projects and approvals on the other device', async (t) => {
  const { a, b, p, other, listen } = setup(t);
  const server = await listen();
  const pairing = await b.pair(server.url, a.invite([p.id, other.id], true).code, 'Companion');
  b.policy.trust(p.id, p.version);
  b.policy.trust(other.id, other.version);
  b.allowPreviewRequests(p.id, true);
  const withdraw = (revision: number, code: number) =>
    command(b.state.home, code, 'project', 'distrust', p.id, '--revision', String(revision));
  assert.match(await withdraw(p.version + 1, 1), /current revision/);
  assert.ok(b.project(p.id).trusted);
  assert.equal((await withdraw(p.version, 0)).trusted, false);
  await b.bridge.maintain();
  assert.equal(b.project(p.id).trusted, false);
  assert.equal(b.state.get('remote-preview.' + p.id), undefined);
  assert.equal(b.credentials()?.workerId, pairing.workerId);
  assert.ok(b.project(other.id).trusted);
  assert.ok(a.project(p.id).trusted);
  assert.ok(
    (await command(b.state.home, 0, 'project', 'trust', p.id, '--revision', String(p.version))).trusted,
  );
  assert.equal(b.state.get('remote-preview.' + p.id), undefined);
});

test('background catalog retry recovers initial pairing, stops a denied credential and permits a new grant', async (t) => {
  const { a, b, p, other, cleanup } = setup(t);
  const first = await a.serve();
  const credentials = await command(a.state.home, 0, '-p', p.id, 'invite', '--also', other.name)
    .then((invite) => pair(first.url, invite.code, 'Remote device'))
    .finally(first.close);
  b.state.set('credentials', credentials);
  await assert.rejects(b.bridge.maintain(100));
  assert.equal(b.policy.list().length, 0);
  const server = await a.serve({ port: Number(new URL(first.url).port) });
  cleanup.push(server.close);
  await assert.rejects(b.bridge.maintain(200));
  await b.bridge.maintain(2200);
  assert.equal(b.policy.list().length, 2);
  b.policy.trust(p.id, p.version);
  a.queue.revoke(credentials.workerId);
  await assert.rejects(maintenance(b), /authorization/);
  assert.equal(b.bridge.revoked(credentials.workerId), true);
  await assert.rejects(maintenance(b), /disconnect/);
  const loop = new Companion(b);
  try {
    await loop.update();
    assert.deepEqual(loop.errors, []);
    assert.equal((await command(b.state.home, 0, 'disconnect')).disconnected, true);
    assert.equal(b.credentials(), undefined);
    assert.equal(b.project(p.id).trusted, false);
    assert.equal(b.policy.list().length, 2);
    await b.pair(server.url, a.invite([p.id], false).code, 'Replacement');
    await loop.update();
    await maintenance(b);
    await eventually(() =>
      a.queue.workers(p.id).some((row) => row.id === b.credentials()?.workerId && row.online),
    );
    assert.equal(b.bridge.revoked(b.credentials()!.workerId), false);
  } finally {
    await loop.close();
  }
});

test('live presence is shared with fresh CLI processes, scoped by project and independent of test snooze', async (t) => {
  const { a, b, p, other, cleanup, listen } = setup(t);
  const server = await listen();
  const presence = new Presence(a);
  await presence.start();
  cleanup.push(() => presence.close());
  const client = remoteWorker(await pair(server.url, a.invite([p.id], true).code, 'Desktop'));
  const testOnly = remoteWorker(await pair(server.url, a.invite([p.id], false).code, 'Test-only'));
  const unseen = remoteWorker(await pair(server.url, a.invite([other.id], true).code, 'Other project'));
  a.queue.snooze(p.id, client.workerId, 'manual');
  await Promise.all([client.claim(desktop), testOnly.claim(desktop), unseen.claim(desktop)]);
  const devices: WorkerInfo[] = await command(a.state.home, 0, '-p', p.id, 'devices');
  assert.equal(devices.length, 2);
  assert.ok(devices.every((w) => w.online && w.capabilities?.platform === target));
  assert.equal(devices.find((w) => w.id === client.workerId)?.snooze, 'manual');
  assert.deepEqual(await liveWorkers(b, p.id), []);
  const reads = () => a.state.db.prepare('SELECT total_changes() AS n').get()!.n;
  const before = reads();
  await liveWorkers(a, p.id);
  await liveWorkers(a, p.id);
  assert.equal(reads(), before);
  const pending = await command(a.state.home, 0, '-p', p.id, 'preview', target);
  const requests = new Requests(a.state);
  assert.equal(requests.take(p.id, testOnly.workerId), null);
  assert.equal(requests.take(p.id, client.workerId)?.id, pending.requestId);
  requests.finish(p.id, client.workerId, pending.requestId, true);
  assert.equal(
    (await command(a.state.home, 0, '-p', p.id, 'preview-status', pending.requestId)).status,
    'done',
  );
  a.queue.revoke(client.workerId);
  assert.match(await command(a.state.home, 1, '-p', p.id, 'preview', target), /online desktop/);
  await presence.close();
  assert.ok((await command(a.state.home, 0, '-p', p.id, 'devices')).every((w: WorkerInfo) => !w.online));
});

test('a saved request ID remains usable when a submitted fixture is offline and then accepted', async (t) => {
  const { a, b, p, root, cleanup } = setup(t);
  const first = await a.serve();
  await b.pair(first.url, a.invite([p.id], true).code, 'Sample');
  b.policy.trust(p.id, p.version);
  b.link(p.id, { store: join(root, 'local') });
  a.publish(p.id, 'Preview');
  await b.sync(p.id, true);
  await first.close();
  const request = await command(b.state.home, 0, '-p', p.id, 'submit', 'fixture.pass');
  assert.equal(request.queuedLocally, true);
  assert.equal((await command(b.state.home, 2, '-p', p.id, 'result', request.id)).status, 'pending');
  const server = await a.serve({ port: Number(new URL(first.url).port) });
  cleanup.push(server.close);
  await maintenance(b);
  const sent = (await command(b.state.home, 0, '-p', p.id, 'inspect', request.id)).job;
  assert.equal(sent.projectId, p.id);
  const device = a.local([p.id]);
  await device.complete((await device.claim(desktop))!, fixture('fixture.pass'));
  assert.equal((await command(b.state.home, 0, '-p', p.id, 'result', request.id)).jobId, sent.id);
  const stale = b.bridge.enqueue(p.id, 'fixture.pass', { platform: 'any' });
  b.disconnect();
  await b.pair(server.url, a.invite([p.id], true).code, 'New sample');
  await maintenance(b);
  assert.equal(a.queue.list(p.id).length, 1);
  assert.match(await command(b.state.home, 1, '-p', p.id, 'result', stale.id), /previous pairing/);
});

test(
  'long-running paired CLI starts offline, reconnects and processes the original pending fixture',
  { timeout: 20_000 },
  async (t) => {
    const { a, b, p, cleanup } = setup(t);
    const first = await a.serve();
    try {
      await b.pair(first.url, a.invite([p.id], false).code, 'Sample worker');
    } finally {
      await first.close();
    }
    const task = a.queue.submit({
      projectId: p.id,
      target: { platform: 'any' },
      snapshotId: 'sample',
      checkId: 'fixture.pass',
    });
    const worker = run(b.state.home, 'worker', '--paired');
    let server: ServerHandle | undefined;
    try {
      await eventually(
        () => worker.output().includes('workerId') && worker.errors().includes('ECONNREFUSED'),
      );
      assert.equal(worker.child.exitCode, null);
      server = await a.serve({ port: Number(new URL(first.url).port) });
      cleanup.push(server.close);
      await eventually(() => a.queue.result(p.id, task.id)?.status === 'passed', 12_000);
      assert.equal(a.queue.events(p.id).length, 1);
    } finally {
      if (worker.child.exitCode === null) worker.child.kill('SIGTERM');
      await worker.done;
    }
  },
);

test('disconnect during an in-flight pull returns the lease and invalidates the retained client', async (t) => {
  const { a, b, p, listen } = setup(t);
  const server = await listen();
  await b.pair(server.url, a.invite([p.id], false).code, 'Device');
  const task = a.queue.submit({
    projectId: p.id,
    target: { platform: 'any' },
    snapshotId: 'sample',
    checkId: 'fixture.pass',
  });
  const remote = b.remote();
  let claims = 0;
  b.remote = () => ({
    ...remote,
    claim: async (caps) => {
      claims++;
      const assignment = await remote.claim(caps);
      b.disconnect();
      return assignment;
    },
  });
  const client = pairedClient(b);
  await assert.rejects(client.claim(desktop), /no longer active/);
  assert.equal(a.queue.inspect(p.id, task.id)?.status, 'pending');
  assert.equal(a.queue.attempts(p.id, task.id)[0].status, 'interrupted');
  await assert.rejects(client.claim(desktop), /no longer active/);
  assert.equal(claims, 1);
});

test('enrolling another project preserves active checks and testing off only blocks new admissions', async (t) => {
  const { a, p, root } = setup(t);
  const oldWorker = a.worker.bind(a);
  let started = false,
    release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const approved = { projectId: p.id, checkId: 'test.owned', policyVersion: 1 };
  a.worker = (client, options) =>
    oldWorker(client, {
      ...options,
      trusted: [approved],
      pollMs: 10,
      power: () => ({ plugged: true }),
      sample: () => ({ cpu: 8, totalMb: 8192, freeMb: 8192, load: 0 }),
      runner: async (_task, signal) => {
        started = true;
        await hold;
        signal.throwIfAborted();
        return fixture('fixture.pass');
      },
    });
  const active = a.queue.submit({ ...approved, target: { platform: 'any' }, snapshotId: 'sample' });
  const companion = new Companion(a);
  try {
    await companion.update();
    await eventually(() => started);
    const folder = join(root, 'later');
    mkdirSync(folder);
    writeFileSync(join(folder, 'index.html'), '<p>New</p>');
    const project = a.add(folder, 'Later');
    const signal = new AbortController();
    try {
      await Promise.race([
        companion.update(),
        delay(2000, undefined, { signal: signal.signal }).then(() =>
          assert.fail('Enrollment blocked on existing work'),
        ),
      ]);
    } finally {
      signal.abort();
    }
    setWorkerSettings(a.state.db, { enabled: false });
    const waiting = a.queue.submit({
      projectId: project.id,
      target: { platform: 'any' },
      snapshotId: 'another',
      checkId: 'fixture.pass',
    });
    await eventually(() => a.queue.workers(p.id)[0].capabilities?.unavailable === 'Testing off');
    release();
    await eventually(() => a.queue.inspect(p.id, active.id)?.status === 'passed');
    assert.equal(a.queue.inspect(project.id, waiting.id)?.attemptCount, 0);
    setWorkerSettings(a.state.db, { enabled: true });
    await eventually(() => a.queue.inspect(project.id, waiting.id)?.status === 'passed');
    assert.equal(a.queue.attempts(p.id, active.id).length, 1);
  } finally {
    release();
    await companion.close();
  }
});

test('denial survives a new process, blocks automatic retries and can be cleared by a valid explicit refresh', async (t) => {
  const { a, b, p, listen } = setup(t);
  const server = await listen();
  const { workerId } = await b.pair(server.url, a.invite([p.id], false).code, 'Limited worker');
  await assert.rejects(b.bridge.fetchSnapshot(p.id, a.capture(p.id).id), /grant/);
  assert.equal(b.bridge.revoked(workerId), false, 'source permission and device denial are distinct');
  b.bridge.rejectCredentials(workerId);
  const reloaded = new Portal(b.state.home);
  const remote = reloaded.remote.bind(reloaded);
  let calls = 0;
  reloaded.remote = () => {
    calls++;
    return remote();
  };
  try {
    assert.equal(reloaded.bridge.revoked(workerId), true);
    await assert.rejects(reloaded.bridge.maintain(), /disconnect/);
    await assert.rejects(pairedClient(reloaded).claim(desktop), /no longer active/);
    assert.equal(calls, 1, 'only the explicit attempt constructed a client');
    await command(b.state.home, 0, 'project', 'refresh');
    assert.equal(b.bridge.revoked(workerId), false);
    assert.equal(await pairedClient(reloaded).claim(desktop), null);
    a.queue.revoke(workerId);
    await assert.rejects(pairedClient(b).claim(desktop), /authorization/);
    assert.equal(reloaded.bridge.revoked(workerId), true);
    await assert.rejects(reloaded.bridge.maintain(), /disconnect/);
    assert.match(await command(b.state.home, 1, 'project', 'refresh'), /authorization/);
    assert.equal(reloaded.bridge.revoked(workerId), true);
    b.disconnect();
    const next = await b.pair(server.url, a.invite([p.id], false).code, 'New worker');
    assert.equal(reloaded.bridge.revoked(next.workerId), false);
    await reloaded.bridge.maintain();
  } finally {
    reloaded.close();
  }
});

test('a disconnect or interruption during a blob transfer prevents further downloads and manifest registration', async (t) => {
  const { a, b, p, listen } = setup(t);
  const server = await listen();
  writeFileSync(join(p.checkout!, 'large.bin'), Buffer.alloc(1024 * 1024 + 1, 8));
  const manifest = a.capture(p.id);
  for (const interruption of ['disconnect', 'abort']) {
    await b.pair(server.url, a.invite([p.id], true).code, 'Peer');
    b.policy.trust(p.id, p.version);
    const remote = b.remote();
    const controller = new AbortController();
    let blobs = 0;
    const client = {
      ...remote,
      async request<T>(id: string, path: string, body?: unknown) {
        const data = await remote.request<T>(id, path, body);
        if (path === 'blob') {
          blobs++;
          if (interruption === 'disconnect') b.disconnect();
          else controller.abort();
        }
        return data;
      },
    };
    const missing = b.storage.missing(manifest);
    await assert.rejects(
      b.bridge.fetchSnapshot(p.id, manifest.id, client, controller.signal),
      /pairing changed|aborted/i,
    );
    assert.equal(blobs, 1);
    assert.deepEqual(b.storage.missing(manifest), missing);
    assert.throws(() => b.storage.manifest(p.id, manifest.id), /not found/);
    b.disconnect();
  }
});

test('a lost fixture acknowledgement and policy change survive coordinator restart without a duplicate', async (t) => {
  const { a, b, p, root } = setup(t);
  const server = await a.serve();
  let listening = true;
  try {
    await b.pair(server.url, a.invite([p.id], true).code, 'Requester');
    b.policy.trust(p.id, p.version);
    b.link(p.id, { store: join(root, 'synced') });
    a.publish(p.id, 'Preview');
    await b.sync(p.id, true);
    const pending = b.bridge.enqueue(p.id, 'fixture.pass', { platform: 'any' });
    const original = await b.remote().request<string>(p.id, 'submit', pending);
    assert.equal(b.bridge.requests(p.id)[0].jobId, undefined);
    assert.equal(a.queue.list(p.id).length, 1);
    await server.close();
    listening = false;
    const restarted = new Portal(a.state.home);
    try {
      const recipe = restarted.policy.policy(p.id);
      recipe.rules[0].id = 'updated';
      const proposal = restarted.policy.propose(p.id, recipe);
      assert.ok(restarted.policy.approve(p.id, proposal.id).version > p.version);
      const reopened = await restarted.serve({ port: Number(new URL(server.url).port) });
      try {
        await b.bridge.maintain();
        assert.equal(b.bridge.requests(p.id)[0].jobId, original);
        await assert.rejects(
          b.remote().request(p.id, 'submit', { ...pending, checkId: 'fixture.fail' }),
          /already used/,
        );
        assert.equal(restarted.queue.list(p.id).length, 1);
        const client = restarted.local([p.id]);
        await client.complete((await client.claim(desktop))!, fixture('fixture.pass'));
        assert.equal((await b.bridge.result(p.id, original))?.status, 'passed');
      } finally {
        await reopened.close();
      }
    } finally {
      restarted.close();
    }
  } finally {
    if (listening) await server.close();
  }
});

test('Overview uses the same eligible queue head on the coordinator and companion', async (t) => {
  const { a, b, p, listen } = setup(t);
  const server = await listen();
  await b.pair(server.url, a.invite([p.id], true).code, 'Reader');
  const worker = a.queue.localWorker('notebook', [p.id]);
  const report: Capabilities = { platform: 'windows', arch: 'x64', capacity: { cpu: 4, memoryMb: 2048 } };
  assert.equal(await worker.claim(report), null);
  const submit = (
    snapshotId: string,
    platform: 'macos' | 'windows',
    memoryMb = 512,
    exclusive: string[] = [],
  ) =>
    a.queue.submit({
      projectId: p.id,
      snapshotId,
      checkId: 'fixture.pass',
      target: { platform },
      resources: { cpu: 1, memoryMb, exclusive },
    });
  submit('offline', 'macos');
  submit('large', 'windows', 8192);
  const first = submit('first', 'windows', 512, ['display']);
  submit('busy', 'windows', 512, ['display']);
  const second = submit('second', 'windows');
  for (const expected of [first, second]) {
    const local = a.bridge.displayJobs(p.id, a.queue.list(p.id), a.queue.workers(p.id));
    const remote = await b.bridge.jobs(p.id);
    for (const jobs of [local, remote]) {
      assert.deepEqual(
        jobs.filter((job) => job.queueHead).map((job) => job.id),
        [expected.id],
      );
    }
    assert.equal((await worker.claim(report))?.jobId, expected.id);
  }
  assert.ok(a.queue.list(p.id).every((job) => !job.queueHead));
});

test('conditional catalog and latest 200 jobs keep idle responses small and remain compatible with v1', async (t) => {
  const { a, b, p, cleanup } = setup(t);
  const sizes = { catalog: [] as number[], jobs: [] as number[] };
  let legacy = false;
  const server = await serve(a.queue, {
    extension: (req) => {
      const data = a.bridge.receive(legacy ? { ...req, body: undefined } : req);
      if (req.path === 'jobs' || req.path === 'catalog') {
        sizes[req.path].push(Buffer.byteLength(JSON.stringify({ version: PROTOCOL_VERSION, data })));
      }
      return data;
    },
  });
  cleanup.push(server.close);
  await b.pair(server.url, a.invite([p.id], true).code, 'Reader');
  const first = a.queue.submit({
    projectId: p.id,
    snapshotId: 'first',
    target: { platform: 'any' },
    checkId: 'fixture.fail',
  });
  for (let i = 0; i < 200; i++) {
    a.queue.submit({
      projectId: p.id,
      snapshotId: String(i).padStart(64, '0'),
      checkId: 'fixture.pass',
      target: { platform: 'windows', arch: 'x64' },
      policyVersion: p.version,
      origin: { hostId: 'private-origin' },
      dedupeKey: 'private-key',
    });
  }
  assert.equal(a.queue.list(p.id).length, 201);
  assert.equal(a.queue.list(p.id, 0).length, 0);
  assert.throws(() => a.queue.list(p.id, -1), /job limit/);
  const latest = await b.bridge.jobs(p.id);
  assert.equal(latest.length, 200);
  assert.equal(latest[0].id, a.queue.list(p.id, 1)[0].id);
  assert.ok(latest.every((row) => row.id !== first.id && !row.origin && !row.dedupeKey));
  const restarted = new Portal(b.state.home);
  const writes = () =>
    [a, restarted].map((portal) => portal.state.db.prepare('SELECT total_changes() AS n').get()!.n);
  try {
    const before = writes();
    await restarted.bridge.maintain();
    assert.deepEqual(writes(), before);
    assert.deepEqual(restarted.state.get('jobs.' + p.id), latest);
    const [full, idle] = sizes.jobs;
    assert.ok(full > 50_000 && idle < 128 && idle < full / 500);
    assert.ok(sizes.catalog[1] < 128 && sizes.catalog[1] < sizes.catalog[0]);
    t.diagnostic(
      'JSON response bytes for 200 jobs ' +
        full +
        ' to ' +
        idle +
        ', catalog ' +
        sizes.catalog[0] +
        ' to ' +
        sizes.catalog[1],
    );
    // A caller omitting the optional condition still gets an unwrapped array or catalog.
    assert.deepEqual(await b.remote().request(p.id, 'jobs'), latest);
    assert.equal((await b.remote().request<{ shared: boolean }>(p.id, 'catalog')).shared, true);
    const legacySize = sizes.catalog.at(-1);
    assert.equal(restarted.bridge.sessions(p.id)[0].primary, true);
    legacy = true;
    await restarted.bridge.maintain();
    assert.equal(sizes.jobs.at(-1), full);
    assert.equal(sizes.catalog.at(-1), legacySize);
    // A downgrade clears optional source capabilities once, then idle polling remains read-only.
    assert.equal(restarted.bridge.sessions(p.id)[0].primary, undefined);
    const downgraded = writes();
    await restarted.bridge.maintain();
    assert.deepEqual(writes(), downgraded);
  } finally {
    restarted.close();
  }
});

test('same-millisecond changes through another database connection and delayed readers cannot regress a job', async (t) => {
  const { a, b, p, listen } = setup(t);
  const server = await listen();
  await b.pair(server.url, a.invite([p.id], false).code, 'Reader');
  const source = new Portal(a.state.home),
    peer = new Portal(b.state.home);
  try {
    const now = Date.now();
    const writer = new Queue(source.state.db, { now: () => now });
    const client = writer.localWorker('device', [p.id]);
    const job = writer.submit({
      projectId: p.id,
      snapshotId: 'sample',
      target: { platform: 'any' },
      checkId: 'fixture.pass',
    });
    assert.equal((await b.bridge.jobs(p.id))[0].status, 'pending');
    const active = (await client.claim(desktop))!;
    const original = b.remote();
    let beforeReply = async () => {};
    let reads = 0;
    b.remote = () => ({
      ...original,
      async request<T>(id: string, path: string, body?: unknown) {
        const result = await original.request<T>(id, path, body);
        reads++;
        const action = beforeReply;
        beforeReply = async () => {};
        await action();
        return result;
      },
    });
    beforeReply = async () => {
      const running = (await peer.bridge.jobs(p.id))[0];
      assert.equal(running.status, 'running');
      assert.equal(running.updatedAt, job.createdAt);
      await client.complete(active, fixture('fixture.pass'));
      const passed = (await peer.bridge.jobs(p.id))[0];
      assert.equal(passed.status, 'passed');
      assert.equal(passed.updatedAt, job.createdAt);
    };
    const completed = await b.bridge.jobs(p.id);
    assert.equal(completed[0].status, 'passed');
    assert.equal(reads, 2);
    beforeReply = async () => peer.state.set('jobs.' + p.id, undefined);
    assert.deepEqual(await b.bridge.jobs(p.id), completed);
    assert.equal(reads, 4);
    assert.deepEqual(peer.state.get('jobs.' + p.id), completed);
    const stale = writer.submit({
      projectId: p.id,
      snapshotId: 'new',
      target: { platform: 'any' },
      checkId: 'fixture.fail',
    });
    assert.equal((await b.bridge.jobs(p.id)).length, 2);
    source.state.db.prepare('DELETE FROM queue_jobs WHERE id=?').run(stale.id);
    assert.deepEqual(await b.bridge.jobs(p.id), completed);
  } finally {
    peer.close();
    source.close();
  }
});

test('polls authenticate the current project, sessions and source grant before cache reuse', async (t) => {
  const { a, b, p, other, listen } = setup(t);
  const server = await listen();
  const invite = a.invite([p.id, other.id], true);
  const { workerId } = await b.pair(server.url, invite.code, 'Reader');
  const task = a.queue.submit({
    projectId: p.id,
    snapshotId: 'sample',
    target: { platform: 'any' },
    checkId: 'fixture.pass',
  });
  const rows = await b.bridge.jobs(p.id);
  assert.equal(rows[0].id, task.id);
  b.state.set('jobs.' + other.id, rows);
  b.state.set('sessions.' + other.id, b.bridge.sessions(p.id));
  await b.bridge.maintain();
  assert.deepEqual(b.state.get('jobs.' + other.id), []);
  assert.equal(b.bridge.sessions(other.id)[0].projectId, other.id);
  a.previews.forget(p.id, a.previews.list(p.id)[0].id);
  await b.bridge.refresh();
  assert.deepEqual(b.bridge.sessions(p.id), []);
  a.state.set('source.' + invite.invitationId, false);
  await b.bridge.refresh();
  assert.equal(b.state.get('shared.' + p.id), false);
  assert.deepEqual(b.bridge.sessions(other.id), []);
  b.state.set('shared.' + p.id, true);
  await b.bridge.refresh(p.id);
  assert.equal(b.state.get('shared.' + p.id), false);
  a.queue.revoke(workerId);
  await assert.rejects(b.bridge.jobs(p.id), /authorization/);
  await assert.rejects(b.bridge.refresh(), /authorization/);
  assert.equal(b.bridge.revoked(workerId), true);
});
