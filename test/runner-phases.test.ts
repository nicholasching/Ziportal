import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  runApproved,
  scratchEnv,
  scriptRuntime,
  smokeCandidate,
  type RunnerOptions,
  type Scratch,
} from '../src/app/runner.js';
import { scriptDigest } from '../src/policy/recipe.js';
import type { Suite } from '../src/policy/types.js';

const runtime = scriptRuntime();
const command = (name: string) => 'node step.cjs ' + name;
const pin = (script: string) => ({ script, scriptDigest: scriptDigest(command(script)) });
const suite: Suite = {
  id: 'native',
  ...pin('verify'),
  preparation: { version: 1, steps: [pin('build'), pin('link')], cleanup: [pin('clean')] },
};

function fixture(t: TestContext, body = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal phases ')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(root, 'source'),
    profile = join(root, 'profile');
  mkdirSync(path);
  mkdirSync(profile);
  const work = { path, profile };
  const file = (name: string) => join(path, name);
  const events: [string, number][] = [];
  const scripts = Object.fromEntries(
    ['preinstall', 'postinstall', 'prebuild', 'postbuild', 'build', 'link', 'verify', 'clean'].map((name) => [
      name,
      command(name),
    ]),
  );
  writeFileSync(file('package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts }));
  writeFileSync(
    file('step.cjs'),
    `
    const fs = require('node:fs');
    const step = process.argv[2];
    fs.appendFileSync('steps', step + ' ');
    ${body}
  `,
  );
  return {
    work,
    file,
    events,
    steps: () => (existsSync(file('steps')) ? readFileSync(file('steps'), 'utf8').trim().split(' ') : []),
    run: (policy = suite, options: RunnerOptions = {}, signal = new AbortController().signal) =>
      runApproved(work, policy, signal, {
        runtime,
        onPhase: (name, limit) => events.push([name, limit]),
        ...options,
      }),
  };
}

/** Offline local package. Its install hook must stay disabled even when a native build is approved. */
function dependency(work: Scratch, source = '') {
  const tools = runtime.resolve(work);
  const pkg = join(work.profile, 'package');
  mkdirSync(pkg);
  const spec = { name: 'addon', version: '1.0.0', scripts: { install: 'node blocked.cjs' } };
  writeFileSync(join(pkg, 'package.json'), JSON.stringify(spec));
  writeFileSync(join(pkg, 'blocked.cjs'), 'process.exit(20)');
  writeFileSync(join(pkg, 'addon.c'), source);
  const archive = 'addon-1.0.0.tgz';
  execFileSync(
    tools.node,
    [tools.cli, 'pack', '--ignore-scripts', '--offline', '--pack-destination', work.path],
    {
      cwd: pkg,
      env: scratchEnv(work.profile, tools),
      timeout: 15_000,
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  const dependencies = { addon: 'file:' + archive };
  const integrity =
    'sha512-' +
    createHash('sha512')
      .update(readFileSync(join(work.path, archive)))
      .digest('base64');
  const file = join(work.path, 'package.json');
  const metadata = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...metadata, dependencies }));
  writeFileSync(
    join(work.path, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: metadata.name, version: metadata.version, dependencies },
        'node_modules/addon': {
          version: spec.version,
          resolved: dependencies.addon,
          integrity,
          hasInstallScript: true,
        },
      },
    }),
  );
}

test('reviewed preparation follows a locked install, uses default budgets and never publishes a tree', async (t) => {
  const f = fixture(
    t,
    `
    if (step === 'build') fs.writeFileSync('node_modules/addon/generated','private');
    if (step === 'verify' && !fs.existsSync('node_modules/addon/generated')) process.exit(1);
  `,
  );
  dependency(f.work);
  const cacheDir = join(dirname(f.work.path), 'cache');
  const result = await f.run(suite, { cacheDir, projectId: 'project' });
  assert.equal(result.status, 'passed', result.diagnostics);
  assert.deepEqual(f.steps(), ['build', 'link', 'verify', 'clean']);
  assert.deepEqual(f.events, [
    ['installation', 900_000],
    ['preparation', 900_000],
    ['execution', 900_000],
    ['cleanup', 60_000],
  ]);
  assert.ok(!existsSync(cacheDir));
});

