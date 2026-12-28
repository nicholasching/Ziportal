import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MirrorSource, NativeMirror, mirrorFingerprint, mirrorLimits } from '../src/preview/mirror.js';
import { manifestId, sha256 } from '../src/storage/manifest.js';
import type { SourcePin } from '../src/storage/types.js';

function write(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-mirror-')));
  const host = join(root, 'host'),
    local = join(root, 'desktop'),
    scratch = join(root, 'private');
  const pins: SourcePin[] = [];
  const sources: MirrorSource[] = [];
  const mirrors: NativeMirror[] = [];
  t.after(() => {
    for (const source of sources) source.close();
    for (const mirror of mirrors) mirror.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const dir of [host, local]) {
    const eol = dir === host ? '\n' : '\r\n';
    write(dir, 'package.json', '{"main":"out/main/index.js"}' + eol);
    write(dir, 'package-lock.json', '{"lockfileVersion":3}' + eol);
    write(dir, 'electron.vite.config.mjs', 'throw new Error("never load config during capture")' + eol);
    write(dir, 'node_modules/example/index.js', dir === host ? 'coordinator' : 'desktop');
    write(dir, 'src/main/index.ts', dir === host ? 'before' : 'original');
  }
  write(host, 'src/renderer/view.ts', 'view');
  write(host, 'src/preload/index.ts', 'preload');
  write(scratch, 'untouched', 'outside');
  function source(untracked = false) {
    const s = new MirrorSource('project', host, () => pins, untracked);
    sources.push(s);
    return s;
  }
  function mirror(dir = local) {
    const m = new NativeMirror('project', dir, scratch, () => pins);
    mirrors.push(m);
    return m;
  }
  return { root, host, local, scratch, pins, source, mirror };
}

test('paired preview updates only changed paths, reuses moved bytes and rebuilds only the shell', async (t) => {
  const { host, local, scratch, source, mirror } = setup(t);
  const from = source(),
    to = mirror(),
    web = mirror(host);
  const requests: string[] = [];
  const fetch = async (id: string, digest: string) => {
    requests.push(digest);
    return from.blob(id, digest);
  };
  const initial = await from.manifest();
  assert.ok(initial);
  assert.equal(initial.launch, mirrorFingerprint(local));
  assert.equal(await to.apply(initial, fetch), true);
  assert.equal(await web.apply(initial, fetch), true);
  assert.equal(to.id, initial.id);
  assert.equal(await from.manifest(to.id), undefined);
  assert.equal(readFileSync(join(to.path, 'node_modules/example/index.js'), 'utf8'), 'desktop');
  assert.equal(readFileSync(join(web.path, 'node_modules/example/index.js'), 'utf8'), 'coordinator');
  assert.equal(readFileSync(join(to.path, 'src/main/index.ts'), 'utf8'), 'before');
  assert.equal(readFileSync(join(local, 'src/main/index.ts'), 'utf8'), 'original');
  const main = join(web.path, 'src/main/index.ts');
  const before = lstatSync(main);
  requests.length = 0;
  assert.equal(await to.apply(initial, fetch), false);
  assert.deepEqual(requests, []);
  write(host, 'src/renderer/view.ts', 'changed');
  write(host, 'theme.css', 'body {}');
  let edit = await from.manifest(initial.id);
  for (let i = 0; !edit && i < 80; i++) {
    await delay(25);
    edit = await from.manifest(initial.id);
  }
  assert.ok(edit);
  assert.equal(edit.shell, initial.shell);
  assert.equal(await to.apply(edit, fetch), false);
  assert.deepEqual(requests.sort(), [sha256('changed'), sha256('body {}')].sort());
  assert.equal(await web.apply(edit, fetch), false);
  assert.equal(readFileSync(join(web.path, 'src/renderer/view.ts'), 'utf8'), 'changed');
  assert.equal(lstatSync(main).ino, before.ino);
  assert.equal(lstatSync(main).mtimeMs, before.mtimeMs);
  assert.throws(() => from.blob(initial.id, sha256('before')));
  assert.throws(() => from.blob(edit.id, sha256('view')));
  requests.length = 0;
  renameSync(join(host, 'src/preload/index.ts'), join(host, 'src/bridge.ts'));
  unlinkSync(join(host, 'theme.css'));
  const move = await from.manifest();
  assert.ok(move);
  assert.equal(await to.apply(move, fetch), true);
  assert.deepEqual(requests, []);
  assert.equal(existsSync(join(to.path, 'src/preload')), false);
  assert.equal(existsSync(join(to.path, 'theme.css')), false);
  assert.equal(readFileSync(join(to.path, 'src/bridge.ts'), 'utf8'), 'preload');
  write(host, 'src/main/index.ts', 'after');
  const update = await from.manifest();
  assert.ok(update);
  assert.equal(await to.apply(update, fetch), true);
  assert.deepEqual(requests, [sha256('after')]);
  to.close();
  assert.ok(!existsSync(to.path));
  assert.equal(readFileSync(join(scratch, 'untouched'), 'utf8'), 'outside');
  assert.equal(readFileSync(join(local, 'node_modules/example/index.js'), 'utf8'), 'desktop');
  await assert.rejects(to.apply(update, fetch), /closed/);
  from.close();
  assert.throws(() => from.blob(update.id, sha256('after')));
});

test('Git edits, explicit untracked files and reviewed pins stay inside capture policy', async (t) => {
  const { host, pins, source, mirror } = setup(t);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', host, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
        stdio: 'pipe',
        windowsHide: true,
      },
    );
  write(host, '.gitignore', 'ignored.js\nnode_modules\n');
  const privateFiles = [
    '.env.local',
    'vault/test.ts',
    'out/main/index.js',
    'user-data/a.js',
    'credentials.json',
    'keys.pem',
    'personal/local.json',
    'cache.sqlite',
  ];
  for (const path of privateFiles) write(host, path, 'private');
  const path = 'src/secrets.ts',
    text = 'export const moduleName = 1;';
  write(host, path, text);
  git('init', '-q');
  git('add', '.');
  write(host, 'src/main/index.ts', 'working edit');
  write(host, 'new.ts', 'new');
  write(host, 'ignored.js', 'ignored');
  const tracked = source(),
    all = source(true),
    to = mirror();
  const first = await tracked.manifest();
  assert.ok(first);
  assert.equal(first.files['src/main/index.ts'], sha256('working edit'));
  assert.equal(first.files['new.ts'], undefined);
  assert.equal(first.files[path], undefined);
  pins.push({ path, digest: sha256(text) });
  const next = await all.manifest();
  assert.ok(next);
  assert.equal(next.files[path], sha256(text));
  assert.equal(next.files['new.ts'], sha256('new'));
  for (const file of [...privateFiles, 'node_modules/example/index.js', 'ignored.js'])
    assert.equal(next.files[file], undefined);
  assert.throws(() => all.blob(next.id, sha256('private')));
  assert.equal(await to.apply(next, async (id, digest) => all.blob(id, digest)), true);
  assert.equal(readFileSync(join(to.path, path), 'utf8'), text);
  const pin = pins.pop()!;
  assert.throws(() => all.blob(next.id, pin.digest));
  await assert.rejects(to.apply(next, async () => assert.fail('no transfer after revocation')));
  pins.push(pin);
  write(host, path, 'different');
  await assert.rejects(all.manifest(), /allowlist/);
  assert.throws(() => all.blob(next.id, pin.digest));
});

