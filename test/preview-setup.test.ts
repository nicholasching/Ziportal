import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { configurePreview, previewSettings, previewSetup } from '../src/preview/setup.js';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'preview test ')));
  const host = new Portal(join(root, 'host'));
  const peer = new Portal(join(root, 'peer'));
  const source = join(root, 'source');
  const local = join(root, 'other');
  const put = (name: string, data = '') => {
    const path = join(local, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  const module = (name: string, version = '1.0.0') =>
    put('node_modules/' + name + '/package.json', JSON.stringify({ name, version }));
  mkdirSync(source);
  put(
    'package.json',
    JSON.stringify({ name: 'project', main: 'out/main/index.js', devDependencies: { 'electron-vite': '*' } }),
  );
  put('electron.vite.config.ts', 'throw new Error("must not run config")');
  module('electron', '43.1.0');
  module('electron-vite', '4.0.1');
  module('vite', '7.0.0');
  const binary =
    process.platform === 'darwin'
      ? 'Electron.app/Contents/MacOS/Electron'
      : process.platform === 'win32'
        ? 'electron.exe'
        : 'electron';
  put('node_modules/electron/path.txt', binary);
  put('node_modules/electron/dist/' + binary);
  const close: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const fn of close) await fn();
    host.close();
    peer.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 4 });
  });
  return { root, host, peer, source, local, put, module, close };
}

test('native setup offers new isolation requirements only when enforceable and preserves existing ones', (t) => {
  const { host, local } = fixture(t);
  const { id } = host.add(local, 'test');
  const setup = previewSetup(host, id);
  const save = (restricted: boolean) =>
    configurePreview(host, id, setup.sessionId, 'electron-vite', {
      fingerprint: setup.native.fingerprint,
      incoming: false,
      restricted,
    });
  if (!setup.isolationAvailable) {
    assert.throws(() => save(true), /OS isolation is unavailable/);
    assert.equal(previewSetup(host, id).active, 'web');
    save(false);
    // Simulate a requirement saved by an older build.
    const settings = previewSettings(host, id);
    settings[0].approval!.restricted = true;
    host.state.set('preview-setup.' + id, settings);
  }
  assert.equal(save(true).restricted, true);
  assert.equal(save(false).restricted, false);
});

test('preview recommendations stay inert, are session bound and require a fresh local decision on launch drift', (t) => {
  const { root, host, local, put, module } = fixture(t);
  const { id, version } = host.add(local, 'test');
  const selected = previewSetup(host, id);
  assert.equal(selected.suggested, 'electron-vite');
  assert.equal(selected.ready, false);
  assert.ok(selected.native.fingerprint);
  const key = selected.sessionId;
  const approve = () =>
    configurePreview(host, id, key, 'electron-vite', {
      fingerprint: selected.native.fingerprint,
      incoming: false,
    });
  const staged = configurePreview(host, id, key, 'electron-vite');
  assert.equal(staged.active, 'web');
  assert.equal(staged.proposed, 'electron-vite');
  assert.equal(approve().ready, true);
  assert.equal(configurePreview(host, id, key, 'web').active, 'electron-vite');
  assert.equal(previewSetup(host, id, key, 'Missing runtime').ready, false);
  const alternate = join(root, 'alternate');
  mkdirSync(alternate);
  writeFileSync(join(alternate, 'index.html'), '<p>web</p>');
  host.preferSession(id, key);
  const other = host.addSession(id, alternate);
  assert.equal(previewSetup(host, id, other.id).active, 'web');
  assert.equal(previewSetup(host, id, other.id).ready, true);
  put('package-lock.json', '{}');
  assert.throws(approve, /changed/);
  assert.equal(previewSetup(host, id).ready, false);
  module('electron', '26.0.0');
  assert.match(previewSetup(host, id).native.issue!, /28/);
  put('package.json', JSON.stringify({ main: '../injected.js' }));
  assert.ok(previewSetup(host, id).native.issue);
  host.removeTrust(id, version);
  assert.equal(previewSetup(host, id).active, 'web');
});

