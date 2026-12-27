import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { prepare, scriptRuntime } from '../src/app/runner.js';
import { scriptDigest } from '../src/policy/index.js';
import { hostEnvironment } from '../src/queue/index.js';

function temporary(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-runtime-')));
  const original = process.env.ZIPORTAL_NODE;
  t.after(() => {
    if (original === undefined) delete process.env.ZIPORTAL_NODE;
    else process.env.ZIPORTAL_NODE = original;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

const toolchain = 'node-' + process.versions.node + '-abi-' + process.versions.modules;

test('a desktop with no interactive PATH discovers nvm or the Windows Node installation and reports the real ABI', (t) => {
  const root = temporary(t);
  const env: NodeJS.ProcessEnv = { PATH: '', SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR };
  if (process.platform === 'win32') {
    env.NVM_SYMLINK = dirname(process.execPath);
  } else {
    const bin = join(root, '.nvm/versions/node', process.version, 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, 'node'));
  }
  const runtime = scriptRuntime({ executable: null, home: root, env });
  assert.equal(runtime.issue, undefined);
  const reported = runtime.environment;
  assert.equal(reported.toolchain, toolchain);
  assert.equal(reported.arch, process.arch);
  assert.ok(reported.runtimes?.includes('node:' + process.versions.node));
  assert.ok(reported.runtimes?.includes('npm'));
  assert.match(runtime.fingerprint, /^[\da-f]{64}$/);
  assert.equal(JSON.stringify(runtime).includes(root), false);
  const explicit = scriptRuntime({ env: { ...env, ZIPORTAL_NODE: process.execPath } });
  assert.equal(runtime.fingerprint, explicit.fingerprint);
  assert.deepEqual(hostEnvironment({ node: '22.4.0', arch: 'x64', abi: '127', npm: '10.8.1' }), {
    platform: reported.platform,
    arch: 'x64',
    toolchain: 'node-22.4.0-abi-127',
    runtimes: ['node', 'node:22', 'node:22.4.0', 'npm', 'npm:10', 'npm:10.8.1'],
  });
});

test('an unsafe or missing override never falls back to a PATH executable and still permits dependency-free sync', async (t) => {
  const root = temporary(t);
  const path = join(root, 'app'),
    profile = join(root, 'profile');
  mkdirSync(path);
  mkdirSync(profile);
  writeFileSync(join(path, 'package.json'), '{}');
  for (const invalid of ['node', join(root, 'missing'), process.execPath]) {
    const runtime = scriptRuntime({
      env: { ...process.env, ZIPORTAL_NODE: invalid },
      exclude: [dirname(process.execPath)],
    });
    assert.match(runtime.issue!, /ZIPORTAL_NODE/);
    assert.equal(runtime.issue!.includes(root), false);
    assert.deepEqual(runtime.environment, hostEnvironment(null));
    assert.throws(() => runtime.resolve({ path, profile }), /ZIPORTAL_NODE/);
    await prepare({ path, profile }, undefined, runtime);
  }
});

test('a paired worker without Node leaves trusted scripts waiting, runs fixtures, then records the resolved toolchain', async (t) => {
  const root = temporary(t);
  const source = join(root, 'source');
  mkdirSync(source);
  const command = 'node check.cjs';
  writeFileSync(join(source, 'package.json'), JSON.stringify({ scripts: { check: command } }));
  writeFileSync(
    join(source, 'check.cjs'),
    [
      'const assert = require("node:assert/strict");',
      'assert.equal(process.arch,' + JSON.stringify(process.arch) + ');',
      'assert.equal(process.versions.node,' + JSON.stringify(process.versions.node) + ');',
      'assert.equal(process.versions.modules,' + JSON.stringify(process.versions.modules) + ');',
      'require("node:fs").writeFileSync("scratch-only","passed");',
    ].join('\n'),
  );
  const authority = new Portal(join(root, 'authority')),
    peer = new Portal(join(root, 'peer'));
  const server = await authority.serve();
  try {
    const p = authority.add(source, 'runtime');
    const proposal = authority.policy.propose(p.id, {
      suites: [
        {
          id: 'unit',
          script: 'check',
          scriptDigest: scriptDigest(command),
          resources: { cpu: 1, memoryMb: 128 },
        },
      ],
      rules: [{ id: 'code', paths: ['**'], checks: ['unit'] }],
      fallback: ['unit'],
      examples: [{ name: 'script', paths: ['check.cjs'], expected: ['unit'] }],
    });
    const { version } = authority.policy.approve(p.id, proposal.id);
    authority.policy.trust(p.id, version);
    await peer.pair(server.url, authority.invite([p.id], true).code, 'Runtime worker');
    peer.policy.trust(p.id, version);
    const options = {
      sample: () => ({ cpu: 4, load: 0, totalMb: 8192, freeMb: 6144 }),
      power: () => ({ plugged: true }),
      capabilities: { desktop: true },
    };
    const { jobs, plan } = authority.plan(p.id, { reserve: true });
    assert.equal(jobs.length, 1);
    const denied = authority.submit(p.id, 'fixture.pass', { platform: 'any', toolchain: 'missing-runtime' });
    const runtimeOnly = authority.submit(p.id, 'fixture.pass', {
      platform: 'any',
      toolchain,
      runtimes: ['npm'],
    });
    const fixture = authority.submit(p.id, 'fixture.pass', { platform: 'any' });
    process.env.ZIPORTAL_NODE = join(root, 'missing');
    const limited = peer.worker(peer.remote(), options);
    assert.equal(await limited.tick(), 'accepted');
    assert.equal(await limited.tick(), null);
    assert.equal(authority.queue.result(p.id, fixture.id)?.status, 'passed');
    const status = authority.queue.workers(p.id)[0].capabilities!;
    assert.deepEqual(status.runtimes, []);
    assert.deepEqual(status.trusted, []);
    assert.equal(status.desktop, true);
    for (const job of [jobs[0], denied, runtimeOnly])
      assert.equal(authority.queue.inspect(p.id, job.id)?.attemptCount, 0);

    process.env.ZIPORTAL_NODE = process.execPath;
    const worker = peer.worker(peer.remote(), options);
    // The selection remains pinned even if a launch setting changes after the worker starts.
    process.env.ZIPORTAL_NODE = join(root, 'missing');
    assert.equal(await worker.tick(), 'accepted');
    const result = authority.queue.result(p.id, jobs[0].id)!;
    assert.equal(result.status, 'passed', result.diagnostics);
    assert.equal(result.environment.toolchain, toolchain);
    assert.equal(result.environment.arch, process.arch);
    assert.equal(result.environment.desktop, true);
    assert.ok(result.environment.runtimes?.includes('npm'));
    assert.equal(existsSync(join(source, 'scratch-only')), false);
    assert.equal(authority.gate(p.id, plan.id).verified, true);
    assert.equal(await worker.tick(), 'accepted');
    assert.equal(authority.queue.result(p.id, runtimeOnly.id)?.status, 'passed');
    assert.equal(await worker.tick(), null);
    assert.equal(authority.queue.inspect(p.id, denied.id)?.attemptCount, 0);
  } finally {
    await server.close();
    peer.close();
    authority.close();
  }
});
