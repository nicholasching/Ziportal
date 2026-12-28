// Optional real HMR fixture: stage electron-vite@4 and vite@7 with npm install
// in a temporary directory and point ZIPORTAL_TEST_VITE_DIR at that directory.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  constants,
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
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'zp-native-')));
const checkout = join(root, 'fixture app');
const modules = join(checkout, 'node_modules');
const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
const staged = process.env.ZIPORTAL_TEST_VITE_DIR;

function write(file, text) {
  const path = join(checkout, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function waitFor(probe, description) {
  for (let i = 0; i < 200; i++) {
    if (probe()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function check(main, run, configFile) {
  const work = mkdtempSync(join(root, 'worker-'));
  const profilePath = mkdtempSync(join(root, 'profile-'));
  const file = (name) => join(profilePath, name);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '');
  for (const name of ['native-preview.cjs', 'native-shell.mjs']) {
    cpSync(new URL(name, import.meta.url), join(work, name));
  }
  write('package.json', JSON.stringify({ name: 'fixture', version: '1.2.3', main }));
  const child = fork(join(work, 'native-preview.cjs'), [], {
    cwd: checkout,
    env: { ...process.env, HOME: profilePath, APPDATA: profilePath, LOCALAPPDATA: profilePath },
    windowsHide: true,
  });
  const messages = [];
  const exited = once(child, 'exit');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 25_000);
  child.on('message', (message) => messages.push(message));
  const adapter = configFile ? 'electron-vite' : 'electron';
  child.send({ kind: 'start', adapter, main, configFile, profilePath });
  const expect = async (message) => {
    await waitFor(() => messages.length || child.exitCode !== null, 'runtime response');
    assert.deepEqual(messages, [message]);
  };
  try {
    await run({ child, read, file, messages, expect, profilePath });
  } finally {
    if (child.connected) child.send({ kind: 'stop' }, () => {});
    await exited;
    clearTimeout(timeout);
  }
  assert.equal(child.exitCode, messages[0]?.kind === 'error' ? 1 : 0);
  assert.equal(existsSync(join(work, 'node_modules')), false);
}

async function plain(esm) {
  const main = esm ? 'main.mjs' : 'src/index.cjs';
  write(
    main,
    (esm
      ? "import { app, BrowserWindow } from 'electron'; import fs from 'node:fs';"
      : "const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');") +
      `
    const profile = app.getPath('userData');
    const mark = (name, value = 'yes') => fs.writeFileSync(profile + '/' + name, value);
    mark('startup', JSON.stringify([app.isReady(), app.getAppPath(), process.cwd(), app.getVersion(),
      profile, app.getPath('sessionData'), app.commandLine.hasSwitch('remote-debugging-port')]));
    app.on('before-quit', () => mark('quit'));
    app.whenReady().then(async () => {
      app.dock?.hide();
      const win = new BrowserWindow({ show: false });
      win.once('show', () => { win.hide(); mark('focus'); });
      await win.loadURL('about:blank');
      mark('blank');
      while (!fs.existsSync(profile + '/go')) await new Promise(done => setTimeout(done, 20));
      await win.loadURL('data:text/html,<body>Real page</body>');
    });`,
  );
  await check(main, async ({ child, read, file, messages, expect, profilePath }) => {
    await waitFor(() => read('blank') || messages.length, 'blank window');
    assert.deepEqual(messages, []);
    assert.deepEqual(JSON.parse(read('startup')), [
      false,
      checkout,
      checkout,
      '1.2.3',
      profilePath,
      profilePath,
      false,
    ]);
    writeFileSync(file('go'), '');
    await expect({ kind: 'ready' });
    if (esm) child.disconnect();
    else {
      child.send({ kind: 'focus' });
      await waitFor(() => read('focus'), 'focus');
      child.send({ kind: 'stop' });
    }
    await waitFor(() => read('quit'), 'graceful shutdown');
  });
}

function render(value) {
  return `window.counter = (window.counter ?? 0) + 1;
    console.log('proof:' + [window.bridgeValue, window.counter, '${value}'].join('/'));
    if (import.meta.hot) import.meta.hot.accept();`;
}

async function hotUpdates() {
  write('out/main/index.js', 'existing main');
  write('out/preload/index.js', 'existing preload');
  write('node_modules/fixture-package/index.js', 'module.exports = "external";');
  write(
    'preview.config.ts',
    `
    import { defineConfig } from 'electron-vite';
    export default defineConfig({
      main: { build: { emptyOutDir: true, rollupOptions: {
        external: ['fixture-package'], output: { dir: 'out/main' } } } },
      preload: {},
      renderer: { server: { host: '0.0.0.0', port: 5173, hmr: { port: 5174 } } },
    });`,
  );
  write(
    'src/main/index.ts',
    `
    import { app, BrowserWindow } from 'electron';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import external from 'fixture-package';
    const mark = (name, value) => writeFileSync(join(app.getPath('userData'), name), value);
    app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
      app.dock?.hide();
      const win = new BrowserWindow({ show: false, webPreferences: {
        preload: join(__dirname, '../preload/index.js') } });
      win.webContents.on('console-message', (event) => {
        if (event.message.includes('[vite] connected')) mark('connected', external);
        if (event.message.startsWith('proof:')) mark('result', event.message);
        if (event.message.endsWith('/two')) win.close();
      });
      const url = process.env.ELECTRON_RENDERER_URL;
      mark('url', url);
      await win.loadURL(url);
    });`,
  );
  write(
    'src/preload/index.ts',
    `
    import { contextBridge } from 'electron';
    contextBridge.exposeInMainWorld('bridgeValue', 'preloaded');`,
  );
  write(
    'src/renderer/index.html',
    '<!doctype html><body><script type="module" src="/app.js"></script></body>',
  );
  write('src/renderer/app.js', render('one'));
  let url;
  await check(
    'out/main/index.js',
    async ({ expect, read, child }) => {
      await expect({ kind: 'ready' });
      url = read('url');
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.notEqual(new URL(url).port, '5173');
      await waitFor(
        () => read('connected') === 'external' && read('result') === 'proof:preloaded/1/one',
        'initial render',
      );
      write('src/renderer/app.js', render('two'));
      await waitFor(() => read('result') === 'proof:preloaded/2/two', 'renderer hot update');
      await waitFor(() => child.exitCode === 0, 'last window cleanup');
    },
    'preview.config.ts',
  );
  await assert.rejects(fetch(url));
  for (const scope of ['main', 'preload']) {
    assert.equal(readFileSync(join(checkout, 'out', scope, 'index.js'), 'utf8'), 'existing ' + scope);
  }
  assert.equal(existsSync(join(modules, '.vite')), false);
}

try {
  mkdirSync(modules, { recursive: true });
  if (staged) cpSync(join(staged, 'node_modules'), modules, copy);
  cpSync(new URL('../node_modules/electron', import.meta.url), join(modules, 'electron'), copy);
  await plain(false);
  await plain(true);
  write('error.cjs', 'throw new Error("fixture private detail");');
  await check('error.cjs', ({ expect }) => expect({ kind: 'error', stage: 'launch' }));
  write('closed.cjs', "require('electron').app.whenReady().then(() => require('electron').app.quit());");
  await check('closed.cjs', ({ expect }) => expect({ kind: 'error', stage: 'window' }));
  console.log('Plain Electron startup, readiness, focus, stop, disconnect and launch errors passed.');
  if (staged) {
    await hotUpdates();
    const config = readFileSync(join(checkout, 'preview.config.ts'), 'utf8');
    write('preview.config.ts', 'throw new Error("fixture configuration error");');
    await check(
      'out/main/index.js',
      ({ expect }) => expect({ kind: 'error', stage: 'build' }),
      'preview.config.ts',
    );
    write(
      'preview.config.ts',
      config.replace(
        'renderer: {',
        'renderer: { plugins: [{name: "fixture", configureServer() { throw new Error("fixture server error"); }}],',
      ),
    );
    await check(
      'out/main/index.js',
      ({ expect }) => expect({ kind: 'error', stage: 'server' }),
      'preview.config.ts',
    );
    console.log('Electron Vite build isolation, preload, private loopback HMR and teardown passed.');
  } else {
    console.log(
      'Set ZIPORTAL_TEST_VITE_DIR to an isolated electron-vite 4 and Vite 7 install for the HMR check.',
    );
  }
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 5 });
}
