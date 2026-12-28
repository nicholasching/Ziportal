import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { localHeader, serveRelay, streamKey, revoke } from '../src/preview/relay.js';
import { PREVIEW_HEADER } from '../src/preview/verify.js';

test('preview relay separates local authentication, project requests and control traffic', async (t) => {
  const secret = streamKey(),
    access = { sockets: new Set<import('node:stream').Duplex>() };
  const upstream = createServer((req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: 'https://example.invalid' }).end();
    res.setHeader('set-cookie', 'ignored=1');
    res.end(JSON.stringify(req.headers));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const addr = upstream.address();
  assert.ok(addr && typeof addr !== 'string');
  const relay = await serveRelay({
    host: '127.0.0.1',
    upstream: 'http://127.0.0.1:' + addr.port,
    authorize: (req) => (req.headers[localHeader.toLowerCase()] === secret ? access : undefined),
  });
  t.after(() => {
    revoke(access);
    relay.close();
    upstream.close();
  });
  const headers = {
    [localHeader]: secret,
    [PREVIEW_HEADER]: 'not-forwarded',
    'X-Ziportal-Source': '1',
    Authorization: 'private',
    Cookie: 'secret=1',
  };
  const get = (url: string, options: RequestInit = {}) => fetch(relay.origin + url, { headers, ...options });
  for (const path of [
    '/__zp_live/manifest/',
    '/.env.local',
    '/__open-in-editor',
    '/%2egit/config',
    '//private',
  ])
    assert.equal((await get(path)).status, 403);
  assert.equal((await get('/', { headers: {} })).status, 403);
  assert.equal((await get('/', { headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await get('/', { method: 'POST' })).status, 403);
  assert.equal((await get('/redirect')).status, 502);
  const res = await get('/client.js');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  const received = (await res.json()) as Record<string, string>;
  for (const name of Object.keys(headers)) assert.equal(received[name.toLowerCase()], undefined);
  revoke(access);
  assert.equal(access.sockets.size, 0);
});
