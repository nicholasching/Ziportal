import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  SnapshotStore,
  manifestId,
  validateManifest,
  type SnapshotManifest,
  type SyncOptions,
} from '../src/storage/index.js';
import { sha256 } from '../src/storage/manifest.js';

function setup(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'zp-storage-')));
  const home = join(root, 'home');
  const source = join(root, 'source');
  const destination = join(root, 'offline');
  const file = join(root, 'state.sqlite');
  const db = new DatabaseSync(file);
  const store = new SnapshotStore(db, home);
  fs.mkdirSync(source);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, home, source, destination, file, db, store };
}

function write(root: string, name: string, text: string) {
  fs.mkdirSync(dirname(join(root, name)), { recursive: true });
  fs.writeFileSync(join(root, name), text);
}

const read = (root: string, file: string) => fs.readFileSync(join(root, file), 'utf8');

test('capture is content-addressed, portable, scoped, and excludes sensitive and generated paths', (t) => {
  const { store, source, home } = setup(t);
  for (const file of [
    '.env.local',
    '.envrc',
    '.env_test',
    '.ssh/id_rsa',
    '.npmrc',
    'auth.key',
    'private/a',
    'vault/notes.md',
    'credentials.json',
    'test.sqlite-wal',
    'nested/.git/config',
    'nested/source.ts',
    'out/main.js',
    'dist/a',
    'node_modules/x/index.js',
    'y/.cache/1',
    'user-data/setting.json',
  ])
    write(source, file, 'excluded');
  write(source, 'src/z.ts', 'ok');
  write(source, 'src/local.ts', 'local');
  write(source, 'tools/dev', 'start');
  fs.chmodSync(join(source, 'tools/dev'), 0o700);
  const manifest = store.capture('p', source);
  assert.deepEqual(Object.keys(manifest.files), ['src/local.ts', 'src/z.ts', 'tools/dev']);
  if (process.platform !== 'win32') assert.deepEqual(manifest.executable, ['tools/dev']);
  const digest = manifest.files['src/z.ts'];
  assert.equal(digest, sha256('ok'));
  const cacheFile = join(home, 'objects', digest.slice(0, 2), digest);
  const modified = fs.statSync(cacheFile).mtimeMs;
  assert.deepEqual(store.capture('p', source), manifest);
  assert.equal(fs.statSync(cacheFile).mtimeMs, modified);
  assert.notEqual(store.capture('other', source).id, manifest.id);
  assert.throws(() => store.manifest('other', manifest.id), /not found/);
  assert.deepEqual(
    Object.keys(store.capture('p', source, { include: ['src'], exclude: ['src/local.ts'] }).files),
    ['src/z.ts'],
  );
  assert.throws(() => store.capture('p', source, { include: ['.env.local'] }), /forbidden/);
  assert.throws(() => store.capture('p', source, { include: ['../'] }), /Invalid/);
  assert.throws(() => store.capture('p', home), /application data/);
});

test('capture retries an interrupted scan and refuses to publish a constantly changing source', (t) => {
  const { store, source } = setup(t);
  write(source, 'a', 'first');
  write(source, 'b', 'before');
  const put = store.putBlob.bind(store);
  let updates = 0;
  let changing = false;
  t.mock.method(store, 'putBlob', (digest: string, bytes: Buffer) => {
    put(digest, bytes);
    if (bytes.toString() === 'first' && (changing || !updates)) write(source, 'b', 'edit-' + ++updates);
  });
  const stable = store.capture('p', source);
  assert.equal(stable.files.b, sha256('edit-1'));
  changing = true;
  assert.throws(() => store.capture('p', source), /changed during capture/);
  assert.equal(updates, 4);
  assert.deepEqual(store.manifest('p', stable.id), stable);
});

