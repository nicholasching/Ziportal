import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { atomic, initialize } from './db.js';
import { deviceName } from '../device-name.js';
import type {
  Assignment,
  Attempt,
  Capabilities,
  Completion,
  Credentials,
  ExecutionPhase,
  Extension,
  Job,
  Lease,
  Outcome,
  QueueEvent,
  QueueOptions,
  QueueWait,
  Resources,
  Result,
  Snooze,
  Submission,
  WorkerClient,
  WorkerInfo,
} from './types.js';
import * as validate from './validation.js';
import { missingRequirements } from './requirements.js';
import { deny, ensure, identifier, identifiers, positive } from './validation.js';

type Row = Record<string, SQLOutputValue>;
type WorkerAuth = { workerId: string; projects: string[]; hash: string | null };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function job(row: Row): Job {
  const value: Job = {
    ...JSON.parse(String(row.submission)),
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.retirement ?? row.status,
    ...(row.superseded_by != null && { supersededBy: Number(row.superseded_by) }),
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
  };
  if (row.attempt_id !== null) value.attemptId = String(row.attempt_id);
  if (row.worker_id !== null) value.workerId = String(row.worker_id);
  if (row.lease_until !== null) value.leaseUntil = Number(row.lease_until);
  if (row.phase && row.status === 'running') value.phase = JSON.parse(String(row.phase));
  return value;
}

function attempt(row: Row): Attempt {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    workerId: String(row.worker_id),
    environment: JSON.parse(String(row.environment)),
    startedAt: Number(row.started_at),
    leaseUntil: Number(row.lease_until),
    status: row.status as Attempt['status'],
    ...(row.ended_at !== null && { endedAt: Number(row.ended_at) }),
  };
}

function eligible(task: Job, workerId: string, report: Capabilities): boolean {
  const target = task.target;
  if (target.workerId && target.workerId !== workerId) return false;
  if (target.platform !== 'any' && target.platform !== report.platform) return false;
  if (target.arch && target.arch !== report.arch) return false;
  if (target.desktop && !report.desktop) return false;
  if (target.toolchain && target.toolchain !== report.toolchain) return false;
  if (target.runtimes?.some((r) => !report.runtimes?.includes(r))) return false;
  return (
    validate.isFixture(task.checkId) ||
    (!missingRequirements(task.requirements, report).length &&
      !!report.trusted?.some(
        (check) =>
          check.projectId === task.projectId &&
          check.checkId === task.checkId &&
          check.policyVersion === task.policyVersion,
      ))
  );
}

/** Display hint only. Claims recheck live capacity, grants and reservations across all projects. */
export function nextWaiting(history: readonly Job[], workers: readonly WorkerInfo[]) {
  const online = workers.filter((w) => w.online && !w.revoked && w.snooze === null);
  const running = history.filter((job) => job.status === 'running');
  let firstEligible: Job | undefined;
  // History is newest first. Claims walk insertion order, even for retries and simultaneous jobs.
  for (let i = history.length - 1; i >= 0; i--) {
    const job = history[i];
    if (job.status !== 'pending') continue;
    for (const worker of online) {
      const report = worker.capabilities;
      if (!report || report.unavailable || !eligible(job, worker.id, report)) continue;
      firstEligible ??= job;
      const { cpu, memoryMb, exclusive } = job.resources;
      if (cpu > report.capacity.cpu || memoryMb > report.capacity.memoryMb) continue;
      if (
        exclusive?.length &&
        running.some(
          (other) =>
            other.workerId === worker.id && other.resources.exclusive?.some((key) => exclusive.includes(key)),
        )
      )
        continue;
      return job;
    }
  }
  // A busy worker may have no free slots until its current work finishes.
  return firstEligible;
}

function pauseReason(unavailable: string) {
  switch (unavailable) {
    case 'Testing off':
      return 'off';
    case 'Snoozed':
      return 'snoozed';
    case 'Battery cutoff':
      return 'battery';
    case 'Unknown power state':
      return 'power';
    default:
      return 'paused';
  }
}

