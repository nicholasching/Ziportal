import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  Queue,
  ProtocolError,
  pair,
  remoteWorker,
  serve,
  fixture,
  type Capabilities,
  type Submission,
} from '../src/queue/index.js';

const project = 'alpha';
const second = 'bravo';
const mac: Capabilities = { platform: 'macos', arch: 'arm64', capacity: { cpu: 4, memoryMb: 4096 } };
const pass: Submission = {
  projectId: project,
  checkId: 'fixture.pass',
  snapshotId: 'sample',
  target: { platform: 'any' },
};
const forbidden = (err: unknown) => err instanceof ProtocolError && err.status === 403;

test('expires and cancels invitations, accepts each one once, and stores bearer tokens as digests', async () => {
  const db = new DatabaseSync(':memory:');
  let now = 100;
  const queue = new Queue(db, { now: () => now });
  const expiring = queue.issuePairing([project], 50);
  const cancelled = queue.issuePairing([project]);
  assert.equal(queue.cancelPairing(cancelled.invitationId), true);
  assert.equal(queue.cancelPairing(cancelled.invitationId), false);
  assert.throws(() => queue.pair(cancelled.code, 'Worker'), forbidden);
  now = 150;
  assert.throws(() => queue.pair(expiring.code, 'Worker'), forbidden);
  const invite = queue.issuePairing([project]);
  assert.throws(() => queue.pair(invite.code, '\n'), /device name/);
  const credentials = queue.pair(invite.code.toLowerCase().replaceAll('-', ''), 'Example worker');
  assert.throws(() => queue.pair(invite.code, 'Example worker'), forbidden);
  assert.equal(queue.workers(project)[0].invitationId, invite.invitationId);
  assert.notEqual(db.prepare('SELECT token_hash FROM queue_devices').get()!.token_hash, credentials.token);
  assert.throws(() => queue.localWorker(credentials.workerId, [second]), forbidden);
  assert.deepEqual(queue.workers(second), []);
  const client = queue.authenticate(credentials.token);
  assert.equal(client.workerId, credentials.workerId);
  assert.throws(() => queue.authenticate('invalid'), forbidden);
  queue.revoke(credentials.workerId);
  await assert.rejects(client.claim(mac), forbidden);
  assert.throws(() => queue.authenticate(credentials.token), forbidden);
});

test('remote check privileges require a durable coordinator grant and matching local trust', async () => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db);
  const custom = { projectId: project, checkId: 'test.unit', policyVersion: 1 };
  const task = queue.submit({ ...pass, ...custom });
  const fixtureOnly = queue.pair(queue.issuePairing([project]).code, 'Fixture device');
  const allowed = queue.pair(queue.issuePairing([project], undefined, true).code, 'Project device');
  const restarted = new Queue(db);
  const report = { ...mac, trusted: [custom] };
  assert.equal(await restarted.authenticate(fixtureOnly.token).claim(report), null);
  assert.equal(await restarted.authenticate(allowed.token).claim(mac), null);
  assert.equal((await restarted.authenticate(allowed.token).claim(report))?.jobId, task.id);
});

test('scoped HTTP transport authenticates, reconnects, preserves identity, rejects replay and revokes mid-run', async (t) => {
  const db = new DatabaseSync(':memory:');
  const queue = new Queue(db);
  const latest = queue.issuePairing([project]);
  let server = await serve(queue);
  t.after(async () => {
    await server.close();
    db.close();
  });
  const credentials = await pair(server.url, latest.code, 'Sample laptop');
  assert.equal(credentials.deviceName, 'Sample laptop');
  assert.deepEqual(credentials.projectIds, [project]);
  const client = remoteWorker(credentials);
  await assert.rejects(pair(server.url, latest.code, 'Replay'), forbidden);
  await assert.rejects(remoteWorker({ ...credentials, token: 'b'.repeat(43) }).claim(mac), forbidden);
  await assert.rejects(remoteWorker({ ...credentials, workerId: 'other' }).claim(mac), forbidden);
  const foreign = queue.submit({ ...pass, projectId: second });
  assert.equal(await client.claim(mac), null);
  assert.equal(queue.inspect(second, foreign.id)?.status, 'pending');

  const task = queue.submit({ ...pass, origin: { hostId: 'internal' }, dedupeKey: 'private', clean: true });
  const assignment = (await client.claim(mac))!;
  assert.equal(assignment.jobId, task.id);
  assert.equal(assignment.clean, true);
  assert.equal('origin' in assignment, false);
  assert.equal('dedupeKey' in assignment, false);
  assert.equal(await client.renew(assignment), true);
  await server.close();
  const restarted = new Queue(db);
  server = await serve(restarted, { port: Number(new URL(server.url).port) });
  assert.equal(await client.complete(assignment, fixture('fixture.pass')), 'accepted');
  assert.equal(await client.complete(assignment, fixture('fixture.pass')), 'duplicate');
  assert.equal(restarted.events(project).length, 1);

  const newTask = restarted.submit(pass);
  const newAssignment = (await client.claim(mac))!;
  assert.equal(newAssignment.jobId, newTask.id);
  restarted.revoke(client.workerId);
  assert.equal(restarted.workers(project)[0].revoked, true);
  assert.equal(restarted.inspect(project, newTask.id)?.status, 'pending');
  assert.equal(restarted.attempts(project, newTask.id)[0].status, 'revoked');
  await assert.rejects(client.renew(newAssignment), forbidden);
  await assert.rejects(client.complete(newAssignment, fixture('fixture.pass')), forbidden);
  await assert.rejects(client.claim(mac), forbidden);
  const replacement = restarted.localWorker('replacement', [project]);
  assert.equal((await replacement.claim(mac))?.jobId, newTask.id);
});

