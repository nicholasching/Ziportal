import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deviceName } from '../device-name.js';
import {
  Queue,
  Worker,
  getWorkerSettings,
  hasActiveReservation,
  pair,
  remoteWorker,
  serve,
  type Assignment,
  type Credentials,
  type Job,
  type Origin,
  type ServeOptions,
  type Target,
  type WorkerClient,
  type WorkerInfo,
  type WorkerOptions,
} from '../queue/index.js';
import { overlaps as planOverlaps } from './overlaps.js';
import { bindQueuePolicy } from './queue-policy.js';
import { targetKey } from '../policy/recipe.js';
import { executionSlot } from '../queue/device.js';
import { requirements } from '../policy/execution.js';
import { Policy, type Bindings, type PlanOptions, type Project } from '../policy/index.js';
import { PreviewRegistry, SnapshotStore, type CaptureOptions, type SyncOptions } from '../storage/index.js';
import { canonicalDir, keyOf, overlaps } from '../storage/files.js';
import { registerSource } from '../storage/roots.js';
import { Delivery, type DeliveryMode } from './delivery.js';
import { atomic, State } from './state.js';
import { Bridge } from './bridge.js';
import { Requests } from './requests.js';
import { previewSettings } from '../preview/setup.js';
import { background } from './background.js';
import type { Plan } from '../policy/types.js';
import { prepare, type ScriptRuntime, runApproved, scriptRuntime, smokeCandidate } from './runner.js';
import { missingPrerequisites, reportPrerequisites, workerEnvironment } from './prerequisites.js';

export interface Dispatch {
  origin?: Origin;
  mode?: DeliveryMode;
  capture?: CaptureOptions;
  inspected?: string;
  workers?: WorkerInfo[];
}

export class Portal {
  readonly state: State;
  readonly queue: Queue;
  readonly policy: Policy;
  readonly storage: SnapshotStore;
  readonly previews: PreviewRegistry;
  readonly delivery: Delivery;
  readonly bridge: Bridge;

  constructor(home?: string) {
    this.state = new State(home);
    const { db } = this.state;
    this.queue = new Queue(db);
    this.storage = new SnapshotStore(db, this.state.home, (id) => this.policy.trustedSources(id));
    this.previews = new PreviewRegistry(db, this.state.home);
    this.policy = new Policy(db, Date.now, this.storage.readBlob.bind(this.storage));
    bindQueuePolicy(db);
    this.delivery = new Delivery(this.state);
    this.bridge = new Bridge(this);
    db.exec(`CREATE TABLE IF NOT EXISTS zp_plan_jobs (
      project TEXT NOT NULL, plan TEXT NOT NULL, job TEXT NOT NULL,
      recorded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project, plan, job)
    );
    CREATE INDEX IF NOT EXISTS zp_plan_jobs_by_job ON zp_plan_jobs(project,job);
    CREATE INDEX IF NOT EXISTS zp_plan_pending ON zp_plan_jobs(project) WHERE recorded=0`);
  }

  project(name?: string, cwd = process.cwd()): Project {
    const p = name ? this.policy.get(name) : this.policy.resolve(cwd);
    if (!p) throw new Error('Select a project with --project or use an enrolled checkout.');
    return p;
  }

  add(folder: string, name?: string) {
    return atomic(this.state.db, () => {
      const p = this.policy.add(folder, name);
      this.previews.register({
        projectId: p.id,
        hostId: this.state.hostId,
        checkout: p.checkout!,
        name: 'Main checkout',
      });
      return p;
    });
  }

  /** Stop new work and release the active registration without filesystem operations. */
  removeProject(project: string) {
    return atomic(this.state.db, () => {
      const { id, name, authority } = this.policy.get(project);
      if (hasActiveReservation(this.state.db, id))
        throw new Error('Wait for active checks to finish before removing this project.');
      this.storage.assertCanDetach(id);
      this.previews.detachProject(id);
      if (authority) {
        for (const invite of this.queue.retire(id)) this.state.set('source.' + invite, undefined);
      } else {
        this.bridge.leave(id);
      }
      this.delivery.stopTracking(id);
      new Requests(this.state).cancelProject(id);
      this.policy.detach(id);
      for (const key of [
        'device.',
        'profile.',
        'session.',
        'remote-preview.',
        'remote-approvals.',
        'preview-setup.',
        'last-plan.',
        'plan-counts.',
        'jobs.',
        'sessions.',
        'shared.',
      ])
        this.state.set(key + id, undefined);
      if (this.state.get('selected') === id) this.state.set('selected', undefined);
      return { removed: id, name, filesPreserved: true };
    });
  }

