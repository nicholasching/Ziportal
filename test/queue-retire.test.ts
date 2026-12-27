import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  fixture,
  pair,
  ProtocolError,
  Queue,
  remoteWorker,
  serve,
  type Assignment,
  type Capabilities,
  type Submission,
} from '../src/queue/index.js';

const project = 'alpha',
  sibling = 'alpha-next',
  other = 'third';
const report: Capabilities = { platform: 'macos', arch: 'arm64', capacity: { cpu: 8, memoryMb: 8192 } };
const task = (projectId: string): Submission => ({
  projectId,
  snapshotId: 'sample',
  checkId: 'fixture.pass',
  target: { platform: 'any' },
});
const status = (code: number) => (error: unknown) => error instanceof ProtocolError && error.status === code;
const denied = status(403),
  gone = status(410),
  busy = status(409);

test('retirement waits for leases, reconciles expiry and preserves the history and live work of siblings', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 100;
  const queue = new Queue(db, { now: () => now, leaseMs: 100 });
  const worker = queue.localWorker('device', [project, sibling]);
  const earlier = queue.submit(task(project));
  const prior = (await worker.claim(report))!;
  assert.equal(await worker.complete(prior, fixture('fixture.pass')), 'accepted');
  const history = queue.result(project, earlier.id);
  const original = { ...task(project), dedupeKey: 'repeat' };
  const active = queue.submit(original);
  const stale = (await worker.claim(report))!;
  const waiting = queue.submit(task(project));
  const invite = queue.issuePairing([project, sibling], undefined, true);
  const single = queue.issuePairing([project]);
  const retained = queue.issuePairing([sibling]);
  assert.throws(() => queue.retire(project), busy);
  assert.equal(await worker.renew(stale), true);
  assert.equal(queue.workers(project).length, 1);
  now = 150;
  const parallel = queue.submit(task(sibling));
  const live = (await worker.claim(report, [sibling]))!;
  assert.equal(live.jobId, parallel.id);
  now = 200;
  assert.deepEqual(queue.retire(project), [invite.invitationId, single.invitationId]);
  assert.deepEqual(queue.retire(project), []);
  assert.deepEqual(queue.workers(project), []);
  assert.equal(queue.workers(sibling).length, 1);
  assert.equal(queue.attempts(project, active.id)[0].status, 'expired');
  assert.equal(queue.inspect(project, active.id)?.status, 'exhausted');
  assert.equal(queue.inspect(project, waiting.id)?.status, 'exhausted');
  assert.equal(queue.inspect(project, waiting.id)?.attemptCount, 0);
  assert.deepEqual(queue.result(project, earlier.id), history);
  assert.equal(queue.events(project).length, 1);
  assert.equal(await worker.claim(report), null);
  for (const data of [prior, stale]) {
    await assert.rejects(worker.renew(data), gone);
    await assert.rejects(worker.interrupt(data), gone);
    await assert.rejects(worker.complete(data, fixture('fixture.pass')), gone);
  }
  assert.equal(await worker.complete(live, fixture('fixture.pass')), 'accepted');
  assert.equal(queue.result(sibling, parallel.id)?.status, 'passed');
  assert.throws(() => queue.submit(original), gone);
  assert.throws(() => queue.issuePairing([project, sibling]), gone);
  assert.throws(() => queue.localWorker('new', [other, project]));
  assert.deepEqual(queue.workers(other), []);
  assert.throws(() => queue.pair(invite.code, 'Stale'), denied);
  assert.throws(() => queue.pair(single.code, 'Stale'), denied);
  assert.equal(
    db.prepare('SELECT 1 FROM queue_custom_grants WHERE invitation_id=?').get(invite.invitationId),
    undefined,
  );
  assert.deepEqual(queue.pair(retained.code, 'Remaining').projectIds, [sibling]);
});

test('retirement composes with outer rollback and blocks stale clients across connections and restarts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-retirement-'));
  const file = join(root, 'queue.sqlite');
  const first = new DatabaseSync(file),
    second = new DatabaseSync(file);
  let third: DatabaseSync | undefined;
  t.after(() => {
    first.close();
    if (second.isOpen) second.close();
    third?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const stale = new Queue(first),
    owner = new Queue(second);
  const local = stale.localWorker('local', [project, sibling]);
  const shared = owner.pair(owner.issuePairing([project, sibling], undefined, true).code, 'Shared');
  const restricted = owner.pair(owner.issuePairing([other]).code, 'Restricted');
  const remote = stale.authenticate(shared.token, ({ projectId }) => projectId);
  const invite = owner.issuePairing([project]);
  const waiting = stale.submit(task(project));
  second.exec('BEGIN IMMEDIATE');
  assert.deepEqual(owner.retire(project), [invite.invitationId]);
  second.exec('ROLLBACK');
  assert.equal(await remote.request(project, 'catalog'), project);
  assert.deepEqual(owner.retire(project), [invite.invitationId]);
  second.close();
  third = new DatabaseSync(file);
  const restarted = new Queue(third);
  assert.equal(await local.claim(report), null);
  assert.equal(await remote.claim(report), null);
  assert.equal(stale.inspect(project, waiting.id)?.attemptCount, 0);
  assert.throws(() => stale.submit(task(project)), gone);
  assert.throws(() => stale.localWorker('local', [project]));
  await assert.rejects(remote.request(project, 'catalog'), gone);
  await assert.rejects(local.request(project, 'jobs'), gone);
  assert.equal(await remote.request(sibling, 'catalog'), sibling);
  const resumed = restarted.authenticate(shared.token);
  assert.deepEqual(resumed.projectIds, [sibling]);
  await assert.rejects(resumed.request(project, 'catalog'), gone);
  await assert.rejects(restarted.authenticate(restricted.token).request(project, 'catalog'), denied);
  const custom = { projectId: sibling, checkId: 'approved.test', policyVersion: 2 };
  const kept = restarted.submit({ ...task(sibling), ...custom });
  assert.equal((await remote.claim({ ...report, trusted: [custom] }))?.jobId, kept.id);
  restarted.revoke(shared.workerId);
  await assert.rejects(remote.request(project, 'catalog'), denied);
  await assert.rejects(resumed.claim(report), denied);
});

