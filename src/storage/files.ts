import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_FILE_BYTES } from './manifest.js';

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}

/** Treat inaccessible or reused process IDs as busy. Never signal an owner to reclaim a lock. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Expected a private directory, not a link');
  return realpathSync.native(path);
}

export function canonicalDir(path: string): string {
  if (!path) throw new Error('Missing directory');
  const root = realpathSync.native(path);
  if (!statSync(root).isDirectory()) throw new Error('Expected a directory');
  return root;
}

/** Canonicalize existing ancestors even before a new destination has been created. */
export function canonicalDestination(path: string): string {
  if (!path || !path.trim()) throw new Error('Missing destination');
  const full = resolve(path);
  if (dirname(full) === full) throw new Error('Cannot manage a filesystem root');
  let cursor = full;
  const ends: string[] = [];
  for (;;) {
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (stat) {
      if (cursor === full && stat.isSymbolicLink()) throw new Error('Refusing a linked destination');
      return join(canonicalDir(cursor), ...ends.reverse());
    }
    if (dirname(cursor) === cursor) throw new Error('No accessible parent for destination');
    ends.push(basename(cursor));
    cursor = dirname(cursor);
  }
}

export function keyOf(path: string): string {
  return process.platform === 'linux' ? path : path.normalize('NFC').toLowerCase();
}

export function within(parent: string, child: string): boolean {
  const rel = relative(keyOf(parent), keyOf(child));
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function overlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

export function hasGitAncestor(directory: string): boolean {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return true;
    if (dirname(dir) === dir) return false;
  }
}

export class CaptureChanged extends Error {
  constructor() {
    super('Source changed during capture. Retry when the checkout is stable.');
  }
}

/** Verify the directory chain in addition to the file, so a link cannot redirect extraction or capture. */
export function readRegular(root: string, path: string): { bytes: Buffer; executable: boolean } {
  const filename = join(root, path);
  for (let dir = dirname(filename); dir !== root; dir = dirname(dir)) {
    if (!within(root, dir) || !lstatSync(dir).isDirectory()) throw new Error('Unsafe source directory');
  }
  const item = lstatSync(filename);
  if (!item.isFile() || !within(root, realpathSync.native(filename)))
    throw new Error('Refusing links and special files');
  if (item.size > MAX_FILE_BYTES) throw new Error('Source file exceeds size limit');
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== item.ino || opened.dev !== item.dev || opened.size !== item.size) {
      throw new CaptureChanged();
    }
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (
      bytes.length !== opened.size ||
      after.ctimeMs !== opened.ctimeMs ||
      after.mtimeMs !== opened.mtimeMs
    ) {
      throw new CaptureChanged();
    }
    return { bytes, executable: (opened.mode & 0o111) !== 0 };
  } finally {
    closeSync(fd);
  }
}