  link(project: string, bindings: Bindings) {
    return atomic(this.state.db, () => {
      const p = this.project(project);
      if (bindings.store && this.storage.assertDestination(p.id, bindings.store) !== p.store)
        this.storage.assertCanDetach(p.id);
      const linked = this.policy.link(p.id, bindings, (id, path) =>
        this.storage.verifiedDestination(id, path),
      );
      if (linked.checkout && p.checkout !== linked.checkout) {
        this.state.set('preview-setup.' + p.id, undefined);
        this.previews.assertSeparate(p.id, linked.checkout);
        registerSource(this.state.db, this.state.home, linked.checkout);
        if (p.authority) {
          // An old source must not be advertised to paired renderers after a rebind.
          for (const old of this.previews.list(p.id)) {
            if (old.checkout === p.checkout) this.previews.forget(p.id, old.id);
          }
          const primary = this.addSession(p.id, linked.checkout, 'Main checkout');
          this.preferSession(p.id, primary.id);
        }
      }
      return linked;
    });
  }

  addSession(project: string, folder: string, name?: string, configuration?: string) {
    return atomic(this.state.db, () => {
      const p = this.project(project);
      if (!p.authority) throw new Error('Register preview sessions on the source coordinator.');
      const checkout = canonicalDir(folder);
      for (const peer of this.policy.list()) {
        if (
          (peer.store && overlaps(checkout, peer.store)) ||
          (peer.id !== p.id && peer.checkout && overlaps(checkout, peer.checkout))
        )
          throw new Error('Choose a checkout separate from other projects and snapshot folders.');
      }
      return this.previews.register({
        projectId: p.id,
        hostId: this.state.hostId,
        checkout,
        name,
        configuration,
      });
    });
  }

  removeSession(project: string, id: string) {
    atomic(this.state.db, () => {
      const p = this.project(project);
      const source = this.previews.select(p.id, id);
      if (
        !p.authority ||
        !source.checkout ||
        !p.checkout ||
        (keyOf(source.checkout) === keyOf(p.checkout) && source.configuration === 'default')
      ) {
        throw new Error('Keep the main checkout. Relink the project to change it.');
      }
      this.previews.forget(p.id, id);
      const settings = previewSettings(this, p.id).filter((s) => s.sessionId !== id);
      this.state.set('preview-setup.' + p.id, settings.length ? settings : undefined);
    });
  }

  preferSession(project: string, sessionId: string) {
    const p = this.project(project);
    if (p.authority) this.previews.prefer(p.id, sessionId);
    else {
      if (!this.bridge.sessions(p.id).some((s) => s.id === sessionId))
        throw new Error('Choose a current preview session.');
      this.state.set('session.' + p.id, sessionId);
    }
  }

  selectedSession(project: string, sessionId?: string) {
    const p = this.project(project);
    const sessions = this.bridge.sessions(p.id);
    const id =
      sessionId ?? (p.authority ? this.previews.preferred(p.id) : this.state.get<string>('session.' + p.id));
    const selected = sessions.find((s) => s.id === id);
    return selected ?? (sessionId === undefined && sessions.length === 1 ? sessions[0] : undefined);
  }

  allowPreviewRequests(project: string, allow: boolean) {
    const p = this.project(project);
    const credentials = this.credentials();
    if (
      p.authority ||
      (allow &&
        (!credentials?.projectIds.includes(p.id) ||
          this.bridge.revoked(credentials.workerId) ||
          !this.state.get('shared.' + p.id)))
    )
      throw new Error('A paired project with source access is required for remote preview requests.');
    this.state.set('remote-preview.' + p.id, allow);
  }

  /** Withdrawing execution trust is local. Keep the pairing, managed copy and other projects. */
  removeTrust(project: string, version: number) {
    return atomic(this.state.db, () => {
      const p = this.project(project);
      if (p.version !== version) throw new Error('Review the current revision before changing access.');
      this.state.set('remote-preview.' + p.id, undefined);
      this.state.set('preview-setup.' + p.id, undefined);
      return this.policy.distrust(p.id);
    });
  }

