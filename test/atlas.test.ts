import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Portal } from '../src/app/portal.js';
import type { Recipe } from '../src/policy/index.js';

const examples = fileURLToPath(new URL('../../examples/', import.meta.url));

function standalone(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atlas example ')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(root, 'Atlas');
  cpSync(join(examples, 'atlas'), path, {
    recursive: true,
    filter: (file) => !['node_modules', '.ziportal-running', '.git'].includes(basename(file)),
  });
  return { root, path };
}

test('the Atlas policy approves only its pinned offline test and refuses a changed command', async (t) => {
  const { root, path } = standalone(t);
  const portal = new Portal(join(root, 'state'));
  try {
    const project = portal.add(path, 'Atlas');
    const policy: Recipe = JSON.parse(readFileSync(join(examples, 'atlas-policy.json'), 'utf8'));
    const { id } = project;
    assert.equal(policy.suites.length, 1);
    assert.equal(policy.suites[0].script, 'test');
    assert.equal(policy.suites[0].scriptDigest, portal.policy.inventory(id).test);
    const proposal = portal.policy.propose(id, policy);
    assert.ok(proposal.comparisons.every((item) => item.matches));
    const revision = portal.policy.approve(id, proposal.id);
    assert.equal(revision.trusted, false);
    portal.policy.trust(id, revision.version);
    const { jobs, plan } = portal.plan(id, { reserve: true });
    assert.deepEqual(plan.findings, []);
    assert.deepEqual(
      jobs.map((job) => job.checkId),
      ['atlas.notes'],
    );
    const worker = portal.worker(portal.local([id]), {
      sample: () => ({ cpu: 4, load: 0, totalMb: 4096, freeMb: 2048 }),
      power: () => ({ plugged: true }),
    });
    assert.equal(await worker.tick(), 'accepted');
    assert.equal(portal.gate(id, plan.id).verified, true);
    const manifest = join(path, 'package.json');
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    pkg.scripts.test = 'node --version';
    writeFileSync(manifest, JSON.stringify(pkg));
    const changed = portal.plan(id, { reserve: true });
    assert.deepEqual(changed.jobs, []);
    assert.ok(changed.plan.findings.some((item) => item.code === 'changed-script'));
    assert.equal(portal.gate(id, changed.plan.id).verified, false);
  } finally {
    portal.close();
  }
});

function npmCli() {
  const bins = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)];
  const paths = [
    process.env.npm_execpath,
    ...bins.flatMap((folder) => [
      join(folder, 'node_modules/npm/bin/npm-cli.js'),
      join(folder, '../lib/node_modules/npm/bin/npm-cli.js'),
      join(folder, 'npm'),
    ]),
  ];
  for (const path of paths) {
    if (path && existsSync(path) && basename(realpathSync(path)) === 'npm-cli.js') return realpathSync(path);
  }
  throw new Error('Atlas offline tests require npm');
}

test('npm run dev serves an offline Atlas copy on loopback and releases only its own marker', async (t) => {
  const { root, path } = standalone(t);
  const marker = join(path, '.ziportal-running');
  assert.equal(existsSync(join(path, '.git')), false);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    HOME: root,
    USERPROFILE: root,
    NPM_CONFIG_OFFLINE: 'true',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NPM_CONFIG_USERCONFIG: join(root, 'npmrc'),
    NPM_CONFIG_GLOBALCONFIG: join(root, 'global-npmrc'),
    NPM_CONFIG_CACHE: join(root, 'npm-cache'),
  };
  const child = spawn(process.execPath, [npmCli(), 'run', 'dev'], {
    cwd: path,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const exited = once(child, 'close');
  child.stdin.on('error', () => {});
  let output = '';
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  try {
    const deadline = Date.now() + 15_000;
    const address = () => /Atlas: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(output)?.[1];
    while (!address() && child.exitCode === null && Date.now() < deadline) await delay(30);
    const url = address();
    assert.ok(url, 'Atlas did not start in the standalone folder');
    const owner = readFileSync(marker, 'utf8');
    assert.ok(Number.isSafeInteger(JSON.parse(owner).pid));
    const duplicate = spawnSync(process.execPath, ['dev.js'], {
      cwd: path,
      env,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    });
    assert.match(duplicate.stderr, /already has a running marker/);
    assert.equal(readFileSync(marker, 'utf8'), owner);
    const index = await fetch(url);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<title>Atlas/);
    for (const file of ['app.js', 'notes.js', 'styles.css']) {
      const response: Response = await fetch(url + file);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), readFileSync(join(path, 'renderer', file), 'utf8'));
    }
    for (const file of ['package.json', 'main.cjs', '.ziportal-running']) {
      assert.equal((await fetch(url + file)).status, 404);
    }
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    assert.equal((await fetch(url, { headers: { Origin: 'https://example.test' } })).status, 403);
    assert.equal(existsSync(join(path, 'node_modules')), false);
    child.stdin.end('q\n');
    const code = await Promise.race([
      exited.then(([status]) => status),
      delay(5000, 'timeout', { ref: false }),
    ]);
    assert.equal(code, 0);
    assert.equal(existsSync(marker), false);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') {
        execFileSync(
          join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 },
        );
      } else process.kill(-child.pid, 'SIGTERM');
      await exited;
    }
  }
});
