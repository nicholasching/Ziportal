import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalDestination, canonicalDir, keyOf, overlaps, privateDir, processAlive } from './files.js';
import { checkIdentifier, sha256 } from './manifest.js';
import { assertExternalProfile, initializeRoots, registerSource } from './roots.js';
import type {
  PreviewAdapter,
  PreviewInstance,
  PreviewOptions,
  PreviewProfile,
  PreviewRequest,
  PreviewSession,
  SessionInput,
} from './types.js';

function label(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\x00-\x1f\x7f/\\]/.test(value)) {
    throw new Error('Use a short preview label without a path');
  }
  return value;
}

/** Construct an explicit public projection. Never spread an object containing local bindings. */
export function publicSession(session: PreviewSession): PreviewSession {
  const { id, projectId, hostId, name, configuration } = session;
  for (const part of [id, projectId, hostId]) checkIdentifier(part);
  return {
    id,
    projectId,
    hostId,
    name: label(name),
    configuration: label(configuration),
    ...(typeof session.primary === 'boolean' && { primary: session.primary }),
    ...(session.live === true && { live: true }),
    ...(typeof session.web === 'boolean' && { web: session.web }),
  };
}

function notExpired(expiresAt?: number): void {
  if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt)) {
    throw new Error('Preview request expired. Request a new preview.');
  }
}

export class PreviewRegistry {
  private readonly root: string;
  private readonly adapters = new Map<string, PreviewAdapter>();
  private readonly pending = new Map<
    string,
    {
      projectId: string;
      hostId: string;
      opening: Promise<PreviewInstance>;
      cancellation: AbortController;
    }
  >();

