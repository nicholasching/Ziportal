import { createHash } from 'node:crypto';
import fs, { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { within } from './files.js';

export interface Dependencies {
  modules: string[];
  dependencyDigest?: string;
}

// Development servers populate these disposable directories after activation.
const caches = new Set(['.vite', '.vite-temp', '.cache']);

export function copyDependencies(from: string, to: string) {
  fs.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    force: false,
    errorOnExist: true,
    filter: (path) => dirname(path) !== from || !caches.has(basename(path)),
  });
}

export function discardCaches(root: string, modules: string[]) {
  for (const path of modules) {
    for (const cache of caches) fs.rmSync(join(root, path, cache), { recursive: true, force: true });
  }
}

function invalid(): never {
  throw new Error('Dependency files changed or contain a nonportable link. Prepare a clean snapshot.');
}

/** Hash file boundaries, modes, contents and relative link targets. Never follow links
 * when reading files or recurse through them. Yield between chunks for large packages. */
function* hashTree(root: string, modules: string[]): Generator<void, string | undefined> {
  if (!modules.length) return;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let nextYield = performance.now() + 12;

  function* visit(path: string, top = false): Generator<void> {
    if (performance.now() >= nextYield) {
      yield;
      nextYield = performance.now() + 12;
    }
    const full = join(root, path);
    const before = fs.lstatSync(full);
    if (top && !before.isDirectory()) invalid();
    hash.update(JSON.stringify([path, before.mode, before.isFile() ? before.size : 0]));
    if (before.isSymbolicLink()) {
      const target = fs.readlinkSync(full);
      if (
        isAbsolute(target) ||
        !within(root, resolve(dirname(full), target)) ||
        !within(root, fs.realpathSync.native(full))
      )
        invalid();
      hash.update(JSON.stringify(target));
    } else if (before.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) {
        if (top && caches.has(name) && fs.lstatSync(join(full, name)).isDirectory()) continue;
        yield* visit(path + '/' + name);
      }
    } else {
      if (!before.isFile() || before.nlink !== 1) invalid();
      const fd = fs.openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const file = fs.fstatSync(fd);
        if (file.ino !== before.ino || file.dev !== before.dev || !file.isFile()) invalid();
        let remaining = before.size;
        while (remaining) {
          const length = fs.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
          if (!length) invalid();
          hash.update(buffer.subarray(0, length));
          remaining -= length;
          if (performance.now() >= nextYield) {
            yield;
            nextYield = performance.now() + 12;
          }
        }
        const after = fs.fstatSync(fd);
        if (
          after.size !== before.size ||
          after.ctimeMs !== before.ctimeMs ||
          after.mtimeMs !== before.mtimeMs
        )
          invalid();
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  for (const path of modules) yield* visit(path, true);
  return hash.digest('hex');
}

export async function dependencyDigest(root: string, modules: string[]) {
  const work = hashTree(root, modules);
  for (let step = work.next(); ; step = work.next()) {
    if (step.done) return step.value;
    await setImmediate();
  }
}

export async function dependenciesMatch(root: string, observed: string[], expected: Dependencies) {
  if (JSON.stringify(observed) !== JSON.stringify(expected.modules)) return false;
  if (!observed.length) return true;
  return (
    !!expected.dependencyDigest && (await dependencyDigest(root, observed)) === expected.dependencyDigest
  );
}

/** Recovery is synchronous so no other caller can observe a half-reconciled directory swap. */
export function checkRecoveredDependencies(root: string, observed: string[], expected: Dependencies) {
  if (JSON.stringify(observed) !== JSON.stringify(expected.modules)) invalid();
  const work = hashTree(root, observed);
  let step = work.next();
  while (!step.done) step = work.next();
  if (step.value !== expected.dependencyDigest) invalid();
}
