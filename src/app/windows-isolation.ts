import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ScriptRuntime } from './runner.js';

// Microsoft MXC 1.3.0. Never search the user's PATH or a project for a policy launcher.
export const launcherDigest: Partial<Record<string, string>> = {
  x64: '99d697f3a29b16432ed6e53b339302acb554cf7750526a9815416e4311bc1bb5',
  arm64: '328cc9bc9513a4091b0c35c630f698dd021804693589179646d6fe8d5730c912',
};
const unavailable = 'Required OS isolation is unavailable on this device.';
export type WindowsPolicy = {
  write: string[];
  read: string[];
  network: 'offline' | 'loopback' | 'online';
};

function clean(folder: string) {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* A scanner may still have a handle to the private request. */
  }
}

function launcher() {
  const base = fileURLToPath(new URL('../../', import.meta.url));
  const dir = dirname(base).endsWith('.asar') ? dirname(dirname(base)) : base;
  const file = join(dir, 'mxc', process.arch, 'wxc-exec.exe');
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== launcherDigest[process.arch])
    throw new Error(unavailable);
  return file;
}

// CreateProcess takes a single command line. Quote every argument including empty strings,
// doubling backslashes before literal quotes and before each closing quote.
function quote(arg: string) {
  if (arg.includes('\0')) throw new Error(unavailable);
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}
export function windowsRequest(
  node: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  policy: WindowsPolicy,
) {
  return {
    version: '1.0.0',
    containment: 'processcontainer',
    process: {
      commandLine: [node, ...args].map(quote).join(' '),
      cwd,
      timeout: 0,
      inheritDefaultEnv: false,
      env: Object.entries(env)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => key + '=' + value),
    },
    filesystem: { readwritePaths: policy.write, readonlyPaths: policy.read },
    network: {
      egress: { default: policy.network === 'online' ? 'allow' : 'deny' },
      ingress: { default: 'deny', hostLoopback: policy.network === 'loopback' ? 'allow' : 'deny' },
    },
    ui: { disable: false, clipboard: 'none', injection: false },
  };
}

function grant(path: string) {
  // A previous stage may have replaced a scratch directory with a junction.
  if (
    !/^[A-Za-z]:[\\/]/.test(path) ||
    win32.parse(path).root === path ||
    relative(path, realpathSync.native(path)) !== ''
  )
    throw new Error(unavailable);
  return path;
}

export function windowsLaunch(
  node: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  policy: WindowsPolicy,
) {
  const file = launcher();
  const request = windowsRequest(node, args, grant(cwd), env, {
    ...policy,
    write: policy.write.map(grant),
    read: policy.read.map(grant),
  });
  // Keep the request outside all grants. MXC starts in its trusted directory with
  // the system PATH. Only the explicit scratch environment crosses the boundary.
  const root = process.env.SystemRoot!;
  const host: NodeJS.ProcessEnv = { PATH: join(root, 'System32') + ';' + root };
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'LOCALAPPDATA',
    'USERPROFILE',
    'APPDATA',
    'SystemDrive',
  ])
    if (process.env[key]) host[key] = process.env[key];
  const temp = mkdtempSync(join(tmpdir(), 'ziportal-policy-'));
  const path = join(temp, 'request.json');
  const cleanup = () => clean(temp);
  try {
    writeFileSync(path, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
    return { file, args: [path], cwd: dirname(file), env: host, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

let supported: boolean | undefined;
export function windowsAvailable(runtime?: () => ScriptRuntime) {
  if (supported !== undefined) return supported;
  let temp: string | undefined;
  try {
    temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'ziportal probe-')));
    const profile = join(temp, 'allowed'),
      path = join(temp, 'readonly'),
      secret = join(temp, 'private');
    mkdirSync(profile);
    mkdirSync(path);
    writeFileSync(secret, 'private');
    const node = runtime ? runtime().resolve({ path, profile }).node : process.execPath;
    const script = join(path, 'probe.cjs');
    const env = {
      SystemRoot: process.env.SystemRoot,
      LOCALAPPDATA: profile,
      USERPROFILE: profile,
      TEMP: profile,
      TMP: profile,
      PATH: dirname(node) + ';' + join(process.env.SystemRoot!, 'System32'),
    };
    // Check the actual nested process rather than trusting an OS version, an
    // installed executable or a successful exit from the container launcher.
    writeFileSync(
      script,
      [
        'const fs=require("node:fs"), assert=require("node:assert/strict");',
        'if(process.argv[2]!=="child"){require("node:child_process").execFileSync(process.execPath,[__filename,"child"]);process.exit(0)}',
        'const secret=' + JSON.stringify(secret) + ';',
        'assert.throws(()=>fs.readFileSync(secret),/EPERM|EACCES/);',
        'assert.throws(()=>fs.writeFileSync(secret,"no"),/EPERM|EACCES/);',
        'assert.throws(()=>fs.writeFileSync("no","no"),/EPERM|EACCES/);',
        'fs.writeFileSync(' + JSON.stringify(join(profile, 'ok')) + ',"ok");',
      ].join('\n'),
    );
    const command = windowsLaunch(node, [script], path, env, {
      write: [profile],
      read: [node, path],
      network: 'offline',
    });
    try {
      const result = spawnSync(command.file, command.args, {
        env: command.env,
        cwd: command.cwd,
        windowsHide: true,
        timeout: 5000,
        stdio: 'ignore',
      });
      return (supported =
        result.status === 0 &&
        readFileSync(join(profile, 'ok'), 'utf8') === 'ok' &&
        readFileSync(secret, 'utf8') === 'private');
    } finally {
      command.cleanup();
    }
  } catch {
    return (supported = false);
  } finally {
    if (temp) clean(temp);
  }
}
