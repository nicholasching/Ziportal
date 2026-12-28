import type { Environment, Resources, Target } from '../queue/types.js';
import type { SnapshotManifest, SourcePin } from '../storage/types.js';

export type Milestone = 'routine' | 'stage' | 'release' | 'full';
export type ReadBlob = (projectId: string, snapshotId: string, digest: string) => Buffer;

export interface Project {
  id: string;
  name: string;
  version: number;
  framework: 'electron-vite' | 'electron' | 'vite' | 'node' | 'generic';
  /** Available script names are informational. Enrollment never authorizes them. */
  scripts: string[];
  checkout?: string;
  store?: string;
  trusted: boolean;
  authority: boolean;
}

export interface Bindings {
  checkout?: string;
  store?: string;
}

export interface ScriptPin {
  script: string;
  scriptDigest: string;
}

export interface Preparation {
  version: 1;
  steps?: ScriptPin[];
  cleanup?: ScriptPin[];
  arch?: string;
  desktop?: boolean;
  runtimes?: string[];
  tools?: string[];
  network?: boolean;
}

/** Reviewed phase and overall budgets, in whole seconds. */
export interface Timeouts {
  installation?: number;
  preparation?: number;
  execution?: number;
  cleanup?: number;
  overall?: number;
}

export interface Isolation {
  filesystem: 'restricted';
  installation: 'offline' | 'online';
  runtime: 'offline' | 'loopback';
}

export interface Suite {
  id: string;
  /** Exact npm script name and SHA-256 of its body. Omit only on built-in fixtures. */
  script?: string;
  scriptDigest?: string;
  preparation?: Preparation;
  timeouts?: Timeouts;
  isolation?: Isolation;
  platforms?: Target['platform'][];
  resources?: Resources;
  /** These input paths must be present in the snapshot to dispatch this suite. */
  requires?: string[];
  /** Optional suites are never part of implicit initial/full selection. */
  manualOnly?: boolean;
}

export interface Rule {
  id: string;
  /** Relative path patterns. A single star matches inside a path segment, ** spans segments. */
  paths: string[];
  checks: string[];
  /** Raise the requested gate when this rule matches a change since a passing baseline. */
  minimum?: 'stage' | 'full';
  /** Opt into the narrow color/spacing exception for these explicit CSS selectors only. */
  visualSelectors?: string[];
}

export interface Example {
  name: string;
  paths: string[];
  /** Expected suite IDs, unioned across requested targets. */
  expected: string[];
  milestone?: Milestone;
  expectedMilestone?: Milestone;
  targets?: Target[];
  css?: Record<string, { before: string; after: string }>;
}

export interface Recipe {
  /** Exact exceptions to the ambiguous source filename filter, scoped to this project's revision. */
  sourceAllowlist?: SourcePin[];
  suites: Suite[];
  rules: Rule[];
  fallback: string[];
  /** Opt in to one pinned script as a local pre-activation probe, outside verification gates. */
  smoke?: string;
  targets?: Target[];
  /** Initial and full default to every ordinary automatic suite. */
  initial?: string[];
  required?: Partial<Record<Milestone, string[]>>;
  /** Omit to retain the original broad stage and independent milestone requirements. */
  verification?: { stage: 'affected' | 'all'; releaseOnly?: string[] };
  examples: Example[];
}

export interface CatalogItem {
  id: string;
  name: string;
  version: number;
  framework: Project['framework'];
  scripts: string[];
  recipe: Recipe;
}

export type FindingCode =
  | 'uncovered'
  | 'stale-rule'
  | 'missing-script'
  | 'changed-script'
  | 'missing-input'
  | 'unreachable'
  | 'invalid-package'
  | 'unsupported-target';

export interface Finding {
  code: FindingCode;
  reason: string;
  paths: string[];
  ruleId?: string;
  checkId?: string;
  target?: Target;
}

export interface Review {
  id: string;
  projectId: string;
  subsystem: string;
  target: Target;
  code: FindingCode;
  reason: string;
  ruleId?: string;
  paths: string[];
  suggestions: string[];
  snapshots: string[];
  fallbackCount: number;
  runnerMinutes: number;
  state: 'open' | 'resolved' | 'retired';
  createdAt: number;
  updatedAt: number;
}

export interface PlanOptions {
  milestone?: Milestone;
  lineage?: string;
  targets?: Target[];
  extra?: string[];
  /** Reserve fallback allowance and allow accepted results. Omit for inspection. */
  reserve?: boolean;
}

export interface PlannedCheck {
  checkId: string;
  target: Target;
  reason: string;
  ruleIds: string[];
  paths: string[];
  baseline?: string;
  dispatch: boolean;
  resources?: Resources;
  preparation?: Preparation;
  timeouts?: Required<Omit<Timeouts, 'overall'>> & Pick<Timeouts, 'overall'>;
  isolation?: Isolation;
  missingPrerequisites?: string[];
  reviewIds: string[];
  dedupeKey?: string;
}

export interface Plan {
  /** Transient inspection data. Never treated as verification evidence. */
  overlaps?: Array<{
    planId: string;
    snapshotId: string;
    milestone: Milestone;
    sameSnapshot: boolean;
    sameThread: boolean;
    queued: number;
    running: number;
  }>;
  id: string;
  projectId: string;
  snapshotId: string;
  version: number;
  milestone: Milestone;
  /** Present only when matching rules raised the requested level. */
  requestedMilestone?: Milestone;
  requestedTargets?: Target[];
  extra?: string[];
  promotedBy?: string[];
  reused?: Array<{ checkId: string; target: Target; baseline: string }>;
  lineage: string;
  reserved: boolean;
  manualReview: boolean;
  createdAt: number;
  checks: PlannedCheck[];
  findings: Finding[];
  blocked: string[];
  reviews: Review[];
}

export interface Evidence {
  projectId: string;
  planId: string;
  snapshotId: string;
  checkId: string;
  target: Target;
  passed: boolean;
  jobId: string;
  durationMs?: number;
  /** Successful results on constrained targets require the actual worker environment. */
  environment?: Environment;
  workerId?: string;
}

export interface Gate {
  verified: boolean;
  manualPending: boolean;
  blocked: string[];
  pending: PlannedCheck[];
  failed: PlannedCheck[];
  passed: PlannedCheck[];
}

export interface Comparison {
  name: string;
  before: string[];
  after: string[];
  expected: string[];
  beforeMilestone?: Milestone;
  afterMilestone?: Milestone;
  expectedMilestone?: Milestone;
  matches: boolean;
}

export interface Proposal {
  id: string;
  projectId: string;
  baseVersion: number;
  recipe: Recipe;
  comparisons: Comparison[];
  approved: boolean;
}

export type { SnapshotManifest, Target };
