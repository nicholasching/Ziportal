import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Codex, type Messenger } from '../adapters/codex.js';
import type { Portal } from './portal.js';
import {
  ProtocolError,
  type QueueWait,
  type Worker,
  type WorkerClient,
  type WorkerInfo,
  type WorkerOptions,
} from '../queue/index.js';

export async function maintenance(portal: Portal, messenger: Messenger = new Codex()) {
  for (const project of portal.policy.list()) {
    if (!project.authority) continue;
    portal.reconcile(project.id, 0);
    await portal.delivery.flush(project.id, messenger);
  }
  await portal.bridge.maintain();
}

interface Endpoint {
  id: string;
  pid: number;
  secret: string;
}
const pipePath = (id: string) =>
  process.platform === 'win32' ? `\\\\.\\pipe\\ziportal-${id}` : `/tmp/ziportal-${id}.sock`;
const endpoints = (portal: Portal): Endpoint[] =>
  portal.state.db
    .prepare('SELECT * FROM zp_presence')
    .all()
    .map((row) => ({
      id: String(row.id),
      pid: Number(row.pid),
      secret: String(row.secret),
    }))
    .filter((row) => /^[a-f\d-]{36}$/.test(row.id) && Number.isSafeInteger(row.pid) && row.pid > 0);

function signature(secret: string, context: string, payload: string) {
  return createHmac('sha256', secret).update(context).update('\0').update(payload).digest();
}

function send(socket: Socket, secret: string, context: string, value: unknown) {
  const payload = JSON.stringify(value);
  socket.write(Buffer.concat([signature(secret, context, payload), Buffer.from(payload + '\n')]));
}

async function receive<T>(socket: Socket, secret: string, context: string, limit: number): Promise<T> {
  socket.setTimeout(1000, () => socket.destroy());
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > limit) throw new Error('Presence message too large.');
    chunks.push(chunk);
    if (size > 32 && chunk.at(-1) === 10) break;
  }
  const bytes = Buffer.concat(chunks);
  const payload = bytes.subarray(32, -1).toString('utf8');
  if (bytes.length < 32 || !timingSafeEqual(bytes.subarray(0, 32), signature(secret, context, payload))) {
    throw new Error('Invalid presence message.');
  }
  return JSON.parse(payload) as T;
}

/**
 * Share live heartbeats with other processes using the same application home. Only the
 * endpoint registration is durable. Each request and response is authenticated separately.
 */
export class Presence {
  private readonly id = randomUUID();
  private readonly secret = randomBytes(32).toString('hex');
  private server?: Server;
  private started?: Promise<void>;

  constructor(private readonly portal: Portal) {}

  start() {
    return (this.started ??= this.listen());
  }

