import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { missingRequirements } from '../queue/requirements.js';
import { environment, identifier } from '../queue/validation.js';
import { sha256, validateManifest } from '../storage/manifest.js';
import { requirements } from './execution.js';
import { decide, normalize, signature, visualSignature } from './planner.js';
import { assert, automaticAt, targetKey } from './recipe.js';
import { Registry } from './registry.js';
import { Reviews } from './reviews.js';
import { findings } from './rules.js';
import type {
  Evidence,
  Gate,
  Plan,
  PlannedCheck,
  PlanOptions,
  Project,
  ReadBlob,
  Review,
  SnapshotManifest,
} from './types.js';

function execution(plan: Plan, check: PlannedCheck): string {
  return check.dedupeKey ?? sha256(JSON.stringify([plan.id, check.checkId, targetKey(check.target)]));
}

function observed(value: Evidence) {
  return value.environment && JSON.stringify(environment(value.environment));
}

function validateResult(value: Evidence, check: PlannedCheck) {
  const { target, workerId, environment: actual } = value;
  const needs = requirements(check);
  identifier(value.jobId, 'job id');
  assert(typeof value.passed === 'boolean', 'Invalid outcome');
  const ms = value.durationMs ?? 0;
  assert(Number.isSafeInteger(ms) && ms >= 0, 'Invalid runner duration');
  if (target.workerId) assert(target.workerId === workerId, 'Wrong worker');
  if (
    value.passed &&
    (needs ||
      target.platform !== 'any' ||
      target.arch ||
      target.workerId ||
      target.toolchain ||
      target.desktop ||
      target.runtimes?.length)
  ) {
    assert(actual, 'A constrained target requires an observed worker environment');
  }
  if (actual) {
    assert(
      ['macos', 'windows', 'linux'].includes(actual.platform) &&
        !!actual.arch &&
        (target.platform === 'any' || actual.platform === target.platform) &&
        (!target.arch || actual.arch === target.arch) &&
        (!target.toolchain || actual.toolchain === target.toolchain) &&
        (!target.desktop || actual.desktop) &&
        (!target.runtimes || target.runtimes.every((r) => actual.runtimes?.includes(r))),
      'Result does not match requested target',
    );
    const normalized = environment(actual);
    if (value.passed && needs) {
      const missing = missingRequirements(needs, normalized);
      assert(!missing.length, 'Worker lacks required capabilities. ' + missing.join(', '));
    }
  }
}

export class Policy extends Registry {
  private readonly ledger: Reviews;

  constructor(db: DatabaseSync, clock: () => number = Date.now, readBlob?: ReadBlob) {
    super(db, clock, readBlob);
    this.ledger = new Reviews(db, clock);
    db.exec(`
      CREATE TABLE IF NOT EXISTS policy_plans (
        ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, project_id TEXT NOT NULL, request TEXT UNIQUE,
        payload TEXT NOT NULL, confirmed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS policy_evidence (
        project_id TEXT NOT NULL, execution TEXT NOT NULL, job_id TEXT NOT NULL,
        passed INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(project_id,execution), UNIQUE(project_id,job_id)
      );
      CREATE INDEX IF NOT EXISTS policy_passing_plan
        ON policy_evidence(project_id,json_extract(payload,'$.planId')) WHERE passed=1;
      CREATE TABLE IF NOT EXISTS policy_baselines (
        project_id TEXT NOT NULL, lineage TEXT NOT NULL, suite TEXT NOT NULL, signature TEXT NOT NULL,
        target TEXT NOT NULL, observed TEXT NOT NULL, snapshot TEXT NOT NULL,
        captured_at INTEGER NOT NULL, ordinal INTEGER NOT NULL,
        PRIMARY KEY(project_id,lineage,suite,signature,target,observed)
      );
      CREATE TABLE IF NOT EXISTS policy_visual (
        project_id TEXT NOT NULL, lineage TEXT NOT NULL, snapshot TEXT NOT NULL, version INTEGER NOT NULL,
        PRIMARY KEY(project_id,lineage,snapshot,version)
      );
    `);
  }

