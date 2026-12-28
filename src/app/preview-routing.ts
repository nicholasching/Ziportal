import type { Portal } from './portal.js';
import type { ExtensionRequest } from '../queue/types.js';
import { ProtocolError } from '../queue/index.js';
import { Requests } from './requests.js';
import { LiveHost } from '../preview/live-host.js';
import { PreviewHost } from '../preview/host.js';

/** Grants are checked by Bridge before any operation enters this handler. */
export class PreviewRouting {
  readonly requests: Requests;
  readonly host: PreviewHost;
  private readonly live: LiveHost;
  private peers = new Map<string, Map<string, string>>();

  constructor(
    private portal: Portal,
    address = '127.0.0.1',
  ) {
    this.live = new LiveHost(portal, address, (worker, project, session) =>
      this.allowed(worker, project, session),
    );
    this.requests = new Requests(portal.state);
    this.host = new PreviewHost(portal.state.home, address);
    portal.bridge.preview = this.handle;
  }

  private handle = async ({ projectId, workerId, path, body }: ExtensionRequest) => {
    const args = body as Record<string, unknown> | undefined;
    switch (path) {
      case 'preview.take':
        return this.requests.take(projectId, workerId);
      case 'preview.receipt': {
        if (args?.report)
          this.portal.bridge.devices.record(
            projectId,
            workerId,
            args.report,
            this.portal.project(projectId).trusted,
          );
        this.requests.finish(projectId, workerId, String(args?.id), args?.ok === true);
        return true;
      }
      case 'preview.live':
        try {
          return await this.live.open(projectId, String(args?.id), workerId, args?.restricted === true);
        } catch {
          throw new ProtocolError('Review live source sharing and dependencies on the coordinator.', 403);
        }
      case 'preview.live-release':
        this.live.release(workerId, String(args?.id), String(args?.token));
        return true;
      case 'preview.open': {
        const p = this.portal.project(projectId);
        if (!p.trusted) throw new ProtocolError('Project needs review.', 403);
        const source = this.portal.previews.select(projectId, String(args?.id));
        const target = await this.host.open(source, workerId);
        const sessions = this.peers.get(workerId) ?? new Map<string, string>();
        this.peers.set(workerId, sessions.set(source.id, projectId));
        if (!this.allowed(workerId, projectId, source.id)) {
          this.release(workerId, source.id);
          throw new ProtocolError('Preview access changed.', 403);
        }
        return target;
      }
      case 'preview.release': {
        if (args?.report)
          this.portal.bridge.devices.record(
            projectId,
            workerId,
            args.report,
            this.portal.project(projectId).trusted,
          );
        const sessionId = String(args?.id);
        if (this.peers.get(workerId)?.get(sessionId) === projectId) this.release(workerId, sessionId);
        return true;
      }
      default:
        throw new ProtocolError('Unknown preview operation.', 404);
    }
  };

  private allowed(device: string, project: string, session: string) {
    return (
      this.portal.policy.list().some((p) => p.id === project && p.trusted) &&
      this.portal.queue
        .workers(project)
        .some(
          (w) =>
            w.id === device &&
            !w.revoked &&
            w.invitationId &&
            this.portal.state.get('source.' + w.invitationId) === true,
        ) &&
      this.portal.previews.list(project).some((s) => s.id === session)
    );
  }

  private release(device: string, session: string) {
    this.host.revoke(device, session);
    const current = this.peers.get(device);
    current?.delete(session);
    if (!current?.size) this.peers.delete(device);
  }

  checkRevocations() {
    this.live.check();
    for (const [device, sessions] of this.peers)
      for (const [session, project] of sessions) {
        if (!this.allowed(device, project, session)) this.release(device, session);
      }
  }

  revoke(device: string) {
    this.live.release(device);
    this.host.revoke(device);
    this.peers.delete(device);
  }

  async close() {
    if (this.portal.bridge.preview === this.handle) this.portal.bridge.preview = undefined;
    await this.live.close();
    await this.host.close();
  }
}
