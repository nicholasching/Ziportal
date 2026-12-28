import { accessSync, constants, statSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { requirements } from '../policy/execution.js';
import type { Plan, Suite } from '../policy/types.js';
import { missingRequirements } from '../queue/requirements.js';
import type { Environment, WorkerInfo } from '../queue/types.js';
import { isFixture } from '../queue/validation.js';
import { isolationAvailable } from './isolation.js';
import type { ScriptRuntime } from './runner.js';

const knownTools = [
  'git',
  'python',
  'python3',
  'make',
  'cmake',
  'ninja',
  'cc',
  'c++',
  'clang',
  'clang++',
  'gcc',
  'g++',
  'msbuild',
  'cl',
  'xcodebuild',
  'rustc',
  'cargo',
];

/** Look up fixed names on the runner's filtered PATH. Never invoke a tool or a project command. */
function availableTools(path = '') {
  const bins = path.split(delimiter).filter(isAbsolute);
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  return knownTools.filter((name) =>
    bins.some((dir) =>
      suffixes.some((suffix) => {
        const file = join(dir, name + suffix);
        try {
          if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
          accessSync(file, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
    ),
  );
}

/** A non-loopback interface is a connectivity hint. No registry or project endpoint is contacted. */
function connected() {
  try {
    return Object.values(networkInterfaces()).some((entries) =>
      entries?.some((address) => !address.internal),
    );
  } catch {
    return false;
  }
}

export function workerEnvironment(
  runtime: ScriptRuntime,
  desktop = false,
  maxSeconds?: number | null,
): Environment {
  const { toolchain, runtimes = [] } = runtime.environment;
  const abi = toolchain?.match(/-abi-(\d+)$/)?.[1];
  return {
    ...runtime.environment,
    desktop,
    executionVersion: 1,
    runtimes: abi ? [...runtimes, 'node-abi:' + abi] : runtimes,
    tools: availableTools(runtime.path),
    network: connected(),
    isolation: isolationAvailable(() => runtime),
    ...(maxSeconds != null && { maxSeconds }),
  };
}

export function missingPrerequisites(suite: Suite, actual: Environment) {
  if (!suite.script) return [];
  const missing = missingRequirements(requirements(suite), actual);
  if (suite.platforms && !suite.platforms.includes('any') && !suite.platforms.includes(actual.platform))
    missing.push('Platform ' + suite.platforms.join(' or '));
  return missing;
}

/** A plan may outlive every heartbeat. Report the closest match without changing the stored gate. */
export function reportPrerequisites(
  plan: Plan,
  workers: WorkerInfo[],
  hostId: string,
  local: () => Environment,
  localLimit?: number | null,
) {
  let fallback: Environment | undefined;
  for (const check of plan.checks) {
    if (isFixture(check.checkId)) continue;
    const request = requirements(check);
    if (!request && localLimit == null && !workers.some((worker) => worker.capabilities?.maxSeconds))
      continue;
    const { target } = check;
    let closest: string[] | undefined;
    for (const worker of workers) {
      const env = worker.capabilities;
      if (
        !env ||
        worker.revoked ||
        !worker.online ||
        (target.workerId && target.workerId !== worker.id) ||
        (target.platform !== 'any' && target.platform !== env.platform)
      )
        continue;
      const missing = missingRequirements(request, env, target);
      if (
        env.trusted &&
        !env.unavailable &&
        !env.trusted.some(
          (c) =>
            c.projectId === plan.projectId && c.policyVersion === plan.version && c.checkId === check.checkId,
        )
      )
        missing.push('Device approval for this recipe and an available Node/npm installation');
      if (!closest || missing.length < closest.length) closest = missing;
      if (!closest.length) break;
    }
    if (!closest && (!target.workerId || target.workerId === hostId)) {
      fallback ??= local();
      if (target.platform === 'any' || target.platform === fallback.platform) {
        closest = missingRequirements(request, fallback, target);
        if (!fallback.toolchain) closest.push('An available Node/npm installation');
      }
    }
    if (!closest) closest = ['No online worker reported capabilities for this target'];
    if (closest.length) check.missingPrerequisites = closest;
  }
}