test('all pins, requirements and limits are checked before any npm command, including installation', async (t) => {
  const f = fixture(t);
  dependency(f.work);
  for (const policy of [
    {
      ...suite,
      preparation: { ...suite.preparation!, cleanup: [{ ...pin('clean'), scriptDigest: 'f'.repeat(64) }] },
    },
    { ...suite, preparation: { ...suite.preparation!, steps: [pin('build'), pin('absent')] } },
    { ...suite, requires: ['missing.h'] },
    { ...suite, timeouts: { cleanup: 0 } },
    { ...suite, timeouts: { overall: 86_401 } },
  ]) {
    const result = await f.run(policy);
    assert.equal(result.status, 'failed');
    assert.match(result.diagnostics!, /pinned|missing|time limit/i);
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.steps(), []);
  assert.ok(!existsSync(f.file('node_modules')));
});

test('a preparation step cannot rewrite a later command or introduce project npm configuration', async (t) => {
  for (const file of ['package.json', '.npmrc']) {
    const f = fixture(t, `if (step === 'build') fs.writeFileSync('${file}', '{}');`);
    const result = await f.run();
    assert.equal(result.status, 'failed');
    assert.match(result.diagnostics!, /preparation failed.*changed|npm configuration/);
    assert.deepEqual(f.steps(), ['build']);
  }
});

test('failures retain the original phase, independent cleanup failure and bounded diagnostics', async (t) => {
  for (const fail of ['build', 'verify', 'clean']) {
    const f = fixture(
      t,
      `
      console.error('private command output', process.cwd());
      if (step === 'clean') process.exit(19);
      if (step === '${fail}') process.exit(12);
    `,
    );
    const result = await f.run();
    assert.equal(result.status, 'failed');
    if (fail !== 'clean')
      assert.match(
        result.diagnostics!,
        new RegExp((fail === 'build' ? 'preparation' : 'execution') + ' failed.*code 12'),
      );
    assert.match(result.diagnostics!, /cleanup failed after \d+ ms \(limit 60000 ms\).*code 19/);
    assert.doesNotMatch(result.diagnostics!, /private command output|ziportal phases/);
    assert.deepEqual(f.steps(), fail === 'build' ? ['build', 'clean'] : ['build', 'link', 'verify', 'clean']);
  }
});

test('each phase shares one budget across steps and can be extended past 15 minutes', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const extended of [false, true]) {
    const f = fixture(t);
    const result = await f.run(
      { ...suite, timeouts: { preparation: extended ? 1800 : 900, execution: 1800 } },
      {
        beforeRun() {
          if (f.events.at(-1)?.[0] !== 'cleanup') now += 600_000;
        },
      },
    );
    if (extended) {
      assert.equal(result.status, 'passed', result.diagnostics);
      assert.deepEqual(f.steps(), ['build', 'link', 'verify', 'clean']);
      assert.deepEqual(f.events, [
        ['preparation', 1_800_000],
        ['execution', 1_800_000],
        ['cleanup', 60_000],
      ]);
    } else {
      assert.equal(result.status, 'failed');
      assert.match(result.diagnostics!, /preparation timed out after 1200000 ms \(limit 900000 ms\)/);
      assert.deepEqual(f.steps(), ['build', 'clean']);
    }
  }
});

test('a real overall deadline interrupts a long command and admits no further scripts', async (t) => {
  const f = fixture(t, 'setInterval(() => {}, 1000)');
  const result = await f.run({ ...suite, timeouts: { overall: 1 } });
  assert.equal(result.status, 'failed');
  assert.match(result.diagnostics!, /preparation timed out.*Overall limit 1000 ms/);
  assert.equal(f.events.length, 1);
  assert.ok(f.events[0][1] <= 1000);
  assert.ok(!f.steps().includes('clean'));
});

test('interruptions and access revocation stop further commands, including cleanup', async (t) => {
  for (const reason of ['abort', 'revoke']) {
    const f = fixture(t);
    const controller = new AbortController();
    let calls = 0;
    const result = f.run(
      suite,
      {
        beforeRun() {
          if (++calls !== 2) return;
          if (reason === 'abort') controller.abort();
          else throw new Error('private state');
        },
      },
      controller.signal,
    );
    if (reason === 'abort') await assert.rejects(result, { name: 'AbortError' });
    else assert.match((await result).diagnostics!, /access changed/);
    assert.deepEqual(f.steps(), ['build']);
  }
});

test('activation smoke is separate and never gains preparation or extended budgets', async (t) => {
  const f = fixture(t, 'process.exit(14)');
  const smoke = { id: 'smoke', ...pin('verify') };
  await assert.rejects(smokeCandidate(f.work, suite, runtime), /smoke/);
  await assert.rejects(smokeCandidate(f.work, { ...smoke, timeouts: { execution: 1200 } }, runtime), /smoke/);
  await assert.rejects(smokeCandidate(f.work, smoke, runtime), /limit 90000 ms.*code 14/);
  assert.deepEqual(f.steps(), ['verify']);
});

