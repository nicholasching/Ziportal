import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate as yieldToDesktop } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { canonicalDir, hasCode, keyOf, overlaps, readRegular } from '../storage/files.js';
import {
  checkDigest,
  checkIdentifier,
  excludedPath,
  manifestId,
  sha256,
  sourceText,
  validateManifest,
  validateSourcePins,
} from '../storage/manifest.js';
import type { SnapshotManifest, SourcePin } from '../storage/types.js';

export interface MirrorManifest extends SnapshotManifest {
  launch: string;
  shell: string;
}

type Pins = () => readonly SourcePin[];
type Blobs = Map<string, Uint8Array>;
export const mirrorLimits = {
  files: 10000,
  bytes: 128 * 1024 ** 2,
  blob: 16 * 1024 ** 2,
  manifest: 4 * 1024 ** 2,
};
const configs = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].map((ext) => 'electron.vite.config.' + ext);
const launchFiles = [
  'package.json',
  ...configs,
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
];
const mismatch =
  'The paired package, lockfiles or Electron Vite configuration differ. Review both checkouts.';
const invalid = 'Invalid preview source.';
const tooLarge = 'Preview source exceeds the transfer limit.';
const closed = 'Preview source is closed.';

function launchDigest(read: (path: string) => Uint8Array | undefined) {
  const entries = new Map<string, string>();
  for (const path of launchFiles) {
    const bytes = read(path);
    if (!bytes) continue;
    if (bytes.length > mirrorLimits.blob) throw new Error(tooLarge);
    // Git can check out text with CRLF on Windows. Keep every other byte significant.
    const text =
      path === 'bun.lockb'
        ? bytes
        : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll('\r\n', '\n');
    // Each device still pins its entire local package.json. Test scripts can differ
    // across checkouts without changing native dependencies or the app entry.
    if (path === 'package.json') {
      const pkg = JSON.parse(String(text));
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error(mismatch);
      delete pkg.scripts;
      entries.set(path, sha256(JSON.stringify(pkg)));
    } else entries.set(path, sha256(text));
  }
  if (!entries.has('package.json') || configs.filter((name) => entries.has(name)).length !== 1)
    throw new Error(mismatch);
  return sha256(JSON.stringify([...entries]));
}

export function mirrorFingerprint(checkout: string) {
  const root = canonicalDir(checkout);
  return launchDigest((path) => {
    const item = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!item) return undefined;
    if (!item.isFile() || item.nlink !== 1 || item.size > mirrorLimits.blob) throw new Error(mismatch);
    return readRegular(root, path).bytes;
  });
}

function shellDigest(manifest: SnapshotManifest) {
  const files = Object.fromEntries(
    Object.entries(manifest.files).filter(
      ([file]) => !/^(?:src\/)?renderer\//.test(file) && !/\.(?:css|scss|sass|less|styl)$/i.test(file),
    ),
  );
  return manifestId(manifest.projectId, files, manifest.executable);
}

/** Derive both decisions locally. Never rely on a remote rebuild hint or fingerprint. */
export function describeMirror(
  manifest: SnapshotManifest,
  read: (digest: string) => Uint8Array,
): MirrorManifest {
  const launch = launchDigest((path) =>
    Object.hasOwn(manifest.files, path) ? read(manifest.files[path]) : undefined,
  );
  const value = { ...manifest, launch, shell: shellDigest(manifest) };
  if (
    Object.keys(value.files).length > mirrorLimits.files ||
    Buffer.byteLength(JSON.stringify(value)) > mirrorLimits.manifest
  )
    throw new Error(tooLarge);
  return value;
}

/** One worker owns the watcher and capture scans. Only the current manifest grants access to bytes. */
export class MirrorSource {
  private worker: Worker;
  private pending?: Promise<void>;
  private current?: { manifest: MirrorManifest; blobs: Blobs; pins: string };
  private ended = false;
  constructor(
    projectId: string,
    checkout: string,
    private pins: Pins,
    includeUntracked = false,
  ) {
    checkIdentifier(projectId);
    this.worker = new Worker(new URL('./mirror-capture.js', import.meta.url), {
      workerData: { projectId, checkout: canonicalDir(checkout), includeUntracked },
    });
    this.worker.on('error', () => {
      this.ended = true;
    });
    this.worker.on('exit', () => {
      this.ended = true;
    });
  }

