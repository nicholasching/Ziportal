import { previewSettings, webReady } from '../preview/setup.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  ProtocolError,
  type Attempt,
  type ExtensionRequest,
  type Job,
  type Result,
  type Target,
  type WorkerClient,
  type WorkerInfo,
} from '../queue/index.js';
import { submission } from '../queue/validation.js';
import { nextWaiting } from '../queue/queue.js';
import {
  publicSession,
  type PreviewSession,
  type Publication,
  type SnapshotManifest,
} from '../storage/index.js';
import {
  reviewedEntries,
  sourceText,
  MAX_FILE_BYTES,
  MAX_SOURCE_BYTES,
  REVIEW_LIMIT,
} from '../storage/manifest.js';
import type { CatalogItem, Proposal } from '../policy/index.js';
import { ProjectNameConflict } from '../policy/registry.js';
import type { Portal } from './portal.js';
import { checkoutCommands, matchingCommands } from './script-review.js';
import { DeviceDirectory } from './device-status.js';
import {
  ApprovalService,
  type ProposedRecipe,
  type ReviewIndex,
  type ReviewRequest,
  reviewDigest,
  reviewedProposal,
  validIndex,
} from './remote-approvals.js';
import { atomic } from './state.js';

interface Catalog {
  item: CatalogItem;
  shared: boolean;
  sessions: PreviewSession[];
  review?: ReviewIndex;
}

interface LocalRequest {
  id: string;
  workerId: string;
  projectId: string;
  target: Target;
  checkId: 'fixture.pass' | 'fixture.fail';
  snapshotId: string;
  jobId?: string;
}

const chunkSize = 1024 * 1024;
const deny = (): never => {
  throw new ProtocolError('This pairing does not grant that operation.', 403);
};
type Inspection = { job: Job; attempts: Attempt[] };

function publicJob({ origin, dedupeKey, ...job }: Job, retirements: boolean): Job {
  // Legacy companions only know the original terminal states.
  if (!retirements && (job.status === 'cancelled' || job.status === 'superseded'))
    return { ...job, status: 'exhausted' };
  return job;
}

export interface PlanCounts {
  issues: number;
  passed: number;
}
type History = Job[] | { jobs: Job[]; counts: PlanCounts };
type View = Catalog | History;
type Unchanged = { unchanged: string; shared?: boolean };

/** Bind the exact public representation to its operation, project and authenticated device. */
function validator(worker: string, project: string, path: string, value: View) {
  return createHash('sha256')
    .update(JSON.stringify([worker, project, path, value]))
    .digest('base64url');
}

function conditional(req: ExtensionRequest, match: unknown, value: View): View | Unchanged {
  // A v1 caller without a matching validator always receives the original unwrapped payload.
  if (typeof match !== 'string' || match !== validator(req.workerId, req.projectId, req.path, value))
    return value;
  return 'shared' in value ? { unchanged: match, shared: value.shared } : { unchanged: match };
}

/** Runs only after transport authentication and the project membership check. */
export class Bridge {
  readonly devices: DeviceDirectory;
  private approvals: ApprovalService;
  // Keep proposals separate from local policy and never persist unapproved recipes or command text.
  private reviews = new Map<
    string,
    { worker: string; version: number; index: ReviewIndex; proposals: Proposal[] }
  >();
  preview?: (req: ExtensionRequest) => unknown;
  catalogIssue?: string;
  private retry?: { workerId: string; failures: number; nextAt: number; error: unknown };

  constructor(private portal: Portal) {
    this.devices = new DeviceDirectory(portal);
    this.approvals = new ApprovalService(portal);
    portal.state.db.exec(`CREATE TABLE IF NOT EXISTS zp_requests (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS zp_remote_receipts (
      project TEXT NOT NULL, worker TEXT NOT NULL, request TEXT NOT NULL, job TEXT NOT NULL,
      PRIMARY KEY(project,worker,request)
    );
    CREATE TABLE IF NOT EXISTS zp_presence (
      id TEXT PRIMARY KEY, pid INTEGER NOT NULL, secret TEXT NOT NULL
    )`);
  }

  receive = (req: ExtensionRequest): unknown =>
    req.path === 'policy.approve' ? atomic(this.portal.state.db, () => this.route(req)) : this.route(req);