test('temporary Git index selects tracked working-tree contents and explicit new files only', (t) => {
  const { store, root, source } = setup(t);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: source,
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'no-config'), GIT_CONFIG_NOSYSTEM: '1' },
    });
  git('init', '-q');
  write(source, 'tracked.txt', 'old');
  write(source, 'deleted.txt', 'gone');
  write(source, '.env', 'private');
  git('add', '-f', 'tracked.txt', 'deleted.txt', '.env');
  write(source, 'tracked.txt', 'now');
  write(source, 'untracked.txt', 'new');
  fs.unlinkSync(join(source, 'deleted.txt'));
  const before = git('status', '--porcelain');
  assert.deepEqual(store.capture('p', source).files, { 'tracked.txt': sha256('now') });
  assert.deepEqual(store.capture('p', source, { includeUntracked: true }).files, {
    'tracked.txt': sha256('now'),
    'untracked.txt': sha256('new'),
  });
  assert.deepEqual(store.capture('p', source, { include: ['untracked.txt'] }).files, {
    'untracked.txt': sha256('new'),
  });
  assert.deepEqual(git('status', '--porcelain'), before);
  assert.throws(() => store.assertDestination('p', join(source, 'nested')), /Git checkout/);
});

test('unsafe manifest paths, modes, digest changes and symlinks are refused', (t) => {
  const { store, root, source } = setup(t);
  function incoming(paths: string[], executable: string[] = []) {
    const files = Object.fromEntries(paths.map((path) => [path, sha256('x')]));
    return { files, projectId: 'p', id: manifestId('p', files, executable), executable, createdAt: 1 };
  }
  for (const paths of [
    ['../outside'],
    ['/absolute'],
    ['C:escape'],
    ['a\\b'],
    ['\ud800'],
    ['CON .txt'],
    ['./a'],
    ['nested/.git/config'],
    ['.env'],
    ['credentials.json'],
    ['LPT1.log'],
    ['aux.txt'],
    ['trail.'],
    ['a//b'],
    ['A.txt', 'a.txt'],
    ['a', 'a/b'],
    ['Dir/a', 'dir/b'],
    ['.ziportal-running'],
  ]) {
    assert.throws(() => validateManifest(incoming(paths)), paths.join());
  }
  assert.throws(() => validateManifest(incoming(['a'], ['b'])), /executable/);
  assert.throws(() => validateManifest({ ...incoming(['a']), files: { a: sha256('changed') } }), /digest/);
  assert.throws(() => validateManifest({ ...incoming(['a']), projectId: 'other' }), /digest/);
  const target = join(root, 'elsewhere');
  write(target, 'data', 'do not read');
  fs.symlinkSync(target, join(source, 'link'), 'junction');
  assert.throws(() => store.capture('p', source), /links/);
  assert.throws(() => store.assertDestination('p', join(source, 'link')), /linked/);
});

test('network transfer resumes per object, verifies immutable manifests, and scopes blob access', (t) => {
  const { store, source, root } = setup(t);
  const otherDb = new DatabaseSync(':memory:');
  t.after(() => otherDb.close());
  const remote = new SnapshotStore(otherDb, join(root, 'worker'));
  write(source, 'a', 'same');
  write(source, 'b', 'same');
  write(source, 'c', 'different');
  const first = store.capture('p', source);
  const transfer = (manifest: SnapshotManifest, digest: string) => {
    remote.putBlob(digest, store.readBlob('p', manifest.id, digest));
  };
  assert.equal(remote.missing(first).length, 2);
  assert.throws(() => remote.putBlob(first.files.c, Buffer.from('wrong')), /Invalid/);
  transfer(first, first.files.a);
  assert.throws(() => remote.importManifest(first));
  assert.deepEqual(remote.missing(first), [first.files.c]);
  transfer(first, first.files.c);
  remote.importManifest(first);
  assert.deepEqual(remote.missing(first), []);
  assert.deepEqual(remote.manifest('p', first.id), first);
  write(source, 'b', 'updated');
  fs.unlinkSync(join(source, 'c'));
  const next = store.capture('p', source);
  assert.deepEqual(remote.missing(next), [next.files.b]);
  assert.throws(() => store.readBlob('p', next.id, first.files.c), /outside/);
  assert.throws(() => store.readBlob('q', next.id, next.files.b), /not found/);
  transfer(next, next.files.b);
  remote.importManifest(next);
  const digest = next.files.b;
  write(join(remote.root, 'objects', digest.slice(0, 2)), digest, 'corrupt');
  assert.deepEqual(remote.missing(next), [digest]);
  assert.throws(() => remote.workspace('p', next.id), /Corrupt/);
  transfer(next, digest);
  const left = remote.workspace('p', next.id);
  const right = remote.workspace('p', next.id);
  assert.notEqual(left.path, right.path);
  assert.notEqual(left.profile, right.profile);
  write(left.path, 'b', 'scratch');
  assert.equal(read(right.path, 'b'), 'updated');
  assert.equal(remote.readBlob('p', next.id, digest).toString(), 'updated');
  left.dispose();
  right.dispose();
  assert.ok(!fs.existsSync(left.path) && !fs.existsSync(right.profile));
  store.publish('p', first.id, 'initial');
  assert.equal(store.latest('p'), undefined);
  store.publish('p', first.id, 'verified', true);
  store.publish('p', next.id, 'preview');
  assert.equal(store.latest('p')?.snapshotId, first.id);
  assert.equal(store.latest('p', true)?.snapshotId, next.id);
  assert.equal(store.latest('q', true), undefined);
});

