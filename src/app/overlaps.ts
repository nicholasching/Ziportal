import type { DatabaseSync } from 'node:sqlite';
import { targetKey } from '../policy/recipe.js';
import type { Plan } from '../policy/types.js';
import type { Origin, Submission } from '../queue/types.js';

// Report matches on the same policy and lineage without assuming the two
// snapshots are interchangeable. Keep local thread identifiers private.
export function overlaps(db: DatabaseSync, plan: Plan, origin: Origin) {
  const key = (check: Pick<Submission, 'checkId' | 'target'>) =>
    JSON.stringify([check.checkId, targetKey(check.target)]);
  const selected = new Set(plan.checks.filter((c) => c.dispatch).map(key));
  const matches = new Map<string, NonNullable<Plan['overlaps']>[number]>();
  if (!selected.size) return [];
  for (const row of db
    .prepare(
      `
    SELECT pj.plan, j.status, j.submission, json_extract(p.payload,'$.milestone') AS level
    FROM zp_plan_jobs pj JOIN queue_jobs j ON pj.job=j.id AND pj.project=j.project_id
    JOIN policy_plans p ON p.id=pj.plan AND p.project_id=pj.project
    WHERE pj.project=? AND pj.recorded=0 AND j.status IN ('pending','running')
      AND json_extract(p.payload,'$.lineage')=? AND json_extract(p.payload,'$.version')=?
  `,
    )
    .iterate(plan.projectId, plan.lineage, plan.version)) {
    const job = JSON.parse(String(row.submission)) as Submission;
    const id = String(row.plan);
    if (!selected.has(key(job))) continue;
    const match = matches.get(id) ?? {
      planId: id,
      snapshotId: job.snapshotId,
      milestone: row.level as Plan['milestone'],
      sameSnapshot: job.snapshotId === plan.snapshotId,
      sameThread: true,
      queued: 0,
      running: 0,
    };
    match.sameThread &&=
      !!origin.threadId && job.origin?.threadId === origin.threadId && job.origin?.hostId === origin.hostId;
    if (row.status === 'pending') match.queued++;
    else match.running++;
    matches.set(id, match);
  }
  return [...matches.values()];
}
