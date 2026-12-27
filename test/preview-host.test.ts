import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PREVIEW_HEADER, PREVIEW_VERSION, PreviewHost, type PreviewEndpoint } from '../src/preview/host.js';
import type { PreviewSession } from '../src/storage/index.js';

function write(root: string, path: string, data: string) {
  fs.mkdirSync(dirname(join(root, path)), { recursive: true });
  fs.writeFileSync(join(root, path), data);
}

function setup(t: TestContext, dedicated = true) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'zp-host-')));
  const home = join(root, 'app');
  const checkout = join(root, 'source');
  const renderer = dedicated ? join(checkout, 'renderer') : checkout;
  write(
    renderer,
    'index.html',
    '<!doctype html><head><link rel="stylesheet" href="/styles.css"></head>' +
      '<body><script type="module" src="/app.js"></script><p>Renderer</p></body>',
  );
  write(
    renderer,
    'app.js',
    "console.log('version one', import.meta.env); if (import.meta.hot) import.meta.hot.accept()",
  );
  write(renderer, 'styles.css', 'body { color: red }');
  write(renderer, 'vite.config.js', 'throw new Error("must never execute")');
  write(renderer, 'postcss.config.cjs', 'throw new Error("must never execute")');
  write(renderer, '.env', 'VITE_LOCAL_SECRET=private-fixture');
  write(renderer, 'preload.js', 'throw new Error("must stay on device")');
  write(renderer, 'node_modules/other/index.js', 'private');
  write(renderer, 'src/auth.ts', 'private');
  write(renderer, 'src/.private/data.ts', 'private');
  write(renderer, 'src/vault/notes.js', 'private');
  write(renderer, 'assets/icon.svg', '<svg></svg>');
  write(renderer, 'data.json', '{"data":"private"}');
  write(root, 'outside/other.js', 'private');
  fs.symlinkSync(join(root, 'outside'), join(renderer, 'assets/link'), 'junction');
  const host = new PreviewHost(home);
  const session: PreviewSession = {
    id: 'source-main',
    hostId: 'source',
    projectId: 'p',
    configuration: 'default',
    name: 'Sample',
    checkout,
  };
  t.after(async () => {
    await host.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { host, session, home, root, renderer, checkout };
}

function request(endpoint: PreviewEndpoint, route = '', headers: Record<string, string> = {}) {
  return fetch(endpoint.url + route, { headers: { [PREVIEW_HEADER]: endpoint.token, ...headers } });
}

function socket(endpoint: PreviewEndpoint, viteToken: string, token = endpoint.token): WebSocket {
  // Node's built-in WebSocket supports request headers in its init object. DOM declarations do not.
  const Socket = WebSocket as unknown as new (
    url: string,
    options: { protocols: string[]; headers: Record<string, string> },
  ) => WebSocket;
  return new Socket(endpoint.url.replace(/^http:/, 'ws:') + '?token=' + viteToken, {
    protocols: ['vite-hmr'],
    headers: { origin: new URL(endpoint.url).origin, [PREVIEW_HEADER]: token },
  });
}

function event(ws: WebSocket, type: 'message' | 'close' | 'error') {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Preview socket timeout waiting for ' + type)), 7000);
    ws.addEventListener(
      type,
      (e) => {
        clearTimeout(timer);
        resolve(e instanceof MessageEvent ? String(e.data) : type);
      },
      { once: true },
    );
  });
}

