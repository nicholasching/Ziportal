import { assignedTo, JobCard } from './cards.js';
import { RunCard } from './swimlanes.js';
import { completed as done, issue as failed, formatDuration as duration } from './timeline.js';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleCheck,
  CirclePause,
  CircleX,
  Clock3,
  Copy,
  History,
  LoaderCircle,
  Search,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { Action, DisplayJob, Reply, ViewState } from '../desktop/contract.js';
import type { Attempt, Result } from '../queue/types.js';

type Screen = { s: ViewState; run: (action: Action) => Promise<Reply | undefined> };
type Status = DisplayJob['status'];
const styles: Record<Status, [string, string, LucideIcon]> = {
  pending: ['Pending', 'wait', Clock3],
  running: ['Running', 'blue', LoaderCircle],
  failed: ['Failed', 'bad', CircleX],
  passed: ['Passed', 'good', CircleCheck],
  exhausted: ['Interrupted', 'bad', CirclePause],
};
const platform = { windows: 'Windows', macos: 'macOS', linux: 'Linux', any: 'Any device' };
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const short = (s: string) => s.slice(0, 8);
function deviceName(s: ViewState, id: string) {
  return id === s.workerId ? 'This device' : (s.devices.find((d) => d.id === id)?.name ?? short(id));
}
function reason(s: ViewState, j: DisplayJob) {
  if (!s.project?.authority && !s.connected) return 'Offline. Showing the last known state.';
  const candidates = s.devices.filter(
    (d) =>
      !d.revoked &&
      (!j.target.workerId || j.target.workerId === d.id) &&
      (j.target.platform === 'any' || j.target.platform === d.capabilities?.platform),
  );
  const online = candidates.filter((d) => d.online);
  const target = j.target.workerId
    ? deviceName(s, j.target.workerId)
    : j.target.platform === 'any'
      ? 'a device'
      : platform[j.target.platform];
  if (!online.length) return 'Waiting for ' + target + ' to connect.';
  if (online.every((d) => d.snooze || d.capabilities?.unavailable))
    return 'Testing paused on the matching devices.';
  return 'Waiting for a matching device with available capacity and permission.';
}

function Timing({ job, attempts }: { job: DisplayJob; attempts: Attempt[] }) {
  const end = done(job) ? job.updatedAt : Date.now();
  const elapsed = Math.max(0, end - job.createdAt);
  const work = attempts.reduce(
    (ms, attempt) => ms + Math.max(0, (attempt.endedAt ?? end) - attempt.startedAt),
    0,
  );
  const wait = Math.max(0, elapsed - work);
  return (
    <div className="timing">
      <div className="row">
        <span className="timing-item">
          <i />
          Queue <b>{duration(wait)}</b>
        </span>
        <span className="timing-item">
          <i className="execution" />
          Execution <b>{duration(work)}</b>
        </span>
        <span className="grow right">{duration(elapsed)} total</span>
      </div>
      <div className="time-track" aria-hidden="true">
        {attempts.map((a) => (
          <span
            className="execution"
            key={a.id}
            style={{
              left: (100 * (a.startedAt - job.createdAt)) / Math.max(1, elapsed) + '%',
              width: (100 * ((a.endedAt ?? end) - a.startedAt)) / Math.max(1, elapsed) + '%',
            }}
          />
        ))}
      </div>
    </div>
  );
}

