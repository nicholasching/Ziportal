// Build a self-contained archive for the selected platform. Install only the runtime tree
// resolved by this checkout's lockfile. Neither packing nor installing needs lifecycle hooks.
import { stageLauncher } from './package-mxc.mjs';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { os: { type: 'string' }, cpu: { type: 'string' } } });
const os = values.os ?? process.platform;
const cpu = values.cpu ?? process.arch;
if (!['darwin', 'win32', 'linux'].includes(os) || !['arm64', 'x64'].includes(cpu))
  throw new Error('Unsupported target.');
const native = os === process.platform && cpu === process.arch;
const targetOptions = ['--os=' + os, '--cpu=' + cpu];
const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'release');
const staging = mkdtempSync(join(tmpdir(), 'ziportal-cli-'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const npmCli =
  process.env.npm_execpath ??
  (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    : undefined);
const npm = (args, options = {}) =>
  execFileSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, {
    cwd: staging,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    ...options,
  });
try {
  mkdirSync(output, { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) cpSync(join(root, file), join(staging, file));
  npm([
    'ci',
    '--ignore-scripts',
    '--omit=dev',
    '--include=optional',
    '--no-fund',
    '--no-audit',
    '--prefer-offline',
    ...targetOptions,
  ]);
  const { name, description, version, engines, bin, dependencies, type } = pkg;
  const manifest = {
    name,
    version,
    description,
    private: true,
    engines,
    bin,
    dependencies,
    type,
    files: ['dist/src', 'scripts/native-preview.cjs'],
    bundleDependencies: Object.keys(dependencies),
    os: [os],
    cpu: [cpu],
  };
  if (os === 'win32') {
    for (const name of ['wxc-exec.exe', 'LICENSE.md']) {
      const path = 'dist/mxc/' + cpu + '/' + name;
      manifest.files.push(path);
      cpSync(join(await stageLauncher(cpu), name), join(staging, path));
    }
  }
  writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest, null, 2));
  cpSync(join(root, 'scripts/native-preview.cjs'), join(staging, 'scripts/native-preview.cjs'));
  const dist = join(root, 'dist', 'src');
  cpSync(dist, join(staging, 'dist/src'), {
    recursive: true,
    filter: (file) => {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('Symlinks are not permitted in compiled output.');
      if (stat.isDirectory()) return !['desktop', 'ui'].includes(basename(file));
      return stat.isFile() && file.endsWith('.js');
    },
  });
  chmodSync(join(staging, bin.ziportal), 0o755);
  const [packed] = JSON.parse(npm(['pack', '--ignore-scripts', '--json']));
  if (
    (os === 'win32' && !packed.files.some((f) => f.path === 'dist/mxc/' + cpu + '/wxc-exec.exe')) ||
    !packed.files.some((f) => f.path === bin.ziportal) ||
    !Object.keys(dependencies).every((d) => packed.bundled.includes(d))
  )
    throw new Error('CLI bundle is missing an entry point or a runtime dependency.');
  const target = join(output, 'ziportal-' + version + '-cli-' + os + '-' + cpu + '.tgz');
  const tarball = join(staging, packed.filename);
  const entries = new Set(packed.files.map((file) => file.path));
  if (os !== 'linux') {
    const platform = os + '-' + cpu + (os === 'win32' ? '-msvc' : '');
    for (const module of [
      '@rolldown/binding-' + platform + '/rolldown-binding.' + platform + '.node',
      'lightningcss-' + platform + '/lightningcss.' + platform + '.node',
    ]) {
      if (!entries.has('node_modules/' + module)) throw new Error('Missing CLI native dependency ' + module);
    }
  }
  if (native) {
    const prefix = join(staging, 'verification');
    npm(['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--prefix', prefix, tarball]);
    const installed = join(prefix, 'node_modules', name);
    if (!existsSync(installed)) throw new Error('Local CLI install failed.');
    const smoke = execFileSync(process.execPath, [join(installed, bin.ziportal), '--version'], {
      cwd: prefix,
      encoding: 'utf8',
    });
    if (smoke.trim() !== version) throw new Error('CLI version did not match the archive.');
    execFileSync(process.execPath, [join(root, 'scripts/demo.mjs')], {
      cwd: prefix,
      encoding: 'utf8',
      env: { ...process.env, ZIPORTAL_CLI: join(installed, bin.ziportal) },
      timeout: 60000,
    });
  }
  renameSync(tarball, target);
  writeFileSync(
    target + '.sha256',
    createHash('sha256').update(readFileSync(target)).digest('hex') + '  ' + basename(target) + '\n',
  );
  console.log(
    (native
      ? 'Verified CLI workflow from offline installation: '
      : 'Inspected cross-built CLI without executing it: ') + target,
  );
} finally {
  rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
}
