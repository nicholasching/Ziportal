import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { limits } from '../policy/execution.js';
import { scriptDigest, scriptName, validateSuite } from '../policy/recipe.js';
import type { Isolation, Suite } from '../policy/types.js';
import { hostEnvironment, type Environment, type Outcome } from '../queue/index.js';
import { identifier } from '../queue/validation.js';
import { canonicalDir, overlaps, privateDir, readRegular, within } from '../storage/files.js';
import { checkIdentifier, checkPath, sha256 } from '../storage/manifest.js';
import { executionCommand } from './isolation.js';

export interface Scratch {
  path: string;
  profile: string;
}

type Phase = 'installation' | 'preparation' | 'execution' | 'cleanup';

export interface RunnerOptions {
  /** Reuse is opt-in, scoped to one project, and bypassed completely for clean verification. */
  cacheDir?: string;
  projectId?: string;
  clean?: boolean;
  /** Internal phase override for accelerated tests. The overall deadline still applies. */
  timeoutMs?: number;
  runtime?: ScriptRuntime;
  beforeRun?: () => void;
  onPreparation?: (source: 'none' | 'installed' | 'reused') => void;
  onPhase?: (phase: Phase, limitMs: number) => void;
}

const windows = process.platform === 'win32';
const modules = 'node_modules';
const packageFile = 'package.json';
const lockFile = 'package-lock.json';
const timeout = 15 * 60_000;

class RunnerError extends Error {}
function requireCondition(value: unknown, message: string): asserts value {
  if (!value) throw new RunnerError(message);
}

function isolated(work: Scratch, prepared = false): Scratch {
  requireCondition(
    lstatSync(work.path).isDirectory() && lstatSync(work.profile).isDirectory(),
    'A disposable workspace and profile are required.',
  );
  const path = canonicalDir(work.path),
    profile = canonicalDir(work.profile);
  requireCondition(!overlaps(path, profile), 'Use a separate scratch profile.');
  if (prepared) {
    const installed = lstatSync(join(path, modules), { throwIfNoEntry: false });
    requireCondition(!installed || installed.isDirectory(), 'Invalid staged dependencies.');
  }
  for (const entry of ['.npmrc', '.git', 'npm-shrinkwrap.json', ...(prepared ? [] : [modules])]) {
    requireCondition(
      !lstatSync(join(path, entry), { throwIfNoEntry: false }),
      'Expected clean scratch source without Git, npm configuration, shrinkwrap or installed dependencies.',
    );
  }
  return { path, profile };
}

/** A single selection pins scheduling, dependency preparation and execution to the same installation. */
interface Runtime {
  node: string;
  cli: string;
  path: string;
  fingerprint: string;
  assertCurrent(): void;
}

export interface ScriptRuntime {
  environment: Environment;
  fingerprint: string;
  /** Candidate search path for capability probes, without project or npm shims. */
  path?: string;
  issue?: string;
  resolve(work: Scratch): Runtime;
}

interface Discovery {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** null represents an Electron host, which must use a separate Node installation. */
  executable?: string | null;
  exclude?: string[];
}

const executableName = windows ? 'node.exe' : 'node';
const versionPattern = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i;

