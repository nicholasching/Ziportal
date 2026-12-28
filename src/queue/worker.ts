import { setTimeout as delay } from 'node:timers/promises';
import { availability, detectPower, sampleHost } from './capacity.js';
import { DeviceBudget } from './device.js';
import type { Assignment, Completion, Environment, Outcome, WorkerClient, WorkerOptions } from './types.js';
import { assignment, ensure, isFixture, lease, outcome, positive, ProtocolError } from './validation.js';

export function fixture(checkId: string): Outcome {
  if (checkId === 'fixture.pass') return { status: 'passed', summary: 'Fixture passed' };
  if (checkId === 'fixture.fail') return { status: 'failed', summary: 'Fixture failed as requested' };
  throw new ProtocolError('Unknown fixture');
}

/** Report the runtime used by checks. Electron's embedded version is only the app host. */
export function hostEnvironment(
  runtime: {
    arch: string;
    node: string;
    abi: string;
    npm?: string;
  } | null = process.versions.electron
    ? null
    : {
        arch: process.arch,
        node: process.versions.node,
        abi: process.versions.modules,
      },
): Environment {
  const platform =
    process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  if (!runtime) return { platform, arch: process.arch, toolchain: undefined, runtimes: [] };
  const { arch, node, abi, npm } = runtime;
  const versions = (name: string, version: string) => [
    name,
    name + ':' + version.split('.')[0],
    name + ':' + version,
  ];
  return {
    platform,
    arch,
    toolchain: `node-${node}-abi-${abi}`,
    runtimes: [...versions('node', node), ...(npm ? versions('npm', npm) : [])],
  };
}

interface Claimed {
  task: Assignment;
  sentAt: number;
  generation: number;
}

export class Worker {
  readonly #client: WorkerClient;
  readonly #options: WorkerOptions;
  readonly #budget: DeviceBudget;
  readonly #active = new Map<string, AbortController>();
  #generation = 0;
  #flushing = Promise.resolve();

  constructor(client: WorkerClient, options: WorkerOptions) {
    if (options.pollMs !== undefined) positive(options.pollMs, 'poll interval');
    this.#client = client;
    this.#options = options;
    this.#budget = new DeviceBudget(options.db, client.workerId);
    options.db.exec(`
      CREATE TABLE IF NOT EXISTS queue_outbox (
        attempt_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, lease TEXT NOT NULL, outcome TEXT NOT NULL
      ) STRICT;
    `);
  }

  #now() {
    return (this.#options.now ?? Date.now)();
  }

  get activeCount() {
    return this.#active.size;
  }

  #trusted() {
    const { trusted, runner } = this.#options;
    if (!runner) return [];
    const approvals = typeof trusted === 'function' ? trusted() : (trusted ?? []);
    const projects = new Set(this.#client.projectIds);
    return approvals.filter((check) => projects.has(check.projectId));
  }

