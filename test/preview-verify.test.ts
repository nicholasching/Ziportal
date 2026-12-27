import assert from 'node:assert/strict';
import test from 'node:test';
import { PREVIEW_VERSION, verifyPreviewEndpoint as verify } from '../src/preview/verify.js';

function endpoint(host = '127.0.0.1') {
  return { url: 'http://' + host + ':45412/', token: 'x'.repeat(43), version: PREVIEW_VERSION };
}

const coordinator = 'https://device-1.example.ts.net';
const ipv6 = 'fd7a:115c:a1e0::1';
const peer = endpoint('100.64.0.2');

test('preview destinations are private literal origins of the paired machine', async () => {
  const loopback = endpoint();
  for (const url of [undefined, 'http://127.0.0.1:45411', 'https://localhost/']) {
    assert.equal(await verify(loopback, url), 'http://127.0.0.1:45412');
  }
  assert.equal(await verify(endpoint('[::1]'), 'http://[::1]'), 'http://[::1]:45412');
  assert.equal(await verify(peer, 'https://100.64.0.2'), 'http://100.64.0.2:45412');
  assert.equal(
    await verify(endpoint('[' + ipv6 + ']'), 'http://[' + ipv6 + ']:3481/'),
    'http://[' + ipv6 + ']:45412',
  );
  for (const host of [
    'localhost',
    '0.0.0.0',
    '192.168.1.2',
    '100.63.255.255',
    '100.128.0.0',
    '[::]',
    '[fe80::1]',
  ]) {
    await assert.rejects(verify(endpoint(host)), /preview address/);
  }
  for (const authority of ['http://100.64.0.1', 'http://localhost', 'http://[::1]', 'http://127.0.0.1']) {
    await assert.rejects(verify(peer, authority), /does not match/);
  }
  await assert.rejects(verify(endpoint('127.0.0.2'), 'http://localhost'), /does not match/);
  await assert.rejects(verify(loopback, 'http://[::1]'), /does not match/);
});

test('preview verification resolves only the paired HTTPS MagicDNS host and pins an exact private answer', async () => {
  const names: string[] = [];
  const resolve = async (host: string) => {
    names.push(host);
    return ['100.64.0.2', 'FD7A:115C:A1E0:0000:0000:0000:0000:0001'];
  };
  assert.equal(await verify(peer, coordinator, resolve), 'http://100.64.0.2:45412');
  assert.equal(await verify(endpoint('[' + ipv6 + ']'), coordinator, resolve), 'http://[' + ipv6 + ']:45412');
  await assert.rejects(verify(endpoint('100.64.0.3'), coordinator, resolve), /does not match/);
  await assert.rejects(verify(endpoint(), coordinator, resolve), /does not match/);
  for (const site of [
    'http://device-1.example.ts.net',
    'https://ts.net',
    'https://device.ts.net.example',
    'https://.ts.net',
    'https://-device.ts.net',
    'https://device.local',
    'https://example.test',
  ]) {
    await assert.rejects(verify(peer, site, resolve), /does not match/);
  }
  assert.deepEqual(names, Array(3).fill('device-1.example.ts.net'));
  for (const addresses of [[], ['100.64.0.2', '1.2.3.4'], ['127.0.0.1'], ['100.64.0.2', ipv6 + '%zone']]) {
    await assert.rejects(
      verify(peer, coordinator, async () => addresses),
      /does not match/,
    );
  }
  await assert.rejects(
    verify(peer, coordinator, async () => {
      throw new Error('lookup failed');
    }),
    /does not match/,
  );
});

test('malformed versions, capabilities and origins are rejected before browser session setup', async () => {
  const { url } = peer;
  for (const token of ['', '0'.repeat(44), 'x'.repeat(42) + ' ', '+'.repeat(43)]) {
    await assert.rejects(verify({ ...peer, token }), /Incompatible/);
  }
  await assert.rejects(verify({ ...peer, version: PREVIEW_VERSION + 1 }), /Incompatible/);
  for (const value of [
    url + '?debug',
    url + '#test',
    url + 'child',
    url + '..',
    url + '?',
    url + '#',
    'https://100.64.0.2:45412/',
    'http://100.64.0.2',
    'http://100.64.0.2:0',
    'http://user@100.64.0.2:45412/',
    'http://127.1:1234',
    'http://0x7f000001:1234',
    'http://localhost:1234',
    'http://[::ffff:7f00:1]:1234',
    'file:///tmp/',
    'invalid',
  ]) {
    await assert.rejects(verify({ ...peer, url: value }), /preview address/);
  }
  await assert.rejects(verify(peer, 'https://user@100.64.0.2'), /preview address/);
  await assert.rejects(verify(peer, coordinator + '/path'), /preview address/);
});