test('native launch grants stay local and scoped to the primary session, pairing and checkout', async (t) => {
  const { root, host, peer, source, local, put, close } = fixture(t);
  const { id, version } = host.add(source, 'project');
  const key = host.selectedSession(id)!.id;
  const alternate = host.addSession(id, source, 'other', 'experiment');
  const service = await host.serve();
  close.push(service.close);
  const { workerId } = await peer.pair(service.url, host.invite([id], true).code, 'companion');
  assert.equal(peer.selectedSession(id, key)?.primary, true);
  assert.equal(peer.selectedSession(id, key)?.web, false);
  assert.equal(previewSetup(peer, id, key).native.checkout, undefined);
  peer.link(id, { checkout: local });
  const setup = () => previewSetup(peer, id, key);
  const approve = (incoming: boolean) =>
    configurePreview(peer, id, key, 'electron-vite', { fingerprint: setup().native.fingerprint, incoming });
  assert.throws(() => approve(true), /access/);
  peer.policy.trust(id, version);
  assert.equal(previewSetup(peer, id, alternate.id).native.checkout, undefined);
  assert.equal(approve(false).ready, true);
  const report = () => peer.bridge.devices.local(id, 'source');
  assert.equal(report().native, undefined);
  peer.allowPreviewRequests(id, true);
  assert.equal(report().native?.incoming, false);
  approve(true);
  const value = report();
  assert.equal(value.native?.incoming, true);
  assert.equal(peer.bridge.devices.local(id, 'fixture').native, undefined);
  assert.equal(JSON.stringify(value).includes(root), false);
  assert.equal(JSON.stringify(value).includes(setup().native.fingerprint!), false);
  const info = host.bridge.devices.record(id, workerId, value, true);
  assert.deepEqual(info?.native, { sessionId: key, adapter: 'electron-vite', incoming: true, ready: true });
  put('electron.vite.config.ts', 'changed');
  assert.equal(report().native?.ready, false);
  // A saved local decision is scoped to this pairing. No approval token goes on the wire.
  const reviewed = setup().native;
  configurePreview(peer, id, key, 'electron-vite', {
    fingerprint: reviewed.fingerprint,
    trustScope: reviewed.scope,
    incoming: true,
    live: true,
    sandboxOnly: true,
  });
  put('electron.vite.config.ts', 'changed again');
  assert.equal(report().native?.ready, true);
  assert.equal(report().native?.localDefault, true);
  assert.equal(JSON.stringify(report()).includes(reviewed.scope!), false);
  peer.allowPreviewRequests(id, false);
  assert.equal(report().accepts, false);
  peer.disconnect();
  assert.equal(peer.state.get('preview-setup.' + id), undefined);
});

test('persistent preview remembers the checkout across edits, rechecks prerequisites and can be withdrawn', (t) => {
  const { host, local, put, module } = fixture(t);
  const { id, version } = host.add(local, 'project');
  const setup = () => previewSetup(host, id);
  const initial = setup();
  const key = initial.sessionId;
  assert.ok(initial.native.scope);
  const decision = {
    incoming: false,
    live: true,
    fingerprint: initial.native.fingerprint,
    trustScope: initial.native.scope,
  };
  assert.equal(configurePreview(host, id, key, 'electron-vite').persistent, false);
  configurePreview(host, id, key, 'electron-vite', decision);
  put(
    'package.json',
    JSON.stringify({
      main: 'out/main/changed.js',
      scripts: { test: 'node test' },
      dependencies: { example: '1' },
    }),
  );
  put('package-lock.json', '{}');
  put('electron.vite.config.ts', 'export default {}');
  module('vite', '7.1.0');
  assert.notEqual(setup().native.fingerprint, initial.native.fingerprint);
  assert.equal(setup().ready, true);
  assert.equal(setup().persistent, true);
  assert.equal(setup().native.main, 'out/main/changed.js');
  assert.throws(() => configurePreview(host, id, key, 'electron-vite', decision), /changed/);
  module('vite', '5.0.0');
  assert.equal(setup().ready, false);
  assert.match(setup().problem!, /Vite 7/);
  module('vite', '7.1.0');
  assert.equal(setup().ready, true);
  configurePreview(host, id, key, 'electron-vite', {
    fingerprint: setup().native.fingerprint,
    incoming: false,
    live: true,
  });
  assert.equal(setup().persistent, false);
  put('package-lock.json', '{"version":2}');
  assert.equal(setup().ready, false);
  configurePreview(host, id, key, 'electron-vite', { ...decision, fingerprint: setup().native.fingerprint });
  host.removeTrust(id, version);
  assert.equal(setup().persistent, false);
  assert.equal(setup().active, 'web');
});

