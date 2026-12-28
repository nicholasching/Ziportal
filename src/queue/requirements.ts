import type { Environment, Requirements, Target } from './types.js';

/** The planner and the final claim use the same capability comparisons. */
export function missingRequirements(
  request: Requirements | undefined,
  actual: Environment,
  target?: Target,
): string[] {
  const missing: string[] = [];
  if (request && actual.executionVersion !== 1) missing.push('A worker with version 1 execution support');
  if (target && target.platform !== 'any' && target.platform !== actual.platform)
    missing.push('Platform ' + target.platform);
  for (const arch of new Set([target?.arch, request?.arch])) {
    if (arch && arch !== actual.arch) missing.push('Architecture ' + arch);
  }
  if ((request?.desktop || target?.desktop) && !actual.desktop) missing.push('An interactive desktop');
  if (target?.toolchain && target.toolchain !== actual.toolchain)
    missing.push('Toolchain ' + target.toolchain);
  for (const runtime of new Set([...(target?.runtimes ?? []), ...(request?.runtimes ?? [])])) {
    if (!actual.runtimes?.includes(runtime)) missing.push('Runtime ' + runtime);
  }
  for (const name of request?.tools ?? []) {
    if (!actual.tools?.includes(name)) missing.push('Tool ' + name);
  }
  if (request?.network && !actual.network) missing.push('A network connection');
  if (request?.isolation && !actual.isolation) missing.push('Enforced filesystem and network isolation');
  const seconds = request?.seconds ?? 900;
  if (actual.maxSeconds !== undefined && actual.maxSeconds < seconds)
    missing.push('A ' + seconds + ' s budget (device maximum ' + actual.maxSeconds + ' s)');
  return missing;
}
