import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock3,
  CornerDownRight,
  GitFork,
  Layers3,
  Laptop,
  LoaderCircle,
  Monitor,
  RotateCcw,
  Server,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { ViewState } from '../desktop/contract.js';
import type { Attempt } from '../queue/types.js';
import { CheckReveal, useCheckHistory } from './check-history.js';
import { completed, connectors, formatDuration as duration, groupJobs, timeline } from './timeline.js';
import './swimlanes.css';

const platform = { windows: 'Windows', macos: 'macOS', linux: 'Linux', any: 'Any device' };
const labels = {
  pending: 'Waiting',
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  exhausted: 'Interrupted',
  expired: 'Expired',
  revoked: 'Revoked',
  interrupted: 'Interrupted',
  completed: 'Completed',
};
const percent = (n: number) => n + '%';
function count(value: number, singular: string) {
  return value + ' ' + singular + (value === 1 ? '' : 's');
}

interface Props {
  s: ViewState;
  focus?: string;
  inspect: (id: string) => void;
}

export function RunCard({ s, focus, inspect }: Props) {
  const [open, setOpen] = useState(true);
  const [now, setNow] = useState(Date.now);
  const group = groupJobs(s.jobs, focus);
  const projectId = s.project?.id;
  const offline = !s.project?.authority && (!s.projectPaired || !s.connected);
  const key = group.map((j) => [j.id, j.status, j.attemptCount, j.updatedAt].join(':')).join('/');
  const {
    data: trace,
    pending,
    retry,
  } = useCheckHistory<{
    jobs: typeof group;
    attempts: Attempt[];
    error?: string;
  }>(
    offline || !projectId ? undefined : key,
    async () => {
      const { attempts } = await window.ziportal.invoke(
        { kind: 'trace', ids: group.map((j) => j.id) },
        projectId,
      );
      return { jobs: group, attempts: attempts ?? [] };
    },
    { jobs: group, attempts: [], error: 'Timing unavailable' },
    open,
  );
  // Switch the heading, totals and chart together once the selected group is ready.
  const jobs = open && trace ? trace.jobs : group;
  const latest = jobs.at(-1);
  const active = jobs.some((j) => !completed(j));
  useEffect(() => {
    if (!open || !active || offline) return;
    // Only the text needs a periodic React render. Lane geometry has its own frame clock.
    setNow(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [active, offline, open]);
  if (!latest) return null;
  const run = timeline(jobs, trace?.attempts ?? [], offline ? 0 : now);
  const { progress, complete, waiting, errors, elapsed, retries, devices } = run;
  const title = latest.planId ? 'Verification plan' : 'Snapshot checks';
  const snapshot = latest.snapshotId.slice(0, 8);
  const running = jobs.length - complete - waiting;
  const summary = [
    running && running + ' running',
    waiting && waiting + ' waiting',
    complete - errors && complete - errors + ' passed',
    errors && count(errors, 'issue'),
  ]
    .filter(Boolean)
    .join(' · ');
  const id = 'swimlanes-' + latest.id;
  const outcomes = jobs.filter(completed);
  const passed = outcomes.length - errors;
  return (
    <section className={'run-card card ' + (open ? 'expanded' : '')}>
      <button className="run-head" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={id}>
        <span className="run-mark">
          <GitFork />
        </span>
        <span className="grow clip">
          <strong>
            {title} <code>{snapshot}</code>
          </strong>
          <span className="subline">{summary}</span>
        </span>
        <span className="meter-stat" aria-label={progress + '% finished'}>
          <span className="mini-meter">
            <i className="good" style={{ width: percent((100 * passed) / jobs.length) }} />
            <i className="bad" style={{ width: percent((100 * errors) / jobs.length) }} />
          </span>
          <span>
            {complete}/{jobs.length}
          </span>
        </span>
        <ChevronDown />
      </button>
      <div id={id} className="run-unfold" aria-hidden={!open} inert={!open}>
        <div className="run-inner" aria-busy={pending}>
          {offline ? (
            <div className="run-fallback">Offline · showing the last known status</div>
          ) : (
            <CheckReveal value={trace}>
              {(shown) =>
                shown.error ? (
                  <div className="run-fallback">
                    {shown.error}
                    <button className="text" aria-disabled={pending} onClick={pending ? undefined : retry}>
                      Retry
                    </button>
                  </div>
                ) : (
                  <LaneChart
                    key={shown.jobs.at(-1)?.id}
                    open={open}
                    run={shown === trace ? run : timeline(shown.jobs, shown.attempts, now)}
                    s={s}
                    inspect={inspect}
                  />
                )
              }
            </CheckReveal>
          )}
          <div className="run-stats">
            <span>
              <Clock3 />
              Elapsed <b>{duration(elapsed)}</b>
            </span>
            <span>
              <Layers3 />
              Checks <b>{jobs.length}</b>
            </span>
            <span>
              <Laptop />
              Devices <b>{devices}</b>
            </span>
            <span>
              <RotateCcw />
              Retries <b>{retries}</b>
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

type Chart = ReturnType<typeof timeline>;
const laneHeight = 37;
const at = (offset: number) => `min(100%, calc(100% * ${offset} / var(--span)))`;

// Update one inherited value for the SVG and HTML layers together. Individual clocks,
// CSS transitions or animating the whole React tree let bars drift away from wires.
function useLiveScale(start: number, live: boolean) {
  const chart = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = chart.current;
    if (!node || !live) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0;
    const draw = () => {
      node.style.setProperty('--clock', String(Date.now() - start));
      frame = requestAnimationFrame(draw);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      if (reduced.matches || document.hidden) node.style.removeProperty('--clock');
      else draw();
    };
    sync();
    reduced.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      cancelAnimationFrame(frame);
      node.style.removeProperty('--clock');
      reduced.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [start, live]);
  return chart;
}

function LaneChart({
  run,
  open,
  s,
  inspect,
}: {
  run: Chart;
  open: boolean;
  s: ViewState;
  inspect: (id: string) => void;
}) {
  const { elapsed, active, rows } = run;
  const chart = useLiveScale(run.start, open && active);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const device = (row: Chart['rows'][number]) => {
    const worker = row.attempt?.workerId;
    const name = worker && s.devices.find((d) => d.id === worker)?.name;
    return name || platform[row.attempt?.environment.platform ?? row.job.target.platform];
  };
  return (
    <div
      className="lane-chart"
      ref={chart}
      style={
        {
          '--span': `max(${Math.max(elapsed, 1)}, var(--clock, 0))`,
          '--lane-step': laneHeight + 'px',
        } as CSSProperties
      }
    >
      <div className="lane-canvas" aria-hidden="true">
        <div className="lane-ticks">
          {ticks.map((t) => (
            <span key={t}>{!t ? '0' : duration(elapsed * t)}</span>
          ))}
        </div>
        <svg className="lane-wires">
          {ticks.map((t) => (
            <line key={t} className="grid-line" x1={percent(100 * t)} x2={percent(100 * t)} y2="100%" />
          ))}
          <line className="root-line" y1={laneHeight / 2} x2="100%" y2={laneHeight / 2} />
          {connectors(rows).map(({ offset, index, returning, status }) => {
            const top = laneHeight / 2;
            const y = (index + 1.5) * laneHeight;
            // Bend only at the coordinator, keeping the vertical segment on the timestamp.
            const bend = offset === 0 || status === 'shared' ? 0 : returning ? 9 : -9;
            return (
              <path
                key={offset}
                className={`wire ${status}${returning && status !== 'shared' ? ' return' : ''}`}
                style={{ transform: `translateX(${at(offset)})` }}
                d={bend ? `M${bend} ${top} Q0 ${top} 0 ${top + 9} V${y}` : `M0 ${top} V${y}`}
              />
            );
          })}
        </svg>
        {active && <span className="playhead" />}
      </div>
      <div className="lane origin">
        <div className="lane-who">
          <span>
            <Server />
          </span>
          <b>Coordinator</b>
        </div>
        <div className="lane-events">
          <span className="coord-event">Queued</span>
          <span className="coord-event">{active ? 'Tracking' : 'Finished'}</span>
        </div>
        <span className="lane-state">{active ? 'Live' : 'Done'}</span>
      </div>
      {rows.map((row) => {
        const waiting = row.status === 'pending';
        const description =
          labels[row.status] + ' · ' + device(row) + ' · ' + row.job.checkId + ' · ' + duration(row.duration);
        const Icon = waiting
          ? Clock3
          : row.status === 'running'
            ? LoaderCircle
            : row.status === 'passed'
              ? Check
              : row.status === 'failed'
                ? X
                : TriangleAlert;
        const Device = waiting ? Clock3 : row.attempt?.environment.desktop ? Monitor : Laptop;
        const width = row.end - row.start;
        const nested = row.index > 1;
        const outside =
          width < (nested ? 39 : row.job.checkId.length > 12 ? 30 : 23) &&
          width < Math.max(row.start, 100 - row.end);
        return (
          <button
            key={row.key}
            className={'lane ' + row.status + (nested ? ' nested' : '')}
            title={description}
            onClick={() => inspect(row.job.id)}
          >
            <span className="lane-who">
              <span>{nested ? <CornerDownRight /> : <Device />}</span>
              <b>{device(row)}</b>
            </span>
            <span
              className="lane-events"
              style={
                {
                  '--from': at(row.from),
                  '--to': row.until == null ? '100%' : at(row.until),
                } as CSSProperties
              }
            >
              <span className="lane-period" />
              <span
                className={
                  'lane-label' +
                  (outside ? (row.start < 100 - row.end ? ' outside after' : ' outside before') : '')
                }
              >
                <Icon />
                <span>
                  {nested ? 'Retry ' + (row.index - 1) + ' · ' : ''}
                  {row.job.checkId}
                </span>
              </span>
            </span>
            <span className="lane-state">{labels[row.status]}</span>
            <span className="sr-only"> · {duration(row.duration)} · View check</span>
          </button>
        );
      })}
    </div>
  );
}