test('extension receives authenticated scope and multi-megabyte responses while keeping private errors local', async (t) => {
  const queue = new Queue(new DatabaseSync(':memory:'));
  const calls: string[] = [];
  const bytes = 'a'.repeat(3 * 1024 ** 2);
  const server = await serve(queue, {
    extension: ({ workerId, projectId, path, body }) => {
      calls.push(path);
      if (path === 'private') throw new Error('local troubleshooting details');
      if (path === 'blob') return bytes;
      return { workerId, projectId, path, body };
    },
  });
  t.after(() => server.close());
  const client = remoteWorker(await pair(server.url, queue.issuePairing([project]).code, 'Device'));
  await assert.rejects(client.request(second, 'catalog'), forbidden);
  await assert.rejects(client.request(project, '../catalog'), /operation/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await client.request(project, 'catalog', { projectId: second }), {
    workerId: client.workerId,
    projectId: project,
    path: 'catalog',
    body: { projectId: second },
  });
  assert.equal(await client.request(project, 'blob'), bytes);
  await assert.rejects(client.request(project, 'private'), /Operation unavailable/);
  assert.deepEqual(calls, ['catalog', 'blob', 'private']);
  queue.revoke(client.workerId);
  await assert.rejects(client.request(project, 'catalog'), forbidden);
});

test('network surface defaults to loopback, rejects wildcard binds and limits HTTP to literal private peers', async () => {
  const queue = new Queue(new DatabaseSync(':memory:'));
  for (const host of ['0.0.0.0', '::', '192.168.1.1', 'localhost.example', '100.128.1.1']) {
    await assert.rejects(serve(queue, { host, allowTailnetHttp: true }), /Bind/);
  }
  await assert.rejects(serve(queue, { host: '100.64.1.1' }), /TLS/);
  const token = 't'.repeat(43);
  const factory = (url: string, allowTailnetHttp = false) =>
    remoteWorker({
      workerId: 'device',
      deviceName: 'Device',
      token,
      projectIds: [project],
      url,
      allowTailnetHttp,
    });
  for (const url of [
    'http://example.org',
    'http://100.128.0.1',
    'http://100.63.1.2',
    'http://100.66.1.3.example.org',
    'https://example.org',
    'file:///etc/passwd',
    'http://user:password@127.0.0.1',
    'http://127.0.0.1/blobs',
    'http://127.0.0.1/?x',
    'http://127.0.0.1/#fragment',
  ])
    assert.throws(() => factory(url, true));
  assert.throws(() => factory('http://100.127.255.255'));
  assert.doesNotThrow(() => factory('http://100.64.0.1', true));
  assert.doesNotThrow(() => factory('http://[fd7a:115c:a1e0::1]', true));
  assert.doesNotThrow(() => factory('https://example-device.example.ts.net'));
});

test('protocol rejects unpaired, browser-originated and malformed requests without exposing an admin API', async (t) => {
  const queue = new Queue(new DatabaseSync(':memory:'));
  const server = await serve(queue);
  t.after(() => server.close());
  for (const [op, expected] of [
    ['claim', 403],
    ['submit', 403],
    ['revoke', 403],
    ['pair', 400],
  ] as const) {
    const response = await fetch(server.url + '/v1/' + op, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: op === 'pair' ? 'not JSON' : '{}',
    });
    assert.equal(response.status, expected, op);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(
    (
      await fetch(server.url + '/v1/pair', {
        method: 'POST',
        headers: { Origin: 'https://example.org', 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    403,
  );
  assert.equal((await fetch(server.url + '/v1/pair')).status, 403);
});
