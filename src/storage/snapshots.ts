import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { captureSource } from './capture.js';
import { canonicalDir, privateDir, readRegular } from './files.js';
import {
  checkDigest,
  checkIdentifier,
  MAX_FILE_BYTES,
  MAX_SOURCE_BYTES,
  sha256,
  validateManifest,
  excludedPath,
  reviewedEntries,
  sourceText,
} from './manifest.js';
import { ManagedStores } from './managed.js';
import { initializeRoots, registerSource } from './roots.js';
import type {
  CaptureOptions,
  Publication,
  SnapshotManifest,
  SourcePin,
  StoreStatus,
  SyncOptions,
  SyncResult,
  Workspace,
} from './types.js';

export class SnapshotStore {
  readonly root: string;
  private readonly objects: string;
  private readonly managed: ManagedStores;
  private cache?: { projectId: string; snapshotId: string; digests: Set<string>; reviewed: Set<string> };

  constructor(
    private readonly db: DatabaseSync,
    privateRoot: string,
    private readonly trustedSources: (projectId: string) => readonly SourcePin[] = () => [],
  ) {
    this.root = privateDir(privateRoot);
    this.objects = privateDir(join(this.root, 'objects'));
    initializeRoots(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS storage_snapshots (
        project_id TEXT NOT NULL, id TEXT NOT NULL, manifest TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );
      CREATE TABLE IF NOT EXISTS storage_publications (
        seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, snapshot_id TEXT NOT NULL,
        name TEXT NOT NULL, published_at INTEGER NOT NULL, verified INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS storage_latest ON storage_publications (project_id, seq);
    `);
    this.managed = new ManagedStores(db, this, (project, id) => this.stored(project, id, true));
  }

  capture(projectId: string, source: string, options: CaptureOptions = {}): SnapshotManifest {
    checkIdentifier(projectId);
    const root = canonicalDir(source);
    registerSource(this.db, this.root, root);
    const input = captureSource(
      projectId,
      root,
      options,
      (digest, bytes) => this.putBlob(digest, bytes),
      this.trustedSources(projectId),
    );
    return this.save(this.validate(projectId, input));
  }

  validate(projectId: string, input: unknown) {
    const manifest = validateManifest(input, this.trustedSources(projectId));
    if (manifest.projectId !== projectId) throw new Error('Incorrect manifest identity');
    return manifest;
  }

  private save(entry: SnapshotManifest): SnapshotManifest {
    this.db
      .prepare('INSERT OR IGNORE INTO storage_snapshots VALUES (?, ?, ?)')
      .run(entry.projectId, entry.id, JSON.stringify(entry));
    // Repeated captures use the original creation timestamp even across processes.
    return this.manifest(entry.projectId, entry.id);
  }

  manifest(projectId: string, snapshotId: string): SnapshotManifest {
    return this.stored(projectId, snapshotId, false);
  }

  private stored(projectId: string, snapshotId: string, localComparison: boolean): SnapshotManifest {
    checkIdentifier(projectId);
    checkDigest(snapshotId);
    const row = this.db
      .prepare('SELECT manifest FROM storage_snapshots WHERE project_id=? AND id=?')
      .get(projectId, snapshotId);
    if (!row) throw new Error('Snapshot not found for this project');
    const saved = JSON.parse(String(row.manifest)) as SnapshotManifest;
    // Previously installed local trees still need an integrity check after a pin
    // changes. Never use retired metadata to authorize a read or activation.
    const entry = localComparison
      ? validateManifest(saved, reviewedEntries(saved.files))
      : this.validate(projectId, saved);
    if (entry.projectId !== projectId || entry.id !== snapshotId)
      throw new Error('Incorrect manifest identity');
    return entry;
  }

  private readObject(digest: string): Buffer {
    checkDigest(digest);
    const { bytes } = readRegular(this.objects, digest.slice(0, 2) + '/' + digest);
    if (sha256(bytes) !== digest) throw new Error('Corrupt source object');
    return bytes;
  }

  readBlob(projectId: string, snapshotId: string, digest: string): Buffer {
    // Possession of a hash alone is never sufficient. The transport also checks device membership.
    if (this.cache?.projectId !== projectId || this.cache?.snapshotId !== snapshotId) {
      const manifest = this.manifest(projectId, snapshotId);
      const reviewed = new Set(reviewedEntries(manifest.files).map((entry) => entry.digest));
      this.cache = { projectId, snapshotId, digests: new Set(Object.values(manifest.files)), reviewed };
    }
    if (!this.cache.digests.has(digest)) throw new Error('Object is outside this project snapshot');
    if (this.cache.reviewed.has(digest)) this.manifest(projectId, snapshotId);
    return this.readObject(digest);
  }

  putBlob(digest: string, bytes: Uint8Array): void {
    checkDigest(digest);
    if (bytes.byteLength > MAX_FILE_BYTES || sha256(bytes) !== digest)
      throw new Error('Invalid source object');
    const bucket = privateDir(join(this.objects, digest.slice(0, 2)));
    const file = join(bucket, digest);
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current) {
      if (!current.isFile()) throw new Error('Refusing an unsafe object path');
      if (current.size === bytes.byteLength && readRegular(bucket, digest).bytes.equals(bytes)) return;
    }
    const temp = join(bucket, '.incoming-' + randomUUID());
    try {
      writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  missing(input: SnapshotManifest): string[] {
    const manifest = this.validate(input.projectId, input);
    const needed: string[] = [];
    for (const digest of new Set(Object.values(manifest.files))) {
      try {
        this.readObject(digest);
      } catch {
        needed.push(digest);
      }
    }
    return needed;
  }

  importManifest(input: SnapshotManifest): SnapshotManifest {
    const manifest = this.validate(input.projectId, input);
    const sizes = new Map<string, number>();
    let total = 0;
    for (const [path, digest] of Object.entries(manifest.files)) {
      const reviewed = excludedPath(path);
      const bytes = reviewed || !sizes.has(digest) ? this.readObject(digest) : undefined;
      if (reviewed) sourceText(bytes!);
      const size = bytes?.length ?? sizes.get(digest)!;
      sizes.set(digest, size);
      total += size;
      if (total > MAX_SOURCE_BYTES) throw new Error('Snapshot exceeds size limit');
    }
    return this.save(manifest);
  }

  /** The caller must check policy evidence before granting a verified publication. */
  publish(projectId: string, snapshotId: string, name: string, verified = false): Publication {
    this.manifest(projectId, snapshotId);
    if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error('Invalid publication name');
    }
    if (typeof verified !== 'boolean') throw new Error('Invalid verification decision');
    const publishedAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO storage_publications
      (project_id, snapshot_id, name, published_at, verified) VALUES (?,?,?,?,?)`,
      )
      .run(projectId, snapshotId, name, publishedAt, Number(verified));
    return { projectId, snapshotId, name, publishedAt, verified };
  }

  latest(projectId: string, allowPreview = false): Publication | undefined {
    checkIdentifier(projectId);
    const row = this.db
      .prepare(
        `SELECT * FROM storage_publications WHERE project_id=? AND (verified=1 OR ?=1)
      ORDER BY seq DESC LIMIT 1`,
      )
      .get(projectId, Number(allowPreview === true));
    if (!row) return undefined;
    return {
      projectId,
      snapshotId: String(row.snapshot_id),
      name: String(row.name),
      publishedAt: Number(row.published_at),
      verified: row.verified === 1,
    };
  }

  workspace(projectId: string, snapshotId: string): Workspace {
    const manifest = this.manifest(projectId, snapshotId);
    const base = mkdtempSync(join(privateDir(join(this.root, 'scratch')), 'job-'));
    const dispose = () => rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    try {
      const path = privateDir(join(base, 'source'));
      const profile = privateDir(join(base, 'profile'));
      const executable = new Set(manifest.executable);
      for (const [file, digest] of Object.entries(manifest.files)) {
        const target = join(path, file);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, this.readObject(digest), {
          mode: executable.has(file) ? 0o700 : 0o600,
          flag: 'wx',
        });
      }
      return { path, profile, dispose };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  /** Call inside the same immediate transaction as the project registry change. */
  assertCanDetach(projectId: string): void {
    this.managed.assertIdle(projectId);
  }

  assertDestination(projectId: string, destination: string): string {
    return this.managed.assertDestination(projectId, destination);
  }

  /** Read-only proof for restoring a binding to the same project. New folders need ordinary enrollment. */
  verifiedDestination(projectId: string, path: string): string | undefined {
    return this.managed.verifiedDestination(projectId, path);
  }

  status(projectId: string, destination: string): StoreStatus {
    return this.managed.status(projectId, destination);
  }

  sync(
    projectId: string,
    snapshotId: string,
    destination: string,
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    return this.managed.update(projectId, destination, snapshotId, options);
  }

  rollback(projectId: string, destination: string, options: SyncOptions = {}): Promise<SyncResult> {
    return this.managed.update(projectId, destination, undefined, options);
  }

  recover(projectId: string, destination: string): StoreStatus {
    return this.managed.recover(projectId, destination);
  }
}
