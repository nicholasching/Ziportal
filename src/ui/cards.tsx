import { type ReactNode, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Branch, JobGlyph, Mosaic, Steps, type Dot } from './glyphs.js';
import type { Action, DisplayJob, Reply, ViewState } from '../desktop/contract.js';
import { formatDuration as duration } from './timeline.js';
import './cards.css';

export function MiniCard({
  symbol,
  title,
  detail,
  action,
  click,
  dismiss,
  open,
  busy,
  alert = false,
}: {
  symbol: ReactNode;
  title: string;
  detail: ReactNode;
  action?: string;
  click?: () => void;
  dismiss?: () => void;
  open?: boolean;
  busy?: boolean;
  alert?: boolean;
}) {
  const content = (
    <>
      {symbol}
      <span className="copy">
        <strong title={title}>{title}</strong>
        <span>{detail}</span>
      </span>
      {action && <span className="chip-link">{action}</span>}
    </>
  );
  return (
    <div className={'mini-card' + (open ? ' selected' : '') + (alert ? ' alert' : '')}>
      {click ? (
        <button className="mini-main" aria-expanded={open} aria-busy={busy} onClick={click}>
          {content}
        </button>
      ) : (
        <div className="mini-main">{content}</div>
      )}
      {dismiss && (
        <button className="icon dismiss" aria-label={'Dismiss ' + title} onClick={dismiss}>
          <X />
        </button>
      )}
    </div>
  );
}

const system = { macos: 'macOS', windows: 'Windows', linux: 'Linux', any: 'Any device' };
export function assignedTo(j: DisplayJob, s: ViewState) {
  if (j.target.platform !== 'any' || !j.workerId) return system[j.target.platform];
  if (j.workerId === s.workerId) return 'This device';
  return s.devices.find((d) => d.id === j.workerId)?.name ?? 'Paired device';
}
export function jobCaption(j: DisplayJob, s: ViewState) {
  const target = assignedTo(j, s);
  const lapse = duration(j.updatedAt - j.createdAt);
  if (j.status === 'pending')
    return j.attemptCount
      ? 'Waiting to retry'
      : j.target.platform === 'any'
        ? 'Waiting for a device'
        : 'Waiting for ' + target;
  if (j.status === 'running') return 'Running · ' + target;
  if (j.status === 'superseded') return 'Retired · Superseded by policy v' + j.supersededBy;
  if (j.status === 'cancelled') return 'Cancelled · ' + target;
  if (j.status === 'exhausted') return 'Retry limit reached · ' + target;
  const result = j.status === 'failed' ? 'Failed' : j.attemptCount > 1 ? 'Passed on retry' : 'Passed';
  return result + ' · ' + target + ' · ' + lapse;
}

export function JobCard({
  s,
  job,
  open,
  busy,
  click,
}: {
  s: ViewState;
  job: DisplayJob;
  open: boolean;
  busy: boolean;
  click: () => void;
}) {
  return (
    <MiniCard
      symbol={<JobGlyph job={job} jobs={s.jobs} view={s.checkView} />}
      title={job.checkId}
      detail={jobCaption(job, s)}
      open={open}
      busy={busy}
      click={click}
    />
  );
}

export interface Update {
  title: string;
  detail: ReactNode;
  symbol: ReactNode;
  error?: boolean;
}

/** Keep outgoing feedback mounted and inert until it has left. The tray follows the
 * measured height, including its row gap, through both exits and replacements. */