  capture(project: string, options?: CaptureOptions) {
    const p = this.project(project);
    if (!p.authority || !p.checkout) throw new Error('Capture requires a coordinator checkout.');
    return this.storage.capture(p.id, p.checkout, options);
  }

  private origin(options: Dispatch) {
    const origin = options.origin ?? { hostId: this.state.hostId };
    if (origin.hostId !== this.state.hostId) throw new Error('Dispatch from the originating device.');
    if (options.mode && options.mode !== 'local' && !origin.threadId) {
      throw new Error('Codex continuation requires a validated originating thread.');
    }
    return origin;
  }

  submit(project: string, checkId: string, target: Target, options: Dispatch = {}) {
    const p = this.project(project);
    const origin = this.origin(options);
    // Standalone requests have no gate authority. Executable recipes always go through planning.
    if (!['fixture.pass', 'fixture.fail'].includes(checkId))
      throw new Error('Use plan --extra for approved project scripts.');
    const snapshotId = this.capture(p.id, options.capture).id;
    return atomic(this.state.db, () => {
      const job = this.queue.submit({
        projectId: p.id,
        snapshotId,
        checkId,
        target,
        origin,
        policyVersion: p.version,
      });
      this.delivery.watch(p.id, [job], origin, options.mode ?? 'local');
      return job;
    });
  }

  cancelJob(project: string, jobId: string) {
    return this.cancelPending(project, { jobId }).jobs[0];
  }

  cancelPending(
    project: string,
    scope: { jobId: string } | { planId: string } | { allPending: true },
    dryRun = false,
  ) {
    const p = this.project(project);
    if (!p.authority) throw new Error('Cancel queued checks on the coordinator.');
    const db = this.state.db;
    // Snapshot candidates and update under the same writer lock as claim.
    // A worker that wins the race keeps its lease.
    return atomic(db, () => {
      const plan = 'planId' in scope ? this.policy.getPlan(p.id, scope.planId) : undefined;
      if (plan && !plan.reserved) throw new Error('Choose a dispatched verification plan.');
      const jobId = 'jobId' in scope ? scope.jobId : undefined;
      if (!plan && !jobId && !('allPending' in scope && scope.allPending))
        throw new Error('Choose a job, a plan or all pending checks.');
      const pending = this.queue.pending(p.id, jobId);
      if (jobId && !pending.length) throw new Error('Only a queued check in this project can be cancelled.');
      // Keep shared routine jobs for the other plans that still need them.
      const membership = db.prepare('SELECT plan FROM zp_plan_jobs WHERE project=? AND job=?');
      const shared: string[] = [];
      const jobs: Job[] = [];
      const release = db.prepare(`
        UPDATE policy_plans SET request=NULL WHERE project_id=? AND id IN
          (SELECT plan FROM zp_plan_jobs WHERE project=? AND job=?)
      `);
      for (const job of pending) {
        const { id } = job;
        if (plan) {
          const owners = membership.all(p.id, id);
          if (!owners.some((row) => row.plan === plan.id)) continue;
          if (owners.length > 1) {
            shared.push(id);
            continue;
          }
        }
        if (dryRun) jobs.push(job);
        else {
          jobs.push(this.queue.cancel(p.id, id));
          // A repeated routine request must never reopen a cancelled gate.
          release.run(p.id, p.id, id);
        }
      }
      if (!dryRun && jobs.length) this.reconcile(p.id, 0);
      return { projectId: p.id, ...scope, dryRun, count: jobs.length, jobs, shared };
    });
  }

  replan(project: string, planId: string, reserve = false, options: Dispatch = {}) {
    const p = this.project(project);
    if (!p.authority) throw new Error('Replan on the coordinator.');
    const previous = this.policy.getPlan(p.id, planId);
    if (!previous.reserved) throw new Error('Choose a dispatched verification plan.');
    return this.plan(
      p.id,
      {
        milestone: previous.requestedMilestone ?? previous.milestone,
        lineage: previous.lineage,
        targets: previous.requestedTargets,
        extra: previous.extra ?? [
          ...new Set(
            previous.checks.filter((c) => c.reason.includes('Explicitly requested.')).map((c) => c.checkId),
          ),
        ],
        reserve,
      },
      options,
    );
  }

