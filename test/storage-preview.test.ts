import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  PreviewRegistry,
  SnapshotStore,
  publicSession,
  type PreviewAdapter,
  type PreviewInstance,
  type PreviewRequest,
} from '../src/storage/index.js';

function setup(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'zp-preview-')));
  const home = join(root, 'app');
  const checkout = join(root, 'source');
  const other = join(root, 'worktree');
  const file = join(root, 'state.sqlite');
  fs.mkdirSync(checkout);
  fs.mkdirSync(other);
  const db = new DatabaseSync(file);
  const previews = new PreviewRegistry(db, home);
  const input = { projectId: 'p', hostId: 'studio', checkout, name: 'Main' };
  const main = previews.register(input);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, home, file, db, other, checkout, input, main, previews };
}

/** The stand-in explicitly checks the receipt, like a locally authenticated IPC adapter. */
function fake() {
  const open = new Map<string, string>();
  const started: PreviewRequest[] = [];
  const focused: string[] = [];
  const stopped: string[] = [];
  function authenticate(instance: PreviewInstance) {
    assert.ok(instance.receipt && open.get(instance.id) === instance.receipt, 'wrong preview receipt');
  }
  const adapter: PreviewAdapter = {
    supportsSandbox: true,
    validate: () => {},
    start(request) {
      assert.ok(fs.statSync(request.profilePath).isDirectory());
      started.push(request);
      const receipt = randomUUID();
      open.set(request.id, receipt);
      return receipt;
    },
    isRunning: (instance) => open.has(instance.id),
    focus(instance) {
      authenticate(instance);
      focused.push(instance.id);
    },
    stop(instance) {
      authenticate(instance);
      stopped.push(instance.id);
      open.delete(instance.id);
    },
  };
  return { adapter, open, started, focused, stopped };
}

test('shared physical checkouts reuse a session while other hosts, checkouts and launch configurations stay selectable', (t) => {
  const { main, input, previews, other, root, checkout } = setup(t);
  const alias = join(root, 'alias');
  fs.symlinkSync(checkout, alias, 'junction');
  assert.deepEqual(previews.register({ ...input, checkout: alias, name: undefined }), main);
  assert.equal(previews.select('p').id, main.id);
  const worktree = previews.register({ ...input, checkout: other, name: 'Other checkout' });
  const second = previews.register({ ...input, hostId: 'other-host' });
  const config = previews.register({ ...input, configuration: 'custom' });
  const name = "R&D — June's review (A+B) · café 🚀";
  assert.equal(publicSession(previews.register({ ...input, configuration: 'custom', name })).name, name);
  assert.equal(new Set([main.id, worktree.id, second.id, config.id]).size, 4);
  assert.equal(previews.list('p').length, 4);
  assert.deepEqual(previews.list('other'), []);
  assert.throws(() => previews.select('p'), /Select a session/);
  assert.throws(() => previews.select('p', 'wrong'), /Unknown/);
  previews.prefer('p', config.id);
  assert.equal(previews.select('p').id, config.id);
  assert.equal(previews.select('p', worktree.id).id, worktree.id);
  previews.prefer('p');
  assert.throws(() => previews.select('p'), /Select a session/);
  assert.ok(!JSON.stringify(publicSession(main)).includes(checkout));
  assert.deepEqual(Object.keys(publicSession(main)).sort(), [
    'configuration',
    'hostId',
    'id',
    'name',
    'projectId',
  ]);
  assert.throws(() => publicSession({ ...main, name: checkout }), /label/);
});

