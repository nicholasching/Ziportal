import { useEffect, useState } from 'react';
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
import { completed, formatDuration as duration, groupJobs, timeline } from './timeline.js';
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
  const [trace, setTrace] = useState<{ key: string; attempts: Attempt[]; error?: string }>();
  const [reload, setReload] = useState(0);
  const jobs = groupJobs(s.jobs, focus);
  const latest = jobs.at(-1);
  const active = jobs.some((j) => !completed(j));
  const projectId = s.project?.id;
  const key = jobs.map((j) => j.id + ':' + j.status + ':' + j.attemptCount).join('/');
  const offline = !s.project?.authority && !s.connected;
  useEffect(() => {
    if (!active || offline) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [active, offline]);
  useEffect(() => {
    if (!open || !projectId || !key || offline) return;
    let alive = true;
    void window.ziportal
      .invoke({ kind: 'trace', ids: jobs.map((j) => j.id) }, projectId)
      .then((reply) => {
        if (alive) setTrace({ key, attempts: reply.attempts ?? [] });
      })
      .catch(() => {
        if (alive) setTrace({ key, attempts: [], error: 'Timing unavailable' });
      });
    return () => {
      alive = false;
    };
  }, [open, projectId, key, offline, reload]);
  if (!latest) return null;
  const run = timeline(jobs, trace?.key === key ? trace.attempts : [], offline ? 0 : now);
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
        <div className="run-inner">
          {offline ? (
            <div className="run-fallback">Offline · showing the last known status</div>
          ) : trace?.key !== key ? (
            <div className="run-fallback" role="status">
              Reading attempt history…
            </div>
          ) : trace.error ? (
            <div className="run-fallback">
              {trace.error}
              <button className="text" onClick={() => setReload(reload + 1)}>
                Retry
              </button>
            </div>
          ) : (
            <LaneChart run={run} s={s} inspect={inspect} />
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
function LaneChart({ run, s, inspect }: { run: Chart; s: ViewState; inspect: (id: string) => void }) {
  const { elapsed, active, rows } = run;
  const height = laneHeight * (rows.length + 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const device = (row: Chart['rows'][number]) => {
    const worker = row.attempt?.workerId;
    const name = worker && s.devices.find((d) => d.id === worker)?.name;
    return name || platform[row.attempt?.environment.platform ?? row.job.target.platform];
  };
  return (
    <div className="lane-chart">
      <div className="lane-canvas" aria-hidden="true">
        <div className="lane-ticks">
          {ticks.map((t) => (
            <span key={t}>{!t ? '0' : duration(elapsed * t)}</span>
          ))}
        </div>
        <svg className="lane-wires" viewBox={'0 0 1000 ' + height} preserveAspectRatio="none">
          {ticks.map((t) => (
            <path key={t} className="grid-line" d={'M' + 1000 * t + ' 0V' + height} />
          ))}
          <path className="root-line" d="M0 18.5H1000" />
          {rows.map((row, i) => {
            const y = (i + 1.5) * laneHeight;
            const start = row.start * 10;
            const end = row.end * 10;
            const radius = Math.min(20, start / 2);
            const back = Math.min(20, (1000 - end) / 2);
            return (
              <g key={row.key} className={'wire ' + row.status}>
                <path
                  d={[
                    'M',
                    start - radius * 2,
                    18.5,
                    'Q',
                    start - radius,
                    18.5,
                    start - radius,
                    27,
                    'V',
                    y - 8,
                    'Q',
                    start - radius,
                    y,
                    start,
                    y,
                  ].join(' ')}
                />
                {row.attempt?.endedAt != null && (
                  <path
                    className="return"
                    d={[
                      'M',
                      end,
                      y,
                      'Q',
                      end + back,
                      y,
                      end + back,
                      y - 8,
                      'V',
                      27,
                      'Q',
                      end + back,
                      18.5,
                      end + back * 2,
                      18.5,
                    ].join(' ')}
                  />
                )}
              </g>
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
            <span className="lane-events">
              <span className="lane-period" style={{ left: percent(row.start), width: percent(width) }} />
              <span
                className={'lane-label ' + (outside ? 'outside' : '')}
                style={
                  outside
                    ? row.start < 100 - row.end
                      ? { left: 'calc(' + percent(row.end) + ' + 9px)', maxWidth: percent(99 - row.end) }
                      : {
                          right: 'calc(' + percent(100 - row.start) + ' + 9px)',
                          maxWidth: percent(row.start),
                        }
                    : { left: percent(row.start), maxWidth: percent(width) }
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