  // Serialize flushes across concurrent runs. An uncertain reply leaves a row for reconciliation.
  #flush(): Promise<Completion | null> {
    const next = this.#flushing.then(async () => {
      const { db } = this.#options;
      const rows = db
        .prepare('SELECT * FROM queue_outbox WHERE worker_id=? ORDER BY rowid')
        .all(this.#client.workerId);
      let status: Completion | null = null;
      for (const row of rows) {
        const ref = lease(JSON.parse(String(row.lease)));
        if (!this.#client.projectIds.includes(ref.projectId)) continue;
        try {
          status = await this.#client.complete(ref, JSON.parse(String(row.outcome)));
        } catch (error) {
          // A retired project can never accept this result. Keep delivering for sibling scopes.
          if (!(error instanceof ProtocolError && error.status === 410)) throw error;
          status = 'stale';
        }
        ensure(status === 'accepted' || status === 'duplicate' || status === 'stale', 'Unconfirmed delivery');
        db.prepare('DELETE FROM queue_outbox WHERE attempt_id=?').run(row.attempt_id);
      }
      return status;
    });
    this.#flushing = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async #claim(): Promise<Claimed | null> {
    const opts = this.#options;
    const generation = this.#generation;
    const power = await (opts.power ?? detectPower)();
    if (generation !== this.#generation) return null;
    const now = this.#now();
    const { settings, unavailable } = availability(opts.db, now, power);
    const budget = unavailable
      ? { cpu: 0, memoryMb: 0 }
      : this.#budget.capacity((opts.sample ?? sampleHost)(), settings, now);
    const task = await this.#client.claim(
      {
        ...(opts.environment?.() ?? hostEnvironment()),
        ...opts.capabilities,
        maxSeconds: settings.maxSeconds ?? undefined,
        power,
        unavailable,
        ...this.#budget.advertise(budget, now),
        // Paused desktops still need the same eligibility filter for their queue indicator.
        trusted: unavailable && !opts.onWaiting ? [] : this.#trusted(),
      },
      this.#client.projectIds,
      opts.onWaiting,
    );
    opts.onConnected?.();
    return task ? { task: assignment(task), sentAt: now, generation } : null;
  }

  async #execute({ task, sentAt, generation }: Claimed): Promise<Completion | null> {
    const opts = this.#options;
    let admitted = false;
    let deadline = sentAt + task.leaseMs;
    try {
      const power = await (opts.power ?? detectPower)();
      const now = this.#now();
      const { settings, unavailable } = availability(opts.db, now, power);
      // A slow pull may cross a power change, an explicit interruption or even a full lease.
      if (
        !unavailable &&
        generation === this.#generation &&
        now < deadline &&
        this.#client.projectIds.includes(task.projectId)
      ) {
        const budget = this.#budget.capacity((opts.sample ?? sampleHost)(), settings, now);
        // Another process may narrow access between sampling and acquiring the SQLite lock.
        admitted = this.#budget.reserve(
          task,
          budget,
          now,
          () =>
            this.#client.projectIds.includes(task.projectId) &&
            generation === this.#generation &&
            this.#now() < deadline,
          opts.capabilities?.desktop,
        );
      }
    } catch (error) {
      await this.#client.interrupt(task).catch(() => {});
      throw error;
    }
    if (!admitted) {
      await this.#client.interrupt(task);
      return null;
    }
    const abort = new AbortController();
    this.#active.set(task.attemptId, abort);
    let renewing = false;
    // Use local request start times so neither clock skew nor a delayed reply can extend a
    // disconnected check beyond its last confirmed lease. Only a successful renewal resets it.
    const timeout = () =>
      setTimeout(() => abort.abort(), Math.min(2_147_483_647, Math.max(0, deadline - this.#now())));
    let expiry = timeout();
    const timer = setInterval(
      async () => {
        if (renewing || abort.signal.aborted) return;
        const start = this.#now();
        if (start >= deadline) return abort.abort();
        renewing = true;
        try {
          const accepted = await this.#client.renew({ ...task, phase: this.#budget.phase(task) });
          if (abort.signal.aborted || !this.#active.has(task.attemptId)) return;
          if (!accepted || !this.#budget.renew(task, start)) return abort.abort();
          deadline = start + task.leaseMs;
          clearTimeout(expiry);
          expiry = timeout();
        } catch (err) {
          if (!this.#active.has(task.attemptId)) return;
          if (err instanceof ProtocolError && (err.status === 403 || err.status === 410)) abort.abort();
          opts.onError?.(err as Error);
        } finally {
          renewing = false;
        }
      },
      Math.max(1, Math.min(20_000, Math.floor(task.leaseMs / 3))),
    );
    try {
      let result: Outcome;
      if (isFixture(task.checkId)) {
        result = fixture(task.checkId);
      } else {
        ensure(
          opts.runner &&
            this.#trusted().some(
              (c) =>
                c.projectId === task.projectId &&
                c.checkId === task.checkId &&
                c.policyVersion === task.policyVersion,
            ),
          'Check is not trusted on this device',
        );
        result = outcome(await opts.runner(structuredClone(task), abort.signal));
      }
      if (abort.signal.aborted) {
        await this.#client.interrupt(task);
        return null;
      }
      opts.db
        .prepare('INSERT INTO queue_outbox(attempt_id,worker_id,lease,outcome) VALUES(?,?,?,?)')
        .run(task.attemptId, this.#client.workerId, JSON.stringify(lease(task)), JSON.stringify(result));
    } catch (err) {
      await this.#client.interrupt(task).catch(() => {});
      if (abort.signal.aborted) return null;
      throw err;
    } finally {
      clearInterval(timer);
      clearTimeout(expiry);
      this.#active.delete(task.attemptId);
      this.#budget.release(task);
    }
    return this.#flush();
  }

  async tick(): Promise<Completion | null> {
    const previous = await this.#flush();
    const claimed = await this.#claim();
    return claimed ? this.#execute(claimed) : previous;
  }

  interrupt(): void {
    this.#generation++;
    for (const controller of this.#active.values()) controller.abort();
  }

  async run(signal: AbortSignal): Promise<void> {
    const inflight = new Set<Promise<void>>();
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.#flush();
        if (signal.aborted) break;
        const claimed = await this.#claim();
        failures = 0;
        if (claimed) {
          if (signal.aborted) {
            await this.#client.interrupt(claimed.task);
            break;
          }
          const running = this.#execute(claimed)
            .then(
              () => {},
              (err) => this.#options.onError?.(err),
            )
            .finally(() => inflight.delete(running));
          inflight.add(running);
          continue;
        }
      } catch (err) {
        if (err instanceof ProtocolError && err.status === 403) {
          this.interrupt();
          await Promise.allSettled(inflight);
          throw err;
        }
        this.#options.onError?.(err as Error);
        failures++;
      }
      const wait = Math.min(30_000, (this.#options.pollMs ?? 2000) * 2 ** Math.min(5, failures));
      await delay(wait, undefined, { signal }).catch(() => {});
    }
    await Promise.allSettled(inflight);
  }
}
