import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeviceDirectory, visibleDevices, type DeviceStatus } from '../src/app/device-status.js';
import { Portal } from '../src/app/portal.js';
import { PreviewRouting } from '../src/app/preview-routing.js';
import { Requests } from '../src/app/requests.js';
import { fixture, hostEnvironment, pair, ProtocolError, remoteWorker } from '../src/queue/index.js';
import type { PreviewAdapter } from '../src/storage/types.js';

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'zp-devices-')));
  const host = new Portal(join(root, 'coordinator'));
  const peer = new Portal(join(root, 'companion'));
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    peer.close();
    host.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const add = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, 'index.html'), '<p>Sample</p>');
    return host.add(path, name);
  };
  const project = add('first');
  const other = add('second');
  const sessionId = host.selectedSession(project.id)!.id;
  async function listen() {
    const routes = new PreviewRouting(host);
    cleanup.push(() => routes.close());
    const server = await host.serve();
    cleanup.push(server.close);
    return { url: server.url, requests: routes.requests };
  }
  return { root, host, peer, project, other, sessionId, listen };
}

const adapter: PreviewAdapter = {
  supportsSandbox: true,
  validate() {},
  start: (request) => 'private-' + request.id,
  stop() {},
};

test('a trusted companion exchanges verified snapshot IDs and only its running preview state', async (t) => {
  const { root, host, peer, project, sessionId, listen } = setup(t);
  const { id } = project;
  const { url, requests } = await listen();
  const { workerId } = await peer.pair(url, host.invite([id], true).code, 'Desktop');
  assert.equal(peer.bridge.devices.local(id, 'source').workspace, undefined);
  peer.policy.trust(id, project.version);
  peer.allowPreviewRequests(id, true);
  const { plan } = host.plan(id, { reserve: true });
  const worker = host.local([id]);
  const assignment = await worker.claim({ ...hostEnvironment(), capacity: { cpu: 4, memoryMb: 4096 } });
  assert.ok(assignment);
  await worker.complete(assignment, fixture('fixture.pass'));
  const published = host.publish(id, 'Verified', plan.id);
  peer.link(id, { store: join(root, 'offline') });
  await peer.sync(id);

  const local = await host.previews.launch(host.selectedSession(id)!, 'default', adapter);
  assert.deepEqual(host.bridge.devices.local(id, 'local').active, [{ sessionId, profile: 'default' }]);
  const client = peer.remote();
  const report = () => peer.bridge.devices.local(id, 'source');
  const reply = await client.request<DeviceStatus>(id, 'device.status', { report: report() });
  peer.bridge.devices.record(id, workerId, reply, true);
  assert.equal(peer.bridge.devices.read(id, workerId)?.workspace?.published, published.snapshotId);
  assert.equal(reply.platform, hostEnvironment().platform);
  assert.equal(reply.accepts, false);
  assert.deepEqual(reply.active, []);
  const remote = () => host.bridge.devices.read(id, workerId);
  assert.equal(remote()?.workspace?.snapshot, published.snapshotId);
  assert.equal(remote()?.workspace?.git.state, 'unmanaged');
  assert.equal(remote()?.accepts, true);
  assert.deepEqual(remote()?.active, []);
  assert.ok(!JSON.stringify([reply, remote()]).includes(root));

  const offline = join(root, 'offline');
  const moved = join(root, 'moved');
  renameSync(offline, moved);
  assert.equal(report().workspace?.snapshot, undefined);
  assert.equal(report().workspace?.recovery, true);
  writeFileSync(offline, 'replacement');
  const workspace = peer.bridge.devices.localWorkspace(peer.project(id));
  assert.equal(workspace.unavailable, true);
  assert.equal(workspace.store, undefined);

  const request = requests.send({
    projectId: id,
    device: workerId,
    sessionId,
    profile: 'sandbox',
    action: 'open',
  });
  assert.deepEqual(await client.request(id, 'preview.take'), request);
  const preview = await peer.previews.launch(peer.selectedSession(id)!, 'sandbox', adapter);
  await client.request(id, 'preview.receipt', { id: request.id, ok: true, report: report() });
  assert.equal(requests.status(id, request.id), 'done');
  assert.deepEqual(remote()?.active, [{ sessionId, profile: 'sandbox' }]);
  await peer.previews.stop(preview.id);
  await client.request(id, 'preview.release', { id: sessionId, report: report() });
  assert.deepEqual(remote()?.active, []);
  assert.equal(remote()?.workspace?.recovery, true);
  assert.equal(remote()?.workspace?.snapshot, undefined);
  rmSync(offline);
  renameSync(moved, offline);
  assert.equal(report().workspace?.snapshot, published.snapshotId);
  assert.equal(report().workspace?.recovery, false);
  assert.equal(requests.status(id, request.id), 'done');
  await host.previews.stop(local.id);
  peer.removeTrust(id, project.version);
  await client.request(id, 'device.status', { report: report() });
  assert.equal(remote()?.accepts, false);
  assert.equal(remote()?.workspace, undefined);
});