function Details({ job, s, run }: Screen & { job: DisplayJob }) {
  const [info, setInfo] = useState<{ attempts: Attempt[]; result?: Result | null }>();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let alive = true;
    void run({ kind: 'result', id: job.id }).then((r) => {
      if (alive && r?.attempts) setInfo({ attempts: r.attempts, result: r.result });
    });
    return () => {
      alive = false;
    };
  }, [job.id, job.status, job.attemptCount, s.connected]);
  const result = info?.result;
  return (
    <div className="job-detail">
      <div className="row wide">
        <strong>
          {result?.summary ??
            (job.status === 'pending'
              ? reason(s, job)
              : job.status === 'exhausted'
                ? 'Retry limit reached'
                : styles[job.status][0])}
        </strong>
        <button
          className="text"
          onClick={async () => {
            await navigator.clipboard.writeText(job.id);
            setCopied(true);
          }}
        >
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy ID'}
        </button>
      </div>
      {info && (
        <>
          <Timing job={job} attempts={info.attempts} />
          <ol className="history">
            <li>
              <Clock3 />
              <span>Queued for {platform[job.target.platform]}</span>
              <time>{clock(job.createdAt)}</time>
            </li>
            {info.attempts.map((a, i) => (
              <li key={a.id}>
                <History />
                <span>
                  Attempt {i + 1} · {deviceName(s, a.workerId)} · {a.status}
                </span>
                <time>{clock(a.startedAt)}</time>
              </li>
            ))}
            {result && (
              <li>
                {result.status === 'passed' ? <CircleCheck className="good" /> : <CircleX className="bad" />}
                <span>
                  Result stored · {result.environment.platform} {result.environment.arch}
                </span>
                <time>{clock(result.completedAt)}</time>
              </li>
            )}
          </ol>
        </>
      )}
      {result?.diagnostics && <pre>{result.diagnostics}</pre>}
      <details>
        <summary>Job details</summary>
        <dl>
          <dt>Job</dt>
          <dd>{job.id}</dd>
          <dt>Snapshot</dt>
          <dd>{job.snapshotId}</dd>
          {job.planId && (
            <>
              <dt>Plan</dt>
              <dd>{job.planId}</dd>
            </>
          )}
          <dt>Attempts</dt>
          <dd>
            {job.attemptCount} of {job.maxAttempts}
          </dd>
        </dl>
      </details>
    </div>
  );
}

function Tracker({ jobs, select }: { jobs: DisplayJob[]; select: (id: string) => void }) {
  const latest = jobs.slice(0, 40).reverse();
  const [hover, setHover] = useState<string>();
  const job = latest.find((j) => j.id === hover);
  if (latest.length < 6) return null;
  return (
    <div className="tracker">
      <div
        className="track"
        role="group"
        aria-label="Recent checks, oldest first. Use the arrow keys to explore."
        onMouseLeave={() => setHover(undefined)}
      >
        {latest.map((j, index) => {
          const [name, tone] = styles[j.status];
          return (
            <button
              key={j.id}
              className={'sample ' + tone}
              aria-label={j.checkId + ' · ' + name + ' · ' + clock(j.createdAt)}
              tabIndex={j.id === (job ?? latest.at(-1))?.id ? 0 : -1}
              onKeyDown={(e) => {
                const to = (
                  { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: latest.length - 1 } as Record<
                    string,
                    number
                  >
                )[e.key];
                if (to === undefined) return;
                e.preventDefault();
                e.currentTarget.parentElement
                  ?.querySelectorAll('button')
                  [Math.max(0, Math.min(to, latest.length - 1))]?.focus();
              }}
              onFocus={() => setHover(j.id)}
              onBlur={() => setHover(undefined)}
              onMouseEnter={() => setHover(j.id)}
              onClick={() => select(j.id)}
            >
              <i />
            </button>
          );
        })}
      </div>
      <div className="row wide track-labels">
        <span>{job ? job.checkId + ' · ' + styles[job.status][0] : 'Last ' + latest.length + ' checks'}</span>
        <span>{job ? clock(job.createdAt) : 'Newest on the right'}</span>
      </div>
    </div>
  );
}