  approve(project: string, proposalId: string): Project {
    return this.atomic(() => {
      const p = this.local(this.get(project));
      const previous = this.policy(p.id);
      const recipe = this.apply(p, proposalId);
      // Retain audit evidence, but don't resurrect a retired baseline on a later policy revert.
      const invalidate = this.db.prepare('DELETE FROM policy_baselines WHERE project_id=? AND suite=?');
      for (const suite of previous.suites) {
        const next = recipe.suites.find((s) => s.id === suite.id);
        if (!next || signature(previous, suite) !== signature(recipe, next)) invalidate.run(p.id, suite.id);
      }
      if (
        previous.rules.some((rule) => rule.visualSelectors) &&
        visualSignature(previous) === visualSignature(recipe)
      ) {
        // An unrelated rule edit cannot waive a visual review on an unchanged snapshot.
        this.db
          .prepare('UPDATE policy_visual SET version=version+1 WHERE project_id=? AND version=?')
          .run(p.id, p.version);
      }
      this.ledger.resolveRepairs(p.id, recipe, this.check(p.id));
      return this.get(p.id);
    });
  }

  reviews(project: string, includeClosed = false): Review[] {
    return this.ledger.list(this.get(project).id, includeClosed);
  }

  retire(project: string, reviewId: string): Review {
    return this.atomic(() => this.ledger.retire(this.local(this.get(project)).id, reviewId));
  }

  /** Return only fixed text, a validated ID and counts. Never use logs, folder names or project source. */
  context(cwd: string, subsystem?: string): string {
    const p = this.resolve(cwd);
    if (!p?.trusted) return '';
    const open = this.reviews(p.id).filter((r) => !subsystem || r.subsystem === subsystem);
    if (!open.length) return '';
    const mappings = open.filter((r) => r.code === 'uncovered').length;
    return (
      'Ziportal project ' +
      p.id +
      ' has ' +
      mappings +
      ' mapping review(s) and ' +
      (open.length - mappings) +
      ' suite review(s) pending. Run ziportal rules check before verification.'
    );
  }

