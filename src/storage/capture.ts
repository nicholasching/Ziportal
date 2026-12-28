import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CaptureChanged, hasCode, hasGitAncestor, readRegular } from './files.js';
import {
  checkPath,
  checkPaths,
  excludedPath,
  manifestId,
  MAX_SOURCE_BYTES,
  sha256,
  reviewableSource,
  sourceText,
  REVIEW_LIMIT,
  validateSourcePins,
} from './manifest.js';
import type { CaptureOptions, SnapshotManifest, SourcePin } from './types.js';

function configuredPath(value: string): string {
  // CLI paths on Windows may use either separator. Never normalize a received manifest this way.
  const path = (process.platform === 'win32' ? value.replaceAll('\\', '/') : value)
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
    .normalize('NFC');
  checkPath(path);
  return path;
}

function enumerate(
  root: string,
  options: CaptureOptions,
  pins: readonly SourcePin[],
  discover = false,
): string[] {
  const allowed = new Set(pins.map((p) => p.path));
  const hidden = (path: string) =>
    excludedPath(path) && !allowed.has(path) && !(discover && reviewableSource(path));
  const included = options.include?.map(configuredPath);
  const excluded = options.exclude?.map(configuredPath) ?? [];
  if (included && (!included.length || included.some(hidden))) {
    throw new Error('Empty or forbidden source inclusion');
  }
  const skip = (path: string) => hidden(path) || excluded.some((p) => path === p || path.startsWith(p + '/'));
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
      if (!name || skip(name) || (discover && !reviewableSource(name))) continue;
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
          if (excludedPath(path)) continue;
          if (!lstatSync(join(root, path, '.git'), { throwIfNoEntry: false })) visit(path);
        } else if (discover && (!entry.isFile() || !reviewableSource(path))) continue;
        else if (entry.isFile()) result.push(path);
        else throw new Error('Refusing links and special files');
      }
    }
    visit('');
    if (included?.some((p) => !result.some((path) => path === p || path.startsWith(p + '/')))) {
      throw new Error('Requested source path is missing or excluded');
    }
  }
  checkPaths(result, discover ? new Set(result) : allowed);
  return result.sort();
}

function readCandidate(root: string, path: string) {
  const info = lstatSync(join(root, path));
  if (!info.isFile() || info.nlink !== 1 || info.size > REVIEW_LIMIT)
    throw new Error('Expected a single regular source file.');
  const data = readRegular(root, path);
  const text = sourceText(data.bytes);
  return { ...data, text, digest: sha256(data.bytes) };
}

/** Discovery follows normal tracked-file boundaries. Only a separate review returns text. */
export function sourceCandidates(root: string) {
  const result: (SourcePin & { size: number })[] = [];
  for (const path of enumerate(root, {}, [], true)) {
    try {
      const { digest, bytes } = readCandidate(root, path);
      result.push({ path, digest, size: bytes.length });
    } catch {
      // Unsafe or disappearing files are never offered as candidates.
    }
  }
  return result;
}

export function reviewSources(root: string, pins: readonly SourcePin[]) {
  validateSourcePins(pins);
  if (!pins.length) return;
  const candidates = new Set(enumerate(root, {}, [], true));
  let text: string | undefined;
  for (const { path, digest } of pins) {
    if (!candidates.has(path)) throw new Error('Source file missing or ineligible. Review the allowlist.');
    const current = readCandidate(root, path);
    if (digest !== current.digest) throw new Error('Source file changed. Review its fingerprint again.');
    if (pins.length === 1) text = current.text;
  }
  return text;
}

function scan(
  projectId: string,
  root: string,
  options: CaptureOptions,
  pins: readonly SourcePin[],
  put?: (digest: string, bytes: Buffer) => void,
) {
  const files: Record<string, string> = Object.create(null);
  const executable: string[] = [];
  let total = 0;
  const approved = new Map(pins.map((pin) => [pin.path, pin.digest]));
  for (const path of enumerate(root, options, pins)) {
    const { bytes, executable: marked } = approved.has(path)
      ? readCandidate(root, path)
      : readRegular(root, path);
    total += bytes.length;
    if (total > MAX_SOURCE_BYTES) throw new Error('Snapshot exceeds size limit');
    const digest = sha256(bytes);
    if (approved.has(path) && digest !== approved.get(path))
      throw new Error('Allowlisted source changed. Review its fingerprint in Test rules.');
    files[path] = digest;
    if (marked) executable.push(path);
    put?.(digest, bytes);
  }
  if (!options.include && !options.exclude?.length && pins.some((pin) => !Object.hasOwn(files, pin.path)))
    throw new Error('Allowlisted source missing. Review the allowlist in Test rules.');
  return { files, executable, id: manifestId(projectId, files, executable) };
}

export function captureSource(
  projectId: string,
  root: string,
  options: CaptureOptions,
  put: (digest: string, bytes: Buffer) => void,
  pins: readonly SourcePin[] = [],
  resetAttempt?: () => void,
): SnapshotManifest {
  validateSourcePins(pins);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = scan(projectId, root, options, pins);
      resetAttempt?.();
      const after = scan(projectId, root, options, pins, put);
      if (before.id === after.id) return { ...after, projectId, createdAt: Date.now() };
    } catch (error) {
      if (!(error instanceof CaptureChanged) && !hasCode(error, 'ENOENT', 'ENOTDIR')) throw error;
    }
  }
  throw new CaptureChanged();
}