  constructor(
    private readonly db: DatabaseSync,
    privateRoot: string,
  ) {
    this.root = privateDir(privateRoot);
    initializeRoots(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS storage_sessions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, host_id TEXT NOT NULL, checkout TEXT NOT NULL,
        checkout_key TEXT NOT NULL, config TEXT NOT NULL, name TEXT NOT NULL,
        UNIQUE(project_id, host_id, checkout_key, config)
      );
      CREATE TABLE IF NOT EXISTS storage_preferred_session (
        project_id TEXT PRIMARY KEY, session_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS storage_previews (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL, profile TEXT NOT NULL,
        profile_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
        UNIQUE(project_id, session_id, profile)
      );
    `);
  }

  register(input: SessionInput): PreviewSession {
    const { projectId, hostId } = input;
    checkIdentifier(projectId);
    checkIdentifier(hostId);
    const checkout = canonicalDir(input.checkout);
    const configuration = label(input.configuration ?? 'default');
    const name = label(input.name ?? basename(checkout));
    this.assertSeparate(projectId, checkout);
    registerSource(this.db, this.root, checkout);
    const row = this.db
      .prepare(
        `INSERT INTO storage_sessions VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(project_id, host_id, checkout_key, config) DO UPDATE SET
        name=CASE WHEN ? THEN excluded.name ELSE storage_sessions.name END
      RETURNING id, name`,
      )
      .get(
        randomUUID(),
        projectId,
        hostId,
        checkout,
        keyOf(checkout),
        configuration,
        name,
        Number(input.name !== undefined),
      )!;
    return { id: String(row.id), name: String(row.name), projectId, hostId, configuration, checkout };
  }

  assertSeparate(projectId: string, path: string) {
    for (const row of this.db
      .prepare('SELECT checkout FROM storage_sessions WHERE project_id<>?')
      .all(projectId)) {
      if (overlaps(path, String(row.checkout)))
        throw new Error('Folder overlaps a preview source for another project.');
    }
  }

  forget(projectId: string, sessionId: string) {
    this.select(projectId, sessionId);
    if (this.active(projectId).some((instance) => instance.sessionId === sessionId)) {
      throw new Error('Close this preview before removing its source.');
    }
    this.db
      .prepare('DELETE FROM storage_preferred_session WHERE project_id=? AND session_id=?')
      .run(projectId, sessionId);
    this.db.prepare('DELETE FROM storage_sessions WHERE project_id=? AND id=?').run(projectId, sessionId);
  }

  /** Release source selection and checkout bindings. Keep profiles, source protections and files intact. */
  detachProject(projectId: string): void {
    checkIdentifier(projectId);
    const ownTransaction = !this.db.isTransaction;
    if (ownTransaction) this.db.exec('BEGIN IMMEDIATE');
    try {
      if (
        [...this.pending.values()].some((item) => item.projectId === projectId) ||
        this.db.prepare('SELECT 1 FROM storage_previews WHERE project_id=? LIMIT 1').get(projectId)
      ) {
        throw new Error('Close all previews for this project before removing it.');
      }
      this.db.prepare('DELETE FROM storage_preferred_session WHERE project_id=?').run(projectId);
      this.db.prepare('DELETE FROM storage_sessions WHERE project_id=?').run(projectId);
      if (ownTransaction) this.db.exec('COMMIT');
    } catch (error) {
      if (ownTransaction && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  preferred(projectId: string): string | undefined {
    const row = this.db
      .prepare('SELECT session_id FROM storage_preferred_session WHERE project_id=?')
      .get(projectId);
    return row ? String(row.session_id) : undefined;
  }

  list(projectId: string): PreviewSession[] {
    checkIdentifier(projectId);
    return this.db
      .prepare('SELECT * FROM storage_sessions WHERE project_id=? ORDER BY name, id')
      .all(projectId)
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        projectId,
        hostId: String(row.host_id),
        configuration: String(row.config),
        checkout: String(row.checkout),
      }));
  }

  prefer(projectId: string, sessionId?: string): void {
    checkIdentifier(projectId);
    if (sessionId === undefined) {
      this.db.prepare('DELETE FROM storage_preferred_session WHERE project_id=?').run(projectId);
      return;
    }
    this.select(projectId, sessionId);
    this.db
      .prepare('INSERT OR REPLACE INTO storage_preferred_session VALUES (?,?)')
      .run(projectId, sessionId);
  }

  select(projectId: string, sessionId?: string): PreviewSession {
    const sessions = this.list(projectId);
    if (!sessions.length) throw new Error('Register a preview source first');
    if (sessionId === undefined && sessions.length === 1) return sessions[0];
    const selected = sessionId ?? this.preferred(projectId);
    if (selected === undefined) throw new Error('Several preview sessions are available. Select a session.');
    const match = sessions.find((session) => session.id === selected);
    if (!match) throw new Error('Unknown preview session for this project');
    return match;
  }

  private stored(projectId?: string): (PreviewInstance & { transitionPid?: number })[] {
    if (projectId !== undefined) checkIdentifier(projectId);
    return this.db
      .prepare('SELECT payload FROM storage_previews WHERE ? IS NULL OR project_id=? ORDER BY rowid')
      .all(projectId ?? null, projectId ?? null)
      .map((row) => JSON.parse(String(row.payload)) as PreviewInstance);
  }

  active(projectId?: string): PreviewInstance[] {
    return this.stored(projectId).map(({ transitionPid, ...instance }) => instance);
  }

  /** Only an adapter that can prove a preview exited can release its writer reservation. */
  async reconcile(adapter: PreviewAdapter, projectId?: string): Promise<void> {
    if (!adapter.isRunning) return;
    for (const entry of this.stored(projectId)) {
      const { transitionPid, ...instance } = entry;
      if (transitionPid && processAlive(transitionPid)) continue;
      if (!(await adapter.isRunning({ ...instance }))) {
        this.remove(instance);
      } else if (entry.state === 'stopping' && entry.receipt) {
        this.db
          .prepare('UPDATE storage_previews SET payload=? WHERE id=? AND payload=?')
          .run(JSON.stringify({ ...instance, state: 'running' }), instance.id, JSON.stringify(entry));
      }
    }
  }

  private remove(instance: PreviewInstance): void {
    this.db.prepare('DELETE FROM storage_previews WHERE id=?').run(instance.id);
    this.adapters.delete(instance.id);
    if (instance.profile === 'sandbox') {
      // Derive the path from our own random ID, never from a remote session or an adapter receipt.
      checkIdentifier(instance.id);
      const path = join(privateDir(join(this.root, 'sandboxes')), instance.id);
      if (path === instance.profilePath) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /** Signal a natural exit only when the launching adapter can identify the exact instance. */
  exited(instanceId: string, receipt: string): boolean {
    const current = this.active().find((item) => item.id === instanceId);
    if (!current || !receipt || current.receipt !== receipt) return false;
    this.remove(current);
    return true;
  }

  async launch(
    session: PreviewSession,
    profile: PreviewProfile,
    adapter: PreviewAdapter,
    options: PreviewOptions = {},
  ): Promise<PreviewInstance> {
    notExpired(options.expiresAt);
    if (profile !== 'default' && profile !== 'sandbox') throw new Error('Unsupported preview profile');
    if (profile === 'sandbox' && !adapter.supportsSandbox)
      throw new Error('Sandbox isolation is not supported');
    const source = publicSession(session);
    if (session.checkout !== undefined) {
      const registered = this.select(source.projectId, source.id);
      if (
        registered.hostId !== source.hostId ||
        registered.configuration !== source.configuration ||
        registered.checkout !== session.checkout
      )
        throw new Error('Preview source identity changed');
      source.checkout = registered.checkout;
    }
    const key = JSON.stringify([source.projectId, source.id, source.hostId, profile, options.defaultProfile]);
    const pending = this.pending.get(key);
    if (pending) return pending.opening;
    const cancellation = new AbortController();
    const opening = this.open(source, profile, adapter, options, cancellation.signal);
    this.pending.set(key, { projectId: source.projectId, hostId: source.hostId, opening, cancellation });
    try {
      return await opening;
    } finally {
      this.pending.delete(key);
    }
  }

  private async open(
    session: PreviewSession,
    profile: PreviewProfile,
    adapter: PreviewAdapter,
    options: PreviewOptions,
    cancellation: AbortSignal,
  ): Promise<PreviewInstance> {
    const id = randomUUID();
    const { projectId, hostId } = session;
    const sandboxes = privateDir(join(this.root, 'sandboxes'));
    const profilePath = canonicalDestination(
      profile === 'sandbox'
        ? join(sandboxes, id)
        : (options.defaultProfile ?? join(this.root, 'profiles', sha256(projectId))),
    );
    if (profile === 'default' && options.defaultProfile !== undefined) {
      assertExternalProfile(this.db, this.root, profilePath);
    }
    for (const existing of this.active()) {
      const same =
        existing.projectId === projectId && existing.sessionId === session.id && existing.profile === profile;
      const samePath = keyOf(existing.profilePath) === keyOf(profilePath);
      if (!same && !overlaps(existing.profilePath, profilePath)) continue;
      if (existing.projectId !== projectId) throw new Error('Profile in use by another project');
      if (existing.state !== 'running') throw new Error('Preview transition in progress');
      const owner = this.adapters.get(existing.id) ?? adapter;
      if (owner.isRunning && !(await owner.isRunning({ ...existing }))) {
        this.remove(existing);
        continue;
      }
      if (!same || existing.hostId !== hostId || (profile === 'default' && !samePath)) {
        throw new Error('Profile in use. Close its preview or choose an isolated sandbox.');
      }
      cancellation.throwIfAborted();
      notExpired(options.expiresAt);
      await owner.focus?.({ ...existing });
      return existing;
    }

    const instance: PreviewInstance = {
      id,
      projectId,
      sessionId: session.id,
      hostId,
      profile,
      profilePath,
      startedAt: Date.now(),
      state: 'starting',
    };
    // A different process may detach this checkout while the prior writer is being checked.
    // Reserve against the same registration atomically. Remote sessions have no local checkout.
    const reserved = this.db
      .prepare(
        `INSERT OR IGNORE INTO storage_previews
        SELECT ?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (
          SELECT 1 FROM storage_sessions WHERE id=? AND project_id=? AND host_id=? AND checkout=? AND config=?
        )`,
      )
      .run(
        id,
        projectId,
        session.id,
        profile,
        keyOf(profilePath),
        JSON.stringify({ ...instance, transitionPid: process.pid }),
        session.checkout ?? null,
        session.id,
        projectId,
        hostId,
        session.checkout ?? null,
        session.configuration,
      );
    if (!reserved.changes)
      throw new Error('Profile or preview already in use, or source no longer registered');
    const request = (): PreviewRequest => ({
      ...instance,
      expiresAt: options.expiresAt,
      native: options.native,
      incoming: options.incoming,
      session: { ...session },
    });
    try {
      notExpired(options.expiresAt);
      await adapter.validate(request());
      cancellation.throwIfAborted();
      notExpired(options.expiresAt);
      privateDir(profilePath);
      const receipt = await adapter.start(request());
      if (typeof receipt !== 'string' || !receipt || receipt.length > 16_384) {
        throw new Error('Missing or invalid preview control receipt');
      }
      instance.receipt = receipt;
      instance.state = 'running';
      this.db.prepare('UPDATE storage_previews SET payload=? WHERE id=?').run(JSON.stringify(instance), id);
      this.adapters.set(id, adapter);
      cancellation.throwIfAborted();
      return instance;
    } catch (error) {
      if (instance.receipt) await adapter.stop({ ...instance });
      this.remove(instance);
      throw error;
    }
  }

  async stop(instanceId: string, adapter?: PreviewAdapter): Promise<boolean> {
    const current = this.active().find((item) => item.id === instanceId);
    if (!current) return false;
    const owner = this.adapters.get(instanceId) ?? adapter;
    if (!owner) throw new Error('Reopen the authenticated preview adapter to stop this instance');
    if (current.state !== 'running') throw new Error('Preview transition in progress');
    const before = JSON.stringify(current);
    const transition = JSON.stringify({ ...current, state: 'stopping', transitionPid: process.pid });
    const change = this.db.prepare('UPDATE storage_previews SET payload=? WHERE id=? AND payload=?');
    if (!change.run(transition, instanceId, before).changes) throw new Error('Preview state changed');
    try {
      if (!owner.isRunning || (await owner.isRunning({ ...current }))) await owner.stop({ ...current });
    } catch (error) {
      change.run(before, instanceId, transition);
      throw error;
    }
    this.remove(current);
    return true;
  }

  async disconnect(hostId: string, adapter?: PreviewAdapter): Promise<void> {
    checkIdentifier(hostId);
    const pending = [...this.pending.values()].filter((item) => item.hostId === hostId);
    for (const item of pending) item.cancellation.abort(new Error('Preview source disconnected'));
    await Promise.allSettled(pending.map((item) => item.opening));
    const hosted = this.active().filter((instance) => instance.hostId === hostId);
    await Promise.all(hosted.map((instance) => this.stop(instance.id, adapter)));
  }
}