  plan(project: string, config: PlanOptions = {}, options: Dispatch = {}) {
    const p = this.project(project);
    const origin = this.origin(options);
    const manifest = this.capture(p.id, options.capture);
    this.reconcile(p.id, 0);
    const dispatch = atomic(this.state.db, () => {
      const plan = this.policy.plan(p.id, manifest, config);
      if (options.inspected) {
        const inspected = this.policy.getPlan(p.id, options.inspected);
        const decision = (row: Plan) =>
          JSON.stringify([
            row.version,
            row.snapshotId,
            row.milestone,
            row.checks.map((c) => [c.checkId, c.target, c.dispatch, c.baseline, c.reason]),
            row.manualReview,
            row.blocked,
          ]);
        if (inspected.reserved || !config.reserve || decision(inspected) !== decision(plan))
          throw new Error('Source, policy or verification requirements changed. Preview the plan again.');
      }
      const jobs: Job[] = [];
      if (!config.reserve) {
        const active = planOverlaps(this.state.db, plan, origin);
        if (active.length) plan.overlaps = active;
      }
      if (config.reserve) {
        this.state.set('last-plan.' + p.id, plan.id);
        for (const check of plan.checks.filter((c) => c.dispatch)) {
          const job = this.queue.submit({
            projectId: p.id,
            snapshotId: manifest.id,
            checkId: check.checkId,
            target: check.target,
            policyVersion: plan.version,
            clean: plan.milestone !== 'routine',
            planId: plan.id,
            origin,
            resources: check.resources,
            requirements: requirements(check),
            dedupeKey: check.dedupeKey,
          });
          jobs.push(job);
          this.state.db
            .prepare('INSERT OR IGNORE INTO zp_plan_jobs(project,plan,job) VALUES (?,?,?)')
            .run(p.id, plan.id, job.id);
        }
        this.delivery.watch(p.id, jobs, origin, options.mode ?? 'local', plan.id);
        this.reconcile(p.id, 0);
      }
      return { plan, jobs };
    });
    const { maxSeconds } = getWorkerSettings(this.state.db);
    reportPrerequisites(
      dispatch.plan,
      options.workers ?? this.queue.workers(p.id),
      this.state.hostId,
      () => workerEnvironment(this.scriptRuntime(), !!process.versions.electron, maxSeconds),
      maxSeconds,
    );
    return dispatch;
  }

  /** Limit the displayed history, never the evidence or deliveries being reconciled. */
  reconcile(project: string, historyLimit?: number) {
    const p = this.project(project);
    const db = this.state.db;
    const jobs = this.queue.list(p.id, historyLimit);
    const lookup = this.lookup(p.id, jobs);
    const outstanding = db
      .prepare('SELECT plan,job FROM zp_plan_jobs WHERE project=? AND recorded=0')
      .all(p.id);
    for (const row of outstanding) {
      const job = lookup(String(row.job));
      if (!job || job.status === 'running' || job.status === 'pending') continue;
      const result = this.queue.result(p.id, job.id);
      atomic(db, () => {
        if (result && job.policyVersion === p.version)
          this.policy.record({
            projectId: p.id,
            planId: String(row.plan),
            jobId: job.id,
            snapshotId: job.snapshotId,
            checkId: job.checkId,
            target: job.target,
            passed: result.status === 'passed',
            durationMs: Math.max(0, result.completedAt - result.startedAt),
            environment: result.environment,
            workerId: result.workerId,
          });
        db.prepare('UPDATE zp_plan_jobs SET recorded=1 WHERE project=? AND plan=? AND job=?').run(
          p.id,
          row.plan,
          job.id,
        );
      });
    }
    this.delivery.reconcile(p.id, lookup, p.version);
    return jobs;
  }

  private lookup(project: string, jobs: Job[]) {
    const known = new Map(jobs.map((job) => [job.id, job]));
    return (id: string) => {
      const job = known.get(id) ?? this.queue.inspect(project, id);
      if (job) known.set(id, job);
      return job ?? undefined;
    };
  }