  plan(project: string, source: SnapshotManifest, config: PlanOptions = {}): Plan {
    return this.atomic(() => {
      const p = this.local(this.get(project));
      const manifest = validateManifest(source, this.trustedSources(p.id));
      assert(manifest.projectId === p.id, 'Snapshot belongs to another project');
      const recipe = this.policy(p.id);
      const options = normalize(recipe, config);
      const { milestone, lineage, reserved } = options;
      // A fresh full pass or an independent worker can change the required checks for
      // an identical request. Deduplicate the decision only while those inputs agree.
      const targets = new Set(options.targets.map(targetKey));
      const signatures = new Map(
        recipe.suites
          .filter((s) => automaticAt(recipe, s, milestone) || options.extra.includes(s.id))
          .map((s) => [s.id, signature(recipe, s)]),
      );
      const active = new Map<string, string>();
      const rows = this.db
        .prepare(
          `
        SELECT suite,signature,target,snapshot FROM policy_baselines
        WHERE project_id=? AND lineage=? ORDER BY suite,target,ordinal DESC
      `,
        )
        .all(p.id, lineage);
      for (const row of rows) {
        if (!targets.has(String(row.target)) || signatures.get(String(row.suite)) !== row.signature) continue;
        const key = JSON.stringify([row.suite, row.target]);
        if (!active.has(key)) active.set(key, String(row.snapshot));
      }
      const scope = [p.id, lineage, manifest.id, p.version] as const;
      const visual = !!this.db
        .prepare(
          `
        SELECT 1 FROM policy_visual WHERE project_id=? AND lineage=? AND snapshot=? AND version=?
      `,
        )
        .get(...scope);
      const requestFor = (manual: boolean) =>
        reserved && milestone === 'routine'
          ? sha256(JSON.stringify([p.id, p.version, p.trusted, manifest.id, options, [...active], manual]))
          : null;
      let request = requestFor(visual);
      if (request) {
        const row = this.db.prepare('SELECT payload FROM policy_plans WHERE request=?').get(request);
        if (row) return JSON.parse(String(row.payload)) as Plan;
      }
      const inventory = this.source(p, manifest);
      const plan: Plan = {
        id: randomUUID(),
        projectId: p.id,
        version: p.version,
        snapshotId: manifest.id,
        createdAt: this.clock(),
        milestone,
        lineage,
        ...(config.targets && { requestedTargets: config.targets }),
        ...(options.extra.length && { extra: options.extra }),
        reserved,
        manualReview: visual,
        checks: [],
        reviews: [],
        blocked: [],
        findings: findings(recipe, inventory),
      };
      const baselines = new Map<string, SnapshotManifest>();
      decide(plan, p, recipe, manifest, options, {
        readBlob: this.readBlob,
        baseline: (suite, target) => {
          const id = active.get(JSON.stringify([suite.id, targetKey(target)]));
          if (!id) return;
          if (!baselines.has(id)) baselines.set(id, this.manifest(p.id, id));
          return baselines.get(id);
        },
        assess: (issues, spend) => this.ledger.assess(plan, issues, spend),
      });
      // Passing the automated portion must not erase a required manual review on replan.
      if (reserved && plan.manualReview && !visual) {
        this.db
          .prepare('INSERT INTO policy_visual(project_id,lineage,snapshot,version) VALUES (?,?,?,?)')
          .run(...scope);
      }
      if (plan.milestone !== 'routine') request = null;
      else if (plan.manualReview !== visual) request = requestFor(plan.manualReview);
      this.db
        .prepare('INSERT INTO policy_plans(id,project_id,request,payload) VALUES (?,?,?,?)')
        .run(plan.id, p.id, request, JSON.stringify(plan));
      return plan;
    });
  }

  private lookup(project: string, planId: string) {
    const p = this.get(project);
    const row = this.db.prepare('SELECT * FROM policy_plans WHERE project_id=? AND id=?').get(p.id, planId);
    assert(row, 'Unknown plan');
    return { p, plan: JSON.parse(String(row.payload)) as Plan, row };
  }

  getPlan(project: string, planId: string): Plan {
    return this.lookup(project, planId).plan;
  }

