import type { DisplayJob } from '../desktop/contract.js';
import type { Attempt } from '../queue/types.js';

export const completed = (job: DisplayJob) => job.status !== 'running' && job.status !== 'pending';
export const issue = (job: DisplayJob) => job.status === 'failed' || job.status === 'exhausted';

export function formatDuration(ms: number) {
  if (ms < 1000) return Math.max(0, Math.round(ms)) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' s';
  if (ms < 3600000) return Math.floor(ms / 60000) + 'm ' + Math.floor((ms % 60000) / 1000) + 's';
  return Math.floor(ms / 3600000) + 'h ' + Math.floor((ms % 3600000) / 60000) + 'm';
}

/** Focus a single plan. Standalone checks share a view only for the very same snapshot. */
export function groupJobs(jobs: DisplayJob[], focus?: string) {
  const first = jobs.find((j) => j.id === focus) ?? jobs[0];
  if (!first) return [];
  return jobs.filter((j) => j.planId === first.planId && j.snapshotId === first.snapshotId).reverse();
}

export function runTitle(job: DisplayJob) {
  if (!job.planId) return 'Snapshot checks';
  const level = job.milestone;
  return (level ? level[0].toUpperCase() + level.slice(1) + ' · ' : '') + 'Verification plan';
}

export const traceKey = (job: DisplayJob) =>
  [job.id, job.status, job.attemptCount, job.updatedAt, job.milestone].join(':');

// The controller inspects up to eight jobs in parallel per request. Serialize
// batches across refreshes too, retaining only the current group's histories.
export function traceReader(read: (ids: string[]) => Promise<Attempt[]>) {
  const cache = new Map<string, Attempt[]>();
  let idle = Promise.resolve();
  return (jobs: DisplayJob[]) => {
    const request = idle.then(async () => {
      const keys = new Set(jobs.map(traceKey));
      for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key);
      const missing = jobs.filter((job) => job.attemptCount && !cache.has(traceKey(job)));
      for (let i = 0; i < missing.length; i += 8) {
        const batch = missing.slice(i, i + 8);
        const attempts = await read(batch.map((job) => job.id));
        const history = Map.groupBy(attempts, (attempt) => attempt.jobId);
        for (const job of batch) cache.set(traceKey(job), history.get(job.id) ?? []);
      }
      return jobs.flatMap((job) => cache.get(traceKey(job)) ?? []);
    });
    idle = request.then(
      () => {},
      () => {},
    );
    return request;
  };
}

export function timeline(jobs: DisplayJob[], attempts: Attempt[], now: number) {
  const complete = jobs.filter(completed).length;
  const active = complete !== jobs.length;
  const errors = jobs.filter(issue).length;
  const waiting = jobs.filter((j) => j.status === 'pending').length;
  const start = jobs.length ? Math.min(...jobs.map((j) => j.createdAt)) : now;
  const end = Math.max(start, active ? now : start, ...jobs.map((j) => j.updatedAt));
  const elapsed = end - start;
  const domain = Math.max(1, elapsed);
  const position = (stamp: number) => Math.max(0, Math.min(100, (100 * (stamp - start)) / domain));
  // Offsets are stable while the live time scale changes. An open interval follows the playhead.
  const interval = (from: number, until?: number) => ({
    from: Math.max(0, from - start),
    until: until == null ? undefined : Math.max(0, until - start),
    start: position(from),
    end: position(until ?? end),
    duration: Math.max(0, (until ?? end) - from),
  });
  const byJob = Map.groupBy(attempts, (attempt) => attempt.jobId);
  const rows = jobs.flatMap((j) => {
    const history = (byJob.get(j.id) ?? []).sort((a, b) => a.startedAt - b.startedAt);
    const lanes = history.map((a, i) => ({
      key: a.id,
      job: j,
      attempt: a,
      index: i + 1,
      ...interval(a.startedAt, a.endedAt),
      status: a.status === 'completed' ? j.status : a.status,
    }));
    if (j.status === 'pending' || j.status === 'superseded' || j.status === 'cancelled' || !history.length) {
      // A plan enters the queue in one transaction. Individual inserts can be a few
      // milliseconds apart. Retries and independently submitted checks keep their own times.
      const since = history.at(-1)?.endedAt ?? j.createdAt;
      const queuedTogether = j.planId && j.status === 'pending' && !j.attemptCount;
      return [
        ...lanes,
        {
          key: j.id,
          job: j,
          attempt: undefined,
          index: history.length + 1,
          ...interval(since, completed(j) ? j.updatedAt : undefined),
          ...(queuedTogether && { from: 0, start: 0 }),
          status: j.status,
        },
      ];
    }
    return lanes;
  });
  return {
    start,
    elapsed,
    complete,
    active,
    errors,
    waiting,
    rows,
    progress: jobs.length ? Math.min(active ? 99 : 100, Math.round((100 * complete) / jobs.length)) : 0,
    retries: jobs.reduce((n, j) => n + Math.max(0, j.attemptCount - 1), 0),
    devices: new Set(rows.flatMap((r) => (r.attempt ? [r.attempt.workerId] : []))).size,
  };
}

// A connector is one continuous stroke through all events at this instant.
// Drawing the same dashed line once per lane would darken the overlapping sections.
export function connectors(rows: ReturnType<typeof timeline>['rows']) {
  type Wire = { offset: number; index: number; status: string; returning: boolean };
  const wires = new Map<number, Wire>();
  rows.forEach((row, index) => {
    const add = (offset: number, returning: boolean) => {
      const prior = wires.get(offset);
      const shared = prior && (prior.status !== row.status || prior.returning !== returning);
      wires.set(offset, { offset, index, status: shared ? 'shared' : row.status, returning });
    };
    add(row.from, false);
    if (row.attempt && row.until != null) add(row.until, true);
  });
  return [...wires.values()];
}
