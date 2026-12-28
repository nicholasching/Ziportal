import { randomUUID } from 'node:crypto';
import type { State } from './state.js';
import { atomic } from './state.js';
import type { PreviewProfile } from '../storage/types.js';

export interface OpenRequest {
  id: string;
  projectId: string;
  device: string;
  sessionId?: string;
  native?: boolean;
  profile: PreviewProfile;
  action: 'open' | 'stop';
  expiresAt: number;
}

export class Requests {
  constructor(
    private state: State,
    private now = Date.now,
  ) {
    state.db.exec(`CREATE TABLE IF NOT EXISTS zp_open (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, device TEXT NOT NULL, request TEXT NOT NULL,
      expires INTEGER NOT NULL, status TEXT NOT NULL
    )`);
  }

  send(input: Omit<OpenRequest, 'id' | 'expiresAt'>) {
    if (!['default', 'sandbox'].includes(input.profile)) throw new Error('Invalid profile.');
    const req: OpenRequest = { ...input, id: randomUUID(), expiresAt: this.now() + 30_000 };
    atomic(this.state.db, () => {
      this.state.db.prepare('DELETE FROM zp_open WHERE expires < ?').run(this.now() - 86400000);
      this.state.db
        .prepare("INSERT INTO zp_open VALUES(?,?,?,?,?,'pending')")
        .run(req.id, req.projectId, req.device, JSON.stringify(req), req.expiresAt);
    });
    return req;
  }

  recent(project: string, device: string, session: string, profile: PreviewProfile) {
    const row = this.state.db
      .prepare(
        `SELECT id, json_extract(request,'$.action') action
      FROM zp_open WHERE project=? AND device=? AND expires>?
      AND json_extract(request,'$.sessionId')=? AND json_extract(request,'$.profile')=?
      ORDER BY rowid DESC LIMIT 1`,
      )
      .get(project, device, this.now() - 30_000, session, profile);
    if (!row || (row.action !== 'open' && row.action !== 'stop')) return;
    const id = String(row.id);
    return { id, action: row.action as 'open' | 'stop', status: this.status(project, id) };
  }

  take(project: string, device: string): OpenRequest | null {
    return atomic(this.state.db, () => {
      const row = this.state.db
        .prepare(
          `UPDATE zp_open SET status='received' WHERE id=(
        SELECT id FROM zp_open WHERE project=? AND device=? AND expires>? AND status='pending'
        ORDER BY rowid LIMIT 1
      ) RETURNING request`,
        )
        .get(project, device, this.now());
      return row ? JSON.parse(String(row.request)) : null;
    });
  }

  cancelProject(project: string) {
    this.state.db
      .prepare("UPDATE zp_open SET status='expired' WHERE project=? AND status='pending'")
      .run(project);
  }

  finish(project: string, device: string, id: string, ok: boolean) {
    this.state.db
      .prepare("UPDATE zp_open SET status=? WHERE id=? AND project=? AND device=? AND status='received'")
      .run(ok ? 'done' : 'failed', id, project, device);
  }

  status(project: string, id: string) {
    const row = this.state.db
      .prepare('SELECT status,expires FROM zp_open WHERE project=? AND id=?')
      .get(project, id);
    if (!row) return 'unknown';
    if (Number(row.expires) <= this.now()) {
      if (row.status === 'pending') return 'expired';
      if (row.status === 'received') return 'unconfirmed';
    }
    return String(row.status);
  }
}
