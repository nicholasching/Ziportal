import { assignedTo, JobCard } from './cards.js';
import { latestChecks } from './latest-checks.js';
import { CheckReveal, useCheckHistory } from './check-history.js';
import { Verification, levels } from './verification.js';
import { RunCard } from './swimlanes.js';
import { completed as done, issue as failed, formatDuration as duration } from './timeline.js';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleCheck,
  CirclePause,
  CircleMinus,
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
  superseded: ['Retired', 'retired', CircleX],
  cancelled: ['Cancelled', 'retired', CircleMinus],
};
const platform = { windows: 'Windows', macos: 'macOS', linux: 'Linux', any: 'Any device' };
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const short = (s: string) => s.slice(0, 8);
function deviceName(s: ViewState, id: string) {
  return id === s.workerId ? 'This device' : (s.devices.find((d) => d.id === id)?.name ?? short(id));
}
function reason(s: ViewState, j: DisplayJob) {
  if (!s.project?.authority && (!s.projectPaired || !s.connected))
    return 'Offline. Showing the last known state.';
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

function CopyId({ label, value, inline = false }: { label: string; value: string; inline?: boolean }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timeout = window.setTimeout(() => setStatus(''), 1800);
    return () => window.clearTimeout(timeout);
  }, [status]);
  const hint = status || 'Copy ' + label + ' ID';
  return (
    <button
      className={inline ? 'icon' : 'text'}
      title={hint}
      aria-label={inline ? hint : undefined}
      aria-live="polite"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setStatus('Copied');
        } catch {
          setStatus('Copy failed');
        }
      }}
    >
      {status === 'Copied' ? <Check className="good" /> : status ? <CircleX className="bad" /> : <Copy />}
      {!inline && (status || 'Copy ID')}
    </button>
  );
}

function JobDetails({ job }: { job: DisplayJob }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const fields = [
    { label: 'Job', value: job.id },
    { label: 'Snapshot', value: job.snapshotId },
    { label: 'Plan', value: job.planId },
    ...(job.policyVersion ? [{ label: 'Policy', value: 'v' + job.policyVersion }] : []),
    ...(job.milestone ? [{ label: 'Level', value: levels[job.milestone] }] : []),
  ];
  return (
    <div className="job-metadata">
      <button className="disclosure" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        Job details <ChevronRight />
      </button>
      <div id={id} className="disclosure-content" aria-hidden={!open} inert={!open}>
        <div>
          <dl>
            {fields.map(
              ({ label, value }) =>
                value && (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      <code>{value}</code>
                      <CopyId label={label.toLowerCase()} value={value} inline />
                    </dd>
                  </div>
                ),
            )}
            <div>
              <dt>Attempts</dt>
              <dd>
                {job.attemptCount} of {job.maxAttempts}
              </dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  );
}

interface Inspection {
  job: DisplayJob;
  attempts?: Attempt[];
  result?: Result | null;
  error?: string;
}

function useInspection(job: DisplayJob | undefined, s: ViewState) {
  const offline = !s.project?.authority && (!s.projectPaired || !s.connected);
  const key = job && [job.id, job.status, job.attemptCount, job.updatedAt, offline].join('/');
  return useCheckHistory<Inspection | undefined>(
    key,
    async () => {
      if (!job) return;
      if (offline) return { job };
      const { attempts, result } = await window.ziportal.invoke(
        { kind: 'result', id: job.id },
        s.project?.id,
      );
      return { job, attempts, result };
    },
    job && { job, error: 'Attempt history unavailable' },
  );
}

