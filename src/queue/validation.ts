import type {
  Assignment,
  Capabilities,
  Environment,
  ExecutionPhase,
  Lease,
  Outcome,
  QueueWait,
  Requirements,
  Resources,
  Snooze,
  Submission,
  Target,
} from './types.js';

export class ProtocolError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export function ensure(condition: unknown, message = 'Invalid request'): asserts condition {
  if (!condition) throw new ProtocolError(message);
}

export function deny(): never {
  throw new ProtocolError('Pairing or authorization required', 403);
}

export function retired(): never {
  throw new ProtocolError('This project is no longer tracked by the coordinator.', 410);
}

export function identifier(value: unknown, field = 'identifier'): string {
  ensure(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,255}$/.test(value), `Invalid ${field}`);
  return value;
}

export function identifiers(values: unknown, field: string, limit = 256): string[] {
  ensure(Array.isArray(values) && values.length <= limit, `Invalid ${field}`);
  return [...new Set(values.map((v) => identifier(v, field)))].sort();
}

export function positive(n: unknown, field: string, min = 1): number {
  ensure(Number.isSafeInteger(n) && (n as number) >= min, `Invalid ${field}`);
  return n as number;
}

export function seconds(value: unknown): number {
  const limit = positive(value, 'time limit');
  ensure(limit <= 86_400, 'Time limits cannot exceed 86400 seconds');
  return limit;
}

export function tools(value: unknown) {
  ensure(Array.isArray(value) && value.length <= 256, 'Invalid tools');
  for (const name of value) {
    ensure(typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(name), 'Invalid tool name');
  }
  return [...new Set<string>(value)].sort();
}

function features(value: Requirements | Environment) {
  ensure(value.network === undefined || typeof value.network === 'boolean', 'Invalid network capability');
  ensure(
    value.isolation === undefined || typeof value.isolation === 'boolean',
    'Invalid isolation capability',
  );
  return {
    ...(value.network !== undefined && { network: value.network }),
    ...(value.isolation !== undefined && { isolation: value.isolation }),
    ...(value.tools !== undefined && { tools: tools(value.tools) }),
  };
}

function requirements(value: Requirements): Requirements {
  object(value);
  ensure(value.desktop === undefined || typeof value.desktop === 'boolean', 'Invalid desktop requirement');
  return {
    ...features(value),
    ...(value.desktop !== undefined && { desktop: value.desktop }),
    ...(value.arch !== undefined && { arch: identifier(value.arch, 'architecture') }),
    ...(value.runtimes !== undefined && { runtimes: identifiers(value.runtimes, 'runtimes') }),
    seconds: seconds(value.seconds),
  };
}

export function phase(value: ExecutionPhase): ExecutionPhase {
  object(value);
  ensure(['installation', 'preparation', 'execution', 'cleanup'].includes(value.name), 'Invalid phase');
  const limitMs = positive(value.limitMs, 'phase limit');
  ensure(limitMs <= 86_400_000, 'Invalid phase limit');
  return { name: value.name, startedAt: positive(value.startedAt, 'phase start', 0), limitMs };
}

