import type { Suite } from '../policy/types.js';
import { limits } from '../policy/execution.js';

function seconds(value: number) {
  return value % 60 === 0 ? value / 60 + ' min' : value + ' s';
}
export function accessLabel({ isolation }: Pick<Suite, 'isolation'>) {
  if (!isolation) return 'Disposable workspace · Normal file and network access';
  const install = isolation.installation === 'online' ? 'Online install' : 'Offline install';
  const runtime = isolation.runtime === 'loopback' ? 'Local connections only' : 'Offline run';
  return 'Restricted files · ' + install + ' · ' + runtime;
}
export function ExecutionSummary({
  suite,
  showAccess = true,
}: {
  suite: Pick<Suite, 'preparation' | 'timeouts' | 'isolation'>;
  showAccess?: boolean;
}) {
  const { preparation: p, isolation: i } = suite;
  if (!suite.timeouts && !i && !p) return null;
  const t = limits(suite);
  const needs = [
    p?.arch,
    p?.desktop && 'desktop',
    ...(p?.runtimes ?? []),
    ...(p?.tools ?? []),
    p?.network && 'network',
  ].filter(Boolean);
  return (
    <div className="execution-summary">
      {needs.length > 0 && <small>Needs {needs.join(' · ')}</small>}
      <small>
        {[
          'Install ' + seconds(t.installation),
          p?.steps?.length && 'Prepare ' + seconds(t.preparation),
          'Run ' + seconds(t.execution),
          p?.cleanup?.length && 'Clean up ' + seconds(t.cleanup),
          t.overall && 'Overall ' + seconds(t.overall),
        ]
          .filter(Boolean)
          .join(' · ')}
      </small>
      {showAccess && <small>{accessLabel(suite)}</small>}
    </div>
  );
}
