import type { DatabaseSync } from 'node:sqlite';

/** Mutations also compose within a caller's transaction, e.g. when dispatching a plan. */
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT zp_queue' : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? 'RELEASE zp_queue' : 'COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO zp_queue; RELEASE zp_queue' : 'ROLLBACK');
    throw err;
  }
}

export function initialize(db: DatabaseSync): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS queue_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      paired_at INTEGER NOT NULL,
      invitation_id TEXT,
      token_hash TEXT UNIQUE,
      snooze TEXT,
      revoked_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue_scopes (
      worker_id TEXT NOT NULL REFERENCES queue_devices(id),
      project_id TEXT NOT NULL,
      PRIMARY KEY (worker_id, project_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue_retired_projects (
      project_id TEXT PRIMARY KEY,
      retired_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue_retired_scopes (
      worker_id TEXT NOT NULL REFERENCES queue_devices(id),
      project_id TEXT NOT NULL REFERENCES queue_retired_projects(project_id),
      PRIMARY KEY (worker_id, project_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue_pairings (
      code_hash TEXT PRIMARY KEY,
      invitation_id TEXT NOT NULL UNIQUE,
      projects TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue_custom_grants (
      invitation_id TEXT PRIMARY KEY
    ) STRICT;

    CREATE TABLE IF NOT EXISTS queue_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      submission TEXT NOT NULL,
      dedupe TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','running','passed','failed','exhausted')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL,
      attempt_id TEXT,
      worker_id TEXT REFERENCES queue_devices(id),
      lease_until INTEGER,
      phase TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS queue_projects ON queue_jobs(project_id, status);
    CREATE INDEX IF NOT EXISTS queue_history_by_project ON queue_jobs(project_id);
    CREATE INDEX IF NOT EXISTS queue_expiry ON queue_jobs(lease_until) WHERE status='running';
    CREATE INDEX IF NOT EXISTS queue_busy ON queue_jobs(worker_id) WHERE status='running';

    CREATE TABLE IF NOT EXISTS queue_attempts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES queue_jobs(id),
      worker_id TEXT NOT NULL REFERENCES queue_devices(id),
      environment TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      lease_until INTEGER NOT NULL,
      ended_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running','expired','interrupted','completed','revoked'))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS queue_one_active ON queue_attempts(job_id) WHERE status='running';
    CREATE INDEX IF NOT EXISTS queue_history ON queue_attempts(job_id);

    CREATE TABLE IF NOT EXISTS queue_results (
      job_id TEXT PRIMARY KEY REFERENCES queue_jobs(id),
      attempt_id TEXT NOT NULL UNIQUE REFERENCES queue_attempts(id),
      result TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue_events (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL UNIQUE REFERENCES queue_jobs(id),
      event TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS queue_event_projects ON queue_events(project_id);
  `);
  // Keep the original CHECK constraint and foreign keys intact on upgrade. Older
  // coordinators see the terminal exhausted state and cannot reclaim retired jobs.
  const needsRetirement = () =>
    !db.prepare("SELECT 1 FROM pragma_table_info('queue_jobs') WHERE name='retirement'").get();
  if (needsRetirement())
    atomic(db, () => {
      if (needsRetirement())
        db.exec(`
        ALTER TABLE queue_jobs ADD COLUMN retirement TEXT CHECK(retirement IN ('cancelled','superseded'));
        ALTER TABLE queue_jobs ADD COLUMN superseded_by INTEGER;
      `);
    });
  // Existing homes may be opened by the desktop and a CLI process at the same time.
  const needsPhase = () =>
    !db.prepare("SELECT 1 FROM pragma_table_info('queue_jobs') WHERE name='phase'").get();
  if (needsPhase())
    atomic(db, () => {
      if (needsPhase()) db.exec('ALTER TABLE queue_jobs ADD COLUMN phase TEXT');
    });
}