  gate(project: string, planId: string) {
    const p = this.project(project);
    const jobs = this.reconcile(p.id, 0);
    return this.gateStatus(p.id, planId, jobs);
  }

  /** A plan may be older than the visible activity window. */
  gateStatus(projectId: string, planId: string, jobs: Job[]) {
    const gate = this.policy.gate(projectId, planId);
    const lookup = this.lookup(projectId, jobs);
    const linked = this.state.db
      .prepare('SELECT job FROM zp_plan_jobs WHERE project=? AND plan=?')
      .all(projectId, planId)
      .map((row) => lookup(String(row.job)))
      .filter((job): job is Job => !!job);
    const exhausted = linked.filter((job) => job.status === 'exhausted');
    const retired = linked.filter((job) => job.status === 'cancelled' || job.status === 'superseded');
    if (retired.length) {
      const retained = (check: Plan['checks'][number]) =>
        !retired.some(
          (job) => job.checkId === check.checkId && targetKey(job.target) === targetKey(check.target),
        );
      gate.pending = gate.pending.filter(retained);
      gate.passed = gate.passed.filter(retained);
      gate.failed = gate.failed.filter(retained);
      if (retired.some((job) => job.status === 'cancelled'))
        gate.blocked.push('A queued check was cancelled. Replan to verify.');
      const superseded = retired.find((job) => job.status === 'superseded');
      if (superseded)
        gate.blocked.push('Checks superseded by policy v' + superseded.supersededBy + '. Replan to verify.');
      gate.verified = false;
    }
    // Completions that arrive after an upgrade stay in history. They have no
    // current evidence and should no longer appear as waiting in the old gate.
    if (linked.length && linked[0].policyVersion !== this.project(projectId).version) {
      gate.pending = gate.pending.filter(
        (check) =>
          !linked.some(
            (job) =>
              (job.status === 'passed' || job.status === 'failed') &&
              job.checkId === check.checkId &&
              targetKey(job.target) === targetKey(check.target),
          ),
      );
    }
    if (exhausted.length) {
      gate.blocked.push(
        'Retry limit reached for ' +
          [...new Set(exhausted.map((j) => j.checkId))].join(', ') +
          '. Run full verification.',
      );
      gate.verified = false;
    }
    return gate;
  }

  publish(project: string, name: string, planId?: string) {
    const p = this.project(project);
    if (!p.authority) throw new Error('Publish from the coordinator.');
    if (!planId) return this.storage.publish(p.id, this.capture(p.id).id, name);
    return atomic(this.state.db, () => {
      const plan = this.policy.getPlan(p.id, planId);
      if (plan.version !== p.version || !plan.reserved || !this.gate(p.id, planId).verified) {
        throw new Error('This plan has not met the current verification gate.');
      }
      return this.storage.publish(p.id, plan.snapshotId, name, true);
    });
  }

  scriptRuntime() {
    const paths = this.policy.list().flatMap((p) => [p.checkout, p.store].filter((v): v is string => !!v));
    return scriptRuntime({ exclude: [this.state.home, ...paths] });
  }

  private syncOptions(p: Project, rollback = false): SyncOptions {
    const runtime = this.scriptRuntime();
    const recipe = this.policy.policy(p.id);
    const smoke = recipe.suites.find((s) => s.id === recipe.smoke);
    const worker = p.authority ? undefined : this.credentials()?.workerId;
    const assertTrusted = () => {
      const current = this.project(p.id);
      if (
        !current.trusted ||
        current.version !== p.version ||
        current.store !== p.store ||
        (!p.authority &&
          (!worker ||
            this.credentials()?.workerId !== worker ||
            this.bridge.revoked(worker) ||
            !this.state.get('shared.' + p.id)))
      )
        throw new Error('Local access changed. Review this project again.');
    };
    return {
      toolchain: runtime.fingerprint,
      prepare: (stage) => {
        assertTrusted();
        return prepare(stage, undefined, runtime);
      },
      smoke: async (stage) => {
        if (!p.authority) await this.bridge.refresh(p.id);
        assertTrusted();
        const pkg = join(stage.path, 'package.json');
        if (existsSync(pkg)) JSON.parse(readFileSync(pkg, 'utf8'));
        if (smoke) await smokeCandidate(stage, smoke, runtime);
      },
      isRunning: (path) => {
        // Rollback works offline without trust but still requires the same live binding.
        if (rollback) {
          if (this.project(p.id).store !== p.store)
            throw new Error('The local snapshot folder changed. Select the project again.');
        } else assertTrusted();
        return existsSync(join(path, '.ziportal-running')) || this.previews.active(p.id).length > 0;
      },
    };
  }