test('persistent trust rejects a replacement checkout, profile, device or session even for identical launch files', (t) => {
  const { root, host, local } = fixture(t);
  const { id } = host.add(local, 'project');
  const initial = previewSetup(host, id);
  const key = initial.sessionId;
  const profilePath = join(root, 'existing');
  mkdirSync(profilePath);
  const decision = {
    fingerprint: initial.native.fingerprint,
    trustScope: initial.native.scope,
    incoming: false,
    profilePath,
  };
  const save = () => configurePreview(host, id, key, 'electron-vite', decision);
  assert.equal(save().ready, true);
  const alternate = host.addSession(id, local, 'Other', 'other');
  assert.notEqual(previewSetup(host, id, alternate.id).native.scope, initial.native.scope);
  assert.equal(previewSetup(host, id, alternate.id).persistent, false);
  renameSync(profilePath, profilePath + '.old');
  mkdirSync(profilePath);
  assert.match(previewSetup(host, id, key).problem!, /profile changed/);
  assert.equal(save().sandboxOnly, true);
  const old = local + '.old';
  renameSync(local, old);
  cpSync(old, local, { recursive: true });
  assert.equal(previewSetup(host, id, key).native.fingerprint, initial.native.fingerprint);
  assert.match(previewSetup(host, id, key).problem!, /checkout or adapter changed/);
  assert.throws(save, /checkout changed/);
  rmSync(local, { recursive: true });
  renameSync(old, local);
  assert.equal(previewSetup(host, id, key).ready, true);
  const settings = previewSettings(host, id);
  settings[0].approval!.trustScope = 'other-device';
  host.state.set('preview-setup.' + id, settings);
  assert.equal(previewSetup(host, id, key).ready, false);
});

test('a live grant requires explicit review, local metadata pins and a separate existing profile', (t) => {
  const { root, host, local, put } = fixture(t);
  const { id } = host.add(local, 'test');
  const session = host.selectedSession(id)!.id;
  const initial = configurePreview(host, id, session, 'electron-vite');
  assert.equal(initial.live, false);
  const decision = {
    live: true,
    includeUntracked: true,
    incoming: true,
    fingerprint: initial.native.fingerprint,
  };
  assert.throws(() =>
    configurePreview(host, id, session, 'electron-vite', { ...decision, profilePath: local }),
  );
  const profilePath = join(root, 'profile');
  mkdirSync(profilePath);
  const next = configurePreview(host, id, session, 'electron-vite', { ...decision, profilePath });
  assert.equal(next.live, true);
  assert.equal(next.incoming, false);
  assert.equal(next.includeUntracked, true);
  assert.equal(next.sandboxOnly, true);
  put(
    'package.json',
    JSON.stringify({
      name: 'project',
      main: 'out/main/index.js',
      devDependencies: { 'electron-vite': '*' },
      scripts: { test: 'node edit.js' },
    }),
  );
  assert.equal(previewSetup(host, id, session).ready, false);
});