export function object(value: unknown): Record<string, unknown> {
  ensure(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function label(value: unknown, field: string): string {
  ensure(
    typeof value === 'string' &&
      value.trim().length &&
      value.length <= 120 &&
      !/[\u0000-\u001f\u007f]/.test(value),
    `Invalid ${field}`,
  );
  return value.trim();
}

export function snoozeValue(value: Snooze): Snooze {
  return value === 'manual' || value === 'plugged' ? value : positive(value, 'snooze expiry');
}

export function queueWaits(value: unknown): QueueWait[] {
  ensure(Array.isArray(value) && value.length <= 4, 'Invalid queue summary');
  const kinds = new Set<string>();
  return value.map((entry): QueueWait => {
    const item = object(entry);
    const { kind } = item;
    ensure(typeof kind === 'string' && !kinds.has(kind), 'Invalid queue reason');
    kinds.add(kind);
    const count = positive(item.count, 'queue count');
    ensure(count <= 2_147_483_647, 'Invalid queue count');
    switch (kind) {
      case 'memory':
      case 'cpu': {
        const needed = positive(item.needed, 'required capacity');
        const available = positive(item.available, 'remaining capacity', 0);
        ensure(available < needed, 'Invalid capacity shortfall');
        return { kind, count, needed, available };
      }
      case 'exclusive':
      case 'off':
      case 'snoozed':
      case 'battery':
      case 'power':
      case 'coordinator':
      case 'paused':
        return { kind, count };
      default:
        throw new ProtocolError('Invalid queue reason');
    }
  });
}

function target(value: Target): Target {
  object(value);
  ensure(['any', 'windows', 'macos', 'linux'].includes(value.platform), 'Invalid target platform');
  ensure(value.desktop === undefined || typeof value.desktop === 'boolean', 'Invalid desktop requirement');
  return {
    platform: value.platform,
    arch: value.arch === undefined ? undefined : identifier(value.arch, 'architecture'),
    workerId: value.workerId === undefined ? undefined : identifier(value.workerId, 'worker'),
    toolchain: value.toolchain === undefined ? undefined : identifier(value.toolchain, 'toolchain'),
    runtimes: value.runtimes === undefined ? undefined : identifiers(value.runtimes, 'runtimes'),
    desktop: value.desktop,
  };
}

export function isFixture(checkId: string): boolean {
  return checkId === 'fixture.pass' || checkId === 'fixture.fail';
}

function resources(value: Resources | undefined, checkId: string): Resources {
  if (value === undefined) {
    return isFixture(checkId) ? { cpu: 1, memoryMb: 64 } : { cpu: 2, memoryMb: 2048 };
  }
  object(value);
  return {
    cpu: positive(value.cpu, 'CPU units'),
    memoryMb: positive(value.memoryMb, 'memory'),
    exclusive:
      value.exclusive === undefined ? undefined : identifiers(value.exclusive, 'exclusive resources'),
  };
}

export function submission(input: Submission): Submission & { resources: Resources } {
  object(input);
  ensure(input.clean === undefined || typeof input.clean === 'boolean', 'Invalid clean run flag');
  const checkId = identifier(input.checkId, 'check');
  ensure(!isFixture(checkId) || input.requirements === undefined, 'Unexpected fixture prerequisites');
  const policyVersion =
    input.policyVersion === undefined ? undefined : positive(input.policyVersion, 'policy version');
  ensure(isFixture(checkId) || policyVersion !== undefined, 'Custom checks require a policy version');
  if (input.dedupeKey !== undefined) {
    ensure(
      typeof input.dedupeKey === 'string' && input.dedupeKey.length && input.dedupeKey.length <= 512,
      'Invalid deduplication key',
    );
  }
  if (input.origin !== undefined) {
    object(input.origin);
    identifier(input.origin.hostId, 'host');
    if (input.origin.threadId !== undefined) {
      ensure(
        typeof input.origin.threadId === 'string' &&
          /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(input.origin.threadId),
        'Invalid thread ID',
      );
    }
  }
  return {
    projectId: identifier(input.projectId, 'project'),
    snapshotId: identifier(input.snapshotId, 'snapshot'),
    checkId,
    target: target(input.target),
    policyVersion,
    planId: input.planId === undefined ? undefined : identifier(input.planId, 'plan'),
    origin: input.origin && { hostId: input.origin.hostId, threadId: input.origin.threadId },
    dedupeKey: input.dedupeKey,
    clean: input.clean,
    resources: resources(input.resources, checkId),
    ...(input.requirements !== undefined && { requirements: requirements(input.requirements) }),
  };
}

export function environment(input: Environment): Environment {
  object(input);
  const t = target(input);
  ensure(t.platform !== 'any', 'Missing worker platform');
  ensure(input.executionVersion === undefined || input.executionVersion === 1, 'Invalid execution version');
  return {
    platform: t.platform,
    arch: identifier(t.arch, 'architecture'),
    desktop: t.desktop,
    toolchain: t.toolchain,
    runtimes: t.runtimes,
    ...features(input),
    ...(input.executionVersion !== undefined && { executionVersion: input.executionVersion }),
    ...(input.maxSeconds !== undefined && { maxSeconds: seconds(input.maxSeconds) }),
  };
}

export function capabilities(input: Capabilities): Capabilities {
  const observed = environment(input);
  object(input.capacity);
  if (input.power !== undefined) {
    object(input.power);
    ensure(
      input.power.plugged === undefined || typeof input.power.plugged === 'boolean',
      'Invalid power state',
    );
    ensure(
      input.power.percent === undefined || positive(input.power.percent, 'battery percentage', 0) <= 100,
    );
  }
  ensure(input.trusted === undefined || (Array.isArray(input.trusted) && input.trusted.length <= 2048));
  return {
    ...observed,
    capacity: {
      cpu: positive(input.capacity.cpu, 'CPU capacity', 0),
      memoryMb: positive(input.capacity.memoryMb, 'memory capacity', 0),
      limiting:
        input.capacity.limiting === undefined ? undefined : label(input.capacity.limiting, 'capacity limit'),
    },
    occupied: input.occupied === undefined ? undefined : identifiers(input.occupied, 'busy resources', 4096),
    accounted:
      input.accounted === undefined ? undefined : identifiers(input.accounted, 'active attempts', 4096),
    power: input.power && { plugged: input.power.plugged, percent: input.power.percent },
    unavailable: input.unavailable === undefined ? undefined : label(input.unavailable, 'availability'),
    trusted: input.trusted?.map((item) => {
      object(item);
      return {
        projectId: identifier(item.projectId, 'project'),
        checkId: identifier(item.checkId, 'check'),
        policyVersion: positive(item.policyVersion, 'policy version'),
      };
    }),
  };
}

export function lease(input: Lease): Lease {
  object(input);
  return {
    projectId: identifier(input.projectId, 'project'),
    jobId: identifier(input.jobId, 'job'),
    snapshotId: identifier(input.snapshotId, 'snapshot'),
    attemptId: identifier(input.attemptId, 'attempt'),
  };
}

export function assignment(input: Assignment): Assignment {
  const ref = lease(input);
  ensure(input.clean === undefined || typeof input.clean === 'boolean', 'Invalid clean run flag');
  const checkId = identifier(input.checkId, 'check');
  const policyVersion =
    input.policyVersion === undefined ? undefined : positive(input.policyVersion, 'policy version');
  ensure(isFixture(checkId) || policyVersion !== undefined, 'Custom checks require a policy version');
  return {
    ...ref,
    checkId,
    policyVersion,
    clean: input.clean,
    resources: resources(input.resources, checkId),
    leaseUntil: positive(input.leaseUntil, 'lease expiry'),
    leaseMs: positive(input.leaseMs, 'lease duration'),
  };
}

export function outcome(input: Outcome): Outcome {
  object(input);
  ensure(input.status === 'passed' || input.status === 'failed', 'Invalid result');
  ensure(
    typeof input.summary === 'string' && input.summary.length > 0 && input.summary.length <= 2048,
    'Invalid result summary',
  );
  ensure(
    input.diagnostics === undefined ||
      (typeof input.diagnostics === 'string' && input.diagnostics.length <= 65536),
    'Invalid result diagnostics',
  );
  return { status: input.status, summary: input.summary, diagnostics: input.diagnostics };
}
