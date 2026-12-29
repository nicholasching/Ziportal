import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import type { Portal } from '../app/portal.js';
import { privateDir } from '../storage/files.js';
import { validateManifest } from '../storage/manifest.js';
import { NativeMirror, mirrorLimits } from './mirror.js';
import { serveRelay, localHeader, streamKey } from './relay.js';
import { PREVIEW_HEADER, verifyPreviewEndpoint, type PreviewEndpoint } from './verify.js';

const stale = 'Preview source changed during transfer.';
class Reconnect extends Error {}
const missing = 'Live source disconnected or access changed. Reopen the preview.';
function download(endpoint: PreviewEndpoint, path: string, limit: number, signal: AbortSignal) {
  return new Promise<Buffer>((resolve, reject) => {
    const req = get(
      endpoint.url + '/__zp_live/' + path,
      {
        agent: false,
        headers: { [PREVIEW_HEADER]: endpoint.token, 'X-Ziportal-Source': '1' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      },
      (res) => {
        if (res.statusCode === 204) {
          res.resume();
          resolve(Buffer.alloc(0));
          return;
        }
        if (res.statusCode !== 200) {
          res.destroy();
          reject(new Error(res.statusCode === 409 ? stale : missing));
          return;
        }
        let bytes = 0;
        const parts: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > limit) {
            res.destroy();
            reject(new Error('Oversized live update.'));
            return;
          }
          parts.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(parts)));
        res.on('error', () => reject(new Reconnect(missing)));
      },
    );
    req.once('error', () => reject(new Error(missing)));
  });
}
async function sync(
  endpoint: PreviewEndpoint,
  tree: NativeMirror,
  portal: Portal,
  project: string,
  signal: AbortSignal,
) {
  const raw = await download(endpoint, 'manifest/' + (tree.id ?? ''), mirrorLimits.manifest, signal);
  if (!raw.length) return false;
  const data = JSON.parse(raw.toString());
  const manifest = validateManifest(data, portal.policy.trustedSources(project));
  if (manifest.projectId !== project || Object.keys(manifest.files).length > mirrorLimits.files)
    throw new Error(missing);
  const known = new Set(Object.values(tree.files));
  const needed = [...new Set(Object.values(manifest.files))].filter((hash) => !known.has(hash));
  const blobs = new Map<string, Buffer>();
  let remaining = mirrorLimits.bytes;
  for (let i = 0; i < needed.length; i += 48) {
    const group = needed.slice(i, i + 48);
    const bytes = await download(
      endpoint,
      'files/' + manifest.id + '/' + group.join(','),
      remaining + group.length * 4,
      signal,
    );
    let index = 0;
    for (const digest of group) {
      const length = bytes.readUInt32BE(index);
      index += 4;
      if (length > mirrorLimits.blob || index + length > bytes.length) throw new Error(missing);
      blobs.set(digest, bytes.subarray(index, index + length));
      remaining -= length;
      index += length;
    }
    if (index !== bytes.length || remaining < 0) throw new Error(missing);
  }
  signal.throwIfAborted();
  return tree.apply(data, async (_id, digest) => {
    const bytes = blobs.get(digest);
    if (!bytes) throw new Error(stale);
    return bytes;
  });
}

export interface LiveUpdate {
  revision: string;
  restarting: boolean;
}

export async function receiveLive(
  portal: Portal,
  project: string,
  id: string,
  checkout: string,
  validate: () => void,
  deadline: number,
  closing: AbortSignal,
  report: (update?: LiveUpdate) => void,
  restricted = false,
) {
  const client = portal.remote(),
    credentials = portal.credentials();
  if (!credentials) throw new Error(missing);
  const endpoint = await client.request<PreviewEndpoint>(project, 'preview.live', { id, restricted });
  let verified = false;
  let tree: NativeMirror | undefined, relay: Awaited<ReturnType<typeof serveRelay>> | undefined;
  let timer: NodeJS.Timeout | undefined,
    transfer: Promise<boolean> | undefined,
    staging: Promise<void> | undefined;
  const abort = new AbortController();
  const close = async () => {
    if (abort.signal.aborted) return;
    clearTimeout(timer);
    report();
    abort.abort();
    relay?.close();
    if (verified)
      void client.request(project, 'preview.live-release', { id, token: endpoint?.token }).catch(() => {});
    await Promise.allSettled([transfer, staging]);
    tree?.close();
  };
  try {
    const origin = await verifyPreviewEndpoint(endpoint, credentials.url);
    verified = true;
    validate();
    tree = new NativeMirror(project, checkout, privateDir(join(portal.state.home, 'preview')), () =>
      portal.policy.trustedSources(project),
    );
    const mirror = tree;
    let restarting = false;
    const publish = () => {
      if (!abort.signal.aborted && mirror.id) report({ revision: mirror.id, restarting });
    };
    const update = async (signal: AbortSignal) => {
      for (let i = 0; i < 3; i++) {
        try {
          transfer = sync(
            { url: origin, version: endpoint.version, token: endpoint.token },
            mirror,
            portal,
            project,
            signal,
          );
          return await transfer;
        } catch (e) {
          if (!(e instanceof Reconnect || (e instanceof Error && e.message === stale)) || i === 2) throw e;
          validate();
          await delay(180 * (i + 1), undefined, { signal });
        }
      }
      throw new Error(stale);
    };
    const startup = AbortSignal.any([
      closing,
      abort.signal,
      AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    ]);
    startup.throwIfAborted();
    await update(startup);
    startup.throwIfAborted();
    validate();
    if (!mirror.id) throw new Error(missing);
    const rendererKey = streamKey();
    const local = { sockets: new Set<import('node:stream').Duplex>() };
    relay = await serveRelay({
      host: '127.0.0.1',
      upstream: origin,
      token: endpoint.token,
      authorize: (req) => (req.headers[localHeader.toLowerCase()] === rendererKey ? local : undefined),
    });
    return {
      rendererUrl: relay.origin,
      rendererKey,
      root: mirror.path,
      files: () => mirror.files,
      modules: join(checkout, 'node_modules'),
      close,
      setRestarting(value: boolean) {
        if (restarting === value) return;
        restarting = value;
        publish();
      },
      watch(rebuild: () => Promise<void>, fail: () => void, stage?: () => Promise<void>) {
        publish();
        const tick = async () => {
          if (abort.signal.aborted) return;
          try {
            const before = mirror.id;
            const needsBuild = await update(abort.signal);
            if (!abort.signal.aborted && before !== mirror.id) {
              validate();
              staging = stage?.();
              await staging;
              if (!abort.signal.aborted && needsBuild) await rebuild();
              publish();
            }
            if (!abort.signal.aborted) {
              timer = setTimeout(tick, 500).unref();
            }
          } catch {
            if (!abort.signal.aborted) fail();
          }
        };
        void tick();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
