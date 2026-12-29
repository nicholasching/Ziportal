// Optional physical test: use two disposable homes, one short-lived private ticket and no existing pairing.
import { _electron as electron } from 'playwright-core';
import assert from 'node:assert/strict';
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
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Portal } from '../dist/src/app/portal.js';
import { PreviewRouting } from '../dist/src/app/preview-routing.js';
import { previewSetup, configurePreview } from '../dist/src/preview/setup.js';

const deps = process.env.ZIPORTAL_TEST_VITE_DIR;
const address = process.env.ZIPORTAL_TEST_LIVE_HOST;
const ticket = process.env.ZIPORTAL_TEST_LIVE_TICKET;
if (!deps) {
  console.log('Set ZIPORTAL_TEST_VITE_DIR for the paired native test.');
  process.exit(0);
}
const root = realpathSync(mkdtempSync(join(tmpdir(), 'zp-paired-live-')));
const host = new Portal(join(root, 'coordinator')),
  peer = new Portal(join(root, 'companion'));
const routes = new PreviewRouting(host, address);
let service,
  app,
  complete = false,
  issued = false;
const write = (base, name, contents) => {
  const path = join(base, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
};
const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const wait = async (fn, label, ms = 35000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await delay(130);
  }
  throw new Error('Timed out waiting for ' + label);
};
const page = (value) =>
  'if(import.meta.hot)import.meta.hot.accept();window.runs=(window.runs||0)+1;console.log("proof:"+window.mark+"/"+window.runs+"/' +
  value +
  '")';
const preload = (value) =>
  'import {contextBridge} from "electron"; contextBridge.exposeInMainWorld("mark","' + value + '");';
const config = 'export default {main:{},preload:{},renderer:{}};';
const make = (folder, value) => {
  const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
  cpSync(join(deps, 'node_modules'), join(folder, 'node_modules'), copy);
  if (!existsSync(join(folder, 'node_modules/electron/path.txt')))
    cpSync(resolve('node_modules/electron'), join(folder, 'node_modules/electron'), copy);
  write(
    folder,
    'package.json',
    JSON.stringify({
      name: 'notebook',
      version: '1.0.0',
      main: 'out/main/index.js',
      devDependencies: { electron: '*', 'electron-vite': '*', vite: '*' },
    }),
  );
  write(folder, 'electron.vite.config.mjs', config);
  write(
    folder,
    'src/renderer/index.html',
    '<!doctype html><body><script type="module" src="/app.js"></script></body>',
  );
  write(folder, 'src/renderer/app.js', page(value));
  write(folder, 'src/preload/index.ts', preload(value));
  write(folder, '.devcontext/stages/release.md', 'Progress');
  write(folder, '.env', 'EXCLUDED=1');
  write(
    folder,
    'src/main/index.ts',
    [
      'import {app,BrowserWindow} from "electron"; import {join} from "node:path"; import {appendFileSync,existsSync} from "node:fs";',
      'app.whenReady().then(async()=>{app.dock?.hide();',
      'if(existsSync(join(process.cwd(),".env")))throw new Error("unexpected source");',
      'const win=new BrowserWindow({show:false,width:280,height:140,webPreferences:{preload:join(__dirname,"../preload/index.js")}});',
      'win.once("ready-to-show",()=>{win.showInactive();if(win.isVisible() && !win.isMinimized())appendFileSync(join(app.getPath("userData"),"proof"),"shown\\n")});',
      'win.webContents.on("console-message", event=>{if(event.message.startsWith("proof:")||event.message.includes("[vite] connected"))appendFileSync(join(app.getPath("userData"),"proof"),event.message+"\\n")});',
      'await win.loadURL(process.env.ELECTRON_RENDERER_URL);});',
    ].join('\n'),
  );
};
const source = join(root, 'origin'),
  dest = join(root, 'destination');
