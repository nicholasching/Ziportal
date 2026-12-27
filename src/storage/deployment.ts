import fs, { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  copyDependencies,
  dependencyDigest,
  dependenciesMatch,
  discardCaches,
  type Dependencies,
} from './dependencies.js';
import { readRegular } from './files.js';
import { sha256 } from './manifest.js';
import type { SnapshotStore } from './snapshots.js';
import type { SnapshotManifest, Stage, SyncOptions } from './types.js';

export interface Version extends Dependencies {
  snapshotId: string;
  preparedFor?: string;
  directoryId?: string;
}

export interface Copy {
  directory: string;
  version: Version;
  manifest: SnapshotManifest;
  modules: string[];
  intact?: boolean;
}

export function dependencyKey(manifest: SnapshotManifest, toolchain = ''): string {
  const inputs = Object.entries(manifest.files).filter(
    ([file]) =>
      /(^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.node-version|\.nvmrc)$/.test(
        file,
      ) || /\.(?:tgz|tar(?:\.gz)?)$/i.test(file),
  );
  return sha256(
    JSON.stringify([
      inputs.sort(),
      process.platform,
      process.arch,
      process.version,
      process.versions.modules,
      toolchain,
    ]),
  );
}

const generated = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  'coverage',
  'release',
  '.cache',
  '.next',
  '.vite',
  '.nuxt',
  '.turbo',
  'playwright-report',
  'test-results',
]);

function localEdits(): never {
  throw new Error('Unexpected local edits in the snapshot folder. Preserve them before updating.');
}

/** Renaming a slot on the same volume preserves the directory's filesystem identity. */
export function directoryId(root: string): string {
  const info = fs.lstatSync(root, { bigint: true });
  if (!info.isDirectory()) localEdits();
  return [info.dev, info.ino].join('/');
}

/** Never discard extra user files, including files that capture would exclude as private. */
export function verifyTree(root: string, manifest: SnapshotManifest, identity?: string): string[] {
  const actualId = directoryId(root);
  if (identity && identity !== actualId) throw new Error('Snapshot directory was replaced. Files preserved.');
  const expected = new Set(Object.keys(manifest.files));
  const executable = new Set(manifest.executable);
  const modules: string[] = [];
  function visit(folder: string): void {
    for (const entry of fs.readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = (folder ? folder + '/' : '') + entry.name.normalize('NFC');
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') modules.push(path);
        else if (!generated.has(entry.name)) visit(path);
      } else if (entry.isFile() && (entry.name === '.DS_Store' || entry.name === 'Thumbs.db')) {
        continue;
      } else {
        if (!entry.isFile() || !expected.delete(path)) localEdits();
        const actual = readRegular(root, path);
        if (
          sha256(actual.bytes) !== manifest.files[path] ||
          (process.platform !== 'win32' && actual.executable !== executable.has(path))
        )
          localEdits();
      }
    }
  }
  visit('');
  if (expected.size) localEdits();
  return modules.sort();
}

function sameFiles(previous: SnapshotManifest | undefined, next: SnapshotManifest): Set<string> {
  const same = new Set<string>();
  if (!previous) return same;
  const before = new Set(previous.executable);
  const after = new Set(next.executable);
  for (const [file, digest] of Object.entries(next.files)) {
    if (previous.files[file] === digest && before.has(file) === after.has(file)) same.add(file);
  }
  return same;
}

export function delta(previous: SnapshotManifest | undefined, next: SnapshotManifest, root: string) {
  const same = sameFiles(previous, next);
  const changed = Object.keys(next.files).filter((path) => !same.has(path));
  return {
    changedFiles: changed.length,
    removedFiles: Object.keys(previous?.files ?? {}).filter((path) => !Object.hasOwn(next.files, path))
      .length,
    writtenBytes: changed.reduce((total, file) => total + fs.statSync(join(root, file)).size, 0),
  };
}

/** A spare slot is private, already validated, and never the active or rollback copy. */
function prune(root: string, keep: Set<string>): void {
  function visit(folder: string): void {
    for (const child of fs.readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = (folder ? folder + '/' : '') + child.name.normalize('NFC');
      if (keep.has(path)) continue;
      const full = join(root, path);
      if (child.isDirectory() && !generated.has(child.name)) {
        visit(path);
        if (!fs.readdirSync(full).length) fs.rmdirSync(full);
      } else {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  }
  visit('');
}

async function reusable(copy: Copy | undefined, key: string): Promise<Copy | undefined> {
  if (copy?.version.preparedFor !== key) return;
  if (copy.intact ?? (await dependenciesMatch(copy.directory, copy.modules, copy.version))) return copy;
}

export async function buildCandidate(
  store: SnapshotStore,
  stage: Stage,
  options: SyncOptions,
  active?: Copy,
  spare?: Copy,
): Promise<{ version: Version; prepared: boolean }> {
  const { path: root, manifest } = stage;
  const identity = directoryId(root);
  const key = dependencyKey(manifest, options.toolchain);
  const fromSpare = await reusable(spare, key);
  const fromActive = fromSpare ? undefined : await reusable(active, key);
  const cached = sameFiles(spare?.manifest, manifest);
  const unchanged = sameFiles(active?.manifest, manifest);
  if (spare) prune(root, new Set([...cached, ...(fromSpare?.modules ?? [])]));

  const executable = new Set(manifest.executable);
  for (const [file, digest] of Object.entries(manifest.files)) {
    if (cached.has(file)) continue;
    const target = join(root, file);
    fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (active && unchanged.has(file)) {
      fs.copyFileSync(
        join(active.directory, file),
        target,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
    } else {
      fs.writeFileSync(target, store.readBlob(manifest.projectId, manifest.id, digest), {
        flag: 'wx',
        mode: executable.has(file) ? 0o700 : 0o600,
        flush: true,
      });
    }
  }
  // Never hard-link a writable staging tree to the running or retained copy. Slots rotate after
  // activation, so these copies are only needed during warmup or after a dependency change.
  if (fromActive) {
    for (const file of fromActive.modules) {
      copyDependencies(join(fromActive.directory, file), join(root, file));
    }
  }
  const prepared = !fromActive && !fromSpare && !!options.prepare;
  if (prepared) await options.prepare!({ ...stage, manifest: structuredClone(manifest) });
  const reused = fromActive ?? fromSpare;
  const ready = prepared || reused;
  if (!ready && active?.version.preparedFor)
    throw new Error('Changed dependencies require preparation before activation');
  const modules = verifyTree(root, manifest, identity);
  if (fromSpare) discardCaches(root, modules);
  const digest = await dependencyDigest(root, modules);
  if (reused && digest !== reused.version.dependencyDigest) {
    throw new Error('Dependencies changed while preparing the candidate');
  }
  await options.smoke?.({ ...stage, manifest: structuredClone(manifest) });
  return {
    version: {
      snapshotId: manifest.id,
      directoryId: identity,
      preparedFor: ready ? key : undefined,
      modules,
      dependencyDigest: digest,
    },
    prepared,
  };
}
