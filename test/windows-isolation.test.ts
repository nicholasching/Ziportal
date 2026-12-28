import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { windowsRequest } from '../src/app/windows-isolation.js';
import { sandboxConfig } from '../src/app/windows-sandbox.js';
import { stagedSource, stageTree } from '../src/desktop/windows-preview.js';

test('Windows uses an explicit process policy across all three network modes', () => {
  const node = 'C:\\Tools Here\\node.exe';
  for (const network of ['offline', 'online', 'loopback'] as const) {
    const p = windowsRequest(
      node,
      ['hello "world"', 'end\\', '', 'a&b'],
      'C:\\work',
      { TMP: 'C:\\scratch' },
      {
        read: [node],
        write: ['C:\\scratch'],
        network,
      },
    );
    assert.equal(p.containment, 'processcontainer');
    assert.equal(
      p.process.commandLine,
      String.raw`"C:\Tools Here\node.exe" "hello \"world\"" "end\\" "" "a&b"`,
    );
    assert.equal(p.process.inheritDefaultEnv, false);
    assert.deepEqual(p.process.env, ['TMP=C:\\scratch']);
    assert.deepEqual(p.filesystem, { readonlyPaths: [node], readwritePaths: ['C:\\scratch'] });
    assert.equal(p.network.egress.default, network === 'online' ? 'allow' : 'deny');
    assert.equal(p.network.ingress.default, 'deny');
    assert.equal(p.network.ingress.hostLoopback, network === 'loopback' ? 'allow' : 'deny');
    assert.equal(p.ui.clipboard, 'none');
    assert.equal(p.ui.injection, false);
  }
  assert.throws(() =>
    windowsRequest(node, ['bad\0argument'], '', {}, { write: [], read: [], network: 'offline' }),
  );
});

test('Windows Sandbox maps only one read-only mount with no network or shared clipboard', () => {
  const xml = sandboxConfig('C:\\Local & temporary\\vm');
  assert.match(xml, /<HostFolder>C:\\Local &amp; temporary\\vm<\/HostFolder>/);
  assert.equal(xml.match(/<MappedFolder>/g)?.length, 1);
  assert.match(xml, /<ReadOnly>true<\/ReadOnly>/);
  for (const tag of [
    'Networking',
    'ClipboardRedirection',
    'AudioInput',
    'VideoInput',
    'PrinterRedirection',
    'vGPU',
  ])
    assert.ok(xml.includes('<' + tag + '>Disable</' + tag + '>'));
  assert.throws(() => sandboxConfig('\\\\server\\share'));
  assert.throws(() => sandboxConfig('C:\\%TEMP%'));
});

test('only copied files reach the desktop VM and live edits update the copy', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sandbox-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'),
    app = join(root, 'app');
  mkdirSync(source);
  mkdirSync(join(source, '.git'));
  writeFileSync(join(source, 'entry'), 'original');
  await stageTree(source, app);
  assert.equal(existsSync(join(app, '.git')), false);
  writeFileSync(join(app, 'entry'), 'scratch');
  assert.equal(readFileSync(join(source, 'entry'), 'utf8'), 'original');
  let files: Record<string, string> = { entry: 'first' };
  const sync = stagedSource({ root: source, files: () => files }, app);
  await sync();
  writeFileSync(join(source, 'entry'), 'updated');
  files = { entry: 'second' };
  await sync();
  assert.equal(readFileSync(join(app, 'entry'), 'utf8'), 'updated');
  files = {};
  await sync();
  assert.equal(existsSync(join(app, 'entry')), false);
  symlinkSync(app, join(source, 'link'), 'junction');
  await assert.rejects(stageTree(source, join(root, 'other')), /link-free/);
  await assert.rejects(stageTree(source, join(source, 'inside')));
});