function external(file: string, exclude: string[]): boolean {
  return (
    isAbsolute(file) &&
    !/(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/i.test(file) &&
    !exclude.some((root) => within(root, file))
  );
}

function* installations(root: string, pattern: RegExp): Generator<string> {
  if (!isAbsolute(root)) return;
  try {
    const items = readdirSync(root).filter((item) => pattern.test(item));
    for (const name of items.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      yield join(root, name, windows ? '' : 'bin');
    }
  } catch {
    /* missing installation or inaccessible root */
  }
}

/** Finder usually starts with a minimal PATH. Inspect known installation layouts without running a login shell. */
function* fallbackBins(env: NodeJS.ProcessEnv, home: string): Generator<string> {
  if (windows) {
    if (env.NVM_SYMLINK) yield env.NVM_SYMLINK;
    if (env.ProgramFiles) yield join(env.ProgramFiles, 'nodejs');
    if (env.LOCALAPPDATA) yield join(env.LOCALAPPDATA, 'Programs/nodejs');
    if (env.NVM_HOME) yield* installations(env.NVM_HOME, /^v\d+\.\d+\.\d+$/);
  } else {
    const nvm = env.NVM_DIR || join(home, '.nvm');
    yield* installations(join(nvm, 'versions/node'), /^v\d+\.\d+\.\d+$/);
    if (process.platform === 'darwin') {
      for (const prefix of ['/opt/homebrew', '/usr/local']) {
        yield join(prefix, 'bin');
        yield* installations(join(prefix, 'opt'), /^node@\d+$/);
      }
    } else {
      yield '/usr/local/bin';
      yield '/usr/bin';
    }
  }
  const volta =
    env.VOLTA_HOME || (windows && env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Volta') : join(home, '.volta'));
  yield* installations(join(volta, 'tools/image/node'), /^\d+\.\d+\.\d+$/);
}

function probe(node: string, env: NodeJS.ProcessEnv) {
  const result = execFileSync(
    node,
    [
      '-p',
      'JSON.stringify({arch:process.arch,node:process.versions.node,abi:process.versions.modules,' +
        'platform:process.platform,path:process.execPath,electron:process.versions.electron})',
    ],
    {
      cwd: dirname(node),
      timeout: 3000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16_384,
      env: { PATH: dirname(node), SystemRoot: env.SystemRoot, WINDIR: env.WINDIR },
    },
  );
  const data = JSON.parse(result);
  requireCondition(
    !data.electron &&
      data.platform === process.platform &&
      realpathSync(data.path) === node &&
      typeof data.arch === 'string' &&
      /^[a-z0-9_]+$/.test(data.arch) &&
      typeof data.node === 'string' &&
      versionPattern.test(data.node) &&
      typeof data.abi === 'string' &&
      /^\d+$/.test(data.abi),
    'Unsupported Node executable.',
  );
  return { arch: String(data.arch), node: String(data.node), abi: String(data.abi) };
}

function installation(
  candidate: string,
  bins: string[],
  env: NodeJS.ProcessEnv,
  exclude: string[],
): ScriptRuntime | undefined {
  if (!external(candidate, exclude) || !existsSync(candidate)) return;
  const node = realpathSync(candidate);
  if (
    basename(node).toLowerCase() !== executableName ||
    !external(node, exclude) ||
    (process.versions.electron && node === process.execPath)
  )
    return;
  const directories = [...new Set([dirname(node), dirname(candidate), ...bins])].filter((bin) =>
    external(bin, exclude),
  );
  const scripts = [
    join(dirname(node), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(node), '../lib/node_modules/npm/bin/npm-cli.js'),
    ...[dirname(node), dirname(candidate)].map((folder) =>
      join(folder, windows ? 'node_modules/npm/bin/npm-cli.js' : 'npm'),
    ),
  ];
  for (const script of scripts) {
    if (!external(script, exclude) || !existsSync(script)) continue;
    const cli = realpathSync(script);
    if (basename(cli) !== 'npm-cli.js' || !external(cli, exclude)) continue;
    const metadata = realpathSync(resolve(dirname(cli), '../package.json'));
    if (!external(metadata, exclude)) continue;
    const { name, version } = JSON.parse(readFileSync(metadata, 'utf8'));
    if (
      name !== 'npm' ||
      typeof version !== 'string' ||
      !versionPattern.test(version) ||
      Number(version.split('.')[0]) < 7
    )
      continue;
    const environment = hostEnvironment({ ...probe(node, env), npm: version });
    const fingerprintOf = () =>
      sha256(
        JSON.stringify([
          environment,
          ...[node, cli, metadata].map((file) => {
            const stat = lstatSync(file);
            requireCondition(stat.isFile(), 'Invalid Node or npm installation.');
            return [file, stat.dev, stat.ino, stat.size, stat.mtimeMs];
          }),
        ]),
      );
    const fingerprint = fingerprintOf();
    const selected: ScriptRuntime = {
      environment,
      fingerprint,
      get issue() {
        try {
          if (fingerprintOf() === fingerprint) return;
        } catch {
          /* removed or replaced */
        }
        return 'Node or npm changed. Restart the companion before running approved scripts.';
      },
      resolve(work) {
        const issue = this.issue;
        if (issue) throw new RunnerError(issue);
        const outside = (file: string) => external(file, [work.path, work.profile]);
        requireCondition(outside(node) && outside(cli), 'Use an external Node installation.');
        return {
          node,
          cli,
          fingerprint,
          path: directories.filter(outside).join(delimiter),
          assertCurrent: () => {
            const issue = this.issue;
            if (issue) throw new RunnerError(issue);
          },
        };
      },
    };
    // Capability probes run locally. Never serialize a personal search path into worker diagnostics.
    return Object.defineProperty(selected, 'path', { value: directories.join(delimiter) });
  }
}

export function scriptRuntime(options: Discovery = {}): ScriptRuntime {
  const env = options.env ?? process.env;
  const exclude = options.exclude ?? [];
  const bins = (env.PATH ?? '').split(delimiter).filter((bin) => external(bin, exclude));
  const host =
    options.executable === undefined
      ? process.versions.electron
        ? null
        : process.execPath
      : options.executable;
  const explicit = env.ZIPORTAL_NODE;
  const find = (candidate: string) => {
    try {
      return installation(candidate, bins, env, exclude);
    } catch {
      return undefined;
    } // never include host paths or command output in worker diagnostics
  };
  if (explicit !== undefined || host) {
    const runtime = find(explicit ?? host!);
    if (runtime) return runtime;
  } else {
    const seen = new Set<string>();
    for (const dirs of [bins, fallbackBins(env, options.home ?? homedir())]) {
      for (const dir of dirs) {
        if (seen.has(dir)) continue;
        seen.add(dir);
        const runtime = find(join(dir, executableName));
        if (runtime) return runtime;
      }
    }
  }
  const issue =
    explicit !== undefined
      ? 'ZIPORTAL_NODE must point to an absolute Node executable with npm. Correct it and restart the companion.'
      : 'Install Node.js with npm or set ZIPORTAL_NODE to its absolute executable path, then restart the companion.';
  return {
    environment: hostEnvironment(null),
    fingerprint: 'node-unavailable',
    issue,
    resolve() {
      throw new RunnerError(issue);
    },
  };
}

function runtime(work: Scratch, selected?: ScriptRuntime): Runtime {
  return (selected ?? scriptRuntime({ exclude: [work.path, work.profile] })).resolve(work);
}

/** Keep credentials, user-level configuration, agent state and interactive profiles out of the child. */
export function scratchEnv(profile: string, tools: Runtime): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (windows && env.SystemRoot) env.ComSpec = join(env.SystemRoot, 'System32/cmd.exe');
  const tmp = privateDir(join(profile, 'tmp')),
    data = privateDir(join(profile, 'data'));
  const config = mkdtempSync(join(profile, 'npm-'));
  return {
    ...env,
    PATH: tools.path,
    HOME: profile,
    USERPROFILE: profile,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    APPDATA: data,
    LOCALAPPDATA: data,
    XDG_CONFIG_HOME: data,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: data,
    ZIPORTAL_PROFILE: 'sandbox',
    ZIPORTAL_PROFILE_PATH: profile,
    CI: '1',
    NPM_CONFIG_USERCONFIG: join(config, 'user'),
    NPM_CONFIG_GLOBALCONFIG: join(config, 'global'),
    NPM_CONFIG_CACHE: join(config, 'cache'),
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_IGNORE_SCRIPTS: 'true',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NPM_CONFIG_LOGS_MAX: '0',
  };
}

async function terminate(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (windows) {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    try {
      await promisify(execFile)(join(root, 'System32/taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 16_384,
      });
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  // The child leads its own group. We never target a process name or another app's group.
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  await delay(250);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* the group has already exited */
  }
}

interface PhaseContext {
  signal: AbortSignal;
  deadline: number;
}

const invalidWorkspace = 'Could not validate or prepare the isolated workspace.';

/** One monotonic clock covers the whole phase, including any cache work and all of its scripts. */
async function withBudget(
  phase: Phase,
  signal: AbortSignal,
  limitMs: number,
  run: (context: PhaseContext) => Promise<void>,
  overall?: { start: number; limitMs: number },
  onPhase?: RunnerOptions['onPhase'],
): Promise<void> {
  signal.throwIfAborted();
  const start = performance.now();
  const end = overall ? overall.start + overall.limitMs : Infinity;
  const deadline = Math.min(start + limitMs, end);
  const remaining = Math.max(0, Math.ceil(deadline - start));
  const timer = new AbortController();
  const active = AbortSignal.any([signal, timer.signal]);
  const handle = setTimeout(() => timer.abort(), remaining);
  try {
    if (remaining > 0) {
      onPhase?.(phase, remaining);
      active.throwIfAborted();
      await run({ signal: active, deadline });
    }
    active.throwIfAborted();
    requireCondition(performance.now() < deadline, 'Deadline expired.');
  } catch (error) {
    // A revoked lease or explicit cancellation stays an interruption, never a failed test.
    signal.throwIfAborted();
    const elapsed = Math.round(performance.now() - start);
    const timing = ' after ' + elapsed + ' ms (limit ' + limitMs + ' ms).';
    if (timer.signal.aborted || performance.now() >= deadline) {
      const reason = deadline === end && overall ? ' Overall limit ' + overall.limitMs + ' ms reached.' : '';
      throw new RunnerError(phase + ' timed out' + timing + reason);
    }
    const message = error instanceof RunnerError ? error.message : invalidWorkspace;
    throw new RunnerError(phase + ' failed' + timing + ' ' + message);
  } finally {
    clearTimeout(handle);
  }
}

async function npm(
  work: Scratch,
  tools: Runtime,
  args: string[],
  { signal, deadline }: PhaseContext,
  isolation?: Isolation,
): Promise<void> {
  signal.throwIfAborted();
  tools.assertCurrent();
  const phase = args[0] === 'ci' ? 'Dependency preparation' : 'Approved script';
  let command;
  try {
    command = executionCommand(
      tools.node,
      [tools.cli, '--prefix', work.path, '--ignore-scripts', ...args],
      work,
      tools.cli,
      isolation,
      args[0] === 'ci',
    );
  } catch {
    throw new RunnerError('Required OS isolation is unavailable on this device.');
  }
  const env = scratchEnv(work.profile, tools);
  requireCondition(performance.now() < deadline, 'Deadline expired.');
  const child = spawn(command.file, command.args, {
    cwd: work.path,
    env,
    windowsHide: true,
    shell: false,
    detached: !windows,
    stdio: 'ignore',
  });
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= terminate(child);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', () =>
        reject(new RunnerError(phase + ' could not start. Check the Node installation.')),
      );
      child.once('close', resolve);
    });
    if (stopping) await stopping;
    signal.throwIfAborted();
    requireCondition(
      code === 0,
      phase + (code === null ? ' was terminated.' : ' exited with code ' + code + '.'),
    );
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

