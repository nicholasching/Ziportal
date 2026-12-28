import type { DatabaseSync } from 'node:sqlite';
import { atomic } from './state.js';

// Install once per coordinator database. Approval (including remote Admin approval),
// claims and retries share the SQLite writer. A rollback also rolls back retirement.
export function bindQueuePolicy(db: DatabaseSync) {
  const installed = () =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='zp_policy_upgrade'").get();
  if (installed()) return;
  atomic(db, () => {
    if (installed()) return;
    const current = '(SELECT version FROM policy_projects WHERE id=project_id AND authority=1)';
    // A standalone built-in fixture is a connectivity check independent of
    // the project policy. Preserve its remote request receipt across upgrades.
    const policyBound = (column: string) => `(json_extract(${column},'$.planId') IS NOT NULL OR
        json_extract(${column},'$.checkId') NOT IN ('fixture.pass','fixture.fail'))`;
    const retire = (version: string) => `
      UPDATE queue_jobs SET status='exhausted', retirement='superseded', superseded_by=${version},
        updated_at=MAX(updated_at, CAST(unixepoch('subsec')*1000 AS INTEGER))
      WHERE status='pending' AND ${policyBound('submission')} AND json_extract(submission,'$.policyVersion') < ${version}`;
    db.exec(`
      CREATE TRIGGER zp_policy_upgrade AFTER UPDATE OF version ON policy_projects
      WHEN NEW.authority=1 AND NEW.version>OLD.version BEGIN
        ${retire('NEW.version')} AND project_id=NEW.id;
      END;
      CREATE TRIGGER zp_policy_retry AFTER UPDATE OF status ON queue_jobs
      WHEN NEW.status='pending' BEGIN
        ${retire(current)} AND id=NEW.id;
      END;
      CREATE TRIGGER zp_policy_dispatch BEFORE INSERT ON queue_jobs
      WHEN ${policyBound('NEW.submission')} AND json_extract(NEW.submission,'$.policyVersion') <
        (SELECT version FROM policy_projects WHERE id=NEW.project_id AND authority=1)
      BEGIN SELECT RAISE(ABORT, 'Policy changed. Replan before queuing checks.'); END;

      -- Repair already stranded jobs, including those outside the Activity window.
      ${retire(current)};
    `);
  });
}
