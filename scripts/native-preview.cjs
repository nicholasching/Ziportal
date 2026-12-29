// Runs under standalone Node in a private directory. Only the reviewed checkout
// supplies Electron, electron-vite, Vite and the code those packages load.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

const root = realpathSync.native(process.cwd());
const project = createRequire(join(root, 'package.json'));
const host = '127.0.0.1';
const cacheDir = join(__dirname, 'cache');
const output = join(__dirname, 'out');
let options, modules, electron, retired, renderer, listener, rebuildTimeout;
let stage = 'launch';
let closing = false;
let ready = false;
let runningBuild;

function inside(base, path) {
  const rel = relative(base, path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error();
  return path;
}

function local(path) {
  return inside(root, realpathSync.native(path));
}

function dependencies(expected) {
  const actual = realpathSync.native(join(root, 'node_modules'));
  if (expected === undefined) {
    if (actual !== join(root, 'node_modules')) throw new Error();
    return actual;
  }
  // Only the launcher's exact, canonical dependency directory may be linked
  // into a mirror. Source, config and entry paths remain confined to the mirror.
  if (actual !== expected || basename(actual) !== 'node_modules') throw new Error();
  return actual;
}

function installed(name) {
  const pkg = inside(modules, realpathSync.native(join(modules, name)));
  const entry = inside(pkg, realpathSync.native(project.resolve(name)));
  return import(pathToFileURL(entry).href);
}

function binaryPath() {
  // Requiring the npm electron package can initiate a download.
  const pkg = inside(modules, realpathSync.native(join(modules, 'electron')));
  const file = inside(pkg, realpathSync.native(join(pkg, 'path.txt')));
  const binary = resolve(pkg, 'dist', readFileSync(file, 'utf8').trim());
  return inside(join(pkg, 'dist'), realpathSync.native(binary));
}

// The Windows container's parent connection only transports standard streams.
// Remove the framing marker before starting Electron or loading project code.
const control = process.env.ZIPORTAL_CONTROL;
delete process.env.ZIPORTAL_CONTROL;
function notify(message) {
  if (control)
    return new Promise((done) => process.stdout.write('\n' + control + JSON.stringify(message) + '\n', done));
  return new Promise((done) => (process.connected ? process.send(message, done) : done()));
}

// Detach the previous generation before requesting quit. Its last-window
// and exit notifications must not close a replacement using the same profile.
function retire() {
  if (!electron) return retired;
  const child = electron;
  electron = undefined;
  const force = options?.externalProfile ? undefined : setTimeout(() => child.kill('SIGKILL'), 1500);
  retired = new Promise((done) => child.once('close', done)).finally(() => clearTimeout(force));
  if (child.connected) child.send({ kind: 'stop' }, () => {});
  return retired;
}

async function stop(failure) {
  if (closing) return;
  closing = true;
  clearTimeout(rebuildTimeout);
  const code = failure ? 1 : 0;
  const report = failure && notify({ kind: 'error', stage: failure });
  // Plugin teardown can hang. The owned Electron child gets a shorter grace period.
  if (!options?.externalProfile) setTimeout(() => process.exit(code), 2500).unref();
  listener?.close();
  listener?.closeAllConnections();
  await Promise.allSettled([report, retire(), renderer?.close()]);
  process.exit(code);
}

async function build(vite, config, name, artifacts) {
  const outDir = join(output, name);
  // Rollup output.dir can override even an absolute Vite outDir. Keep every
  // artifact in memory until we know its final destination is private.
  const result = await vite.build({
    ...config,
    build: { ...config.build, outDir, write: false, watch: null, emptyOutDir: false },
  });
  for (const bundle of [result].flat()) {
    for (const item of bundle.output) {
      const file = inside(outDir, resolve(outDir, item.fileName));
      if (artifacts.has(file)) throw new Error();
      artifacts.set(file, item.type === 'chunk' ? item.code : item.source);
    }
  }
}

// A mirror change is only a reason to check the build. Notes and tests can
// change alongside the UI without changing anything loaded by Electron.
function fingerprint(artifacts, pkg) {
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  return JSON.stringify([
    digest(pkg),
    [...artifacts.keys()].sort().map((file) => [file, digest(artifacts.get(file))]),
  ]);
}

function rebuilt() {
  clearTimeout(rebuildTimeout);
  rebuildTimeout = undefined;
  ready = true;
  return notify({ kind: 'rebuilt' });
}

async function configure() {
  if (!options.configFile && options.kind === 'host') throw new Error();
  const [electronVite, vite] = await Promise.all([installed('electron-vite'), installed('vite')]);
  if (!vite.version.startsWith('7.')) throw new Error();
  const { config } = await electronVite.resolveConfig(
    {
      root,
      configFile: options.configFile && local(resolve(root, options.configFile)),
      build: { outDir: output },
      cacheDir,
      logLevel: 'silent',
    },
    'serve',
    'development',
  );
  return { vite, config };
}

async function serve(vite, config, hosted) {
  stage = 'server';
  // Vite 7 can turn listen(0) into the default development port. Own a
  // single ephemeral loopback socket for the renderer and its hot updates.
  listener = createServer();
  listener.listen(0, host);
  await once(listener, 'listening');
  const { port } = listener.address();
  listener.on('error', () => stop('server'));

  // With no hmr.clientPort Vite follows the browser, but its retry goes
  // directly to the development machine. Bind both to the client module URL
  // before Vite 7 injects its internal addresses. Reject incompatible clients.
  let bound = false;
  const sameOrigin = {
    name: 'ziportal:renderer-origin',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/vite/dist/client/client.mjs')) return;
      if (!code.includes('__HMR_DIRECT_TARGET__') || !code.includes('__HMR_PORT__')) throw new Error();
      bound = true;
      return code
        .replaceAll('__HMR_PORT__', 'new URL(import.meta.url).port')
        .replaceAll('__HMR_DIRECT_TARGET__', 'new URL(import.meta.url).host + "/"')
        .replaceAll('__SERVER_HOST__', 'new URL(import.meta.url).host');
    },
  };
  renderer = await vite.createServer({
    ...config,
    configFile: false,
    ...(hosted && { base: '/', plugins: [sameOrigin, config.plugins] }),
    server: {
      ...config.server,
      host,
      port,
      strictPort: true,
      https: false,
      open: false,
      cors: false,
      allowedHosts: [],
      middlewareMode: { server: listener },
      ws: true,
      ...(options.restricted && { watch: { usePolling: true, interval: 220 } }),
      hmr: { server: listener },
      ...(hosted && {
        origin: undefined,
        proxy: undefined,
        fs: { strict: true, allow: [root, cacheDir] },
      }),
    },
  });
  if (hosted) {
    await renderer.transformRequest('/@vite/client');
    const { proxy, origin, hmr } = renderer.config.server;
    if (!bound || proxy || origin || hmr?.server !== listener || hmr.host || hmr.port || hmr.clientPort)
      throw new Error();
  }
  listener.on('request', renderer.middlewares);
  return port;
}