type JsonMap = Record<string, unknown>;
function isMap(value: unknown): value is JsonMap {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function json(root: string, path: string) {
  try {
    const { bytes } = readRegular(root, path);
    const data: unknown = JSON.parse(bytes.toString('utf8'));
    if (isMap(data)) return { data, digest: sha256(bytes) };
  } catch {
    /* keep private filesystem paths and source out of diagnostics */
  }
  throw new RunnerError('Missing or invalid ' + path + '.');
}

const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
function dependencies(pkg: JsonMap) {
  return dependencyFields.map((key) => {
    const map = pkg[key] ?? {};
    requireCondition(
      isMap(map) && Object.values(map).every((v) => typeof v === 'string'),
      'Invalid dependency map.',
    );
    for (const item of Object.values(map) as string[]) {
      const source = item.trim();
      if (source.startsWith('file:')) {
        const file = source.slice(5);
        requireCondition(!file.includes('%'), 'Use plain relative local package paths.');
        checkPath(file);
      } else {
        requireCondition(
          !/^(?:[./~\\]|[a-z]:[\\/]|git(?:\+|:|@)|ssh:|github:|gitlab:|bitbucket:)/i.test(source),
          'Use registry dependencies or local workspace archives.',
        );
      }
    }
    return Object.entries(map).sort(([a], [b]) => a.localeCompare(b));
  });
}

function lock(work: Scratch, pkg: JsonMap): { digest: string; reusable: boolean } | undefined {
  const declared = dependencies(pkg);
  if (!declared.some((group) => group.length) && !pkg.workspaces) return;
  if (pkg.workspaces) {
    const paths = isMap(pkg.workspaces) ? pkg.workspaces.packages : pkg.workspaces;
    requireCondition(
      Array.isArray(paths) && paths.every((p) => typeof p === 'string'),
      'Invalid workspace list.',
    );
    for (const path of paths) {
      requireCondition(!/[!{}()[\]%]/.test(path), 'Unsupported workspace path pattern.');
      checkPath(path.replaceAll('*', 'x'));
    }
  }
  const { data, digest } = json(work.path, lockFile);
  const entries = data.packages;
  requireCondition(
    (data.lockfileVersion === 2 || data.lockfileVersion === 3) &&
      isMap(entries) &&
      isMap(entries['']) &&
      JSON.stringify(declared) === JSON.stringify(dependencies(entries[''])),
    'A matching npm v2 or v3 package-lock.json is required.',
  );
  let reusable = !pkg.workspaces;
  for (const [path, entry] of Object.entries(entries)) {
    if (!path) continue;
    checkPath(path);
    requireCondition(isMap(entry), 'Invalid package-lock.json entry.');
    if (entry.link) {
      // Workspace links may only resolve inside the staged source and cannot be cached as an independent tree.
      requireCondition(typeof entry.resolved === 'string', 'Missing workspace path.');
      checkPath(entry.resolved);
      requireCondition(
        within(work.path, canonicalDir(join(work.path, entry.resolved))),
        'External workspace link.',
      );
      reusable = false;
      continue;
    }
    if (!path.split('/').includes(modules) || entry.inBundle) continue;
    const integrity =
      typeof entry.integrity === 'string' &&
      /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+=*)$/.exec(entry.integrity);
    requireCondition(integrity, 'Missing or unsupported package integrity pin.');
    if (entry.resolved === undefined) continue;
    requireCondition(typeof entry.resolved === 'string', 'Invalid dependency source.');
    if (entry.resolved.startsWith('file:')) {
      const file = entry.resolved.slice(5);
      checkPath(file);
      const bytes = readRegular(work.path, file).bytes;
      requireCondition(
        createHash(integrity[1]).update(bytes).digest('base64') === integrity[2],
        'Local package integrity does not match the lockfile.',
      );
    } else {
      const url = URL.parse(entry.resolved);
      requireCondition(
        url?.protocol === 'https:' && !url.username && !url.password && !url.search,
        'Use credential-free HTTPS dependencies or pinned local archives.',
      );
    }
  }
  return { digest, reusable };
}

