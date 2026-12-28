import { Worker } from 'node:worker_threads';
import type { Assignment, Outcome } from '../queue/index.js';
import type { Milestone } from '../policy/types.js';
import type { Portal } from './portal.js';

export type BackgroundTask =
  | {
      kind: 'plan';
      project: string;
      milestone: Milestone;
      reserve: boolean;
      inspected?: string;
      replan?: string;
      workers?: import('../queue/types.js').WorkerInfo[];
    }
  | { kind: 'run'; assignment: Assignment; workerId: string; fingerprint: string };

/** One isolated connection per task. Keep claims, renewals and the abort signal on the owning event loop. */
export function background<T extends BackgroundTask>(home: string, task: T, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<T extends { kind: 'run' } ? Outcome : ReturnType<Portal['plan']>>((resolve, reject) => {
    const worker = new Worker(new URL('./background-task.js', import.meta.url), {
      workerData: { home, task },
    });
    const abort = () => worker.postMessage('cancel');
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', (result) =>
      result.error ? reject(new Error(result.error)) : resolve(result.value),
    );
    worker.once('error', reject);
    worker.once('exit', () => {
      signal?.removeEventListener('abort', abort);
      reject(new Error('The background task ended unexpectedly.'));
    });
  });
}
