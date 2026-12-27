import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { ProtocolError, type WorkerClient } from '../src/queue/index.js';

const denied = (error: unknown) => error instanceof ProtocolError && error.status === 403;

function offlineNpm(root: string, destination: string, args = ['run', '--silent', 'dev']) {
  const npm =
    process.env.npm_execpath ??
    (process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      : undefined);
  return execFileSync(npm ? process.execPath : 'npm', [...(npm ? [npm] : []), ...args], {
    cwd: destination,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      npm_config_userconfig: join(root, 'npmrc'),
      npm_config_offline: 'true',
      npm_config_cache: join(root, 'offline-cache'),
      npm_config_update_notifier: 'false',
    },
  }).trim();
}

function installFixture(root: string, checkout: string) {
  const dependency = join(root, 'lib');
  mkdirSync(dependency);
  writeFileSync(join(dependency, 'package.json'), JSON.stringify({ name: 'demo-lib', version: '1.0.0' }));
  writeFileSync(join(dependency, 'index.js'), "module.exports = value => 'loaded: ' + value");
  offlineNpm(root, dependency, ['pack', '--silent', '--ignore-scripts']);
  const tar = readFileSync(join(dependency, 'demo-lib-1.0.0.tgz'));
  writeFileSync(join(checkout, 'demo-lib.tgz'), tar);
  const dependencies = { 'demo-lib': 'file:demo-lib.tgz' };
  const metadata = { name: 'sample', version: '1.0.0', dependencies };
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ ...metadata, scripts: { dev: 'node read.cjs' } }),
  );
  writeFileSync(
    join(checkout, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': metadata,
        'node_modules/demo-lib': {
          version: '1.0.0',
          resolved: 'file:demo-lib.tgz',
          integrity: 'sha512-' + createHash('sha512').update(tar).digest('base64'),
        },
      },
    }),
  );
  writeFileSync(
    join(checkout, 'read.cjs'),
    "console.log(require('demo-lib')(require('node:fs').readFileSync('version.txt','utf8')))",
  );
}

