// Optional real HMR fixture: stage electron-vite@4 and vite@7 with npm install
// in a temporary directory and point ZIPORTAL_TEST_VITE_DIR at that directory.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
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

async function check(main, run, configFile, { cwd = checkout, ...options } = {}) {
  const work = mkdtempSync(join(root, 'worker-'));
  const profilePath = options.profilePath ?? mkdtempSync(join(root, 'profile-'));
  const file = (name) => join(profilePath, name);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '');
  for (const name of ['native-preview.cjs', 'native-shell.mjs']) {
    cpSync(new URL(name, import.meta.url), join(work, name));
  }
  if (cwd === checkout) write('package.json', JSON.stringify({ name: 'fixture', version: '1.2.3', main }));
  const child = fork(join(work, 'native-preview.cjs'), [], {
    cwd,
    env: { ...process.env, HOME: profilePath, APPDATA: profilePath, LOCALAPPDATA: profilePath },
    windowsHide: true,
  });
  const messages = [];
  const exited = once(child, 'exit');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 45_000);
  child.on('message', (message) => messages.push(message));
  const adapter = configFile ? 'electron-vite' : 'electron';
  child.send(
    options.kind === 'host'
      ? { configFile, ...options }
      : { kind: 'start', adapter, main, configFile, profilePath, ...options },
  );
  let index = 0;
  const expect = async (message) => {
    await waitFor(() => messages.length > index || child.exitCode !== null, 'runtime response');
    assert.deepEqual(messages[index++], message);
  };
  try {
    await run({ child, read, file, messages, expect, profilePath });
  } finally {
    if (child.connected) child.send({ kind: 'stop' }, () => {});
    await exited;
    clearTimeout(timeout);
  }
  assert.equal(child.exitCode, messages.at(-1)?.kind === 'error' ? 1 : 0);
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
      const win = new BrowserWindow({ show: false, width: 280, height: 140 });
      // Exercise the focus IPC without taking focus from a developer's desktop.
      win.show = () => mark('show');
      win.focus = () => mark('focus');
      await win.loadURL('about:blank');
      mark('blank');
      while (!fs.existsSync(profile + '/go')) await new Promise(done => setTimeout(done, 20));
      await win.loadURL('data:text/html,<body>Real page</body>');
      mark('loaded');
      while (!fs.existsSync(profile + '/reveal')) await new Promise(done => setTimeout(done, 20));
      if (${esm}) win.removeAllListeners('show'); // Simulate a missed show event.
      win.showInactive();
      if (!win.isVisible()) throw new Error();
      const helper = new BrowserWindow({ show: false });
      helper.show = () => mark('helper');
      await helper.loadURL('data:text/html,<body>Background helper</body>');
      mark('helper-loaded');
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
    await waitFor(() => read('loaded') || messages.length, 'hidden renderer');
    await delay(180);
    assert.deepEqual(messages, [], 'A loaded but hidden renderer is not ready');
    writeFileSync(file('reveal'), '');
    await expect({ kind: 'ready' });
    await waitFor(() => read('helper-loaded'), 'background window');
    if (esm) child.disconnect();
    else {
      child.send({ kind: 'focus' });
      await waitFor(() => read('focus'), 'focus');
      assert.equal(read('show'), 'yes');
      assert.equal(read('helper'), '');
      child.send({ kind: 'stop' });
    }
    await waitFor(() => read('quit'), 'graceful shutdown');
  });
}

async function profileLock() {
  const profilePath = mkdtempSync(join(root, 'existing-profile-'));
  const options = { profilePath, externalProfile: true };
  const main = 'profile.cjs';
  write(
    main,
    `const { app, BrowserWindow } = require('electron');
    if (!app.hasSingleInstanceLock()) throw new Error();
    require('node:fs').writeFileSync(app.getPath('userData') + '/owner', String(process.pid));
    app.whenReady().then(() => {
      app.dock?.hide();
      const win = new BrowserWindow({ show: false, width: 280, height: 140 });
      // Exercise the actual Windows first-show path, including STARTUPINFO.
      win.once('ready-to-show', () => process.platform === 'win32' ? win.show() : win.showInactive());
      win.loadURL('data:text/html,<body>Profile owner</body>');
    });`,
  );
  await check(
    main,
    async ({ expect, read }) => {
      await expect({ kind: 'ready' });
      const owner = read('owner');
      assert.ok(owner);
      await check(main, ({ expect }) => expect({ kind: 'error', stage: 'launch' }), undefined, options);
      assert.equal(read('owner'), owner, 'Only the profile owner can run the project entry');
    },
    undefined,
    options,
  );
}