  /**
   * Feed this boundary only committed coordinator results. Workers never write evidence directly.
   * A reused routine job may satisfy several matching plans, but its charge and baseline advance once.
   */
  record(evidence: Evidence): void {
    this.atomic(() => {
      const { p, plan, row } = this.lookup(evidence.projectId, evidence.planId);
      assert(
        p.id === evidence.projectId && plan.reserved && plan.snapshotId === evidence.snapshotId,
        'Result does not belong to this dispatch',
      );
      const key = targetKey(evidence.target);
      const check = plan.checks.find((c) => c.checkId === evidence.checkId && targetKey(c.target) === key);
      assert(check?.dispatch, 'Result was not requested');
      validateResult(evidence, check);
      const id = execution(plan, check);
      const prior = this.db
        .prepare('SELECT payload FROM policy_evidence WHERE project_id=? AND execution=?')
        .get(p.id, id);
      if (prior) {
        const accepted = JSON.parse(String(prior.payload)) as Evidence;
        assert(
          accepted.jobId === evidence.jobId &&
            accepted.passed === evidence.passed &&
            accepted.workerId === evidence.workerId &&
            observed(accepted) === observed(evidence),
          'Conflicting accepted result',
        );
        return;
      }
      this.db
        .prepare('INSERT INTO policy_evidence(project_id,execution,job_id,passed,payload) VALUES (?,?,?,?,?)')
        .run(p.id, id, evidence.jobId, Number(evidence.passed), JSON.stringify(evidence));
      this.ledger.charge(check.reviewIds, evidence.durationMs ?? 0);
      if (!evidence.passed || p.version !== plan.version) return;
      const recipe = this.policy(p.id);
      let accepted = [evidence];
      // Passing the trigger first must not make a still-failing minimum disappear on replan.
      // These are fresh jobs, so only passes from this exact plan can satisfy the group.
      if (
        plan.milestone !== 'routine' &&
        recipe.rules.some(
          (rule) => rule.minimum && plan.checks.some((c) => c.baseline && c.ruleIds.includes(rule.id)),
        )
      ) {
        if (plan.blocked.length) return;
        const passes =
          " FROM policy_evidence WHERE project_id=? AND json_extract(payload,'$.planId')=? AND passed=1";
        const count = this.db.prepare('SELECT count(*) AS n' + passes).get(p.id, plan.id);
        if (count?.n !== plan.checks.length) return;
        const rows = this.db.prepare('SELECT payload' + passes).all(p.id, plan.id);
        accepted = rows.map((item) => JSON.parse(String(item.payload)) as Evidence);
      }
      const snapshot = this.manifest(p.id, plan.snapshotId);
      // A content-addressed snapshot retains its first capture time. A genuine revert
      // can therefore have an older timestamp than the edit it replaces.
      const advance = this.db.prepare(
        `
        INSERT INTO policy_baselines(project_id,lineage,suite,signature,target,observed,snapshot,captured_at,ordinal)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project_id,lineage,suite,signature,target,observed) DO UPDATE SET
          snapshot=excluded.snapshot,captured_at=excluded.captured_at,ordinal=excluded.ordinal
        WHERE excluded.ordinal>policy_baselines.ordinal
      `,
      );
      for (const result of accepted) {
        const suite = recipe.suites.find((s) => s.id === result.checkId)!;
        advance.run(
          p.id,
          plan.lineage,
          result.checkId,
          signature(recipe, suite),
          targetKey(result.target),
          observed(result) ?? targetKey(result.target),
          snapshot.id,
          snapshot.createdAt,
          Number(row.ordinal),
        );
      }
    });
  }

  confirm(project: string, planId: string): Gate {
    return this.atomic(() => {
      const { p, plan } = this.lookup(project, planId);
      assert(
        plan.reserved && p.trusted && p.version === plan.version && plan.manualReview,
        'No current manual review to confirm',
      );
      this.db
        .prepare('UPDATE policy_plans SET confirmed_at=COALESCE(confirmed_at,?) WHERE id=?')
        .run(this.clock(), plan.id);
      return this.gate(p.id, planId);
    });
  }

  gate(project: string, planId: string): Gate {
    const { p, plan, row } = this.lookup(project, planId);
    const gate: Gate = {
      verified: false,
      manualPending: plan.manualReview && row.confirmed_at === null,
      blocked: [...plan.blocked],
      pending: [],
      failed: [],
      passed: [],
    };
    if (!plan.reserved) gate.blocked.push('Inspection only. Dispatch to verify.');
    if (!p.trusted) gate.blocked.push('Local recipe trust required.');
    if (plan.version !== p.version) gate.blocked.push('Policy changed. Replan this snapshot.');
    for (const check of plan.checks) {
      const result =
        check.dispatch && plan.reserved
          ? this.db
              .prepare('SELECT passed FROM policy_evidence WHERE project_id=? AND execution=?')
              .get(p.id, execution(plan, check))
          : undefined;
      if (!result) gate.pending.push(check);
      else if (result.passed) gate.passed.push(check);
      else gate.failed.push(check);
    }
    gate.verified =
      !gate.blocked.length && !gate.pending.length && !gate.failed.length && !gate.manualPending;
    return gate;
  }
}