test('device status propagates unexpected storage failures', (t) => {
  const { root, host, project } = setup(t);
  host.link(project.id, { store: join(root, 'offline') });
  t.mock.method(host.storage, 'status', () => {
    throw new Error('Unexpected storage error');
  });
  assert.throws(() => host.bridge.devices.local(project.id, 'local'), /Unexpected storage error/);
});

test('renames follow the same pairing across projects and survive offline use without sharing source', async (t) => {
  const { host, peer, project, other, listen } = setup(t);
  const ids = [project.id, other.id];
  const { url } = await listen();
  const { workerId } = await peer.pair(url, host.invite(ids, false).code, 'Travel laptop');
  const client = peer.remote();
  const previous = peer.credentials()!;
  // A pre-upgrade grant has a pairing name but no device-wide preference.
  peer.state.set('device-name', undefined);
  assert.equal(peer.bridge.devices.local(project.id, 'fixture').name, undefined);
  host.local(ids);
  host.renameDevice('  Studio Mac  ');
  peer.renameDevice('Portable · 工作');
  assert.deepEqual(peer.credentials(), { ...previous, deviceName: 'Portable · 工作' });
  const name = (id: string, worker: string) => host.queue.workers(id).find((w) => w.id === worker)?.name;
  assert.equal(name(project.id, workerId), 'Travel laptop');
  const exchange = async () => {
    const report = peer.bridge.devices.local(project.id, 'fixture');
    const reply = await client.request<DeviceStatus>(project.id, 'device.status', { report });
    peer.bridge.devices.record(project.id, workerId, reply, false);
    assert.equal(reply.workspace, undefined);
  };
  await exchange();
  for (const id of ids) {
    assert.equal(name(id, workerId), 'Portable · 工作');
    assert.equal(name(id, host.state.hostId), 'Studio Mac');
  }
  assert.equal(peer.bridge.devices.read(project.id, workerId)?.name, 'Studio Mac');
  peer.bridge.devices.record(project.id, workerId, { platform: 'macos', arch: 'arm64' }, false);
  peer.bridge.devices.clear();
  const offline = new DeviceDirectory(peer);
  assert.equal(offline.system(workerId)?.name, 'Studio Mac');
  assert.equal(offline.system('another-worker'), undefined);
  host.renameDevice('Office Mac');
  await exchange();
  assert.equal(offline.system(workerId)?.name, 'Office Mac');
  assert.equal(host.bridge.devices.read(project.id, workerId)?.workspace, undefined);
  peer.disconnect();
  assert.equal(peer.deviceName, 'Portable · 工作');
});

