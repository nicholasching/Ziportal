import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { dirname, join, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import type { HotPayload, ViteDevServer } from 'vite';
import { canonicalDir, hasCode, overlaps, privateDir, readRegular } from '../storage/files.js';
import { checkIdentifier, checkPath, excludedPath, sha256 } from '../storage/manifest.js';
import type { PreviewSession } from '../storage/types.js';
import { privateAddress, PREVIEW_HEADER, PREVIEW_VERSION, type PreviewEndpoint } from './verify.js';
export { PREVIEW_HEADER, PREVIEW_VERSION, type PreviewEndpoint } from './verify.js';

/** Keep browser storage on a stable origin where possible. Never connect to a prior listener. */
async function bind(server: http.Server, host: string, home: string, identity: string): Promise<number> {
  const ports = privateDir(join(home, 'preview-ports'));
  const key = sha256(JSON.stringify([host, identity]));
  const saved = join(ports, key);
  const current = fs.lstatSync(saved, { throwIfNoEntry: false });
  const last = current?.isFile() && current.size <= 5 ? Number(readRegular(ports, key).bytes.toString()) : 0;
  const preferred = Number.isSafeInteger(last) && last >= 1024 && last <= 65535 ? last : 0;
  const listen = async (port: number) => {
    server.listen({ host, port, ipv6Only: isIP(host) === 6 });
    await once(server, 'listening');
  };
  try {
    await listen(preferred);
  } catch (error) {
    if (!preferred || !hasCode(error, 'EADDRINUSE', 'EACCES')) throw error;
    await listen(0);
  }
  const binding = server.address();
  if (!binding || typeof binding === 'string') throw new Error('Preview listener unavailable');
  if (preferred !== binding.port) {
    const temp = join(ports, randomUUID());
    try {
      fs.writeFileSync(temp, String(binding.port), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, saved);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return binding.port;
}

export function sourceRoot(checkout: string) {
  const root = canonicalDir(checkout);
  const renderer = join(root, 'renderer');
  const folder = fs.lstatSync(renderer, { throwIfNoEntry: false });
  const index = folder?.isDirectory()
    ? fs.lstatSync(join(renderer, 'index.html'), { throwIfNoEntry: false })
    : undefined;
  if (folder?.isSymbolicLink() || index?.isSymbolicLink()) {
    throw new Error('A preview renderer cannot be a linked directory');
  }
  const dedicated = index?.isFile() === true;
  const dir = dedicated ? renderer : root;
  if (!fs.lstatSync(join(dir, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Provide renderer/index.html or a standalone index.html for preview');
  }
  return { dir, dedicated };
}

const webAsset = /\.(?:m?js|jsx|tsx?|css|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i;
const reserved =
  /(^|[-_.])(?:config|preload|electron|main-process|server|backend|auth|tokens?|certs?|session|cookies?|vault|private|internal)(?:$|[-_.])/i;
const webDirs = new Set([
  'src',
  'assets',
  'styles',
  'images',
  'fonts',
  'components',
  'icons',
  'public',
  'scripts',
]);

function eligible(path: string, directory: boolean, dedicated: boolean): boolean {
  try {
    checkPath(path);
  } catch {
    return false;
  }
  const parts = path.split('/');
  if (excludedPath(path) || parts.some((p) => p.startsWith('.') || reserved.test(p))) return false;
  if (
    parts
      .slice(0, directory ? parts.length : -1)
      .some((p) => /^(?:main|node|db|migrations|preloads)$/i.test(p))
  )
    return false;
  if (!dedicated) {
    if (directory || parts.length > 1) {
      if (!webDirs.has(parts[0])) return false;
    } else if (!/^(?:index|app|style|styles|favicon|logo|main)\.[a-z0-9]+$/i.test(path)) return false;
  }
  return directory || path === 'index.html' || webAsset.test(path);
}

/**
 * Vite receives a private projection, never a checkout. Even its transform pipeline sees only
 * ordinary renderer files. No package scripts, user config, plugins, profiles or project cache
 * directories enter this tree. Only changed files are rewritten.
 */
class Renderer {
  private readonly files = new Map<string, { hash: string; bytes: number }>();
  private bytes = 0;
  private readonly watcher: fs.FSWatcher;
  private readonly dirty = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly source: ReturnType<typeof sourceRoot>,
    readonly root: string,
    fail: () => void,
    private readonly changed: (event: 'add' | 'change' | 'unlink', path: string) => void,
  ) {
    this.watcher = fs.watch(source.dir, { recursive: true, persistent: false }, (_, filename) => {
      const path = filename?.split(sep).join('/').normalize('NFC') ?? '';
      if (
        path &&
        !eligible(path, true, this.source.dedicated) &&
        !eligible(path, false, this.source.dedicated)
      )
        return;
      this.dirty.add(path);
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        try {
          for (const file of this.dirty) this.refresh(file);
          this.dirty.clear();
        } catch {
          fail();
        }
      }, 35);
    });
    this.watcher.on('error', fail);
    try {
      this.refresh('');
      if (!this.files.has('index.html')) throw new Error('Preview entry point unavailable');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    clearTimeout(this.timer);
    this.watcher.close();
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  private refresh(path: string) {
    const actual = join(this.source.dir, path);
    const item = fs.lstatSync(actual, { throwIfNoEntry: false });
    const previous = this.files.get(path);
    const dest = join(this.root, path);
    if (item?.isDirectory() && (!path || eligible(path, true, this.source.dedicated))) {
      if (previous) this.remove(path);
      const entries = new Set(fs.readdirSync(actual).map((name) => name.normalize('NFC')));
      const prefix = path ? path + '/' : '';
      for (const name of this.files.keys()) {
        if (name.startsWith(prefix) && !entries.has(name.slice(prefix.length).split('/')[0]))
          this.remove(name);
      }
      for (const name of entries) {
        const child = prefix + name;
        if (eligible(child, true, this.source.dedicated) || eligible(child, false, this.source.dedicated))
          this.refresh(child);
      }
    } else if (item?.isFile() && eligible(path, false, this.source.dedicated)) {
      const { bytes } = readRegular(this.source.dir, path);
      const hash = sha256(bytes);
      if (previous?.hash === hash) return;
      this.bytes += bytes.length - (previous?.bytes ?? 0);
      if (this.bytes > 128 * 1024 ** 2 || (!previous && this.files.size >= 10_000)) {
        throw new Error('The preview renderer is too large. Use a dedicated renderer directory.');
      }
      fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of this.files.keys()) if (name.startsWith(path + '/')) this.remove(name);
        fs.rmSync(dest, { recursive: true, force: true });
      }
      fs.writeFileSync(dest, bytes, { mode: 0o600 });
      this.files.set(path, { hash, bytes: bytes.length });
      this.changed(previous ? 'change' : 'add', dest);
    } else {
      for (const name of this.files.keys()) {
        if (name === path || name.startsWith(path + '/')) this.remove(name);
      }
    }
  }

  private remove(name: string) {
    const previous = this.files.get(name);
    if (!previous) return;
    fs.rmSync(join(this.root, name), { force: true });
    this.bytes -= previous.bytes;
    this.files.delete(name);
    this.changed('unlink', join(this.root, name));
  }
}

interface Grant {
  token: string;
  deviceId: string;
  sockets: Set<Duplex>;
  channels: Set<Duplex>;
  idle?: ReturnType<typeof setTimeout>;
}
interface Session {
  identity: string;
  devices: Map<string, Grant>;
  ready: Promise<{ url: string; stop(): Promise<void> }>;
  idle?: ReturnType<typeof setTimeout>;
}

function allowedRequest(url: string, renderer: Renderer): boolean {
  const [raw, query, extra] = url.split('?');
  if (extra !== undefined || !raw.startsWith('/') || raw.startsWith('//') || /%2f|%5c|%25/i.test(raw))
    return false;
  if (
    query &&
    !/^(?:(?:t=\d{1,16}|v=[\da-f]{1,32}|direct|import)(?:&|$))+$/.test(query) &&
    !(raw === '/index.html' && /^html-proxy&index=\d+\.js$/.test(query))
  )
    return false;
  if (raw === '/@vite/client' || raw === '/@vite/env') return true;
  let path: string;
  try {
    path = decodeURIComponent(raw.slice(1));
  } catch {
    return false;
  }
  return renderer.has(path || 'index.html');
}

function revokeGrant(grant: Grant) {
  clearTimeout(grant.idle);
  for (const socket of grant.sockets) socket.destroy();
  for (const socket of grant.channels) socket.destroy();
  grant.sockets.clear();
  grant.channels.clear();
}

/** The renderer needs one-way update notifications only. Do not expose the dev server's
 * custom RPC handlers or transmit compiler stacks and absolute filesystem paths. */
function restrictHotChannel(vite: ViteDevServer, renderer: Renderer) {
  vite.ws.on('connection', (socket) => socket.removeAllListeners('message'));
  const send = vite.ws.send.bind(vite.ws);
  vite.ws.send = (payload: HotPayload | string) => {
    if (typeof payload === 'string') return;
    if (payload.type === 'error') {
      return send({
        type: 'error',
        err: { message: 'Preview update failed. Review the source.', stack: '' },
      });
    }
    if (payload.type === 'prune') {
      return send({ type: 'prune', paths: payload.paths.filter((path) => allowedRequest(path, renderer)) });
    }
    if (
      payload.type === 'update' &&
      payload.updates.every(
        (update) => allowedRequest(update.path, renderer) && allowedRequest(update.acceptedPath, renderer),
      )
    ) {
      const updates = payload.updates.map(
        ({ type, timestamp, path, acceptedPath, explicitImportRequired, isWithinCircularImport }) => ({
          type,
          timestamp,
          path,
          acceptedPath,
          explicitImportRequired,
          isWithinCircularImport,
        }),
      );
      return send({ type: 'update', updates });
    }
    if (payload.type === 'full-reload' || payload.type === 'update') send({ type: 'full-reload', path: '*' });
  };
}

const contentTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

// Call only the required transform APIs. Do not expose general dev-server routes or source maps.
async function transform(req: IncomingMessage, renderer: Renderer, vite: ViteDevServer) {
  const [raw, query = ''] = req.url!.split('?');
  const path = decodeURIComponent(raw.slice(1)) || 'index.html';
  const type = contentTypes[path.split('.').pop()!.toLowerCase()];
  if (type && !query.split('&').includes('import')) {
    return { type, body: readRegular(renderer.root, path).bytes };
  }
  if (path === 'index.html' && !query.startsWith('html-proxy')) {
    const html = readRegular(renderer.root, path).bytes.toString('utf8');
    return { type: 'text/html', body: await vite.transformIndexHtml('/index.html', html) };
  }
  const css = path.endsWith('.css') && (req.headers.accept?.includes('text/css') || query.includes('direct'));
  const suffix = path === 'index.html' ? '?' + query : css ? '?direct' : '';
  const result = await vite.transformRequest('/' + path + suffix);
  if (!result) throw new Error('Renderer module unavailable');
  let body = result.code.replaceAll(renderer.root.replaceAll('\\', '/') + '/', '/');
  // Vite resolves its own env helper to an installation-specific /@fs URL. Route that one
  // built-in through the same authenticated origin without disclosing the installation path.
  if (path === '@vite/client') {
    body = body.replace(/^import ["']\/@fs\/[^"'\r\n]*\/client\/env\.mjs["'];/, 'import "/@vite/env";');
  }
  if (body.includes('/@fs/')) throw new Error('External modules are not served by the private preview');
  return { type: css ? 'text/css' : 'text/javascript', body };
}

/** One private HMR server per local source session, with revocable per-device bearer grants. */
export class PreviewHost {
  private readonly sessions = new Map<string, Session>();
  private readonly home: string;

  constructor(
    home: string,
    private readonly host = '127.0.0.1',
    private readonly reconnectMs = 30_000,
  ) {
    if (!privateAddress(host)) throw new Error('Use a literal loopback or private tailnet preview address');
    if (!Number.isSafeInteger(reconnectMs) || reconnectMs < 1 || reconnectMs > 300_000) {
      throw new Error('Invalid preview reconnect interval');
    }
    this.home = privateDir(home);
  }

  /** A sleeping or disconnected client may never send an explicit release. */
  private armExpiry(id: string, grant: Grant) {
    clearTimeout(grant.idle);
    const current = () => this.sessions.get(id)?.devices.get(grant.deviceId) === grant;
    if (!current() || grant.channels.size) return;
    grant.idle = setTimeout(() => {
      if (current() && !grant.channels.size) this.revoke(grant.deviceId, id);
    }, this.reconnectMs);
    grant.idle.unref();
  }

  async open(session: PreviewSession, deviceId = 'local'): Promise<PreviewEndpoint> {
    for (const id of [session.id, session.projectId, session.hostId, deviceId]) checkIdentifier(id);
    if (!session.checkout) throw new Error('A preview source needs a registered local checkout');
    const checkout = canonicalDir(session.checkout);
    if (overlaps(this.home, checkout))
      throw new Error('Preview sources must be separate from application data');
    const identity = JSON.stringify([session.projectId, session.hostId, checkout, session.configuration]);
    let entry = this.sessions.get(session.id);
    if (entry && entry.identity !== identity) throw new Error('Preview session identity changed');
    if (!entry) {
      const devices = new Map<string, Grant>();
      const ready = this.start(session.id, identity, checkout, devices);
      entry = { identity, devices, ready };
      this.sessions.set(session.id, entry);
      void ready.catch(() => {
        if (this.sessions.get(session.id) === entry) this.sessions.delete(session.id);
      });
    }
    clearTimeout(entry.idle);
    entry.idle = undefined;
    let grant = entry.devices.get(deviceId);
    if (!grant) {
      grant = {
        token: randomBytes(32).toString('base64url'),
        deviceId,
        sockets: new Set(),
        channels: new Set(),
      };
      entry.devices.set(deviceId, grant);
    }
    const { url } = await entry.ready;
    if (entry.devices.get(deviceId) !== grant) throw new Error('Preview access was revoked');
    this.armExpiry(session.id, grant);
    return { url, token: grant.token, version: PREVIEW_VERSION };
  }

  revoke(deviceId: string, sessionId?: string): void {
    for (const [id, entry] of this.sessions) {
      if (sessionId !== undefined && sessionId !== id) continue;
      const grant = entry.devices.get(deviceId);
      if (grant) {
        entry.devices.delete(deviceId);
        revokeGrant(grant);
        if (!entry.devices.size) {
          // Reopening a shell can reuse the same origin, but a released token stops working now.
          entry.idle = setTimeout(() => {
            if (this.sessions.get(id) === entry && !entry.devices.size) void this.close(id).catch(() => {});
          }, 1500);
          entry.idle.unref();
        }
      }
    }
  }

  async close(sessionId?: string): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [id, entry] of this.sessions) {
      if (sessionId !== undefined && sessionId !== id) continue;
      this.sessions.delete(id);
      clearTimeout(entry.idle);
      for (const grant of entry.devices.values()) revokeGrant(grant);
      entry.devices.clear();
      closing.push(
        entry.ready.then(
          (server) => server.stop(),
          () => {},
        ),
      );
    }
    await Promise.all(closing);
  }

  private async start(id: string, identity: string, checkout: string, devices: Map<string, Grant>) {
    const source = sourceRoot(checkout);
    const scratch = fs.mkdtempSync(join(privateDir(join(this.home, 'preview')), 'session-'));
    const gateway = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 });
    // Vite attaches its upgrade listener here. This server never listens on a network interface.
    const upgrades = http.createServer();
    let renderer: Renderer | undefined;
    let vite: ViteDevServer | undefined;
    let origin = '';
    const stop = async () => {
      renderer?.close();
      gateway.closeAllConnections();
      if (gateway.listening) await new Promise<void>((resolve) => gateway.close(() => resolve()));
      try {
        await vite?.close();
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      }
    };
    const authorize = (req: IncomingMessage): Grant | undefined => {
      if (
        !origin ||
        !privateAddress(req.socket.remoteAddress ?? '') ||
        req.headers.host !== origin.slice('http://'.length) ||
        (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        req.headers['sec-fetch-site'] === 'cross-site'
      )
        return;
      const token = req.headers[PREVIEW_HEADER.toLowerCase()];
      if (typeof token !== 'string' || token.length !== 43) return;
      for (const grant of devices.values()) if (grant.token === token) return grant;
    };
    gateway.on('request', (req, res) => {
      const grant = authorize(req);
      const fail = (status: number) => {
        if (!res.headersSent) res.writeHead(status, { 'Cache-Control': 'no-store' });
        res.end();
      };
      if (!grant) return fail(403);
      if (
        !vite ||
        !renderer ||
        (req.method !== 'GET' && req.method !== 'HEAD') ||
        !allowedRequest(req.url ?? '', renderer)
      )
        return fail(404);
      delete req.headers[PREVIEW_HEADER.toLowerCase()];
      this.armExpiry(id, grant);
      grant.sockets.add(req.socket);
      res.once('close', () => grant.sockets.delete(req.socket));
      void transform(req, renderer, vite).then(
        ({ type, body }) => {
          if (res.destroyed) return;
          res.writeHead(200, {
            'Content-Type': type,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy':
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
              "connect-src 'self' " +
              origin.replace(/^http:/, 'ws:') +
              "; img-src 'self' data: blob:; " +
              "object-src 'none'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
          });
          res.end(body);
        },
        () => fail(422),
      );
    });
    gateway.on('upgrade', (req, socket, head) => {
      const grant = authorize(req);
      const protocol = req.headers['sec-websocket-protocol'];
      if (
        !grant ||
        !vite ||
        req.headers.origin !== origin ||
        req.method !== 'GET' ||
        !['vite-hmr', 'vite-ping'].includes(String(protocol)) ||
        !/^\/(?:\?token=[a-zA-Z0-9_-]{1,128})?$/.test(req.url ?? '')
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      delete req.headers[PREVIEW_HEADER.toLowerCase()];
      grant.channels.add(socket);
      clearTimeout(grant.idle);
      socket.once('close', () => {
        grant.channels.delete(socket);
        this.armExpiry(id, grant);
      });
      upgrades.emit('upgrade', req, socket, head);
    });
    try {
      const root = privateDir(join(scratch, 'renderer'));
      renderer = new Renderer(
        source,
        root,
        () => {
          if (this.sessions.get(id)?.devices === devices) void this.close(id).catch(() => {});
        },
        (event, file) => vite?.watcher.emit(event, file),
      );
      const port = await bind(gateway, this.host, this.home, JSON.stringify([id, identity]));
      origin = new URL('http://' + (isIP(this.host) === 6 ? '[' + this.host + ']' : this.host) + ':' + port)
        .origin;
      const { createServer } = await import('vite');
      vite = await createServer({
        root,
        appType: 'mpa',
        configFile: false,
        envDir: false,
        envPrefix: [],
        publicDir: false,
        cacheDir: join(scratch, 'cache'),
        logLevel: 'silent',
        clearScreen: false,
        css: { postcss: { plugins: [] } },
        optimizeDeps: { noDiscovery: true, include: [] },
        server: {
          host: this.host,
          port,
          middlewareMode: true,
          cors: false,
          open: false,
          preTransformRequests: false,
          ws: { server: upgrades, clientPort: port },
          hmr: { overlay: false },
          // Only feed verified mirror writes to Vite. A second native watcher could replay the
          // initial HTML creation and reload a newly opened renderer unnecessarily.
          watch: null,
          fs: { strict: 'extended', allow: [root] },
        },
      });
      restrictHotChannel(vite, renderer);
      return { url: origin + '/', stop };
    } catch (error) {
      await stop();
      throw error;
    }
  }
}