test('a private Vite server exposes only renderer files and required helpers behind device authentication', async (t) => {
  const { host, session, home, root, renderer, checkout } = setup(t);
  write(checkout, 'index.html', 'ignore unrelated parent');
  const [a, b, same] = await Promise.all([
    host.open(session, 'a'),
    host.open(session, 'b'),
    host.open(session, 'a'),
  ]);
  assert.equal(a.version, PREVIEW_VERSION);
  assert.deepEqual(a, same);
  assert.equal(a.url, b.url);
  assert.notEqual(a.token, b.token);
  assert.equal(new URL(a.url).hostname, '127.0.0.1');
  assert.ok(!a.url.includes(a.token));
  assert.equal((await fetch(a.url)).status, 403);
  assert.equal((await request({ ...a, token: '' })).status, 403);
  assert.equal((await request(a, '', { origin: 'https://example.invalid' })).status, 403);
  const index = await request(a);
  assert.match(index.headers.get('cache-control')!, /no-store/);
  assert.match(index.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  const html = await index.text();
  assert.ok(html.includes('Renderer') && html.includes('/@vite/client') && !html.includes(a.token));
  assert.equal((await request(a, 'assets/icon.svg')).headers.get('content-type'), 'image/svg+xml');
  for (const route of ['app.js', '@vite/client', '@vite/env', 'styles.css']) {
    const result = await request(a, route);
    assert.equal(result.status, 200, route);
    const body = await result.text();
    assert.ok(!body.includes('private-fixture') && !body.includes(root) && !body.includes(a.token));
    assert.ok(!body.includes('/@fs/'));
    if (route === '@vite/client') assert.ok(body.includes('"/@vite/env"'));
  }
  for (const route of [
    '.env',
    'data.json',
    'preload.js',
    'src/auth.ts',
    'src/.private/data.ts',
    'src/vault/notes.js',
    'vite.config.js',
    'postcss.config.cjs',
    'node_modules/other/index.js',
    'assets/link/other.js',
    '@fs/data',
    'app.js?raw',
    '__open-in-editor',
    'app.js?url',
    '%2Eenv',
    'assets%2Ficon.svg',
  ]) {
    assert.equal((await request(b, route)).status, 404, route);
  }
  assert.ok(!fs.existsSync(join(renderer, '.vite')) && !fs.existsSync(join(renderer, 'node_modules/.vite')));
  assert.equal(fs.readdirSync(join(home, 'preview')).length, 1);
  await host.close(session.id);
  assert.deepEqual(fs.readdirSync(join(home, 'preview')), []);
});

test('authenticated WebSocket delivers real CSS and JS hot updates, then revocation drops that device only', async (t) => {
  const { host, session, renderer } = setup(t);
  const a = await host.open(session, 'a');
  const b = await host.open(session, 'b');
  await (await request(a)).text();
  const client = await (await request(a, '@vite/client')).text();
  const viteToken = client.match(/const wsToken = "([^"]+)"/)?.[1];
  assert.ok(viteToken);
  const denied = socket(a, viteToken, 'bogus');
  assert.equal(await event(denied, 'error'), 'error');
  const ws = socket(a, viteToken);
  assert.equal(JSON.parse(await event(ws, 'message')).type, 'connected');
  assert.match(await (await request(a, 'app.js')).text(), /version one/);
  const css = { accept: 'text/css' };
  assert.match(await (await request(a, 'styles.css', css)).text(), /red/);
  const cssUpdate = event(ws, 'message');
  write(renderer, 'styles.css', 'body { color: blue }');
  assert.match(await cssUpdate, /css-update/);
  assert.match(await (await request(a, 'styles.css?t=123', css)).text(), /blue/);
  const jsUpdate = event(ws, 'message');
  write(renderer, 'app.js', "console.log('version two'); if (import.meta.hot) import.meta.hot.accept()");
  assert.match(await jsUpdate, /js-update/);
  assert.match(await (await request(b, 'app.js?t=456')).text(), /version two/);
  const disconnected = event(ws, 'close');
  host.revoke('a', session.id);
  await disconnected;
  assert.equal((await request(a)).status, 403);
  assert.equal((await request(b)).status, 200);
  assert.notEqual((await host.open(session, 'a')).token, a.token);
});

