import { identifier } from '../queue/validation.js';
import { sha256 } from '../storage/manifest.js';
import { limits } from './execution.js';
import { pinnedBytes } from './inventory.js';
import {
  assert,
  automaticAt,
  milestones,
  objectKeys,
  sorted,
  supports,
  targetKey,
  targetsFor,
} from './recipe.js';
import { changedPaths, matches, select, verification, type Selection } from './rules.js';
import type {
  Finding,
  Plan,
  PlannedCheck,
  PlanOptions,
  Project,
  ReadBlob,
  Recipe,
  Review,
  SnapshotManifest,
  Suite,
  Target,
} from './types.js';

export interface Issue extends Finding {
  subsystem: string;
  target: Target;
  suggestions: string[];
}

export interface DecisionContext {
  baseline(suite: Suite, target: Target): SnapshotManifest | undefined;
  assess(issues: Issue[], spend: boolean): { reviews: Review[]; permitted: boolean };
  readBlob?: ReadBlob;
}

export function normalize(recipe: Recipe, options: PlanOptions) {
  objectKeys(options, ['lineage', 'milestone', 'targets', 'extra', 'reserve']);
  const milestone = options.milestone ?? 'routine';
  assert(milestones.includes(milestone), 'Invalid milestone');
  const lineage = identifier(options.lineage ?? 'default', 'source lineage');
  const targets = targetsFor(recipe, options.targets);
  const reserved = options.reserve ?? false;
  assert(typeof reserved === 'boolean', 'Invalid reservation');
  assert(
    !options.extra || (Array.isArray(options.extra) && options.extra.length <= 256),
    'Invalid extra suites',
  );
  const extra = sorted(options.extra ?? []);
  assert(
    extra.every((id) => recipe.suites.some((s) => s.id === id)),
    'Unapproved extra check',
  );
  return { milestone, lineage, targets, extra, reserved };
}

/** Rule order and JSON property order have no effect on the union of required checks. */
function normalizedRules(recipe: Recipe, suiteId?: string) {
  return recipe.rules
    .filter((rule) => (suiteId ? rule.checks.includes(suiteId) : !!rule.visualSelectors))
    .map((rule) => ({
      id: rule.id,
      paths: sorted(rule.paths),
      checks: suiteId ? [suiteId] : undefined,
      visualSelectors: rule.visualSelectors && sorted(rule.visualSelectors),
      minimum: suiteId ? rule.minimum : undefined,
    }))
    .sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
}

export function visualSignature(recipe: Recipe): string {
  return sha256(JSON.stringify(normalizedRules(recipe)));
}

/** Only evidence affected by a recipe change loses compatibility. Gaps are independent of policy version. */
export function signature(recipe: Recipe, suite: Suite): string {
  const { resources, preparation, isolation } = suite;
  const definition = {
    id: suite.id,
    script: suite.script,
    scriptDigest: suite.scriptDigest,
    preparation: preparation && {
      version: preparation.version,
      steps: preparation.steps?.map(({ script, scriptDigest }) => [script, scriptDigest]) ?? [],
      cleanup: preparation.cleanup?.map(({ script, scriptDigest }) => [script, scriptDigest]) ?? [],
      arch: preparation.arch,
      desktop: preparation.desktop || undefined,
      runtimes: sorted(preparation.runtimes ?? []),
      tools: sorted(preparation.tools ?? []),
      network: preparation.network || undefined,
    },
    timeouts: suite.timeouts && limits(suite),
    isolation: isolation && [isolation.filesystem, isolation.installation, isolation.runtime],
    platforms: suite.platforms && !suite.platforms.includes('any') ? sorted(suite.platforms) : undefined,
    resources: resources && {
      cpu: resources.cpu,
      memoryMb: resources.memoryMb,
      exclusive: resources.exclusive?.length ? sorted(resources.exclusive) : undefined,
    },
    requires: suite.requires?.length ? sorted(suite.requires) : undefined,
    sourceAllowlist: recipe.sourceAllowlist?.length
      ? sorted(recipe.sourceAllowlist.map(({ path, digest }) => path + ':' + digest))
      : undefined,
    manualOnly: suite.manualOnly || undefined,
    releaseOnly: recipe.verification?.releaseOnly?.includes(suite.id) || undefined,
  };
  return sha256(
    JSON.stringify([
      definition,
      normalizedRules(recipe, suite.id),
      recipe.fallback.includes(suite.id),
      recipe.initial && !recipe.initial.includes(suite.id) ? false : undefined,
      milestones.map((m) => recipe.required?.[m]?.includes(suite.id) || undefined),
    ]),
  );
}

function subsystem(path: string): string {
  const folders = path.split('/').slice(0, -1);
  if (!folders.length) return '.';
  const depth = ['main', 'renderer', 'preload'].includes(folders[1]) ? 3 : 2;
  return folders.slice(0, depth).join('/');
}

