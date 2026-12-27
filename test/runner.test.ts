import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Portal } from '../src/app/portal.js';
import { prepare, runApproved, type RunnerOptions, type Scratch } from '../src/app/runner.js';
import { scriptDigest } from '../src/policy/index.js';

const command = 'node verify.cjs';
const suite = { id: 'unit', script: 'verify', scriptDigest: scriptDigest(command) };
const scripts = {
  preverify: 'node should-not-run.cjs',
  verify: command,
  postverify: 'node should-not-run.cjs',
  preinstall: 'node should-not-run.cjs',
  postinstall: 'node should-not-run.cjs',
};
const metadata = { name: 'test-app', version: '1.0.0', scripts };

function host(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal runner ')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return {
    root,
    workspace(body: string): Scratch {
      const dir = mkdtempSync(join(root, 'job-'));
      const path = join(dir, 'source'),
        profile = join(dir, 'profile');
      mkdirSync(path);
      mkdirSync(profile);
      writeFileSync(join(path, 'package.json'), JSON.stringify(metadata));
      writeFileSync(join(path, 'verify.cjs'), body);
      writeFileSync(
        join(path, 'should-not-run.cjs'),
        "require('node:fs').writeFileSync('extra', 'ran'); process.exit(7)",
      );
      return { path, profile };
    },
  };
}

/** A tiny local tarball lets npm ci exercise real dependency installation without network access. */
function archive(name: string, contents: string): Buffer {
  const header = Buffer.alloc(512);
  const bytes = Buffer.from(contents);
  header.write(name);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}

function dependency(work: Scratch, version = '1.0.0') {
  const module = { name: 'demo-lib', version, scripts: { postinstall: 'node blocked.cjs' } };
  const tar = gzipSync(
    Buffer.concat([
      archive('package/package.json', JSON.stringify(module)),
      archive('package/index.js', 'module.exports=42'),
      archive('package/blocked.cjs', 'process.exit(12)'),
      Buffer.alloc(1024),
    ]),
  );
  const dependencies = { 'demo-lib': 'file:demo-lib.tgz' };
  const lock = {
    name: metadata.name,
    version: metadata.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: metadata.name, version: metadata.version, dependencies },
      'node_modules/demo-lib': {
        version,
        resolved: dependencies['demo-lib'],
        integrity: 'sha512-' + createHash('sha512').update(tar).digest('base64'),
        hasInstallScript: true,
      },
    },
  };
  writeFileSync(join(work.path, 'demo-lib.tgz'), tar);
  writeFileSync(join(work.path, 'package.json'), JSON.stringify({ ...metadata, dependencies }));
  writeFileSync(join(work.path, 'package-lock.json'), JSON.stringify(lock));
  return lock;
}

test('real npm executes only the pinned script in a disposable profile with a minimal environment', async (t) => {
  const { workspace } = host(t);
  const work = workspace(`
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const env = process.env;
    assert.equal(env.HOME, env.ZIPORTAL_PROFILE_PATH);
    assert.equal(env.USERPROFILE, env.ZIPORTAL_PROFILE_PATH);
    assert.equal(env.ZIPORTAL_PROFILE, 'sandbox');
    for (const key of ['CUSTOM_CREDENTIAL', 'CODEX_THREAD_ID', 'NPM_TOKEN', 'NODE_OPTIONS', 'SSH_AUTH_SOCK']) {
      assert.equal(env[key], undefined);
    }
    fs.writeFileSync('report.json', JSON.stringify({
      profile: env.HOME, config: env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig,
    }));
  `);
  const previous = process.env.CUSTOM_CREDENTIAL;
  process.env.CUSTOM_CREDENTIAL = 'never pass through';
  try {
    const outcome = await runApproved(work, suite, new AbortController().signal);
    assert.equal(outcome.status, 'passed', outcome.diagnostics);
    assert.ok(!existsSync(join(work.path, 'extra')));
    const report = JSON.parse(readFileSync(join(work.path, 'report.json'), 'utf8'));
    assert.equal(report.profile, work.profile);
    assert.ok(report.config.startsWith(work.profile));
  } finally {
    if (previous === undefined) delete process.env.CUSTOM_CREDENTIAL;
    else process.env.CUSTOM_CREDENTIAL = previous;
  }
});

