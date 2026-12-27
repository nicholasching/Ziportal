import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CaptureChanged, hasCode, hasGitAncestor, readRegular } from './files.js';
import { checkPath, checkPaths, excludedPath, manifestId, MAX_SOURCE_BYTES, sha256 } from './manifest.js';
import type { CaptureOptions, SnapshotManifest } from './types.js';

function configuredPath(value: string): string {
  // CLI paths on Windows may use either separator. Never normalize a received manifest this way.
  const path = (process.platform === 'win32' ? value.replaceAll('\\', '/') : value)
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
    .normalize('NFC');
  checkPath(path);
  return path;
}

function enumerate(root: string, options: CaptureOptions): string[] {
  const included = options.include?.map(configuredPath);
  const excluded = options.exclude?.map(configuredPath) ?? [];
  if (included && (!included.length || included.some(excludedPath))) {
    throw new Error('Empty or forbidden source inclusion');
  }
  const skip = (path: string) =>
    excludedPath(path) || excluded.some((p) => path === p || path.startsWith(p + '/'));
  const result: string[] = [];
  if (!included && hasGitAncestor(root)) {
    // Do not fall back to walking an entire checkout if the Git index cannot be read.
    const args = [
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      'ls-files',
      '--cached',
      '-z',
      ...(options.includeUntracked ? ['--others', '--exclude-standard'] : []),
      '--',
      '.',
    ];
    // A parent hook can inherit an index or worktree binding for an unrelated repository.
    const env = { ...process.env };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'])
      delete env[name];
    const raw = execFileSync('git', args, { cwd: root, env, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    const entries = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    for (const name of entries.split('\0')) {
      if (!name || skip(name)) continue;
      const path = name.normalize('NFC');
      checkPath(path);
      if (!lstatSync(join(root, path), { throwIfNoEntry: false })) {
        if (path !== name && lstatSync(join(root, name), { throwIfNoEntry: false }))
          throw new Error('Use NFC source filenames');
        continue; // tracked deletion
      }
      result.push(path);
    }
  } else {
    function visit(folder: string) {
      for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
        const path = (folder ? folder + '/' : '') + entry.name.normalize('NFC');
        if (skip(path)) continue;
        if (
          included &&
          !included.some((p) => p === path || p.startsWith(path + '/') || path.startsWith(p + '/'))
        ) {
          continue;
        }
        checkPath(path);
        if (entry.isDirectory()) {
          if (!lstatSync(join(root, path, '.git'), { throwIfNoEntry: false })) visit(path);
        } else if (entry.isFile()) result.push(path);
        else throw new Error('Refusing links and special files');
      }
    }
    visit('');
    if (included?.some((p) => !result.some((path) => path === p || path.startsWith(p + '/')))) {
      throw new Error('Requested source path is missing or excluded');
    }
  }
  checkPaths(result);
  return result.sort();
}

function scan(
  projectId: string,
  root: string,
  options: CaptureOptions,
  put?: (digest: string, bytes: Buffer) => void,
) {
  const files: Record<string, string> = Object.create(null);
  const executable: string[] = [];
  let total = 0;
  for (const path of enumerate(root, options)) {
    const { bytes, executable: marked } = readRegular(root, path);
    total += bytes.length;
    if (total > MAX_SOURCE_BYTES) throw new Error('Snapshot exceeds size limit');
    const digest = sha256(bytes);
    files[path] = digest;
    if (marked) executable.push(path);
    put?.(digest, bytes);
  }
  return { files, executable, id: manifestId(projectId, files, executable) };
}

export function captureSource(
  projectId: string,
  root: string,
  options: CaptureOptions,
  put: (digest: string, bytes: Buffer) => void,
): SnapshotManifest {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = scan(projectId, root, options);
      const after = scan(projectId, root, options, put);
      if (before.id === after.id) return { ...after, projectId, createdAt: Date.now() };
    } catch (error) {
      if (!(error instanceof CaptureChanged) && !hasCode(error, 'ENOENT', 'ENOTDIR')) throw error;
    }
  }
  throw new CaptureChanged();
}
