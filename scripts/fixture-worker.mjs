// Dependency-free, fixture-only companion for an initial connection check.
// Run in a disposable directory using a separate ZIPORTAL_HOME.
import { State } from '../dist/src/app/state.js';
import { pair, remoteWorker, Worker, setWorkerSettings, fixture } from '../dist/src/queue/index.js';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

const state = new State();
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
try {
  let credentials = state.get('fixture.credentials');
  if (!credentials) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const url = process.argv[2] || (await input.question('Coordinator URL: '));
      const code = await input.question('One-time code: ');
      credentials = await pair(url.trim(), code.trim(), 'Fixture companion', { allowTailnetHttp: true });
      state.set('fixture.credentials', credentials);
    } finally {
      input.close();
    }
  }
  setWorkerSettings(state.db, { cpu: 1, memoryMb: 256 });
  const worker = new Worker(remoteWorker(credentials), {
    db: state.db,
    runner: async (assignment) => fixture(assignment.checkId),
  });
  console.log('Paired. Waiting for a fixture. Press Ctrl+C to disconnect.');
  const until = Date.now() + 30 * 60_000;
  let offline = false;
  while (!stop.signal.aborted && Date.now() < until) {
    try {
      const result = await worker.tick();
      if (offline) console.log('Reconnected.');
      offline = false;
      if (result) {
        console.log('Completion:', result);
        if (process.argv.includes('--once')) break;
      }
    } catch {
      if (!offline) console.log('Waiting for coordinator. Check pairing if this persists.');
      offline = true;
    }
    await delay(3000, null, { signal: stop.signal }).catch(() => {});
  }
} finally {
  state.close();
}
