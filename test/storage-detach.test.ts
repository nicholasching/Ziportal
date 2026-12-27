import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PreviewRegistry, SnapshotStore, type PreviewAdapter } from '../src/storage/index.js';

function setup(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'zp-detach-')));
  const home = join(root, 'private');
  const file = join(root, 'state.sqlite');
  const checkout = join(root, 'checkout');
  const destination = join(root, 'managed');
  fs.mkdirSync(checkout);
  fs.writeFileSync(join(checkout, 'value'), 'first');
  const db = new DatabaseSync(file);
  const store = new SnapshotStore(db, home);
  const previews = new PreviewRegistry(db, home);
  const source = previews.register({ projectId: 'alpha', hostId: 'local', checkout });
  const second = new DatabaseSync(file);
  const other = { store: new SnapshotStore(second, home), previews: new PreviewRegistry(second, home) };
  t.after(() => {
    second.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, db, checkout, destination, store, previews, source, other };
}

test('detaching releases only that project’s preview sources and keeps managed ownership and rollback', async (t) => {
  const { root, db, checkout, destination, store, previews, source } = setup(t);
  const worktree = join(root, 'alternate');
  const neighbor = join(root, 'unrelated');
  fs.mkdirSync(worktree);
  fs.mkdirSync(neighbor);
  const alternate = previews.register({ projectId: 'alpha', hostId: 'local', checkout: worktree });
  const unrelated = previews.register({ projectId: 'beta', hostId: 'local', checkout: neighbor });
  previews.prefer('alpha', alternate.id);
  previews.prefer('beta', unrelated.id);
  const first = store.capture('alpha', checkout);
  await store.sync('alpha', first.id, destination);
  fs.writeFileSync(join(checkout, 'value'), 'second');
  const next = store.capture('alpha', checkout);
  store.publish('alpha', next.id, 'sample');
  await store.sync('alpha', next.id, destination);
  const sources = () => db.prepare('SELECT path FROM storage_sources ORDER BY path').all();
  const ownership = () => db.prepare('SELECT * FROM storage_managed').all();
  const roots = sources();
  const binding = ownership();

  db.exec('BEGIN IMMEDIATE');
  store.assertCanDetach('alpha');
  previews.detachProject('alpha');
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  assert.equal(previews.select('alpha').id, alternate.id);

  db.exec('BEGIN IMMEDIATE');
  store.assertCanDetach('alpha');
  previews.detachProject('alpha');
  db.exec('COMMIT');
  assert.deepEqual(previews.list('alpha'), []);
  assert.equal(previews.preferred('alpha'), undefined);
  assert.equal(previews.preferred('beta'), unrelated.id);
  assert.deepEqual(previews.list('beta'), [unrelated]);
  assert.deepEqual(sources(), roots);
  assert.deepEqual(ownership(), binding);
  assert.equal(fs.readFileSync(join(checkout, 'value'), 'utf8'), 'second');
  assert.equal(fs.readFileSync(join(destination, 'value'), 'utf8'), 'second');
  assert.equal(store.latest('alpha', true)?.snapshotId, next.id);
  assert.equal(store.readBlob('alpha', first.id, first.files.value).toString(), 'first');
  assert.throws(() => store.assertDestination('new', destination), /another project/);
  assert.throws(() => store.assertDestination('new', worktree), /overlaps/);
  const added = previews.register({ projectId: 'new', hostId: 'local', checkout });
  assert.notEqual(added.id, source.id);
  previews.register({ projectId: 'new', hostId: 'local', checkout: worktree });
  assert.equal(previews.list('new').length, 2);
  assert.equal((await store.rollback('alpha', destination)).snapshotId, first.id);
  assert.equal(fs.readFileSync(join(destination, 'value'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(join(checkout, 'value'), 'utf8'), 'second');
});

test('a second connection cannot detach during any phase of an active update to a project destination', async (t) => {
  const { root, store, checkout, destination, other } = setup(t);
  const snapshot = store.capture('alpha', checkout);
  await store.sync('alpha', snapshot.id, destination);
  let checked = 0;
  function guard() {
    assert.throws(() => other.store.assertCanDetach('alpha'), /in progress/);
    assert.throws(() => other.store.verifiedDestination('alpha', destination), /in progress/);
    other.store.assertCanDetach('beta');
    checked++;
  }
  await store.sync('alpha', snapshot.id, join(root, 'additional'), {
    isRunning() {
      guard();
      return false;
    },
    smoke: guard,
  });
  assert.ok(checked >= 3);
  other.store.assertCanDetach('alpha');
});

test('detachment defers to interrupted recovery without moving the old copy or discarding its journal', async (t) => {
  const { store, checkout, destination, other } = setup(t);
  const first = store.capture('alpha', checkout);
  await store.sync('alpha', first.id, destination);
  fs.writeFileSync(join(checkout, 'value'), 'changed');
  const next = store.capture('alpha', checkout);
  const rename = fs.renameSync;
  const block = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === destination) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    rename(from, to);
  });
  await assert.rejects(store.sync('alpha', next.id, destination), /busy/);
  block.mock.restore();
  assert.equal(fs.existsSync(destination), false);
  assert.throws(() => other.store.assertCanDetach('alpha'), /Recover/);
  assert.throws(() => other.store.verifiedDestination('alpha', destination), /Recover/);
  assert.equal(store.status('alpha', destination).recoveryPending, true);
  assert.equal(fs.existsSync(destination), false);
  assert.equal(store.recover('alpha', destination).snapshotId, first.id);
  assert.equal(fs.readFileSync(join(destination, 'value'), 'utf8'), 'first');
  other.store.assertCanDetach('alpha');
});

