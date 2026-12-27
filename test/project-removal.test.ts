import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pairedClient } from '../src/app/companion.js';
import { Portal } from '../src/app/portal.js';
import { Requests } from '../src/app/requests.js';
import {
  fixture,
  ProtocolError,
  serve,
  type Capabilities,
  type ExtensionRequest,
} from '../src/queue/index.js';

const report: Capabilities = { platform: 'macos', arch: 'arm64', capacity: { cpu: 4, memoryMb: 4096 } };
const target = { platform: 'any' as const };

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-remove-')));
  const home = join(root, 'host');
  const host = new Portal(home);
  const peer = new Portal(join(root, 'peer'));
  const directory = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, 'index.html'), name);
    return path;
  };
  const path = directory('Atlas');
  const atlas = host.add(path);
  const other = host.add(directory('Sibling'));
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  const pair = async (extension?: (request: ExtensionRequest) => unknown) => {
    server = await serve(host.queue, { extension: extension ?? host.bridge.receive });
    const grant = host.invite([atlas.id, other.id], true);
    await peer.pair(server.url, grant.code, 'Test device');
    return server;
  };
  t.after(async () => {
    await server?.close();
    host.close();
    peer.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return { home, host, peer, path, atlas, other, directory, pair };
}

test('CLI removal detaches only the named checkout and a new enrollment starts clean', (t) => {
  const { home, host, path, atlas, other, directory } = setup(t);
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, '--json', 'project', ...args], {
        cwd: path,
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, ZIPORTAL_HOME: home, CODEX_THREAD_ID: '' },
      }),
    );
  const alternate = directory('alternate');
  const source = host.addSession(atlas.id, alternate);
  host.preferSession(atlas.id, source.id);
  const catalog = host.policy.export(atlas.id);
  const request = new Requests(host.state);
  const open = request.send({
    projectId: atlas.id,
    device: host.state.hostId,
    profile: 'default',
    action: 'open',
  });
  const invite = host.invite([atlas.id, other.id], true);
  const sibling = host.invite([other.id], true);
  host.state.set('selected', atlas.id);
  host.state.set('profile.' + atlas.id, 'sandbox');
  host.state.set('profile.' + other.id, 'sandbox');
  host.submit(atlas.id, 'fixture.pass', target);
  assert.equal(run('current').id, atlas.id);
  assert.throws(() => run('remove'), /missing required argument/i);
  assert.throws(() => run('remove', ''), /Unknown project/);
  assert.throws(() => run('remove', 'Unknown'), /Unknown project/);
  assert.equal(host.policy.list().length, 2);
  assert.deepEqual(run('remove', 'atlas'), { removed: atlas.id, name: 'Atlas', filesPreserved: true });
  assert.throws(() => run('current'), /Select a project/);
  assert.throws(() => run('remove', atlas.id), /Unknown project/);
  assert.deepEqual(run('list'), [other]);
  assert.equal(host.policy.resolve(path), undefined);
  assert.equal(host.state.get('selected'), undefined);
  assert.equal(host.state.get('profile.' + atlas.id), undefined);
  assert.equal(host.state.get('profile.' + other.id), 'sandbox');
  assert.equal(request.status(atlas.id, open.id), 'expired');
  assert.equal(host.delivery.list(atlas.id)[0].status, 'stale');
  assert.equal(host.state.get('source.' + invite.invitationId), undefined);
  assert.equal(host.state.get('source.' + sibling.invitationId), true);
  assert.deepEqual(host.previews.list(atlas.id), []);
  assert.equal(readFileSync(join(path, 'index.html'), 'utf8'), 'Atlas');
  assert.equal(readFileSync(join(alternate, 'index.html'), 'utf8'), 'alternate');
  assert.throws(() => host.policy.import(catalog), /coordinator project/);
  const next = run('add', path);
  assert.notEqual(next.id, atlas.id);
  assert.equal(run('current').id, next.id);
  assert.equal(host.previews.list(next.id).length, 1);
  assert.equal(host.queue.list(next.id).length, 0);
  assert.equal(
    host.policy.policy(next.id).suites.some((s) => s.script),
    false,
  );
});

test('removal with an active remote lease rolls the registration, session and invitation back together', async (t) => {
  const { host, peer, atlas, pair } = setup(t);
  await pair();
  const worker = pairedClient(peer);
  host.submit(atlas.id, 'fixture.pass', target);
  const lease = (await worker.claim(report))!;
  const invite = host.invite([atlas.id], true);
  const original = host.previews.list(atlas.id);
  assert.throws(() => host.removeProject(atlas.id), /active checks/);
  assert.deepEqual(host.project(atlas.id), atlas);
  assert.deepEqual(host.previews.list(atlas.id), original);
  assert.equal(host.state.get('source.' + invite.invitationId), true);
  assert.equal(await worker.complete(lease, fixture('fixture.pass')), 'accepted');
  assert.equal(host.removeProject(atlas.id).removed, atlas.id);
});