function classify(
  project: Project,
  recipe: Recipe,
  manifest: SnapshotManifest,
  baseline?: SnapshotManifest,
  read?: ReadBlob,
) {
  const paths = changedPaths(manifest, baseline);
  const selection = select(recipe, paths, (path) => {
    if (!baseline || baseline.executable.includes(path) || manifest.executable.includes(path)) return;
    const a = pinnedBytes(project, baseline, path, read),
      b = pinnedBytes(project, manifest, path, read);
    if (a && b) return { before: a.toString('utf8'), after: b.toString('utf8') };
  });
  return { selection, paths, baseline };
}

interface Candidate {
  suite: Suite;
  selection: Selection;
  paths: string[];
  baseline?: SnapshotManifest;
  reasons: string[];
  unavailable?: string;
}

function issuesForPaths(
  candidates: Candidate[],
  target: Target,
  manifest: SnapshotManifest,
  findings: Finding[],
  suggestions: string[],
): Issue[] {
  const groups = new Map<string, Issue>();
  const seen = new Set<string>();
  const stale = findings.filter((f) => f.code === 'stale-rule');
  for (const { selection, baseline } of candidates) {
    let removed: string[] | undefined;
    for (const path of selection.uncovered) {
      if (seen.has(path)) continue;
      seen.add(path);
      const key = subsystem(path);
      let issue = groups.get(key);
      if (!issue) {
        // A pre-existing stale rule alone says nothing about this change. Only
        // associate a move when a removed predecessor points to one old rule.
        if (!removed && baseline && stale.length) {
          removed = Object.keys(baseline.files).filter((p) => !Object.hasOwn(manifest.files, p));
        }
        const name = path.split('/').at(-1);
        const old = stale.filter(
          (f) =>
            baseline &&
            Object.hasOwn(manifest.files, path) &&
            removed?.some(
              (p) =>
                (baseline.files[p] === manifest.files[path] || p.split('/').at(-1) === name) &&
                f.paths.some((pattern) => matches(pattern, p)),
            ),
        );
        const ruleId = old.length === 1 ? old[0].ruleId : undefined;
        issue = {
          subsystem: key,
          target,
          suggestions,
          code: 'uncovered',
          paths: [],
          reason: 'Changed files lack a trusted rule.',
          ...(ruleId && { ruleId }),
        };
        groups.set(key, issue);
      }
      issue.paths.push(path);
    }
  }
  return [...groups.values()];
}