/** Sync stages have their own dependency reuse and rollback mechanism. */
export async function prepare(
  work: Scratch,
  signal = new AbortController().signal,
  selected?: ScriptRuntime,
): Promise<void> {
  signal.throwIfAborted();
  work = isolated(work);
  if (!existsSync(join(work.path, packageFile))) return;
  const metadata = json(work.path, packageFile);
  if (!lock(work, metadata.data)) return;
  await withBudget('installation', signal, timeout, (context) =>
    npm(work, runtime(work, selected), ['ci', '--prefer-offline'], context),
  );
}

interface Cache {
  path: string;
  key: string;
}
interface Receipt {
  key: string;
  digest: string;
}

function cacheFor(
  work: Scratch,
  options: RunnerOptions,
  tools: Runtime,
  metadata: string,
  lockDigest: string,
): Cache | undefined {
  if (!options.cacheDir || options.clean) return;
  checkIdentifier(options.projectId);
  const base = privateDir(options.cacheDir);
  requireCondition(
    !overlaps(base, work.path) && !overlaps(base, work.profile),
    'Use a separate private cache.',
  );
  const path = privateDir(join(base, sha256(options.projectId)));
  const key = sha256(JSON.stringify(['ziportal.dependencies.v2', metadata, lockDigest, tools.fingerprint]));
  return { path, key };
}