test('sync reuses warm dependencies, rotates bounded slots and preserves a runnable offline rollback', async (t) => {
  const { store, root, source, destination } = setup(t);
  write(source, 'package.json', JSON.stringify({ name: 'offline-demo', scripts: { dev: 'node read.cjs' } }));
  write(source, 'read.cjs', "console.log(require('node:fs').readFileSync('value', 'utf8'))");
  write(source, 'package-lock.json', 'lock-v1');
  write(source, 'value', 'v1');
  let prepares = 0;
  const profiles = new Set<string>();
  const options: SyncOptions = {
    prepare({ path }) {
      prepares++;
      write(path, 'node_modules/demo/version', read(path, 'package-lock.json'));
    },
    smoke({ path, profile }) {
      assert.notEqual(path, destination);
      assert.ok(!profiles.has(profile));
      profiles.add(profile);
      assert.equal(read(path, 'node_modules/demo/version'), read(path, 'package-lock.json'));
    },
  };
  fs.mkdirSync(destination);
  for (let i = 1; i <= 6; i++) {
    write(source, 'value', 'v' + i);
    const next = store.capture('p', source);
    const updated = await store.sync('p', next.id, destination, options);
    assert.equal(updated.prepared, i === 1);
    if (i > 1) {
      assert.equal(updated.changedFiles, 1);
      assert.equal(updated.writtenBytes, 2);
    }
    assert.equal(read(destination, 'value'), 'v' + i);
    const duplicate = await store.sync('p', next.id, destination, options);
    assert.equal(duplicate.previousId, updated.previousId);
    assert.equal(duplicate.writtenBytes, 0);
  }
  assert.equal(prepares, 1);
  assert.equal(profiles.size, 6);
  assert.ok([...profiles].every((path) => !fs.existsSync(path)));
  const meta = fs.readdirSync(root).find((name) => name.startsWith('.ziportal-'))!;
  assert.equal(fs.readdirSync(join(root, meta)).filter((name) => name.startsWith('slot-')).length, 2);
  write(source, 'package-lock.json', 'lock-v2');
  write(source, 'value', 'v7');
  const last = store.capture('p', source);
  await assert.rejects(store.sync('p', last.id, destination), /require preparation/);
  assert.equal(read(destination, 'value'), 'v6');
  await store.sync('p', last.id, destination, options);
  assert.equal(prepares, 2);
  assert.equal(read(destination, 'node_modules/demo/version'), 'lock-v2');
  await store.rollback('p', destination);
  assert.equal(read(destination, 'node_modules/demo/version'), 'lock-v1');
  assert.equal(read(destination, 'value'), 'v6');
  const npm =
    process.env.npm_execpath ??
    (process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      : undefined);
  const command = npm ? process.execPath : 'npm';
  const args = [...(npm ? [npm] : []), 'run', '--silent', 'dev'];
  const launch = execFileSync(command, args, {
    cwd: destination,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_config_offline: 'true',
      npm_config_cache: join(root, 'npm-cache'),
      npm_config_update_notifier: 'false',
    },
  });
  assert.equal(launch.trim(), 'v6');
  assert.equal(read(source, 'value'), 'v7');
});