  private refresh(force: boolean) {
    const pins = this.pins();
    validateSourcePins(pins);
    const pinKey = JSON.stringify(pins);
    return new Promise<void>((resolve, reject) => {
      const finish = () => {
        this.worker.off('message', receive);
        this.worker.off('exit', exit);
      };
      const exit = () => {
        finish();
        reject(new Error(closed));
      };
      const receive = (result: { manifest?: MirrorManifest; blobs?: Blobs; error?: string }) => {
        finish();
        if (result.error) {
          this.current = undefined;
          reject(new Error(result.error));
          return;
        }
        if (result.manifest && result.blobs)
          this.current = { manifest: result.manifest, blobs: result.blobs, pins: pinKey };
        resolve();
      };
      this.worker.once('message', receive);
      this.worker.once('exit', exit);
      this.worker.postMessage({ pins, force: force || !this.current || pinKey !== this.current.pins });
    });
  }

  async manifest(previousId?: string) {
    if (this.ended) throw new Error(closed);
    this.pending ??= this.refresh(!previousId).finally(() => {
      this.pending = undefined;
    });
    await this.pending;
    if (this.ended || !this.current || this.current.pins !== JSON.stringify(this.pins()))
      throw new Error(closed);
    const { manifest } = this.current;
    return manifest.id === previousId ? undefined : manifest;
  }

  blob(id: string, digest: string): Buffer {
    return this.reader(id)(digest);
  }

  /** Scoped to one synchronous transfer batch or a private apply which revalidates pins. */
  reader(id: string) {
    const current = this.current;
    if (this.ended || current?.manifest.id !== id || !current || current.pins !== JSON.stringify(this.pins()))
      throw new Error('Preview source changed. Refresh the manifest.');
    return (digest: string) => {
      if (this.ended || this.current !== current) throw new Error(closed);
      const bytes = current.blobs.get(digest);
      if (!bytes) throw new Error('File is outside the current preview.');
      return Buffer.from(bytes);
    };
  }

  close() {
    this.ended = true;
    this.current = undefined;
    void this.worker.terminate();
  }
}

type Fetch = (id: string, digest: string) => Promise<Uint8Array>;

/** Scoped to a single active preview. The only link in this generated tree is its local dependency directory. */
export class NativeMirror {
  readonly path: string;
  private readonly checkout: string;
  private readonly launch: string;
  private readonly identity;
  private current?: MirrorManifest;
  private sizes = new Map<string, number>();
  private ended = false;
  private busy = false;