export function Checks({ s, run, compact = false }: Screen & { compact?: boolean }) {
  const [selected, setSelected] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('All');
  const field = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (!compact && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        field.current?.focus();
      }
      if (e.key === 'Escape') {
        setSelected('');
        setSearch('');
      }
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [compact]);
  const groups = {
    All: s.jobs,
    Active: s.jobs.filter((j) => !done(j)),
    Passed: s.jobs.filter((j) => j.status === 'passed'),
    Issues: s.jobs.filter(failed),
  };
  const jobs = compact
    ? s.jobs.slice(0, 4)
    : groups[filter as keyof typeof groups].filter((j) =>
        [j.id, j.checkId, j.snapshotId, j.target.platform, j.planId, j.workerId && deviceName(s, j.workerId)]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
      );
  const selection = jobs.find((job) => job.id === selected);
  if (compact)
    return (
      <section className="recent">
        <div className="recent-heading">
          <div className="heading">Latest checks</div>
          {!!jobs.length && (
            <button className="text" onClick={() => run({ kind: 'manage', page: 'activity' })}>
              View activity
              <ArrowUpRight />
            </button>
          )}
        </div>
        {!jobs.length ? (
          <div className="empty">
            <History />
            Your results will appear here after the first check.
          </div>
        ) : (
          <div className="recent-list">
            {jobs.map((job) => (
              <JobCard
                key={job.id}
                s={s}
                job={job}
                open={selected === job.id}
                click={() => setSelected(selected === job.id ? '' : job.id)}
              />
            ))}
          </div>
        )}
        {selection && <Details key={selection.id} s={s} job={selection} run={run} />}
      </section>
    );
  const inspect = (id: string) => {
    setFilter('All');
    setSearch('');
    setSelected(id);
    requestAnimationFrame(() => {
      summary.current?.focus({ preventScroll: true });
      summary.current?.scrollIntoView({ block: 'center' });
    });
  };
  return (
    <>
      <RunCard s={s} focus={selected} inspect={inspect} />
      <section className="card checks">
        {filter === 'All' && !search && <Tracker jobs={s.jobs} select={inspect} />}
        <div className="filter-row">
          <div className="filters" role="group" aria-label="Filter checks">
            {Object.entries(groups).map(([key, values]) => (
              <button
                key={key}
                aria-pressed={filter === key}
                onClick={() => {
                  setSelected('');
                  setFilter(key);
                }}
              >
                {key}
                <span>{values.length}</span>
              </button>
            ))}
          </div>
          <div className="search">
            <Search />
            <input
              ref={field}
              aria-label="Search checks"
              placeholder="Find a check"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button className="icon" title="Clear search" onClick={() => setSearch('')}>
                <X />
              </button>
            )}
          </div>
        </div>
        {!jobs.length && (
          <div className="empty">
            <History />
            {s.jobs.length
              ? 'No checks match these filters.'
              : 'Your results will appear here after the first check.'}
          </div>
        )}
        {jobs.map((j) => {
          const [name, tone, Icon] = styles[j.status];
          const open = selected === j.id;
          return (
            <div key={j.id} className={'job-block ' + (open ? 'open' : '')}>
              <button
                className="job"
                aria-expanded={open}
                ref={open ? summary : undefined}
                onClick={() => setSelected(open ? '' : j.id)}
              >
                <Icon className={tone} />
                <span className="grow clip">
                  <strong>{j.checkId}</strong>
                  <small>
                    {assignedTo(j, s)} · {short(j.snapshotId)}
                  </small>
                </span>
                <span className="time">
                  {done(j)
                    ? duration(j.updatedAt - j.createdAt)
                    : j.status === 'pending' && !j.attemptCount && j.target.platform !== 'any'
                      ? 'Waiting for ' + platform[j.target.platform]
                      : duration(Date.now() - j.createdAt) + ' elapsed'}
                </span>
                <span className={'badge ' + tone}>{name}</span>
                <ChevronRight />
              </button>
              {open && <Details job={j} s={s} run={run} />}
            </div>
          );
        })}
      </section>
    </>
  );
}

export function ActivityPage({ s, run }: Screen) {
  return (
    <>
      <div className="title">
        <div className="grow">
          <h1>Activity</h1>
          <p>
            {s.project?.name ?? 'Choose a project'} ·{' '}
            {s.jobs.length === 200 ? '200 most recent checks' : 'Check history'}
          </p>
        </div>
        {s.project?.authority && (
          <button onClick={() => run({ kind: 'check' })}>
            Run checks
            <ArrowRight />
          </button>
        )}
      </div>
      <Checks s={s} run={run} />
    </>
  );
}