test('a pending completion cannot send after another process stops tracking', async (t) => {
  const { host, home, atlas } = setup(t);
  const origin = { hostId: host.state.hostId, threadId: randomUUID() };
  host.submit(atlas.id, 'fixture.pass', target, { origin, mode: 'codex' });
  const worker = host.local();
  await worker.complete((await worker.claim(report))!, fixture('fixture.pass'));
  host.reconcile(atlas.id);
  let sent = false;
  const separate = new Portal(home);
  try {
    await host.delivery.flush(atlas.id, {
      status: async () => {
        separate.removeProject(atlas.id);
        return 'idle';
      },
      send: async () => {
        sent = true;
        return '';
      },
    });
  } finally {
    separate.close();
  }
  assert.equal(sent, false);
  assert.equal(host.delivery.list(atlas.id)[0].status, 'stale');
});

test('local opt-out narrows a running companion, survives refresh and permits fresh untrusted pairing', async (t) => {
  const { host, peer, atlas, other, pair } = setup(t);
  const server = await pair();
  const worker = pairedClient(peer);
  peer.policy.trust(atlas.id, atlas.version);
  const original = host.policy.export(atlas.id);
  peer.removeProject(atlas.id);
  assert.deepEqual(worker.projectIds, [other.id]);
  assert.throws(() => peer.policy.import({ ...original, name: 'Changed' }), /Conflicting catalog/);
  assert.equal(host.project(atlas.id).id, atlas.id);
  host.submit(atlas.id, 'fixture.pass', target);
  const next = host.submit(other.id, 'fixture.pass', target);
  const lease = (await worker.claim(report))!;
  assert.equal(lease.jobId, next.id);
  await worker.complete(lease, fixture('fixture.pass'));
  assert.equal(await worker.claim(report), null);
  await peer.bridge.maintain();
  assert.deepEqual(
    peer.policy.list().map((p) => p.id),
    [other.id],
  );
  assert.equal(host.queue.list(atlas.id)[0].attemptCount, 0);
  peer.removeProject(other.id);
  assert.equal(peer.credentials(), undefined);
  assert.deepEqual(worker.projectIds, []);
  await peer.pair(server.url, host.invite([atlas.id], true).code, 'Rejoined device');
  assert.equal(peer.project(atlas.id).trusted, false);
  assert.equal(peer.project(atlas.id).checkout, undefined);
  await assert.rejects(worker.claim(report), /no longer active/);
});

test('coordinator removal withdraws only that grant and does not deny the entire paired device', async (t) => {
  const { host, peer, atlas, other, pair } = setup(t);
  await pair();
  const worker = pairedClient(peer);
  peer.policy.trust(atlas.id, atlas.version);
  peer.policy.trust(other.id, other.version);
  host.removeProject(atlas.id);
  host.submit(other.id, 'fixture.pass', target);
  await peer.bridge.maintain();
  assert.deepEqual(worker.projectIds, [other.id]);
  assert.equal(peer.bridge.revoked(worker.workerId), false);
  assert.equal(peer.project(atlas.id).trusted, false);
  assert.equal(peer.project(other.id).trusted, true);
  assert.equal(peer.state.get('shared.' + atlas.id), undefined);
  assert.equal(peer.state.get('shared.' + other.id), true);
  assert.equal(peer.bridge.sessions(atlas.id).length, 0);
  assert.equal(peer.state.get<unknown[]>('jobs.' + other.id)?.length, 1);
  const lease = (await worker.claim(report))!;
  assert.equal(lease.projectId, other.id);
  assert.equal(await worker.complete(lease, fixture('fixture.pass')), 'accepted');
  host.removeProject(other.id);
  await peer.bridge.maintain();
  assert.equal(peer.credentials(), undefined);
  assert.equal(peer.project(other.id).trusted, false);
});