test('sessions isolate listeners, reject checkout substitutions and support a standalone web root', async (t) => {
  const { host, session, checkout, home } = setup(t, false);
  const a = await host.open(session);
  const second = { ...session, id: 'source-second', configuration: 'separate' };
  const b = await host.open(second);
  assert.notEqual(a.url, b.url);
  assert.equal((await request({ ...a, token: b.token })).status, 403);
  assert.equal((await request(a)).status, 200);
  assert.equal((await request(a, 'app.js')).status, 200);
  assert.equal((await request(a, 'preload.js')).status, 404);
  await assert.rejects(host.open({ ...session, configuration: 'substituted' }), /identity/);
  await assert.rejects(host.open({ ...session, checkout: undefined }), /checkout/);
  await assert.rejects(host.open({ ...session, checkout: home }), /separate/);
  await host.close(session.id);
  assert.equal((await request(b)).status, 200);
  assert.ok(!fs.existsSync(join(checkout, '.vite')));
  const opening = host.open({ ...session, id: 'interrupted' });
  const rejected = assert.rejects(opening, /revoked/);
  await host.close('interrupted');
  await rejected;
});

test('binding is limited to loopback or an explicitly chosen private literal', (t) => {
  const { home } = setup(t);
  for (const host of [
    'localhost',
    'example.invalid',
    '0.0.0.0',
    '::',
    '192.168.1.1',
    '10.0.0.1',
    '100.128.1.1',
  ]) {
    assert.throws(() => new PreviewHost(home, host), /loopback/);
  }
  for (const host of ['127.0.0.1', '::1', '100.64.1.1', 'fd7a:115c:a1e0::1']) {
    assert.doesNotThrow(() => new PreviewHost(home, host));
  }
});

test('the last release invalidates access immediately, allows a quick reopen and retires the idle listener', async (t) => {
  const { host, session, home } = setup(t);
  const first = await host.open(session);
  host.revoke('local');
  assert.equal((await request(first)).status, 403);
  const reopened = await host.open(session);
  assert.equal(reopened.url, first.url);
  assert.notEqual(reopened.token, first.token);
  const second = await host.open(session, 'another');
  host.revoke('local');
  assert.equal((await request(second)).status, 200);
  host.revoke('another');
  const scratch = join(home, 'preview');
  const deadline = Date.now() + 5000;
  while (fs.readdirSync(scratch).length && Date.now() < deadline) await delay(25);
  assert.deepEqual(fs.readdirSync(scratch), []);
  await assert.rejects(request(second));
});

test('page reload notices omit private paths and a disconnected device eventually needs a new grant', async (t) => {
  const { home, session, renderer } = setup(t);
  write(renderer, 'app.js', 'console.log("initial")');
  const host = new PreviewHost(home, '127.0.0.1', 300);
  t.after(() => host.close());
  const endpoint = await host.open(session);
  await (await request(endpoint)).text();
  await (await request(endpoint, 'app.js')).text();
  const client = await (await request(endpoint, '@vite/client')).text();
  const viteToken = client.match(/const wsToken = "([^"]+)"/)?.[1];
  assert.ok(viteToken);
  const ws = socket(endpoint, viteToken);
  await event(ws, 'message');
  const reload = event(ws, 'message');
  write(renderer, 'app.js', 'console.log("changed")');
  assert.deepEqual(JSON.parse(await reload), { type: 'full-reload', path: '*' });
  await delay(400);
  assert.equal((await request(endpoint)).status, 200);
  const disconnected = event(ws, 'close');
  ws.close();
  await disconnected;
  await delay(500);
  assert.equal((await request(endpoint)).status, 403);
});

test('restart reuses the origin with fresh credentials and leaves an occupied port untouched', async (t) => {
  const { host, home, session } = setup(t);
  const first = await host.open(session);
  await host.close();
  const restarted = new PreviewHost(home);
  t.after(() => restarted.close());
  const second = await restarted.open(session);
  assert.equal(first.url, second.url);
  assert.notEqual(first.token, second.token);
  assert.equal((await request(first)).status, 403);
  await restarted.close();

  let calls = 0;
  const occupied = http.createServer((_request, response) => {
    calls++;
    response.end();
  });
  occupied.listen(Number(new URL(first.url).port), '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => occupied.close());
  const moved = await restarted.open(session);
  assert.notEqual(moved.url, first.url);
  assert.equal((await request(moved)).status, 200);
  assert.equal(calls, 0);
});
