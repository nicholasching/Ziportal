import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readRegular } from '../storage/files.js';
import type { SourcePin } from '../storage/types.js';
import { checkPath, excludedPath, sha256 } from '../storage/manifest.js';
import { assert, scriptDigest, scriptName } from './recipe.js';
import type { Project, ReadBlob, SnapshotManifest } from './types.js';

export interface Inventory {
  framework: Project['framework'];
  paths: string[];
  scripts: Record<string, string>;
  invalid: boolean;
}

type JsonMap = Record<string, unknown>;
function isMap(value: unknown): value is JsonMap {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function inspect(paths: string[], bytes?: Buffer): Inventory {
  if (!paths.includes('package.json')) return { framework: 'generic', paths, scripts: {}, invalid: false };
  const invalid: Inventory = { framework: 'generic', paths, scripts: {}, invalid: true };
  if (!bytes || bytes.length > 4_194_304) return invalid;
  let pkg: unknown;
  try {
    pkg = JSON.parse(bytes.toString('utf8'));
  } catch {
    return invalid;
  }
  if (!isMap(pkg) || (pkg.scripts !== undefined && !isMap(pkg.scripts))) return invalid;
  const dependencies = {
    ...(isMap(pkg.dependencies) && pkg.dependencies),
    ...(isMap(pkg.devDependencies) && pkg.devDependencies),
  };
  const framework = Object.hasOwn(dependencies, 'electron-vite')
    ? 'electron-vite'
    : Object.hasOwn(dependencies, 'electron')
      ? 'electron'
      : Object.hasOwn(dependencies, 'vite')
        ? 'vite'
        : 'node';
  const scripts: [string, string][] = [];
  for (const [name, body] of Object.entries(pkg.scripts ?? {})) {
    if (typeof body !== 'string') return invalid;
    if (scriptName.test(name)) scripts.push([name, scriptDigest(body)]);
  }
  return { framework, paths, scripts: Object.fromEntries(scripts), invalid: false };
}

/** Re-read just the package, without indexing the entire checkout during a trust decision. */
export function scriptPins(root: string) {
  return inspect(['package.json'], readRegular(root, 'package.json').bytes).scripts;
}

/** Enrollment records path names and digests only. No config imports or package manager invocation. */
export function inspectCheckout(root: string, pins: readonly SourcePin[] = []): Inventory {
  const paths: string[] = [];
  function visit(folder: string): void {
    for (const child of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = (folder ? folder + '/' : '') + child.name.normalize('NFC');
      if (child.isSymbolicLink()) continue;
      if (excludedPath(path)) {
        const pin = pins.find((entry) => entry.path === path);
        if (pin && child.isFile() && sha256(readRegular(root, path).bytes) === pin.digest) paths.push(path);
        continue;
      }
      checkPath(path);
      if (child.isDirectory()) {
        if (!lstatSync(join(root, path, '.git'), { throwIfNoEntry: false })) visit(path);
      } else if (child.isFile()) paths.push(path);
      assert(paths.length <= 50_000, 'Too many project files');
    }
  }
  visit('');
  return inspect(
    paths.sort(),
    paths.includes('package.json') ? readRegular(root, 'package.json').bytes : undefined,
  );
}

/** Fall back to a checkout only if the bytes still match the requested immutable manifest. */
export function pinnedBytes(
  project: Project,
  manifest: SnapshotManifest,
  path: string,
  readBlob?: ReadBlob,
): Buffer | undefined {
  if (!Object.hasOwn(manifest.files, path)) return;
  const digest = manifest.files[path];
  try {
    const bytes = readBlob
      ? readBlob(project.id, manifest.id, digest)
      : project.checkout
        ? readRegular(project.checkout, path).bytes
        : undefined;
    if (bytes && sha256(bytes) === digest) return bytes;
  } catch {
    // Missing bytes invalidate any selection that depends on package bodies or a narrow CSS exception.
  }
}

export function inspectManifest(
  project: Project,
  manifest: SnapshotManifest,
  readBlob?: ReadBlob,
): Inventory {
  return inspect(Object.keys(manifest.files), pinnedBytes(project, manifest, 'package.json', readBlob));
}