/** Hash modes, names, relative links and bytes so a mutable tool cannot poison a subsequent workspace. */
async function treeDigest(root: string, signal: AbortSignal): Promise<string> {
  const digest = createHash('sha256');
  requireCondition(
    (await lstat(root)).isDirectory() && (await realpath(root)) === root,
    'Invalid dependency tree.',
  );
  async function visit(path: string): Promise<void> {
    for (const name of (await readdir(join(root, path))).sort()) {
      signal.throwIfAborted();
      const child = join(path, name),
        full = join(root, child),
        stat = await lstat(full);
      digest.update(JSON.stringify([child, stat.mode, stat.isFile() ? stat.size : 0]));
      if (stat.isDirectory()) await visit(child);
      else if (stat.isSymbolicLink()) {
        const target = await readlink(full);
        requireCondition(
          !isAbsolute(target) &&
            within(root, resolve(dirname(full), target)) &&
            within(root, await realpath(full)),
          'Uncacheable dependency link.',
        );
        digest.update(JSON.stringify(target));
      } else {
        requireCondition(stat.isFile() && stat.nlink === 1, 'Uncacheable dependency file.');
        for await (const bytes of createReadStream(full, { signal })) digest.update(bytes);
      }
    }
  }
  await visit('');
  return digest.digest('hex');
}

