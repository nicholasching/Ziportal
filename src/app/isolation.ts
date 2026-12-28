import { windowsAvailable, windowsLaunch, type WindowsPolicy } from './windows-isolation.js';
import type { ScriptRuntime } from './runner.js';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { within } from '../storage/files.js';
import type { Isolation } from '../policy/types.js';

const executable = '/usr/bin/sandbox-exec';
type Network = 'offline' | 'loopback' | 'online';
export type Launch = { file: string; args: string[]; windows?: WindowsPolicy };
type Directory = { path: string; profile: string };
const unavailable = 'Required OS isolation is unavailable on this device.';

// Paths are sandbox parameters, never interpolated into the profile language.
// No ambient file reads, keychain services, arbitrary Mach lookups or Unix sockets.
function confined(file: string, args: string[], write: string[], read: string[], network: Network): Launch {
  if (process.platform === 'win32') return { file, args, windows: { read, write, network } };
  const params: string[] = [];
  const dirs = (paths: string[]) =>
    paths
      .map((path) => {
        const key = 'ROOT' + params.length;
        params.push('-D', key + '=' + realpathSync.native(path));
        return '(subpath (param "' + key + '"))';
      })
      .join(' ');
  const rw = dirs(write),
    ro = dirs(read);
  const profile = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork process-exec sysctl-read)',
    '(allow signal (target self))',
    '(allow file-read-metadata)',
    '(allow file-read* (literal "/") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/usr/share") (subpath "/bin") (literal "/dev/random") (literal "/dev/urandom") ' +
      ro +
      ')',
    '(allow file-read* file-write* (literal "/dev/null") ' + rw + ')',
    network === 'loopback'
      ? '(allow network-outbound (remote tcp "localhost:*")) (allow network-bind network-inbound (local tcp "localhost:*"))'
      : network === 'online'
        ? '(allow network-outbound (remote tcp "*:*")) (allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.system.notification_center") (global-name "com.apple.mDNSResponder")) (allow file-read* (subpath "/private/etc") (subpath "/Library/Preferences/SystemConfiguration"))'
        : '',
  ].join('\n');
  return { file: executable, args: [...params, '-p', profile, file, ...args] };
}

let available: boolean | undefined;
export function isolationAvailable(runtime?: () => ScriptRuntime) {
  if (process.platform === 'win32') return windowsAvailable(runtime);
  if (process.platform !== 'darwin') return false;
  if (available !== undefined) return available;
  let temp: string | undefined;
  try {
    temp = mkdtempSync(join(tmpdir(), 'ziportal-isolation-'));
    const allowed = join(temp, 'allowed'),
      denied = join(temp, 'sentinel');
    mkdirSync(allowed);
    writeFileSync(denied, 'denied');
    for (const net of ['offline', 'loopback', 'online'] as const) {
      const probe = confined(
        '/bin/sh',
        [
          '-c',
          '/bin/cat "$1" >/dev/null && exit 1; /bin/sh -c \'echo ok > "$1"\' probe "$2" || exit 1; echo no > "$1" && exit 1; exit 0',
          'probe',
          denied,
          join(allowed, 'ok'),
        ],
        [allowed],
        [],
        net,
      );
      if (spawnSync(probe.file, probe.args, { stdio: 'ignore', env: {}, timeout: 2000 }).status !== 0)
        return (available = false);
    }
    return (available = true);
  } catch {
    return (available = false);
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}

export function executionCommand(
  node: string,
  args: string[],
  work: Directory,
  cli: string,
  policy?: Isolation,
  installation = false,
): Launch {
  if (!policy) return { file: node, args };
  if (
    !isolationAvailable() ||
    policy.filesystem !== 'restricted' ||
    !['online', 'offline'].includes(policy.installation) ||
    !['offline', 'loopback'].includes(policy.runtime)
  )
    throw new Error(unavailable);
  return confined(
    node,
    args,
    [work.path, work.profile],
    [node, dirname(dirname(cli))],
    installation ? policy.installation : policy.runtime,
  );
}

export function previewCommand(
  node: string,
  args: string[],
  work: Directory,
  modules: string,
  network: 'loopback' | 'offline',
): Launch {
  if (!isolationAvailable() || !['loopback', 'offline'].includes(network)) throw new Error(unavailable);
  // A Vite host writes bundled ESM configuration alongside its input in
  // the temporary mirror. The real checkout and dependencies stay read-only.
  const read =
    process.platform === 'win32' && within(work.profile, work.path)
      ? [node, modules]
      : [node, work.path, modules];
  return confined(node, args, [work.profile], read, network);
}

export function spawnLaunch(command: Launch, cwd: string, env: NodeJS.ProcessEnv, kind: 'check' | 'preview') {
  const container = command.windows && windowsLaunch(command.file, command.args, cwd, env, command.windows);
  const { file, args } = container ?? command;
  try {
    const child = spawn(file, args, {
      cwd: container?.cwd ?? cwd,
      env: container?.env ?? env,
      windowsHide: true,
      shell: false,
      detached: kind === 'check' && process.platform !== 'win32',
      stdio:
        kind === 'check'
          ? 'ignore'
          : container
            ? ['pipe', 'pipe', 'ignore']
            : ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    if (container) child.once('close', container.cleanup);
    return child;
  } catch (error) {
    container?.cleanup();
    throw error;
  }
}
