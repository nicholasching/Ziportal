import { app, dialog, Notification, powerMonitor, shell } from 'electron';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { visibleDevices, type DeviceStatus } from '../app/device-status.js';
import { deviceName } from '../device-name.js';
import { gitStatus, requireGitCheckout } from '../app/git-status.js';
import { background } from '../app/background.js';
import { Portal } from '../app/portal.js';
import { Companion, liveWorkers, maintenance } from '../app/companion.js';
import { PreviewRouting } from '../app/preview-routing.js';
import { scriptDigest } from '../policy/index.js';
import { configurePreview, previewSetup } from '../preview/setup.js';
import { PreviewWindows } from './preview.js';
import { desktopPower } from './power.js';
import { deviceQueue } from './device-queue.js';
import { createSample } from './sample.js';
import {
  autoCapacity,
  getWorkerSettings,
  sampleHost,
  setWorkerSettings,
  type Job,
  type ServerHandle,
  type WorkerInfo,
} from '../queue/index.js';
import type { Action, Page, Reply, ViewState } from './contract.js';

function tailnet() {
  return Object.values(networkInterfaces())
    .flat()
    .find((i) => {
      if (i?.family !== 'IPv4') return false;
      const [first, second] = i.address.split('.').map(Number);
      return first === 100 && second >= 64 && second < 128;
    })?.address;
}
async function folder(title: string) {
  const result = await dialog.showOpenDialog({ title, properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? undefined : result.filePaths[0];
}
interface WindowActions {
  previewChanged(): void;
  manage(page: Page | 'preview-setup'): void;
  closePanel(): void;
  quit(): void;
}

export class Controller {
  readonly portal = new Portal();
  private runtime = this.portal.scriptRuntime();
  private power = desktopPower(powerMonitor, () => getWorkerSettings(this.portal.state.db));
  private companion = new Companion(this.portal, true, this.power.read);
  private routing = new PreviewRouting(this.portal);
  readonly previews: PreviewWindows;
  private coordinator?: ServerHandle;
  private changingListener = false;
  private retryListenerAfter = 0;
  private listenerError?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private cycle?: Promise<void>;
  private error?: string;
  private online = false;
  private closing = false;
  private inFlight = new Set<Promise<Reply | undefined>>();
  private remoteAt = 0;
  constructor(
    private windows: WindowActions,
    private hidden = false,
  ) {
    this.previews = new PreviewWindows(
      this.portal,
      () => this.routing,
      hidden,
      this.runtime,
      windows.previewChanged,
    );
  }

  async start() {
    await this.portal.previews.reconcile(this.previews);
    await this.restoreListener();
    await this.companion.update();
    this.schedule();
  }

  private schedule() {
    if (this.closing) return;
    this.timer = setTimeout(() => {
      this.cycle = this.tick()
        .catch((e: Error) => {
          this.error = e.message;
        })
        .finally(() => this.schedule());
    }, 1200);
  }

  private async tick() {
    await this.companion.update();
    await this.previews.poll();
    this.routing.checkRevocations();
    const now = Date.now();
    if (now - this.remoteAt < 4500) return;
    this.remoteAt = now;
    await this.restoreListener();
    try {
      await maintenance(this.portal);
      if (this.portal.credentials()) await this.previews.poll(true);
      this.online = !!this.portal.credentials();
      this.error = undefined;
    } catch (err) {
      this.online = false;
      this.previews.closeRemote();
      this.error = err instanceof Error ? err.message : 'Coordinator unavailable';
    }
    if (this.hidden || !Notification.isSupported()) return;
    for (const p of this.portal.policy.list().filter((p) => p.authority)) {
      for (const notice of this.portal.delivery.pendingLocal(p.id)) {
        if (this.portal.delivery.update(p.id, notice.id, 'seen')) {
          new Notification({
            title: 'Ziportal',
            body: 'A check has finished. Open Ziportal to see its result.',
          }).show();
        }
      }
    }
  }

  private async restoreListener() {
    if (this.coordinator || this.closing || this.changingListener || Date.now() < this.retryListenerAfter)
      return;
    const address = this.portal.state.get<string>('listen');
    if (!address) return;
    try {
      await this.listen(address);
    } catch {
      this.retryListenerAfter = Date.now() + 15_000;
      this.listenerError =
        'Coordinator unavailable. Retrying the saved address. Check the connection in Devices.';
    }
  }

  private async listen(host?: string) {
    if (this.coordinator && new URL(this.coordinator.url).hostname === host) return;
    if (this.changingListener) throw new Error('Connection is changing. Try again in a moment.');
    if (this.portal.previews.active().length)
      throw new Error('Stop active previews before changing the listener.');
    this.changingListener = true;
    try {
      // Open the new address first. A failed network change leaves the old service reachable.
      const next = host
        ? await this.portal.serve({
            host,
            port: this.hidden ? 0 : 45822,
            allowTailnetHttp: host !== '127.0.0.1',
          })
        : undefined;
      try {
        await this.coordinator?.close();
        this.coordinator = undefined;
        await this.routing.close();
        this.portal.bridge.devices.clear();
        this.routing = new PreviewRouting(this.portal, host);
        this.portal.state.set('listen', host);
        if (host) this.portal.state.set('last-listen', host);
        this.coordinator = next;
        this.listenerError = undefined;
      } catch (error) {
        await next?.close();
        throw error;
      }
    } finally {
      this.changingListener = false;
    }
  }

  private selected() {
    const projects = this.portal.policy.list();
    return projects.find((p) => p.id === this.portal.state.get('selected')) ?? projects[0];
  }

  get deviceQueue() {
    return deviceQueue(this.companion.waiting, this.companion.activeCount);
  }

  private previewDevices(devices: WorkerInfo[]) {
    return devices
      .filter(
        (d) =>
          d.invitationId &&
          !d.revoked &&
          this.portal.state.get('source.' + d.invitationId) === true &&
          d.capabilities?.desktop !== false,
      )
      .map((d) => d.id);
  }

  async view(): Promise<ViewState> {
    const { portal } = this;
    const { policy, state, storage, bridge } = portal;
    const p = this.selected();
    const settings = getWorkerSettings(state.db);
    const jobs = !p
      ? []
      : p.authority
        ? portal.reconcile(p.id, 200)
        : (state.get<Job[]>('jobs.' + p.id) ?? []);
    const sessions = p ? bridge.sessions(p.id) : [];
    const selected = p && portal.selectedSession(p.id)?.id;
    const [knownDevices, power] = await Promise.all([
      p?.authority ? liveWorkers(portal, p.id) : [],
      this.power.read(),
    ]);
    // Another window or CLI can remove the selected project while the device probe runs.
    if (this.selected()?.id !== p?.id) return this.view();
    const devices = visibleDevices(knownDevices);
    const previewDevices = p ? this.previewDevices(devices) : [];
    const selectedDevice = previewDevices.find((id) => id === state.get('device.' + p?.id));
    const profile = state.get<'default' | 'sandbox'>('profile.' + p?.id) ?? 'default';
    const previewStatus =
      p && selectedDevice && selected
        ? this.routing.requests.recent(p.id, selectedDevice, selected, profile)
        : undefined;
    const reports: Record<string, DeviceStatus> = {};
    if (p?.authority && p.trusted && this.coordinator) {
      for (const worker of devices) {
        if (!worker.online || !previewDevices.includes(worker.id)) continue;
        const report = bridge.devices.read(p.id, worker.id);
        if (report) reports[worker.id] = report;
      }
    }
    const planId = p?.authority
      ? (state.get<string>('last-plan.' + p.id) ?? jobs.find((j) => j.planId)?.planId)
      : undefined;
    const plan = planId && p ? policy.getPlan(p.id, planId) : undefined;
    const gate =
      plan?.version === p?.version && p && plan ? portal.gateStatus(p.id, plan.id, jobs) : undefined;
    const credentials = portal.credentials();
    const denied = !!credentials && portal.bridge.revoked(credentials.workerId);
    const projectPaired = !!p && !p.authority && !!credentials?.projectIds.includes(p.id);
    const shared = !!p && (p.authority || state.get('shared.' + p.id) === true);
    const deviceRole =
      p && projectPaired && this.online && !denied
        ? shared && bridge.remoteApprovals(p.id)
          ? 'admin'
          : 'runner'
        : undefined;
    const hostReport =
      projectPaired && p && credentials && this.online && !denied
        ? bridge.devices.read(p.id, credentials.workerId)
        : undefined;
    const local = p && bridge.devices.localWorkspace(p);
    const host =
      hostReport && shared && p?.trusted
        ? hostReport
        : projectPaired && credentials
          ? bridge.devices.system(credentials.workerId)
          : undefined;
    return {
      platform: process.platform,
      deviceName: portal.deviceName ?? deviceName(credentials?.deviceName),
      projects: policy.list(),
      project: p,
      settings,
      checkView: state.get('check-view') === 'status' ? 'status' : 'hybrid',
      power,
      runtime: { environment: this.runtime.environment, issue: this.runtime.issue },
      capacity: autoCapacity(sampleHost(), settings),
      sessions,
      previewSetup:
        p && selected && shared && portal.selectedSession(p.id, selected)
          ? previewSetup(portal, p.id, selected, this.runtime.issue)
          : undefined,
      selected,
      selectedDevice,
      previewDevices,
      profile,
      previewStatus,
      workspace: local?.workspace,
      reports,
      host,
      shared,
      active: p
        ? portal.previews.active(p.id).map(({ id, sessionId, profile, state }) => ({
            sessionId,
            profile,
            state,
            ...(state === 'running' && portal.bridge.devices.liveUpdates.get(id)),
          }))
        : [],
      runningHere: this.companion.activeCount,
      deviceQueue: this.deviceQueue,
      store: local?.store,
      publication: p ? storage.latest(p.id, true) : undefined,
      planCounts: p && (p.authority ? bridge.planCounts(p.id) : state.get('plan-counts.' + p.id)),
      jobs: (p?.authority ? portal.bridge.displayJobs(p.id, jobs, knownDevices) : jobs)
        .slice(0, 200)
        .map(
          ({
            id,
            status,
            checkId,
            policyVersion,
            supersededBy,
            queueHead,
            planId,
            milestone,
            target,
            snapshotId,
            attemptCount,
            phase,
            updatedAt,
            createdAt,
            workerId,
            maxAttempts,
          }) => ({
            id,
            status,
            checkId,
            policyVersion,
            supersededBy,
            queueHead,
            planId,
            milestone,
            target,
            snapshotId,
            attemptCount,
            phase,
            updatedAt,
            createdAt,
            workerId,
            maxAttempts,
          }),
        ),
      devices: devices.map((device) => {
        if (!p?.authority || device.revoked || !device.invitationId) return device;
        const sourceAccess = state.get('source.' + device.invitationId) === true;
        return {
          ...device,
          sourceAccess,
          role: sourceAccess && bridge.remoteApprovals(p.id, device.id) ? 'admin' : 'runner',
        };
      }),
      rules: p ? policy.policy(p.id) : undefined,
      reviews: p ? policy.reviews(p.id) : [],
      deviceRole,
      proposals: p?.authority
        ? policy.proposals(p.id).filter((r) => !r.approved && r.baseVersion === p.version)
        : p && deviceRole === 'admin'
          ? bridge.remoteProposals(p.id)
          : [],
      paired: !!credentials,
      projectPaired,
      denied,
      workerId: p?.authority ? state.hostId : projectPaired ? credentials?.workerId : undefined,
      connected: !!credentials && this.online && !denied,
      coordinator: this.coordinator?.url,
      tailnet: !!tailnet(),
      listening: state.get('listen'),
      lastAddress: state.get('last-listen'),
      error:
        this.listenerError ??
        this.error ??
        (local?.unavailable
          ? 'Snapshot folder unavailable. Restore the original folder or link a new one.'
          : undefined) ??
        (credentials && portal.bridge.catalogIssue) ??
        this.companion.errors[0],
      allowRemote: state.get('remote-preview.' + p?.id) ?? false,
      lastPlan:
        gate && plan
          ? {
              id: plan.id,
              milestone: plan.milestone,
              promotedBy: plan.promotedBy,
              snapshotId: plan.snapshotId,
              failed: gate.failed.length,
              pending: gate.pending.length,
              verified: gate.verified,
              manualPending: gate.manualPending,
              blocked: gate.blocked,
            }
          : undefined,
    };
  }

  async act(action: Action, expectedProject?: string): Promise<Reply | undefined> {
    if (this.closing) throw new Error('Ziportal is closing.');
    const task = this.perform(action, expectedProject);
    this.inFlight.add(task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(task);
    }
  }

  private async perform(action: Action, expectedProject?: string): Promise<Reply | undefined> {
    const { portal } = this;
    const { state, policy, queue } = portal;
    const selected = this.selected();
    const data: Partial<Reply> = {};
    const project = () => {
      if (!selected) throw new Error('Choose a project.');
      return selected;
    };
    const id = selected?.id ?? '';
    // The manager and tray can change selection independently. Never apply an older
    // window's command to the new project merely because its selector just changed.
    if (
      ![
        'state',
        'quit',
        'close-panel',
        'manage',
        'select',
        'pair',
        'refresh',
        'add',
        'sample',
        'configure',
        'check-view',
        'rename-device',
        'interrupt',
        'disconnect',
      ].includes(action.kind) &&
      (!id || id !== expectedProject)
    )
      throw new Error('Selection changed. Review the active project and try again.');
    switch (action.kind) {
      case 'state':
        break;
      case 'close-panel':
        this.windows.closePanel();
        break;
      case 'manage':
        this.windows.manage(action.page);
        break;
      case 'quit':
        this.windows.quit();
        return;
      case 'add': {
        const path = await folder('Choose a project checkout');
        if (path) {
          state.set('selected', portal.add(path).id);
          await this.companion.update();
        }
        break;
      }
      case 'sample': {
        if (policy.list().length) throw new Error('A project is already connected.');
        const parent = await folder('Choose where to create the Atlas example folder');
        if (parent) {
          const sample = createSample(portal, app.getAppPath(), parent);
          state.set('selected', sample.id);
          await this.companion.update();
        }
        break;
      }
      case 'add-session': {
        const path = await folder('Choose another checkout for this project');
        if (path) {
          const session = portal.addSession(project().id, path);
          portal.preferSession(id, session.id);
        }
        break;
      }
      case 'remove-session':
        portal.removeSession(id, action.id);
        this.routing.checkRevocations();
        break;
      case 'remove-project':
        if (action.id !== project().id) throw new Error('Selection changed. Review the selected project.');
        portal.removeProject(id);
        this.routing.checkRevocations();
        await this.companion.update();
        break;
      case 'select':
        state.set('selected', portal.project(action.id).id);
        break;
      case 'review-commands': {
        const commands = await portal.bridge.reviewCommands(id, action.version, action.proposalId);
        if (this.selected()?.id !== id) throw new Error('Selection changed. Review the active project.');
        data.commands = Object.fromEntries(Object.values(commands).map((body) => [scriptDigest(body), body]));
        break;
      }
      case 'source-candidates':
        data.candidates = policy.sourceCandidates(id, action.version);
        break;
      case 'review-source':
        data.sourceText = policy.reviewSource(id, action.version, action.path, action.digest);
        break;
      case 'distrust':
        if (action.projectId !== project().id)
          throw new Error('Selection changed. Review the selected project.');
        portal.removeTrust(id, action.version);
        this.routing.checkRevocations();
        data.message = 'Local project trust removed';
        break;
      case 'trust':
        if (action.projectId !== project().id)
          throw new Error('Selection changed. Review the selected project.');
        policy.trust(action.projectId, action.version);
        break;
      case 'disconnect':
        this.previews.closeRemote();
        portal.disconnect();
        this.online = false;
        await this.companion.update();
        data.message = 'Disconnected. Local snapshot folders were preserved.';
        break;
      case 'preferences': {
        if (action.profile && !['default', 'sandbox'].includes(action.profile))
          throw new Error('Select a preview profile.');
        if (action.session && !portal.bridge.sessions(id).some((s) => s.id === action.session))
          throw new Error('Choose a current source.');
        if (action.device && !this.previewDevices(await liveWorkers(portal, id)).includes(action.device))
          throw new Error('Select a desktop with source access.');
        if (action.profile) state.set('profile.' + id, action.profile);
        if (action.session) portal.preferSession(id, action.session);
        if (action.device !== undefined) state.set('device.' + id, action.device || undefined);
        if (action.allowRemote !== undefined) portal.allowPreviewRequests(id, !!action.allowRemote);
        break;
      }
      case 'invite': {
        const host = action.tailnet ? tailnet() : '127.0.0.1';
        if (!host) throw new Error('Connect to Tailscale first.');
        await this.listen(host);
        const invite = portal.invite([...new Set([project().id, ...(action.also ?? [])])], action.source);
        data.invite = { url: this.coordinator!.url, ...invite };
        break;
      }
      case 'cancel-invite':
        if (!portal.cancelInvite(action.id))
          throw new Error('This code was already used or expired. Review connected devices.');
        data.message = 'Code canceled';
        break;
      case 'stop-sharing':
        await this.listen();
        data.message = 'Coordinator stopped';
        break;
      case 'start-sharing': {
        const host = state.get<string>('last-listen');
        if (!host) throw new Error('Choose an address by creating a pairing code.');
        await this.listen(host);
        data.message = 'Coordinator running';
        break;
      }
      case 'pair': {
        const pair = await portal.pair(action.url, action.code, action.name, true);
        if (pair.projects.length) state.set('selected', pair.projects[0].id);
        this.online = true;
        await this.companion.update();
        data.message = 'Device paired';
        break;
      }
      case 'refresh':
        await portal.bridge.refresh();
        this.online = true;
        break;
      case 'revoke': {
        if (!queue.workers(id).some((w) => w.id === action.id && w.invitationId))
          throw new Error('Choose a paired device.');
        portal.revokeDevice(action.id);
        this.routing.revoke(action.id);
        data.message = 'Device access revoked';
        break;
      }
      case 'cancel-job':
        portal.cancelJob(project().id, action.id);
        data.message = 'Queued check cancelled';
        break;
      case 'inspect-plan':
      case 'check': {
        const { plan, jobs } = await background(state.home, {
          kind: 'plan',
          workers: await liveWorkers(portal, project().id),
          project: project().id,
          milestone: action.milestone ?? (action.kind === 'check' && action.full ? 'full' : 'routine'),
          replan: action.replan,
          reserve: action.kind === 'check',
          inspected: action.kind === 'check' ? action.inspected : undefined,
        });
        if (action.kind === 'inspect-plan') {
          data.inspection = plan;
          break;
        }
        data.message =
          plan.blocked[0] ?? (jobs.length ? 'Check plan saved' : 'No additional checks selected');
        break;
      }
      case 'confirm':
        policy.confirm(id, action.id);
        break;
      case 'trace': {
        if (!Array.isArray(action.ids) || action.ids.length > 8) throw new Error('Select up to eight jobs.');
        const histories = await Promise.all(action.ids.map((job) => portal.bridge.inspect(id, job)));
        data.attempts = histories.flatMap((history) => history?.attempts ?? []);
        break;
      }
      case 'result': {
        const [result, info] = await Promise.all([
          portal.bridge.result(id, action.id),
          portal.bridge.inspect(id, action.id),
        ]);
        if (!info) throw new Error('No such job in this project.');
        data.result = result;
        data.attempts = info.attempts;
        break;
      }
      case 'rename-device':
        portal.renameDevice(action.name);
        break;
      case 'check-view':
        if (action.view !== 'status' && action.view !== 'hybrid') throw new Error('Select a check display.');
        state.set('check-view', action.view);
        break;
      case 'configure':
        setWorkerSettings(state.db, action.settings);
        break;
      case 'interrupt':
        this.companion.interrupt();
        data.message = 'Active checks requested to requeue';
        break;
      case 'open-github': {
        const git = await gitStatus(project().checkout);
        if (git.state !== 'git' || !git.github || this.selected()?.id !== id)
          throw new Error('No GitHub remote is available for this checkout.');
        await shell.openExternal('https://github.com/' + git.github);
        break;
      }
      case 'link-checkout': {
        const p = project();
        if (p.authority || p.checkout) throw new Error('Choose an unlinked companion project.');
        const checkout = await folder('Choose your existing Git checkout');
        if (checkout) {
          await requireGitCheckout(checkout);
          if (this.selected()?.id !== id || portal.project(id).checkout)
            throw new Error('Project changed. Try again.');
          portal.link(id, { checkout });
          data.message = 'Checkout linked';
        }
        break;
      }
      case 'link': {
        const store = await folder('Choose a new or empty local snapshot folder');
        if (store) portal.link(project().id, { store });
        break;
      }
      case 'publish':
        portal.publish(id, action.name, action.planId);
        data.message = 'Snapshot published';
        break;
      case 'sync': {
        const updated = await portal.sync(id, action.preview);
        data.transfer = { changed: updated.changedFiles, removed: updated.removedFiles };
        data.message =
          updated.changedFiles || updated.removedFiles
            ? 'Synced ' + updated.changedFiles + ' changed files · ' + updated.removedFiles + ' removed'
            : 'Snapshot up to date';
        break;
      }
      case 'rollback':
        await portal.rollback(id);
        data.message = 'Previous snapshot restored';
        break;
      case 'recover':
        portal.recover(id);
        data.message = 'Local recovery complete';
        break;
      case 'open-folder': {
        const store = project().store;
        if (!store || !existsSync(store)) throw new Error('Sync a snapshot first.');
        const error = await shell.openPath(store);
        if (error) throw new Error(error);
        break;
      }
      case 'starter': {
        const current = project();
        if (current.version !== 1 || !current.authority || !current.scripts.includes(action.script))
          throw new Error('Review the current project rules.');
        const digest = policy.inventory(id)[action.script];
        if (!digest) throw new Error('The script has changed or is no longer available.');
        const name = 'project.check';
        policy.propose(id, {
          suites: [{ id: name, script: action.script, scriptDigest: digest }],
          rules: [{ id: 'source', paths: ['**'], checks: [name] }],
          examples: [{ name: 'Source edit', paths: ['src/example.ts'], expected: [name] }],
          fallback: [name],
          ...(action.smoke && { smoke: name }),
        });
        break;
      }
      case 'propose':
        if (action.version !== project().version) throw new Error('Review the current revision.');
        policy.propose(id, action.recipe, action.version);
        break;
      case 'device-role':
        if (!project().authority || !['runner', 'admin'].includes(action.role))
          throw new Error('Choose a device role on the coordinator.');
        portal.bridge.setRemoteApprovals(id, action.id, action.role === 'admin');
        data.message = action.role === 'admin' ? 'Admin access granted' : 'Device changed to Runner';
        break;
      case 'approve':
        if (action.version !== project().version) throw new Error('Review the current revision.');
        if (project().authority) policy.approve(id, action.id);
        else {
          if (!this.online) throw new Error('Reconnect to the coordinator to approve changes.');
          await portal.bridge.approveRemote(id, action.id, action.version);
        }
        data.message = 'Revision ' + (action.version + 1) + ' approved';
        break;
      case 'retire':
        policy.retire(id, action.id);
        break;
      case 'choose-profile': {
        const choice = await dialog.showOpenDialog({
          title: 'Choose the app’s existing Electron user data folder',
          properties: ['openDirectory'],
        });
        if (!choice.canceled) data.profilePath = choice.filePaths[0];
        break;
      }
      case 'preview-configure': {
        configurePreview(
          portal,
          id,
          action.session,
          action.adapter,
          {
            fingerprint: action.fingerprint,
            trustScope: action.trustScope,
            incoming: action.incoming,
            live: action.live,
            sandboxOnly: action.sandboxOnly,
            restricted: action.restricted,
            includeUntracked: action.includeUntracked,
            profilePath: action.profilePath,
          },
          this.runtime.issue,
        );
        data.message = 'Preview settings saved';
        break;
      }
      case 'preview': {
        const request = {
          device: action.device || state.hostId,
          projectId: project().id,
          profile: action.profile,
          sessionId: action.session,
          native: action.native === true,
          action: action.stop ? ('stop' as const) : ('open' as const),
        };
        if (request.device !== state.hostId) {
          const devices = await liveWorkers(portal, id);
          if (
            !this.previewDevices(devices).includes(request.device) ||
            !devices.find((d) => d.id === request.device)?.online
          ) {
            throw new Error('Choose a connected desktop with source access.');
          }
          const remote = portal.bridge.devices.read(id, request.device);
          if (!this.coordinator || !project().trusted || !remote?.accepts)
            throw new Error('Check preview access and connection on the other device.');
          const current = this.routing.requests.recent(id, request.device, action.session, action.profile);
          if (current && ['pending', 'received'].includes(current.status))
            throw new Error('A request for this preview is already in progress.');
          const running = remote.active.some(
            (i) => i.sessionId === action.session && i.profile === action.profile,
          );
          if (running !== action.stop) throw new Error('The preview changed on the other device. Try again.');
          if (!action.stop) {
            const native =
              remote.native?.sessionId === action.session
                ? remote.native
                : remote.otherNative?.find((n) => n.sessionId === action.session);
            if (Boolean(native) !== request.native || (native && (!native.incoming || !native.ready)))
              throw new Error('Review preview settings on the destination first.');
          }
          this.routing.requests.send(request);
        } else {
          await this.previews.execute({ ...request, id: randomUUID(), expiresAt: Date.now() + 30000 });
        }
        break;
      }
      default:
        throw new Error('Unknown action.');
    }
    return { ...data, state: await this.view() };
  }

  async close() {
    this.closing = true;
    this.previews.cancelOpening();
    clearTimeout(this.timer);
    // Stop claiming work immediately. Already admitted IPC and background
    // operations may still need the database after their next await.
    this.companion.interrupt();
    await Promise.all([this.companion.close(), this.cycle, Promise.allSettled(this.inFlight)]);
    await this.previews.close();
    this.power.close();
    await this.coordinator?.close();
    await this.routing.close();
    this.portal.close();
  }
}
