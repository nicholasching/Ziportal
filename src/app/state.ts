import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function defaultHome(): string {
  if (process.env.ZIPORTAL_HOME) return resolve(process.env.ZIPORTAL_HOME);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Ziportal');
  if (process.platform === 'win32')
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Ziportal');
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'ziportal');
}

/** All callers share the same durable authority. Never hold a write lock over an await. */
export function atomic<T>(db: DatabaseSync, body: () => T): T {
  if (db.isTransaction) return body();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = body();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export class State {
  readonly home: string;
  readonly db: DatabaseSync;
  readonly hostId: string;

  constructor(home = defaultHome()) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const stat = lstatSync(home);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error('Choose a private Ziportal data directory.');
    this.home = realpathSync(home);
    const file = join(this.home, 'ziportal.sqlite');
    if (existsSync(file) && !lstatSync(file).isFile()) throw new Error('Invalid Ziportal database path.');
    this.db = new DatabaseSync(file);
    if (process.platform !== 'win32') chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 8000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS zp_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.hostId = atomic(this.db, () => {
      const known = this.get<string>('hostId');
      if (known) return known;
      const id = randomUUID();
      this.set('hostId', id);
      return id;
    });
  }

  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM zp_settings WHERE key=?').get(key);
    return row && (JSON.parse(String(row.value)) as T);
  }

  set(key: string, value: unknown) {
    if (value === undefined) this.db.prepare('DELETE FROM zp_settings WHERE key=?').run(key);
    else
      this.db
        .prepare(
          `INSERT INTO zp_settings VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`,
        )
        .run(key, JSON.stringify(value));
  }

  close() {
    this.db.close();
  }
}
