import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { once } from 'node:events';
import type { Queue } from './queue.js';
import type {
  Assignment,
  Capabilities,
  Credentials,
  Lease,
  Outcome,
  QueueWait,
  ServeOptions,
  ServerHandle,
  WorkerClient,
} from './types.js';
import { PROTOCOL_VERSION } from './types.js';
import {
  deny,
  ensure,
  identifier,
  identifiers,
  lease,
  object,
  ProtocolError,
  queueWaits,
} from './validation.js';

export { ProtocolError } from './validation.js';

const REQUEST_LIMIT = 2 * 1024 ** 2;
const RESPONSE_LIMIT = 8 * 1024 ** 2;
const PREFIX = `/v${PROTOCOL_VERSION}/`;

function loopback(host: string): boolean {
  return host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

function tailnet(host: string): boolean {
  if (isIP(host) === 4) {
    const [first, second] = host.split('.').map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  return isIP(host) === 6 && host.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

function endpoint(url: string, allowTailnetHttp: boolean): URL {
  const address = new URL(url);
  const host = address.hostname.replace(/^\[|\]$/g, '');
  ensure(
    address.pathname === '/' && !address.search && !address.hash && !address.username && !address.password,
    'Enter the coordinator origin without credentials, query or path',
  );
  if (host === 'localhost') address.hostname = '127.0.0.1';
  const local = loopback(host) || host === 'localhost';
  if (address.protocol === 'http:') {
    ensure(
      local || (allowTailnetHttp && tailnet(host)),
      'HTTP requires loopback or an explicitly enabled private tailnet IP',
    );
  } else {
    ensure(
      address.protocol === 'https:' && (local || tailnet(host) || host.endsWith('.ts.net')),
      'Use a private coordinator address or a tailnet HTTPS hostname',
    );
  }
  return address;
}

async function readJson(stream: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  if (Number(stream.headers['content-length']) > max) throw new ProtocolError('Request too large', 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) throw new ProtocolError('Request too large', 413);
    chunks.push(chunk);
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new ProtocolError('Invalid JSON');
  }
}

function respond(res: ServerResponse, status: number, content: object): void {
  const bytes = Buffer.from(JSON.stringify({ version: PROTOCOL_VERSION, ...content }));
  if (bytes.length > RESPONSE_LIMIT) throw new ProtocolError('Response too large', 413);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
}

function handler(queue: Queue, options: ServeOptions) {
  const attempts = new Map<string, { start: number; count: number }>();
  async function route(req: IncomingMessage): Promise<unknown> {
    const peer = req.socket.remoteAddress ?? '';
    if (!loopback(peer) && !tailnet(peer)) deny();
    if (
      req.method !== 'POST' ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined
    )
      deny();
    ensure(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 'Expected JSON');
    if (!req.url?.startsWith(PREFIX)) throw new ProtocolError('Unsupported protocol version', 404);
    const op = req.url.slice(PREFIX.length);
    if (op === 'pair') {
      const now = Date.now();
      for (const [ip, rate] of attempts) if (rate.start + 60_000 <= now) attempts.delete(ip);
      const rate = attempts.get(peer) ?? { start: now, count: 0 };
      attempts.set(peer, rate);
      if (++rate.count > 10) throw new ProtocolError('Try pairing again in one minute', 429);
      const body = await readJson(req, 4096);
      const credentials = queue.pair(body.code as string, body.deviceName as string);
      attempts.delete(peer);
      return credentials;
    }
    const token = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!token) deny();
    const client = queue.authenticate(token, options.extension);
    const input = await readJson(req, REQUEST_LIMIT);
    if (input.workerId !== client.workerId) deny();
    switch (op) {
      case 'claim': {
        let waiting: QueueWait[] | undefined;
        const task = await client.claim(
          input.capabilities as Capabilities,
          input.projectIds as string[] | undefined,
          input.reportWaiting === true
            ? (summary) => {
                waiting = summary;
              }
            : undefined,
        );
        // Earlier clients expect exactly an assignment or null.
        return waiting ? { waiting } : task;
      }
      case 'renew':
        return client.renew(input.lease as Lease);
      case 'interrupt':
        return client.interrupt(input.lease as Lease);
      case 'complete':
        return client.complete(input.lease as Lease, input.outcome as Outcome);
      case 'request':
        return client.request(input.projectId as string, input.path as string, input.body);
      default:
        throw new ProtocolError('Unknown operation', 404);
    }
  }

  return (req: IncomingMessage, res: ServerResponse): void => {
    void route(req)
      .then((data) => respond(res, 200, { data: data ?? null }))
      .catch((err) => {
        // Keep arbitrary extension, database and host errors on the coordinator.
        const error = err instanceof ProtocolError ? err : new ProtocolError('Operation unavailable', 500);
        if (!res.destroyed && !res.headersSent) respond(res, error.status, { error: error.message });
      });
  };
}

/** Only literal loopback / tailnet binds. Never opens a wildcard, LAN or public listener. */
export async function serve(queue: Queue, options: ServeOptions = {}): Promise<ServerHandle> {
  const host = options.host === 'localhost' ? '127.0.0.1' : (options.host ?? '127.0.0.1');
  ensure(loopback(host) || tailnet(host), 'Bind to a loopback or private tailnet IP');
  ensure(
    loopback(host) || options.tls || options.allowTailnetHttp,
    'Supply a TLS certificate or explicitly enable private tailnet HTTP',
  );
  const listener = handler(queue, options);
  const server = options.tls ? https.createServer(options.tls, listener) : http.createServer(listener);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 128;
  server.listen({ host, port: options.port ?? 0, ipv6Only: isIP(host) === 6 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Coordinator listener unavailable');
  const name = isIP(host) === 6 ? `[${host}]` : host;
  return {
    url: `${options.tls ? 'https' : 'http'}://${name}:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

async function post<T>(address: URL, op: string, body: object, token?: string): Promise<T> {
  const bytes = Buffer.from(JSON.stringify(body));
  if (bytes.length > REQUEST_LIMIT) throw new ProtocolError('Request too large', 413);
  const request = address.protocol === 'https:' ? https.request : http.request;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      new URL(PREFIX + op, address),
      {
        method: 'POST',
        // Do not follow redirects or route private traffic via a configured global HTTP proxy.
        agent: false,
        signal: AbortSignal.timeout(15_000),
        headers: {
          'Content-Length': bytes.length,
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      resolve,
    );
    // A timeout may also occur while reading the response body.
    req.on('error', reject);
    req.end(bytes);
  });
  let data: Record<string, unknown>;
  try {
    data = await readJson(response, RESPONSE_LIMIT);
  } finally {
    response.destroy();
  }
  ensure(data.version === PROTOCOL_VERSION, 'Unsupported coordinator response');
  if (response.statusCode !== 200) {
    throw new ProtocolError(
      typeof data.error === 'string' ? data.error : 'Coordinator unavailable',
      response.statusCode ?? 500,
    );
  }
  return data.data as T;
}

export async function pair(
  url: string,
  code: string,
  deviceName: string,
  options: { allowTailnetHttp?: boolean } = {},
): Promise<Credentials> {
  const address = endpoint(url, !!options.allowTailnetHttp);
  const credentials = await post<Omit<Credentials, 'url'>>(address, 'pair', { code, deviceName });
  return { ...credentials, url: address.origin, allowTailnetHttp: !!options.allowTailnetHttp };
}

export function remoteWorker(credentials: Credentials): WorkerClient {
  const { token, workerId } = credentials;
  const projectIds = identifiers(credentials.projectIds, 'projects');
  const address = endpoint(credentials.url, !!credentials.allowTailnetHttp);
  identifier(workerId);
  ensure(/^[\w-]{43}$/.test(token), 'Invalid worker credentials');
  let ignoredFilter: string | undefined;
  const incompatible = () =>
    new ProtocolError(
      'The coordinator ignored the project selection. Update the coordinator and reconnect this worker.',
      409,
    );
  return {
    workerId,
    projectIds: [...projectIds],
    claim: async (capabilities, requested = projectIds, onWaiting) => {
      const allowed = identifiers(requested, 'projects').filter((id) => projectIds.includes(id));
      if (ignoredFilter && !allowed.includes(ignoredFilter)) throw incompatible();
      const task = await post<Assignment | { waiting: unknown } | null>(
        address,
        'claim',
        { workerId, capabilities, projectIds: allowed, reportWaiting: onWaiting ? true : undefined },
        token,
      );
      if (task && 'waiting' in task) {
        ensure(onWaiting && !('jobId' in task), 'Unexpected queue summary');
        onWaiting(queueWaits(task.waiting));
        return null;
      }
      if (!task) onWaiting?.([]); // Older coordinator with no summary support.
      if (task && !allowed.includes(task.projectId)) {
        // Earlier v1 listeners ignore unknown fields. Return the unexpected lease once and
        // avoid repeatedly consuming attempts while the coordinator ignores a local opt-out.
        ignoredFilter = task.projectId;
        await post(address, 'interrupt', { workerId, lease: lease(task) }, token).catch(() => {});
        throw incompatible();
      }
      return task;
    },
    renew: (data) =>
      post(address, 'renew', { workerId, lease: { ...lease(data), phase: data.phase } }, token),
    interrupt: (data) => post(address, 'interrupt', { workerId, lease: lease(data) }, token),
    complete: (data, outcome) => post(address, 'complete', { workerId, lease: lease(data), outcome }, token),
    request: (projectId, path, body) => post(address, 'request', { workerId, projectId, path, body }, token),
  };
}
