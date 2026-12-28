import { randomUUID } from 'node:crypto';
import { captureOrigin, messageFor, type Messenger } from '../adapters/codex.js';
import type { Job, Origin } from '../queue/types.js';
import { atomic, type State } from './state.js';

export type DeliveryMode = 'local' | 'codex' | 'failures';
export type DeliveryStatus =
  | 'waiting'
  | 'ready'
  | 'local'
  | 'deferred'
  | 'sending'
  | 'accepted'
  | 'uncertain'
  | 'consumed'
  | 'stale'
  | 'processed'
  | 'acknowledged';
export interface Notice {
  id: string;
  projectId: string;
  ref: string;
  grouped: boolean;
  jobIds: string[];
  origin: Origin;
  mode: DeliveryMode;
  status: DeliveryStatus;
  createdAt: number;
  updatedAt: number;
  readyAt?: number;
  consumedJobs?: string[];
  receipt?: string;
  seen: boolean;
}

export class Delivery {
  constructor(
    private state: State,
    private now = Date.now,
  ) {
    state.db.exec(`CREATE TABLE IF NOT EXISTS zp_notices (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, ref TEXT NOT NULL,
      host TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE (project, ref, host, thread)
    );
    CREATE INDEX IF NOT EXISTS zp_notice_state ON zp_notices(
      project, json_extract(data,'$.status'), json_extract(data,'$.seen')
    )`);
  }

  watch(projectId: string, jobs: Job[], origin: Origin, mode: DeliveryMode, planId?: string) {
    if (!jobs.length) return;
    if (jobs.some((j) => j.projectId !== projectId)) throw new Error('Mismatched project.');
    if (jobs.length > 1 && !planId) throw new Error('Group results only within a plan.');
    const ref = planId ?? jobs[0].id;
    messageFor(ref, !!planId);
    const notice: Notice = {
      id: randomUUID(),
      projectId,
      ref,
      grouped: !!planId,
      jobIds: [...new Set(jobs.map((j) => j.id))],
      origin: captureOrigin(origin.hostId, origin.threadId),
      mode,
      status: 'waiting',
      createdAt: this.now(),
      updatedAt: this.now(),
      seen: false,
    };
    this.state.db
      .prepare('INSERT OR IGNORE INTO zp_notices VALUES (?,?,?,?,?,?)')
      .run(notice.id, projectId, ref, origin.hostId, notice.origin.threadId ?? '', JSON.stringify(notice));
  }

  list(project: string): Notice[] {
    return this.state.db
      .prepare('SELECT data FROM zp_notices WHERE project=? ORDER BY rowid DESC')
      .all(project)
      .map((r) => JSON.parse(String(r.data)));
  }

  private notice(project: string, id: string): Notice | undefined {
    const row = this.state.db
      .prepare('SELECT data FROM zp_notices WHERE project=? AND id=?')
      .get(project, id);
    return row && JSON.parse(String(row.data));
  }

  private matching(project: string, statuses: DeliveryStatus[], unseen = false): Notice[] {
    return this.state.db
      .prepare(
        `SELECT data FROM zp_notices WHERE project=?
        AND json_extract(data,'$.status') IN (SELECT value FROM json_each(?))
        ${unseen ? "AND json_extract(data,'$.seen')=0" : ''} ORDER BY rowid DESC`,
      )
      .all(project, JSON.stringify(statuses))
      .map((row) => JSON.parse(String(row.data)));
  }

  pendingLocal(project: string) {
    return this.matching(project, ['local', 'uncertain'], true);
  }

  stopTracking(project: string) {
    atomic(this.state.db, () => {
      for (const notice of this.matching(project, ['waiting', 'ready', 'deferred', 'local', 'sending'])) {
        if (notice.status === 'sending' && this.now() - notice.updatedAt < 60_000)
          throw new Error('Wait for the current notification to finish before removing the project.');
        this.change(
          project,
          notice.id,
          [notice.status],
          notice.status === 'sending' ? 'uncertain' : 'stale',
          { seen: true },
        );
      }
    });
  }

  private change(
    project: string,
    id: string,
    from: DeliveryStatus[],
    status: DeliveryStatus,
    patch: Partial<Notice> = {},
  ) {
    return atomic(this.state.db, () => {
      const notice = this.notice(project, id);
      if (!notice) return false;
      if (!from.includes(notice.status) || (patch.seen && notice.seen && status === notice.status))
        return false;
      this.state.db
        .prepare('UPDATE zp_notices SET data=? WHERE project=? AND id=?')
        .run(JSON.stringify({ ...notice, ...patch, status, updatedAt: this.now() }), project, id);
      return true;
    });
  }