  // Membership includes reused jobs and checks outside the 200-row Activity window.
  // Only a dispatched plan sets last-plan. An inspection must not clear the tray.
  planCounts(project: string): PlanCounts | undefined {
    const { state } = this.portal;
    const plan = state.get<string>('last-plan.' + project);
    if (!plan) return;
    const row = state.db
      .prepare(
        `
      SELECT count(*) FILTER (WHERE status IN ('failed','exhausted') AND retirement IS NULL) issues,
             count(*) FILTER (WHERE status='passed') passed
      FROM zp_plan_jobs p JOIN queue_jobs j ON j.id=p.job AND j.project_id=p.project
      WHERE p.project=? AND p.plan=?
    `,
      )
      .get(project, plan)!;
    return { issues: Number(row.issues), passed: Number(row.passed) };
  }

  displayJobs(project: string, jobs: Job[], workers: WorkerInfo[]) {
    const head = nextWaiting(jobs, workers);
    const levels = new Map<string, Job['milestone']>();
    const read = this.portal.state.db.prepare(
      "SELECT json_extract(payload,'$.milestone') level FROM policy_plans WHERE project_id=? AND id=?",
    );
    return jobs.map((j) => {
      if (j === head) j = { ...j, queueHead: true };
      if (!j.planId) return j;
      if (!levels.has(j.planId)) levels.set(j.planId, read.get(project, j.planId)?.level as Job['milestone']);
      return { ...j, milestone: levels.get(j.planId) };
    });
  }