export function Outcome({
  value,
  compact,
  dismiss,
}: {
  value?: Update | string;
  compact: boolean;
  dismiss: () => void;
}) {
  const [shown, setShown] = useState(value);
  const slot = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  const resize = useRef<Animation | undefined>(undefined);
  const fade = useRef<Animation | undefined>(undefined);
  const leaving = shown !== value;
  const empty = !value;
  // Multiple results can arrive during the same exit. Show only the most recent one.
  const replace = useEffectEvent(() => setShown(value));
  useLayoutEffect(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const node = card.current;
    const duration = leaving ? 180 : 230;
    if (compact) {
      const box = slot.current!;
      const start =
        resize.current?.playState === 'running' ? box.getBoundingClientRect().height : height.current;
      const end = empty ? 0 : (node?.offsetHeight ?? 0);
      height.current = end;
      resize.current?.cancel();
      if (!reduced && start !== end)
        resize.current = box.animate([{ height: start + 'px' }, { height: end + 'px' }], {
          duration,
          easing: 'cubic-bezier(0.2, 0.78, 0.24, 1)',
          fill: empty ? 'forwards' : 'none',
        });
    }
    const interrupted = node && fade.current?.playState === 'running' && getComputedStyle(node);
    const start = interrupted && { opacity: interrupted.opacity, transform: interrupted.transform };
    fade.current?.cancel();
    if (!node || reduced) {
      if (leaving) replace();
      return;
    }
    const hidden = { opacity: 0, transform: 'translateY(-8px) scale(0.98)' };
    const visible = { opacity: 1, transform: 'none' };
    fade.current = node.animate([start || (leaving ? visible : hidden), leaving ? hidden : visible], {
      duration,
      easing: leaving ? 'ease-in' : 'cubic-bezier(0.2, 0.78, 0.24, 1)',
      fill: 'forwards',
    });
    if (leaving) fade.current.onfinish = replace;
  }, [shown, leaving, empty, compact]);

  return (
    <div ref={slot} className="outcome-slot">
      {shown && (
        <div
          ref={card}
          className="outcome"
          role={typeof shown === 'string' ? 'alert' : 'status'}
          inert={leaving}
        >
          {typeof shown === 'string' ? (
            <MiniCard
              alert
              title="Action unavailable"
              detail={shown}
              symbol={<Steps status="failed" label="Failed" />}
              dismiss={dismiss}
            />
          ) : (
            <MiniCard {...shown} dismiss={dismiss} />
          )}
        </div>
      )}
    </div>
  );
}

const words = (n: number, singular: string) => n + ' ' + singular + (n === 1 ? '' : 's');
export function newOutcome(before: ViewState | undefined, after: ViewState): Update | undefined {
  if (!before?.project || before.project.id !== after.project?.id) return;
  const previous = new Map(before.jobs.map((j) => [j.id, j.status]));
  const finished = after.jobs.filter(
    (j) => ['failed', 'passed', 'exhausted'].includes(j.status) && previous.get(j.id) !== j.status,
  );
  if (!finished.length) return;
  if (finished.length === 1) {
    const job = finished[0];
    const title =
      job.status === 'failed'
        ? 'Check failed'
        : job.status === 'exhausted'
          ? 'Check interrupted'
          : 'Check passed';
    return {
      title,
      detail: job.checkId + ' · ' + duration(job.updatedAt - job.createdAt),
      symbol: <JobGlyph job={job} jobs={after.jobs} view={after.checkView} />,
    };
  }
  const passed = finished.filter((j) => j.status === 'passed').length;
  const issues = finished.length - passed;
  const label = passed + ' passed' + (issues ? ' · ' + words(issues, 'issue') : '');
  return {
    title: words(finished.length, 'check') + ' finished',
    detail: label,
    symbol: <Mosaic items={finished.map((j) => j.status)} label={label} />,
  };
}

export function actionUpdate(action: Action, reply: Reply): Update | undefined {
  const s = reply.state;
  const project = s.project?.name ?? 'Ziportal';
  const route = <Branch label="Connected" />;
  if (action.kind === 'remove-project') {
    return {
      title: 'Project removed',
      detail: 'Your files are still on disk.',
      symbol: <Branch state="offline" label="Tracking stopped" />,
    };
  }
  if (action.kind === 'sync' && reply.transfer) {
    const { changed, removed } = reply.transfer;
    const n = changed + removed;
    const dots: Dot[] = Array.from({ length: Math.min(n, 30) }, (_, i) =>
      i < Math.round((changed / Math.max(1, n)) * Math.min(n, 30)) ? 'passed' : 'failed',
    );
    return {
      title: n ? 'Snapshot synced' : 'Already up to date',
      detail: n ? (
        <>
          {project} · <b className="good">+{changed}</b> <b className="bad">−{removed}</b>
        </>
      ) : (
        project
      ),
      symbol: n ? <Mosaic label={changed + ' changed and ' + removed + ' removed'} items={dots} /> : route,
    };
  }
  if (action.kind === 'check' && !s.lastPlan?.blocked.length) {
    return {
      title: s.lastPlan?.verified ? 'Plan verified' : 'Check plan saved',
      detail: project,
      symbol: <Steps label="Plan" status={s.lastPlan?.verified ? 'passed' : 'pending'} />,
    };
  }
  if (action.kind === 'configure') {
    const paused = !!s.settings.snooze || !s.settings.enabled;
    return {
      title: s.settings.snooze
        ? 'Testing snoozed'
        : !s.settings.enabled
          ? 'Testing off'
          : 'snooze' in action.settings || 'enabled' in action.settings
            ? 'Testing resumed'
            : 'Limits saved',
      detail: 'This device',
      symbol: <Branch state={paused ? 'paused' : 'connected'} label="Testing" />,
    };
  }
  if (reply.message) return { title: reply.message, detail: project, symbol: route };
}