  reconcile(project: string, jobs: Job[] | ((id: string) => Job | undefined), currentVersion: number) {
    const source = typeof jobs === 'function' ? jobs : new Map(jobs.map((j) => [j.id, j]));
    const lookup = typeof source === 'function' ? source : (id: string) => source.get(id);
    for (const n of this.matching(project, ['sending', 'waiting', 'ready', 'deferred'])) {
      if (n.status === 'sending' && n.updatedAt < this.now() - 60000) {
        this.change(project, n.id, ['sending'], 'uncertain');
        continue;
      }
      if (!['waiting', 'ready', 'deferred'].includes(n.status)) continue;
      const members = n.jobIds.map(lookup);
      if (
        members.some(
          (j) =>
            j?.status === 'cancelled' ||
            j?.status === 'superseded' ||
            (j?.policyVersion && j.policyVersion !== currentVersion),
        )
      ) {
        this.change(project, n.id, [n.status], 'stale');
        continue;
      }
      if (n.status !== 'waiting' || members.some((j) => !j || ['running', 'pending'].includes(j.status)))
        continue;
      const readyAt = Math.max(...members.map((j) => j!.updatedAt));
      const local =
        n.mode === 'local' ||
        !n.origin.threadId ||
        n.origin.hostId !== this.state.hostId ||
        (n.mode === 'failures' && members.every((j) => j?.status === 'passed'));
      this.change(project, n.id, ['waiting'], local ? 'local' : 'ready', { readyAt });
    }
  }

  /** Reserve before invoking a non-idempotent external process. A crash can lose a notification,
   * but a restarted coordinator must never silently re-send it. */
  async flush(project: string, messenger: Messenger) {
    for (const n of this.matching(project, ['ready', 'deferred'])) {
      if (n.status !== 'ready' && !(n.status === 'deferred' && n.updatedAt <= this.now() - 30000)) continue;
      const thread = n.origin.threadId;
      if (!thread || n.origin.hostId !== this.state.hostId) continue;
      if (this.now() - (n.readyAt ?? n.createdAt) > 24 * 3600_000) {
        this.change(project, n.id, [n.status], 'stale');
        continue;
      }
      const status = await messenger.status(thread).catch(() => 'unavailable');
      if (status !== 'idle') {
        this.change(project, n.id, [n.status], status === 'busy' ? 'deferred' : 'local');
        continue;
      }
      if (!this.change(project, n.id, [n.status], 'sending')) continue;
      try {
        const receipt = await messenger.send(thread, messageFor(n.ref, n.grouped));
        this.change(project, n.id, ['sending'], 'accepted', { receipt });
      } catch {
        this.change(project, n.id, ['sending'], 'uncertain');
      }
    }
  }

  consume(project: string, reference: string, origin: Origin) {
    atomic(this.state.db, () => {
      for (const n of this.matching(project, ['waiting', 'ready', 'deferred', 'local'])) {
        if (n.origin.hostId !== origin.hostId || n.origin.threadId !== origin.threadId) continue;
        if (n.ref === reference && n.status !== 'waiting') {
          this.change(project, n.id, [n.status], 'consumed', { seen: true });
        } else if (n.grouped && n.jobIds.includes(reference)) {
          const consumedJobs = [...new Set([...(n.consumedJobs ?? []), reference])];
          const all = n.jobIds.every((id) => consumedJobs.includes(id));
          this.change(project, n.id, [n.status], all ? 'consumed' : n.status, { consumedJobs, seen: all });
        }
      }
    });
  }

  mark(project: string, id: string, status: 'processed' | 'acknowledged' | 'seen', origin: Origin) {
    const n = this.notice(project, id);
    if (!n || n.origin.hostId !== origin.hostId || n.origin.hostId !== this.state.hostId) return false;
    if (status !== 'seen' && (!origin.threadId || origin.threadId !== n.origin.threadId)) return false;
    if (
      status === 'seen' &&
      !['local', 'uncertain', 'accepted', 'processed', 'acknowledged'].includes(n.status)
    )
      return false;
    return this.update(project, id, status);
  }

  update(project: string, id: string, status: 'processed' | 'acknowledged' | 'seen') {
    if (status === 'seen') {
      const n = this.notice(project, id);
      return !!n && !n.seen && this.change(project, id, [n.status], n.status, { seen: true });
    }
    return this.change(project, id, status === 'processed' ? ['accepted'] : ['processed'], status, {
      seen: true,
    });
  }
}
