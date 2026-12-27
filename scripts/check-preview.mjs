import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function run() {
  const { default: executable } = await import('electron');
  const root = mkdtempSync(join(tmpdir(), 'zp-preview-check-'));
  try {
    const env = { ...process.env, ZIPORTAL_PREVIEW_TEST: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(executable, [fileURLToPath(import.meta.url), '--user-data-dir=' + root], {
      env,
      encoding: 'utf8',
      timeout: 45_000,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0 || !existsSync(join(root, 'passed'))) {
      throw new Error('Electron preview check failed. ' + result.stderr.slice(-1500));
    }
    console.log(
      'Electron preview passed with scoped loopback requests, JS and CSS hot updates, isolated profiles, cleanup, restart and revocation.',
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function renderCode(state) {
  return `window.counter = (window.counter ?? 0) + 1;
    document.body.dataset.version = '${state}';
    if (import.meta.hot) import.meta.hot.accept();`;
}

async function waitFor(probe, description) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function check({ app, BrowserWindow }) {
  const root = mkdtempSync(join(process.env.ZIPORTAL_PREVIEW_TEST, 'fixture-'));
  const profile = join(root, 'electron');
  mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.dock?.hide();
  app.on('window-all-closed', () => {});
  const connected = new WeakSet();
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (event) => {
      if (event.message?.includes('[vite] connected')) connected.add(contents);
    });
  });
  await app.whenReady();

  const { Portal } = await import('../dist/src/app/portal.js');
  const { PreviewRouting } = await import('../dist/src/app/preview-routing.js');
  const { PreviewWindows } = await import('../dist/src/desktop/preview.js');
  const { PREVIEW_HEADER } = await import('../dist/src/preview/host.js');
  const source = new Portal(join(root, 'source-data'));
  const peer = new Portal(join(root, 'peer-data'));
  const coordinator = new PreviewRouting(source);
  const companion = new PreviewRouting(peer);
  const windows = new PreviewWindows(peer, () => companion, true);
  const checkout = join(root, 'checkout');
  const renderer = join(checkout, 'renderer');
  mkdirSync(renderer, { recursive: true });
  writeFileSync(
    join(renderer, 'index.html'),
    '<!doctype html><head><link rel="stylesheet" href="/styles.css"></head>' +
      '<body>Disposable preview<script type="module" src="/app.js"></script></body>',
  );
  writeFileSync(join(renderer, 'app.js'), renderCode('first'));
  writeFileSync(join(renderer, 'styles.css'), 'body { color: red }');
  const listener = await source.serve();
  try {
    const project = source.add(checkout, 'preview-fixture');
    source.policy.trust(project.id, project.version);
    const { code } = source.invite([project.id], true);
    const { workerId } = await peer.pair(listener.url, code, 'Disposable peer');
    peer.policy.trust(project.id, project.version);
    peer.state.set('remote-preview.' + project.id, true);
    const [session] = peer.bridge.sessions(project.id);
    assert.ok(session && !session.checkout, 'The paired catalog must omit checkout paths');
    const submit = async (action, profile, expected = 'done') => {
      const request = coordinator.requests.send({
        projectId: project.id,
        device: workerId,
        sessionId: session.id,
        profile,
        action,
      });
      await windows.poll(true);
      assert.equal(coordinator.requests.status(project.id, request.id), expected);
    };

    const delayed = coordinator.requests.send({
      projectId: project.id,
      device: workerId,
      sessionId: session.id,
      profile: 'default',
      action: 'open',
    });
    peer.state.set('shared.' + project.id, false);
    await windows.poll(true);
    assert.equal(coordinator.requests.status(project.id, delayed.id), 'pending');
    peer.state.set('shared.' + project.id, true);
    peer.bridge.rejectCredentials(workerId);
    await windows.poll(true);
    assert.equal(coordinator.requests.status(project.id, delayed.id), 'pending');
    await peer.bridge.refresh();
    await windows.poll(true);
    assert.equal(coordinator.requests.status(project.id, delayed.id), 'done');
    await submit('open', 'default');
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    const [main] = BrowserWindow.getAllWindows();
    const partition = main.webContents.session;
    assert.equal(partition.listenerCount('will-download'), 1);
    const invalid = coordinator.requests.send({
      projectId: project.id,
      device: workerId,
      sessionId: 'gone',
      profile: 'sandbox',
      action: 'open',
    });
    await windows.poll(true);
    assert.equal(coordinator.requests.status(project.id, invalid.id), 'failed');
    assert.ok(!main.isDestroyed(), 'A failed request must leave unrelated windows running');
    const read = () =>
      main.webContents.executeJavaScript(
        '[document.body.dataset.version, window.counter, getComputedStyle(document.body).color]',
      );
    await waitFor(() => connected.has(main.webContents), 'authenticated Vite connection');
    assert.deepEqual(await read(), ['first', 1, 'rgb(255, 0, 0)']);
    await main.webContents.executeJavaScript("localStorage.setItem('fixture', 'default only')");
    writeFileSync(join(renderer, 'styles.css'), 'body { color: blue }');
    writeFileSync(join(renderer, 'app.js'), renderCode('second'));
    await waitFor(async () => {
      const [state, , color] = await read();
      return state === 'second' && color === 'rgb(0, 0, 255)';
    }, 'renderer hot update');
    assert.deepEqual(
      await read(),
      ['second', 2, 'rgb(0, 0, 255)'],
      'Hot reload must preserve renderer state',
    );

    await submit('open', 'sandbox');
    const sandbox = BrowserWindow.getAllWindows().find((win) => win !== main);
    assert.ok(sandbox);
    assert.equal(sandbox.webContents.getURL(), main.webContents.getURL());
    assert.equal(await sandbox.webContents.executeJavaScript("localStorage.getItem('fixture')"), null);
    await submit('stop', 'sandbox');
    assert.ok(sandbox.isDestroyed() && !main.isDestroyed());
    assert.equal(await main.webContents.executeJavaScript("localStorage.getItem('fixture')"), 'default only');
    await submit('stop', 'default');
    assert.ok(main.isDestroyed());
    assert.equal(partition.listenerCount('will-download'), 0);
    assert.deepEqual(peer.previews.active(), []);

    await coordinator.host.close(session.id);
    const open = coordinator.host.open.bind(coordinator.host);
    try {
      // Interrupt after the grant was issued, before the response reaches the companion.
      coordinator.host.open = async (...args) => {
        const endpoint = await open(...args);
        windows.closeRemote();
        return endpoint;
      };
      await submit('open', 'default', 'failed');
      assert.deepEqual(peer.previews.active(), []);
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      // An HTTP rejection must unwind handlers installed on the reusable partition.
      coordinator.host.open = async (...args) => ({ ...(await open(...args)), token: 'x'.repeat(43) });
      await submit('open', 'default', 'failed');
      assert.equal(partition.listenerCount('will-download'), 0);
      assert.deepEqual(peer.previews.active(), []);
      assert.equal(BrowserWindow.getAllWindows().length, 0);
    } finally {
      coordinator.host.open = open;
    }
    await submit('open', 'default');
    const [restored] = BrowserWindow.getAllWindows();
    assert.equal(restored.webContents.session, partition);
    assert.equal(partition.listenerCount('will-download'), 1);
    assert.equal(
      await restored.webContents.executeJavaScript("localStorage.getItem('fixture')"),
      'default only',
    );
    const endpoint = await peer.remote().request(project.id, 'preview.open', { id: session.id });
    const readIndex = () => fetch(endpoint.url, { headers: { [PREVIEW_HEADER]: endpoint.token } });
    assert.equal((await readIndex()).status, 200);
    const localRoot = join(root, 'local');
    mkdirSync(localRoot);
    writeFileSync(join(localRoot, 'index.html'), '<!doctype html><body>Local preview</body>');
    const local = peer.add(localRoot, 'local-fixture');
    peer.policy.trust(local.id, local.version);
    const localRequest = companion.requests.send({
      projectId: local.id,
      device: peer.state.hostId,
      profile: 'default',
      action: 'open',
    });
    await windows.poll();
    assert.equal(companion.requests.status(local.id, localRequest.id), 'done');
    const localWindow = BrowserWindow.getAllWindows().find((win) => win !== restored);
    assert.ok(localWindow);
    source.queue.revoke(workerId);
    coordinator.checkRevocations();
    assert.equal((await readIndex()).status, 403);
    const separate = new Portal(join(root, 'peer-data'));
    try {
      separate.disconnect();
    } finally {
      separate.close();
    }
    await windows.poll();
    assert.ok(restored.isDestroyed(), 'A local poll must see credentials removed by another process');
    windows.closeRemote();
    assert.ok(!localWindow.isDestroyed());
    assert.equal(peer.previews.active().length, 1);
    localWindow.destroy();
    assert.equal(partition.listenerCount('will-download'), 0);
    assert.equal(peer.previews.active().length, 0);
    writeFileSync(join(process.env.ZIPORTAL_PREVIEW_TEST, 'passed'), 'ok', { flag: 'wx' });
  } finally {
    windows.close();
    await listener.close();
    await companion.close();
    await coordinator.close();
    peer.close();
    source.close();
  }
}

if (process.versions.electron) {
  const electron = await import('electron');
  // Electron emits ready once it has evaluated its ESM entry point.
  void check(electron).then(
    () => electron.app.exit(0),
    (error) => {
      console.error(error);
      electron.app.exit(1);
    },
  );
} else {
  await run();
}