  constructor(
    private projectId: string,
    checkout: string,
    privateRoot: string,
    private pins: Pins,
  ) {
    checkIdentifier(projectId);
    this.checkout = canonicalDir(checkout);
    this.launch = mirrorFingerprint(this.checkout);
    const parent = canonicalDir(privateRoot);
    const modules = join(this.checkout, 'node_modules');
    if (
      overlaps(parent, this.checkout) ||
      !lstatSync(modules).isDirectory() ||
      keyOf(canonicalDir(modules)) !== keyOf(modules)
    )
      throw new Error('Use a separate private preview directory and local dependencies.');
    this.path = mkdtempSync(join(parent, 'mirror-'));
    this.identity = lstatSync(this.path);
    try {
      symlinkSync(modules, join(this.path, 'node_modules'), 'junction');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get id() {
    return this.current?.id;
  }
  get files(): Readonly<Record<string, string>> {
    return this.current?.files ?? {};
  }

  private owned() {
    const dir = lstatSync(this.path, { throwIfNoEntry: false });
    return (
      dir?.isDirectory() &&
      dir.dev === this.identity.dev &&
      dir.ino === this.identity.ino &&
      canonicalDir(this.path) === this.path
    );
  }

  private check() {
    if (this.ended || !this.owned()) throw new Error(closed);
    const link = join(this.path, 'node_modules');
    if (
      !lstatSync(link).isSymbolicLink() ||
      keyOf(canonicalDir(link)) !== keyOf(join(this.checkout, 'node_modules'))
    )
      throw new Error('Preview dependencies changed.');
  }

  private file(path: string, create: boolean) {
    let dir = this.path;
    for (const part of path.split('/').slice(0, -1)) {
      dir = join(dir, part);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat && create) mkdirSync(dir, { mode: 0o700 });
      else if (!stat?.isDirectory()) throw new Error(invalid);
    }
    const file = join(this.path, path);
    const item = lstatSync(file, { throwIfNoEntry: false });
    if (item && (!item.isFile() || item.nlink !== 1)) throw new Error(invalid);
    return file;
  }

  async apply(raw: unknown, fetch: Fetch): Promise<boolean> {
    if (this.busy) throw new Error('A preview refresh is already running.');
    this.busy = true;
    try {
      this.check();
      const pins = this.pins();
      const pinKey = JSON.stringify(pins);
      const input = raw as MirrorManifest;
      if (!input?.files || Object.keys(input.files).length > mirrorLimits.files) throw new Error(invalid);
      const manifest = validateManifest(raw, pins);
      if (manifest.projectId !== this.projectId || pins.some((p) => manifest.files[p.path] !== p.digest))
        throw new Error(invalid);
      checkDigest(input.launch);
      checkDigest(input.shell);
      if (input.launch !== this.launch || mirrorFingerprint(this.checkout) !== this.launch)
        throw new Error(mismatch);
      if (
        input.shell !== shellDigest(manifest) ||
        Buffer.byteLength(JSON.stringify(manifest)) > mirrorLimits.manifest
      )
        throw new Error(invalid);
      if (manifest.id === this.id) return false;
      const old = this.current;
      const prior = new Map(Object.entries(this.files).map(([file, digest]) => [digest, file]));
      const modes = new Set(manifest.executable);
      const previousModes = new Set(old?.executable);
      const changed = Object.keys(manifest.files).filter(
        (file) => manifest.files[file] !== this.files[file] || modes.has(file) !== previousModes.has(file),
      );
      const needed = new Set([
        ...changed,
        ...launchFiles.filter((file) => Object.hasOwn(manifest.files, file)),
      ]);
      const data: Blobs = new Map();
      const sizes = new Map<string, number>();
      let total = 0,
        index = 0;
      for (const [file, digest] of Object.entries(manifest.files)) {
        if (needed.has(file) && !data.has(digest)) {
          const existing = prior.get(digest);
          const bytes = existing ? readRegular(this.path, existing).bytes : await fetch(manifest.id, digest);
          if (!(bytes instanceof Uint8Array) || bytes.length > mirrorLimits.blob || sha256(bytes) !== digest)
            throw new Error(invalid);
          data.set(digest, Buffer.from(bytes));
        }
        if (excludedPath(file) && needed.has(file)) sourceText(data.get(digest)!);
        const size = data.get(digest)?.length ?? this.sizes.get(digest);
        if (size === undefined || (total += size) > mirrorLimits.bytes) throw new Error(tooLarge);
        sizes.set(digest, size);
        if (++index % 64 === 0) {
          await yieldToDesktop();
          this.check();
        }
      }
      const next = describeMirror(manifest, (digest) => data.get(digest)!);
      this.check();
      if (
        next.launch !== this.launch ||
        mirrorFingerprint(this.checkout) !== this.launch ||
        JSON.stringify(this.pins()) !== pinKey
      )
        throw new Error(mismatch);

      // Finish validating every byte before touching a running renderer. Replace only changed files.
      const removed = Object.keys(this.files).filter((file) => !Object.hasOwn(manifest.files, file));
      try {
        for (const path of removed) {
          const file = this.file(path, false);
          unlinkSync(file);
          for (let dir = dirname(file); dir !== this.path; dir = dirname(dir)) {
            try {
              rmdirSync(dir);
            } catch (error) {
              if (hasCode(error, 'ENOTEMPTY', 'EEXIST')) break;
              throw error;
            }
          }
          if (++index % 32 === 0) {
            await yieldToDesktop();
            this.check();
          }
        }
        for (const path of changed) {
          const file = this.file(path, true);
          const temp = join(dirname(file), '.ziportal-' + randomUUID());
          writeFileSync(temp, data.get(manifest.files[path])!, {
            mode: modes.has(path) ? 0o700 : 0o600,
            flag: 'wx',
          });
          renameSync(temp, file);
          if (++index % 32 === 0) {
            await yieldToDesktop();
            this.check();
          }
        }
        this.check();
        if (JSON.stringify(this.pins()) !== pinKey || mirrorFingerprint(this.checkout) !== this.launch)
          throw new Error(mismatch);
        this.current = next;
        this.sizes = sizes;
        return !old || old.shell !== next.shell;
      } catch (error) {
        this.close();
        throw error;
      }
    } finally {
      this.busy = false;
    }
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    this.current = undefined;
    if (!this.owned()) return;
    const link = join(this.path, 'node_modules');
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    rmSync(this.path, { recursive: true, force: true, maxRetries: 3 });
  }
}
