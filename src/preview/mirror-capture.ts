// Capture in a worker, never on the Electron event loop. Live edits do not enter persistent snapshot storage.
import { lstatSync, watch } from 'node:fs';
import { join, sep } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { captureSource } from '../storage/capture.js';
import { canonicalDir } from '../storage/files.js';
import { excludedPath, reviewableSource } from '../storage/manifest.js';
import type { SourcePin } from '../storage/types.js';
import { describeMirror, mirrorLimits } from './mirror.js';

const { projectId, checkout, includeUntracked } = workerData;
const port = parentPort!;
let dirty = true;
let refreshed = 0;
let watching = false;
try {
  const watcher = watch(checkout, { recursive: true, persistent: false }, (_, name) => {
    const path = name?.split(sep).join('/').normalize('NFC');
    if (!path || path === '.git/index' || !excludedPath(path) || reviewableSource(path)) dirty = true;
  });
  watching = true;
  watcher.on('error', () => {
    watching = false;
    dirty = true;
    watcher.close();
  });
} catch {
  /* A periodic capture still works on file systems without watches. */
}

port.on('message', ({ pins, force }: { pins: SourcePin[]; force: boolean }) => {
  try {
    if (canonicalDir(checkout) !== checkout) throw new Error();
    if (!force && !dirty && performance.now() - refreshed < (watching ? 10000 : 750)) {
      port.postMessage({});
      return;
    }
    const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
    let size = 0;
    const snapshot = captureSource(
      projectId,
      checkout,
      { includeUntracked },
      (digest, bytes) => {
        if (bytes.length > mirrorLimits.blob || (size += bytes.length) > mirrorLimits.bytes)
          throw new RangeError();
        if (!blobs.has(digest)) blobs.set(digest, Uint8Array.from(bytes));
      },
      pins,
      () => {
        blobs.clear();
        size = 0;
      },
    );
    // A retry in captureSource may have observed obsolete content. Grant access only to the final tree.
    const current = new Set(Object.values(snapshot.files));
    for (const digest of blobs.keys()) if (!current.has(digest)) blobs.delete(digest);
    for (const file of Object.keys(snapshot.files)) {
      const item = lstatSync(join(checkout, file));
      if (!item.isFile() || item.nlink !== 1) throw new Error();
    }
    const manifest = describeMirror(snapshot, (digest) => blobs.get(digest)!);
    port.postMessage(
      { manifest, blobs },
      [...blobs.values()].map((bytes) => bytes.buffer),
    );
    refreshed = performance.now();
    dirty = false;
  } catch (error) {
    dirty = true;
    // Never pass private host paths, command output or Git diagnostics across the network.
    port.postMessage({
      error:
        error instanceof RangeError
          ? 'Preview source exceeds the transfer limit.'
          : 'Could not capture the approved preview source. Check launch files, links, limits and the source allowlist.',
    });
  }
});
