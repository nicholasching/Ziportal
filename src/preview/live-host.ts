import { previewCommand } from '../app/isolation.js';
import { spawnPreview } from './launch.js';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { scratchEnv } from '../app/runner.js';
import type { Portal } from '../app/portal.js';
import { privateDir } from '../storage/files.js';
import { MirrorSource, NativeMirror, type MirrorManifest } from './mirror.js';
import { serveRelay, revoke, streamKey } from './relay.js';
import { previewSetup } from './setup.js';
import { PREVIEW_HEADER, PREVIEW_VERSION } from './verify.js';

type Access = { worker: string; sockets: Set<Duplex>; touched: number };
type Slot = {
  project: string;
  restricted?: boolean;
  grants: Map<string, Access>;
  ready: Promise<{ origin: string; stop: () => Promise<void> }>;
  stopped: boolean;
};
const denied = 'Live preview is unavailable. Review source sharing on both devices.';

/** A Vite instance and private working tree are shared only within this source session. */
export class LiveHost {
  private closing = new Set<Promise<void>>();
  private slots = new Map<string, Slot>();
  constructor(
    private portal: Portal,
    private host: string,
    private allowed: (worker: string, project: string, session: string) => boolean,
  ) {}
  private setup(project: string, id: string) {
    const setup = previewSetup(this.portal, project, id);
    if (
      !this.portal.project(project).authority ||
      !setup.live ||
      !setup.ready ||
      setup.active !== 'electron-vite' ||
      !setup.native.checkout ||
      !setup.native.configFile
    )
      throw new Error(denied);
    return {
      restricted: setup.restricted,
      checkout: setup.native.checkout,
      configFile: setup.native.configFile,
      include: setup.includeUntracked,
      // NativeMirror separately enforces matching launch inputs on each update.
      fingerprint: setup.persistent ? setup.native.scope : setup.native.fingerprint,
    };
  }
  async open(project: string, id: string, worker: string, requireIsolation = false) {
    if (!this.allowed(worker, project, id)) throw new Error(denied);
    const config = this.setup(project, id);
    if (requireIsolation && !config.restricted) throw new Error(denied);
    let slot = this.slots.get(id);
    if (!slot) {
      const grants = new Map<string, Access>();
      const ready = this.start(project, id, config, grants);
      slot = { project, grants, ready, restricted: config.restricted, stopped: false };
      this.slots.set(id, slot);
      ready.catch(() => this.drop(id, slot!));
    }
    if (slot.project !== project || slot.restricted !== config.restricted) throw new Error(denied);
    const token = streamKey();
    slot.grants.set(token, { worker, sockets: new Set(), touched: Date.now() });
    const { origin } = await slot.ready;
    if (slot.stopped || !slot.grants.has(token) || !this.allowed(worker, project, id)) {
      this.release(worker, id, token);
      throw new Error(denied);
    }
    return { version: PREVIEW_VERSION, url: origin, token };
  }
  private drop(id: string, slot: Slot) {
    if (slot.stopped) return;
    slot.stopped = true;
    if (this.slots.get(id) === slot) this.slots.delete(id);
    for (const access of slot.grants.values()) revoke(access);
    slot.grants.clear();
    const dispose = slot.ready
      .then(
        (v) => v.stop(),
        () => {},
      )
      .catch(() => {});
    this.closing.add(dispose);
    void dispose.finally(() => this.closing.delete(dispose));
    return dispose;
  }
  release(worker: string, id?: string, token?: string) {
    for (const [session, slot] of this.slots) {
      if (id !== undefined && id !== session) continue;
      for (const [key, access] of slot.grants) {
        if (worker !== access.worker || (token !== undefined && token !== key)) continue;
        revoke(access);
        slot.grants.delete(key);
      }
      if (!slot.grants.size) void this.drop(session, slot);
    }
  }
  check() {
    for (const [id, slot] of this.slots)
      for (const [token, grant] of slot.grants) {
        if (Date.now() - grant.touched > 30000 || !this.allowed(grant.worker, slot.project, id))
          this.release(grant.worker, id, token);
      }
  }
  async close() {
    for (const [id, slot] of this.slots) this.drop(id, slot);
    await Promise.all(this.closing);
  }
  private async start(
    project: string,
    id: string,
    config: ReturnType<LiveHost['setup']>,
    grants: Map<string, Access>,
  ) {
    const { checkout, configFile, include } = config;
    const pins = () => this.portal.policy.trustedSources(project);
    const work = mkdtempSync(join(privateDir(join(this.portal.state.home, 'preview')), 'live-'));
    const controller = new AbortController();
    let source: MirrorSource | undefined, tree: NativeMirror | undefined, current: MirrorManifest | undefined;
    let closeChild: (() => Promise<void>) | undefined,
      relay: Awaited<ReturnType<typeof serveRelay>> | undefined;
    let timer: NodeJS.Timeout | undefined, refresh: Promise<void> | undefined;
    const stop = async () => {
      controller.abort();
      clearTimeout(timer);
      relay?.close();
      source?.close();
      await Promise.allSettled([refresh, closeChild?.()]);
      tree?.close();
      await rm(work, { force: true, recursive: true, maxRetries: 3 });
    };
    const fail = () => {
      const slot = this.slots.get(id);
      if (slot?.grants === grants) void this.drop(id, slot);
    };
    const validate = () => {
      const next = this.setup(project, id);
      if (
        config.restricted !== next.restricted ||
        config.fingerprint !== next.fingerprint ||
        next.include !== include ||
        !grants.size
      )
        throw new Error(denied);
    };
    try {
      source = new MirrorSource(project, checkout, pins, include);
      tree = new NativeMirror(project, checkout, work, pins);
      const update = async () => {
        if (controller.signal.aborted) return;
        const manifest = await source!.manifest(current?.id);
        if (!manifest) return;
        validate();
        const read = source!.reader(manifest.id);
        await tree!.apply(manifest, async (_key, digest) => read(digest));
        current = manifest;
      };
      await update();
      this.check();
      validate();
      const tools = this.portal.scriptRuntime().resolve({ path: checkout, profile: work });
      const script = join(work, 'native-preview.cjs');
      writeFileSync(script, readFileSync(new URL('../../../scripts/native-preview.cjs', import.meta.url)), {
        flag: 'wx',
      });
      tools.assertCurrent();
      const command = config.restricted
        ? previewCommand(
            tools.node,
            [script],
            { path: tree.path, profile: work },
            join(checkout, 'node_modules'),
            'loopback',
          )
        : { file: tools.node, args: [script] };
      const control = spawnPreview(command, tree.path, scratchEnv(work, tools));
      const { child } = control;
      const port = Promise.withResolvers<number>();
      const exited = new Promise<void>((resolve) =>
        child.once('close', () => {
          resolve();
          port.reject(new Error(denied));
          fail();
        }),
      );
      child.once('error', () => port.reject(new Error(denied)));
      child.on('message', (msg: { kind: string; port?: number }) => {
        if (msg.kind === 'serving' && Number.isInteger(msg.port) && msg.port! > 0 && msg.port! <= 65535)
          port.resolve(msg.port!);
        if (msg.kind === 'error')
          port.reject(new Error('The approved Electron Vite server could not start.'));
      });
      closeChild = async () => {
        if (control.connected()) control.send({ kind: 'stop' }, () => {});
        const kill = setTimeout(() => child.kill('SIGKILL'), 4000).unref();
        await exited;
        clearTimeout(kill);
      };
      const timeout = setTimeout(() => port.reject(new Error('Preview host timed out.')), 12000);
      control.send(
        { kind: 'host', configFile, restricted: config.restricted, modules: join(checkout, 'node_modules') },
        (error) => {
          if (error) port.reject(error);
        },
      );
      const upstream = 'http://127.0.0.1:' + (await port.promise.finally(() => clearTimeout(timeout)));
      validate();
      relay = await serveRelay({
        host: this.host,
        upstream,
        authorize: (req) => {
          const token = req.headers[PREVIEW_HEADER.toLowerCase()];
          if (typeof token !== 'string') return;
          const grant = grants.get(token);
          if (grant) grant.touched = Date.now();
          return grant;
        },
        control: async (req, res) => {
          const [, , op, key, list] = req.url!.split('/');
          if (op === 'manifest') {
            await refresh;
            if (!current) throw new Error(denied);
            if (current.id === key) {
              res.writeHead(204).end();
              return;
            }
            res.end(JSON.stringify(current));
            return;
          }
          if (op !== 'files' || !current || key !== current.id || !list) throw new Error(denied);
          const digests = list.split(',');
          if (digests.length > 48 || new Set(digests).size !== digests.length) throw new Error(denied);
          // Buffer a bounded batch before writing so a concurrent edit can never mix revisions.
          const parts: Buffer[] = [];
          const read = source!.reader(key);
          for (const hash of digests) {
            const bytes = read(hash);
            const size = Buffer.alloc(4);
            size.writeUInt32BE(bytes.length);
            parts.push(size, bytes);
          }
          for (const part of parts)
            if (!res.write(part)) await once(res, 'drain', { signal: AbortSignal.timeout(10000) });
          res.end();
        },
      });
      let nextCheck = 0;
      const tick = () => {
        refresh = (async () => {
          if (Date.now() >= nextCheck) {
            validate();
            this.check();
            nextCheck = Date.now() + 2000;
          }
          await update();
        })();
        void refresh.then(() => {
          if (!controller.signal.aborted) timer = setTimeout(tick, 350).unref();
        }, fail);
      };
      timer = setTimeout(tick, 350).unref();
      return { origin: relay.origin, stop };
    } catch (error) {
      await stop();
      throw error;
    }
  }
}