  async sync(project: string, allowPreview = false) {
    let p = this.project(project);
    if (!p.authority) {
      await this.bridge.refresh(p.id);
      p = this.project(p.id);
    }
    if (!p.store || !p.trusted)
      throw new Error('Link a local snapshot folder and trust the current revision first.');
    const published = p.authority
      ? this.storage.latest(p.id, allowPreview)
      : await this.bridge.fetchPublished(p.id, allowPreview);
    if (!published) throw new Error('No eligible publication found.');
    if (!allowPreview && !published.verified) throw new Error('Select a verified publication.');
    return this.storage.sync(p.id, published.snapshotId, p.store, this.syncOptions(p));
  }

  async rollback(project: string) {
    const p = this.project(project);
    if (!p.store) throw new Error('No local snapshot folder.');
    return this.storage.rollback(p.id, p.store, this.syncOptions(p, true));
  }

  recover(project: string) {
    const p = this.project(project);
    if (!p.store) throw new Error('No local snapshot folder.');
    if (this.previews.active(p.id).length)
      throw new Error('Close the preview before recovering this snapshot.');
    return this.storage.recover(p.id, p.store);
  }

  cancelInvite(invitationId: string) {
    return atomic(this.state.db, () => {
      if (!this.queue.cancelPairing(invitationId)) return false;
      this.state.set('source.' + invitationId, undefined);
      return true;
    });
  }

  invite(projects: string[], source: boolean) {
    return atomic(this.state.db, () => {
      const ids = projects.map((name) => {
        const p = this.project(name);
        if (!p.authority) throw new Error('Only the coordinator can issue pairing codes.');
        return p.id;
      });
      const invite = this.queue.issuePairing(ids, undefined, source);
      if (source) this.state.set('source.' + invite.invitationId, true);
      return invite;
    });
  }

  get deviceName() {
    return deviceName(this.state.get('device-name'));
  }

  renameDevice(value: string) {
    const name = deviceName(value);
    if (!name) throw new Error('Enter a valid device name.');
    atomic(this.state.db, () => {
      this.state.set('device-name', name);
      this.queue.renameWorker(this.state.hostId, name);
      const current = this.credentials();
      if (current && current.deviceName !== name)
        this.state.set('credentials', { ...current, deviceName: name });
    });
  }

  async pair(url: string, code: string, requestedName: string, allowTailnetHttp = false) {
    if (this.credentials()) throw new Error('Disconnect the existing coordinator before pairing again.');
    const name = deviceName(requestedName);
    if (!name) throw new Error('Enter a valid device name.');
    const credentials = await pair(url, code, name, { allowTailnetHttp });
    atomic(this.state.db, () => {
      this.state.set('credentials', credentials);
      this.renameDevice(name);
    });
    await this.bridge.refresh();
    return {
      workerId: credentials.workerId,
      projects: this.policy.list().filter((p) => !p.authority && credentials.projectIds.includes(p.id)),
    };
  }

  revokeDevice(workerId: string) {
    atomic(this.state.db, () => {
      this.queue.revoke(workerId);
      this.bridge.dropRemoteApprovals(workerId);
    });
  }

  disconnect() {
    atomic(this.state.db, () => {
      const credentials = this.credentials();
      if (!credentials) return;
      for (const project of this.policy.list()) {
        if (project.authority || !credentials.projectIds.includes(project.id)) continue;
        this.policy.distrust(project.id);
        for (const key of [
          'shared.',
          'sessions.',
          'session.',
          'remote-preview.',
          'preview-setup.',
          'device.',
        ])
          this.state.set(key + project.id, undefined);
      }
      this.state.set('credentials', undefined);
      this.state.set('deniedWorker', undefined);
    });
  }

