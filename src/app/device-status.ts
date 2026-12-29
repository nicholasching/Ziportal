import { lstatSync } from 'node:fs';
import type { NativeReport } from '../preview/options.js';
import type { LiveUpdate } from '../preview/live-client.js';
import { previewSettings, previewSetup } from '../preview/setup.js';
import { deviceName } from '../device-name.js';
import type { Portal } from './portal.js';
import type { Project } from '../policy/index.js';
import type { Platform, WorkerInfo } from '../queue/index.js';
import { hostEnvironment } from '../queue/index.js';
import { hasCode, keyOf } from '../storage/files.js';
import type { PreviewProfile, StoreStatus } from '../storage/types.js';
import { peekComparison, peekGitStatus, sanitizeGitStatus, type GitStatus } from './git-status.js';

export interface LivePreview extends Partial<LiveUpdate> {
  sessionId: string;
  profile: PreviewProfile;
}

export interface Workspace {
  git: GitStatus;
  snapshot?: string;
  published?: string;
  recovery: boolean;
}

export interface DeviceStatus {
  name?: string;
  platform: Platform;
  arch: string;
  workspace?: Workspace;
  active: LivePreview[];
  native?: NativeReport;
  otherNative?: NativeReport[];
  accepts: boolean;
}

const digest = (value: unknown) =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined;

export function visibleDevices(devices: WorkerInfo[], now = Date.now()) {
  const current = new Set(devices.filter((d) => !d.revoked && d.invitationId).map((d) => d.name));
  // Only declutter the manager. Job attribution, grants and revocations stay in the registry.
  const hour = 60 * 60 * 1000;
  return devices.filter(
    (d) => !d.revoked || (!current.has(d.name) && !!d.revokedAt && now - d.revokedAt < hour),
  );
}

/** Live, per-project reports. Never treat a past request receipt as proof that a window still exists. */
export class DeviceDirectory {
  readonly liveUpdates = new Map<string, LiveUpdate>();
  private peers = new Map<string, { at: number; info: DeviceStatus }>();
  constructor(
    private portal: Portal,
    private now = Date.now,
  ) {}

  // An offline volume or a replaced folder must not break preview close callbacks.
  // Keep the destination local, and never advertise a cached ID for a missing copy.
  private storeStatus(projectId: string, destination: string): StoreStatus | undefined {
    try {
      const status = this.portal.storage.status(projectId, destination);
      if (keyOf(status.destination) !== keyOf(destination)) return;
      if (status.snapshotId && !status.recoveryPending && !lstatSync(destination).isDirectory()) return;
      return status;
    } catch (error) {
      if (hasCode(error, 'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP', 'EIO', 'ESTALE', 'ENODEV')) return;
      if (
        error instanceof Error &&
        [
          'Refusing a linked destination',
          'Expected a directory',
          'No accessible parent for destination',
          'Snapshot folder belongs to another project',
        ].includes(error.message)
      )
        return;
      throw error;
    }
  }

  localWorkspace(p: Project) {
    const store = p.store ? this.storeStatus(p.id, p.store) : undefined;
    const unavailable = !!p.store && !store;
    const workspace: Workspace = {
      git: peekGitStatus(p.checkout),
      snapshot: store?.snapshotId,
      recovery: unavailable || !!store?.recoveryPending,
      published: p.authority ? this.portal.storage.latest(p.id, false)?.snapshotId : undefined,
    };
    return { workspace, store, unavailable };
  }

  local(projectId: string, scope: 'local' | 'source' | 'fixture', peerId?: string): DeviceStatus {
    const { platform, arch } = hostEnvironment();
    const report: DeviceStatus = { platform, arch, accepts: false, active: [] };
    // Older companions' pairing labels are already known by that coordinator.
    // Don't start broadcasting a legacy label to other peers on upgrade.
    const name = this.portal.deviceName;
    if (name) report.name = name;
    if (scope === 'fixture') return report;
    const p = this.portal.project(projectId);
    if (scope === 'source' && !p.trusted) return report;
    report.workspace = this.localWorkspace(p).workspace;
    if (peerId && scope === 'source') {
      const git = report.workspace.git;
      const comparison = peekComparison(p.checkout, git, this.read(projectId, peerId)?.workspace?.git);
      if (git.state === 'git' && comparison) report.workspace.git = { ...git, comparison };
    }
    report.accepts = !p.authority && p.trusted && this.portal.state.get('remote-preview.' + p.id) === true;
    if (!p.authority && report.accepts) {
      for (const enabled of previewSettings(this.portal, p.id)) {
        const session = this.portal.selectedSession(p.id, enabled.sessionId);
        if (!enabled.approval || !session || (!session.primary && !session.live)) continue;
        const setup = previewSetup(this.portal, p.id, enabled.sessionId);
        if (setup.active === 'web') continue;
        const item: NativeReport = {
          sessionId: enabled.sessionId,
          adapter: setup.active,
          ready: setup.ready,
          incoming: setup.incoming,
          ...(setup.live && { live: true }),
          ...(setup.sandboxOnly && { localDefault: true }),
        };
        if (session.primary) report.native = item;
        else (report.otherNative ??= []).push(item);
      }
    }
    if (!p.authority || scope === 'local') {
      report.active = this.portal.previews
        .active(p.id)
        .filter((i) => i.state === 'running')
        .map(({ id, sessionId, profile }) => ({
          sessionId,
          profile,
          ...this.liveUpdates.get(id),
        }));
    }
    return report;
  }