test('invalid and legacy reports cannot overwrite device names or rename another worker', async (t) => {
  const { host, project, listen } = setup(t);
  const { url } = await listen();
  const id = project.id;
  const first = remoteWorker(await pair(url, host.invite([id], false).code, 'First'));
  const second = remoteWorker(await pair(url, host.invite([id], false).code, 'Second'));
  const status = (name?: unknown) =>
    first.request(id, 'device.status', {
      workerId: second.workerId,
      report: { name, workerId: second.workerId, platform: 'windows', arch: 'x64' },
    });
  await status(' New name ');
  await status();
  for (const name of ['  ', 'a\nb', '\u200b', 'a\u202eb', 'x'.repeat(121)]) {
    assert.throws(() => host.renameDevice(name), /valid device name/);
    await status(name);
  }
  await status({ name: 'Forged' });
  assert.equal(host.deviceName, undefined);
  assert.deepEqual(
    host.queue.workers(id).map((w) => w.name),
    ['New name', 'Second'],
  );
  host.queue.revoke(first.workerId);
  await assert.rejects(status('Revoked rename'), ProtocolError);
  assert.equal(host.queue.workers(id)[0].name, 'New name');
});

test('device status authenticates the project and worker, and a fixture grant omits workspace data', async (t) => {
  const { host, project, other, sessionId, listen } = setup(t);
  const { url } = await listen();
  const id = project.id;
  const credentials = await pair(url, host.invite([id], false).code, 'Fixtures');
  const client = remoteWorker(credentials);
  const source = remoteWorker(await pair(url, host.invite([id], true).code, 'Source'));
  const body = {
    workerId: source.workerId,
    projectId: other.id,
    report: {
      platform: 'windows',
      arch: 'x64',
      accepts: true,
      active: [{ sessionId, profile: 'default' }],
      workspace: { git: { state: 'unmanaged' }, snapshot: 'a'.repeat(64) },
    },
  };
  const { platform, arch } = hostEnvironment();
  const reply = await client.request(id, 'device.status', body);
  assert.deepEqual(reply, { platform, arch, accepts: false, active: [] });
  assert.deepEqual(host.bridge.devices.read(id, client.workerId), {
    platform: 'windows',
    arch: 'x64',
    accepts: false,
    active: [],
  });
  assert.equal(host.bridge.devices.read(id, source.workerId), undefined);
  const denied = (error: unknown) => error instanceof ProtocolError && error.status === 403;
  await assert.rejects(client.request(id, 'preview.receipt', body), denied);
  await assert.rejects(source.request(other.id, 'device.status', body), denied);
  assert.equal(host.bridge.devices.read(other.id, source.workerId), undefined);
  const wrongDevice = remoteWorker({ ...credentials, workerId: source.workerId });
  await assert.rejects(wrongDevice.request(id, 'device.status', body), denied);
  host.removeTrust(id, project.version);
  assert.deepEqual(await source.request(id, 'device.status', body), reply);
  assert.equal(host.bridge.devices.read(id, source.workerId)?.workspace, undefined);
  for (const path of ['preview.receipt', 'preview.release']) {
    await source.request(id, path, { ...body, id: sessionId });
    assert.equal(host.bridge.devices.read(id, source.workerId)?.workspace, undefined);
    assert.notEqual(host.bridge.devices.read(id, source.workerId)?.accepts, true);
  }
  host.queue.revoke(source.workerId);
  await assert.rejects(source.request(id, 'device.status', body), denied);
});