  credentials() {
    return this.state.get<Credentials>('credentials');
  }
  remote() {
    const credentials = this.credentials();
    if (!credentials) throw new Error('Pair with a coordinator first.');
    return remoteWorker(credentials);
  }

  serve(options: Omit<ServeOptions, 'extension'> = {}) {
    return serve(this.queue, { ...options, extension: this.bridge.receive });
  }

  local(
    projects?: string[],
    id = this.state.hostId,
    name = id === this.state.hostId ? this.deviceName : undefined,
  ) {
    const ids =
      projects?.map((p) => this.project(p).id) ??
      this.policy
        .list()
        .filter((p) => p.authority)
        .map((p) => p.id);
    if (ids.some((id) => !this.project(id).authority))
      throw new Error('Use the paired worker for a remote project.');
    return this.queue.localWorker(id, ids, name ?? 'This device', this.bridge.receive);
  }

  async executeCheck(task: Assignment, signal: AbortSignal, workerId: string, runtime: ScriptRuntime) {
    signal.throwIfAborted();
    let p = this.project(task.projectId);
    if (!p.authority) {
      await this.bridge.refresh(p.id);
      p = this.project(p.id);
    }
    const suite = this.policy.policy(p.id).suites.find((s) => s.id === task.checkId);
    if (!suite || !p.trusted || p.version !== task.policyVersion) throw new Error('Recipe needs review.');
    const slot = executionSlot(this.state.db, workerId, task);
    const missing = () => {
      const { maxSeconds } = getWorkerSettings(this.state.db);
      if (!requirements(suite) && maxSeconds == null && !suite.platforms?.length) return [];
      return missingPrerequisites(suite, workerEnvironment(runtime, slot?.desktop, maxSeconds));
    };
    const unavailable = missing();
    if (unavailable.length)
      return {
        status: 'failed' as const,
        summary: ('Missing prerequisites. ' + unavailable.join(', ')).slice(0, 2048),
      };
    if (!p.authority) await this.bridge.fetchSnapshot(p.id, task.snapshotId, undefined, signal);
    signal.throwIfAborted();
    const checkAccess = () => {
      signal.throwIfAborted();
      const current = this.project(p.id);
      if (
        !current.trusted ||
        current.version !== p.version ||
        (!p.authority &&
          (workerId !== this.credentials()?.workerId ||
            this.bridge.revoked(workerId) ||
            !this.state.get('shared.' + p.id)))
      )
        throw new Error('Project access changed during preparation.');
    };
    checkAccess();
    const workspace = this.storage.workspace(p.id, task.snapshotId);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      checkAccess();
      return await runApproved(workspace, suite, signal, {
        beforeRun: () => {
          checkAccess();
          if (missing().length) throw new Error('Worker prerequisites changed.');
        },
        onPhase: slot?.onPhase,
        runtime,
        cacheDir: join(this.state.home, 'dependency-cache'),
        projectId: p.id,
        clean: task.clean,
      });
    } finally {
      workspace.dispose();
    }
  }

  worker(client: WorkerClient, options: Partial<WorkerOptions> = {}, offload = false) {
    const runtime = this.scriptRuntime();
    let report: ReturnType<typeof workerEnvironment> | undefined;
    let refreshAt = 0;
    return new Worker(client, {
      db: this.state.db,
      environment: () => {
        if (!report || performance.now() >= refreshAt) {
          report = workerEnvironment(runtime, options.capabilities?.desktop);
          refreshAt = performance.now() + 5000;
        }
        return report;
      },
      trusted: () =>
        runtime.issue
          ? []
          : this.policy.list().flatMap((p) =>
              !client.projectIds.includes(p.id) ||
              !p.trusted ||
              (!p.authority && !this.state.get('shared.' + p.id))
                ? []
                : this.policy
                    .policy(p.id)
                    .suites.filter((s) => s.script)
                    .map((s) => ({
                      checkId: s.id,
                      projectId: p.id,
                      policyVersion: p.version,
                    })),
            ),
      runner: (task, signal) =>
        offload
          ? background(
              this.state.home,
              { kind: 'run', assignment: task, workerId: client.workerId, fingerprint: runtime.fingerprint },
              signal,
            )
          : this.executeCheck(task, signal, client.workerId, runtime),
      ...options,
    });
  }

  close() {
    this.state.close();
  }
}