test('unexpected script, package configuration, checkout or overlapping profile cannot start execution', async (t) => {
  const { workspace } = host(t);
  const body = "require('node:fs').writeFileSync('ran','yes')";
  for (const entry of ['.npmrc', '.git', 'npm-shrinkwrap.json', 'node_modules']) {
    const work = workspace(body);
    writeFileSync(join(work.path, entry), '');
    assert.equal((await runApproved(work, suite, new AbortController().signal)).status, 'failed');
    assert.ok(!existsSync(join(work.path, 'ran')));
  }
  const work = workspace(body);
  for (const invalid of [
    { ...suite, script: '--version' },
    { ...suite, scriptDigest: 'changed' },
  ]) {
    const outcome = await runApproved(work, invalid, new AbortController().signal);
    assert.match(outcome.diagnostics!, /pinned/);
    assert.ok(!existsSync(join(work.path, 'ran')));
  }
  const overlap = await runApproved({ ...work, profile: work.path }, suite, new AbortController().signal);
  assert.match(overlap.diagnostics!, /separate/);
  const race = await runApproved(work, suite, new AbortController().signal, {
    onPreparation: () =>
      writeFileSync(join(work.path, 'package.json'), JSON.stringify({ scripts: { verify: 'changed' } })),
  });
  assert.match(race.diagnostics!, /changed during preparation/);
  assert.ok(!existsSync(join(work.path, 'ran')));
});

test('real npm ci supports verified offline archives and refuses stale dependency pins before running', async (t) => {
  const { workspace } = host(t);
  const work = workspace('process.exit(4)');
  dependency(work);
  await prepare(work);
  assert.equal(readFileSync(join(work.path, 'node_modules/demo-lib/index.js'), 'utf8'), 'module.exports=42');
  assert.ok(!existsSync(join(work.path, 'extra')));
  const altered = workspace('process.exit(4)');
  dependency(altered);
  writeFileSync(join(altered.path, 'demo-lib.tgz'), 'replaced');
  await assert.rejects(prepare(altered), /integrity/);
  const missing = workspace('');
  dependency(missing);
  rmSync(join(missing.path, 'package-lock.json'));
  await assert.rejects(prepare(missing), /package-lock/);
  const drift = workspace('');
  const stale = dependency(drift);
  stale.packages[''].dependencies['demo-lib'] = 'different';
  writeFileSync(join(drift.path, 'package-lock.json'), JSON.stringify(stale));
  await assert.rejects(prepare(drift), /matching/);
  const external = workspace('');
  const unsafe = dependency(external);
  unsafe.packages['node_modules/demo-lib'].resolved = 'https://user:secret@example.test/archive.tgz';
  writeFileSync(join(external.path, 'package-lock.json'), JSON.stringify(unsafe));
  await assert.rejects(prepare(external), /credential-free/);
  const outside = workspace('');
  writeFileSync(
    join(outside.path, 'package.json'),
    JSON.stringify({ ...metadata, workspaces: ['../outside'] }),
  );
  await assert.rejects(prepare(outside), /path/);
});

test('CLI review, trust, routine and fresh release plans exercise an approved script in real processes', async (t) => {
  const { root, workspace } = host(t);
  const { path } = workspace("require('node:fs').writeFileSync('scratch-only','test');");
  const bin = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const home = join(root, 'state');
  function cli(...args: string[]) {
    return JSON.parse(
      execFileSync(process.execPath, [bin, '--home', home, '--json', ...args], {
        cwd: path,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          USERPROFILE: root,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
        },
      }),
    );
  }
  const enrolled = cli('project', 'add', '.', '--name', 'sample');
  const digest = cli('rules', 'inventory').verify;
  assert.equal(digest, suite.scriptDigest);
  const file = join(root, 'policy.json');
  writeFileSync(
    file,
    JSON.stringify({
      suites: [{ ...suite, scriptDigest: digest, resources: { cpu: 1, memoryMb: 128 } }],
      rules: [{ id: 'code', paths: ['**'], checks: [suite.id] }],
      fallback: [suite.id],
      examples: [{ name: 'code', paths: ['verify.cjs'], expected: [suite.id] }],
    }),
  );
  const proposal = cli('rules', 'propose', file);
  const revision = cli('rules', 'approve', proposal.id);
  assert.equal(revision.trusted, false);
  assert.equal(cli('plan', '--run').jobs.length, 0);
  const trusted = cli('project', 'trust', enrolled.id, '--revision', String(revision.version));
  assert.equal(trusted.trusted, true);
  for (const milestone of ['routine', 'release']) {
    const { plan, jobs } = cli('plan', '--milestone', milestone, '--run');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].clean, milestone === 'release');
    const { completion } = cli('worker', '--once');
    if (completion === null) {
      // Test host pressure must not turn this regression into a race. Inject only resource availability.
      const service = new Portal(home);
      try {
        const worker = service.worker(service.local(), {
          sample: () => ({ cpu: 4, load: 0, totalMb: 4096, freeMb: 2048 }),
        });
        assert.equal(await worker.tick(), 'accepted');
      } finally {
        service.close();
      }
    } else assert.equal(completion, 'accepted');
    const gate = cli('gate', plan.id);
    assert.equal(gate.verified, true);
    assert.equal(gate.passed[0].checkId, suite.id);
    assert.ok(!existsSync(join(path, 'scratch-only')));
  }
});

