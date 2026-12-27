import { createHash } from 'node:crypto';
import type { SnapshotManifest } from './types.js';

export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 50_000;

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function checkDigest(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid content digest');
}

export function checkIdentifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new Error('Invalid identifier');
  }
}

// Do not let platform-dependent path resolution, case folding or ADS syntax change a manifest's meaning.
export function checkPath(path: string): void {
  if (
    typeof path !== 'string' ||
    path.length > 1024 ||
    !path.isWellFormed() ||
    path !== path.normalize('NFC') ||
    /[\x00-\x1f\x7f<>:"\\|?*]/.test(path) ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          /[. ]$/.test(part) ||
          Buffer.byteLength(part) > 255 ||
          /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part),
      )
  ) {
    throw new Error('Invalid or non-portable source path');
  }
}

const excluded = new Set([
  '.git',
  '.hg',
  '.svn',
  '.ziportal',
  'node_modules',
  '.pnpm-store',
  '.npm',
  '.yarn',
  'dist',
  'out',
  'build',
  'release',
  'coverage',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  '.vite',
  '.cache',
  '.turbo',
  '.venv',
  '__pycache__',
  'playwright-report',
  'test-results',
  '.idea',
  '.vscode',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.ssh',
  '.aws',
  '.gnupg',
  '.codex',
  '.config',
  '.history',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.docker',
  '.kube',
  '.envrc',
  '.authinfo',
  '.git-credentials',
  '.bash_history',
  '.zsh_history',
  '.direnv',
  'vault',
  '.vault',
  'vaults',
  'user-data',
  'userdata',
  'profiles',
  'private',
  '.private',
  'personal',
  '.personal',
]);

export function excludedPath(path: string): boolean {
  return path
    .toLowerCase()
    .split('/')
    .some(
      (part) =>
        excluded.has(part) ||
        /^(?:\.ziportal-|\.?git~\d+$|\.env(?:$|[._-])|id_(?:rsa|dsa|ecdsa|ed25519)(?:$|\.))/.test(part) ||
        /(?:^|[._-])(?:secrets?|credentials?|passwords?|private[-_]?keys?|access[-_]?tokens?)(?:$|[._-])/.test(
          part,
        ) ||
        /\.(?:env|local|pem|key|crt|cer|der|p12|pfx|jks|kdbx|db|sqlite3?|db3|log|tsbuildinfo|pyc|dmp|bak)(?:$|[-.])/.test(
          part,
        ),
    );
}

/** Identity excludes timestamps, host-local paths, traversal order and publication labels. */
export function manifestId(
  projectId: string,
  files: Record<string, string>,
  executable: string[] = [],
): string {
  const modes = new Set(executable);
  const entries = Object.keys(files)
    .sort()
    .map((path) => [path, files[path], modes.has(path)]);
  return sha256(JSON.stringify(['ziportal.source.v1', projectId, entries]));
}

export function checkPaths(paths: string[]): void {
  if (paths.length > MAX_FILES) throw new Error('Too many source files');
  const seen = new Map<string, string>();
  for (const path of paths) {
    checkPath(path);
    if (excludedPath(path)) throw new Error('Excluded file in source manifest');
    const parts = path.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length; i++) {
      prefix += (i ? '/' : '') + parts[i];
      const key = prefix.toUpperCase();
      const value = i === parts.length - 1 ? prefix : prefix + '/';
      if (seen.has(key) && (seen.get(key) !== value || value === prefix)) {
        throw new Error('Duplicate or conflicting portable source paths');
      }
      seen.set(key, value);
    }
  }
}

export function validateManifest(input: unknown): SnapshotManifest {
  if (!input || typeof input !== 'object') throw new Error('Invalid snapshot manifest');
  const { id, projectId, files, executable, createdAt } = input as SnapshotManifest;
  checkIdentifier(projectId);
  checkDigest(id);
  if (
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    !files ||
    typeof files !== 'object' ||
    Array.isArray(files) ||
    !Array.isArray(executable)
  )
    throw new Error('Invalid snapshot manifest');
  const paths = Object.keys(files).sort();
  checkPaths(paths);
  for (const path of paths) checkDigest(files[path]);
  if (
    executable.length > paths.length ||
    new Set(executable).size !== executable.length ||
    executable.some((path) => typeof path !== 'string' || !Object.hasOwn(files, path))
  ) {
    throw new Error('Invalid executable paths');
  }
  if (id !== manifestId(projectId, files, executable)) throw new Error('Snapshot digest mismatch');
  return {
    id,
    projectId,
    createdAt,
    files: Object.fromEntries(paths.map((path) => [path, files[path]])),
    executable: [...executable].sort(),
  };
}
