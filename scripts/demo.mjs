import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const cli = process.env.ZIPORTAL_CLI ?? fileURLToPath(new URL('../dist/src/cli.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'ziportal-demo-'));
const source = join(root, 'Example');
mkdirSync(source);
writeFileSync(join(source, 'greeting.txt'), 'Hello from Ziportal.\n');

const env = { ...process.env, ZIPORTAL_HOME: join(root, 'coordinator') };
delete env.CODEX_THREAD_ID;
const worker = { ...env, ZIPORTAL_HOME: join(root, 'companion') };
const invoke = (environment, ...args) =>
  JSON.parse(
    execFileSync(process.execPath, [cli, '--json', ...args], {
      env: environment,
      cwd: source,
      encoding: 'utf8',
      timeout: 15000,
    }),
  );
const main = (...args) => invoke(env, ...args);
let server;
async function start(port = '0') {
  server = spawn(process.execPath, [cli, '--json', 'serve', '--port', port], {
    env,
    cwd: source,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const output = createInterface({ input: server.stdout });
  const timer = setTimeout(() => server.kill(), 15000);
  try {
    for await (const line of output) return JSON.parse(line).url;
    throw Error('Coordinator stopped before it was ready.');
  } finally {
    clearTimeout(timer);
    output.close();
  }
}
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const ended = once(server, 'exit');
    server.kill();
    await ended;
  }
  server = undefined;
}
try {
  main('project', 'add', '.');
  const url = await start();
  const { code } = main('invite');
  const job = main('submit');
  assert.equal(job.status, 'pending');
  console.log('1. Worker offline. Pending job', job.id);
  await stop();
  assert.equal(await start(new URL(url).port), url);
  assert.equal(main('inspect', job.id).job.status, 'pending');
  console.log('2. Restarted the coordinator on the same database. Job retained.');
  const pair = invoke(worker, 'pair', url, '--code', code, '--name', 'Demo companion');
  invoke(worker, 'snooze', 'manual');
  assert.equal(invoke(worker, 'worker', '--paired', '--once').completion, null);
  assert.equal(main('inspect', job.id).attempts.length, 0);
  console.log('3. A paired but snoozed companion left the job untouched.');
  invoke(worker, 'resume');
  assert.equal(invoke(worker, 'worker', '--paired', '--once').completion, 'accepted');
  assert.equal(invoke(worker, 'worker', '--paired', '--once').completion, null);
  const result = main('result', job.id);
  assert.equal(result.workerId, pair.workerId);
  assert.equal(result.status, 'passed');
  assert.equal(main('inspect', job.id).attempts.length, 1);
  assert.equal(main('notices').length, 1);
  main('revoke', pair.workerId);
  console.log('4. Resumed. One accepted result, one notice. Revoked the demo device.');
  console.log('PASS · local process demonstration on', result.environment.platform, result.environment.arch);
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}
