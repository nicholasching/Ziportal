import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildCandidate,
  delta,
  dependencyKey,
  directoryId,
  verifyTree,
  type Copy,
  type Version,
} from './deployment.js';
import { checkRecoveredDependencies, dependenciesMatch } from './dependencies.js';
import { canonicalDestination, hasGitAncestor, keyOf, overlaps, privateDir, processAlive } from './files.js';
import { checkIdentifier } from './manifest.js';
import { metadata } from './roots.js';
import type { SnapshotStore } from './snapshots.js';
import type { StoreStatus, SyncOptions, SyncResult } from './types.js';

interface Slot {
  name: string;
  version: Version;
}
interface Layout {
  current?: Version;
  previous?: Slot;
  spare?: Slot;
  updatedAt?: number;
}

type Journal =
  | { action: 'building'; candidate: string; profile: string }
  | {
      action: 'installing';
      candidate: string;
      archive: string;
      rollback: boolean;
      hadDestination: boolean;
      originalId?: string;
      next: Layout;
    };

interface Lock {
  projectId: string;
  destination: string;
  key: string;
  token: string;
  meta: string;
  marker: string;
  layout: Layout;
  journal?: Journal;
}

function slot(lock: Lock, name: string): string {
  if (!/^(?:slot|profile)-[0-9a-f-]{36}$/.test(name)) throw new Error('Invalid staging directory');
  checkOwner(lock);
  return join(lock.meta, name);
}

function checkOwner(lock: Pick<Lock, 'meta' | 'marker'>): void {
  const marker = join(lock.meta, 'owner');
  if (
    !fs.lstatSync(lock.meta, { throwIfNoEntry: false })?.isDirectory() ||
    keyOf(fs.realpathSync.native(lock.meta)) !== keyOf(lock.meta) ||
    !fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
    fs.statSync(marker).size !== lock.marker.length ||
    fs.readFileSync(marker, 'utf8') !== lock.marker
  ) {
    throw new Error('Unrecognized snapshot staging directory. Files preserved.');
  }
}

function present(path: string): boolean {
  return !!fs.lstatSync(path, { throwIfNoEntry: false });
}

function empty(path: string): boolean {
  return !present(path) || (fs.lstatSync(path).isDirectory() && !fs.readdirSync(path).length);
}