test('rotating deployments support file and directory transitions without following local links', async (t) => {
  const { store, root, source, destination } = setup(t);
  const path = join(source, 'entry');
  for (let generation = 0; generation < 7; generation++) {
    const file = generation % 2 ? 'entry/index.js' : 'entry';
    fs.rmSync(path, { force: true, recursive: true });
    write(source, file, String(generation));
    const result = await store.sync('p', store.capture('p', source).id, destination);
    assert.equal(result.changedFiles, 1);
    assert.equal(result.removedFiles, generation ? 1 : 0);
    assert.equal(read(destination, file), String(generation));
  }
  const external = join(root, 'elsewhere');
  write(external, 'mine', 'preserved');
  fs.symlinkSync(external, join(destination, 'extra'), 'junction');
  await assert.rejects(store.rollback('p', destination), /local edits/);
  assert.equal(read(external, 'mine'), 'preserved');
  assert.equal(read(destination, 'entry'), '6');
  fs.unlinkSync(join(destination, 'extra'));
  await store.rollback('p', destination);
  assert.equal(read(destination, 'entry/index.js'), '5');
});

test('dependency repair preserves the last usable rollback and excludes transient Vite caches', async (t) => {
  const { store, source, destination } = setup(t);
  const module = 'node_modules/demo/index.js';
  let installs = 0;
  const options: SyncOptions = {
    prepare({ path }) {
      installs++;
      write(path, module, 'trusted');
      if (process.platform !== 'win32') {
        fs.mkdirSync(join(path, 'node_modules/.bin'));
        fs.symlinkSync('../demo/index.js', join(path, 'node_modules/.bin/demo'));
      }
    },
    smoke({ path }) {
      assert.equal(read(path, module), 'trusted');
      if (process.platform !== 'win32') assert.equal(read(path, 'node_modules/.bin/demo'), 'trusted');
      assert.equal(fs.existsSync(join(path, 'node_modules/.vite')), false);
    },
  };
  write(source, 'entry', 'v1');
  const first = store.capture('p', source);
  await store.sync('p', first.id, destination, options);
  write(destination, 'node_modules/.vite/deps/db.js', 'transient');
  write(source, 'entry', 'v2');
  const second = store.capture('p', source);
  await store.sync('p', second.id, destination, options);
  assert.equal(installs, 1);
  write(destination, module, 'changed');
  await assert.rejects(store.sync('p', second.id, destination), /require preparation/);
  const repaired = await store.sync('p', second.id, destination, options);
  assert.equal(installs, 2);
  assert.equal(repaired.previousId, first.id);
  assert.equal(read(destination, module), 'trusted');
  const restored = await store.rollback('p', destination);
  assert.equal(restored.snapshotId, first.id);
  assert.equal(read(destination, module), 'trusted');
});

test('changed smoke or retained dependencies and nonportable links cannot be promoted', async (t) => {
  const { store, root, source, destination } = setup(t);
  const path = 'node_modules/demo/index.js';
  const options: SyncOptions = { prepare: (stage) => write(stage.path, path, 'pinned') };
  write(source, 'entry', 'old');
  const first = store.capture('p', source);
  await store.sync('p', first.id, destination, options);
  write(source, 'entry', 'new');
  const next = store.capture('p', source);
  await assert.rejects(
    store.sync('p', next.id, destination, {
      ...options,
      smoke: (stage) => write(stage.path, path, 'tamper'),
    }),
    /changed during validation/,
  );
  assert.equal(read(destination, path), 'pinned');
  await assert.rejects(
    store.sync('p', next.id, destination, {
      toolchain: 'different',
      prepare: (stage) => {
        fs.mkdirSync(join(stage.path, 'node_modules'));
        fs.symlinkSync(source, join(stage.path, 'node_modules/demo'), 'junction');
      },
    }),
    /nonportable link/,
  );
  assert.equal(read(destination, 'entry'), 'old');
  await store.sync('p', next.id, destination, options);
  const meta = join(
    root,
    fs.readdirSync(root).find((name) => name.startsWith('.ziportal-'))!,
  );
  const retained = join(
    meta,
    fs.readdirSync(meta).find((name) => name.startsWith('slot-'))!,
  );
  write(retained, path, 'tamper');
  await assert.rejects(store.rollback('p', destination), /Retained dependencies changed/);
  assert.equal(read(destination, 'entry'), 'new');
  assert.equal(store.status('p', destination).snapshotId, next.id);
  assert.equal(store.status('p', destination).recoveryPending, false);
});