function Details({ info, s, run, retry }: Screen & { info: Inspection; retry?: () => void }) {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const { job, result, attempts, error } = info;
  return (
    <div className="job-detail">
      <div className="row wide">
        <strong>
          {result?.summary ??
            (job.status === 'pending'
              ? reason(s, job)
              : job.status === 'superseded'
                ? 'Superseded by policy v' + job.supersededBy
                : job.status === 'exhausted'
                  ? 'Retry limit reached'
                  : styles[job.status][0])}
        </strong>
        <CopyId label="job" value={job.id} />
      </div>
      {job.status === 'running' && job.phase && (
        <small>
          {job.phase.name[0].toUpperCase() + job.phase.name.slice(1)} ·{' '}
          {duration(Math.max(0, Date.now() - job.phase.startedAt))} of {duration(job.phase.limitMs)}
        </small>
      )}
      {error && (
        <div className="row">
          {error}{' '}
          <button className="text" aria-disabled={!retry} onClick={retry}>
            Retry
          </button>
        </div>
      )}
      {attempts && (
        <>
          <Timing job={job} attempts={attempts} />
          <ol className="history">
            <li>
              <Clock3 />
              <span>Queued for {platform[job.target.platform]}</span>
              <time>{clock(job.createdAt)}</time>
            </li>
            {attempts.map((a, i) => (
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
                  Result stored · {platform[result.environment.platform]} {result.environment.arch}
                </span>
                <time>{clock(result.completedAt)}</time>
              </li>
            )}
            {(job.status === 'superseded' || job.status === 'cancelled') && (
              <li>
                <CircleMinus />
                <span>{job.status === 'superseded' ? 'Retired' : 'Cancelled'}</span>
                <time>{clock(job.updatedAt)}</time>
              </li>
            )}
          </ol>
        </>
      )}
      {result?.diagnostics && <pre>{result.diagnostics}</pre>}
      {s.project?.authority && job.status === 'pending' && (
        <div className="row wide queue-action">
          {confirmCancel ? (
            <>
              <span>
                {job.planId ? 'Cancelling blocks verification of this plan.' : 'Cancel this queued check?'}
              </span>
              <button onClick={() => setConfirmCancel(false)}>Keep queued</button>
              <button className="bad" onClick={() => run({ kind: 'cancel-job', id: job.id })}>
                Confirm cancellation
              </button>
            </>
          ) : (
            <button className="text" onClick={() => setConfirmCancel(true)}>
              Cancel queued check
            </button>
          )}
        </div>
      )}
      {(job.status === 'cancelled' || job.status === 'superseded') && job.planId && (
        <div className="row wide queue-action">
          <small>
            {s.project?.authority
              ? 'Review a new plan for the current checkout.'
              : 'Replan on the coordinator to verify the current checkout.'}
          </small>
          {s.project?.authority && <Verification s={s} run={run} replan={job.planId} />}
        </div>
      )}
      <JobDetails job={job} />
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

export function Checks(props: Screen & { compact?: boolean }) {
  // A replacement pairing for the same project must start with a fresh result cache.
  return <CheckList key={[props.s.project?.id, props.s.workerId].join('/')} {...props} />;
}

function CheckList({ s, run, compact = false }: Screen & { compact?: boolean }) {
  const [selected, setSelected] = useState('');
  const [cardIndex, setCardIndex] = useState(0);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('All');
  const field = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (!compact && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        field.current?.focus();
      }
      if (e.key === 'Escape') {
        if (e.target instanceof Element && e.target.closest('.job-detail')) {
          const trigger = compact
            ? e.target
                .closest('.recent')
                ?.querySelector<HTMLButtonElement>('.mini-main[aria-expanded="true"]')
            : summary.current;
          trigger?.focus({ preventScroll: true });
        }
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
    ? latestChecks(s.jobs, selected, cardIndex)
    : groups[filter as keyof typeof groups].filter((j) =>
        [j.id, j.checkId, j.snapshotId, j.target.platform, j.planId, j.workerId && deviceName(s, j.workerId)]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
      );
  const selection = jobs.find((job) => job.id === selected);
  const { data, pending, retry } = useInspection(selection, s);
  const switching = pending && data?.job.id !== selected;
  const details = (info: Inspection) => (
    <Details run={run} key={info.job.id} info={info} s={s} retry={pending ? undefined : retry} />
  );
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
            {jobs.map((job, index) => (
              <JobCard
                key={job.id}
                s={s}
                job={job}
                open={data?.job.id === job.id}
                busy={pending && selected === job.id}
                click={() => {
                  setCardIndex(index);
                  setSelected(selected === job.id ? '' : job.id);
                }}
              />
            ))}
          </div>
        )}
        <CheckReveal value={data} busy={switching}>
          {details}
        </CheckReveal>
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
          const open = data?.job.id === j.id;
          return (
            <div key={j.id} className={'job-block ' + (open ? 'open' : '')}>
              <button
                className="job"
                aria-expanded={open}
                aria-busy={pending && selected === j.id}
                ref={selected === j.id ? summary : undefined}
                onClick={() => setSelected(selected === j.id ? '' : j.id)}
              >
                <Icon className={tone} />
                <span className="grow clip">
                  <strong>{j.checkId}</strong>
                  <small>
                    {assignedTo(j, s)} · {short(j.snapshotId)}
                    {j.status === 'superseded' && ' · Superseded by policy v' + j.supersededBy}
                  </small>
                </span>
                <span className="time">
                  {j.status === 'superseded' || j.status === 'cancelled'
                    ? clock(j.updatedAt)
                    : done(j)
                      ? duration(j.updatedAt - j.createdAt)
                      : j.status === 'pending' && !j.attemptCount && j.target.platform !== 'any'
                        ? 'Waiting for ' + platform[j.target.platform]
                        : j.phase
                          ? j.phase.name + ' · ' + duration(Math.max(0, Date.now() - j.phase.startedAt))
                          : duration(Date.now() - j.createdAt) + ' elapsed'}
                </span>
                <span className={'badge ' + tone}>{name}</span>
                <ChevronRight />
              </button>
              <CheckReveal value={open ? data : undefined} busy={switching}>
                {details}
              </CheckReveal>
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
            {s.project && !s.project.authority && !s.projectPaired
              ? 'Offline history'
              : s.jobs.length === 200
                ? '200 most recent checks'
                : 'Check history'}
          </p>
        </div>
        {s.project?.authority && <Verification key={s.project.id} s={s} run={run} />}
      </div>
      <Checks s={s} run={run} />
    </>
  );
}