function recordWait(waits: QueueWait[], reason: QueueWait) {
  const group = waits.find((w) => w.kind === reason.kind);
  if (!group) return waits.push(reason);
  group.count++;
  // The smallest budget that could release at least one check in this group.
  if ('needed' in group && 'needed' in reason) group.needed = Math.min(group.needed, reason.needed);
}

function snooze(row: Row, now: number, plugged?: boolean): Snooze | null {
  if (row.snooze === null) return null;
  const until: Snooze = JSON.parse(String(row.snooze));
  if (until === 'plugged' && plugged) return null;
  if (typeof until === 'number' && until <= now) return null;
  return until;
}

/**
 * Local coordinator authority. Remote peers only ever see a WorkerClient.
 * Claims, expiration, completion and revocation serialize in the same SQLite writer.
 */
export class Queue {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #leaseMs: number;
  readonly #maxAttempts: number;
  readonly #offlineMs: number;
  readonly #presence = new Map<
    string,
    { lastSeen: number; capabilities: Capabilities; projects: string[] }
  >();

  constructor(db: DatabaseSync, options: QueueOptions = {}) {
    this.#db = db;
    this.#now = options.now ?? Date.now;
    this.#leaseMs = positive(options.leaseMs ?? 60_000, 'lease duration');
    this.#maxAttempts = positive(options.maxAttempts ?? 3, 'attempt limit');
    this.#offlineMs = positive(options.offlineMs ?? 30_000, 'offline threshold');
    initialize(db);
  }

  submit(input: Submission): Job {
    const normalized = validate.submission(input);
    const { projectId, snapshotId, checkId, target, dedupeKey, policyVersion, resources } = normalized;
    const key =
      dedupeKey === undefined
        ? null
        : hash(
            JSON.stringify([
              projectId,
              snapshotId,
              checkId,
              target,
              policyVersion,
              resources,
              dedupeKey,
              !!normalized.clean,
              ...(normalized.requirements ? [normalized.requirements] : []),
            ]),
          );
    return atomic(this.#db, () => {
      this.#requireTracked([projectId]);
      const now = this.#now();
      this.#expire(now);
      if (key) {
        const duplicate = this.#db.prepare('SELECT * FROM queue_jobs WHERE dedupe=?').get(key);
        if (duplicate) return job(duplicate);
      }
      const row = this.#db
        .prepare(
          `
        INSERT INTO queue_jobs(id,project_id,submission,dedupe,created_at,updated_at,status,max_attempts)
        VALUES (?,?,?,?,?,?,'pending',?) RETURNING *
      `,
        )
        .get(randomUUID(), projectId, JSON.stringify(normalized), key, now, now, this.#maxAttempts)!;
      return job(row);
    });
  }

  /** Read the current queue without recovering leases during a cancellation preview. */
  pending(projectId: string, jobId?: string): Job[] {
    return this.#db
      .prepare(
        "SELECT * FROM queue_jobs WHERE project_id=? AND status='pending' AND (? IS NULL OR id=?) ORDER BY rowid",
      )
      .all(identifier(projectId), jobId ?? null, jobId ?? null)
      .map(job);
  }

  cancel(projectId: string, jobId: string): Job {
    return atomic(this.#db, () => {
      const row = this.#db
        .prepare(
          `
        UPDATE queue_jobs SET status='exhausted', retirement='cancelled', dedupe=NULL, updated_at=?
        WHERE project_id=? AND id=? AND status='pending' RETURNING *
      `,
        )
        .get(this.#now(), identifier(projectId), identifier(jobId));
      if (!row) throw new Error('Only a queued check in this project can be cancelled.');
      return job(row);
    });
  }