function receipt(folder: string, key: string): Receipt | undefined {
  try {
    if (!lstatSync(folder).isDirectory()) return;
    const { data } = json(folder, 'receipt.json');
    if (data.key === key && typeof data.digest === 'string' && /^[a-f0-9]{64}$/.test(data.digest)) {
      return { key, digest: data.digest };
    }
  } catch {
    /* absence or an interrupted publication is a cache miss */
  }
}

async function borrow(cache: Cache, work: Scratch, signal: AbortSignal): Promise<Receipt | undefined> {
  const folder = join(cache.path, cache.key);
  if (!receipt(folder, cache.key)) return;
  const slot = join(mkdtempSync(join(work.profile, 'borrow-')), 'entry');
  try {
    renameSync(folder, slot);
  } catch {
    return;
  } // another worker acquired it, or a different volume
  const expected = receipt(slot, cache.key);
  const tree = join(slot, modules);
  try {
    if (expected && (await treeDigest(tree, signal)) === expected.digest) {
      renameSync(tree, join(work.path, modules));
      return expected;
    }
  } catch {
    signal.throwIfAborted();
  }
  // A bad tree stays in the disposable profile. Rebuild from the pinned lockfile.
}

async function release(cache: Cache, work: Scratch, expected: Receipt, signal: AbortSignal): Promise<void> {
  const target = join(cache.path, cache.key);
  if (existsSync(target)) return;
  if (canonicalDir(work.path) !== work.path || canonicalDir(work.profile) !== work.profile) return;
  const tree = join(work.path, modules);
  if ((await treeDigest(tree, signal)) !== expected.digest) return;
  const stage = mkdtempSync(join(work.profile, 'publish-'));
  writeFileSync(join(stage, 'receipt.json'), JSON.stringify(expected), { flag: 'wx', mode: 0o600 });
  renameSync(tree, join(stage, modules));
  renameSync(stage, target);
  const entries = (await readdir(cache.path)).filter(
    (key) => /^[a-f0-9]{64}$/.test(key) && key !== cache.key && receipt(join(cache.path, key), key),
  );
  // Retain the current installation and one previous key per project. Leased trees are never visible here.
  entries.sort(
    (a, b) =>
      (lstatSync(join(cache.path, b), { throwIfNoEntry: false })?.mtimeMs ?? 0) -
      (lstatSync(join(cache.path, a), { throwIfNoEntry: false })?.mtimeMs ?? 0),
  );
  for (const stale of entries.slice(1)) await rm(join(cache.path, stale), { recursive: true, force: true });
}

