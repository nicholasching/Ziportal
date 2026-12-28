import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { within } from '../storage/files.js';

type Comparison = { against: string; ahead: number; behind: number };

export type GitStatus =
  | { state: 'unmanaged' | 'not-git' | 'unavailable' | 'loading' }
  | {
      state: 'git';
      branch?: string;
      detached: boolean;
      commit?: string;
      /** Opaque fingerprints from HEAD back through an unbroken linear history. */
      recent?: string[];
      /** Difference from one paired checkout, independent of our upstream. */
      comparison?: Comparison;
      staged: number;
      modified: number;
      untracked: number;
      conflicts: number;
      upstream?: string;
      ahead?: number;
      behind?: number;
      remote?: string;
      github?: string;
    };

// Git for Windows translates /dev/null itself. Node's Win32 device path is
// rejected as an invalid config file before Git can inspect the checkout.
const gitNull = '/dev/null';
const historyLimit = 17;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const run = promisify(execFile);
interface Reading {
  status?: GitStatus;
  failure?: string;
  expires: number;
  result: Promise<GitStatus>;
}

const cache = new Map<string, Reading>();
const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 0x7fffffff;

function safeRef(ref: unknown): ref is string {
  return (
    typeof ref === 'string' &&
    ref.length <= 160 &&
    /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}._+#/-]*$/u.test(ref) &&
    !/\.\.|\/\.|\/\/|[./]$|(?:^|\/)(?:gh[pousr]_|github_pat_|glpat-)/i.test(ref)
  );
}

// A display identity has no userinfo, port, URL suffix, local path or arbitrary link.
function identity(value: unknown) {
  if (typeof value !== 'string' || value.length > 280) return;
  const [host, owner, repo, ...rest] = value.split('/');
  if (
    rest.length ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ||
    !owner ||
    !repo ||
    ![owner, repo].every((name) => /^[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(name) && safeRef(name))
  )
    return;
  if (host === 'github.com') {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner)) return;
    return { remote: value, github: owner + '/' + repo };
  }
  return { remote: value };
}