test('project-local dependency trees are exclusively leased, verified and bypassed for clean work', async (t) => {
  const { workspace, root } = host(t);
  const cacheDir = join(root, 'cache');
  const seen: string[] = [];
  const opts: RunnerOptions = { cacheDir, projectId: 'one', onPreparation: (event) => seen.push(event) };
  async function run(options: RunnerOptions = opts, edit = '', version = '1.0.0') {
    const work = workspace("require('node:assert/strict').equal(require('demo-lib'),42);" + edit);
    dependency(work, version);
    const result = await runApproved(work, suite, new AbortController().signal, options);
    assert.equal(result.status, 'passed', result.diagnostics);
    assert.ok(!existsSync(join(work.path, 'extra')));
    return work;
  }
  await run();
  await run();
  const project = join(cacheDir, readdirSync(cacheDir)[0]);
  const tree = join(project, readdirSync(project)[0], 'node_modules');
  assert.deepEqual(seen, ['installed', 'reused']);
  const clean = await run({ ...opts, clean: true });
  assert.ok(existsSync(join(clean.path, 'node_modules')));
  writeFileSync(join(tree, 'demo-lib/index.js'), 'module.exports = 0');
  await run(); // corruption must trigger a new install, never a bad result
  await run({ ...opts, projectId: 'two' });
  await run(opts, "require('node:fs').writeFileSync('node_modules/demo-lib/index.js', 'module.exports=0')");
  await run(); // the last script's mutations must not have been published
  assert.deepEqual(seen, [
    'installed',
    'reused',
    'installed',
    'installed',
    'installed',
    'reused',
    'installed',
  ]);
  await run(opts, '', '2.0.0');
  await run(opts, '', '3.0.0');
  assert.equal(readdirSync(project).length, 2);
});

test('script failures expose bounded diagnostics without project output', async (t) => {
  const { workspace } = host(t);
  const work = workspace("console.error('untrusted private output'.repeat(250000)); process.exit(13)");
  const outcome = await runApproved(work, suite, new AbortController().signal);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.diagnostics!, /code 13/);
  assert.ok(JSON.stringify(outcome).length < 200);
  assert.doesNotMatch(JSON.stringify(outcome), /private output/);
});

for (const stop of ['abort', 'timeout']) {
  test('a runner ' + stop + ' terminates the approved process group including descendants', async (t) => {
    const { workspace } = host(t);
    const work = workspace(`
      const fs = require('node:fs');
      const child = require('node:child_process').spawn(process.execPath, ['child.cjs'], { stdio:'ignore' });
      fs.writeFileSync('ids', JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
    `);
    writeFileSync(
      join(work.path, 'child.cjs'),
      `
      process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync('ready', 'ready');
      setInterval(() => {}, 1000);
    `,
    );
    const abort = new AbortController();
    const running = runApproved(work, suite, abort.signal, { timeoutMs: stop === 'abort' ? 15_000 : 2_000 });
    const ready = join(work.path, 'ready');
    for (let index = 0; !existsSync(ready) && index < 150; index++) await delay(20);
    assert.ok(existsSync(ready), 'fixture child started');
    const pids: number[] = JSON.parse(readFileSync(join(work.path, 'ids'), 'utf8'));
    if (stop === 'abort') {
      abort.abort();
      await assert.rejects(running, { name: 'AbortError' });
    } else assert.match((await running).diagnostics!, /timed out/);
    for (const pid of pids) {
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let index = 0; alive() && index < 75; index++) await delay(20);
      assert.equal(alive(), false, 'owned descendant exited');
    }
  });
}
