import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Isolation } from '../policy/types.js';

const executable = '/usr/bin/sandbox-exec';
type Network = 'offline' | 'loopback' | 'online';
type Directory = { path: string; profile: string };
const unavailable = 'Required OS isolation is unavailable on this device.';

// Paths are sandbox parameters, never interpolated into the profile language.
// No ambient file reads, keychain services, arbitrary Mach lookups or Unix sockets.
function confined(file: string, args: string[], write: string[], read: string[], network: Network) {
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
export function isolationAvailable() {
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
) {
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
) {
  if (!isolationAvailable() || !['loopback', 'offline'].includes(network)) throw new Error(unavailable);
  return confined(node, args, [work.profile], [node, work.path, modules], network);
}