test('an extension that resolves after retirement cannot leak the old response', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new Queue(db);
  const gate = Promise.withResolvers<void>();
  const worker = queue.localWorker('local', [project, sibling], 'Local', async ({ projectId }) => {
    await gate.promise;
    return projectId;
  });
  const old = worker.request(project, 'catalog');
  const otherRequest = worker.request(sibling, 'catalog');
  queue.retire(project);
  gate.resolve();
  await assert.rejects(old, gone);
  assert.equal(await otherRequest, sibling);
});

test('HTTP pulls narrow server grants, support empty and legacy requests and preserve unrelated scopes', async (t) => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db);
  const server = await serve(queue, { extension: ({ projectId }) => projectId });
  t.after(async () => {
    await server.close();
    db.close();
  });
  const credentials = await pair(server.url, queue.issuePairing([project, sibling]).code, 'Worker');
  const limited = remoteWorker({ ...credentials, projectIds: [sibling] });
  const outsider = remoteWorker(await pair(server.url, queue.issuePairing([other]).code, 'Other'));
  const first = queue.submit(task(project));
  const privateJob = queue.submit(task(other));
  const second = queue.submit(task(sibling));
  const raw = async (projectIds?: unknown) =>
    fetch(server.url + '/v1/claim', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + credentials.token, 'content-type': 'application/json' },
      body: JSON.stringify({ workerId: credentials.workerId, capabilities: report, projectIds }),
    });
  for (const invalid of [null, 'alpha', ['*'], Array(257).fill(project)]) {
    const response = await raw(invalid);
    assert.equal(response.status, 400);
    await response.text();
  }
  assert.equal((await (await raw([other])).json()).data, null);
  assert.equal(await limited.claim(report, []), null);
  assert.equal(await limited.claim(report, [project, other]), null);
  const scoped = (await limited.claim(report))!;
  assert.equal(scoped.jobId, second.id);
  assert.equal(queue.workers(project)[0].online, false);
  assert.equal(queue.workers(sibling)[0].online, true);
  assert.equal(await limited.complete(scoped, fixture('fixture.pass')), 'accepted');
  const v1: Assignment = (await (await raw()).json()).data;
  assert.equal(v1.jobId, first.id);
  const full = remoteWorker(credentials);
  assert.equal(await full.complete(v1, fixture('fixture.pass')), 'accepted');
  queue.retire(project);
  await assert.rejects(full.request(project, 'catalog'), gone);
  await assert.rejects(full.complete(v1, fixture('fixture.pass')), gone);
  await assert.rejects(outsider.request(project, 'catalog'), denied);
  await assert.rejects(outsider.complete(v1, fixture('fixture.pass')), denied);
  assert.equal(await full.request(sibling, 'catalog'), sibling);
  assert.equal(queue.inspect(other, privateJob.id)?.attemptCount, 0);
  const next = queue.submit(task(sibling));
  assert.equal((await full.claim(report, [project, other, sibling]))?.jobId, next.id);
});

test('a legacy listener ignoring an opt-out gets the lease back without consuming more attempts', async (t) => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db);
  const authenticate = queue.authenticate.bind(queue);
  t.mock.method(queue, 'authenticate', (token: string) => {
    const worker = authenticate(token);
    return { ...worker, claim: (capabilities: Capabilities) => worker.claim(capabilities) };
  });
  const server = await serve(queue);
  t.after(async () => {
    await server.close();
    db.close();
  });
  const credentials = await pair(server.url, queue.issuePairing([project, sibling]).code, 'Worker');
  const old = queue.submit(task(project));
  const client = remoteWorker(credentials);
  await assert.rejects(client.claim(report, [sibling]), busy);
  await assert.rejects(client.claim(report, [sibling]), busy);
  assert.equal(queue.inspect(project, old.id)?.status, 'pending');
  assert.equal(queue.attempts(project, old.id).length, 1);
  assert.equal(queue.attempts(project, old.id)[0].status, 'interrupted');
  assert.equal((await client.claim(report))?.jobId, old.id);
});