  private route(req: ExtensionRequest): unknown {
    const { projectId, workerId, path, body } = req;
    const { state, policy, storage, queue, previews } = this.portal;
    const p = policy.get(projectId);
    if (!p.authority || p.id !== projectId) return deny();
    const workers = queue.workers(projectId);
    const device = workers.find((w) => w.id === workerId && !w.revoked);
    if (!device) return deny();
    const shared = !!device.invitationId && state.get('source.' + device.invitationId) === true;
    const args = (body || {}) as Record<string, unknown>;
    if (path === 'device.status') {
      const report = this.devices.record(projectId, workerId, args.report, shared && p.trusted);
      // The authenticated pairing owns exactly one display name across all its projects.
      if (device.invitationId && report?.name && report.name !== device.name)
        queue.renameWorker(workerId, report.name);
      return this.devices.local(projectId, shared ? 'source' : 'fixture', workerId);
    }
    if (path === 'catalog')
      return conditional(req, args.ifNoneMatch, {
        item: policy.export(projectId),
        shared,
        sessions: shared
          ? previews.list(projectId).map((s) =>
              publicSession(
                args.previewInfo === true
                  ? {
                      ...s,
                      primary: s.checkout === p.checkout && s.configuration === 'default',
                      web: webReady(s.checkout),
                      live:
                        p.trusted &&
                        previewSettings(this.portal, p.id).some(
                          (item) => item.sessionId === s.id && item.approval?.live,
                        ),
                    }
                  : s,
              ),
            )
          : [],
        // Older companions compute their validator from the original catalog fields.
        review: shared && args.review === true ? this.approvals.index(p, workerId) : undefined,
      });
    if (path === 'jobs') {
      const jobs = this.displayJobs(projectId, queue.list(projectId, 200), workers).map((job) =>
        publicJob(job, args.retirements === true),
      );
      const counts = args.planCounts === true && this.planCounts(projectId);
      return conditional(req, args.ifNoneMatch, counts ? { jobs, counts } : jobs);
    }
    if (path === 'inspect') {
      const job = queue.inspect(projectId, String(args.jobId));
      return (
        job && { job: publicJob(job, args.retirements === true), attempts: queue.attempts(projectId, job.id) }
      );
    }
    if (path === 'result') return queue.result(projectId, String(args.jobId));
    if (path === 'submit') {
      if (
        !shared ||
        typeof args.id !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(args.id) ||
        !['fixture.pass', 'fixture.fail'].includes(String(args.checkId))
      )
        return deny();
      const snapshotId = String(args.snapshotId);
      const request = args.id;
      const normalized = submission({
        projectId,
        snapshotId,
        checkId: String(args.checkId),
        target: args.target as Target,
      });
      // A lost reply must survive changes to the current policy and the coordinator restarting.
      return atomic(state.db, () => {
        const old = state.db
          .prepare('SELECT job FROM zp_remote_receipts WHERE project=? AND worker=? AND request=?')
          .get(projectId, workerId, request);
        if (old) {
          const job = queue.inspect(projectId, String(old.job));
          if (
            !job ||
            job.snapshotId !== snapshotId ||
            job.checkId !== normalized.checkId ||
            JSON.stringify(job.target) !== JSON.stringify(normalized.target)
          ) {
            throw new ProtocolError('Request ID already used for a different fixture.', 409);
          }
          return job.id;
        }
        storage.manifest(projectId, snapshotId);
        const job = queue.submit({
          ...normalized,
          policyVersion: p.version,
          dedupeKey: `device:${workerId}:${request}`,
        });
        state.db
          .prepare('INSERT INTO zp_remote_receipts VALUES (?,?,?,?)')
          .run(projectId, workerId, request, job.id);
        return job.id;
      });
    }
    if (!shared) return deny();
    if (path === 'policy.proposal') return this.approvals.read(p, workerId, args);
    if (path === 'policy.approve') return this.approvals.approve(p, workerId, args);
    if (path === 'review-commands') {
      if (p.version !== args.version || !p.checkout) return deny();
      const proposal = args.proposalId === undefined ? undefined : this.approvals.read(p, workerId, args);
      return {
        projectId,
        version: p.version,
        proposalId: proposal?.id,
        commands: checkoutCommands(p.checkout, proposal?.recipe ?? policy.policy(projectId, p.version)),
      };
    }
    if (path === 'published') return storage.latest(projectId, args.preview === true) ?? null;
    if (path === 'manifest') return storage.manifest(projectId, String(args.id));
    if (path === 'blob') {
      const offset = args.offset as number;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= MAX_FILE_BYTES) return deny();
      const blob = storage.readBlob(projectId, String(args.id), String(args.digest));
      return { bytes: blob.subarray(offset, offset + chunkSize).toString('base64'), length: blob.length };
    }
    if (path.startsWith('preview.') && this.preview) return this.preview(req);
    return deny();
  }

  /** A credential denial is terminal for that worker ID. An explicit refresh or a new pairing can recover. */
  revoked(workerId: string) {
    return this.portal.state.get<string>('deniedWorker') === workerId;
  }

  rejectCredentials(workerId: string) {
    for (const [id, review] of this.reviews) if (review.worker === workerId) this.reviews.delete(id);
    atomic(this.portal.state.db, () => {
      if (this.portal.credentials()?.workerId === workerId) this.portal.state.set('deniedWorker', workerId);
    });
  }

  /** Narrow this device's pairing without interrupting unrelated projects. A coordinator
   * retirement also disables local trust, but leaves offline folders for the owner to inspect. */
  leave(project: string, workerId?: string) {
    const { state, policy } = this.portal;
    atomic(state.db, () => {
      const current = this.portal.credentials();
      if (workerId && (current?.workerId !== workerId || !current.projectIds.includes(project))) return;
      this.reviews.delete(project);
      if (current?.projectIds.includes(project)) {
        const projectIds = current.projectIds.filter((id) => id !== project);
        state.set('credentials', projectIds.length ? { ...current, projectIds } : undefined);
        if (!projectIds.length) state.set('deniedWorker', undefined);
      }
      if (policy.list().some((p) => p.id === project && !p.authority)) {
        policy.distrust(project);
        for (const key of [
          'shared.',
          'plan-counts.',
          'sessions.',
          'session.',
          'remote-preview.',
          'preview-setup.',
          'device.',
        ])
          state.set(key + project, undefined);
        // A permanently retired source has no live work. Keep only completed offline history.
        const cached = state.get<Job[]>('jobs.' + project);
        if (workerId && cached)
          state.set(
            'jobs.' + project,
            cached.filter((job) => !['pending', 'running'].includes(job.status)),
          );
      }
      state.db
        .prepare("DELETE FROM zp_requests WHERE project=? AND json_extract(data,'$.jobId') IS NULL")
        .run(project);
    });
  }

  private checkCurrent(client: WorkerClient, retry = false, project?: string) {
    const current = this.portal.credentials();
    if (current?.workerId !== client.workerId) throw new ProtocolError('Coordinator pairing changed.', 403);
    if (project && !current.projectIds.includes(project))
      throw new ProtocolError('This project is no longer paired.', 410);
    if (!retry && this.revoked(client.workerId)) {
      throw new ProtocolError('Device access denied. Refresh to retry or disconnect and pair again.', 403);
    }
  }

  private async request<T>(
    client: WorkerClient,
    project: string,
    path: string,
    body?: unknown,
    retry = false,
  ): Promise<T> {
    if (!client.projectIds.includes(project)) return deny();
    this.checkCurrent(client, retry, project);
    const result = await client.request<T>(project, path, body).catch((err) => {
      if (err instanceof ProtocolError && err.status === 410) this.leave(project, client.workerId);
      // A fixture-only grant legitimately lacks source access. Only universal operations can
      // establish a credential denial independently of the worker's claim endpoint.
      if (
        err instanceof ProtocolError &&
        err.status === 403 &&
        ['catalog', 'jobs', 'inspect', 'result'].includes(path)
      ) {
        this.rejectCredentials(client.workerId);
      }
      throw err;
    });
    this.checkCurrent(client, retry, project);
    return result;
  }

  private async poll<T extends View>(
    client: WorkerClient,
    project: string,
    path: 'jobs' | 'catalog',
    read: () => T | undefined,
    save: (data: T) => void,
    retry = false,
  ): Promise<T> {
    const tag = (data?: T) => data && validator(client.workerId, project, path, data);
    for (let attempt = 0; attempt < 3; attempt++) {
      const cached = read();
      const match = tag(cached);
      const body =
        path === 'catalog'
          ? { review: true, previewInfo: true, ifNoneMatch: match }
          : { retirements: true, planCounts: true, ifNoneMatch: match };
      const reply = await this.request<T | Unchanged>(client, project, path, body, retry);
      if (!reply || typeof reply !== 'object') return deny();
      if ('unchanged' in reply) {
        if (
          !cached ||
          !match ||
          reply.unchanged !== match ||
          ('shared' in cached && reply.shared !== cached.shared)
        )
          return deny();
        // Another CLI or companion may have replaced or removed the cache during this request.
        if (tag(read()) === match) return cached;
        continue;
      }
      const stored = atomic(this.portal.state.db, () => {
        this.checkCurrent(client, retry, project);
        if (tag(read()) !== match) return false;
        save(reply);
        return true;
      });
      if (stored) return reply;
    }
    throw new ProtocolError('Project information changed during refresh. Try again.', 409);
  }

  private cachedCatalog(id: string): Catalog | undefined {
    const { state, policy } = this.portal;
    const shared = state.get<boolean>('shared.' + id);
    const sessions = state.get<PreviewSession[]>('sessions.' + id);
    if (typeof shared !== 'boolean' || !Array.isArray(sessions) || sessions.some((s) => s?.projectId !== id))
      return;
    const project = policy.get(id);
    if (project.id === id && !project.authority)
      return {
        item: policy.export(id),
        shared,
        sessions,
        review: this.cachedReview(id, project.version)?.index,
      };
  }

  private cachedReview(id: string, version: number) {
    const cached = this.reviews.get(id);
    if (!cached || cached.version !== version) return;
    const current = this.portal.credentials();
    if (
      current?.workerId === cached.worker &&
      current.projectIds.includes(id) &&
      !this.revoked(cached.worker) &&
      this.portal.state.get('shared.' + id) === true
    )
      return cached;
  }

  private async refreshReview(client: WorkerClient, catalog: Catalog, retry: boolean) {
    const { review, item } = catalog;
    const { id: projectId, version } = item;
    const previous = this.reviews.get(projectId);
    if (!review) {
      this.reviews.delete(projectId);
      return;
    }
    if (previous?.index === review) return;
    const reusable =
      previous?.worker === client.workerId &&
      previous.version === version &&
      previous.index.grant === review.grant;
    const proposals: Proposal[] = [];
    for (const id of review.ids) {
      const known = reusable && previous.proposals.find((p) => p.id === id);
      if (known) proposals.push(known);
      else {
        const result = await this.request<ProposedRecipe>(
          client,
          projectId,
          'policy.proposal',
          {
            version,
            proposalId: id,
            grant: review.grant,
          },
          retry,
        );
        proposals.push(reviewedProposal(result, { id, projectId, version }, item.recipe));
      }
    }
    // Another refresh can import a newer catalog during the recipe fetches.
    this.checkCurrent(client, retry, projectId);
    if (
      previous !== this.reviews.get(projectId) ||
      this.portal.policy.get(projectId).version !== version ||
      this.portal.state.get('shared.' + projectId) !== true
    )
      return;
    this.reviews.set(projectId, { worker: client.workerId, version, index: review, proposals });
  }

  setRemoteApprovals(projectId: string, workerId: string, enabled: boolean) {
    this.approvals.configure(projectId, workerId, enabled);
  }

  dropRemoteApprovals(workerId: string) {
    this.approvals.drop(workerId);
  }

  remoteApprovals(projectId: string, workerId?: string) {
    const p = this.portal.policy.get(projectId);
    if (p.authority) return !!workerId && !!this.approvals.grant(p.id, workerId);
    const review = this.cachedReview(p.id, p.version);
    return !!review && (workerId === undefined || workerId === review.worker);
  }

  remoteProposals(projectId: string): Proposal[] {
    const p = this.portal.policy.get(projectId);
    return structuredClone(this.cachedReview(p.id, p.version)?.proposals ?? []);
  }

  private remoteReview(projectId: string, proposalId: string, version: number) {
    const p = this.portal.policy.get(projectId);
    const cached = this.cachedReview(projectId, version);
    if (p.authority || p.id !== projectId || !cached) return deny();
    const proposal = cached.proposals.find((item) => item.id === proposalId);
    if (!proposal || p.version !== version) throw new Error('Review the current proposal.');
    const args: ReviewRequest = { proposalId, version, grant: cached.index.grant };
    return { proposal, args, worker: cached.worker };
  }

  async approveRemote(projectId: string, proposalId: string, version: number): Promise<void> {
    const { proposal, args, worker } = this.remoteReview(projectId, proposalId, version);
    const client = this.portal.remote();
    if (worker !== client.workerId) return deny();
    const receipt = await this.request<{ projectId: string; proposalId: string; version: number }>(
      client,
      projectId,
      'policy.approve',
      { ...args, digest: reviewDigest(worker, args.grant, proposal) },
    );
    if (
      receipt?.projectId !== projectId ||
      receipt.proposalId !== proposalId ||
      receipt.version !== version + 1
    )
      return deny();
    this.reviews.delete(projectId);
    await this.refresh(projectId);
    if (this.portal.policy.get(projectId).version < receipt.version)
      throw new Error('Refresh projects to load the approved revision.');
  }

  async refresh(project?: string) {
    const client = this.portal.remote();
    const retry = this.revoked(client.workerId);
    let conflict: ProjectNameConflict | undefined;
    for (const id of project ? [project] : client.projectIds) {
      try {
        const catalog = await this.poll<Catalog>(
          client,
          id,
          'catalog',
          () => this.cachedCatalog(id),
          (data) => {
            if (
              data.item?.id !== id ||
              typeof data.shared !== 'boolean' ||
              (data.review !== undefined && (!data.shared || !validIndex(data.review))) ||
              !Array.isArray(data.sessions) ||
              (!data.shared && data.sessions.length) ||
              data.sessions.some((s) => s?.projectId !== id)
            )
              return deny();
            this.portal.policy.import(data.item);
            this.portal.state.set('shared.' + id, data.shared);
            this.portal.state.set('sessions.' + id, data.sessions.map(publicSession));
          },
          retry,
        );
        await this.refreshReview(client, catalog, retry);
      } catch (error) {
        if (!project && error instanceof ProjectNameConflict) {
          conflict ??= error;
          continue;
        }
        if (project || !(error instanceof ProtocolError && error.status === 410)) throw error;
      }
    }
    if (retry && this.portal.credentials()?.workerId === client.workerId)
      atomic(this.portal.state.db, () => {
        this.checkCurrent(client, true);
        this.portal.state.set('deniedWorker', undefined);
      });
    this.retry = undefined;
    if (!project) this.catalogIssue = conflict?.message;
    if (conflict) throw conflict;
  }

  /** Discover the first catalog from the saved grant, even after pairing while the peer drops out. */
  async maintain(now = Date.now()) {
    const credentials = this.portal.credentials();
    if (!credentials) return;
    const { workerId, projectIds } = credentials;
    if (this.revoked(workerId)) {
      throw new ProtocolError('Device access denied. Refresh to retry or disconnect and pair again.', 403);
    }
    const retry = this.retry?.workerId === workerId ? this.retry : undefined;
    if (retry && now < retry.nextAt) throw retry.error;
    try {
      try {
        await this.refresh();
      } catch (error) {
        // Keep the saved invitation usable for a refresh after local name conflicts are resolved.
        if (!(error instanceof ProjectNameConflict)) throw error;
      }
      const registered = new Set(
        this.portal.policy
          .list()
          .filter((p) => !p.authority)
          .map((p) => p.id),
      );
      for (const id of projectIds) {
        const current = this.portal.credentials();
        if (current?.workerId !== workerId || !current.projectIds.includes(id) || !registered.has(id))
          continue;
        try {
          await this.sendPending(id);
          await this.jobs(id);
        } catch (error) {
          if (!(error instanceof ProtocolError && error.status === 410)) throw error;
        }
      }
    } catch (error) {
      const failures = Math.min(5, (retry?.failures ?? 0) + 1);
      this.retry = { workerId, failures, nextAt: now + Math.min(30_000, 1000 * 2 ** failures), error };
      throw error;
    }
  }

  sessions(projectId: string): PreviewSession[] {
    return this.portal.project(projectId).authority
      ? this.portal.previews.list(projectId)
      : (this.portal.state.get<PreviewSession[]>('sessions.' + projectId) ?? []);
  }

  async reviewCommands(
    projectId: string,
    version: number,
    proposalId?: string,
  ): Promise<Record<string, string>> {
    const { policy, state } = this.portal;
    const p = policy.get(projectId);
    if (p.id !== projectId || p.version !== version) throw new Error('Review the current revision.');
    const recipe = policy.policy(projectId, version);
    if (p.authority && p.checkout) {
      if (proposalId === undefined) return checkoutCommands(p.checkout, recipe);
      const proposal = policy
        .proposals(projectId)
        .find((r) => r.id === proposalId && r.baseVersion === version && !r.approved);
      if (!proposal) throw new Error('Review the current proposal.');
      return checkoutCommands(p.checkout, proposal.recipe);
    }
    if (p.authority || state.get('shared.' + projectId) !== true) return deny();
    const review = proposalId === undefined ? undefined : this.remoteReview(projectId, proposalId, version);
    const client = this.portal.remote();
    if (review && review.worker !== client.workerId) return deny();
    const data = await this.request<{
      projectId: string;
      version: number;
      proposalId?: string;
      commands: unknown;
    }>(client, projectId, 'review-commands', review?.args ?? { version });
    if (
      data?.projectId !== projectId ||
      data.version !== version ||
      data.proposalId !== proposalId ||
      (review && this.cachedReview(projectId, version)?.index.grant !== review.args.grant) ||
      policy.get(projectId).version !== version ||
      state.get('shared.' + projectId) !== true
    )
      return deny();
    return matchingCommands(review?.proposal.recipe ?? recipe, data.commands);
  }

  async fetchPublished(projectId: string, preview: boolean) {
    const c = this.portal.remote();
    const published = await this.request<Publication | null>(c, projectId, 'published', { preview });
    if (!published) return;
    if (published.projectId !== projectId || (!preview && published.verified !== true)) return deny();
    await this.fetchSnapshot(projectId, published.snapshotId, c);
    return published;
  }

  /** Each object can resume independently. Hash and scope are verified before registration. */
  async fetchSnapshot(
    projectId: string,
    id: string,
    client: WorkerClient = this.portal.remote(),
    signal?: AbortSignal,
  ) {
    const { storage } = this.portal;
    signal?.throwIfAborted();
    const incoming = await this.request<SnapshotManifest>(client, projectId, 'manifest', { id });
    signal?.throwIfAborted();
    if (incoming?.projectId !== projectId || incoming.id !== id) return deny();
    const manifest = storage.validate(projectId, incoming);
    const reviewed = new Set(reviewedEntries(manifest.files).map((entry) => entry.digest));
    let received = 0;
    for (const digest of storage.missing(manifest)) {
      let offset = 0;
      const chunks: Buffer[] = [];
      do {
        signal?.throwIfAborted();
        if (reviewed.has(digest)) {
          this.checkCurrent(client, false, projectId);
          storage.validate(projectId, manifest);
        }
        const part = await this.request<{ length: number; bytes: string }>(client, projectId, 'blob', {
          id,
          digest,
          offset,
        });
        signal?.throwIfAborted();
        const data = Buffer.from(part.bytes, 'base64');
        if (
          !Number.isSafeInteger(part.length) ||
          part.length > (reviewed.has(digest) ? REVIEW_LIMIT : MAX_FILE_BYTES) ||
          data.length !== Math.min(chunkSize, part.length - offset)
        )
          return deny();
        chunks.push(data);
        offset += data.length;
        received += data.length;
        if (received > MAX_SOURCE_BYTES) return deny();
        if (offset === part.length) break;
      } while (offset < MAX_FILE_BYTES);
      const bytes = Buffer.concat(chunks);
      if (reviewed.has(digest)) {
        this.checkCurrent(client, false, projectId);
        storage.validate(projectId, manifest);
        sourceText(bytes);
      }
      storage.putBlob(digest, bytes);
    }
    this.checkCurrent(client, false, projectId);
    return storage.importManifest(manifest);
  }

  enqueue(projectId: string, checkId: LocalRequest['checkId'], target: Target) {
    const p = this.portal.project(projectId);
    if (p.authority || !p.store || !this.portal.state.get('shared.' + p.id)) return deny();
    const snapshotId = this.portal.storage.status(p.id, p.store).snapshotId;
    if (!snapshotId) throw new Error('Sync a published snapshot before requesting remote work.');
    const client = this.portal.remote();
    this.checkCurrent(client, false, projectId);
    if (!client.projectIds.includes(p.id)) return deny();
    const approved = submission({ projectId: p.id, target, checkId, snapshotId });
    const request: LocalRequest = {
      id: randomUUID(),
      workerId: client.workerId,
      projectId: p.id,
      target: approved.target,
      checkId,
      snapshotId,
    };
    this.portal.state.db
      .prepare('INSERT INTO zp_requests VALUES (?,?,?)')
      .run(request.id, p.id, JSON.stringify(request));
    return request;
  }

  requests(projectId: string): LocalRequest[] {
    return this.portal.state.db
      .prepare('SELECT data FROM zp_requests WHERE project=? ORDER BY rowid DESC')
      .all(projectId)
      .map((r) => JSON.parse(String(r.data)));
  }

  async sendPending(projectId: string) {
    const client = this.portal.remote();
    for (const request of this.requests(projectId)
      .reverse()
      .filter((r) => !r.jobId && r.workerId === client.workerId)) {
      const jobId = await this.request<string>(client, projectId, 'submit', request);
      this.portal.state.db
        .prepare('UPDATE zp_requests SET data=? WHERE project=? AND id=?')
        .run(JSON.stringify({ ...request, jobId }), projectId, request.id);
    }
  }

  async jobs(projectId: string): Promise<Job[]> {
    if (this.portal.project(projectId).authority) return this.portal.reconcile(projectId);
    const client = this.portal.remote();
    const key = 'jobs.' + projectId;
    const totals = 'plan-counts.' + projectId;
    const valid = (rows?: Job[]) =>
      Array.isArray(rows) && rows.length <= 200 && rows.every((job) => job?.projectId === projectId);
    const history = await this.poll<History>(
      client,
      projectId,
      'jobs',
      () => {
        const rows = this.portal.state.get<Job[]>(key);
        if (!rows || !valid(rows)) return;
        const counts = this.portal.state.get<PlanCounts>(totals);
        return counts ? { jobs: rows, counts } : rows;
      },
      (data) => {
        const rows = Array.isArray(data) ? data : data.jobs;
        const counts = Array.isArray(data) ? undefined : data.counts;
        if (
          !Array.isArray(data) &&
          (!counts || ![counts.issues, counts.passed].every((n) => Number.isSafeInteger(n) && n >= 0))
        )
          return deny();
        if (!valid(rows)) return deny();
        this.portal.state.set(key, rows);
        this.portal.state.set(totals, counts);
      },
    );
    return Array.isArray(history) ? history : history.jobs;
  }

  async inspect(projectId: string, jobId: string): Promise<Inspection | null> {
    if (this.portal.project(projectId).authority) {
      const job = this.portal.queue.inspect(projectId, jobId);
      return job && { job, attempts: this.portal.queue.attempts(projectId, jobId) };
    }
    const client = this.portal.remote();
    const data = await this.request<Inspection | null>(client, projectId, 'inspect', {
      jobId,
      retirements: true,
    });
    if (
      data &&
      (data.job.projectId !== projectId ||
        data.job.id !== jobId ||
        data.attempts.some((attempt) => attempt.jobId !== jobId))
    )
      return deny();
    return data;
  }

  async result(projectId: string, jobId: string): Promise<Result | null> {
    if (this.portal.project(projectId).authority) return this.portal.queue.result(projectId, jobId);
    const client = this.portal.remote();
    const result = await this.request<Result | null>(client, projectId, 'result', { jobId });
    if (result && (result.projectId !== projectId || result.jobId !== jobId)) return deny();
    return result;
  }
}