function open(main, rendererUrl, rebuilding) {
  stage = 'launch';
  const { profilePath, rendererKey, externalProfile } = options;
  const env = { ...process.env };
  if (rendererUrl) env.ELECTRON_RENDERER_URL = rendererUrl;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(binaryPath(), [join(__dirname, 'native-shell.mjs'), '--user-data-dir=' + profilePath], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    // The Node worker hides its console. Electron needs a normal first window show.
    windowsHide: false,
  });
  electron = child;
  child.once('error', () => {
    if (child === electron) void stop('launch');
  });
  child.once('close', (code) => {
    if (child !== electron) return;
    electron = undefined;
    void stop(ready && code === 0 ? undefined : 'window');
  });
  child.on('message', (msg) => {
    if (closing || child !== electron) return;
    if (msg?.kind === 'error') void stop(msg.stage === 'window' ? 'window' : 'launch');
    if (msg?.kind === 'closed' && ready) void stop();
    if (msg?.kind === 'window-ready' && !ready) {
      if (rebuilding) return void rebuilt();
      ready = true;
      void notify({ kind: 'ready' });
    }
  });
  child.send({ kind: 'start', main, rendererKey, externalProfile }, (error) => {
    if (error && child === electron) void stop('launch');
  });
}

async function launch(rebuilding) {
  const { kind, adapter, profilePath, main, rendererUrl, rendererKey } = options;
  const hosted = kind === 'host';
  stage = hosted ? 'server' : 'launch';
  if (rebuilding) {
    if (!ready || hosted || adapter !== 'electron-vite' || rebuildTimeout) throw new Error();
    rebuildTimeout = setTimeout(() => stop(stage), 30000);
  }
  modules = dependencies(options.modules);
  delete process.env.ELECTRON_RENDERER_URL;
  if (!hosted) {
    if (!isAbsolute(profilePath)) throw new Error();
    if (rendererUrl !== undefined) {
      if (
        typeof rendererUrl !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(rendererUrl) ||
        new URL(rendererUrl).origin !== rendererUrl
      )
        throw new Error();
    }
    if (
      rendererKey !== undefined &&
      (!rendererUrl || typeof rendererKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(rendererKey))
    )
      throw new Error();
    if (adapter === 'electron' && !rendererUrl)
      return open(local(resolve(root, main)), undefined, rebuilding);
    if (adapter !== 'electron-vite') throw new Error();
    stage = 'build';
  }
  process.env.NODE_ENV_ELECTRON_VITE = 'development';
  const { vite, config } = await configure();
  if (hosted) return notify({ kind: 'serving', port: await serve(vite, config.renderer, true) });

  if (closing) return;
  const pkg = readFileSync(local(join(root, 'package.json')), 'utf8');
  if (!rebuilding) {
    const { type } = JSON.parse(pkg);
    writeFileSync(join(__dirname, 'package.json'), JSON.stringify({ type }), { flag: 'wx' });
    const link = join(__dirname, 'node_modules');
    symlinkSync(modules, link, 'junction');
    process.once('exit', () => unlinkSync(link));
  }
  const artifacts = new Map();
  await build(vite, config.main, 'main', artifacts);
  if (config.preload) await build(vite, config.preload, 'preload', artifacts);
  if (closing) return;
  if (!artifacts.has(inside(join(output, 'main'), resolve(__dirname, main)))) throw new Error();
  const next = fingerprint(artifacts, pkg);
  if (rebuilding) {
    if (next === runningBuild) return rebuilt();
    await notify({ kind: 'restarting' });
    if (closing) return;
    ready = false;
    await retire();
    if (closing) return;
    rmSync(output, { recursive: true, force: true, maxRetries: 3 });
  }
  for (const [file, bytes] of artifacts) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { flag: 'wx' });
  }
  runningBuild = next;
  const entry = inside(join(output, 'main'), realpathSync.native(resolve(__dirname, main)));
  let origin = rendererUrl;
  if (!origin) {
    const port = listener?.address().port ?? (await serve(vite, config.renderer, false));
    origin = 'http://' + host + ':' + port;
  }
  if (!closing) open(entry, origin, rebuilding);
}

process.on('message', (msg) => {
  if (msg?.kind === 'stop') void stop();
  if (closing) return;
  if (msg?.kind === 'focus' && electron?.connected) electron.send({ kind: 'focus' }, () => {});
  if ((msg?.kind === 'start' || msg?.kind === 'host') && !options) {
    options = msg;
    void launch(false).catch(() => stop(stage));
  } else if (msg?.kind === 'rebuild' && options) {
    void launch(true).catch(() => stop(stage));
  }
});
if (control) {
  const input = require('node:readline').createInterface({ input: process.stdin });
  input.on('line', (line) => process.emit('message', JSON.parse(line)));
  input.once('close', () => stop());
}
process.once('disconnect', () => stop());
process.once('SIGTERM', () => stop());
process.once('SIGINT', () => stop());
process.once('uncaughtException', () => stop(stage));
process.once('unhandledRejection', () => stop(stage));
