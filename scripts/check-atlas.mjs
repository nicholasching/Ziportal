import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function waitFor(probe, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + description);
}

// The Node parent owns the standalone process so even a hung preview can be cleaned up.
async function run() {
  const { default: executable } = await import('electron');
  const { Portal } = await import('../dist/src/app/portal.js');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'zp-atlas-')));
  const source = join(root, 'source');
  const offline = join(root, 'offline');
  const marker = join(offline, '.ziportal-running');
  const portal = new Portal(join(root, 'coordinator'));
  try {
    cpSync(fileURLToPath(new URL('../examples/atlas/', import.meta.url)), source, {
      recursive: true,
      filter: (file) => !['node_modules', '.ziportal-running', '.git'].includes(basename(file)),
    });
    const { id, version } = portal.add(source, 'Atlas');
    portal.link(id, { store: offline });
    portal.policy.trust(id, version);
    portal.publish(id, 'original');
    await portal.sync(id, true);
    assert.ok(!existsSync(join(offline, '.git')) && !existsSync(join(offline, 'node_modules')));

    // Use the same entry point as npm run dev. The npm wrapper is covered in test/atlas.test.ts.
    const child = spawn(process.execPath, ['dev.js'], {
      cwd: offline,
      windowsHide: true,
      env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    const closed = once(child, 'close');
    child.stdin.on('error', () => {});
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      output += String(chunk);
    });
    try {
      const address = () => /Atlas: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(output)?.[1];
      await waitFor(() => address() || child.exitCode !== null, 'the offline server');
      const url = address();
      assert.ok(url, output.slice(-500));
      assert.equal(JSON.parse(readFileSync(marker, 'utf8')).pid, child.pid);
      writeFileSync(join(source, 'renderer', 'styles.css'), '\n/* Next snapshot */\n', { flag: 'a' });
      portal.publish(id, 'next');
      await assert.rejects(portal.sync(id, true), /running application/i);

      const env = { ...process.env, ZIPORTAL_ATLAS_TEST: root, ZIPORTAL_ATLAS_URL: url };
      delete env.ELECTRON_RUN_AS_NODE;
      const result = spawnSync(
        executable,
        [fileURLToPath(import.meta.url), '--user-data-dir=' + join(root, 'electron')],
        {
          env,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 45_000,
        },
      );
      if (result.error) throw result.error;
      if (result.status !== 0 || !existsSync(join(root, 'passed'))) {
        throw new Error('Atlas preview failed. ' + result.stderr.slice(-1800));
      }
      assert.equal(child.exitCode, null);
      assert.equal((await fetch(url)).status, 200);
    } finally {
      child.stdin.end('q\n');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      try {
        await closed;
      } finally {
        clearTimeout(timeout);
      }
    }
    assert.equal(child.exitCode, 0);
    assert.equal(existsSync(marker), false);
    await portal.sync(id, true);
    assert.match(readFileSync(join(offline, 'renderer', 'styles.css'), 'utf8'), /Next snapshot/);
    console.log(
      'Atlas passed preview edits, hot reload, profile isolation, responsive layouts and offline sync protection.',
    );
  } finally {
    portal.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function check({ app, BrowserWindow, nativeTheme }) {
  const root = process.env.ZIPORTAL_ATLAS_TEST;
  const profile = join(root, 'electron');
  mkdirSync(profile, { recursive: true });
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
  const { PreviewWindows } = await import('../dist/src/desktop/preview.js');
  const { PreviewRouting } = await import('../dist/src/app/preview-routing.js');
  const portal = new Portal(join(root, 'preview'));
  const routing = new PreviewRouting(portal);
  const windows = new PreviewWindows(portal, () => routing, true);
  const source = join(root, 'source');
  const title = 'document.getElementById("title").value';
  const count = 'document.querySelectorAll(".note").length';
  try {
    const project = portal.add(source, 'Atlas');
    portal.policy.trust(project.id, project.version);
    const [session] = portal.bridge.sessions(project.id);
    const submit = (action, profile) =>
      windows.execute({
        action,
        device: portal.state.hostId,
        id: randomUUID(),
        projectId: project.id,
        profile,
        sessionId: session.id,
        expiresAt: Date.now() + 30_000,
      });
    nativeTheme.themeSource = 'light';
    await submit('open', 'default');
    const [main] = BrowserWindow.getAllWindows();
    assert.equal(main.isVisible(), false);
    const read = (text) => main.webContents.executeJavaScript(text);
    const click = (id) => read(`document.getElementById(${JSON.stringify(id)}).click()`);
    const type = (id, value) =>
      read(`{
      const field = document.getElementById(${JSON.stringify(id)});
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }`);
    const checkLayout = async (width, height, visible) => {
      main.setContentSize(width, height);
      await waitFor(
        () =>
          read(`document.querySelector('${visible}').clientWidth > 0 &&
        Math.abs(innerWidth - ${width}) <= 2 && document.body.scrollWidth <= innerWidth &&
        document.body.scrollHeight <= innerHeight`),
        visible + ' layout',
      );
    };

    await waitFor(() => connected.has(main.webContents), 'the Atlas hot update channel');
    await checkLayout(1060, 740, 'aside');
    assert.equal(await read(title), 'The north trail');
    assert.equal(await read(count), 5);
    await click('new-note');
    await type('title', 'Alpine lake');
    await type('body', 'Three new lines.');
    await click('toggle-pin');
    assert.equal(await read(count), 6);
    assert.equal(await read('document.getElementById("word-count").textContent'), '3 words');
    const loaded = once(main.webContents, 'did-finish-load');
    connected.delete(main.webContents);
    main.reload();
    await loaded;
    await waitFor(() => connected.has(main.webContents), 'the restored Atlas hot update channel');
    assert.equal(await read(title), 'Alpine lake');
    assert.equal(await read('document.getElementById("toggle-pin").ariaPressed'), 'true');

    await submit('open', 'sandbox');
    const sandbox = BrowserWindow.getAllWindows().find((window) => window !== main);
    assert.equal(await sandbox.webContents.executeJavaScript(title), 'The north trail');
    await submit('stop', 'sandbox');
    assert.ok(sandbox.isDestroyed() && !main.isDestroyed());

    await read('window.keptDuringHotUpdate = true');
    writeFileSync(join(source, 'renderer', 'app.js'), '\ndocument.body.dataset.hot = "updated";\n', {
      flag: 'a',
    });
    await waitFor(() => read('document.body.dataset.hot === "updated"'), 'the Atlas hot update');
    assert.equal(await read('window.keptDuringHotUpdate'), true);
    assert.equal(await read(title), 'Alpine lake');
    await click('new-note');
    assert.equal(await read(count), 7, 'Hot reload must preserve a single click handler');
    await click('delete-note');
    await click('cancel');
    assert.equal(await read(count), 7);
    await click('delete-note');
    await click('confirm-delete');
    assert.equal(await read(count), 6);
    nativeTheme.themeSource = 'dark';
    await waitFor(() => read("matchMedia('(prefers-color-scheme: dark)').matches"), 'dark mode');
    await checkLayout(390, 760, '#back-to-list');
    await click('back-to-list');
    await checkLayout(390, 760, 'aside');
    await type('search', 'daypack');
    assert.equal(await read(count), 1);
    await read('document.querySelector(".note").click()');
    assert.equal(await read(title), 'Daypack checklist');
    await submit('stop', 'default');

    const shell = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    try {
      await shell.loadURL(process.env.ZIPORTAL_ATLAS_URL);
      assert.equal(await shell.webContents.executeJavaScript(title), 'The north trail');
      await shell.loadFile(join(root, 'offline', 'renderer', 'index.html'));
      assert.equal(await shell.webContents.executeJavaScript(count), 5);
    } finally {
      shell.destroy();
    }
    writeFileSync(join(root, 'passed'), 'ok', { flag: 'wx' });
  } finally {
    windows.close();
    await routing.close();
    portal.close();
  }
}

if (process.versions.electron) {
  const electron = await import('electron');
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
