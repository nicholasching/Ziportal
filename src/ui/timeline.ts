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
  const group = jobs.filter((j) => j.planId === first.planId && j.snapshotId === first.snapshotId);
  const index = group.indexOf(first);
  const top = Math.max(0, index - 7);
  return group.slice(top, top + 8).reverse();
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
  const rows = jobs.flatMap((j) => {
    const history = attempts.filter((a) => a.jobId === j.id).sort((a, b) => a.startedAt - b.startedAt);
    const lanes = history.map((a, i) => ({
      key: a.id,
      job: j,
      attempt: a,
      index: i + 1,
      start: position(a.startedAt),
      end: position(a.endedAt ?? end),
      duration: Math.max(0, (a.endedAt ?? end) - a.startedAt),
      status: a.status === 'completed' ? j.status : a.status,
    }));
    if (j.status === 'pending' || !history.length) {
      const since = history.at(-1)?.endedAt ?? j.createdAt;
      return [
        ...lanes,
        {
          key: j.id,
          job: j,
          attempt: undefined,
          index: history.length + 1,
          start: position(since),
          end: position(completed(j) ? j.updatedAt : end),
          duration: Math.max(0, (completed(j) ? j.updatedAt : end) - since),
          status: j.status,
        },
      ];
    }
    return lanes;
  });
  return {
    elapsed,
    complete,
    active,
    errors,
    waiting,
    rows,
    progress: jobs.length ? Math.round((100 * complete) / jobs.length) : 0,
    retries: jobs.reduce((n, j) => n + Math.max(0, j.attemptCount - 1), 0),
    devices: new Set(rows.flatMap((r) => (r.attempt ? [r.attempt.workerId] : []))).size,
  };
}