  record(project: string, worker: string, value: unknown, shared: boolean) {
    const input = value as Partial<DeviceStatus> | undefined;
    if (
      !input ||
      !['macos', 'windows', 'linux'].includes(input.platform ?? '') ||
      typeof input.arch !== 'string' ||
      !/^[a-z0-9_]{1,24}$/.test(input.arch)
    )
      return;
    const info: DeviceStatus = { platform: input.platform!, arch: input.arch, accepts: false, active: [] };
    const coordinator = this.portal.credentials()?.workerId === worker;
    const name = deviceName(input.name) ?? (coordinator ? this.system(worker)?.name : undefined);
    if (name) info.name = name;
    if (shared && input.workspace && !Array.isArray(input.workspace) && typeof input.workspace === 'object') {
      const { git, snapshot, published, recovery } = input.workspace;
      info.workspace = {
        git: sanitizeGitStatus(git),
        snapshot: digest(snapshot),
        published: digest(published),
        recovery: recovery === true,
      };
      const repo = info.workspace.git;
      if (repo.state === 'git') {
        const p = this.portal.project(project);
        const local = peekGitStatus(p.checkout);
        const comparison = p.trusted && peekComparison(p.checkout, local, repo);
        if (comparison && local.state === 'git' && local.recent)
          repo.comparison = { against: local.recent[0], ahead: comparison.behind, behind: comparison.ahead };
      }
      info.accepts = input.accepts === true;
      const ids = new Set(this.portal.bridge.sessions(project).map((s) => s.id));
      const parseNative = (native?: NativeReport): NativeReport | undefined => {
        if (
          !native ||
          !ids.has(native.sessionId) ||
          (native.adapter !== 'electron' && native.adapter !== 'electron-vite')
        )
          return;
        return {
          sessionId: native.sessionId,
          adapter: native.adapter,
          ready: native.ready === true,
          incoming: native.incoming === true,
          ...(native.live === true && { live: true }),
          ...(native.localDefault === true && { localDefault: true }),
        };
      };
      if (input.native) info.native = parseNative(input.native);
      if (Array.isArray(input.otherNative)) {
        for (const value of input.otherNative.slice(0, 32)) {
          const item = parseNative(value);
          if (item?.live) (info.otherNative ??= []).push(item);
        }
      }
      if (Array.isArray(input.active)) {
        for (const i of input.active.slice(0, 128)) {
          if (ids.has(i?.sessionId) && (i.profile === 'default' || i.profile === 'sandbox'))
            info.active.push({
              sessionId: i.sessionId,
              profile: i.profile,
              ...(digest(i.revision) && {
                revision: i.revision,
                ...(i.restarting === true && { restarting: true }),
              }),
            });
        }
      }
    }
    this.peers.set(JSON.stringify([project, worker]), { at: this.now(), info });
    // Remember just the paired system label during outages. No workspace state is persisted.
    if (coordinator) {
      this.portal.state.set('coordinator-system', { worker, name, platform: info.platform, arch: info.arch });
    }
    return info;
  }

  read(project: string, worker: string) {
    const key = JSON.stringify([project, worker]);
    const row = this.peers.get(key);
    if (row && this.now() - row.at < 16_000) return row.info;
    this.peers.delete(key);
  }

  system(worker: string): DeviceStatus | undefined {
    const saved = this.portal.state.get<
      Pick<DeviceStatus, 'platform' | 'arch' | 'name'> & { worker: string }
    >('coordinator-system');
    if (saved?.worker === worker)
      return { name: saved.name, platform: saved.platform, arch: saved.arch, active: [], accepts: false };
  }

  clear() {
    this.peers.clear();
  }
}