  list(projectId: string, limit?: number): Job[] {
    this.#recover();
    return this.#db
      .prepare('SELECT * FROM queue_jobs WHERE project_id=? ORDER BY rowid DESC LIMIT ?')
      .all(identifier(projectId), limit === undefined ? -1 : positive(limit, 'job limit', 0))
      .map(job);
  }

  inspect(projectId: string, jobId: string): Job | null {
    this.#recover();
    const row = this.#db
      .prepare('SELECT * FROM queue_jobs WHERE project_id=? AND id=?')
      .get(identifier(projectId), identifier(jobId));
    return row ? job(row) : null;
  }

  attempts(projectId: string, jobId: string): Attempt[] {
    this.#recover();
    return this.#db
      .prepare(
        `
      SELECT a.* FROM queue_attempts a JOIN queue_jobs j ON a.job_id=j.id
      WHERE j.project_id=? AND j.id=? ORDER BY a.rowid
    `,
      )
      .all(identifier(projectId), identifier(jobId))
      .map(attempt);
  }

  result(projectId: string, jobId: string): Result | null {
    const row = this.#db
      .prepare(
        `
      SELECT r.result FROM queue_results r JOIN queue_jobs j ON r.job_id=j.id
      WHERE j.project_id=? AND j.id=?
    `,
      )
      .get(identifier(projectId), identifier(jobId));
    return row ? JSON.parse(String(row.result)) : null;
  }

  events(projectId: string): QueueEvent[] {
    this.#recover();
    return this.#db
      .prepare('SELECT event FROM queue_events WHERE project_id=? ORDER BY rowid')
      .all(identifier(projectId))
      .map((row) => JSON.parse(String(row.event)));
  }

  workers(projectId: string): WorkerInfo[] {
    const now = this.#now();
    return this.#db
      .prepare(
        `
      SELECT d.* FROM queue_devices d JOIN queue_scopes s ON d.id=s.worker_id
      WHERE s.project_id=? ORDER BY d.rowid
    `,
      )
      .all(identifier(projectId))
      .map((row) => {
        const id = String(row.id);
        const heartbeat = this.#presence.get(id);
        const presence = heartbeat?.projects.includes(projectId) ? heartbeat : undefined;
        const revoked = row.revoked_at !== null;
        const info: WorkerInfo = {
          id,
          name: String(row.name),
          pairedAt: Number(row.paired_at),
          revoked,
          ...(revoked && { revokedAt: Number(row.revoked_at) }),
          snooze: snooze(row, now),
          online: !revoked && !!presence && now - presence.lastSeen < this.#offlineMs,
        };
        if (row.invitation_id) info.invitationId = String(row.invitation_id);
        if (presence && !revoked) {
          info.lastSeen = presence.lastSeen;
          info.capabilities = structuredClone(presence.capabilities);
          delete info.capabilities.occupied;
          delete info.capabilities.accounted;
          info.capabilities.trusted = info.capabilities.trusted?.filter(
            (check) => check.projectId === projectId,
          );
        }
        return info;
      });
  }

  snooze(projectId: string, workerId: string, until: Snooze): void {
    this.#setSnooze(projectId, workerId, validate.snoozeValue(until));
  }

  resume(projectId: string, workerId: string): void {
    this.#setSnooze(projectId, workerId, null);
  }