test('reports discard private and foreign fields, expire independently, and never extend on invalid input', (t) => {
  const { host, project, other, sessionId } = setup(t);
  const foreign = host.selectedSession(other.id)!.id;
  let now = 100;
  const directory = new DeviceDirectory(host, () => now);
  const read = () => directory.read(project.id, 'laptop');
  const valid = { platform: 'windows', arch: 'x64', accepts: true };
  const report = {
    ...valid,
    token: 'private',
    workspace: {
      git: { state: 'not-git', token: 'private' },
      snapshot: 'b'.repeat(64),
      published: 'private',
      path: '/private',
      recovery: 'true',
    },
    active: [
      { sessionId, profile: 'sandbox', receipt: 'private' },
      { sessionId: foreign, profile: 'default' },
      { sessionId, profile: 'unexpected' },
      null,
    ],
  };
  directory.record(project.id, 'laptop', { ...report, workspace: [] }, true);
  assert.equal(read()?.workspace, undefined);
  assert.notEqual(read()?.accepts, true);
  directory.record(project.id, 'laptop', report, true);
  assert.deepEqual(read()?.active, [{ sessionId, profile: 'sandbox' }]);
  assert.equal(read()?.workspace?.snapshot, 'b'.repeat(64));
  assert.equal(read()?.workspace?.published, undefined);
  assert.equal(read()?.workspace?.recovery, false);
  assert.ok(!JSON.stringify(read()).includes('private'));
  assert.equal(directory.read(other.id, 'laptop'), undefined);
  assert.equal(directory.read(project.id, 'elsewhere'), undefined);
  const revision = 'a'.repeat(64);
  const live = { sessionId, profile: 'sandbox', revision };
  directory.record(project.id, 'laptop', { ...report, active: [{ ...live, restarting: true }] }, true);
  assert.deepEqual(read()?.active, [{ ...live, restarting: true }]);
  directory.record(project.id, 'laptop', { ...report, active: [{ ...live, restarting: 'private' }] }, true);
  assert.deepEqual(read()?.active, [live]);
  now += 15_999;
  directory.record(other.id, 'laptop', report, true);
  assert.deepEqual(directory.read(other.id, 'laptop')?.active, [{ sessionId: foreign, profile: 'default' }]);
  directory.record(project.id, 'laptop', { ...report, arch: '../private' }, true);
  directory.record(project.id, 'laptop', { ...report, platform: 'unexpected' }, true);
  assert.equal(read()?.accepts, true);
  now++;
  assert.equal(read(), undefined);
  assert.ok(directory.read(other.id, 'laptop'));
  directory.clear();
  assert.equal(directory.read(other.id, 'laptop'), undefined);
});

test('revoked entries retire after one hour or immediately on replacement, retaining historical attribution', (t) => {
  const { host, project } = setup(t);
  const pairDevice = (name: string) => host.queue.pair(host.invite([project.id], false).code, name).workerId;
  const old = pairDevice('Desktop');
  const sleeping = pairDevice('Offline');
  const rows = () => host.queue.workers(project.id);
  host.queue.revoke(old);
  const revokedAt = rows().find((d) => d.id === old)?.revokedAt;
  assert.ok(revokedAt);
  const ids = (now: number) => visibleDevices(rows(), now).map((d) => d.id);
  assert.deepEqual(ids(revokedAt + 3_599_999), [old, sleeping]);
  assert.deepEqual(ids(revokedAt + 3_600_000), [sleeping]);
  const replacement = pairDevice('Desktop');
  assert.deepEqual(ids(revokedAt + 1), [sleeping, replacement]);
  assert.ok(rows().some((d) => d.id === old && d.revoked));
});

test('recent preview requests follow the exact target, newest action and acknowledgement lifetime', (t) => {
  const { host, project, other, sessionId } = setup(t);
  let now = 100;
  const requests = new Requests(host.state, () => now);
  const target = {
    projectId: project.id,
    device: 'laptop',
    sessionId,
    profile: 'sandbox',
    action: 'open',
  } as const;
  const latest = () => requests.recent(project.id, target.device, sessionId, target.profile);
  const open = requests.send(target);
  assert.deepEqual(requests.take(project.id, target.device), open);
  requests.finish(project.id, 'other-device', open.id, true);
  assert.equal(latest()?.status, 'received');
  requests.finish(project.id, target.device, open.id, true);
  assert.deepEqual(latest(), { id: open.id, action: 'open', status: 'done' });
  const stop = requests.send({ ...target, action: 'stop' });
  assert.deepEqual(requests.take(project.id, target.device), stop);
  requests.send({ ...target, device: 'other-device' });
  requests.send({ ...target, projectId: other.id });
  requests.send({ ...target, sessionId: 'other-session' });
  requests.send({ ...target, profile: 'default' });
  assert.deepEqual(latest(), { id: stop.id, action: 'stop', status: 'received' });
  now = stop.expiresAt;
  assert.equal(latest()?.status, 'unconfirmed');
  assert.equal(requests.recent(project.id, target.device, sessionId, 'default')?.status, 'expired');
  assert.equal(requests.take(project.id, target.device), null);
  now += 30_000;
  assert.equal(latest(), undefined);
  assert.equal(requests.status(project.id, open.id), 'done');
});
