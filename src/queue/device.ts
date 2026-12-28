import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { autoCapacity } from './capacity.js';
import { atomic } from './db.js';
import type { Assignment, Capacity, ExecutionPhase, HostSample, Resources, WorkerSettings } from './types.js';

type Allocation = { capacity: Capacity; occupied: string[]; accounted: string[] };
type Reservation = Resources & { ownerPid?: number; projectId?: string };

/** The runner can live on a background thread. Only its exact local reservation may publish progress. */
export function executionSlot(db: DatabaseSync, workerId: string, task: Assignment) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='queue_slots'").get()) return;
  const key = [
    task.attemptId,
    workerId,
    process.pid,
    task.projectId,
    task.jobId,
    task.snapshotId,
    task.checkId,
    task.policyVersion ?? null,
  ];
  const matches = `attempt_id=? AND worker_id=? AND json_extract(resources,'$.ownerPid')=?
    AND json_extract(resources,'$.projectId')=? AND json_extract(resources,'$.jobId')=?
    AND json_extract(resources,'$.snapshotId')=? AND json_extract(resources,'$.checkId')=?
    AND json_extract(resources,'$.policyVersion') IS ?`;
  const row = db
    .prepare(`SELECT json_extract(resources,'$.desktop') desktop FROM queue_slots WHERE ${matches}`)
    .get(...key);
  if (!row) return;
  return {
    desktop: row.desktop === 1,
    onPhase(name: ExecutionPhase['name'], limitMs: number) {
      db.prepare(
        `UPDATE queue_slots SET resources=json_set(resources,'$.phase',json(?)) WHERE ${matches}`,
      ).run(JSON.stringify({ name, startedAt: Date.now(), limitMs }), ...key);
    },
  };
}

function ownerRunning(pid?: number): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    // Signal zero checks existence without sending a signal to the process.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function inUse(slot: Reservation, expiresAt: number, now: number) {
  return expiresAt > now || ownerRunning(slot.ownerPid);
}

/**
 * Check inside the same writer transaction that withdraws local access. Older reservations
 * lack a project ID and must conservatively protect every project until released or expired.
 */
export function hasActiveReservation(db: DatabaseSync, projectId: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='queue_slots'").get())
    return false;
  const now = Date.now();
  for (const row of db.prepare('SELECT resources,expires_at FROM queue_slots').iterate()) {
    const slot: Reservation = JSON.parse(String(row.resources));
    if (slot.projectId && slot.projectId !== projectId) continue;
    if (inUse(slot, Number(row.expires_at), now)) return true;
  }
  return false;
}

/**
 * Device-local admission across coordinator identities and companion processes sharing one
 * application home. A sleeping process may still hold resources when an OS timer resumes
 * after the coordinator lease has expired. Keep its reservation until it actually exits.
 */
export class DeviceBudget {
  readonly #db: DatabaseSync;
  readonly #id: string;
  #previous?: { capacity: Capacity; at: number };

  constructor(db: DatabaseSync, workerId: string) {
    this.#db = db;
    this.#id = workerId;
    db.exec(`
      CREATE TABLE IF NOT EXISTS queue_slots (
        attempt_id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL,
        resources TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT
    `);
  }

  capacity(sample: HostSample, settings: WorkerSettings, now: number): Capacity {
    const budget = autoCapacity(sample, settings);
    if (this.#previous) {
      // Pressure takes effect immediately. Recover headroom in steps after it clears.
      const old = this.#previous.capacity;
      const steps = Math.max(0, Math.floor((now - this.#previous.at) / 2000));
      const cpu = Math.min(budget.cpu, old.cpu + steps * Math.ceil(sample.cpu / 8));
      const memoryMb = Math.min(budget.memoryMb, old.memoryMb + steps * Math.ceil(sample.totalMb / 8));
      if (cpu < budget.cpu || memoryMb < budget.memoryMb) budget.limiting = 'Recovering capacity';
      budget.cpu = cpu;
      budget.memoryMb = memoryMb;
      if (old.cpu === cpu && old.memoryMb === memoryMb) {
        this.#previous.at = Math.min(now, this.#previous.at);
        return budget;
      }
    }
    this.#previous = { capacity: budget, at: now };
    return budget;
  }

  #remaining(budget: Capacity, now: number, cleanup: boolean): Allocation {
    const capacity = { ...budget };
    const occupied = new Set<string>();
    const accounted: string[] = [];
    for (const row of this.#db.prepare('SELECT * FROM queue_slots').all()) {
      const cost: Reservation = JSON.parse(String(row.resources));
      if (!inUse(cost, Number(row.expires_at), now)) {
        if (cleanup) this.#db.prepare('DELETE FROM queue_slots WHERE attempt_id=?').run(row.attempt_id);
        continue;
      }
      if (row.worker_id === this.#id) accounted.push(String(row.attempt_id));
      capacity.cpu = Math.max(0, capacity.cpu - cost.cpu);
      capacity.memoryMb = Math.max(0, capacity.memoryMb - cost.memoryMb);
      for (const key of cost.exclusive ?? []) occupied.add(key);
      capacity.limiting = 'Running checks';
    }
    return { capacity, occupied: [...occupied], accounted };
  }

  advertise(budget: Capacity, now: number): Allocation {
    const { capacity, occupied, accounted } = this.#remaining(budget, now, false);
    if (occupied.length > 4096 || accounted.length > 4096) {
      return { capacity: { ...capacity, cpu: 0 }, occupied: [], accounted: [] };
    }
    return {
      capacity,
      occupied: occupied.map((key) => createHash('sha256').update(key).digest('hex')),
      accounted,
    };
  }

  reserve(
    task: Assignment,
    budget: Capacity,
    now: number,
    eligible?: () => boolean,
    desktop?: boolean,
  ): boolean {
    return atomic(this.#db, () => {
      if (eligible && !eligible()) return false;
      const { capacity, occupied } = this.#remaining(budget, now, true);
      const { cpu, memoryMb, exclusive } = task.resources;
      if (
        cpu > capacity.cpu ||
        memoryMb > capacity.memoryMb ||
        exclusive?.some((key) => occupied.includes(key))
      )
        return false;
      return !!this.#db.prepare('INSERT OR IGNORE INTO queue_slots VALUES(?,?,?,?)').run(
        task.attemptId,
        this.#id,
        JSON.stringify({
          ...task.resources,
          ownerPid: process.pid,
          projectId: task.projectId,
          jobId: task.jobId,
          snapshotId: task.snapshotId,
          checkId: task.checkId,
          policyVersion: task.policyVersion,
          desktop,
        }),
        now + task.leaseMs,
      ).changes;
    });
  }

  phase(task: Assignment): ExecutionPhase | undefined {
    const row = this.#db
      .prepare(
        "SELECT json_extract(resources,'$.phase') phase FROM queue_slots WHERE attempt_id=? AND worker_id=?",
      )
      .get(task.attemptId, this.#id);
    return row?.phase ? JSON.parse(String(row.phase)) : undefined;
  }

  renew(task: Assignment, now: number): boolean {
    return !!this.#db
      .prepare('UPDATE queue_slots SET expires_at=? WHERE attempt_id=? AND worker_id=?')
      .run(now + task.leaseMs, task.attemptId, this.#id).changes;
  }

  release(task: Assignment): void {
    this.#db
      .prepare('DELETE FROM queue_slots WHERE attempt_id=? AND worker_id=?')
      .run(task.attemptId, this.#id);
  }
}
