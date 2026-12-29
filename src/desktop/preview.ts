import { receiveLive } from '../preview/live-client.js';
import { previewSetup } from '../preview/setup.js';
import type { ScriptRuntime } from '../app/runner.js';
import { launchNative, reservedNative } from './native.js';
import { BrowserWindow, session, type Session } from 'electron';
import { randomUUID } from 'node:crypto';
import type { Portal } from '../app/portal.js';
import type { OpenRequest } from '../app/requests.js';
import type { PreviewRouting } from '../app/preview-routing.js';
import { PREVIEW_HEADER, verifyPreviewEndpoint, type PreviewEndpoint } from '../preview/verify.js';
import type { PreviewAdapter, PreviewInstance, PreviewRequest, PreviewSession } from '../storage/index.js';

function configure(partition: Session, origin: string, token: string) {
  const websocket = origin.replace(/^http:/, 'ws:');
  const sameSource = (url: URL | null) =>
    url &&
    !url.username &&
    !url.password &&
    ((url.protocol === 'http:' && url.origin === origin) ||
      (url.protocol === 'ws:' && url.origin === websocket));
  const preventDownload = (event: Electron.Event) => event.preventDefault();
  const cleanup = () => {
    partition.webRequest.onBeforeSendHeaders(null);
    partition.webRequest.onBeforeRequest(null);
    partition.removeListener('will-download', preventDownload);
    partition.setPermissionRequestHandler(null);
    partition.setPermissionCheckHandler(null);
  };
  try {
    partition.setPermissionRequestHandler((_window, _permission, callback) => callback(false));
    partition.setPermissionCheckHandler(() => false);
    partition.on('will-download', preventDownload);
    partition.webRequest.onBeforeRequest((request, respond) => {
      const url = URL.parse(request.url);
      respond({ cancel: !sameSource(url) && url?.protocol !== 'data:' && url?.protocol !== 'blob:' });
    });
    partition.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, respond) => {
      for (const key of Object.keys(requestHeaders)) {
        if (key.toLowerCase() === PREVIEW_HEADER.toLowerCase()) delete requestHeaders[key];
      }
      if (sameSource(URL.parse(url))) requestHeaders[PREVIEW_HEADER] = token;
      respond({ requestHeaders });
    });
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function load(window: BrowserWindow, origin: string, expiresAt?: number) {
  let loaded = false;
  window.webContents.once('did-navigate', (_event, url, status) => {
    loaded = status === 200 && url === origin + '/';
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = expiresAt === undefined ? 15_000 : Math.min(15_000, Math.max(1, expiresAt - Date.now()));
  try {
    await Promise.race([
      window.loadURL(origin + '/'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Preview startup timed out.')), timeout).unref();
      }),
    ]);
    if (!loaded || window.isDestroyed()) throw new Error('Preview could not open.');
  } finally {
    clearTimeout(timer);
  }
}

interface WindowEntry {
  window: BrowserWindow;
  receipt: string;
  source: PreviewSession;
  workerId?: string;
}

/** Every renderer gets an isolated browser context and no IPC or filesystem bridge. */
export class PreviewWindows implements PreviewAdapter {
  readonly supportsSandbox = true;
  private readonly windows = new Map<string, WindowEntry>();
  private readonly releasing = new Map<string, Promise<void>>();
  private native = new Map<string, ReturnType<typeof launchNative>>();
  private generation = 0;
  private opening = new AbortController();
  cancelOpening() {
    this.opening.abort();
    this.opening = new AbortController();
  }
  private closing = false;

  constructor(
    private portal: Portal,
    private routing: () => PreviewRouting,
    private hidden: boolean,
    private runtime: ScriptRuntime = portal.scriptRuntime(),
    private refresh: () => void = () => {},
  ) {}

  private shared(id: string, workerId: string, incoming = false) {
    const credentials = this.portal.credentials();
    if (
      credentials?.workerId !== workerId ||
      this.portal.bridge.revoked(workerId) ||
      !credentials.projectIds.includes(id)
    )
      return false;
    const project = this.portal.project(id);
    return (
      !project.authority &&
      project.trusted &&
      this.portal.state.get('shared.' + id) === true &&
      (!incoming || this.portal.state.get('remote-preview.' + id) === true)
    );
  }

  validate(request: PreviewRequest) {
    if (this.closing || (request.expiresAt !== undefined && Date.now() >= request.expiresAt)) {
      throw new Error('Preview request expired.');
    }
    const project = this.portal.project(request.projectId);
    if (!project.trusted) throw new Error('Trust the selected source revision first.');
    if (
      project.authority !== !!request.session.checkout ||
      !this.portal.bridge
        .sessions(project.id)
        .some((s) => s.id === request.sessionId && s.hostId === request.hostId)
    ) {
      throw new Error('Select a current source session.');
    }
    if (!project.authority && !this.shared(project.id, this.portal.credentials()?.workerId ?? '')) {
      throw new Error('Preview access is unavailable.');
    }
  }

  private checkNative(req: PreviewRequest) {
    this.validate(req);
    const setup = previewSetup(this.portal, req.projectId, req.sessionId, this.runtime.issue);
    if (!setup.ready || setup.active === 'web')
      throw new Error(setup.problem ?? 'Enable native preview on this device first.');
    if (
      req.incoming &&
      (!setup.incoming || !this.shared(req.projectId, this.portal.credentials()?.workerId ?? '', true))
    )
      throw new Error('Allow native requests on this device first.');
    return setup;
  }

  async start(req: PreviewRequest) {
    this.validate(req);
    if (req.native) {
      const setup = this.checkNative(req);
      if (req.profile === 'sandbox' && setup.restricted && !setup.isolationAvailable)
        throw new Error('OS isolation is required for Sandbox but unavailable on this device.');
      const check = () => this.checkNative({ ...req, expiresAt: undefined });
      const stream =
        setup.live && !req.session.checkout
          ? await receiveLive(
              this.portal,
              req.projectId,
              req.sessionId,
              setup.native.checkout!,
              check,
              req.expiresAt ?? Date.now() + 30000,
              this.opening.signal,
              (update) => {
                const map = this.portal.bridge.devices.liveUpdates;
                const wasRestarting = !!map.get(req.id)?.restarting;
                if (update) map.set(req.id, update);
                else map.delete(req.id);
                if (wasRestarting !== !!update?.restarting) this.refresh();
              },
              setup.restricted && req.profile === 'sandbox',
            )
          : undefined;
      let app: ReturnType<typeof launchNative>;
      try {
        this.checkNative(req);
        app = launchNative(
          req,
          setup,
          this.runtime,
          (receipt) => {
            this.native.delete(req.id);
            this.portal.previews.exited(req.id, receipt);
          },
          stream,
          this.portal.state.home,
        );
      } catch (e) {
        await stream?.close();
        throw e;
      }
      this.native.set(req.id, app);
      try {
        await app.ready;
        this.checkNative(req);
        if (!this.native.has(req.id)) throw new Error('The app closed before it was ready.');
        return app.receipt;
      } catch (error) {
        await app.stop();
        throw error;
      }
    }
    const generation = this.generation;
    const credentials = req.session.checkout ? undefined : this.portal.credentials();
    const client = credentials && this.portal.remote();
    const host = this.routing().host;
    const current = () => {
      if (
        client &&
        (generation !== this.generation || this.portal.credentials()?.workerId !== client.workerId)
      ) {
        throw new Error('Preview source disconnected.');
      }
      this.validate(req);
    };
    // The host shares one grant across this device's profiles. Order a fast reopen after
    // any previous release, so the delayed release cannot invalidate the replacement.
    const key = JSON.stringify([client?.workerId, req.sessionId]);
    const pending = this.releasing.get(key);
    if (pending) await pending;
    current();
    const endpoint = client
      ? await client.request<PreviewEndpoint>(req.projectId, 'preview.open', { id: req.sessionId })
      : await host.open(req.session);
    const receipt = randomUUID();
    let cleanup: (() => void) | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.windows.delete(req.id);
      cleanup?.();
      this.portal.previews.exited(req.id, receipt);
      if (
        this.portal.previews
          .active(req.projectId)
          .some((i) => i.sessionId === req.sessionId && i.id !== req.id)
      )
        return;
      if (!client) host.revoke('local', req.sessionId);
      else if (
        this.portal.credentials()?.workerId === client.workerId &&
        !this.portal.bridge.revoked(client.workerId)
      ) {
        const releasing = client
          .request(req.projectId, 'preview.release', {
            id: req.sessionId,
            report: this.portal.bridge.devices.local(req.projectId, 'source'),
          })
          .then(
            () => {},
            () => {},
          )
          .finally(() => this.releasing.delete(key));
        this.releasing.set(key, releasing);
      }
    };

    let win: BrowserWindow | undefined;
    try {
      current();
      const origin = await verifyPreviewEndpoint(endpoint, credentials?.url);
      current();
      const partition =
        req.profile === 'sandbox'
          ? session.fromPartition('zp-' + req.id, { cache: false })
          : session.fromPath(req.profilePath, { cache: false });
      cleanup = configure(partition, origin, endpoint.token);
      await partition.setProxy({ mode: 'direct' });
      current();
      const name = this.portal.project(req.projectId).name;
      win = new BrowserWindow({
        title: [name, req.session.name, req.profile].join(' · '),
        width: 1060,
        height: 740,
        show: false,
        backgroundColor: '#fafafa',
        autoHideMenuBar: true,
        webPreferences: {
          session: partition,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          devTools: false,
        },
      });
      win.once('closed', release);
      this.windows.set(req.id, { window: win, receipt, source: req.session, workerId: client?.workerId });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event, url) => {
        if (URL.parse(url)?.origin !== origin) event.preventDefault();
      });
      win.webContents.once('render-process-gone', () => {
        if (win && !win.isDestroyed()) win.destroy();
      });
      win.on('page-title-updated', (event) => event.preventDefault());
      await load(win, origin, req.expiresAt);
      current();
      if (!this.hidden) win.show();
      return receipt;
    } catch (error) {
      if (win && !win.isDestroyed()) win.destroy();
      release();
      throw error;
    }
  }

  isRunning(instance: PreviewInstance) {
    if (instance.receipt?.startsWith('native:'))
      return this.native.get(instance.id)?.receipt === instance.receipt || reservedNative(instance.receipt);
    const entry = this.windows.get(instance.id);
    return !!entry && !entry.window.isDestroyed() && entry.receipt === instance.receipt;
  }

  focus(instance: PreviewInstance) {
    if (this.native.get(instance.id)?.receipt === instance.receipt)
      return this.native.get(instance.id)?.focus();
    if (this.isRunning(instance) && !this.hidden) this.windows.get(instance.id)?.window.focus();
  }

  async stop(instance: PreviewInstance) {
    if (instance.receipt?.startsWith('native:')) {
      const app = this.native.get(instance.id);
      if (!app || app.receipt !== instance.receipt)
        throw new Error('Wait for the previous native preview to close.');
      return app.stop();
    }
    if (!this.isRunning(instance)) throw new Error('This preview is no longer running.');
    this.windows.get(instance.id)!.window.destroy();
  }

  async execute(req: OpenRequest, incoming = false) {
    const p = this.portal.project(req.projectId);
    if (this.closing || Date.now() >= req.expiresAt) throw new Error('Request expired.');
    if (req.action === 'stop') {
      const active = this.portal.previews
        .active(p.id)
        .filter((i) => (!req.sessionId || req.sessionId === i.sessionId) && req.profile === i.profile);
      if (active.length !== 1) throw new Error('Select a running preview.');
      if (incoming && active[0].receipt?.startsWith('native:')) {
        const access = previewSetup(this.portal, p.id, active[0].sessionId);
        if (!access.incoming || (req.profile === 'default' && access.sandboxOnly))
          throw new Error('Stop this preview on the destination.');
      }
      return this.portal.previews.stop(active[0].id, this);
    }
    if (!p.trusted || (!p.authority && !this.shared(p.id, this.portal.credentials()?.workerId ?? ''))) {
      throw new Error('Trust the current source revision and check preview access first.');
    }
    const session = this.portal.selectedSession(p.id, req.sessionId);
    if (!session) throw new Error('Select a source session.');
    const setup = previewSetup(this.portal, p.id, session.id, this.runtime.issue);
    const native = setup.active !== 'web';
    if (native !== (req.native === true))
      throw new Error('Preview mode changed. Check the destination and try again.');
    if (!setup.ready) throw new Error(setup.problem);
    if (req.profile === 'default' && setup.sandboxOnly && incoming)
      throw new Error('An existing profile must be opened on this device.');
    await this.portal.previews.launch(session, req.profile, this, {
      defaultProfile: native && req.profile === 'default' ? setup.profilePath : undefined,
      // Accept the request within its original lease. A cold Windows VM needs
      // extra time to copy the dependencies and start its own desktop.
      expiresAt:
        native && req.profile === 'sandbox' && setup.restricted && process.platform === 'win32'
          ? Date.now() + 120000
          : req.expiresAt,
      native,
      incoming,
    });
  }

  async poll(remote = false) {
    if (this.closing) return;
    // Another process can remove credentials. The local tick continues even when
    // the controller has no coordinator left to poll.
    for (const { workerId, source, window } of this.windows.values()) {
      const allowed = workerId
        ? this.shared(source.projectId, workerId)
        : this.portal.project(source.projectId).trusted;
      if ((!allowed || !this.portal.selectedSession(source.projectId, source.id)) && !window.isDestroyed())
        window.destroy();
    }
    for (const app of this.native.values()) {
      try {
        this.checkNative({ ...app.req, expiresAt: undefined });
      } catch {
        await app.stop();
      }
    }
    const device = remote ? this.portal.credentials()?.workerId : this.portal.state.hostId;
    if (!device || (remote && this.portal.bridge.revoked(device))) {
      this.closeRemote();
      return;
    }
    const client = remote ? this.portal.remote() : undefined;
    const queue = this.routing().requests;
    const generation = this.generation;
    for (const project of this.portal.policy.list()) {
      const id = project.id;
      if (this.closing || (client && generation !== this.generation)) return;
      if (client) {
        if (project.authority || !client.projectIds.includes(id)) continue;
        const directory = this.portal.bridge.devices;
        const shared = this.shared(id, device);
        // Older coordinators do not implement status exchange. Keep their existing request flow working.
        const report = await client
          .request(id, 'device.status', {
            report: directory.local(id, shared ? 'source' : 'fixture', device),
          })
          .catch(() => undefined);
        if (this.closing || generation !== this.generation || this.portal.credentials()?.workerId !== device)
          return;
        if (report) directory.record(id, device, report, shared && this.shared(id, device));
        if (!this.shared(id, device, true)) continue;
      }
      // Maintenance checks connectivity and revocation separately. Failure of one
      // request must leave previews of other projects running.
      const req: OpenRequest | null = client
        ? await client.request<OpenRequest | null>(id, 'preview.take').catch(() => null)
        : queue.take(id, device);
      if (!req || req.projectId !== id || req.device !== device || typeof req.id !== 'string') continue;
      if (client && (generation !== this.generation || !this.shared(id, device, true))) continue;
      let ok = false;
      try {
        if (
          ['open', 'stop'].includes(req.action) &&
          ['default', 'sandbox'].includes(req.profile) &&
          Number.isSafeInteger(req.expiresAt) &&
          req.expiresAt <= Date.now() + 35_000
        ) {
          await this.execute(req, !!client);
          ok = true;
        }
      } catch (error) {
        if (!client) throw error;
      } finally {
        if (!client) queue.finish(id, device, req.id, ok);
        else if (this.shared(id, device)) {
          await client
            .request(id, 'preview.receipt', {
              id: req.id,
              ok,
              report: this.portal.bridge.devices.local(id, 'source'),
            })
            .catch(() => {});
        }
      }
    }
  }

  closeRemote() {
    this.cancelOpening();
    this.generation++;
    for (const app of this.native.values()) if (!app.req.session.checkout) void app.stop();
    for (const entry of this.windows.values()) if (entry.workerId) entry.window.destroy();
  }

  async close() {
    this.closing = true;
    await Promise.all([...this.native.values()].map((app) => app.stop()));
    for (const entry of this.windows.values()) entry.window.destroy();
  }
}
