import { Codex } from '../dist/src/adapters/codex.js';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
if (process.platform === 'win32') throw new Error('Run this optional Unix control socket test on macOS.');
// Exercise the installed proxy with synthetic metadata only. No live daemon or queue.
const root = mkdtempSync('/tmp/zp-proxy-');
const sock = join(root, 'test.sock');
const id = randomUUID();
const requests = [];
let type = 'idle',
  match = true;
const server = createServer((client) => {
  client.on('error', () => {});
  createInterface({ input: client }).on('line', (line) => {
    const packet = JSON.parse(line);
    requests.push(packet.method);
    if (packet.method === 'initialize')
      client.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n');
    if (packet.method === 'thread/read') {
      assert.equal(packet.params.threadId, id);
      assert.equal(packet.params.includeTurns, false);
      client.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { thread: { id: match ? id : randomUUID(), status: { type } } },
        }) + '\n',
      );
    }
  });
});
try {
  server.listen(sock);
  await once(server, 'listening');
  const adapter = new Codex(undefined, sock);
  assert.equal(await adapter.status(id), 'idle');
  type = 'active';
  assert.equal(await adapter.status(id), 'busy');
  type = 'notLoaded';
  assert.equal(await adapter.status(id), 'unavailable');
  type = 'idle';
  match = false;
  assert.equal(await adapter.status(id), 'unavailable');
  assert.deepEqual(requests, Array(4).fill(['initialize', 'initialized', 'thread/read']).flat());
  console.log(
    'Native proxy + isolated fake control socket passed: idle, busy, not loaded, wrong ID. No queue or turn.',
  );
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
