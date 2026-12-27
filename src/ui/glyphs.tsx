import type { CSSProperties } from 'react';
import type { DisplayJob } from '../desktop/contract.js';
import { completed, formatDuration } from './timeline.js';
import './glyphs.css';

const delay = (index: number, step = 12) => ({ '--delay': index * step + 'ms' }) as CSSProperties;
export type Dot = 'passed' | 'running' | 'pending' | 'failed' | 'exhausted' | 'synced' | 'idle';

export function Mosaic({ items, label }: { items: Dot[]; label: string }) {
  const cells = items.slice(-30);
  return (
    <svg className="glyph mosaic" viewBox="0 0 89 26" role="img" aria-label={label}>
      {Array.from({ length: 30 }, (_, index) => (
        <rect
          key={index}
          x={Math.floor(index / 3) * 9 + 0.5}
          y={(index % 3) * 9 + 0.5}
          width="7"
          height="7"
          rx="1.55"
          className={cells[index] ?? 'idle'}
          style={delay(index)}
        />
      ))}
    </svg>
  );
}

export function Branch({
  state = 'connected',
  label,
}: {
  state?: 'connected' | 'offline' | 'syncing' | 'paused';
  label: string;
}) {
  return (
    <svg className={'glyph branch ' + state} viewBox="0 0 89 26" role="img" aria-label={label}>
      <path d="M6 20H84" className="base" />
      <path d="M6 20H13C21 20 20 6 28 6H53C63 6 62 20 72 20H76" className="route" pathLength="1" />
      <circle cx="6" cy="20" r="4.3" className="start" />
      <circle cx="32" cy="6" r="4.6" className="beat" style={delay(1, 125)} />
      <circle cx="46" cy="6" r="4.6" className="beat" style={delay(2, 125)} />
      <circle cx="74" cy="20" r="5.9" className="beat" style={delay(3, 125)} />
    </svg>
  );
}

export function Steps({ status, label }: { status: DisplayJob['status']; label: string }) {
  // These dots trace the job lifecycle, not the progress of an opaque npm command.
  const index = { pending: 1, running: 2, exhausted: 2, passed: 3, failed: 3 }[status];
  const error = status === 'failed' || status === 'exhausted';
  const active = status === 'pending' || status === 'running';
  const terminal = 5 + 26 * index;
  return (
    <svg className={'glyph steps ' + status} viewBox="-3 0 97 26" role="img" aria-label={label}>
      <path d="M5 13H83" className="base" />
      <path d={'M5 13H' + terminal} className="route" pathLength="1" />
      {[0, 1, 2, 3].map((i) => (
        <circle
          key={i}
          cx={5 + i * 26}
          cy="13"
          r={i === index ? (active ? 5.5 : 9) : 4.3}
          className={i === index ? 'current' : i > index ? 'future' : 'past'}
          style={delay(i, 90)}
        />
      ))}
      {!active && (
        <path
          className="symbol"
          transform={'translate(' + terminal + ' 13)'}
          d={error ? 'M-3-3L3 3M-3 3L3-3' : 'M-4 0L-1 3L4-3'}
        />
      )}
    </svg>
  );
}

export function Bars({ values, good = true, label }: { values: number[]; good?: boolean; label: string }) {
  const shown = values.slice(-8);
  const scale = Math.max(1, ...shown);
  return (
    <svg className="glyph bars" viewBox="0 0 89 26" role="img" aria-label={label}>
      {shown.map((v, i) => {
        const height = 4 + (v / scale) * 21;
        return (
          <rect
            key={i}
            x={1 + i * (89 / shown.length)}
            y={25 - height}
            width={Math.min(13, 89 / shown.length - 3)}
            height={height}
            rx="1.8"
            className={i < shown.length - 1 ? 'prior' : good ? 'passed' : 'pending'}
            style={delay(i, 40)}
          />
        );
      })}
    </svg>
  );
}

export function history(job: DisplayJob, jobs: DisplayJob[]) {
  return jobs
    .filter(
      (j) =>
        j.status === 'passed' &&
        j.createdAt <= job.createdAt &&
        j.checkId === job.checkId &&
        j.target.platform === job.target.platform &&
        j.workerId === job.workerId &&
        j.target.arch === job.target.arch &&
        j.target.toolchain === job.target.toolchain,
    )
    .slice(0, 8)
    .reverse()
    .map((j) => Math.max(0, j.updatedAt - j.createdAt));
}

export function JobGlyph({ job, jobs }: { job: DisplayJob; jobs: DisplayJob[] }) {
  const times = history(job, jobs);
  if (job.status === 'passed' && job.attemptCount === 1 && times.length >= 3) {
    return <Bars values={times} label={'Recent elapsed times · ' + times.map(formatDuration).join(', ')} />;
  }
  if (completed(job) && job.attemptCount > 1 && job.status === 'passed')
    return <Branch label="Passed on retry" />;
  return <Steps status={job.status} label={'Job ' + job.status} />;
}
