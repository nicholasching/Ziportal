import type { Requirements } from '../queue/types.js';
import type { ScriptPin, Suite } from './types.js';

type Settings = Pick<Suite, 'preparation' | 'timeouts' | 'isolation'>;

/** Include every pinned command in execution order, even when a script is reused. */
export function suiteScripts(suite: Suite): ScriptPin[] {
  const { preparation, script, scriptDigest } = suite;
  return [
    ...(preparation?.steps ?? []),
    ...(script && scriptDigest ? [{ script, scriptDigest }] : []),
    ...(preparation?.cleanup ?? []),
  ];
}

/** Budgets in seconds. Lease renewals and activation smoke checks use independent clocks. */
export function limits({ timeouts }: Suite | Settings) {
  return {
    installation: timeouts?.installation ?? 900,
    preparation: timeouts?.preparation ?? 900,
    execution: timeouts?.execution ?? 900,
    cleanup: timeouts?.cleanup ?? 60,
    ...(timeouts?.overall !== undefined && { overall: timeouts.overall }),
  };
}

/** Project only the capabilities needed for scheduling. Commands stay in the reviewed recipe. */
export function requirements(suite: Suite | Settings): Requirements | undefined {
  const { preparation, isolation, timeouts } = suite;
  if (!preparation && !isolation && !timeouts) return;
  const budget = limits(suite);
  const seconds =
    budget.overall ??
    Math.max(
      budget.installation,
      budget.execution,
      preparation?.steps?.length ? budget.preparation : 0,
      preparation?.cleanup?.length ? budget.cleanup : 0,
    );
  return {
    seconds,
    ...(preparation?.arch && { arch: preparation.arch }),
    ...(preparation?.desktop && { desktop: true }),
    ...(preparation?.runtimes?.length && { runtimes: preparation.runtimes }),
    ...(preparation?.tools?.length && { tools: preparation.tools }),
    ...(preparation?.network && { network: true }),
    ...(isolation && { isolation: true }),
  };
}