test('authorized companion resumes a chunked transfer, downloads a one-object update and rolls back offline', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zp-transfer-'));
  const checkout = join(root, 'checkout');
  const home = join(root, 'peer');
  const destination = join(root, 'offline');
  mkdirSync(checkout);
  writeFileSync(join(checkout, '00-anchor.txt'), 'complete before interruption');
  writeFileSync(join(checkout, '01-large.bin'), Buffer.alloc(1024 ** 2 + 7, 17));
  writeFileSync(join(checkout, 'empty.txt'), '');
  writeFileSync(join(checkout, '.env.local'), 'excluded');
  writeFileSync(join(checkout, 'version.txt'), 'verified');
  installFixture(root, checkout);
  const source = new Portal(join(root, 'authority'));
  let peer = new Portal(home);
  const listener = await source.serve();
  let online = true;
  t.after(async () => {
    if (online) await listener.close();
    source.close();
    peer.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const p = source.add(checkout);
  const { plan } = source.plan(p.id, { reserve: true });
  assert.throws(() => source.publish(p.id, 'pending', plan.id), /gate/);
  const worker = source.worker(source.local([p.id]), {
    power: () => ({ plugged: true }),
    sample: () => ({ cpu: 8, totalMb: 8192, freeMb: 8192, load: 0 }),
  });
  assert.equal(await worker.tick(), 'accepted');
  const publication = source.publish(p.id, 'ready', plan.id);
  const first = source.storage.manifest(p.id, publication.snapshotId);
  assert.equal(publication.verified, true);
  await peer.pair(listener.url, source.invite([p.id], true).code, 'Offline companion');
  peer.link(p.id, { store: destination });
  await assert.rejects(peer.sync(p.id), /trust/i);
  peer.policy.trust(p.id, p.version);

  const client = peer.remote();
  const interrupted: WorkerClient = {
    ...client,
    async request<T>(id: string, path: string, body?: unknown): Promise<T> {
      if (path === 'blob' && (body as { offset: number }).offset > 0) throw new Error('Network interruption');
      return client.request<T>(id, path, body);
    },
  };
  await assert.rejects(peer.bridge.fetchSnapshot(p.id, first.id, interrupted), /interruption/);
  assert.throws(() => peer.storage.manifest(p.id, first.id), /not found/);
  assert.ok(!existsSync(destination));
  peer.close();
  peer = new Portal(home);

  const requests: string[] = [];
  const read = source.storage.readBlob.bind(source.storage);
  t.mock.method(source.storage, 'readBlob', (project: string, snapshot: string, digest: string) => {
    requests.push(digest);
    return read(project, snapshot, digest);
  });
  const active = await peer.sync(p.id);
  assert.equal(active.snapshotId, first.id);
  assert.equal(active.prepared, true);
  assert.ok(!requests.includes(first.files['00-anchor.txt']), 'reuse fully downloaded objects after restart');
  assert.equal(requests.filter((hash) => hash === first.files['01-large.bin']).length, 2);
  assert.equal(readFileSync(join(destination, 'empty.txt')).length, 0);
  assert.equal(existsSync(join(destination, '.env.local')), false);

  writeFileSync(join(checkout, 'version.txt'), 'candidate');
  const candidate = source.publish(p.id, 'newer');
  const change = source.storage.manifest(p.id, candidate.snapshotId).files['version.txt'];
  requests.length = 0;
  assert.equal((await peer.sync(p.id)).snapshotId, first.id);
  assert.equal(requests.length, 0);
  const next = await peer.sync(p.id, true);
  assert.equal(next.changedFiles, 1);
  assert.equal(next.prepared, false);
  assert.equal(next.previousId, first.id);
  assert.deepEqual(requests, [change]);

  writeFileSync(join(checkout, 'demo-lib.tgz'), 'changed without a matching lockfile');
  source.publish(p.id, 'bad archive');
  await assert.rejects(peer.sync(p.id, true), /integrity/);
  assert.equal(peer.storage.status(p.id, destination).snapshotId, candidate.snapshotId);
  await listener.close();
  online = false;
  peer.close();
  peer = new Portal(home);
  assert.equal(offlineNpm(root, destination), 'loaded: candidate');
  assert.equal((await peer.rollback(p.id)).snapshotId, first.id);
  assert.equal(offlineNpm(root, destination), 'loaded: verified');
  assert.equal(readFileSync(join(checkout, 'version.txt'), 'utf8'), 'candidate');
});

test('fixture-only, unrelated and revoked pairings cannot fetch source or discover preview sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zp-scope-'));
  const authority = new Portal(join(root, 'authority'));
  const peer = new Portal(join(root, 'peer'));
  const listener = await authority.serve();
  t.after(async () => {
    await listener.close();
    authority.close();
    peer.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const [project, other] = ['one', 'two'].map((name) => {
    const checkout = join(root, name);
    mkdirSync(checkout);
    writeFileSync(join(checkout, 'source.ts'), name);
    return authority.add(checkout);
  });
  const snapshot = authority.capture(project.id);
  const foreign = authority.capture(other.id);
  await peer.pair(listener.url, authority.invite([project.id], false).code, 'Fixture peer');
  assert.deepEqual(peer.bridge.sessions(project.id), []);
  await assert.rejects(peer.bridge.fetchSnapshot(project.id, snapshot.id), denied);
  peer.disconnect();
  const { workerId } = await peer.pair(
    listener.url,
    authority.invite([project.id], true).code,
    'Trusted peer',
  );
  assert.equal(peer.bridge.sessions(project.id).length, 1);
  assert.equal(peer.bridge.sessions(project.id)[0].checkout, undefined);
  const client = peer.remote();
  await assert.rejects(client.request(other.id, 'manifest', { id: foreign.id }), denied);
  const wrongIdentity: WorkerClient = {
    ...client,
    async request<T>() {
      return foreign as T;
    },
  };
  await assert.rejects(peer.bridge.fetchSnapshot(project.id, snapshot.id, wrongIdentity), denied);
  assert.throws(() => peer.storage.manifest(other.id, foreign.id));
  authority.queue.revoke(workerId);
  await assert.rejects(peer.bridge.fetchSnapshot(project.id, snapshot.id), denied);
  await assert.rejects(peer.bridge.refresh(project.id), denied);
});