function remoteIdentity(url: string) {
  if (url.length > 2048 || /[\s\\]/.test(url)) return;
  const match =
    /^(?:https?|ssh|git):\/\/(?:[^@/?#]+@)?([a-z0-9.-]+)(?::\d{1,5})?\/([^?#]+)/i.exec(url) ??
    /^(?:[\w.-]+@)?([a-z0-9.-]+):([^?#]+)/i.exec(url);
  if (match)
    return identity(match[1].toLowerCase() + '/' + match[2].replace(/\/$/, '').replace(/\.git$/, ''));
}

/** Rebuild the allowlisted shape at both ends of a device connection. */
export function sanitizeGitStatus(value: unknown): GitStatus {
  const v = value as Record<string, unknown> | null;
  if (v?.state === 'not-git' || v?.state === 'unmanaged' || v?.state === 'loading') return { state: v.state };
  if (
    v?.state !== 'git' ||
    typeof v.detached !== 'boolean' ||
    !count(v.staged) ||
    !count(v.modified) ||
    !count(v.untracked) ||
    !count(v.conflicts)
  )
    return { state: 'unavailable' };
  const status: GitStatus = {
    state: 'git',
    detached: v.detached,
    staged: v.staged,
    modified: v.modified,
    untracked: v.untracked,
    conflicts: v.conflicts,
    ...identity(v.remote),
  };
  if (typeof v.commit === 'string' && /^[a-f0-9]{8}$/.test(v.commit)) status.commit = v.commit;
  const recent = v.recent;
  if (
    status.commit &&
    Array.isArray(recent) &&
    recent.length > 0 &&
    recent.length <= historyLimit &&
    Array.from(recent).every((s) => typeof s === 'string' && /^[a-f0-9]{24}$/.test(s)) &&
    new Set(recent).size === recent.length
  )
    status.recent = [...recent];
  const diff = v.comparison as Partial<Comparison> | undefined;
  if (
    status.recent &&
    typeof diff?.against === 'string' &&
    /^[a-f0-9]{24}$/.test(diff.against) &&
    diff.against !== status.recent[0] &&
    count(diff.ahead) &&
    count(diff.behind) &&
    diff.ahead + diff.behind > 0
  )
    status.comparison = { against: diff.against, ahead: diff.ahead, behind: diff.behind };
  if (!v.detached && safeRef(v.branch)) {
    status.branch = v.branch;
    if (safeRef(v.upstream)) {
      status.upstream = v.upstream;
      if (count(v.ahead) && count(v.behind)) {
        status.ahead = v.ahead;
        status.behind = v.behind;
      }
    }
  }
  return status;
}

const tag = (oid: string) =>
  createHash('sha256')
    .update('ziportal.git.v1:' + oid)
    .digest('hex')
    .slice(0, 24);

// Walk from the exact observed tip, even if HEAD moves while we read it. Stop at
// merges and shallow boundaries rather than inferring a distance through them.
async function recentCommits(head: string, git: (...args: string[]) => Promise<string[]>) {
  const recent = [tag(head)];
  const [log] = await git('rev-list', '--parents', '--max-count=' + historyLimit, head, '--').catch(() => [
    '',
  ]);
  let expected = head;
  for (const row of log.trim().split(/\r?\n/)) {
    const [id, parent, merge] = row.split(' ');
    if (id !== expected || merge || !objectId.test(parent) || recent.length === historyLimit) break;
    recent.push(tag(parent));
    expected = parent;
  }
  return recent;
}

async function checkoutRoot(path: string) {
  if (!isAbsolute(path) || !(await lstat(path)).isDirectory()) throw new Error('Missing checkout.');
  for (let dir = path; ; dir = dirname(dir)) {
    try {
      const entry = await lstat(join(dir, '.git'));
      if (!entry.isFile() && !entry.isDirectory()) throw new Error('Unsupported Git directory.');
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dirname(dir) === dir) return;
  }
}

function gitReader(checkout: string, root: string) {
  // Never inherit another checkout's Git variables or run Git from the project directory.
  const { PATH, SystemRoot, WINDIR, ProgramFiles, LOCALAPPDATA } = process.env;
  const bins = (PATH ?? '')
    .split(delimiter)
    .filter((path) => isAbsolute(path) && !within(root, path) && !/[\\/]\.bin$/i.test(path));
  if (process.platform === 'win32') {
    if (ProgramFiles) bins.push(join(ProgramFiles, 'Git', 'cmd'));
    if (LOCALAPPDATA) bins.push(join(LOCALAPPDATA, 'Programs', 'Git', 'cmd'));
  }
  const git = async (...args: string[]) => {
    const { stdout } = await run(
      'git',
      [
        '--no-optional-locks',
        '-C',
        checkout,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=' + gitNull,
        '-c',
        'maintenance.auto=false',
        '-c',
        'diff.renameLimit=100',
        ...args,
      ],
      {
        cwd: dirname(process.execPath),
        windowsHide: true,
        timeout: 1800,
        killSignal: 'SIGKILL',
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
        env: {
          PATH: bins.join(delimiter),
          SystemRoot,
          WINDIR,
          LC_ALL: 'C',
          GIT_CONFIG_GLOBAL: gitNull,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: '',
          GIT_NO_LAZY_FETCH: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
        },
      },
    );
    return stdout.split('\0');
  };
  return git;
}

async function inspect(checkout: string): Promise<GitStatus> {
  const root = await checkoutRoot(checkout);
  if (!root) return { state: 'not-git' };
  const git = gitReader(checkout, root);
  const config = await git(
    'config',
    '--null',
    '--get-regexp',
    '^(core[.]fsmonitor|filter[.].*|branch[.].*[.]remote|remote[.].*[.]url)$',
  );
  const remotes = new Map<string, string>();
  const tracking = new Map<string, string>();
  for (const line of config) {
    const i = line.indexOf('\n');
    const key = line.slice(0, i);
    const value = line.slice(i + 1);
    // Status may run clean/process filters even when every Git lock is disabled.
    if (key.startsWith('filter.') && value && /\.(?:clean|process)$/.test(key))
      return { state: 'unavailable' };
    if (key.startsWith('branch.')) tracking.set(key.slice(7, -7), value);
    if (key.startsWith('remote.') && !remotes.has(key.slice(7, -4))) remotes.set(key.slice(7, -4), value);
  }
  const records = await git(
    'status',
    '--porcelain=v2',
    '--branch',
    '--ahead-behind',
    '--renames',
    '--ignore-submodules=all',
    '--untracked-files=all',
    '-z',
    '--',
    '.',
  );
  const status: GitStatus = {
    state: 'git',
    staged: 0,
    modified: 0,
    untracked: 0,
    conflicts: 0,
    detached: false,
  };
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.startsWith('# branch.head ')) {
      const name = line.slice(14);
      if (name === '(detached)') status.detached = true;
      else status.branch = name;
    } else if (line.startsWith('# branch.oid ')) {
      const head = line.slice(13);
      if (objectId.test(head)) {
        status.commit = head.slice(0, 8);
        status.recent = await recentCommits(head, git);
      }
    } else if (line.startsWith('# branch.upstream ')) status.upstream = line.slice(18);
    else if (line.startsWith('# branch.ab ')) {
      const ab = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
      if (ab) [status.ahead, status.behind] = [Number(ab[1]), Number(ab[2])];
    } else if (line.startsWith('? ')) status.untracked++;
    else if (line.startsWith('u ')) status.conflicts++;
    else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      if (line[2] !== '.') status.staged++;
      if (line[3] !== '.') status.modified++;
      if (line[0] === '2') i++; // Skip the original name in a NUL-delimited rename.
    }
  }
  const remote =
    tracking.get(status.branch ?? '') ?? (remotes.has('origin') ? 'origin' : remotes.keys().next().value);
  return sanitizeGitStatus({ ...status, ...remoteIdentity(remotes.get(remote ?? '') ?? '') });
}

// Git's stderr can contain file names and private remote URLs. Only expose fixed messages locally.
function readFailure(error: NodeJS.ErrnoException & { killed?: boolean }) {
  if (error.code === 'ENOENT' && error.syscall?.startsWith('spawn'))
    return 'Git was not found. Check the Git installation and reopen Ziportal.';
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return 'The Git status report is too large. Check for generated or untracked files.';
  if (error.killed) return 'Git took too long to read this checkout. Try again when the disk is idle.';
  return 'Git could not read this checkout. Check folder access and local Git configuration.';
}

/** Coalesce manager, panel and network reads. Never cache file lists or raw Git output. */
function reading(checkout: string): Reading {
  const hit = cache.get(checkout);
  if (hit && hit.expires > Date.now()) return hit;
  cache.delete(checkout);
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  const entry: Reading = {
    status: hit?.status,
    expires: Infinity,
    result: inspect(checkout)
      .catch((error): GitStatus => {
        entry.failure = readFailure(error);
        return { state: 'unavailable' };
      })
      .then((status) => {
        entry.status = status;
        entry.expires = Date.now() + 5000;
        return status;
      }),
  };
  cache.set(checkout, entry);
  return entry;
}

export function gitStatus(checkout?: string): Promise<GitStatus> {
  return checkout ? reading(checkout).result : Promise.resolve({ state: 'unmanaged' });
}

/** A manual retry must see a newly selected folder even after a failed read. */
export async function requireGitCheckout(checkout: string) {
  const previous = cache.get(checkout);
  if (previous && previous.expires !== Infinity) cache.delete(checkout);
  const entry = reading(checkout);
  const status = await entry.result;
  if (status.state === 'git') return;
  if (status.state === 'not-git')
    throw new Error('No Git checkout found. Choose a folder inside a Git repository.');
  throw new Error(entry.failure ?? 'This repository uses a Git filter that Ziportal cannot safely run.');
}

/** Start any due refresh without delaying a desktop request or a heartbeat. */
export function peekGitStatus(checkout?: string): GitStatus {
  if (!checkout) return { state: 'unmanaged' };
  return reading(checkout).status ?? { state: 'loading' };
}

// A trusted peer can lack our newer tip. Either side that has both commits can
// provide the exact counts. Resolve only sanitized short IDs and verify both
// fingerprints before using full object IDs in Git revision expressions.
type Repo = Extract<GitStatus, { state: 'git' }>;
export async function compareGitTips(
  checkout: string,
  local: Repo,
  peer: Repo,
): Promise<Comparison | undefined> {
  const root = await checkoutRoot(checkout);
  if (!root) return;
  const git = gitReader(checkout, root);
  const resolveTip = async (repo: Repo) => {
    if (!repo.commit || !/^[a-f0-9]{8}$/.test(repo.commit)) return;
    const [out] = await git('rev-parse', '--verify', '--end-of-options', repo.commit + '^{commit}');
    const oid = out.trim();
    if (objectId.test(oid) && oid.startsWith(repo.commit) && tag(oid) === repo.recent?.[0]) return oid;
  };
  const [left, right, shallow] = await Promise.all([
    resolveTip(local),
    resolveTip(peer),
    git('rev-parse', '--is-shallow-repository'),
  ]);
  if (!left || !right || left === right || shallow[0].trim() !== 'false') return;
  const [base] = await git('merge-base', left, right);
  if (!objectId.test(base.trim())) return;
  const [out] = await git('rev-list', '--left-right', '--count', left + '...' + right, '--');
  const [ahead, behind] = out.trim().split(/\s+/).map(Number);
  if (count(ahead) && count(behind)) return { against: tag(right), ahead, behind };
}

const comparisons = new Map<string, { expires: number; result?: Comparison }>();
export function peekComparison(checkout: string | undefined, local: GitStatus, peer?: GitStatus) {
  if (
    !checkout ||
    local.state !== 'git' ||
    peer?.state !== 'git' ||
    !local.recent ||
    !peer.recent ||
    local.recent.some((id) => peer.recent!.includes(id))
  )
    return;
  const key = JSON.stringify([checkout, local.recent[0], peer.recent[0]]);
  const hit = comparisons.get(key);
  if (hit && hit.expires > Date.now()) return hit.result;
  comparisons.delete(key);
  if (comparisons.size >= 64) comparisons.delete(comparisons.keys().next().value!);
  const entry: { expires: number; result?: Comparison } = { expires: Infinity };
  comparisons.set(key, entry);
  void compareGitTips(checkout, local, peer)
    .catch(() => undefined)
    .then((result) => {
      entry.result = result;
      // A fetch can make a missing peer commit available without moving HEAD.
      entry.expires = Date.now() + (result ? 300_000 : 30_000);
    });
}