test('concurrent preview requests open once, reuse focuses, and the default profile never has two writers', async (t) => {
  const { main, input, previews, other, root } = setup(t);
  const { adapter, started, focused, stopped } = fake();
  const next = previews.register({ ...input, checkout: other });
  const profile = join(root, 'local-profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(join(profile, 'local-only'), 'original');
  const options = { defaultProfile: profile };
  const [a, b] = await Promise.all([
    previews.launch(main, 'default', adapter, options),
    previews.launch(main, 'default', adapter, options),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(started.length, 1);
  assert.equal((await previews.launch(main, 'default', adapter, options)).id, a.id);
  assert.deepEqual(focused, [a.id]);
  await assert.rejects(previews.launch(next, 'default', adapter, options), /in use/);
  await assert.rejects(
    previews.launch(next, 'default', adapter, { defaultProfile: join(profile, 'child') }),
    /in use/,
  );
  const isolated = await previews.launch(next, 'sandbox', adapter, options);
  assert.notEqual(isolated.profilePath, profile);
  assert.ok(!fs.existsSync(join(isolated.profilePath, 'local-only')));
  assert.equal(previews.active('p').length, 2);
  assert.equal(previews.active('q').length, 0);
  assert.equal(await previews.stop(isolated.id), true);
  assert.equal(await previews.stop(isolated.id), false);
  assert.equal(fs.existsSync(isolated.profilePath), false);
  assert.deepEqual(stopped, [isolated.id]);
  assert.equal(previews.active()[0].id, a.id);
  await previews.stop(a.id);
  assert.equal(fs.readFileSync(join(profile, 'local-only'), 'utf8'), 'original');
});

test('preview checkouts, application profiles and managed copies stay disjoint even before capture', async (t) => {
  const { previews, db, home, root, main, input, checkout, other } = setup(t);
  const store = new SnapshotStore(db, home);
  const { adapter, started } = fake();
  previews.register({ ...input, checkout: other });
  assert.throws(() => store.assertDestination('p', other), /overlaps/);
  assert.throws(() => store.assertDestination('p', join(other, 'empty')), /overlaps/);
  assert.throws(() => previews.register({ ...input, checkout: home }), /application data/);
  fs.writeFileSync(join(checkout, 'index.js'), 'source');
  const dest = join(root, 'offline');
  await store.sync('p', store.capture('p', checkout).id, dest);
  assert.throws(() => previews.register({ ...input, checkout: dest }), /Managed snapshot/);
  for (const defaultProfile of [checkout, join(other, 'profile'), dest, home]) {
    await assert.rejects(
      previews.launch(main, 'default', adapter, { defaultProfile }),
      /application|Managed/,
    );
  }
  assert.equal(started.length, 0);
  assert.deepEqual(previews.active(), []);
});

test('remote sessions disclose no local binding and cannot substitute an arbitrary checkout or incompatible shell', async (t) => {
  const { previews, main, other } = setup(t);
  const { adapter, started } = fake();
  await assert.rejects(previews.launch({ ...main, checkout: other }, 'sandbox', adapter), /identity/);
  await assert.rejects(previews.launch(main, 'sandbox', { ...adapter, supportsSandbox: false }), /isolation/);
  await assert.rejects(
    previews.launch(publicSession(main), 'sandbox', {
      ...adapter,
      validate() {
        throw new Error('incompatible preload');
      },
    }),
    /incompatible/,
  );
  await assert.rejects(previews.launch(main, 'default', adapter, { expiresAt: Date.now() - 1 }), /expired/);
  assert.deepEqual(previews.active(), []);
  assert.equal(started.length, 0);
  const launch = await previews.launch(publicSession(main), 'sandbox', adapter);
  assert.equal(started[0].session.checkout, undefined);
  assert.equal(previews.exited(launch.id, 'wrong receipt'), false);
  assert.equal(previews.exited(launch.id, launch.receipt!), true);
  assert.equal(fs.existsSync(launch.profilePath), false);
});

test('authenticated stop survives registry restart and a failed stop retains the writer reservation', async (t) => {
  const { previews, home, file, main } = setup(t);
  const { adapter, stopped } = fake();
  const original = await previews.launch(main, 'sandbox', adapter);
  const second = new DatabaseSync(file);
  t.after(() => second.close());
  const restarted = new PreviewRegistry(second, home);
  assert.deepEqual(restarted.active(), [original]);
  await assert.rejects(restarted.stop(original.id), /authenticated/);
  await assert.rejects(
    restarted.stop(original.id, {
      ...adapter,
      stop() {
        throw new Error('unreachable control socket');
      },
    }),
    /unreachable/,
  );
  assert.equal(restarted.active()[0].state, 'running');
  assert.deepEqual(stopped, []);
  assert.equal(await restarted.stop(original.id, adapter), true);
  assert.deepEqual(stopped, [original.id]);
  assert.deepEqual(previews.active(), []);
});

test('disconnect cancels a pending request and closes only previews served by that source host', async (t) => {
  const { previews, main, input, other } = setup(t);
  const { adapter, started, stopped } = fake();
  const unrelated = previews.register({ ...input, hostId: 'another', checkout: other });
  const keep = await previews.launch(unrelated, 'sandbox', adapter);
  const hosted = await previews.launch(main, 'default', adapter);
  const wait = Promise.withResolvers<void>();
  const opening = previews.launch(main, 'sandbox', { ...adapter, validate: () => wait.promise });
  const disconnected = previews.disconnect(main.hostId);
  const rejected = assert.rejects(opening, /disconnected/);
  wait.resolve();
  await Promise.all([disconnected, rejected]);
  assert.equal(started.length, 2);
  assert.deepEqual(stopped, [hosted.id]);
  assert.deepEqual(previews.active(), [keep]);
  await previews.stop(keep.id);
});

test('profile locks are shared across connections and only confirmed exits free them', async (t) => {
  const { previews, main, file, home, root, input, other } = setup(t);
  const { adapter, open } = fake();
  const second = new DatabaseSync(file);
  t.after(() => second.close());
  const client = new PreviewRegistry(second, home);
  const samePath = { defaultProfile: join(root, 'profile') };
  const untrusted = client.register({ ...input, checkout: other, projectId: 'another' });
  const original = await previews.launch(main, 'default', adapter, samePath);
  await assert.rejects(
    client.launch(
      untrusted,
      'default',
      {
        ...adapter,
        isRunning() {
          throw new Error('must not expose a receipt');
        },
      },
      samePath,
    ),
    /another project/,
  );
  await assert.rejects(
    client.reconcile({
      ...adapter,
      isRunning() {
        throw new Error('ambiguous');
      },
    }),
    /ambiguous/,
  );
  assert.deepEqual(client.active(), [original]);
  open.delete(original.id);
  await client.reconcile(adapter);
  assert.deepEqual(previews.active(), []);
  const otherLaunch = await client.launch(untrusted, 'default', adapter, samePath);
  assert.notEqual(otherLaunch.id, original.id);
  await client.stop(otherLaunch.id);
});
