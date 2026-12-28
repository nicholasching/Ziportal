import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import type { Recipe } from '../src/policy/index.js';
import type { WorkerClient } from '../src/queue/index.js';
import { manifestId, sha256 } from '../src/storage/manifest.js';

const path = 'src/auth/secrets.ts';
const code = 'export const label = "example";\n';
const digest = sha256(code);

function activate(host: Portal, id: string, recipe: Recipe) {
  const proposal = host.policy.propose(id, recipe);
  const revision = host.policy.approve(id, proposal.id);
  assert.equal(revision.trusted, false);
  host.policy.trust(id, revision.version);
  return revision.version;
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zp-pin-'));
  const host = new Portal(join(root, 'host'));
  const peer = new Portal(join(root, 'peer'));
  const server = await host.serve();
  t.after(async () => {
    await server.close();
    peer.close();
    host.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const checkout = join(root, 'checkout');
  mkdirSync(join(checkout, 'src/auth'), { recursive: true });
  writeFileSync(join(checkout, path), code);
  writeFileSync(join(checkout, 'src/auth/other-secrets.ts'), code);
  writeFileSync(join(checkout, '.env'), 'SAMPLE=1');
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({
      name: 'sample',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node check.mjs' },
    }),
  );
  writeFileSync(
    join(checkout, 'check.mjs'),
    `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { label } from './${path}';
    assert.equal(label, 'example');
    assert.equal(existsSync('src/auth/other-secrets.ts'), false);
    assert.equal(existsSync('.env'), false);
  `,
  );
  const { id } = host.add(checkout);
  assert.equal(host.capture(id).files[path], undefined);
  const recipe: Recipe = {
    suites: [{ id: 'unit', script: 'test', scriptDigest: host.policy.inventory(id).test, requires: [path] }],
    rules: [{ id: 'source', paths: ['**'], checks: ['unit'] }],
    fallback: ['unit'],
    examples: [{ name: 'Edit module', paths: [path], expected: ['unit'] }],
    sourceAllowlist: [{ path, digest }],
  };
  const version = activate(host, id, recipe);
  const snapshot = host.capture(id);
  assert.equal(snapshot.files[path], digest);
  return { root, checkout, host, peer, url: server.url, id, recipe, version, snapshot };
}

test('a pinned module runs in the paired worker and syncs only the reviewed source', async (t) => {
  const { root, host, peer, url, id, version, snapshot } = await setup(t);
  const { workerId } = await peer.pair(url, host.invite([id], true).code, 'Worker');
  const destination = join(root, 'offline');
  peer.link(id, { store: destination });
  const { plan, jobs } = host.plan(id, { reserve: true, milestone: 'full' });
  assert.equal(plan.snapshotId, snapshot.id);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].checkId, 'unit');
  const worker = peer.worker(peer.remote(), {
    sample: () => ({ cpu: 4, totalMb: 8192, freeMb: 4096, load: 0 }),
    power: () => ({ plugged: true }),
  });
  await worker.tick();
  assert.equal(host.queue.inspect(id, jobs[0].id)?.attemptCount, 0);
  peer.policy.trust(id, version);
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(host.gate(id, plan.id).verified, true);
  assert.equal(host.queue.inspect(id, jobs[0].id)?.workerId, workerId);
  host.publish(id, 'verified', plan.id);
  assert.equal((await peer.sync(id)).snapshotId, snapshot.id);
  assert.equal(readFileSync(join(destination, path), 'utf8'), code);
  assert.equal(existsSync(join(destination, 'src/auth/other-secrets.ts')), false);
  assert.equal(existsSync(join(destination, '.env')), false);
});

test('the receiving device checks project, trust, path and digest before requesting any file bytes', async (t) => {
  const { root, host, peer, url, id, version, snapshot } = await setup(t);
  const other = join(root, 'other');
  mkdirSync(other);
  const sibling = host.add(other);
  await peer.pair(url, host.invite([id, sibling.id], true).code, 'Reader');
  const client = peer.remote();
  async function expectRefusal(projectId: string, files: Record<string, string>) {
    // These manifests have a valid ID. The sender must not be able to grant itself an exception.
    const manifest = { ...snapshot, projectId, files, executable: [], id: manifestId(projectId, files) };
    const requests: string[] = [];
    const sender: WorkerClient = {
      ...client,
      async request<T>(_project: string, route: string): Promise<T> {
        requests.push(route);
        if (route === 'manifest') return manifest as T;
        throw new Error('Unexpected download');
      },
    };
    await assert.rejects(peer.bridge.fetchSnapshot(projectId, manifest.id, sender));
    assert.ok(!requests.includes('blob'));
    assert.throws(() => peer.storage.manifest(projectId, manifest.id));
  }
  await expectRefusal(id, snapshot.files);
  peer.policy.trust(id, version);
  peer.policy.trust(sibling.id, sibling.version);
  await expectRefusal(id, { ...snapshot.files, [path]: sha256(code + '// changed') });
  await expectRefusal(id, { ...snapshot.files, 'src/auth/other-secrets.ts': digest });
  await expectRefusal(sibling.id, snapshot.files);
  assert.equal((await peer.bridge.fetchSnapshot(id, snapshot.id)).files[path], digest);
});

