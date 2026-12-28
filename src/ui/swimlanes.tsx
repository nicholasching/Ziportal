import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock3,
  CircleMinus,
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
import {
  completed,
  connectors,
  formatDuration as duration,
  groupJobs,
  runTitle,
  timeline,
  traceKey,
  traceReader,
} from './timeline.js';
import './swimlanes.css';

const platform = { windows: 'Windows', macos: 'macOS', linux: 'Linux', any: 'Any device' };
const labels = {
  pending: 'Waiting',
  superseded: 'Retired',
  cancelled: 'Cancelled',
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
  const group = useMemo(() => groupJobs(s.jobs, focus), [s.jobs, focus]);
  const projectId = s.project?.id;
  const offline = !s.project?.authority && (!s.projectPaired || !s.connected);
  const key = useMemo(() => group.map(traceKey).join('/'), [group]);
  const readTrace = useMemo(
    () =>
      traceReader(async (ids) => {
        const { attempts } = await window.ziportal.invoke({ kind: 'trace', ids }, projectId);
        return attempts ?? [];
      }),
    [projectId],
  );
  const {
    data: trace,
    pending,
    retry,
  } = useCheckHistory<{
    jobs: typeof group;
    attempts: Attempt[];
    error?: string;
  }>(
    offline || !projectId || !key ? undefined : projectId + '/' + key,
    async () => ({ jobs: group, attempts: await readTrace(group) }),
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
  const limited = s.jobs.length === 200 && jobs[0].id === s.jobs.at(-1)?.id;
  const snapshot = latest.snapshotId.slice(0, 8);
  const running = jobs.length - complete - waiting;
  const passed = jobs.filter((j) => j.status === 'passed').length;
  const superseded = jobs.filter((j) => j.status === 'superseded').length;
  const cancelled = jobs.filter((j) => j.status === 'cancelled').length;
  const summary = [
    running && running + ' running',
    waiting && waiting + ' waiting',
    passed && passed + ' passed',
    superseded && superseded + ' retired',
    cancelled && cancelled + ' cancelled',
    errors && count(errors, 'issue'),
  ]
    .filter(Boolean)
    .join(' · ');
  const id = 'swimlanes-' + latest.id;

  return (
    <section className={'run-card card ' + (open ? 'expanded' : '')}>
      <button className="run-head" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={id}>
        <span className="run-mark">
          <GitFork />
        </span>
        <span className="grow clip">
          <strong>
            {runTitle(latest)} <code>{snapshot}</code>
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
          {limited && <div className="run-scope">Totals cover checks in the latest 200 jobs.</div>}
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
                  <div className="lane-scroll" key={shown.jobs.at(-1)?.id}>
                    <LaneChart
                      open={open}
                      run={shown === trace ? run : timeline(shown.jobs, shown.attempts, now)}
                      s={s}
                      inspect={inspect}
                      focus={focus}
                    />
                  </div>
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
  focus,
}: Props & {
  run: Chart;
  open: boolean;
}) {
  const { elapsed, active, rows } = run;
  const laneHeight = rows.length > 10 ? 32 : 37;
  const chart = useLiveScale(run.start, open && active && rows.some((row) => row.from || row.until));
  const names = useMemo(() => new Map(s.devices.map((d) => [d.id, d.name])), [s.devices]);
  const selected = rows.findLastIndex((row) => row.job.id === focus);
  useLayoutEffect(() => {
    const viewport = chart.current?.parentElement;
    if (!open || !viewport || selected < 0) return;
    // Only scroll the graph, leaving the selected check's details in view.
    const top = laneHeight * (selected + 1);
    const bottom = top + laneHeight + 27;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (bottom > viewport.scrollTop + viewport.clientHeight)
      viewport.scrollTop = bottom - viewport.clientHeight;
  }, [chart, selected, open, laneHeight]);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const wires = connectors(rows);
  const device = (row: Chart['rows'][number]) => {
    const worker = row.attempt?.workerId;
    const name = worker && names.get(worker);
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
      <div className="lane-ticks" aria-hidden="true">
        {ticks.map((t) => (
          <span key={t}>{!t ? '0' : duration(elapsed * t)}</span>
        ))}
      </div>
      <div className="lane-canvas" aria-hidden="true">
        <svg className="lane-wires">
          {ticks.map((t) => (
            <line key={t} className="grid-line" x1={percent(100 * t)} x2={percent(100 * t)} y2="100%" />
          ))}
          <line className="root-line" y1={laneHeight / 2} x2="100%" y2={laneHeight / 2} />
          {/* Closely spaced timestamps can put several paths in one pixel. */}
          <g strokeOpacity={Math.min(1, 40 / Math.max(1, wires.length))}>
            {wires.map(({ offset, index, returning, status }) => {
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
          </g>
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
      {rows.map((row, index) => {
        const waiting = row.status === 'pending';
        const description =
          labels[row.status] + ' · ' + device(row) + ' · ' + row.job.checkId + ' · ' + duration(row.duration);
        const Icon =
          row.status === 'superseded'
            ? X
            : row.status === 'cancelled'
              ? CircleMinus
              : waiting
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
            aria-current={index === selected || undefined}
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
