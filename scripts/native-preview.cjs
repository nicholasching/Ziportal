// Runs under standalone Node in a private directory. Only the reviewed checkout
// supplies Electron, electron-vite, Vite and the code those packages load.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

const root = realpathSync(process.cwd());
const modules = join(root, 'node_modules');
const project = createRequire(join(root, 'package.json'));
const host = '127.0.0.1';
let electron, renderer, listener;
let stage = 'launch';
let started = false;
let closing = false;
let ready = false;

function inside(base, path) {
  const rel = relative(base, path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error();
  return path;
}

function local(path) {
  return inside(root, realpathSync(path));
}

function installed(name) {
  return import(pathToFileURL(inside(local(join(modules, name)), local(project.resolve(name)))).href);
}

function notify(message) {
  return new Promise((done) => (process.connected ? process.send(message, done) : done()));
}

async function stop(failure) {
  if (closing) return;
  closing = true;
  const code = failure ? 1 : 0;
  const pending = [];
  if (failure) pending.push(notify({ kind: 'error', stage: failure }));
  if (electron) {
    pending.push(once(electron, 'close'));
    if (electron.connected) electron.send({ kind: 'stop' }, () => {});
  }
  // An application can veto app.quit(), and plugin teardown can hang.
  setTimeout(() => {
    electron?.kill('SIGKILL');
    process.exit(code);
  }, 1500).unref();
  listener?.close();
  listener?.closeAllConnections();
  await Promise.allSettled([...pending, renderer?.close()]);
  process.exit(code);
}

async function build(vite, config, name) {
  const outDir = join(__dirname, 'out', name);
  // Rollup output.dir can override even an absolute Vite outDir. Keep every
  // artifact in memory until we know its final destination is private.
  const result = await vite.build({
    ...config,
    build: { ...config.build, outDir, write: false, watch: null, emptyOutDir: false },
  });
  for (const bundle of [result].flat()) {
    for (const item of bundle.output) {
      const file = inside(outDir, resolve(outDir, item.fileName));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, item.type === 'chunk' ? item.code : item.source, { flag: 'wx' });
    }
  }
}

async function serve(configFile) {
  stage = 'build';
  process.env.NODE_ENV_ELECTRON_VITE = 'development';
  const [electronVite, vite] = await Promise.all([installed('electron-vite'), installed('vite')]);
  const { config } = await electronVite.resolveConfig(
    {
      root,
      configFile: configFile && local(resolve(root, configFile)),
      build: { outDir: join(__dirname, 'out') },
      cacheDir: join(__dirname, 'cache'),
      logLevel: 'silent',
    },
    'serve',
    'development',
  );
  writeFileSync(join(__dirname, 'package.json'), JSON.stringify({ type: project('./package.json').type }), {
    flag: 'wx',
  });
  const link = join(__dirname, 'node_modules');
  symlinkSync(local(modules), link, 'junction');
  process.once('exit', () => unlinkSync(link));
  await build(vite, config.main, 'main');
  if (config.preload) await build(vite, config.preload, 'preload');

  stage = 'server';
  // Vite 7 can turn listen(0) into the default development port. Own a
  // single ephemeral loopback socket for the renderer and its hot updates.
  listener = createServer();
  listener.listen(0, host);
  await once(listener, 'listening');
  const { port } = listener.address();
  renderer = await vite.createServer({
    ...config.renderer,
    configFile: false,
    server: {
      ...config.renderer.server,
      host,
      port,
      strictPort: true,
      https: false,
      open: false,
      cors: false,
      allowedHosts: [],
      middlewareMode: { server: listener },
      ws: true,
      hmr: { server: listener, host, clientPort: port },
    },
  });
  listener.on('request', renderer.middlewares);
  listener.on('error', () => stop('server'));
  return 'http://' + host + ':' + port;
}

async function launch({ adapter, profilePath, configFile, main }) {
  if (!isAbsolute(profilePath) || !['electron-vite', 'electron'].includes(adapter)) throw new Error();
  // Requiring the npm electron package can initiate a download. Use only its
  // existing installation, and never follow an override outside the checkout.
  const pkg = local(join(modules, 'electron'));
  const path = readFileSync(local(join(pkg, 'path.txt')), 'utf8').trim();
  const binary = inside(join(pkg, 'dist'), local(resolve(pkg, 'dist', path)));
  delete process.env.ELECTRON_RENDERER_URL;
  if (adapter === 'electron-vite') {
    process.env.ELECTRON_RENDERER_URL = await serve(configFile);
    main = inside(join(__dirname, 'out', 'main'), realpathSync(resolve(__dirname, main)));
  } else main = local(resolve(root, main));
  if (closing) return;
  stage = 'launch';
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  electron = spawn(binary, [join(__dirname, 'native-shell.mjs'), '--user-data-dir=' + profilePath], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  electron.once('error', () => stop('launch'));
  electron.once('close', (code) => {
    electron = undefined;
    void stop(ready && code === 0 ? undefined : 'window');
  });
  electron.on('message', (msg) => {
    if (closing) return;
    if (msg?.kind === 'error') void stop(msg.stage === 'window' ? 'window' : 'launch');
    if (msg?.kind === 'closed' && ready) void stop();
    if (msg?.kind === 'did-finish-load' && !ready) {
      ready = true;
      void notify({ kind: 'ready' });
    }
  });
  electron.send({ kind: 'start', main }, (error) => {
    if (error) void stop('launch');
  });
}

process.on('message', (msg) => {
  if (msg?.kind === 'stop') void stop();
  if (closing) return;
  if (msg?.kind === 'focus' && electron?.connected) electron.send({ kind: 'focus' }, () => {});
  if (msg?.kind === 'start' && !started) {
    started = true;
    void launch(msg).catch(() => stop(stage));
  }
});
process.once('disconnect', () => stop());
process.once('SIGTERM', () => stop());
process.once('SIGINT', () => stop());
process.once('uncaughtException', () => stop(stage));
process.once('unhandledRejection', () => stop(stage));