function render(value) {
  return `import dependency from 'fixture-package';
    if (dependency !== 'external') throw new Error();
    window.counter = (window.counter ?? 0) + 1;
    console.log('proof:' + [window.bridgeValue, window.counter, '${value}'].join('/'));
    if (import.meta.hot) import.meta.hot.accept();`;
}

async function hotUpdates() {
  write('out/main/index.js', 'existing main');
  write('out/preload/index.js', 'existing preload');
  write('node_modules/fixture-package/package.json', '{"name":"fixture-package","main":"index.js"}');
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
      const win = new BrowserWindow({ show: false, width: 280, height: 140, webPreferences: {
        preload: join(__dirname, '../preload/index.js') } });
      win.once('ready-to-show', () => win.showInactive());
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

const host = '127.0.0.1';
async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return 'http://' + host + ':' + server.address().port;
}

// Require the native shell's header on both HTML/module requests and the HMR
// upgrade. Forward Vite's own query and protocol but strip our private key.
function gateway(port, key, redirect) {
  const local = 'x-ziportal-local';
  const proxy = createServer((req, res) => {
    if (req.headers[local] !== key) return res.writeHead(403).end();
    if (req.url === '/redirect') return res.writeHead(302, { location: redirect }).end();
    delete req.headers[local];
    const upstream = request({ host, port, path: req.url, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    upstream.end();
  });
  proxy.on('upgrade', (req, socket, head) => {
    if (req.headers[local] !== key) return socket.destroy();
    delete req.headers[local];
    const upstream = connect(port, host);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    const headers = Object.entries(req.headers).map(([k, v]) => k + ': ' + v);
    upstream.write(['GET ' + req.url + ' HTTP/1.1', ...headers, '', ''].join('\r\n'));
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  return proxy;
}

async function hostedUpdates() {
  const main = 'out/main/index.js';
  const config = 'preview.config.ts';
  const mirror = (name) => {
    const cwd = join(root, name);
    mkdirSync(cwd);
    for (const path of ['src', 'package.json', config]) cpSync(join(checkout, path), join(cwd, path), copy);
    symlinkSync(modules, join(cwd, 'node_modules'), 'junction');
    return cwd;
  };
  const source = mirror('host');
  const destination = mirror('destination');
  const script = join(source, 'src/renderer/app.js');
  const entry = join(destination, 'src/main/index.ts');
  const preload = join(destination, 'src/preload/index.ts');
  // Each side must run only its own part of the configuration.
  writeFileSync(join(source, 'src/main/index.ts'), 'invalid on purpose!');
  writeFileSync(script, render('hosted') + "\nfetch('/redirect', { mode: 'no-cors' });");
  const settings = readFileSync(join(source, config), 'utf8');
  writeFileSync(
    join(source, config),
    settings.replace(
      'port: 5173',
      "port: 5173, origin: 'http://127.0.0.1:5173', proxy: { '/app.js': 'http://127.0.0.1:1' }",
    ),
  );
  writeFileSync(
    join(destination, config),
    settings.replace(
      'renderer: {',
      'renderer: { plugins: [{name:"fixture", configureServer(){throw new Error();}}],',
    ),
  );
  const invalid = ({ expect }) => expect({ kind: 'error', stage: 'launch' });
  await check(main, invalid, config, { cwd: destination });
  await check(main, invalid, config, { cwd: destination, modules: join(root, 'other', 'node_modules') });
  for (const rendererUrl of [
    'http://127.0.0.1:5173/path',
    'http://localhost:5173',
    'http://127.0.0.1:65536',
  ]) {
    await check(main, invalid, config, { cwd: destination, modules, rendererUrl });
  }

  let port;
  await check(
    main,
    async ({ messages, child }) => {
      await waitFor(() => messages.length, 'renderer host');
      assert.equal(messages[0].kind, 'serving');
      port = messages[0].port;
      assert.ok(Number.isInteger(port) && port > 0);
      const client = await (await fetch('http://' + host + ':' + port + '/@vite/client')).text();
      assert.ok(!client.includes(host + ':' + port), 'The browser must never retry directly to the host');
      let redirected;
      const probe = createServer((req, res) => {
        redirected = !('x-ziportal-local' in req.headers);
        res.writeHead(204).end();
      });
      const rendererKey = randomBytes(32).toString('base64url');
      const proxy = gateway(port, rendererKey, await listen(probe));
      try {
        const rendererUrl = await listen(proxy);
        assert.equal((await fetch(rendererUrl)).status, 403);
        await check(main, ({ expect }) => expect({ kind: 'error', stage: 'window' }), config, {
          cwd: destination,
          modules,
          rendererUrl,
          rendererKey: randomBytes(32).toString('base64url'),
        });
        await check(
          main,
          async ({ child, expect, read }) => {
            await expect({ kind: 'ready' });
            assert.equal(read('url'), rendererUrl);
            await waitFor(
              () => read('connected') && read('result') === 'proof:preloaded/1/hosted',
              'proxied shell',
            );
            await waitFor(() => redirected !== undefined, 'redirect');
            assert.ok(redirected, 'A redirect must not carry a proxy key across origins');
            writeFileSync(script, render('updated'));
            await waitFor(() => read('result') === 'proof:preloaded/2/updated', 'proxied hot update');

            const notes = join(destination, '.devcontext', 'stages');
            mkdirSync(notes, { recursive: true });
            writeFileSync(join(notes, 'release.md'), 'Onboarding progress');
            child.send({ kind: 'rebuild' });
            await expect({ kind: 'rebuilt' });
            writeFileSync(script, render('again'));
            await waitFor(() => read('result') === 'proof:preloaded/3/again', 'window retained after notes');

            writeFileSync(
              entry,
              "import note from '../../.devcontext/stages/release.md?raw';\n" +
                readFileSync(entry, 'utf8').replace("mark('url', url)", "mark('main', note)"),
            );
            writeFileSync(preload, readFileSync(preload, 'utf8').replace('preloaded', 'rebuilt'));
            child.send({ kind: 'rebuild' });
            await expect({ kind: 'restarting' });
            await expect({ kind: 'rebuilt' });
            assert.equal(read('main'), 'Onboarding progress');
            await waitFor(() => read('result') === 'proof:rebuilt/1/again', 'restarted preload');
            // The exact same note now feeds the main bundle, so an edit must restart.
            writeFileSync(join(notes, 'release.md'), 'Included in build');
            child.send({ kind: 'rebuild' });
            await expect({ kind: 'restarting' });
            await expect({ kind: 'rebuilt' });
            assert.equal(read('main'), 'Included in build');
            writeFileSync(entry, 'invalid on purpose!');
            child.send({ kind: 'rebuild' });
            await expect({ kind: 'error', stage: 'build' });
          },
          config,
          { cwd: destination, modules, rendererUrl, rendererKey, externalProfile: true },
        );
      } finally {
        for (const server of [proxy, probe]) {
          server.close();
          server.closeAllConnections();
        }
      }
      child.disconnect();
    },
    config,
    { kind: 'host', cwd: source, modules },
  );
  await assert.rejects(fetch('http://' + host + ':' + port));
  assert.ok(existsSync(join(modules, 'electron', 'path.txt')));
}

try {
  mkdirSync(modules, { recursive: true });
  if (staged) cpSync(join(staged, 'node_modules'), modules, copy);
  cpSync(new URL('../node_modules/electron', import.meta.url), join(modules, 'electron'), copy);
  await plain(false);
  await plain(true);
  await profileLock();
  write('error.cjs', 'throw new Error("fixture private detail");');
  await check('error.cjs', ({ expect }) => expect({ kind: 'error', stage: 'launch' }));
  write('closed.cjs', "require('electron').app.whenReady().then(() => require('electron').app.quit());");
  await check('closed.cjs', ({ expect }) => expect({ kind: 'error', stage: 'window' }));
  console.log(
    'Plain Electron startup, profile lock, readiness, focus, stop, disconnect and launch errors passed.',
  );
  if (staged) {
    await hotUpdates();
    await hostedUpdates();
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
    console.log(
      'Electron Vite local and hosted HMR, authenticated proxy, native rebuild and teardown passed.',
    );
  } else {
    console.log(
      'Set ZIPORTAL_TEST_VITE_DIR to an isolated electron-vite 4 and Vite 7 install for the HMR check.',
    );
  }
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 5 });
}
