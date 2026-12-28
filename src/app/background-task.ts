import { parentPort, workerData } from 'node:worker_threads';
import type { BackgroundTask } from './background.js';
import { Portal } from './portal.js';

const { home, task } = workerData as { home: string; task: BackgroundTask };
const controller = new AbortController();
parentPort!.on('message', (message) => {
  if (message === 'cancel') controller.abort();
});
try {
  const portal = new Portal(home);
  try {
    if (task.kind === 'plan') {
      const value = task.replan
        ? portal.replan(task.project, task.replan, task.reserve, {
            inspected: task.inspected,
            workers: task.workers,
          })
        : portal.plan(
            task.project,
            { milestone: task.milestone, reserve: task.reserve },
            { inspected: task.inspected, workers: task.workers },
          );
      parentPort!.postMessage({ value });
    } else {
      const runtime = portal.scriptRuntime();
      if (runtime.fingerprint !== task.fingerprint || runtime.issue)
        throw new Error('The runner changed. Restart Ziportal.');
      const value = await portal.executeCheck(task.assignment, controller.signal, task.workerId, runtime);
      parentPort!.postMessage({ value });
    }
  } finally {
    portal.close();
  }
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : 'Background task failed.' });
} finally {
  parentPort!.close();
}
