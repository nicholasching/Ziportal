import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { executionCommand, isolationAvailable } from '../src/app/isolation.js';
import { runApproved } from '../src/app/runner.js';
import { scriptDigest } from '../src/policy/recipe.js';

test('required isolation fails closed or protects sentinels, spawned programs and network in every script phase', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal sentinel-')));
  const work = { path: join(root, 'work'), profile: join(root, 'home') };
  for (const folder of Object.values(work)) mkdirSync(folder);
  const secret = join(root, 'credentials');
  writeFileSync(secret, 'synthetic');
  const server = createServer((s) => s.end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const policy = {
    filesystem: 'restricted' as const,
    installation: 'offline' as const,
    runtime: 'offline' as const,
  };
  if (!isolationAvailable()) {
    assert.throws(
      () => executionCommand(process.execPath, [], work, process.execPath, policy),
      /unavailable/,
    );
    return;
  }
  for (const network of ['offline', 'loopback'] as const) {
    const scripts = {
      prepareCheck: 'node child.cjs prep',
      verify: 'node child.cjs test',
      cleanupCheck: 'node child.cjs cleanup',
    };
    const child = [
      'const fs=require("node:fs"),assert=require("node:assert/strict");',
      'const file=' + JSON.stringify(secret) + ';',
      'assert.throws(()=>fs.readFileSync(file),/EPERM|EACCES/);',
      'assert.throws(()=>fs.writeFileSync(file,"changed"),/EPERM|EACCES/);',
      'const conn=require("node:net").connect(' + addr.port + ',"127.0.0.1");',
      'conn.on("connect",()=>{assert.equal("' + network + '","loopback");conn.end()});',
      'conn.setTimeout(1500,()=>{assert.equal("' + network + '","offline");conn.destroy()});',
      'conn.on("error",e=>{assert.equal("' +
        network +
        '","offline");assert.match(e.code,/EPERM|EACCES|ETIMEDOUT/)});',
      'fs.appendFileSync("steps",process.argv[2]+" ");',
    ].join('\n');
    writeFileSync(
      join(work.path, 'package.json'),
      JSON.stringify({ name: 'safe', version: '1.0.0', scripts }),
    );
    writeFileSync(join(work.path, 'child.cjs'), child);
    writeFileSync(join(work.path, 'steps'), '');
    const pinned = (script: keyof typeof scripts) => ({
      script,
      scriptDigest: scriptDigest(scripts[script]),
    });
    const result = await runApproved(
      work,
      {
        id: 'test.safe',
        ...pinned('verify'),
        preparation: { version: 1, steps: [pinned('prepareCheck')], cleanup: [pinned('cleanupCheck')] },
        isolation: { ...policy, runtime: network },
      },
      new AbortController().signal,
    );
    assert.equal(result.status, 'passed', result.diagnostics);
    assert.equal(readFileSync(secret, 'utf8'), 'synthetic');
    assert.equal(readFileSync(join(work.path, 'steps'), 'utf8'), 'prep test cleanup ');
  }
});