const configure = (portal, id, key, live) => {
  const setup = previewSetup(portal, id, key);
  assert.ok(setup.native.fingerprint, setup.native.issue);
  configurePreview(portal, id, key, 'electron-vite', {
    fingerprint: setup.native.fingerprint,
    trustScope: setup.native.scope,
    live,
    incoming: true,
    sandboxOnly: true,
    restricted: portal === host && process.env.ZIPORTAL_TEST_STRICT_HOST === '1',
  });
};
async function origin() {
  make(source, 'origin');
  const { id, version } = host.add(source, 'Notebook');
  const sessionId = host.selectedSession(id).id;
  configure(host, id, sessionId, true);
  const base = host.bridge.preview;
  let step = 0;
  host.bridge.preview = async (req) => {
    if (req.path !== 'preview.test') return base(req);
    assert.equal(req.projectId, id);
    assert.equal(req.body.step, step++);
    if (req.body.step === 0) {
      const open = routes.requests.send({
        device: req.workerId,
        projectId: id,
        sessionId,
        native: true,
        action: 'open',
        profile: 'sandbox',
      });
      return open.id;
    }
    if (req.body.step === 1) write(source, 'src/renderer/app.js', page('updated'));
    if (req.body.step === 2) write(source, '.devcontext/stages/release.md', 'Layout complete');
    if (req.body.step === 3) write(source, 'src/preload/index.ts', preload('rebuilt'));
    if (req.body.step === 4) {
      const pkg = JSON.parse(read(join(source, 'package.json')));
      write(source, 'package.json', JSON.stringify({ ...pkg, scripts: { test: 'node test.js' } }));
      assert.ok(previewSetup(host, id, sessionId).ready);
    }
    if (req.body.step === 5) routes.revoke(req.workerId);
    if (req.body.step === 6) complete = true;
    return true;
  };
  service = await host.serve({ host: address, allowTailnetHttp: !!address });
  return { id, version, sessionId, url: service.url, code: host.invite([id], true).code };
}
async function companion({ id, version, sessionId, url, code }) {
  make(dest, 'destination');
  await peer.pair(url, code, 'QA desktop', !!ticket);
  peer.link(id, { checkout: dest });
  peer.policy.trust(id, version);
  peer.allowPreviewRequests(id, true);
  peer.state.set('profile.' + id, 'sandbox');
  configure(peer, id, sessionId, true);
  const executablePath = process.env.ZIPORTAL_EXECUTABLE;
  const env = {
    ...process.env,
    ZIPORTAL_HOME: peer.state.home,
    ZIPORTAL_DESKTOP_TEST: '1',
    ZIPORTAL_NODE: process.execPath,
  };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'CODEX_THREAD_ID', 'ZIPORTAL_TEST_LIVE_TICKET']) delete env[key];
  app = await electron.launch({ executablePath, args: executablePath ? [] : ['.'], env });
  const client = peer.remote();
  const step = (n) => client.request(id, 'preview.test', { step: n });
  await step(0);
  let profile;
  const observed = [];
  const proof = () => read(join(profile, 'native', 'proof'));
  try {
    await wait(() => {
      const active = peer.previews.active(id)[0];
      if (active) profile = active.profilePath;
      if (active?.state !== observed.at(-1)) observed.push(active?.state);
      return (
        active?.state === 'running' &&
        proof().includes('shown') &&
        proof().includes('proof:origin/1/origin') &&
        proof().includes('[vite] connected')
      );
    }, 'coordinator source in destination window');
    console.log('Hosted renderer and native preload confirmed.');
    const manager = app.windows().find((w) => w.url().startsWith('file:') && !w.url().includes('panel=1'));
    const activeStream = () =>
      manager.evaluate(async () => (await window.ziportal.invoke({ kind: 'state' })).state.active[0]);
    const revision = async () => (await activeStream())?.revision;
    const first = await revision();
    assert.match(first, /^[a-f0-9]{64}$/);
    await manager.evaluate(() => {
      window.restartCount = 0;
      let restarting = false;
      new MutationObserver(() => {
        const current = document.querySelector('.preview-heading .badge')?.textContent === 'Restarting…';
        if (current && !restarting) window.restartCount++;
        restarting = current;
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await step(1);
    await wait(() => proof().includes('proof:origin/2/updated'), 'hot update in the same window');
    await wait(async () => (await revision()) !== first, 'renderer transferred');
    console.log('Renderer update retained window state.');
    const afterRenderer = await revision();
    await step(2);
    await wait(async () => {
      const stream = await activeStream();
      return stream?.revision && stream.revision !== afterRenderer && !stream.restarting;
    }, 'notes transferred');
    assert.equal(proof().split('shown').length, 2);
    assert.equal(await manager.evaluate(() => window.restartCount), 0);
    console.log('Progress note synced without a window restart.');
    await step(3);
    await wait(
      () => proof().includes('proof:rebuilt/1/updated') && proof().split('shown').length === 3,
      'new visible native shell with original profile',
    );
    await wait(
      () =>
        manager.evaluate(
          () =>
            window.restartCount === 1 &&
            document.querySelector('.preview-heading .badge')?.textContent.startsWith('Live source · '),
        ),
      'restart indicator and return to live source',
    );
    assert.equal(read(join(dest, 'src/preload/index.ts')), preload('destination'));
    assert.equal(read(join(dest, 'src/renderer/app.js')), page('destination'));
    console.log('Native restart preserved the destination checkout.');
    await step(4);
    await wait(() => proof().split('shown').length === 4, 'live package edit without renewed approval');
    assert.ok(previewSetup(peer, id, sessionId).ready);
    assert.equal(JSON.parse(read(join(dest, 'package.json'))).scripts, undefined);
    console.log('Package script edit retained both approvals and the live preview profile.');
    await step(5);
    await wait(
      () => !peer.previews.active(id).length && !existsSync(profile),
      'revocation and sandbox cleanup',
    );
    console.log('Revocation stopped the preview and cleaned the sandbox.');
    await step(6);
  } catch (e) {
    console.log('Preview states', observed, 'fixture events', profile ? proof().slice(-240) : 'none');
    throw e;
  }
}
try {
  if (address) {
    assert.ok(ticket, 'Specify a fresh ticket file');
    writeFileSync(ticket, JSON.stringify(await origin()), { flag: 'wx', mode: 0o600 });
    issued = true;
    console.log('Temporary pairing ready.');
    await wait(() => complete, 'disposable Windows companion', 330000);
    await delay(500);
    console.log('Physical paired preview passed.');
  } else await companion(ticket ? JSON.parse(read(ticket)) : await origin());
} finally {
  if (issued) rmSync(ticket, { force: true });
  await app?.close();
  await service?.close();
  await routes.close();
  host.close();
  peer.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