test('a fixture grant cannot read a pinned blob and a warm cache cannot outlive its approval', async (t) => {
  const { host, peer, url, id, recipe, version, snapshot } = await setup(t);
  const blob = { id: snapshot.id, digest, offset: 0 };
  await peer.pair(url, host.invite([id], false).code, 'Fixtures');
  await assert.rejects(peer.remote().request(id, 'blob', blob));
  peer.disconnect();
  await peer.pair(url, host.invite([id], true).code, 'Source');
  peer.policy.trust(id, version);
  const client = peer.remote();
  const read = () => client.request<{ bytes: string }>(id, 'blob', blob);
  assert.equal(Buffer.from((await read()).bytes, 'base64').toString(), code);
  host.policy.distrust(id);
  await assert.rejects(read());
  host.policy.trust(id, version);
  assert.equal(Buffer.from((await read()).bytes, 'base64').toString(), code);
  const next = { ...recipe };
  delete next.sourceAllowlist;
  activate(host, id, next);
  // The companion still trusts the previous catalog and knows the exact snapshot and blob IDs.
  await assert.rejects(read());
  await assert.rejects(client.request(id, 'manifest', { id: snapshot.id }));
  assert.equal(host.capture(id).files[path], undefined);
});

test('withdrawing companion trust mid-transfer stops the next restricted object request', async (t) => {
  const { host, peer, url, id, version, snapshot } = await setup(t);
  await peer.pair(url, host.invite([id], true).code, 'Reader');
  peer.policy.trust(id, version);
  const client = peer.remote();
  const requested: string[] = [];
  const changing: WorkerClient = {
    ...client,
    async request<T>(project: string, route: string, body?: unknown): Promise<T> {
      if (route !== 'blob') return client.request<T>(project, route, body);
      const object = (body as { digest: string }).digest;
      requested.push(object);
      const reply = await client.request<T>(project, route, body);
      // The ordinary test script sorts before the reviewed module in this manifest.
      if (object === snapshot.files['check.mjs']) peer.policy.distrust(id);
      return reply;
    },
  };
  await assert.rejects(peer.bridge.fetchSnapshot(id, snapshot.id, changing));
  assert.ok(requested.includes(snapshot.files['check.mjs']));
  assert.ok(!requested.includes(digest));
  peer.policy.trust(id, version);
  assert.throws(() => peer.storage.manifest(id, snapshot.id));
  assert.equal((await peer.bridge.fetchSnapshot(id, snapshot.id)).files[path], digest);
});

test('replacing a file fingerprint requires fresh companion trust and preserves the last copy until then', async (t) => {
  const { root, checkout, host, peer, url, id, recipe, version, snapshot } = await setup(t);
  const store = join(root, 'offline');
  await peer.pair(url, host.invite([id], true).code, 'Offline companion');
  peer.link(id, { store });
  peer.policy.trust(id, version);
  host.publish(id, 'first');
  assert.equal((await peer.sync(id, true)).snapshotId, snapshot.id);

  const changed = code + '// updated\n';
  writeFileSync(join(checkout, path), changed);
  assert.throws(() => host.capture(id), /review|changed/i);
  const nextVersion = activate(host, id, {
    ...recipe,
    sourceAllowlist: [{ path, digest: sha256(changed) }],
  });
  const next = host.publish(id, 'updated');
  assert.notEqual(next.snapshotId, snapshot.id);
  await assert.rejects(peer.sync(id, true), /trust/i);
  assert.equal(peer.project(id).trusted, false);
  assert.equal(readFileSync(join(store, path), 'utf8'), code);
  peer.policy.trust(id, nextVersion);
  const updated = await peer.sync(id, true);
  assert.equal(updated.snapshotId, next.snapshotId);
  assert.equal(updated.previousId, snapshot.id);
  assert.equal(readFileSync(join(store, path), 'utf8'), changed);
  await assert.rejects(peer.rollback(id));
  assert.equal(peer.storage.status(id, store).snapshotId, next.snapshotId);
  assert.equal(readFileSync(join(store, path), 'utf8'), changed);
});
