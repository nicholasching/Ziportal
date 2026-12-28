import type { Suite } from '../policy/types.js';
import { limits } from '../policy/execution.js';

function seconds(value: number) {
  return value % 60 === 0 ? value / 60 + ' min' : value + ' s';
}
export function ExecutionSummary({
  suite,
}: {
  suite: Pick<Suite, 'preparation' | 'timeouts' | 'isolation'>;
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
      <small>
        {i
          ? 'Restricted files · Install ' + i.installation + ' · Other phases ' + i.runtime
          : 'Disposable workspace · Normal account and network access'}
      </small>
    </div>
  );
}
