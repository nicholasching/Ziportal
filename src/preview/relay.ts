import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { PREVIEW_HEADER, privateAddress } from './verify.js';

export const localHeader = 'X-Ziportal-Local';
export const streamKey = () => randomBytes(32).toString('base64url');
type Grant = { sockets: Set<Duplex> };
interface Relay {
  host: string;
  upstream: string;
  authorize(request: IncomingMessage): Grant | undefined;
  token?: string;
  control?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}
export function revoke(grant: Grant) {
  for (const socket of grant.sockets) socket.destroy();
  grant.sockets.clear();
}

// Two separate credentials. The native renderer has neither. Only the local
// proxy knows the device grant and neither secret reaches a Vite plugin.
function permitted(req: IncomingMessage) {
  const url = req.url ?? '';
  if (
    !['GET', 'HEAD'].includes(req.method ?? '') ||
    !/^\/(?!\/)/.test(url) ||
    url.includes('\\') ||
    req.headers['transfer-encoding'] ||
    Number(req.headers['content-length'] ?? 0) !== 0
  )
    return false;
  try {
    const path = decodeURIComponent(url.split('?')[0]);
    return (
      !path.includes('\\') &&
      !/[\0\r\n]/.test(path) &&
      !/(^|\/)(\.{1,2}|__open-in-editor|__zp_live|\.git|\.env(?:\.[^/]*)?)(\/|$)/i.test(path)
    );
  } catch {
    return false;
  }
}

export async function serveRelay(options: Relay) {
  const { host, token, authorize, control } = options;
  if (!privateAddress(host)) throw new Error('A private preview address is required.');
  const target = new URL(options.upstream);
  if (target.protocol !== 'http:' || !target.port || !privateAddress(target.hostname.replace(/^\[|\]$/g, '')))
    throw new Error('Unexpected preview address.');
  const server = http.createServer({ headersTimeout: 10000, requestTimeout: 15000 });
  const peers = new Set<Duplex>();
  let origin = '';
  server.on('connection', (socket) => {
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
  });
  const accept = (req: IncomingMessage) => {
    if (
      !origin ||
      req.headers.host !== origin.slice(7) ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return;
    const grant = authorize(req);
    if (!grant) return;
    if (!grant.sockets.has(req.socket)) {
      grant.sockets.add(req.socket);
      req.socket.once('close', () => grant.sockets.delete(req.socket));
    }
    return true;
  };
  function outgoing(req: IncomingMessage, ws = false) {
    const headers: http.OutgoingHttpHeaders = {};
    // Deliberately omit cookies, user credentials, referer and proxy headers.
    for (const name of ['accept', 'range', 'if-range', 'if-none-match', 'if-modified-since']) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    if (token) headers[PREVIEW_HEADER] = token;
    if (ws) {
      headers.connection = 'Upgrade';
      headers.upgrade = 'websocket';
      headers.origin = target.origin;
      for (const key of [
        'sec-websocket-key',
        'sec-websocket-version',
        'sec-websocket-protocol',
        'sec-websocket-extensions',
      ])
        if (req.headers[key]) headers[key] = req.headers[key];
    }
    return http.request(target, { path: req.url, method: req.method, headers, agent: false, timeout: 15000 });
  }
  server.on('request', (req, res) => {
    if (!accept(req)) {
      res.writeHead(403).end();
      return;
    }
    if (
      control &&
      req.headers['x-ziportal-source'] === '1' &&
      req.method === 'GET' &&
      req.url?.startsWith('/__zp_live/')
    ) {
      res.setHeader('cache-control', 'no-store');
      void control(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(409).end();
        else res.destroy();
      });
      return;
    }
    if (!permitted(req)) {
      res.writeHead(403).end();
      return;
    }
    let request: http.ClientRequest;
    try {
      request = outgoing(req);
    } catch {
      res.writeHead(400).end();
      return;
    }
    request.on('response', (reply) => {
      if (reply.statusCode && reply.statusCode >= 300 && reply.statusCode < 400 && reply.statusCode !== 304) {
        reply.destroy();
        res.writeHead(502).end();
        return;
      }
      for (const key of [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'etag',
        'last-modified',
        'vary',
      ]) {
        const value = reply.headers[key];
        if (value) res.setHeader(key, value);
      }
      res.setHeader('cache-control', 'no-store');
      res.statusCode = reply.statusCode ?? 502;
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.on('close', () => {
      if (!res.writableFinished) request.destroy();
    });
    request.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    request.on('timeout', () => request.destroy());
    request.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (
      !accept(req) ||
      !permitted(req) ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !['vite-hmr', 'vite-ping'].includes(req.headers['sec-websocket-protocol'] ?? '')
    ) {
      socket.destroy();
      return;
    }
    if (!req.headers['sec-websocket-key'] || req.headers['sec-websocket-version'] !== '13') {
      socket.destroy();
      return;
    }
    let request: http.ClientRequest;
    try {
      request = outgoing(req, true);
    } catch {
      socket.destroy();
      return;
    }
    request.on('error', () => socket.destroy());
    request.on('timeout', () => request.destroy());
    request.on('response', (reply) => {
      reply.destroy();
      socket.destroy();
    });
    socket.on('error', () => request.destroy());
    socket.once('close', () => request.destroy());
    request.on('upgrade', (reply, remote, rest) => {
      if (socket.destroyed) {
        remote.destroy();
        return;
      }
      const fields = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
      for (const name of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
        const value = reply.headers[name];
        if (value) fields.push(name + ': ' + value);
      }
      socket.write(fields.join('\r\n') + '\r\n\r\n');
      if (rest.length) socket.write(rest);
      if (head.length) remote.write(head);
      remote.once('error', () => socket.destroy());
      remote.once('close', () => socket.destroy());
      socket.once('close', () => remote.destroy());
      remote.pipe(socket).pipe(remote);
    });
    request.end();
  });
  server.listen({ host, port: 0, ipv6Only: isIP(host) === 6 });
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No preview listener.');
  origin = 'http://' + (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + addr.port;
  const close = () => {
    server.close();
    for (const peer of peers) peer.destroy();
  };
  server.on('error', close);
  return { origin, close };
}
