import type { DeviceStatus, Workspace } from '../app/device-status.js';
import type { PlanCounts } from '../app/bridge.js';
import type { DeviceQueue } from './device-queue.js';
import type { Adapter, PreviewSetup } from '../preview/options.js';
import type { Milestone, Plan, Project, Proposal, Recipe, Review } from '../policy/index.js';
import type {
  Attempt,
  Capacity,
  Environment,
  Job,
  Power,
  Result,
  WorkerInfo,
  WorkerSettings,
} from '../queue/index.js';
import type {
  PreviewInstance,
  PreviewProfile,
  PreviewSession,
  Publication,
  StoreStatus,
} from '../storage/index.js';

export type CheckView = 'status' | 'hybrid';
export type Page = 'overview' | 'activity' | 'devices' | 'snapshots' | 'rules' | 'settings';
export type DisplayJob = Pick<
  Job,
  | 'id'
  | 'planId'
  | 'status'
  | 'supersededBy'
  | 'policyVersion'
  | 'queueHead'
  | 'target'
  | 'checkId'
  | 'snapshotId'
  | 'phase'
  | 'attemptCount'
  | 'updatedAt'
  | 'createdAt'
  | 'workerId'
  | 'maxAttempts'
> & { milestone?: Milestone };
export type Action =
  | {
      kind:
        | 'state'
        | 'rollback'
        | 'open-folder'
        | 'link-checkout'
        | 'open-github'
        | 'quit'
        | 'link'
        | 'add'
        | 'sample'
        | 'add-session'
        | 'refresh'
        | 'interrupt'
        | 'disconnect'
        | 'close-panel';
    }
  | { kind: 'sync'; preview?: boolean }
  | { kind: 'recover' | 'stop-sharing' | 'start-sharing' }
  | { kind: 'cancel-invite'; id: string }
  | { kind: 'select' | 'remove-project'; id: string }
  | { kind: 'trust' | 'distrust'; projectId: string; version: number }
  | { kind: 'review-commands'; version: number; proposalId?: string }
  | { kind: 'source-candidates'; version: number }
  | { kind: 'review-source'; version: number; path: string; digest: string }
  | { kind: 'manage'; page: Page | 'preview-setup' }
  | { kind: 'publish'; name: string; planId?: string }
  | { kind: 'check'; full?: boolean; milestone?: Milestone; inspected?: string; replan?: string }
  | { kind: 'inspect-plan'; milestone: Milestone; replan?: string }
  | { kind: 'cancel-job'; id: string }
  | {
      kind: 'preview-configure';
      trustScope?: string;
      session: string;
      adapter: Adapter;
      fingerprint?: string;
      incoming: boolean;
      live?: boolean;
      sandboxOnly?: boolean;
      restricted?: boolean;
      includeUntracked?: boolean;
      profilePath?: string;
    }
  | { kind: 'choose-profile' }
  | { kind: 'trace'; ids: string[] }
  | { kind: 'revoke' | 'result' | 'retire' | 'confirm' | 'remove-session'; id: string }
  | { kind: 'approve'; id: string; version: number }
  | { kind: 'device-role'; id: string; role: 'runner' | 'admin' }
  | { kind: 'propose'; recipe: Recipe; version: number }
  | { kind: 'starter'; script: string; smoke: boolean }
  | { kind: 'check-view'; view: CheckView }
  | { kind: 'rename-device'; name: string }
  | { kind: 'configure'; settings: Partial<WorkerSettings> }
  | { kind: 'invite'; source: boolean; tailnet: boolean; also?: string[] }
  | { kind: 'pair'; name: string; code: string; url: string }
  | {
      kind: 'preview';
      profile: PreviewProfile;
      session: string;
      stop: boolean;
      device?: string;
      native?: boolean;
    }
  | {
      kind: 'preferences';
      allowRemote?: boolean;
      profile?: PreviewProfile;
      session?: string;
      device?: string;
    };

export interface Invite {
  url: string;
  code: string;
  expiresAt: number;
  invitationId: string;
}
export interface ViewState {
  platform: string;
  deviceName?: string;
  projects: Project[];
  project?: Project;
  profile: PreviewProfile;
  sessions: PreviewSession[];
  previewSetup?: PreviewSetup;
  selected?: string;
  selectedDevice?: string;
  previewDevices: string[];
  shared: boolean;
  workspace?: Workspace;
  host?: DeviceStatus;
  reports: Record<string, DeviceStatus>;
  previewStatus?: { id: string; action: 'open' | 'stop'; status: string };
  active: Array<Pick<PreviewInstance, 'sessionId' | 'profile' | 'state'> & { revision?: string }>;
  runningHere: number;
  deviceQueue: DeviceQueue;
  settings: WorkerSettings;
  checkView: CheckView;
  power: Power;
  capacity: Capacity;
  runtime: { environment: Environment; issue?: string };
  jobs: DisplayJob[];
  planCounts?: PlanCounts;
  store?: StoreStatus;
  publication?: Publication;
  devices: Array<WorkerInfo & { role?: 'admin' | 'runner'; sourceAccess?: boolean }>;
  rules?: Recipe;
  reviews: Review[];
  proposals: Proposal[];
  deviceRole?: 'admin' | 'runner';
  error?: string;
  allowRemote: boolean;
  connected: boolean;
  paired: boolean;
  projectPaired: boolean;
  denied: boolean;
  workerId?: string;
  coordinator?: string;
  listening?: string;
  lastAddress?: string;
  tailnet: boolean;
  lastPlan?: {
    milestone: Milestone;
    promotedBy?: string[];
    id: string;
    snapshotId: string;
    verified: boolean;
    manualPending: boolean;
    blocked: string[];
    failed: number;
    pending: number;
  };
}
export interface Reply {
  profilePath?: string;
  inspection?: Plan;
  state: ViewState;
  candidates?: { path: string; digest: string; size: number }[];
  sourceText?: string;
  commands?: Record<string, string>;
  message?: string;
  transfer?: { changed: number; removed: number };
  invite?: Invite;
  result?: Result | null;
  attempts?: Attempt[];
}

declare global {
  interface Window {
    ziportal: {
      invoke<T extends Action>(
        action: T,
        projectId?: string,
      ): Promise<'quit' extends T['kind'] ? Reply | undefined : Reply>;
      fitPanel(height: number): void;
      listen(fn: (page: Page | 'preview-setup') => void): () => void;
    };
  }
}
