import type { DatabaseSync } from 'node:sqlite';

/** Versioned, JSON-only boundary between the coordinator and companions. Times are Unix ms. */
export const PROTOCOL_VERSION = 1;
export type Platform = 'windows' | 'macos' | 'linux';

export interface Target {
  platform: Platform | 'any';
  arch?: string;
  workerId?: string;
  desktop?: boolean;
  toolchain?: string;
  runtimes?: string[];
}

export interface Resources {
  cpu: number;
  memoryMb: number;
  exclusive?: string[];
}

/** A scheduling projection only. Never send approved commands in a lease. */
export interface Requirements {
  arch?: string;
  desktop?: boolean;
  runtimes?: string[];
  tools?: string[];
  network?: boolean;
  isolation?: boolean;
  seconds: number;
}

export interface ExecutionPhase {
  name: 'installation' | 'preparation' | 'execution' | 'cleanup';
  startedAt: number;
  limitMs: number;
}

export interface Origin {
  hostId: string;
  threadId?: string;
}

export interface Submission {
  projectId: string;
  snapshotId: string;
  checkId: string;
  target: Target;
  policyVersion?: number;
  planId?: string;
  origin?: Origin;
  /** Supply for identical routine work only. Release runs should omit this key. */
  dedupeKey?: string;
  resources?: Resources;
  /** Require dependency preparation without reusing a routine workspace. */
  clean?: boolean;
  /** Presence requires a worker that understands versioned execution policies. */
  requirements?: Requirements;
}

export type JobStatus =
  'pending' | 'running' | 'passed' | 'failed' | 'exhausted' | 'cancelled' | 'superseded';

export interface Job extends Submission {
  /** Display metadata derived from the coordinator plan, never from a submission. */
  milestone?: import('../policy/types.js').Milestone;
  /** Optional coordinator estimate for Overview. Never a reservation. */
  queueHead?: boolean;
  id: string;
  resources: Resources;
  status: JobStatus;
  supersededBy?: number;
  createdAt: number;
  updatedAt: number;
  attemptCount: number;
  maxAttempts: number;
  attemptId?: string;
  leaseUntil?: number;
  workerId?: string;
  phase?: ExecutionPhase;
}

export interface Environment {
  platform: Platform;
  arch: string;
  toolchain?: string;
  desktop?: boolean;
  runtimes?: string[];
  executionVersion?: 1;
  tools?: string[];
  network?: boolean;
  isolation?: boolean;
  maxSeconds?: number;
}

export interface Attempt {
  id: string;
  jobId: string;
  workerId: string;
  startedAt: number;
  leaseUntil: number;
  status: 'running' | 'expired' | 'interrupted' | 'completed' | 'revoked';
  endedAt?: number;
  environment: Environment;
}

export interface Outcome {
  status: 'passed' | 'failed';
  summary: string;
  diagnostics?: string;
}

export interface Lease {
  projectId: string;
  jobId: string;
  attemptId: string;
  snapshotId: string;
}

export interface Assignment extends Lease {
  checkId: string;
  policyVersion?: number;
  clean?: boolean;
  resources: Resources;
  leaseUntil: number;
  /** Use this relative duration, not the coordinator's clock, to schedule renewal. */
  leaseMs: number;
}

export interface Result extends Lease, Outcome {
  workerId: string;
  checkId: string;
  startedAt: number;
  completedAt: number;
  environment: Environment;
}

export interface QueueEvent {
  id: string;
  projectId: string;
  jobId: string;
  attemptId: string;
  snapshotId: string;
  status: 'passed' | 'failed' | 'exhausted';
  createdAt: number;
}

export type Snooze = number | 'manual' | 'plugged';

export interface Power {
  plugged?: boolean;
  percent?: number;
}

export interface WorkerSettings {
  enabled: boolean;
  snooze: Snooze | null;
  batteryCutoff: number | null;
  cpu: number | null;
  memoryMb: number | null;
  maxSeconds?: number | null;
}

export interface Capacity {
  cpu: number;
  memoryMb: number;
  limiting?: string;
}

/** Why otherwise eligible checks could not be claimed in this poll. No job or resource names. */
export type QueueWait =
  | { kind: 'memory' | 'cpu'; count: number; needed: number; available: number }
  | { kind: 'exclusive' | 'off' | 'snoozed' | 'coordinator' | 'battery' | 'power' | 'paused'; count: number };

export interface HostSample {
  cpu: number;
  load: number;
  totalMb: number;
  freeMb: number;
}

export interface TrustedCheck {
  projectId: string;
  checkId: string;
  policyVersion: number;
}

export interface Capabilities extends Environment {
  capacity: Capacity;
  /** Opaque exclusive resource digests held locally, including across coordinator identities. */
  occupied?: string[];
  /** Own attempt IDs already deducted from the advertised device budget. */
  accounted?: string[];
  power?: Power;
  /** A projection of local approvals. Unlisted non-fixture tasks never leave the coordinator. */
  trusted?: TrustedCheck[];
  unavailable?: string;
}

export interface WorkerInfo {
  id: string;
  name: string;
  pairedAt: number;
  invitationId?: string;
  revoked: boolean;
  revokedAt?: number;
  snooze: Snooze | null;
  online: boolean;
  capabilities?: Capabilities;
  lastSeen?: number;
}

export interface QueueOptions {
  now?: () => number;
  leaseMs?: number;
  maxAttempts?: number;
  offlineMs?: number;
}

export interface Credentials {
  url: string;
  workerId: string;
  deviceName: string;
  token: string;
  projectIds: string[];
  allowTailnetHttp?: boolean;
}

export type Completion = 'accepted' | 'duplicate' | 'stale';

export interface WorkerClient {
  readonly workerId: string;
  readonly projectIds: string[];
  /** A device may further restrict this pull to locally enabled projects, including none. */
  claim(
    capabilities: Capabilities,
    projectIds?: string[],
    onWaiting?: (waiting: QueueWait[]) => void,
  ): Promise<Assignment | null>;
  renew(lease: Lease & { phase?: ExecutionPhase }): Promise<boolean>;
  interrupt(lease: Lease): Promise<boolean>;
  complete(lease: Lease, outcome: Outcome): Promise<Completion>;
  request<T = unknown>(projectId: string, path: string, body?: unknown): Promise<T>;
}

export interface WorkerOptions {
  db: DatabaseSync;
  capabilities?: Partial<Environment>;
  /** Re-sample tools and connectivity on a long-lived companion. */
  environment?: () => Environment;
  trusted?: TrustedCheck[] | (() => TrustedCheck[]);
  runner?: (assignment: Assignment, signal: AbortSignal) => Promise<Outcome>;
  now?: () => number;
  power?: () => Power | Promise<Power>;
  sample?: () => HostSample;
  pollMs?: number;
  onError?: (err: Error) => void;
  onConnected?: () => void;
  /** Desktop only. Report aggregate wait reasons at the end of each batch of claims. */
  onWaiting?: (waiting: QueueWait[]) => void;
}

export interface ExtensionRequest {
  workerId: string;
  projectId: string;
  path: string;
  body: unknown;
}

export type Extension = (request: ExtensionRequest) => unknown;

export interface ServeOptions {
  host?: string;
  port?: number;
  tls?: { key: string | Buffer; cert: string | Buffer };
  allowTailnetHttp?: boolean;
  extension?: Extension;
}

export interface ServerHandle {
  url: string;
  close(): Promise<void>;
}