  #setSnooze(projectId: string, workerId: string, until: Snooze | null): void {
    const result = this.#db
      .prepare(
        `
      UPDATE queue_devices SET snooze=? WHERE id=? AND revoked_at IS NULL AND
        EXISTS(SELECT 1 FROM queue_scopes WHERE project_id=? AND worker_id=queue_devices.id)
    `,
      )
      .run(until === null ? null : JSON.stringify(until), identifier(workerId), identifier(projectId));
    if (!result.changes) deny();
  }

  revoke(workerId: string): void {
    atomic(this.#db, () => {
      const now = this.#now();
      const result = this.#db
        .prepare('UPDATE queue_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
        .run(now, identifier(workerId));
      if (result.changes) {
        const tasks = this.#db
          .prepare("SELECT * FROM queue_jobs WHERE worker_id=? AND status='running'")
          .all(workerId);
        for (const task of tasks) this.#abandon(job(task), 'revoked', now);
        this.#presence.delete(workerId);
      }
    });
  }

  /**
   * Permanently close this project UUID to grants, submissions and claims. Retain job history
   * and remember former scopes so their owners can distinguish retirement from bearer denial.
   * The caller can remove associated source-sharing flags for the returned unused invitations.
   */
  retire(projectId: string): string[] {
    identifier(projectId, 'project');
    return atomic(this.#db, () => {
      const now = this.#now();
      this.#expire(now);
      if (
        this.#db
          .prepare("SELECT 1 FROM queue_jobs WHERE project_id=? AND status='running' LIMIT 1")
          .get(projectId)
      ) {
        throw new validate.ProtocolError('Wait for active checks to finish before stopping tracking.', 409);
      }
      this.#db.prepare('INSERT OR IGNORE INTO queue_retired_projects VALUES(?,?)').run(projectId, now);
      // A pre-upgrade worker may still have the old scopes in memory. Close the retry
      // budget of every unstarted check so its v1 pending query cannot pick one up.
      this.#db
        .prepare(
          "UPDATE queue_jobs SET status='exhausted', updated_at=? WHERE project_id=? AND status='pending'",
        )
        .run(now, projectId);
      this.#db
        .prepare(
          `
        INSERT OR IGNORE INTO queue_retired_scopes(worker_id, project_id)
        SELECT worker_id, project_id FROM queue_scopes WHERE project_id=?
      `,
        )
        .run(projectId);
      this.#db.prepare('DELETE FROM queue_scopes WHERE project_id=?').run(projectId);
      const cancelled = this.#db
        .prepare(
          `
        SELECT invitation_id FROM queue_pairings
        WHERE EXISTS (SELECT 1 FROM json_each(queue_pairings.projects) WHERE value=?) ORDER BY rowid
      `,
        )
        .all(projectId)
        .map((row) => String(row.invitation_id));
      for (const id of cancelled) this.cancelPairing(id);
      return cancelled;
    });
  }

  #requireTracked(projects: string[], pairing = false): void {
    const removed = this.#db
      .prepare(
        `
      SELECT 1 FROM queue_retired_projects WHERE project_id IN (SELECT value FROM json_each(?)) LIMIT 1
    `,
      )
      .get(JSON.stringify(projects));
    if (removed) {
      if (pairing) deny();
      validate.retired();
    }
  }

  issuePairing(
    projectIds: string[],
    ttlMs = 5 * 60_000,
    allowCustomChecks = false,
  ): {
    code: string;
    expiresAt: number;
    invitationId: string;
  } {
    const projects = identifiers(projectIds, 'projects');
    ensure(projects.length, 'Choose at least one project');
    ensure(typeof allowCustomChecks === 'boolean', 'Invalid check authorization');
    ensure(positive(ttlMs, 'pairing duration') <= 15 * 60_000, 'Pairing duration cannot exceed 15 minutes');
    const code = randomBytes(8).toString('hex').toUpperCase().match(/.{4}/g)!.join('-');
    const invitationId = randomUUID();
    const now = this.#now();
    const expiresAt = now + ttlMs;
    atomic(this.#db, () => {
      this.#requireTracked(projects);
      this.#db
        .prepare(
          `
        DELETE FROM queue_custom_grants WHERE invitation_id IN
          (SELECT invitation_id FROM queue_pairings WHERE expires_at<=?)
      `,
        )
        .run(now);
      this.#db.prepare('DELETE FROM queue_pairings WHERE expires_at<=?').run(now);
      this.#db
        .prepare('INSERT INTO queue_pairings(code_hash,invitation_id,projects,expires_at) VALUES(?,?,?,?)')
        .run(hash(code.replaceAll('-', '')), invitationId, JSON.stringify(projects), expiresAt);
      if (allowCustomChecks) {
        this.#db.prepare('INSERT INTO queue_custom_grants(invitation_id) VALUES(?)').run(invitationId);
      }
    });
    return { code, expiresAt, invitationId };
  }

  cancelPairing(invitationId: string): boolean {
    return atomic(this.#db, () => {
      const removed = this.#db
        .prepare('DELETE FROM queue_pairings WHERE invitation_id=?')
        .run(identifier(invitationId));
      if (removed.changes)
        this.#db.prepare('DELETE FROM queue_custom_grants WHERE invitation_id=?').run(invitationId);
      return !!removed.changes;
    });
  }

  pair(code: string, requestedName: string): Omit<Credentials, 'url'> {
    const name = deviceName(requestedName);
    ensure(name, 'Invalid device name');
    if (typeof code !== 'string' || code.length > 64) deny();
    const digest = hash(code.replace(/[ -]/g, '').toUpperCase());
    return atomic(this.#db, () => {
      const now = this.#now();
      const pair = this.#db
        .prepare('DELETE FROM queue_pairings WHERE code_hash=? AND expires_at>? RETURNING *')
        .get(digest, now);
      if (!pair) deny();
      const workerId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const projectIds: string[] = JSON.parse(String(pair.projects));
      this.#db
        .prepare('INSERT INTO queue_devices(id,name,paired_at,invitation_id,token_hash) VALUES(?,?,?,?,?)')
        .run(workerId, name, now, pair.invitation_id, hash(token));
      this.#grant(workerId, projectIds);
      return { workerId, deviceName: name, token, projectIds };
    });
  }

  renameWorker(workerId: string, value: string) {
    const name = deviceName(value);
    ensure(name, 'Invalid device name');
    this.#db
      .prepare('UPDATE queue_devices SET name=? WHERE id=? AND revoked_at IS NULL AND name<>?')
      .run(name, identifier(workerId), name);
  }

  #grant(workerId: string, projects: string[]): void {
    this.#requireTracked(projects, true);
    const grant = this.#db.prepare('INSERT OR IGNORE INTO queue_scopes(worker_id,project_id) VALUES(?,?)');
    for (const projectId of projects) grant.run(workerId, projectId);
  }

  localWorker(
    workerId: string,
    projectIds: string[],
    deviceName = workerId,
    extension?: Extension,
  ): WorkerClient {
    const projects = identifiers(projectIds, 'projects');
    ensure(projects.length, 'Choose at least one project');
    const name = validate.label(deviceName, 'device name');
    const auth = { workerId: identifier(workerId), projects, hash: null };
    atomic(this.#db, () => {
      this.#db
        .prepare('INSERT OR IGNORE INTO queue_devices(id,name,paired_at) VALUES(?,?,?)')
        .run(workerId, name, this.#now());
      this.#authorize(auth);
      this.#grant(workerId, projects);
    });
    return this.#client(auth, extension);
  }

  authenticate(token: string, extension?: Extension): WorkerClient {
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) deny();
    const digest = hash(token);
    const row = this.#db
      .prepare('SELECT id FROM queue_devices WHERE token_hash=? AND revoked_at IS NULL')
      .get(digest);
    if (!row) deny();
    const workerId = String(row.id);
    const projects = this.#db
      .prepare('SELECT project_id FROM queue_scopes WHERE worker_id=? ORDER BY project_id')
      .all(workerId)
      .map((scope) => String(scope.project_id));
    return this.#client({ workerId, projects, hash: digest }, extension);
  }

  #authorize(auth: WorkerAuth, projectId?: string): Row {
    // Read the device and both scope states in one SQLite snapshot. A concurrent retirement
    // must not look like a credential denial and disconnect this device from its other projects.
    const row = this.#db
      .prepare(
        `
        SELECT d.*, s.project_id AS active_project, r.project_id AS retired_project
        FROM queue_devices d
        LEFT JOIN queue_scopes s ON s.worker_id=d.id AND s.project_id=?
        LEFT JOIN queue_retired_scopes r ON r.worker_id=d.id AND r.project_id=?
        WHERE d.id=? AND d.revoked_at IS NULL
      `,
      )
      .get(projectId ?? null, projectId ?? null, auth.workerId);
    if (!row || row.token_hash !== auth.hash) deny();
    if (projectId !== undefined) {
      // A stale client may have authenticated before another connection retired the project.
      // Only a valid, formerly scoped identity may learn that this project existed.
      if (auth.hash === null && !auth.projects.includes(projectId)) deny();
      if (row.retired_project === projectId) validate.retired();
      if (!auth.projects.includes(projectId) || row.active_project !== projectId) deny();
    }
    return row;
  }

  #client(auth: WorkerAuth, extension?: Extension): WorkerClient {
    return {
      workerId: auth.workerId,
      projectIds: [...auth.projects],
      claim: async (report, projectIds, onWaiting) => {
        const waits = onWaiting ? ([] as QueueWait[]) : undefined;
        const task = this.#claim(auth, validate.capabilities(report), projectIds, waits);
        // A worker pulls until the first empty claim. Only that poll has a complete
        // view of remaining work and accounts for the resources it has just reserved.
        if (!task && waits) onWaiting!(waits);
        return task;
      },
      renew: async (data) =>
        this.#advance(
          auth,
          validate.lease(data),
          'renew',
          data.phase === undefined ? undefined : validate.phase(data.phase),
        ),
      interrupt: async (data) => this.#advance(auth, validate.lease(data), 'interrupt'),
      complete: async (data, outcome) => this.#finish(auth, validate.lease(data), validate.outcome(outcome)),
      request: async <T>(projectId: string, path: string, body?: unknown) => {
        this.#authorize(auth, identifier(projectId));
        if (!extension) throw new validate.ProtocolError('Unknown operation', 404);
        try {
          return (await extension({
            projectId,
            workerId: auth.workerId,
            path: identifier(path, 'operation'),
            body,
          })) as T;
        } finally {
          this.#authorize(auth, projectId);
        }
      },
    };
  }

  #claim(
    auth: WorkerAuth,
    report: Capabilities,
    requested?: string[],
    waits?: QueueWait[],
  ): Assignment | null {
    return atomic(this.#db, () => {
      const device = this.#authorize(auth);
      const now = this.#now();
      this.#expire(now);
      // A peer's approval list can only narrow the coordinator's original device grant.
      if (
        auth.hash !== null &&
        !this.#db.prepare('SELECT 1 FROM queue_custom_grants WHERE invitation_id=?').get(device.invitation_id)
      )
        report.trusted = [];
      const { workerId } = auth;
      const allowed =
        requested === undefined
          ? auth.projects
          : identifiers(requested, 'projects').filter((id) => auth.projects.includes(id));
      const projects = this.#db
        .prepare(
          `
        SELECT project_id FROM queue_scopes
        WHERE worker_id=? AND project_id IN (SELECT value FROM json_each(?))
          AND project_id NOT IN (SELECT project_id FROM queue_retired_projects)
      `,
        )
        .all(workerId, JSON.stringify(allowed))
        .map((row) => String(row.project_id));
      this.#presence.set(workerId, {
        capabilities: report.unavailable ? { ...report, trusted: [] } : report,
        lastSeen: now,
        projects,
      });
      const snoozed = snooze(device, now, report.power?.plugged) !== null;
      if (!snoozed && device.snooze !== null) {
        this.#db.prepare('UPDATE queue_devices SET snooze=NULL WHERE id=?').run(workerId);
      }
      const paused = report.unavailable
        ? pauseReason(report.unavailable)
        : snoozed
          ? 'coordinator'
          : undefined;
      if ((paused && !waits) || !projects.length) return null;
      // Budget is per device, including active attempts belonging to other projects.
      const remaining = { ...report.capacity };
      const busy = new Set<string>(report.occupied);
      const accounted = new Set(report.accounted);
      const running = this.#db.prepare(
        "SELECT attempt_id,submission FROM queue_jobs WHERE worker_id=? AND status='running'",
      );
      for (const row of running.iterate(workerId)) {
        const cost: Resources = JSON.parse(String(row.submission)).resources;
        if (!accounted.has(String(row.attempt_id))) {
          remaining.cpu -= cost.cpu;
          remaining.memoryMb -= cost.memoryMb;
        }
        for (const key of cost.exclusive ?? []) busy.add(hash(key));
      }
      if (!waits && (remaining.cpu <= 0 || remaining.memoryMb <= 0)) return null;
      const pending = this.#db.prepare(`
        SELECT * FROM queue_jobs WHERE status='pending' AND project_id IN (SELECT value FROM json_each(?))
        ORDER BY rowid
      `);
      let selected: Job | undefined;
      for (const row of pending.iterate(JSON.stringify(projects))) {
        const candidate = job(row);
        if (!eligible(candidate, workerId, report)) continue;
        const { cpu, memoryMb, exclusive } = candidate.resources;
        if (paused) {
          if (waits) recordWait(waits, { kind: paused, count: 1 });
        } else if (memoryMb > remaining.memoryMb) {
          if (waits)
            recordWait(waits, {
              kind: 'memory',
              count: 1,
              needed: memoryMb,
              available: Math.max(0, remaining.memoryMb),
            });
        } else if (cpu > remaining.cpu) {
          if (waits)
            recordWait(waits, { kind: 'cpu', count: 1, needed: cpu, available: Math.max(0, remaining.cpu) });
        } else if (exclusive?.some((key) => busy.has(hash(key)))) {
          if (waits) recordWait(waits, { kind: 'exclusive', count: 1 });
        } else {
          selected = candidate;
          break;
        }
      }
      if (!selected) return null;
      const id = randomUUID();
      const until = now + this.#leaseMs;
      const environment = validate.environment(report);
      this.#db
        .prepare(
          `
        INSERT INTO queue_attempts(id,job_id,worker_id,environment,started_at,lease_until,status)
        VALUES (?,?,?,?,?,?,'running')
      `,
        )
        .run(id, selected.id, workerId, JSON.stringify(environment), now, until);
      this.#db
        .prepare(
          `
        UPDATE queue_jobs SET status='running',attempt_id=?,worker_id=?,lease_until=?,updated_at=?,
          attempt_count=attempt_count+1 WHERE id=? AND status='pending'
      `,
        )
        .run(id, workerId, until, now, selected.id);
      return {
        projectId: selected.projectId,
        jobId: selected.id,
        attemptId: id,
        snapshotId: selected.snapshotId,
        checkId: selected.checkId,
        resources: selected.resources,
        policyVersion: selected.policyVersion,
        clean: selected.clean,
        leaseUntil: until,
        leaseMs: this.#leaseMs,
      };
    });
  }

  #recover(): void {
    const now = this.#now();
    if (
      this.#db.prepare("SELECT 1 FROM queue_jobs WHERE status='running' AND lease_until<=? LIMIT 1").get(now)
    ) {
      atomic(this.#db, () => this.#expire(now));
    }
  }

  #expire(now: number): void {
    const expired = this.#db
      .prepare("SELECT * FROM queue_jobs WHERE status='running' AND lease_until<=?")
      .all(now);
    for (const row of expired) this.#abandon(job(row), 'expired', now);
  }

  #abandon(task: Job, reason: 'interrupted' | 'expired' | 'revoked', now: number): void {
    this.#db
      .prepare("UPDATE queue_attempts SET status=?,ended_at=? WHERE id=? AND status='running'")
      .run(reason, now, task.attemptId!);
    const exhausted = task.attemptCount >= task.maxAttempts;
    this.#db
      .prepare(
        `
      UPDATE queue_jobs SET status=?,lease_until=NULL,phase=NULL,updated_at=?,attempt_id=?,worker_id=? WHERE id=?
    `,
      )
      .run(
        exhausted ? 'exhausted' : 'pending',
        now,
        exhausted ? task.attemptId! : null,
        exhausted ? task.workerId! : null,
        task.id,
      );
    if (exhausted) this.#event(task, 'exhausted', now);
  }

  #current(auth: WorkerAuth, lease: Lease, now: number): Job | null {
    this.#authorize(auth, lease.projectId);
    this.#expire(now);
    const row = this.#db
      .prepare(
        `
      SELECT * FROM queue_jobs WHERE id=? AND project_id=? AND attempt_id=? AND worker_id=?
    `,
      )
      .get(lease.jobId, lease.projectId, lease.attemptId, auth.workerId);
    if (!row) return null;
    const task = job(row);
    return task.snapshotId === lease.snapshotId ? task : null;
  }

  #advance(auth: WorkerAuth, lease: Lease, action: 'renew' | 'interrupt', phase?: ExecutionPhase): boolean {
    return atomic(this.#db, () => {
      const now = this.#now();
      const task = this.#current(auth, lease, now);
      if (task?.status !== 'running') return false;
      if (action === 'interrupt') {
        this.#abandon(task, 'interrupted', now);
      } else {
        const until = now + this.#leaseMs;
        this.#db
          .prepare('UPDATE queue_jobs SET lease_until=?,updated_at=?,phase=? WHERE id=?')
          .run(until, now, phase ? JSON.stringify(phase) : null, task.id);
        this.#db.prepare('UPDATE queue_attempts SET lease_until=? WHERE id=?').run(until, lease.attemptId);
        const presence = this.#presence.get(auth.workerId);
        if (presence) presence.lastSeen = now;
      }
      return true;
    });
  }

  #finish(auth: WorkerAuth, lease: Lease, outcome: Outcome): Completion {
    return atomic(this.#db, () => {
      const now = this.#now();
      const task = this.#current(auth, lease, now);
      if (!task || task.status === 'exhausted') return 'stale';
      if (task.status !== 'running') {
        const stored = this.result(task.projectId, task.id);
        return stored &&
          stored.status === outcome.status &&
          stored.summary === outcome.summary &&
          stored.diagnostics === outcome.diagnostics
          ? 'duplicate'
          : 'stale';
      }
      const active = attempt(
        this.#db.prepare('SELECT * FROM queue_attempts WHERE id=?').get(lease.attemptId)!,
      );
      const result: Result = {
        ...lease,
        ...outcome,
        workerId: auth.workerId,
        checkId: task.checkId,
        environment: active.environment,
        startedAt: active.startedAt,
        completedAt: now,
      };
      this.#db
        .prepare('INSERT INTO queue_results(job_id,attempt_id,result) VALUES(?,?,?)')
        .run(task.id, lease.attemptId, JSON.stringify(result));
      this.#db
        .prepare("UPDATE queue_attempts SET status='completed',ended_at=? WHERE id=?")
        .run(now, lease.attemptId);
      this.#db
        .prepare('UPDATE queue_jobs SET status=?,lease_until=NULL,phase=NULL,updated_at=? WHERE id=?')
        .run(outcome.status, now, task.id);
      this.#event(task, outcome.status, now);
      return 'accepted';
    });
  }

  #event(task: Job, status: QueueEvent['status'], now: number): void {
    const event: QueueEvent = {
      id: randomUUID(),
      projectId: task.projectId,
      jobId: task.id,
      snapshotId: task.snapshotId,
      attemptId: task.attemptId!,
      status,
      createdAt: now,
    };
    this.#db
      .prepare('INSERT INTO queue_events(id,project_id,job_id,event) VALUES(?,?,?,?)')
      .run(event.id, task.projectId, task.id, JSON.stringify(event));
  }
}