function checkedScript(suite: Pick<Suite, 'script' | 'scriptDigest'>, pkg: JsonMap) {
  const { script: name, scriptDigest: expected } = suite;
  const scripts = pkg.scripts;
  requireCondition(
    name &&
      scriptName.test(name) &&
      isMap(scripts) &&
      Object.hasOwn(scripts, name) &&
      typeof scripts[name] === 'string' &&
      scriptDigest(scripts[name]) === expected,
    'The pinned npm script is missing or changed. Review the recipe.',
  );
  return name;
}

/** A locally trusted sync may opt into one pinned check in the inactive staging directory.
 * The store revalidates all source after this returns. This path grants no policy evidence. */
export async function smokeCandidate(
  work: Scratch,
  suite: Suite,
  tools: ScriptRuntime,
  signal = new AbortController().signal,
) {
  work = isolated(work, true);
  validateSuite(suite, suite.id);
  const platform = tools.environment.platform;
  requireCondition(
    !suite.preparation &&
      !suite.isolation &&
      !suite.timeouts &&
      !suite.manualOnly &&
      !suite.id.startsWith('fixture.') &&
      (!suite.platforms || suite.platforms.includes('any') || suite.platforms.includes(platform)),
    'The configured smoke check is unavailable on this device.',
  );
  for (const item of suite.requires ?? []) {
    checkPath(item);
    try {
      readRegular(work.path, item);
    } catch {
      throw new RunnerError('A required smoke-check input is missing.');
    }
  }
  const name = checkedScript(suite, json(work.path, packageFile).data);
  await withBudget('execution', signal, 90_000, (context) =>
    npm(work, tools.resolve(work), ['run', name], context),
  );
}

