// Stage target-native optional dependencies separately from the build host's node_modules.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listPackage } from '@electron/asar';
import { Arch, Platform, build } from 'electron-builder';
import { stageLauncher } from './package-mxc.mjs';
import { exampleFiles } from '../dist/src/desktop/sample.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { arch: { type: 'string' }, dir: { type: 'boolean' } },
});
const [target] = positionals;
const windows = target === 'windows';
const cpu = values.arch ?? (windows ? 'x64' : process.arch);
if (positionals.length !== 1 || !['mac', 'windows'].includes(target) || !['x64', 'arm64'].includes(cpu)) {
  throw new Error('Usage: node scripts/package.mjs mac|windows [--arch=x64|arm64] [--dir]');
}
const os = windows ? 'win32' : 'darwin';
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const config = manifest.build;
const output = resolve(root, config.directories.output);
const nativeSuffix = windows ? `win32-${cpu}-msvc` : `darwin-${cpu}`;
const nativeDependencies = [
  `@rolldown/binding-${nativeSuffix}/rolldown-binding.${nativeSuffix}.node`,
  `lightningcss-${nativeSuffix}/lightningcss.${nativeSuffix}.node`,
];

function installRuntime(stage) {
  for (const file of ['package.json', 'package-lock.json']) cpSync(join(root, file), join(stage, file));
  const args = [
    'ci',
    '--omit=dev',
    '--include=optional',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--prefer-offline',
    `--os=${os}`,
    `--cpu=${cpu}`,
  ];
  const npmCli =
    process.env.npm_execpath ??
    (process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      : null);
  execFileSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, {
    cwd: stage,
    stdio: 'inherit',
    windowsHide: true,
  });
  for (const file of nativeDependencies) {
    if (!existsSync(join(stage, 'node_modules', file)))
      throw new Error(`Target dependency missing from lockfile install: ${file}`);
  }
  // Strip development commands and build settings only after npm validates the original lockfile.
  const { build: _build, scripts, bin, devDependencies, overrides, ...runtime } = manifest;
  writeFileSync(join(stage, 'package.json'), JSON.stringify(runtime));
}

function stageFiles(stage) {
  for (const file of ['native-preview.cjs', 'native-shell.mjs', 'windows-guest.cjs'])
    cpSync(join(root, 'scripts', file), join(stage, 'scripts', file));
  for (const file of exampleFiles) {
    const source = join(root, 'examples', 'atlas', file);
    if (!lstatSync(source).isFile()) throw new Error('Expected a regular example file.');
    cpSync(source, join(stage, 'examples', 'atlas', file));
  }
  const allowed = {
    'dist/src': /\.(?:[cm]?js|json)$/,
    'dist/ui': /\.(?:html|css|js|json|svg|png|webp|woff2?)$/,
    assets: /\.(?:icns|ico|png|svg)$/,
  };
  for (const [folder, extensions] of Object.entries(allowed)) {
    cpSync(join(root, folder), join(stage, folder), {
      recursive: true,
      filter(file) {
        const info = lstatSync(file);
        if (info.isSymbolicLink()) throw new Error(`Unexpected symbolic link in ${folder}`);
        if (basename(file).startsWith('.')) return false;
        return info.isDirectory() || (info.isFile() && extensions.test(file));
      },
    });
  }
}

function verifyArchive({ appOutDir, packager }) {
  const archive = join(packager.getResourcesDir(appOutDir), 'app.asar');
  if (windows && !statSync(join(packager.getResourcesDir(appOutDir), 'mxc', cpu, 'wxc-exec.exe')).size)
    throw new Error('Missing Windows isolation launcher.');
  const entries = new Set(listPackage(archive).map((name) => name.replaceAll('\\', '/').replace(/^\//, '')));
  for (const file of [
    manifest.main,
    'scripts/native-preview.cjs',
    'scripts/native-shell.mjs',
    'scripts/windows-guest.cjs',
    'dist/ui/index.html',
    'node_modules/vite/package.json',
    ...exampleFiles.map((f) => 'examples/atlas/' + f),
  ]) {
    if (!entries.has(file)) throw new Error(`Packaged application is missing ${file}`);
  }
  for (const dependency of nativeDependencies) {
    const file = 'node_modules/' + dependency;
    if (!entries.has(file) || !statSync(join(archive + '.unpacked', file)).size) {
      throw new Error(`Packaged application is missing native code for ${dependency}`);
    }
  }
  console.log(`Verified ${os} ${cpu} desktop archive and native preview dependencies.`);
}

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  writeFileSync(file + '.sha256', `${hash.digest('hex')}  ${basename(file)}\n`);
}

const stage = mkdtempSync(join(tmpdir(), 'ziportal-build-'));
try {
  stageFiles(stage);
  installRuntime(stage);
  const platform = windows ? Platform.WINDOWS : Platform.MAC;
  const format = values.dir ? 'dir' : windows ? 'nsis' : 'zip';
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  const artifacts = await build({
    projectDir: stage,
    targets: platform.createTarget(format, Arch[cpu]),
    publish: 'never',
    config: {
      ...config,
      ...(windows && {
        extraResources: [
          { from: await stageLauncher(cpu), to: 'mxc/' + cpu, filter: ['wxc-exec.exe', 'LICENSE.md'] },
        ],
      }),
      directories: { ...config.directories, output },
      artifactName: `${config.productName}-${manifest.version}-${target}-${cpu}.\${ext}`,
      electronVersion: manifest.devDependencies.electron,
      npmRebuild: false,
      asarUnpack: ['**/*.node'],
      afterPack: verifyArchive,
      mac: { ...config.mac, identity: null, notarize: false },
      win: { ...config.win, signExecutable: false },
      nsis: { ...config.nsis, allowElevation: false, packElevateHelper: false },
      // The legacy compiler is Intel-only on macOS. This bundle includes an Apple Silicon compiler.
      toolsets: { nsis: '1.2.1' },
    },
  });
  if (!values.dir) {
    const file = artifacts.find((path) => path.endsWith(windows ? '.exe' : '.zip'));
    if (!file) throw new Error('Expected package artifact was not produced');
    await checksum(file);
    console.log(`Unsigned local build: ${file}`);
  }
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
