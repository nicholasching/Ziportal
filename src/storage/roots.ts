import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { keyOf, overlaps } from './files.js';
import { sha256 } from './manifest.js';

export function metadata(destination: string): string {
  return join(dirname(destination), '.ziportal-' + sha256(keyOf(destination)).slice(0, 24));
}

/** A checkout can be registered by a source session long before its first capture. */
export function initializeRoots(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_sources (path TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS storage_managed (
      key TEXT PRIMARY KEY, destination TEXT NOT NULL, project_id TEXT NOT NULL, marker TEXT NOT NULL,
      layout TEXT NOT NULL DEFAULT '{}', journal TEXT, owner TEXT, pid INTEGER
    );
  `);
}

function separateFromManaged(db: DatabaseSync, home: string, path: string): void {
  if (overlaps(home, path))
    throw new Error('Keep source and external profiles separate from private application data');
  for (const { destination } of db.prepare('SELECT destination FROM storage_managed').all()) {
    if (overlaps(path, String(destination)) || overlaps(path, metadata(String(destination)))) {
      throw new Error('Managed snapshot folders cannot be source checkouts or application profiles');
    }
  }
}

export function registerSource(db: DatabaseSync, home: string, source: string): void {
  separateFromManaged(db, home, source);
  db.prepare('INSERT OR IGNORE INTO storage_sources(path) VALUES (?)').run(source);
}

export function assertExternalProfile(db: DatabaseSync, home: string, profile: string): void {
  separateFromManaged(db, home, profile);
  for (const { path } of db.prepare('SELECT path FROM storage_sources').all()) {
    if (overlaps(profile, String(path)))
      throw new Error('Keep the application profile separate from source checkouts');
  }
}