/** Caller must have authorized this exact project, suite and revision before preparing a scratch snapshot. */
export async function runApproved(
  work: Scratch,
  suite: Suite,
  signal: AbortSignal,
  options: RunnerOptions = {},
): Promise<Outcome> {
  signal.throwIfAborted();
  const start = performance.now();
  const id = identifier(suite.id, 'suite id');
  try {
    requireCondition(!id.startsWith('fixture.'), 'Fixtures cannot run project scripts.');
    work = isolated(work);
    const metadata = json(work.path, packageFile);
    const name = checkedScript(suite, metadata.data);
    try {
      validateSuite(suite);
    } catch {
      throw new RunnerError('Invalid suite. Review the pinned scripts, preparation and time limits.');
    }
    // Resolve all pins before even starting npm ci. Never let the first script run if a later pin drifted.
    const preparation = (suite.preparation?.steps ?? []).map((pin) => checkedScript(pin, metadata.data));
    const cleanup = (suite.preparation?.cleanup ?? []).map((pin) => checkedScript(pin, metadata.data));
    for (const item of suite.requires ?? []) {
      try {
        readRegular(work.path, item);
      } catch {
        throw new RunnerError('A required check input is missing.');
      }
    }
    const configured = limits(suite);
    const overall = configured.overall ? { start, limitMs: configured.overall * 1000 } : undefined;
    const override = options.timeoutMs;
    requireCondition(
      override === undefined ||
        (Number.isSafeInteger(override) && override >= 1 && override <= 2_147_483_647),
      'Invalid command timeout.',
    );
    const phase = (name: Phase, run: (context: PhaseContext) => Promise<void>) =>
      withBudget(name, signal, override ?? configured[name] * 1000, run, overall, options.onPhase);
    const tools = runtime(work, options.runtime);
    const locked = lock(work, metadata.data);
    // Preparation can generate runtime-specific binaries. Never lease or publish these installations.
    const cache =
      locked?.reusable && !suite.preparation && !suite.isolation
        ? cacheFor(work, options, tools, metadata.digest, locked.digest)
        : undefined;
    let receipt: Receipt | undefined;
    let revoked = false;
    const authorize = () => {
      try {
        options.beforeRun?.();
      } catch {
        revoked = true;
        throw new RunnerError('Project access changed.');
      }
    };
    const install = async (context: PhaseContext) => {
      const { signal } = context;
      receipt = cache && (await borrow(cache, work, signal));
      if (receipt) {
        options.onPreparation?.('reused');
        return;
      }
      authorize();
      await npm(work, tools, ['ci', '--prefer-offline'], context, suite.isolation);
      options.onPreparation?.('installed');
      if (cache) {
        try {
          receipt = { key: cache.key, digest: await treeDigest(join(work.path, modules), signal) };
        } catch {
          signal.throwIfAborted();
        }
      }
    };
    const scripts = (names: string[]) => async (context: PhaseContext) => {
      for (const script of names) {
        context.signal.throwIfAborted();
        authorize();
        const current = isolated(work, true);
        requireCondition(
          current.path === work.path &&
            current.profile === work.profile &&
            metadata.digest === json(work.path, packageFile).digest &&
            (!locked || locked.digest === json(work.path, lockFile).digest),
          'Source changed during preparation.',
        );
        await npm(work, tools, ['run', script], context, suite.isolation);
      }
    };
    const failures: string[] = [];
    try {
      if (locked) await phase('installation', install);
      else options.onPreparation?.('none');
      if (preparation.length) await phase('preparation', scripts(preparation));
      await phase('execution', async (context) => {
        await scripts([name])(context);
        if (cache && receipt) {
          try {
            await release(cache, work, receipt, context.signal);
          } catch {
            context.signal.throwIfAborted();
          } // Optional cache failures cannot invalidate a successful check.
        }
      });
    } catch (error) {
      signal.throwIfAborted();
      failures.push(error instanceof RunnerError ? error.message : invalidWorkspace);
    }
    if (
      cleanup.length &&
      !revoked &&
      (!failures.length || !overall || performance.now() < start + overall.limitMs)
    ) {
      try {
        await phase('cleanup', scripts(cleanup));
      } catch (error) {
        signal.throwIfAborted();
        failures.push(error instanceof RunnerError ? error.message : invalidWorkspace);
      }
    }
    if (failures.length) throw new RunnerError(failures.join(' '));
    return {
      status: 'passed',
      summary:
        id +
        ' passed in a scratch workspace.' +
        (suite.isolation
          ? ' Restricted files · install ' +
            suite.isolation.installation +
            ' · runtime ' +
            suite.isolation.runtime +
            '.'
          : ''),
    };
  } catch (error) {
    signal.throwIfAborted();
    return {
      status: 'failed',
      summary: id + ' failed.',
      diagnostics: error instanceof RunnerError ? error.message : invalidWorkspace,
    };
  }
}
