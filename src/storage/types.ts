export interface SourcePin {
  path: string;
  digest: string;
}

export interface SnapshotManifest {
  id: string;
  projectId: string;
  /** Relative POSIX source paths mapped to lowercase SHA-256 digests. */
  files: Record<string, string>;
  executable: string[];
  createdAt: number;
}

export interface CaptureOptions {
  /** Limit the snapshot to these relative paths or directories (including untracked files). */
  include?: readonly string[];
  /** Additional relative paths or directories to skip. Built-in exclusions always apply. */
  exclude?: readonly string[];
  /** Explicit opt-in when adding new untracked files alongside tracked ones. */
  includeUntracked?: boolean;
}

export interface Publication {
  projectId: string;
  snapshotId: string;
  name: string;
  publishedAt: number;
  verified: boolean;
}

export interface StoreStatus {
  projectId: string;
  destination: string;
  snapshotId?: string;
  previousId?: string;
  updatedAt?: number;
  recoveryPending: boolean;
}

export interface SyncResult extends StoreStatus {
  snapshotId: string;
  changedFiles: number;
  removedFiles: number;
  /** Logical bytes of changed source. Excludes dependencies and copy-on-write overhead. */
  writtenBytes: number;
  prepared: boolean;
}

export interface Workspace {
  path: string;
  profile: string;
  dispose(): void;
}

export interface Stage {
  path: string;
  profile: string;
  manifest: SnapshotManifest;
}

type Awaitable<T> = T | Promise<T>;

export interface SyncOptions {
  /** Additional compiler, runtime or package manager fingerprint. */
  toolchain?: string;
  /** Prepare dependencies inside the stage, typically with a trusted, pinned installer. */
  prepare?(stage: Stage): Awaitable<void>;
  /** Check the staged source against a disposable profile before activation. */
  smoke?(stage: Stage): Awaitable<void>;
  /** Local authority on whether this destination is currently in use. */
  isRunning?(destination: string): Awaitable<boolean>;
  /** Refuse incompatible source or migrations by throwing. */
  validate?(next: SnapshotManifest, previous?: SnapshotManifest): Awaitable<void>;
}

export type PreviewProfile = 'default' | 'sandbox';

export interface SessionInput {
  projectId: string;
  hostId: string;
  checkout: string;
  configuration?: string;
  name?: string;
}

export interface PreviewSession {
  id: string;
  projectId: string;
  hostId: string;
  configuration: string;
  /** Optional capabilities from a coordinator. No local bindings or commands. */
  primary?: boolean;
  live?: boolean;
  web?: boolean;
  name: string;
  /** Present only on the source host. Strip with publicSession before transport. */
  checkout?: string;
}

export interface PreviewInstance {
  id: string;
  projectId: string;
  sessionId: string;
  hostId: string;
  profile: PreviewProfile;
  profilePath: string;
  startedAt: number;
  state: 'starting' | 'running' | 'stopping';
  /** Private adapter-owned lifecycle capability. Never transmit to another device. */
  receipt?: string;
}

export interface PreviewRequest extends PreviewInstance {
  native?: boolean;
  incoming?: boolean;
  expiresAt?: number;
  session: PreviewSession;
}

export interface PreviewOptions {
  native?: boolean;
  incoming?: boolean;
  defaultProfile?: string;
  /** Absolute expiry in epoch milliseconds, for remote launch requests. */
  expiresAt?: number;
}

export interface PreviewAdapter {
  supportsSandbox: boolean;
  /** Verify project trust, selected source, shell/preload compatibility and profile availability. */
  validate(request: PreviewRequest): Awaitable<void>;
  /** Start the preview and return an opaque capability to control only this instance. */
  start(request: PreviewRequest): Awaitable<string>;
  stop(instance: PreviewInstance): Awaitable<void>;
  focus?(instance: PreviewInstance): Awaitable<void>;
  /** Return false only when it is certain that this instance has exited. */
  isRunning?(instance: PreviewInstance): Awaitable<boolean>;
}