test('starting, running and stopping previews retain writer reservations and local profiles', async (t) => {
  const { previews, source, other, store, checkout, destination } = setup(t);
  await store.sync('alpha', store.capture('alpha', checkout).id, destination);
  const start = Promise.withResolvers<string>();
  const stop = Promise.withResolvers<void>();
  const adapter: PreviewAdapter = {
    supportsSandbox: true,
    validate() {},
    start: (request) => {
      fs.writeFileSync(join(request.profilePath, 'local-only'), 'saved');
      return start.promise;
    },
    stop: () => stop.promise,
  };
  previews.prefer('alpha', source.id);
  const opening = previews.launch(source, 'default', adapter);
  const check = (state: string) => {
    assert.equal(other.previews.active('alpha')[0].state, state);
    assert.throws(() => other.previews.detachProject('alpha'), /Close all previews/);
    assert.throws(() => other.store.verifiedDestination('alpha', destination), /Close all previews/);
    assert.equal(previews.preferred('alpha'), source.id);
    assert.deepEqual(previews.list('alpha'), [source]);
  };
  check('starting');
  start.resolve('local');
  const instance = await opening;
  check('running');
  const stopping = previews.stop(instance.id);
  check('stopping');
  stop.resolve();
  await stopping;
  other.previews.detachProject('alpha');
  assert.equal(other.store.verifiedDestination('alpha', destination), destination);
  assert.deepEqual(previews.list('alpha'), []);
  assert.equal(fs.readFileSync(join(instance.profilePath, 'local-only'), 'utf8'), 'saved');
});

test('a pending launch cannot reclaim a checkout detached by another process', async (t) => {
  const { previews, source, other } = setup(t);
  const live = Promise.withResolvers<boolean>();
  let starts = 0;
  const adapter: PreviewAdapter = {
    supportsSandbox: true,
    validate() {},
    start: () => 'receipt-' + ++starts,
    stop() {},
    isRunning: () => live.promise,
  };
  const instance = await previews.launch(source, 'default', adapter);
  const reopening = previews.launch(source, 'default', adapter);
  assert.ok(previews.exited(instance.id, instance.receipt!));
  assert.throws(() => previews.detachProject('alpha'), /Close all previews/);
  other.previews.detachProject('alpha');
  live.resolve(false);
  await assert.rejects(reopening, /no longer registered/);
  assert.equal(starts, 1);
  assert.deepEqual(previews.active('alpha'), []);
});