  private async listen() {
    const path = pipePath(this.id);
    const server = createServer((socket) => {
      socket.on('error', () => socket.destroy());
      void receive<{ project: string; nonce: string }>(socket, this.secret, 'query', 1024)
        .then(({ project, nonce }) => {
          const workers = this.portal.queue
            .workers(project)
            .filter((w) => w.lastSeen !== undefined && !w.revoked);
          send(socket, this.secret, nonce, workers);
          socket.end();
        })
        .catch(() => socket.destroy());
    });
    server.maxConnections = 32;
    server.listen(path);
    await once(server, 'listening');
    try {
      if (process.platform !== 'win32') chmodSync(path, 0o600);
      const { db } = this.portal.state;
      // A forced process exit may have left an orphan registration. Never poll-write it.
      for (const old of endpoints(this.portal)) {
        try {
          process.kill(old.pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
          db.prepare('DELETE FROM zp_presence WHERE id=?').run(old.id);
          if (process.platform !== 'win32') {
            const file = pipePath(old.id);
            const info = lstatSync(file, { throwIfNoEntry: false });
            if (info?.isSocket() && info.uid === process.getuid?.()) {
              try {
                unlinkSync(file);
              } catch {
                /* another process may have cleaned it */
              }
            }
          }
        }
      }
      db.prepare('INSERT INTO zp_presence VALUES(?,?,?)').run(this.id, process.pid, this.secret);
      this.server = server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  async close() {
    await this.started?.catch(() => {});
    if (!this.server) return;
    this.portal.state.db.prepare('DELETE FROM zp_presence WHERE id=?').run(this.id);
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }
}

export async function liveWorkers(portal: Portal, projectId: string): Promise<WorkerInfo[]> {
  const views = await Promise.all(
    endpoints(portal).map(async (point) => {
      const socket = connect(pipePath(point.id));
      const nonce = randomUUID();
      try {
        send(socket, point.secret, 'query', { project: projectId, nonce });
        return await receive<WorkerInfo[]>(socket, point.secret, nonce, 2 * 1024 * 1024);
      } catch {
        // A listener can stop between registry lookup and connect. Its devices appear offline.
        return [];
      } finally {
        socket.destroy();
      }
    }),
  );
  // Revocation and snooze always come from the authoritative registry, even across races.
  const rows = portal.queue.workers(projectId);
  const current = new Map(rows.map((row) => [row.id, row]));
  for (const status of views.flat()) {
    const row = current.get(status.id);
    if (!row || row.revoked || (row.lastSeen ?? -1) >= (status.lastSeen ?? -1)) continue;
    row.lastSeen = status.lastSeen;
    row.online = status.online;
    row.capabilities = status.capabilities;
  }
  return rows;
}

type Loop = {
  controller: AbortController;
  worker: Worker;
  finished: Promise<void>;
  waiting: () => QueueWait[];
};

/** Invalidate a long-lived client when another process disconnects or replaces its pairing. */
export function pairedClient(portal: Portal): WorkerClient {
  const client = portal.remote();
  function current() {
    return portal.credentials()?.workerId === client.workerId && !portal.bridge.revoked(client.workerId);
  }
  function scopes() {
    const credentials = portal.credentials();
    if (credentials?.workerId !== client.workerId || portal.bridge.revoked(client.workerId)) return [];
    const projects = portal.state.db.prepare('SELECT id FROM policy_projects WHERE authority=0').all();
    const enrolled = new Set(projects.map((row) => String(row.id)));
    return credentials.projectIds.filter((id) => enrolled.has(id));
  }
  function check(project?: string) {
    if (!current()) throw new ProtocolError('Coordinator pairing is no longer active.', 403);
    if (project && !scopes().includes(project))
      throw new ProtocolError('This project is no longer paired.', 410);
  }
  async function authenticated<T>(operation: () => Promise<T>, project?: string) {
    check(project);
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ProtocolError && error.status === 403)
        portal.bridge.rejectCredentials(client.workerId);
      if (project && error instanceof ProtocolError && error.status === 410)
        portal.bridge.leave(project, client.workerId);
      throw error;
    }
  }
  return {
    ...client,
    get projectIds() {
      return scopes();
    },
    claim: async (capabilities, requested, onWaiting) => {
      const projects = scopes().filter((id) => !requested || requested.includes(id));
      let summary: QueueWait[] | undefined;
      const task = await authenticated(() =>
        client.claim(
          capabilities,
          projects,
          onWaiting &&
            ((waits) => {
              summary = waits;
            }),
        ),
      );
      if (task && !scopes().includes(task.projectId)) {
        await client.interrupt(task).catch(() => {});
        check();
        return null;
      }
      check();
      if (summary && projects.every((id) => scopes().includes(id))) onWaiting?.(summary);
      return task;
    },
    renew: async (task) =>
      scopes().includes(task.projectId) && (await authenticated(() => client.renew(task), task.projectId)),
    complete: (task, outcome) => authenticated(() => client.complete(task, outcome), task.projectId),
    request: (project, path, body) => {
      check(project);
      return client.request(project, path, body);
    },
  };
}

/** One background loop per authority. A companion may host and participate in projects. */
export class Companion {
  private loops = new Map<string, Loop>();
  private closing = false;
  private failures = new Map<string, string>();
  private readonly presence: Presence;
  private local?: WorkerClient;