function removePrivate(path: string): void {
  fs.rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

function checkStopped(destination: string): void {
  if (present(join(destination, '.ziportal-running'))) {
    throw new Error('Close the running application before activating a snapshot');
  }
}

export class ManagedStores {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: SnapshotStore,
    private readonly installedMetadata: SnapshotStore['manifest'],
  ) {}

  private row(projectId: string, destination: string) {
    checkIdentifier(projectId);
    const row = this.db.prepare('SELECT * FROM storage_managed WHERE key=?').get(keyOf(destination));
    if (row && row.project_id !== projectId) throw new Error('Snapshot folder belongs to another project');
    return row;
  }

  /** Check every binding, including earlier destinations, without reclaiming a lock or journal. */
  assertIdle(projectId: string): void {
    checkIdentifier(projectId);
    const rows = this.db
      .prepare('SELECT owner, pid, journal FROM storage_managed WHERE project_id=?')
      .all(projectId);
    for (const row of rows) {
      const pid = Number(row.pid);
      if (row.owner !== null && (!Number.isSafeInteger(pid) || pid < 1 || processAlive(pid))) {
        throw new Error('A snapshot update is in progress. Wait for it to finish.');
      }
      if (row.journal !== null) {
        throw new Error('Recover the interrupted snapshot update before changing this project.');
      }
    }
  }

  assertDestination(projectId: string, input: string): string {
    const destination = canonicalDestination(input);
    const row = this.row(projectId, destination);
    if (hasGitAncestor(destination))
      throw new Error('Refusing to manage a Git checkout or any folder inside it');
    if (
      overlaps(destination, this.store.root) ||
      destination.split(sep).some((part) => /^\.ziportal(?:-|$)/i.test(part))
    ) {
      throw new Error('Keep the snapshot folder separate from application data');
    }
    for (const { path } of this.db.prepare('SELECT path FROM storage_sources').all()) {
      if (overlaps(destination, String(path))) throw new Error('Snapshot folder overlaps a source checkout');
    }
    for (const other of this.db.prepare('SELECT key, destination FROM storage_managed').all()) {
      if (other.key !== keyOf(destination) && overlaps(destination, String(other.destination))) {
        throw new Error('Snapshot folders cannot overlap');
      }
    }
    if (!row && (!empty(destination) || present(metadata(destination)))) {
      throw new Error('Choose a new or empty local snapshot folder');
    }
    return destination;
  }

  /** Reattach only a previously activated, unchanged directory. Never create or recover a slot here. */
  verifiedDestination(projectId: string, input: string): string | undefined {
    const destination = this.assertDestination(projectId, input);
    const row = this.row(projectId, destination);
    if (!row) return;
    this.assertIdle(projectId);
    if (
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='storage_previews'").get() &&
      this.db.prepare('SELECT 1 FROM storage_previews WHERE project_id=? LIMIT 1').get(projectId)
    ) {
      throw new Error('Close all previews for this project before reconnecting its snapshot folder.');
    }
    checkStopped(destination);
    const owner = { meta: metadata(destination), marker: String(row.marker) };
    checkOwner(owner);
    const { current } = JSON.parse(String(row.layout)) as Layout;
    if (!current && empty(destination)) return;
    if (
      !current?.directoryId ||
      !present(destination) ||
      keyOf(String(row.destination)) !== keyOf(destination)
    ) {
      throw new Error('Cannot verify the original snapshot directory. Files preserved.');
    }
    const manifest = this.installedMetadata(projectId, current.snapshotId);
    const modules = verifyTree(destination, manifest, current.directoryId);
    checkRecoveredDependencies(destination, modules, current);
    // Recheck external state after hashing a potentially large dependency tree.
    checkOwner(owner);
    checkStopped(destination);
    if (canonicalDestination(input) !== destination || directoryId(destination) !== current.directoryId) {
      throw new Error('Snapshot directory changed during verification. Files preserved.');
    }
    return destination;
  }

  status(projectId: string, input: string): StoreStatus {
    const destination = canonicalDestination(input);
    const row = this.row(projectId, destination);
    const state: Layout = row ? JSON.parse(String(row.layout)) : {};
    return {
      projectId,
      destination,
      recoveryPending: !!row?.journal,
      snapshotId: state.current?.snapshotId,
      previousId: state.previous?.version.snapshotId,
      updatedAt: state.updatedAt,
    };
  }

  /** The owner token serializes updates across processes without holding a SQLite transaction during I/O. */
  private acquire(projectId: string, input: string): Lock {
    if (this.db.isTransaction)
      throw new Error('A snapshot update requires independent durable journal commits');
    const destination = this.assertDestination(projectId, input);
    fs.mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    if (canonicalDestination(input) !== destination) throw new Error('Destination changed before update');
    const key = keyOf(destination);
    const token = randomUUID();
    const meta = metadata(destination);
    this.db
      .prepare('INSERT OR IGNORE INTO storage_managed(key,destination,project_id,marker) VALUES(?,?,?,?)')
      .run(key, destination, projectId, randomUUID());
    const owner = this.row(projectId, destination)!;
    if (owner.owner && processAlive(Number(owner.pid)))
      throw new Error('Snapshot update already in progress');
    // A fast writer can acquire and release between SELECT and UPDATE. Always use the
    // layout returned by the successful lock acquisition, even if the prior owner was null.
    const row = this.db
      .prepare(
        `UPDATE storage_managed SET owner=?,pid=? WHERE key=? AND owner IS ?
      RETURNING marker,layout,journal`,
      )
      .get(token, process.pid, key, owner.owner);
    if (!row) throw new Error('Snapshot update already in progress');
    try {
      const marker = join(meta, 'owner');
      if (row.layout === '{}' && !row.journal && empty(meta)) {
        if (!present(meta)) fs.mkdirSync(meta, { mode: 0o700 });
        fs.writeFileSync(marker, String(row.marker), { flag: 'wx', mode: 0o600, flush: true });
      }
      const lock: Lock = {
        key,
        destination,
        meta,
        token,
        projectId,
        marker: String(row.marker),
        layout: JSON.parse(String(row.layout)),
        journal: row.journal ? JSON.parse(String(row.journal)) : undefined,
      };
      checkOwner(lock);
      return lock;
    } catch (error) {
      this.release({ key, token });
      throw error;
    }
  }

  private release({ key, token }: Pick<Lock, 'key' | 'token'>): void {
    this.db.prepare('UPDATE storage_managed SET owner=NULL,pid=NULL WHERE key=? AND owner=?').run(key, token);
  }

  private save(lock: Lock, layout: Layout, journal?: Journal): void {
    const updated = this.db
      .prepare('UPDATE storage_managed SET layout=?,journal=? WHERE key=? AND owner=?')
      .run(JSON.stringify(layout), journal ? JSON.stringify(journal) : null, lock.key, lock.token);
    if (!updated.changes) throw new Error('Lost the snapshot update lock');
    lock.layout = layout;
    lock.journal = journal;
  }

  /** Crash between the two renames restores the old directory. A completed swap rolls forward. */
  private reconcile(lock: Lock): void {
    const { destination, journal } = lock;
    if (!journal) return;
    const candidate = slot(lock, journal.candidate);
    if (journal.action === 'building') {
      removePrivate(slot(lock, journal.profile));
      removePrivate(candidate);
    } else {
      const archive = slot(lock, journal.archive);
      if (!present(candidate) && present(destination) && (!journal.hadDestination || present(archive))) {
        const installed = journal.next.current;
        if (!installed) throw new Error('Incomplete snapshot recovery journal');
        const copy = this.copy(lock, installed, destination);
        checkRecoveredDependencies(destination, copy.modules, installed);
        if (journal.originalId && directoryId(archive) !== journal.originalId) {
          throw new Error('Snapshot archive was replaced. Files preserved.');
        }
        const initial = !lock.layout.current;
        this.save(lock, journal.next);
        if (journal.hadDestination && initial && empty(archive)) fs.rmdirSync(archive);
        return;
      }
      if (present(archive)) {
        if (present(destination))
          throw new Error('Snapshot recovery found an unexpected destination. Files preserved.');
        const identity = directoryId(archive);
        if (journal.originalId && identity !== journal.originalId)
          throw new Error('Snapshot archive was replaced. Files preserved.');
        fs.renameSync(archive, destination);
      }
      if (journal.hadDestination && !present(destination))
        throw new Error('Previous snapshot folder is missing');
      if (journal.originalId && directoryId(destination) !== journal.originalId) {
        throw new Error('Previous snapshot directory was replaced. Files preserved.');
      }
      if (!journal.rollback) removePrivate(candidate);
    }
    this.save(lock, lock.layout);
  }

  recover(projectId: string, input: string): StoreStatus {
    const current = this.status(projectId, input);
    if (!current.recoveryPending) return current;
    const lock = this.acquire(projectId, input);
    try {
      checkStopped(lock.destination);
      this.reconcile(lock);
      return this.status(projectId, lock.destination);
    } finally {
      this.release(lock);
    }
  }

  private copy(lock: Lock, version: Version, directory: string): Copy {
    const manifest = this.installedMetadata(lock.projectId, version.snapshotId);
    const modules = verifyTree(directory, manifest, version.directoryId);
    return { version, directory, manifest, modules };
  }

  private async prepare(lock: Lock, id: string, options: SyncOptions, active?: Copy) {
    const manifest = this.store.manifest(lock.projectId, id);
    const spare = lock.layout.spare;
    const candidate = spare?.name ?? 'slot-' + randomUUID();
    const directory = slot(lock, candidate);
    const reusable = spare && this.copy(lock, spare.version, directory);
    const profile = 'profile-' + randomUUID();
    this.save(lock, { ...lock.layout, spare: undefined }, { action: 'building', candidate, profile });
    if (!spare) fs.mkdirSync(directory, { mode: 0o700 });
    const scratch = privateDir(slot(lock, profile));
    try {
      const built = await buildCandidate(
        this.store,
        { path: directory, profile: scratch, manifest },
        options,
        active,
        reusable,
      );
      return { ...built, directory, candidate, manifest };
    } finally {
      removePrivate(slot(lock, profile));
    }
  }

  private restore(lock: Lock, options: SyncOptions) {
    const old = lock.layout.previous;
    if (!old) throw new Error('No retained snapshot to restore');
    const copy = this.copy(lock, old.version, slot(lock, old.name));
    if (
      old.version.preparedFor &&
      old.version.preparedFor !== dependencyKey(copy.manifest, options.toolchain)
    ) {
      throw new Error('Retained dependencies require their original toolchain');
    }
    return { ...copy, candidate: old.name, prepared: false };
  }

  async update(
    projectId: string,
    input: string,
    id: string | undefined,
    options: SyncOptions,
  ): Promise<SyncResult> {
    const lock = this.acquire(projectId, input);
    const { destination } = lock;
    let recovered = false;
    try {
      const assertIdle = async () => {
        if (await options.isRunning?.(destination))
          throw new Error('Close the running application before activating a snapshot');
        checkStopped(destination);
      };
      await assertIdle();
      this.reconcile(lock);
      recovered = true;
      const { layout } = lock;
      const active = layout.current && this.copy(lock, layout.current, destination);
      if (!active && !empty(destination)) throw new Error('Refusing to adopt an existing folder');
      const requestedId = id ?? layout.previous?.version.snapshotId;
      if (!requestedId) throw new Error('No retained snapshot to restore');
      const requested = this.store.manifest(projectId, requestedId);
      await options.validate?.(structuredClone(requested), active && structuredClone(active.manifest));
      const rollback = id === undefined;
      const previousKey = active?.version.preparedFor;
      if (active && !rollback)
        active.intact = await dependenciesMatch(destination, active.modules, active.version);
      if (
        !rollback &&
        active?.manifest.id === requestedId &&
        (previousKey ? previousKey === dependencyKey(requested, options.toolchain) : !options.prepare) &&
        active.intact
      ) {
        // Retain the actual previous version and avoid rewriting an unchanged tree.
        return {
          ...this.status(projectId, destination),
          snapshotId: requestedId,
          prepared: false,
          changedFiles: 0,
          removedFiles: 0,
          writtenBytes: 0,
        };
      }
      const ready = rollback
        ? this.restore(lock, options)
        : await this.prepare(lock, requestedId, options, active);
      const modules = verifyTree(ready.directory, ready.manifest, ready.version.directoryId);
      if (!(await dependenciesMatch(ready.directory, modules, ready.version))) {
        throw new Error(
          rollback
            ? 'Retained dependencies changed. Keep the current snapshot.'
            : 'Dependencies changed during validation',
        );
      }
      const changes = delta(active?.manifest, ready.manifest, ready.directory);
      await assertIdle();
      if (this.assertDestination(projectId, destination) !== destination)
        throw new Error('Snapshot destination changed');
      if (active) verifyTree(destination, active.manifest, active.version.directoryId);
      else if (!empty(destination)) throw new Error('Content appeared in the destination during preparation');
      verifyTree(ready.directory, ready.manifest, ready.version.directoryId);
      this.store.manifest(projectId, requestedId);

      const archive = 'slot-' + randomUUID();
      // A repaired dependency tree must not displace the last usable rollback copy.
      const archived = layout.current ? { name: archive, version: layout.current } : undefined;
      const repair = active?.intact === false;
      const next: Layout = {
        current: ready.version,
        previous: repair ? layout.previous : archived,
        spare: rollback ? layout.spare : repair ? archived : layout.previous,
        updatedAt: Date.now(),
      };
      const hadDestination = present(destination);
      const originalId = hadDestination ? directoryId(destination) : undefined;
      checkOwner(lock);
      checkStopped(destination);
      this.save(lock, lock.layout, {
        action: 'installing',
        candidate: ready.candidate,
        archive,
        rollback,
        hadDestination,
        originalId,
        next,
      });
      if (hadDestination) {
        const old = slot(lock, archive);
        fs.renameSync(destination, old);
        if (active) verifyTree(old, active.manifest, active.version.directoryId);
        else if (!empty(old)) throw new Error('Content appeared in the destination during activation');
      }
      fs.renameSync(ready.directory, destination);
      this.save(lock, next);
      if (hadDestination && !active) fs.rmdirSync(slot(lock, archive));
      return {
        ...this.status(projectId, destination),
        snapshotId: ready.manifest.id,
        prepared: ready.prepared,
        ...changes,
      };
    } catch (error) {
      if (recovered) this.reconcile(lock);
      throw error;
    } finally {
      this.release(lock);
    }
  }
}