test('reattachment verifies a previous activation of the same project without writing files or records', async (t) => {
  const { db, root, store, checkout, destination, previews } = setup(t);
  assert.equal(store.verifiedDestination('alpha', destination), undefined);
  assert.equal(fs.existsSync(destination), false);
  fs.mkdirSync(destination);
  assert.equal(store.verifiedDestination('alpha', destination), undefined);
  assert.equal(
    fs.readdirSync(root).some((name) => name.startsWith('.ziportal-')),
    false,
  );
  const snapshot = store.capture('alpha', checkout);
  await store.sync('alpha', snapshot.id, destination);
  previews.detachProject('alpha');
  const metadata = join(
    root,
    fs.readdirSync(root).find((name) => name.startsWith('.ziportal-'))!,
  );
  const mtimes = () =>
    [join(destination, 'value'), join(metadata, 'owner')].map((path) => fs.statSync(path).mtimeMs);
  const before = mtimes();
  const changes = () => db.prepare('SELECT total_changes() AS n').get()!.n;
  const prior = changes();
  db.exec('BEGIN IMMEDIATE');
  assert.equal(store.verifiedDestination('alpha', destination + '/.'), destination);
  assert.throws(() => store.verifiedDestination('other', destination), /another project/);
  assert.equal(db.isTransaction, true);
  db.exec('COMMIT');
  assert.equal(changes(), prior);
  assert.deepEqual(mtimes(), before);
  assert.equal(store.status('alpha', destination).snapshotId, snapshot.id);
  const unowned = join(root, 'unowned');
  fs.cpSync(destination, unowned, { recursive: true });
  assert.throws(() => store.verifiedDestination('alpha', unowned), /new or empty/);
  const alias = join(root, 'alias');
  fs.symlinkSync(destination, alias, 'junction');
  assert.throws(() => store.verifiedDestination('alpha', alias), /linked/);
});

test('reattachment refuses changed, busy or replacement copies and never repairs ownership', async (t) => {
  const { root, store, checkout, destination } = setup(t);
  const snapshot = store.capture('alpha', checkout);
  await store.sync('alpha', snapshot.id, destination, {
    prepare({ path }) {
      fs.mkdirSync(join(path, 'node_modules'));
      fs.writeFileSync(join(path, 'node_modules/example.js'), 'original');
    },
  });
  const verify = () => store.verifiedDestination('alpha', destination);
  const marker = join(
    root,
    fs.readdirSync(root).find((name) => name.startsWith('.ziportal-'))!,
    'owner',
  );
  const original = fs.readFileSync(marker, 'utf8');
  fs.writeFileSync(marker, 'different');
  assert.throws(verify, /Unrecognized/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'different');
  fs.unlinkSync(marker);
  assert.throws(verify, /Unrecognized/);
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(marker, original);
  const busy = join(destination, '.ziportal-running');
  fs.writeFileSync(busy, 'busy');
  assert.throws(verify, /running application/);
  fs.unlinkSync(busy);
  const file = join(destination, 'value');
  fs.writeFileSync(file, 'user edit');
  assert.throws(verify, /local edits/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'user edit');
  fs.writeFileSync(file, 'first');
  const dependency = join(destination, 'node_modules/example.js');
  fs.writeFileSync(dependency, 'tampered');
  assert.throws(verify, /Dependency files changed/);
  fs.writeFileSync(dependency, 'original');
  assert.equal(verify(), destination);
  const saved = join(root, 'saved');
  fs.renameSync(destination, saved);
  assert.throws(verify, /original snapshot directory/);
  assert.equal(fs.existsSync(destination), false);
  fs.cpSync(saved, destination, { recursive: true });
  assert.throws(verify, /replaced/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
});
