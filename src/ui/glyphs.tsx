import type { CSSProperties } from 'react';
import type { CheckView, DisplayJob } from '../desktop/contract.js';
import { completed, formatDuration } from './timeline.js';
import './glyphs.css';

const delay = (index: number, step = 12) => ({ '--delay': index * step + 'ms' }) as CSSProperties;
export type Dot = DisplayJob['status'] | 'synced' | 'idle';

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
  showTitle,
}: {
  state?: 'connected' | 'offline' | 'syncing' | 'paused';
  label: string;
  showTitle?: boolean;
}) {
  return (
    <svg className={'glyph branch ' + state} viewBox="0 0 90 28" role="img" aria-label={label}>
      {showTitle && <title>{label}</title>}
      <path d="M7 21H83" className="base" />
      <path d="M7 21H15C25 21 23 7 33 7H57C67 7 65 21 75 21H83" className="route" pathLength="1" />
      <circle cx="7" cy="21" r="4.6" className="start" />
      <circle cx="36" cy="7" r="4.6" className="beat" style={delay(1, 125)} />
      <circle cx="54" cy="7" r="4.6" className="beat" style={delay(2, 125)} />
      <circle cx="83" cy="21" r="5.9" className="beat" style={delay(3, 125)} />
    </svg>
  );
}

// The two card glyphs share their frame and the outside edges of a completed status line.
const frame = '-3 0 97 26';
const start = 5;
const step = 26;
const dot = 4.3;
const result = 9;

export function Steps({
  status,
  label,
  showTitle,
}: {
  status: DisplayJob['status'];
  label: string;
  showTitle?: boolean;
}) {
  // These dots trace the job lifecycle, not the progress of an opaque npm command.
  const index = { pending: 1, cancelled: 3, superseded: 3, running: 2, exhausted: 2, passed: 3, failed: 3 }[
    status
  ];
  const error = status === 'failed' || status === 'exhausted';
  const active = status === 'pending' || status === 'running';
  const terminal = start + step * index;
  return (
    <svg className={'glyph steps ' + status} viewBox={frame} role="img" aria-label={label}>
      {showTitle && <title>{label}</title>}
      <path d={'M' + start + ' 13H' + (start + step * 3)} className="base" />
      <path d={'M' + start + ' 13H' + terminal} className="route" pathLength="1" />
      {[0, 1, 2, 3].map((i) => (
        <circle
          key={i}
          cx={start + i * step}
          cy="13"
          r={i === index ? (active ? 5.5 : result) : dot}
          className={i === index ? 'current' : i > index ? 'future' : 'past'}
          style={delay(i, 90)}
        />
      ))}
      {!active && (
        <path
          className="symbol"
          transform={'translate(' + terminal + ' 13)'}
          d={
            status === 'cancelled'
              ? 'M-4 0H4'
              : error || status === 'superseded'
                ? 'M-3-3L3 3M-3 3L3-3'
                : 'M-4 0L-1 3L4-3'
          }
        />
      )}
    </svg>
  );
}

export function Bars({ values, good = true, label }: { values: number[]; good?: boolean; label: string }) {
  const shown = values.slice(-8);
  const scale = Math.max(1, ...shown);
  const span = step * 3 + dot + result;
  const width = Math.min(14, (span - 3 * (shown.length - 1)) / shown.length);
  const stride = (span - width) / Math.max(1, shown.length - 1);
  return (
    <svg
      className="glyph bars"
      viewBox={frame}
      preserveAspectRatio="xMidYMax meet"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      {shown.map((v, i) => {
        const height = 4 + (v / scale) * 22;
        return (
          <rect
            key={i}
            x={start - dot + i * stride}
            y={26 - height}
            width={width}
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

function matchingPasses(job: DisplayJob, jobs: DisplayJob[]) {
  // The list is newest first. Preserve its tie-break for jobs started together,
  // so the highlighted last bar always belongs to this card.
  const index = jobs.findIndex((j) => j.id === job.id);
  return jobs
    .slice(Math.max(0, index))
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
    .reverse();
}

const elapsed = (job: DisplayJob) => Math.max(0, job.updatedAt - job.createdAt);

export function JobGlyph({ job, jobs, view }: { job: DisplayJob; jobs: DisplayJob[]; view: CheckView }) {
  const passes = view === 'hybrid' ? matchingPasses(job, jobs) : [];
  if (job.status === 'passed' && job.attemptCount === 1 && passes.length >= 3) {
    const times = passes.map(elapsed);
    const durations = times.map(
      (ms, index) => formatDuration(ms) + (passes[index].id === job.id ? ' (this run)' : ''),
    );
    return (
      <Bars
        values={times}
        label={`Last ${times.length} passes · queue + execution, oldest first\n${durations.join(' → ')}`}
      />
    );
  }
  if (view === 'hybrid' && completed(job) && job.attemptCount > 1 && job.status === 'passed')
    return (
      <Branch
        showTitle
        label={`Passed on retry · ${job.attemptCount} attempts\n${formatDuration(elapsed(job))} total, including queue time`}
      />
    );
  return (
    <Steps
      showTitle
      status={job.status}
      label={
        job.status === 'superseded'
          ? 'Retired · Superseded by policy v' + job.supersededBy
          : job.status === 'cancelled'
            ? 'Cancelled'
            : `Job ${job.status} · This run\nSubmitted → Queued → Running → Result`
      }
    />
  );
}