// Opt in on a desktop with cc and Node headers installed beside the standalone Node binary.
// The package uses Node-API and stamps its intended runtime ABI into the compiled dependency.
test(
  'separate compiled dependencies load in Node and a hidden Electron window',
  {
    skip: process.env.ZIPORTAL_TEST_NATIVE_PHASES !== '1' || process.platform === 'win32',
  },
  async (t) => {
    const runStep = `
    const { execFileSync } = require('node:child_process');
    const { bin, abi, headers, desktop } = require('./target.json');
    const dir = 'node_modules/addon/';
    if (step === 'build') {
      const flags = process.platform === 'darwin' ? ['-bundle','-undefined','dynamic_lookup'] : ['-shared','-fPIC'];
      execFileSync('cc', [...flags, '-I', headers, '-DABI=' + abi, dir+'addon.c', '-o', dir+'binding.node']);
    }
    if (step === 'link') fs.writeFileSync(dir+'index.js', "module.exports = require('./binding.node');");
    if (step === 'verify') {
      const args = desktop ? ['--user-data-dir='+process.env.ZIPORTAL_PROFILE_PATH, '--disable-background-networking'] : [];
      execFileSync(bin, [...args, 'load.cjs'], { stdio: 'ignore', timeout: 20000 });
    }
  `;
    const node = fixture(t, runStep),
      electron = fixture(t, runStep),
      mismatch = fixture(t, runStep);
    const tools = runtime.resolve(node.work);
    const headers = join(dirname(tools.node), '../include/node');
    const binary: string = createRequire(import.meta.url)('electron');
    const desktopAbi = Number(
      execFileSync(binary, ['-p', 'process.versions.modules'], {
        cwd: electron.work.path,
        env: { ...scratchEnv(electron.work.profile, tools), ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        timeout: 10_000,
      }),
    );
    const nodeAbi = Number(runtime.environment.toolchain?.split('-abi-')[1]);
    assert.ok(Number.isInteger(nodeAbi) && Number.isInteger(desktopAbi) && desktopAbi !== nodeAbi);
    const cacheDir = join(dirname(node.work.path), 'cache');
    for (const f of [node, electron, mismatch]) {
      dependency(
        f.work,
        `
      #include <node_api.h>
      NAPI_MODULE_INIT() {
        napi_value abi;
        napi_create_int32(env, ABI, &abi);
        return abi;
      }
    `,
      );
      const desktop = f === electron;
      writeFileSync(
        f.file('target.json'),
        JSON.stringify({
          bin: desktop ? binary : tools.node,
          abi: f === node ? nodeAbi : desktopAbi,
          headers,
          desktop,
        }),
      );
      writeFileSync(
        f.file('load.cjs'),
        `
      const fs = require('node:fs');
      const abi = require('addon');
      if (abi !== Number(process.versions.modules)) {
        fs.writeFileSync('mismatch','wrong runtime');
        process.exit(7);
      }
      const record = () => fs.writeFileSync('loaded', String(abi));
      if (!process.versions.electron) record();
      else {
        const { app, BrowserWindow } = require('electron');
        app.setPath('userData', process.env.ZIPORTAL_PROFILE_PATH);
        app.setPath('sessionData', process.env.ZIPORTAL_PROFILE_PATH);
        app.dock?.hide();
        app.whenReady().then(async () => {
          const win = new BrowserWindow({ show: false });
          await win.loadURL('data:text/html,<body>ready</body>');
          if (await win.webContents.executeJavaScript('document.body.textContent') !== 'ready') throw Error();
          record();
          app.exit(0);
        }).catch(() => app.exit(8));
      }
    `,
      );
    }
    const options = { projectId: 'compiled', cacheDir, timeoutMs: 30_000 };
    const results = await Promise.all([node.run(suite, options), electron.run(suite, options)]);
    for (const result of results) assert.equal(result.status, 'passed', result.diagnostics);
    assert.equal(Number(readFileSync(node.file('loaded'))), nodeAbi);
    assert.equal(Number(readFileSync(electron.file('loaded'))), desktopAbi);
    assert.notDeepEqual(
      readFileSync(node.file('node_modules/addon/binding.node')),
      readFileSync(electron.file('node_modules/addon/binding.node')),
    );
    const rejected = await mismatch.run(suite, options);
    assert.equal(rejected.status, 'failed');
    assert.match(rejected.diagnostics!, /execution failed/);
    assert.ok(existsSync(mismatch.file('mismatch')));
    assert.deepEqual(mismatch.steps(), ['build', 'link', 'verify', 'clean']);
    assert.ok(!existsSync(cacheDir));
  },
);