test('matching content in a replacement directory is never adopted as the active copy', async (t) => {
  const { store, root, source, destination } = setup(t);
  write(source, 'entry', 'same');
  const first = store.capture('p', source);
  await store.sync('p', first.id, destination);
  const original = join(root, 'original');
  fs.renameSync(destination, original);
  fs.cpSync(original, destination, { recursive: true });
  write(destination, 'dist/keep', 'unmanaged');
  await assert.rejects(store.sync('p', first.id, destination), /replaced/);
  assert.equal(read(destination, 'dist/keep'), 'unmanaged');
  assert.equal(read(original, 'entry'), 'same');
});

test('lost staging ownership during smoke leaves the original intact and recovery pending', async (t) => {
  const { store, root, source, destination } = setup(t);
  write(source, 'entry', 'old');
  const first = store.capture('p', source);
  await store.sync('p', first.id, destination);
  const meta = join(
    root,
    fs.readdirSync(root).find((name) => name.startsWith('.ziportal-'))!,
  );
  const marker = read(meta, 'owner');
  write(source, 'entry', 'new');
  const second = store.capture('p', source);
  await assert.rejects(
    store.sync('p', second.id, destination, {
      smoke: () => write(meta, 'owner', 'changed'),
    }),
    /Unrecognized/,
  );
  assert.equal(read(destination, 'entry'), 'old');
  assert.equal(store.status('p', destination).recoveryPending, true);
  assert.throws(() => store.recover('p', destination), /Unrecognized/);
  write(meta, 'owner', marker);
  assert.equal(store.recover('p', destination).recoveryPending, false);
  assert.deepEqual(fs.readdirSync(meta), ['owner']);
});

test('local edits, a running app, changed source during smoke and incompatible migrations defer activation', async (t) => {
  const { store, source, destination, home, root } = setup(t);
  write(source, 'value', 'old');
  const old = store.capture('p', source);
  await store.sync('p', old.id, destination);
  write(source, 'value', 'new');
  const next = store.capture('p', source);
  const run = (options: SyncOptions = {}) => store.sync('p', next.id, destination, options);
  write(destination, '.ziportal-running', 'busy');
  await assert.rejects(run(), /running/);
  fs.unlinkSync(join(destination, '.ziportal-running'));
  await assert.rejects(run({ smoke: () => write(destination, '.ziportal-running', 'busy') }), /running/);
  fs.unlinkSync(join(destination, '.ziportal-running'));
  write(destination, 'value', 'edit');
  await assert.rejects(run(), /local edits/);
  assert.equal(read(destination, 'value'), 'edit');
  write(destination, 'value', 'old');
  write(destination, '.env', 'local-only');
  await assert.rejects(run(), /local edits/);
  assert.equal(read(destination, '.env'), 'local-only');
  fs.unlinkSync(join(destination, '.env'));
  await assert.rejects(run({ smoke: ({ path }) => write(path, 'value', 'tamper') }), /local edits/);
  await assert.rejects(
    run({
      smoke: () => {
        throw new Error('smoke failed');
      },
    }),
    /smoke failed/,
  );
  await assert.rejects(
    run({
      validate: () => {
        throw new Error('migration incompatible');
      },
    }),
    /migration/,
  );
  let running = false;
  await assert.rejects(
    run({
      smoke: () => {
        running = true;
      },
      isRunning: () => running,
    }),
    /running/,
  );
  await assert.rejects(run({ smoke: () => write(destination, 'value', 'late edit') }), /local edits/);
  assert.equal(read(destination, 'value'), 'late edit');
  assert.equal(store.status('p', destination).snapshotId, old.id);
  assert.equal(store.status('p', destination).recoveryPending, false);
  assert.throws(() => store.status('other', destination), /another project/);
  assert.throws(() => store.assertDestination('p', join(source, 'new')), /overlaps/);
  assert.throws(() => store.assertDestination('p', join(home, 'new')), /application data/);
  assert.throws(() => store.assertDestination('p', root), /application data/);
  write(join(root, 'unmanaged'), 'mine', 'data');
  assert.throws(() => store.assertDestination('p', join(root, 'unmanaged')), /empty/);
  assert.equal(read(join(root, 'unmanaged'), 'mine'), 'data');
});