test('a delayed catalog response cannot recreate an opted-out project', async (t) => {
  const { host, peer, atlas, other, pair } = setup(t);
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let block = false;
  await pair(async (req) => {
    const data = host.bridge.receive(req);
    if (block && req.projectId === atlas.id && req.path === 'catalog') {
      received.resolve();
      await release.promise;
    }
    return data;
  });
  block = true;
  peer.state.set('sessions.' + atlas.id, undefined);
  const pending = peer.bridge.refresh(atlas.id);
  await received.promise;
  const separate = new Portal(peer.state.home);
  try {
    separate.removeProject(atlas.id);
  } finally {
    separate.close();
    release.resolve();
  }
  await assert.rejects(pending, (error) => error instanceof ProtocolError && error.status === 410);
  assert.deepEqual(
    peer.policy.list().map((p) => p.id),
    [other.id],
  );
  assert.equal(peer.state.get('sessions.' + atlas.id), undefined);
  await peer.bridge.maintain();
});

test('a rollback that loses the registration before acquiring its lock leaves the offline copy alone', async (t) => {
  const { host, home, atlas, path } = setup(t);
  const store = join(home, '..', 'local');
  host.link(atlas.id, { store });
  host.publish(atlas.id, 'First');
  await host.sync(atlas.id, true);
  writeFileSync(join(path, 'index.html'), 'Second version');
  host.publish(atlas.id, 'Second');
  const after = await host.sync(atlas.id, true);
  const other = new Portal(home);
  const rollback = host.storage.rollback.bind(host.storage);
  host.storage.rollback = (...args) => {
    other.removeProject(atlas.id);
    return rollback(...args);
  };
  try {
    await assert.rejects(host.rollback(atlas.id), /Unknown project/);
    assert.equal(readFileSync(join(store, 'index.html'), 'utf8'), 'Second version');
    assert.equal(host.storage.status(atlas.id, store).snapshotId, after.snapshotId);
    const fresh = host.add(path);
    assert.throws(() => host.link(fresh.id, { store }), /another project/);
  } finally {
    other.close();
  }
});

test('a companion can relink its verified managed copy only after rejoining the same identity', async (t) => {
  const { host, home, peer, atlas, pair } = setup(t);
  const server = await pair();
  const store = join(home, '..', 'working');
  host.publish(atlas.id, 'Share checkpoint');
  peer.policy.trust(atlas.id, atlas.version);
  peer.link(atlas.id, { store });
  const current = await peer.sync(atlas.id, true);
  peer.bridge.enqueue(atlas.id, 'fixture.pass', target);
  peer.removeProject(atlas.id);
  assert.deepEqual(peer.bridge.requests(atlas.id), []);
  assert.equal(readFileSync(join(store, 'index.html'), 'utf8'), 'Atlas');
  peer.disconnect();
  await peer.pair(server.url, host.invite([atlas.id], true).code, 'Returning companion');
  assert.equal(peer.project(atlas.id).store, undefined);
  renameSync(store, store + '-preserved');
  assert.throws(() => peer.link(atlas.id, { store }), /original snapshot directory/);
  mkdirSync(store);
  assert.throws(() => peer.link(atlas.id, { store }), /replaced|identity|directory|source/i);
  renameSync(store, store + '-empty');
  renameSync(store + '-preserved', store);
  const linked = peer.link(atlas.id, { store });
  assert.equal(linked.store, store);
  assert.equal(linked.trusted, false);
  assert.equal(peer.storage.status(atlas.id, store).snapshotId, current.snapshotId);
});

test('a matching name on a new project preserves the offline registration until explicitly removed', async (t) => {
  const { host, path, peer, atlas, other, pair } = setup(t);
  const server = await pair();
  host.submit(atlas.id, 'fixture.pass', target);
  await peer.bridge.maintain();
  host.removeProject(atlas.id);
  await peer.bridge.maintain();
  assert.deepEqual(peer.state.get('jobs.' + atlas.id), []);
  peer.disconnect();
  const replacement = host.add(path);
  const code = host.invite([replacement.id, other.id], true).code;
  await assert.rejects(
    peer.pair(server.url, code, 'Rejoining'),
    /already tracks.*Remove project.*Refresh projects/,
  );
  assert.equal(peer.project('Atlas').id, atlas.id);
  assert.deepEqual(pairedClient(peer).projectIds, [other.id]);
  host.submit(other.id, 'fixture.pass', target);
  await peer.bridge.maintain();
  assert.match(peer.bridge.catalogIssue!, /already tracks/);
  assert.equal(peer.state.get<unknown[]>('jobs.' + other.id)?.length, 1);
  peer.removeProject(atlas.id);
  await peer.bridge.refresh();
  assert.equal(peer.bridge.catalogIssue, undefined);
  assert.equal(peer.project('Atlas').id, replacement.id);
  assert.equal(peer.project(replacement.id).trusted, false);
  assert.equal(peer.project(replacement.id).store, undefined);
});
