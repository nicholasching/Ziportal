import { createHash } from 'node:crypto';
import type { SnapshotManifest, SourcePin } from './types.js';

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

// A "secret" module may implement a secret store. Relax only that single
// filename rule. Every directory and all other exclusions remain in force.
export function reviewableSource(path: string): boolean {
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  if (
    !/\.(?:[cm]?[jt]s|[jt]sx|py|go|rs|java|kt|swift|cs|cpp|cc|c|h|rb|php|vue|svelte)$/i.test(leaf) ||
    leaf.startsWith('.') ||
    /[\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
    /(?:^|[._-])(?:vaults?|tokens?|keys?|authdata|certificates?|env|kdbx)(?:[._-]|$)/i.test(leaf)
  )
    return false;
  const neutral = leaf.replace(/(^|[._-])secrets?(?=[._-])/gi, '$1module');
  return leaf !== neutral && !excludedPath(path.slice(0, -leaf.length) + neutral);
}

export function validateSourcePins(pins: readonly SourcePin[]): void {
  if (!Array.isArray(pins) || pins.length > 64) throw new Error('Invalid source allowlist');
  const paths = new Set<string>();
  for (const pin of pins) {
    if (
      !pin ||
      typeof pin !== 'object' ||
      Object.keys(pin).length !== 2 ||
      !Object.hasOwn(pin, 'path') ||
      !Object.hasOwn(pin, 'digest')
    )
      throw new Error('Invalid source entry');
    checkPath(pin.path);
    checkDigest(pin.digest);
    if (!reviewableSource(pin.path) || paths.has(pin.path.toUpperCase()))
      throw new Error('Only unique, eligible source files can be allowlisted');
    paths.add(pin.path.toUpperCase());
  }
}

export const REVIEW_LIMIT = 512 * 1024;

export function reviewedEntries(files: SnapshotManifest['files']): SourcePin[] {
  return Object.entries(files)
    .filter(([path]) => excludedPath(path))
    .map(([path, digest]) => ({ path, digest }));
}

/** Defense in depth for reviewed code. Never put rejected bytes in an error or log. */
export function sourceText(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > REVIEW_LIMIT) throw new Error('Unsupported source file size');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (
    !text.trim() ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
    /-----BEGIN [^-\r\n]*(?:PRIVATE KEY|CERTIFICATE)-----|(?:^|\s)(?:AKIA|ASIA)[A-Z0-9]{16}\b|(?:github_pat_|gh[pousr]_|glpat-|sk-(?:proj-)?)[\w-]{16,}/i.test(
      text,
    ) ||
    /(?:secret(?:[_-]?key)?|password|passwd|(?:access|api|auth|refresh)?[_-]?token|api[_-]?key|private[_-]?key)["']?\s*(?::\s*string\s*)?[:=]\s*["'`][^"'`\r\n]+["'`]/i.test(
      text,
    )
  )
    throw new Error('Unsafe source content. Review the file locally.');
  return text;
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

export function checkPaths(paths: string[], allowed: ReadonlySet<string> = new Set()): void {
  if (paths.length > MAX_FILES) throw new Error('Too many source files');
  const seen = new Map<string, string>();
  for (const path of paths) {
    checkPath(path);
    if (excludedPath(path) && !(allowed.has(path) && reviewableSource(path)))
      throw new Error('Excluded file in source manifest');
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

export function validateManifest(input: unknown, pins: readonly SourcePin[] = []): SnapshotManifest {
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
  // Only callers with the project's local policy supply pins. Ignore claims in the manifest.
  validateSourcePins(pins);
  const allowed = new Set(
    pins
      .filter((pin) => Object.hasOwn(files, pin.path) && files[pin.path] === pin.digest)
      .map((pin) => pin.path),
  );
  checkPaths(paths, allowed);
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
