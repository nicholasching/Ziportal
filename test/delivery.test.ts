import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Codex, captureOrigin, messageFor, type Messenger, type ThreadState } from '../src/adapters/codex.js';
import { Delivery, type DeliveryMode } from '../src/app/delivery.js';
import { Requests } from '../src/app/requests.js';
import { State } from '../src/app/state.js';
import type { Job } from '../src/queue/types.js';

const project = 'journal';
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-notice-'));
  const state = new State(root);
  t.after(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  let now = 1000;
  const delivery = new Delivery(state, () => now);
  const origin = { hostId: state.hostId, threadId: randomUUID() };
  const job = (status: Job['status'] = 'passed'): Job => ({
    id: randomUUID(),
    status,
    projectId: project,
    checkId: 'fixture.pass',
    target: { platform: 'windows' },
    snapshotId: 's1',
    resources: { cpu: 1, memoryMb: 32 },
    createdAt: 0,
    updatedAt: now,
    attemptCount: 1,
    maxAttempts: 3,
    policyVersion: 2,
  });
  const sent: Array<[string, string]> = [];
  const queried: string[] = [];
  const messenger = (status: ThreadState = 'idle'): Messenger => ({
    status: async (thread) => {
      queried.push(thread);
      return status;
    },
    send: async (thread, message) => {
      sent.push([thread, message]);
      return 'queue-receipt';
    },
  });
  const ready = (mode: DeliveryMode = 'codex', status: Job['status'] = 'passed') => {
    const j = job(status);
    delivery.watch(project, [j], origin, mode);
    delivery.reconcile(project, [j], 2);
    return j;
  };
  return {
    root,
    state,
    delivery,
    origin,
    job,
    sent,
    queried,
    messenger,
    ready,
    latest: () => delivery.list(project)[0],
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('group only related checks, wait for all of them, and atomically reserve a single send across connections', async (t) => {
  const { delivery, root, latest, job, now, origin, sent, messenger } = setup(t);
  const plan = randomUUID();
  const jobs = [job(), job('running')];
  delivery.watch(project, jobs, origin, 'codex', plan);
  delivery.watch(project, jobs, origin, 'codex', plan);
  assert.equal(delivery.list(project).length, 1);
  assert.deepEqual(delivery.list('different'), []);
  delivery.reconcile(project, jobs, 2);
  assert.equal(latest().status, 'waiting');
  jobs[1].status = 'failed';
  delivery.reconcile(project, jobs, 2);
  const other = new State(root);
  t.after(() => other.close());
  const second = new Delivery(other, now);
  await Promise.all([delivery.flush(project, messenger()), second.flush(project, messenger())]);
  assert.deepEqual(sent, [[origin.threadId, messageFor(plan, true)]]);
  const notice = latest();
  assert.equal(notice.status, 'accepted');
  assert.equal(notice.receipt, 'queue-receipt');
  assert.equal(delivery.update(project, notice.id, 'acknowledged'), false);
  assert.equal(delivery.update('different', notice.id, 'processed'), false);
  assert.equal(delivery.update(project, notice.id, 'processed'), true);
  assert.equal(second.update(project, notice.id, 'acknowledged'), true);
  assert.equal(latest().status, 'acknowledged');
  await second.flush(project, messenger());
  assert.equal(sent.length, 1);
});

test('consumption is scoped by exact host and thread, including grouped members read individually', async (t) => {
  const { delivery, origin, latest, sent, messenger, job, ready } = setup(t);
  const j = ready();
  delivery.consume(project, j.id, { ...origin, threadId: randomUUID() });
  delivery.consume(project, j.id, { ...origin, hostId: randomUUID() });
  assert.equal(latest().status, 'ready');
  delivery.consume(project, j.id, origin);
  assert.equal(latest().status, 'consumed');
  const jobs = [job(), job('running')];
  delivery.watch(project, jobs, origin, 'codex', randomUUID());
  delivery.consume(project, jobs[0].id, origin);
  assert.equal(latest().status, 'waiting');
  jobs[1].status = 'passed';
  delivery.reconcile(project, jobs, 2);
  assert.equal(latest().status, 'ready');
  delivery.consume(project, jobs[1].id, origin);
  await delivery.flush(project, messenger());
  assert.equal(latest().status, 'consumed');
  assert.equal(sent.length, 0);
});

test('busy status defers, respects a quiet interval and eventually expires based on completion time', async (t) => {
  const { delivery, ready, latest, advance, messenger, queried, sent } = setup(t);
  ready();
  await delivery.flush(project, messenger('busy'));
  assert.equal(latest().status, 'deferred');
  advance(29000);
  await delivery.flush(project, messenger());
  assert.equal(queried.length, 1);
  advance(1001);
  await delivery.flush(project, messenger());
  assert.equal(sent.length, 1);
  ready();
  for (let i = 0; i < 25; i++) {
    advance(3600_000);
    await delivery.flush(project, messenger('busy'));
  }
  assert.equal(latest().status, 'stale');
  await delivery.flush(project, messenger());
  assert.equal(sent.length, 1);
});

test('unavailable, local, unstamped, other-host and failures-only success stay local without a turn', async (t) => {
  const { delivery, origin, ready, latest, job, messenger, queried, sent } = setup(t);
  ready('local');
  ready('failures');
  for (const destination of [{ hostId: origin.hostId }, { ...origin, hostId: randomUUID() }]) {
    const j = job();
    delivery.watch(project, [j], destination, 'codex');
    delivery.reconcile(project, [j], 2);
    assert.equal(latest().status, 'local');
  }
  await delivery.flush(project, messenger());
  assert.equal(queried.length, 0);
  ready();
  await delivery.flush(project, messenger('unavailable'));
  assert.equal(latest().status, 'local');
  assert.equal(sent.length, 0);
  assert.equal(delivery.update(project, latest().id, 'seen'), true);
  assert.equal(delivery.update(project, latest().id, 'seen'), false);
  ready('failures', 'failed');
  await delivery.flush(project, messenger());
  assert.equal(sent.length, 1);
});

test('stale policy, delayed restart and ambiguous delivery cannot inadvertently start a model turn', async (t) => {
  const { delivery, ready, latest, advance, messenger, sent, job, origin } = setup(t);
  const old = ready();
  delivery.reconcile(project, [old], 3);
  assert.equal(latest().status, 'stale');
  const earlier = job();
  delivery.watch(project, [earlier], origin, 'codex');
  advance(25 * 3600_000);
  delivery.reconcile(project, [earlier], 2);
  await delivery.flush(project, messenger());
  assert.equal(latest().status, 'stale');
  const current = ready();
  await delivery.flush(project, {
    ...messenger(),
    send: async () => {
      throw new Error('uncertain');
    },
  });
  assert.equal(latest().status, 'uncertain');
  delivery.reconcile(project, [current], 2);
  await delivery.flush(project, messenger());
  assert.equal(sent.length, 0);
  ready();
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const flush = delivery.flush(project, {
    ...messenger(),
    send: async () => {
      await pending;
      return undefined;
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(latest().status, 'sending');
  advance(61000);
  delivery.reconcile(project, [current], 2);
  resume();
  await flush;
  assert.equal(latest().status, 'uncertain');
  await delivery.flush(project, messenger());
  assert.equal(sent.length, 0);
});

test('only a validated origin and a fixed template may be delivered', async (t) => {
  const { delivery, origin, job, root } = setup(t);
  const invalid = 'some-thread --resume';
  assert.deepEqual(captureOrigin('host', invalid), { hostId: 'host' });
  assert.throws(() => messageFor('j1. read this log', false));
  assert.throws(() => delivery.watch(project, [{ ...job(), projectId: 'other' }], origin, 'codex'));
  const missing = new Codex(join(root, 'missing-program'));
  assert.equal(await missing.status(invalid), 'unavailable');
  assert.equal(await missing.status(origin.threadId), 'unavailable');
  await assert.rejects(missing.send(invalid, 'untrusted'));
});

test(
  'Codex adapter requests metadata only and queues separate arguments without resume using a fake executable',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { origin, root } = setup(t);
    const fake = join(root, 'fake-codex');
    const log = join(root, 'calls.jsonl');
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs=require('node:fs');
const record=data=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(data)+'\\n');
record(process.argv.slice(2));
if(process.argv[2]==='app-server'){
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const packet=JSON.parse(line);record(packet);
    if(packet.id===1)console.log('{"id":1,"result":{}}');
    if(packet.id===2)console.log(JSON.stringify({id:2,result:{thread:{id:packet.params.threadId,status:{type:'idle'}}}}));
  });
}else console.log('queue_id: example-queue-receipt');
`,
    );
    chmodSync(fake, 0o700);
    const adapter = new Codex(fake);
    assert.equal(await adapter.status(origin.threadId), 'idle');
    const message = messageFor('ZP-100', false);
    assert.equal(await adapter.send(origin.threadId, message), 'example-queue-receipt');
    const records = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(records[0], ['app-server', 'proxy']);
    assert.deepEqual(records.at(-2), {
      id: 2,
      method: 'thread/read',
      params: { threadId: origin.threadId, includeTurns: false },
    });
    assert.deepEqual(records.at(-1), ['queue', '--thread', origin.threadId, '--message', message]);
  },
);

test('preview requests expire, are single-consumer and accept only their exact device and project receipt', (t) => {
  const { state, now, advance } = setup(t);
  const requests = new Requests(state, now);
  const input = {
    projectId: project,
    device: 'laptop',
    sessionId: 'checkout',
    profile: 'sandbox' as const,
    action: 'open' as const,
  };
  const request = requests.send(input);
  assert.equal(requests.take(project, 'other'), null);
  assert.equal(requests.take('other', input.device), null);
  assert.equal(requests.take(project, input.device)?.id, request.id);
  assert.equal(requests.take(project, input.device), null);
  requests.finish(project, 'other', request.id, true);
  assert.equal(requests.status(project, request.id), 'received');
  const next = requests.send(input);
  advance(30_000);
  assert.equal(requests.status(project, request.id), 'unconfirmed');
  assert.equal(requests.status(project, next.id), 'expired');
  assert.equal(requests.take(project, input.device), null);
  requests.finish(project, input.device, request.id, true);
  requests.finish(project, input.device, request.id, false);
  assert.equal(requests.status(project, request.id), 'done');
});

test('delivery receipts can only advance in order from their recorded originating thread', async (t) => {
  const { delivery, origin, latest, ready, messenger } = setup(t);
  ready();
  const { id } = latest();
  assert.equal(delivery.mark(project, id, 'seen', origin), false);
  assert.equal(delivery.mark(project, id, 'processed', origin), false);
  await delivery.flush(project, messenger());
  assert.equal(delivery.mark(project, id, 'processed', { hostId: origin.hostId }), false);
  assert.equal(delivery.mark(project, id, 'processed', { ...origin, threadId: randomUUID() }), false);
  assert.equal(delivery.mark(project, id, 'processed', { ...origin, hostId: randomUUID() }), false);
  assert.equal(delivery.mark(project, id, 'acknowledged', origin), false);
  assert.equal(delivery.mark(project, id, 'processed', origin), true);
  assert.equal(delivery.mark(project, id, 'processed', origin), false);
  assert.equal(delivery.mark(project, id, 'acknowledged', origin), true);
});