export function decide(
  plan: Plan,
  project: Project,
  recipe: Recipe,
  manifest: SnapshotManifest,
  options: ReturnType<typeof normalize>,
  context: DecisionContext,
): Plan {
  const { milestone: requested, extra, targets } = options;
  const selectionCache = new Map<string, ReturnType<typeof classify>>();
  const triggers = new Set<string>();
  // Rules cannot promote a request to release.
  const automatic = new Set(recipe.suites.filter((s) => automaticAt(recipe, s, requested)).map((s) => s.id));
  // Resolve one level for the whole plan before selecting checks on any target. A change
  // relative to another suite's older baseline is not evidence this rule still needs a run.
  const groups = targets.map((target) => {
    const candidates: Candidate[] = [];
    for (const suite of recipe.suites) {
      if (!supports(suite, target) || (!automatic.has(suite.id) && !extra.includes(suite.id))) continue;
      const baseline = context.baseline(suite, target);
      const key = baseline?.id ?? '';
      if (!selectionCache.has(key)) {
        selectionCache.set(key, classify(project, recipe, manifest, baseline, context.readBlob));
      }
      const result = selectionCache.get(key)!;
      if (baseline)
        for (const match of result.selection.matched.get(suite.id) ?? []) triggers.add(match.ruleId);
      candidates.push({ suite, ...result, reasons: [] });
    }
    return { target, candidates };
  });
  const { milestone, promotedBy, broad, required } = verification(recipe, requested, triggers);
  if (promotedBy.length) {
    plan.requestedMilestone = requested;
    plan.promotedBy = promotedBy;
    plan.milestone = milestone;
  }
  const blocked = new Set<string>();
  const reviews = new Map<string, Review>();
  const demanded = new Set([...required, ...extra, ...(recipe.initial ?? [])]);
  let covered = false;
  for (const { target, candidates } of groups) {
    for (const candidate of candidates) {
      const { suite, baseline, selection, paths, reasons } = candidate;
      for (const checkId of selection.matched.keys()) demanded.add(checkId);
      if (selection.visual.length) plan.manualReview = true;
      if (manifest.id === baseline?.id && automatic.has(suite.id)) covered = true;
      if (broad && automatic.has(suite.id)) reasons.push('Required for ' + milestone);
      // An exact pass already satisfies the routine requirement. Milestones always run afresh.
      if (required.has(suite.id) && (milestone !== 'routine' || baseline?.id !== manifest.id))
        reasons.push('Required by policy');
      if (extra.includes(suite.id)) reasons.push('Explicitly requested');
      if (automatic.has(suite.id) && !baseline && (!recipe.initial || recipe.initial.includes(suite.id))) {
        reasons.push('No compatible passing baseline');
      }
      if (selection.configuration.length && automatic.has(suite.id))
        reasons.push('Toolchain or test configuration changed');
      if (selection.matched.has(suite.id)) reasons.push('Matched policy rule');
      if (suite.requires?.some((path) => paths.includes(path))) reasons.push('Required input changed');
      const failures = plan.findings.filter(
        (f) =>
          f.checkId === suite.id && ['changed-script', 'missing-script', 'missing-input'].includes(f.code),
      );
      const unavailable = failures.length
        ? failures.map((f) => f.reason).join(' ')
        : suite.script && !project.trusted
          ? 'Local recipe trust required.'
          : undefined;
      candidate.unavailable = unavailable;
      if (failures.length) {
        const issue: Issue = {
          ...failures[0],
          subsystem: 'suite/' + suite.id,
          suggestions: [suite.id],
          target,
          paths: sorted(failures.flatMap((f) => f.paths)),
          reason: unavailable!,
        };
        for (const item of context.assess([issue], false).reviews) reviews.set(item.id, item);
      }
    }
    if (!candidates.length) {
      blocked.add('No approved check is available for ' + target.platform + '.');
      continue;
    }
    const fallback = candidates.filter((c) => recipe.fallback.includes(c.suite.id));
    const issues = issuesForPaths(
      fallback.length ? fallback : candidates,
      target,
      manifest,
      plan.findings,
      fallback.map((c) => c.suite.id),
    );
    // Even a partial automatic fallback spends time. A blocked sibling must not
    // cause the runnable portion to be silently dispatched again on every edit.
    const { reviews: gaps, permitted } = context.assess(
      issues,
      fallback.some((c) => !c.reasons.length && !c.unavailable),
    );
    for (const item of gaps) reviews.set(item.id, item);
    if (issues.length && !fallback.length) blocked.add('No trusted fallback for ' + target.platform + '.');
    const affectedPaths = sorted(issues.flatMap((i) => i.paths));
    for (const { suite, selection, baseline, paths, reasons, unavailable } of candidates) {
      const optionalFallback = !reasons.length && issues.length > 0 && recipe.fallback.includes(suite.id);
      if (optionalFallback) reasons.push('Unclassified changes require wider verification');
      if (!reasons.length) {
        if (baseline && !unavailable)
          (plan.reused ??= []).push({ checkId: suite.id, target, baseline: baseline.id });
        continue;
      }
      const ruleMatches = selection.matched.get(suite.id) ?? [];
      let dispatch = true;
      if (unavailable) {
        blocked.add(suite.id + ' — ' + unavailable);
        dispatch = false;
      }
      if (optionalFallback && !permitted) {
        blocked.add('Rule review needed');
        dispatch = false;
      }
      const check: PlannedCheck = {
        checkId: suite.id,
        target,
        reason: reasons.join('. ') + '.',
        ruleIds: sorted(ruleMatches.map((m) => m.ruleId)),
        paths: optionalFallback ? affectedPaths : paths,
        dispatch,
        reviewIds: optionalFallback ? gaps.map((g) => g.id) : [],
      };
      if (suite.resources) check.resources = suite.resources;
      if (suite.preparation) check.preparation = suite.preparation;
      if (suite.isolation) check.isolation = suite.isolation;
      if (suite.preparation || suite.timeouts || suite.isolation) check.timeouts = limits(suite);
      if (baseline) check.baseline = baseline.id;
      if (milestone === 'routine')
        check.dedupeKey = sha256(
          JSON.stringify([
            plan.projectId,
            plan.snapshotId,
            plan.lineage,
            plan.version,
            suite.id,
            targetKey(target),
          ]),
        );
      plan.checks.push(check);
    }
  }
  for (const checkId of demanded) {
    const suite = recipe.suites.find((s) => s.id === checkId)!;
    if (targets.some((target) => supports(suite, target))) continue;
    const reason = 'No compatible target for ' + checkId + '.';
    blocked.add(reason);
    plan.findings.push({ code: 'unsupported-target', reason, checkId, paths: [] });
  }
  if (!plan.checks.length && !covered && !plan.manualReview)
    blocked.add('No matching verification evidence.');
  plan.reviews = [...reviews.values()];
  plan.blocked = sorted(blocked);
  return plan;
}