test('configuration drift, forged manifests and corrupt bytes fail before changing the mirror', async (t) => {
  const { source, mirror, host, local } = setup(t);
  const from = source(),
    to = mirror();
  const fetch = async (id: string, digest: string) => from.blob(id, digest);
  const first = await from.manifest();
  assert.ok(first);
  await to.apply(first, fetch);
  for (const file of [
    '../escape',
    'node_modules/remote.js',
    'src/.env',
    'personal/test.js',
    'SRC/nested.ts',
  ]) {
    const files = { ...first.files, [file]: sha256('bad') };
    const bad = { ...first, files, id: manifestId(first.projectId, files, first.executable) };
    await assert.rejects(to.apply(bad, fetch));
  }
  await assert.rejects(to.apply({ ...first, shell: sha256('lie') }, fetch));
  await assert.rejects(
    to.apply({ ...first, projectId: 'other', id: manifestId('other', first.files, first.executable) }, fetch),
  );
  write(host, 'src/main/index.ts', 'pending');
  const next = await from.manifest();
  assert.ok(next);
  await assert.rejects(to.apply(next, async () => Buffer.from('corrupt')));
  assert.equal(to.id, first.id);
  assert.equal(readFileSync(join(to.path, 'src/main/index.ts'), 'utf8'), 'before');
  write(host, 'electron.vite.config.mjs', 'new configuration');
  const changed = await from.manifest();
  assert.ok(changed);
  await assert.rejects(
    to.apply(changed, async () => assert.fail('no fetch on mismatch')),
    /differ/,
  );
  await assert.rejects(to.apply({ ...changed, launch: first.launch }, fetch), /differ/);
  write(local, 'package-lock.json', '{}');
  await assert.rejects(to.apply(first, fetch), /differ/);
  assert.equal(readFileSync(join(to.path, 'src/main/index.ts'), 'utf8'), 'before');
});

test('links, large payloads and injected destination directories cannot escape the generated tree', async (t) => {
  const { root, host, source, mirror } = setup(t);
  const from = source(),
    to = mirror();
  const fetch = async (id: string, digest: string) => from.blob(id, digest);
  const outside = join(root, 'external');
  write(outside, 'data.js', 'protected');
  const link = join(host, 'linked.js');
  linkSync(join(outside, 'data.js'), link);
  await assert.rejects(from.manifest());
  unlinkSync(link);
  const dir = join(host, 'imported');
  symlinkSync(outside, dir, 'junction');
  await assert.rejects(from.manifest());
  unlinkSync(dir);
  writeFileSync(join(host, 'huge.js'), Buffer.alloc(mirrorLimits.blob + 1));
  await assert.rejects(from.manifest(), /limit/);
  unlinkSync(join(host, 'huge.js'));
  write(host, 'imported/data.js', 'unsafe');
  const snapshot = await from.manifest();
  assert.ok(snapshot);
  symlinkSync(outside, join(to.path, 'imported'), 'junction');
  await assert.rejects(to.apply(snapshot, fetch));
  assert.equal(readFileSync(join(outside, 'data.js'), 'utf8'), 'protected');
});

test('cross-host launch comparison permits script-only differences and pins dependencies, entry and lockfiles', (t) => {
  const { host, local } = setup(t);
  const expected = mirrorFingerprint(host);
  write(
    local,
    'package.json',
    JSON.stringify({ main: 'out/main/index.js', scripts: { test: 'node different.js' } }),
  );
  assert.equal(mirrorFingerprint(local), expected);
  for (const delta of [{ main: 'other.js' }, { dependencies: { other: '1.0.0' } }]) {
    write(local, 'package.json', JSON.stringify({ main: 'out/main/index.js', ...delta }));
    assert.notEqual(mirrorFingerprint(local), expected);
  }
  write(local, 'package.json', '{"main":"out/main/index.js"}');
  write(local, 'package-lock.json', '{}');
  assert.notEqual(mirrorFingerprint(local), expected);
});
