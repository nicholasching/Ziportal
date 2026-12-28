// Stage only Microsoft's standalone process container launcher and its license.
// The SDK's Node bindings and their native dependencies aren't used at runtime.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extract } from 'tar';
import { launcherDigest } from '../dist/src/app/windows-isolation.js';

export async function stageLauncher(cpu) {
  const dir = fileURLToPath(new URL('../dist/mxc/' + cpu, import.meta.url));
  const exe = join(dir, 'wxc-exec.exe');
  const license = join(dir, 'LICENSE.md');
  const verify = () =>
    existsSync(license) &&
    existsSync(exe) &&
    createHash('sha256').update(readFileSync(exe)).digest('hex') === launcherDigest[cpu];
  if (verify()) return dir;
  const cwd = mkdtempSync(join(tmpdir(), 'ziportal-mxc-'));
  try {
    const cli =
      process.env.npm_execpath ??
      (process.platform === 'win32'
        ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
        : undefined);
    const args = ['pack', '@microsoft/mxc-sdk@1.3.0', '--ignore-scripts', '--prefer-offline', '--json'];
    const [pkg] = JSON.parse(
      execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      }),
    );
    const file = join(cwd, pkg.filename);
    if (
      createHash('sha512').update(readFileSync(file)).digest('base64') !==
      'E8JQKWf3D5E82lvrNF6UiCyR5NDjK7jXOokg7zZWWGmDhLTHZJ1K67Xr7XKgpfWimKEn82UJDPPHqca2WWzQ2Q=='
    )
      throw new Error('Unexpected Microsoft MXC release.');
    mkdirSync(dir, { recursive: true });
    await extract({ cwd: dir, file, strip: 3, strict: true }, ['package/bin/' + cpu + '/wxc-exec.exe']);
    await extract({ cwd: dir, file, strip: 1, strict: true }, ['package/LICENSE.md']);
    if (!verify()) throw new Error('Windows isolation launcher is missing or invalid.');
    return dir;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.platform === 'win32' && process.argv[1] === fileURLToPath(import.meta.url))
  await stageLauncher(process.arch);