  constructor(
    readonly portal: Portal,
    private desktop = false,
    private power?: WorkerOptions['power'],
  ) {
    this.presence = new Presence(portal);
  }

  private run(key: string, client: WorkerClient) {
    const controller = new AbortController();
    let report: { at: number; waits: QueueWait[]; projects: string } | undefined;
    const worker = this.portal.worker(
      client,
      {
        capabilities: { desktop: this.desktop },
        power: this.power,
        onWaiting: this.desktop
          ? (waits) => {
              report = { at: Date.now(), waits, projects: client.projectIds.join() };
            }
          : undefined,
        onError: (err) => {
          report = undefined;
          this.failures.set(key, err.message);
        },
        onConnected: () => {
          this.failures.delete(key);
        },
      },
      this.desktop,
    );
    const loop = worker
      .run(controller.signal)
      .catch((err: Error) => {
        this.failures.set(key, err.message);
      })
      .finally(() => {
        this.loops.delete(key);
      });
    const waiting = () => {
      // A sleeping or disconnected companion must never display a cached queue as live.
      if (!report || !report.waits.length || controller.signal.aborted) return [];
      const age = Date.now() - report.at;
      return age >= 0 && age < 7000 && report.projects === client.projectIds.join() ? report.waits : [];
    };
    this.loops.set(key, { controller, worker, finished: loop, waiting });
  }

  get errors() {
    return [...this.failures.values()];
  }
  get activeCount() {
    return [...this.loops.values()].reduce((total, { worker }) => total + worker.activeCount, 0);
  }
  get waiting() {
    return [...this.loops.values()].flatMap((loop) => loop.waiting());
  }

  // Keep the worker and its active attempts alive when the owner enrolls another checkout.
  private localClient(): WorkerClient {
    const current = () => this.local!;
    return {
      get workerId() {
        return current().workerId;
      },
      get projectIds() {
        return current().projectIds;
      },
      claim: (report, projects, onWaiting) => current().claim(report, projects, onWaiting),
      renew: (task) => current().renew(task),
      interrupt: (task) => current().interrupt(task),
      complete: (task, result) => current().complete(task, result),
      request: (project, path, body) => current().request(project, path, body),
    };
  }

  async update() {
    if (this.closing) return;
    await this.presence.start();
    const local = this.portal.policy
      .list()
      .filter((p) => p.authority)
      .map((p) => p.id)
      .sort();
    if (local.length && local.join() !== this.local?.projectIds.join()) this.local = this.portal.local(local);
    const credentials = this.portal.credentials();
    const keys = [local.length ? 'local' : '', credentials?.workerId ?? ''].filter(Boolean);
    for (const key of this.failures.keys()) if (!keys.includes(key)) this.failures.delete(key);
    for (const [key, loop] of this.loops) {
      if (keys.includes(key) && !this.portal.bridge.revoked(key)) continue;
      loop.controller.abort();
      if (key !== 'local') loop.worker.interrupt();
      await loop.finished;
    }
    for (const key of keys) {
      if (!this.loops.has(key) && !this.closing && !this.portal.bridge.revoked(key)) {
        this.run(key, key === 'local' ? this.localClient() : pairedClient(this.portal));
      }
    }
  }

  interrupt() {
    for (const { worker } of this.loops.values()) worker.interrupt();
  }

  async close() {
    this.closing = true;
    for (const loop of this.loops.values()) loop.controller.abort();
    await Promise.all([...this.loops.values()].map((loop) => loop.finished));
    await this.presence.close();
  }
}

export async function untilStopped(signal: AbortSignal, body: () => Promise<void>, interval = 2000) {
  while (!signal.aborted) {
    await body();
    await delay(interval, null, { signal }).catch(() => {});
  }
}