test('two connections contend for one update lock and a locked rename restores the original folder', async (t) => {
  const { store, source, destination, home, file } = setup(t);
  write(source, 'value', 'old');
  const old = store.capture('p', source);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const second = new SnapshotStore(db, home);
  await store.sync('p', old.id, destination, {
    smoke: async () => {
      await assert.rejects(second.sync('p', old.id, destination), /in progress/);
    },
  });
  write(source, 'value', 'new');
  const next = store.capture('p', source);
  const rename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === destination && !failed) {
      failed = true;
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  await assert.rejects(store.sync('p', next.id, destination), /locked/);
  assert.equal(read(destination, 'value'), 'old');
  assert.equal(store.status('p', destination).snapshotId, old.id);
  assert.equal(store.status('p', destination).recoveryPending, false);
  await second.sync('p', next.id, destination);
  assert.equal(read(destination, 'value'), 'new');
});

test('process exits on both sides of sync and rollback never adopt a modified revision or bypass a running app', async (t) => {
  const { store, source, destination, file, home } = setup(t);
  write(source, 'value', 'old');
  const old = store.capture('p', source);
  const dependency = 'node_modules/demo/index.js';
  await store.sync('p', old.id, destination, {
    prepare: (stage) => write(stage.path, dependency, 'trusted'),
  });
  write(source, 'value', 'new');
  const next = store.capture('p', source);
  const code = `
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const [moduleUrl, db, home, dest, id, point, action] = process.argv.slice(1);
    const { SnapshotStore } = await import(moduleUrl);
    const store = new SnapshotStore(new DatabaseSync(db), home);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (point === 'before' ? from === dest : to === dest) process.exit(73);
    };
    if (action === 'rollback') await store.rollback('p', dest);
    else await store.sync('p', id, dest);
  `;
  for (const action of ['sync', 'rollback'])
    for (const point of ['before', 'after']) {
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          code,
          new URL('../src/storage/index.js', import.meta.url).href,
          file,
          home,
          destination,
          next.id,
          point,
          action,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(child.status, 73, child.stderr);
      assert.equal(store.status('p', destination).recoveryPending, true);
      const expectOld = (action === 'sync') === (point === 'before');
      const expected = expectOld ? 'old' : 'new';
      await assert.rejects(store.sync('p', next.id, destination, { isRunning: () => true }), /running/);
      assert.equal(store.status('p', destination).recoveryPending, true);
      if (point === 'before') {
        assert.equal(fs.existsSync(destination), false);
      } else {
        write(destination, '.ziportal-running', 'busy');
        assert.throws(() => store.recover('p', destination), /running/);
        fs.unlinkSync(join(destination, '.ziportal-running'));
        write(destination, 'value', 'external edit');
        assert.throws(() => store.recover('p', destination), /local edits/);
        assert.equal(read(destination, 'value'), 'external edit');
        assert.equal(store.status('p', destination).recoveryPending, true);
        write(destination, 'value', expected);
        write(destination, dependency, 'changed');
        assert.throws(() => store.recover('p', destination), /Dependency files changed/);
        assert.equal(store.status('p', destination).recoveryPending, true);
        write(destination, dependency, 'trusted');
      }
      const status = store.recover('p', destination);
      assert.equal(status.recoveryPending, false);
      assert.equal(status.snapshotId, expectOld ? old.id : next.id);
      assert.equal(read(destination, 'value'), expected);
      assert.equal(read(destination, dependency), 'trusted');
    }
  assert.equal(read(destination, 'value'), 'old');
});
