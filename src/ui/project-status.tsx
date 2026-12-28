import {
  ArrowUpRight,
  Check,
  GitBranch,
  GitCommitHorizontal,
  Laptop,
  Layers2,
  Monitor,
  Network,
} from 'lucide-react';
import type { ViewState, Action } from '../desktop/contract.js';
import { defaultDeviceName } from '../device-name.js';
import type { Workspace } from '../app/device-status.js';
import type { GitStatus } from '../app/git-status.js';
import { compareCheckouts } from './checkout-comparison.js';
import './project-status.css';

type Repo = Extract<GitStatus, { state: 'git' }>;
type Device = {
  name: string;
  coordinator?: boolean;
  local?: boolean;
  online: boolean;
  workspace?: Workspace;
};
export function hostName(s: ViewState) {
  return s.host?.name ?? defaultDeviceName(s.host?.platform);
}
const dirty = (g: Repo) => g.conflicts || g.modified || g.staged || g.untracked;

export function RepoLabel({ git }: { git?: GitStatus }) {
  return git?.state === 'git' ? (
    <span className="repo-label">
      <GitBranch aria-hidden="true" />
      <span>{git.branch ?? git.commit ?? 'HEAD'}</span>
      {!!dirty(git) && <i title="Local changes" aria-label="Local changes" />}
    </span>
  ) : null;
}

// One inset for the linked devices. Compare actual checkout tips, independently of upstream refs.
function CheckoutGraph({ devices }: { devices: Device[] }) {
  const linked = devices.flatMap(({ name, online, workspace }) => {
    const git = workspace?.git;
    return online && git?.state === 'git' && git.commit ? [{ name, git }] : [];
  });
  if (linked.length < 2) return null;
  const repos = linked.map((d) => d.git);
  const lanes = compareCheckouts(repos);
  const pair = lanes.length === 2;
  const joint = lanes.flatMap((lane, i) => (lane.commits === undefined ? [] : [i]));
  const height = 30 * lanes.length;
  const y = (i: number) => 15 + 30 * i;
  const origin = joint.length ? y((joint[0] + joint[joint.length - 1]) / 2) : 0;
  const same = lanes.every((lane) => lane.commits === 0);
  // The short arm labels the shared commit. Only the descendant arm
  // has new commits beyond the junction.
  const earlier = pair && joint.length === 2 && !same ? lanes.findIndex((lane) => lane.commits === 0) : -1;
  const forkX = 50;
  const summary = same ? 'Same commit' : pair && !joint.length ? lanes[1].label : undefined;
  // Replay the drawing only when the tips or their known history change between polls.
  const drawing = JSON.stringify(repos.map((repo, i) => [repo.commit, lanes[i].commits]));
  const labels = lanes.map((lane, i) => {
    if (i) return lane.label;
    return pair ? compareCheckouts([repos[1], repos[0]])[1].label : 'Reference';
  });

  return (
    <div
      className="checkout-graph"
      style={{ gridTemplateRows: `repeat(${lanes.length}, var(--lane-height))` }}
      data-history={same ? 'same' : earlier >= 0 ? 'linear' : !joint.length ? 'unknown' : 'branched'}
      role="group"
      aria-label="Git checkout comparison across devices"
    >
      <svg key={drawing} viewBox={`0 0 145 ${height}`} aria-hidden="true" preserveAspectRatio="none">
        {joint.length > 0 && earlier < 0 && (
          <g className="joint">
            <path pathLength={1} d={`M8 ${origin} H24`} />
            <circle cx={8} cy={origin} r={4.3} />
          </g>
        )}
        {lanes.map((lane, i) => {
          const row = y(i);
          const known = lane.commits !== undefined;
          const count = earlier === i ? 0 : Math.min(lane.commits || 1, 6);
          const curve =
            earlier === i
              ? `M8 ${row} H66`
              : earlier >= 0
                ? `M${forkX} ${y(earlier)} C${forkX + 13} ${y(earlier) + (row - y(earlier)) / 3}, 56 ${row}, 80 ${row} H136`
                : known
                  ? `M24 ${origin} C41 ${origin}, 34 ${row}, 57 ${row} H136`
                  : `M108 ${row} H136`;
          const step = earlier >= 0 ? 11 : 14;
          return (
            <g key={i} className={known ? (i ? 'peer' : 'reference') : 'unknown'}>
              <path
                pathLength={1}
                d={curve}
                style={earlier === i ? { animationDelay: '0ms', animationDuration: '100ms' } : undefined}
              />
              {Array.from({ length: count }, (_, n) => (
                <circle
                  className={n ? undefined : 'checkout-tip'}
                  key={n}
                  cx={136 - step * n}
                  cy={row}
                  r={n ? 2.8 : 4.3}
                  style={{ animationDelay: `${410 - 32 * n}ms` }}
                />
              ))}
            </g>
          );
        })}
        {earlier >= 0 && (
          <circle
            className={earlier === 0 ? 'checkout-junction reference' : 'checkout-junction peer'}
            cx={forkX}
            cy={y(earlier)}
            r={4.3}
            style={{ animationDelay: '65ms' }}
          />
        )}
      </svg>
      {linked.map(({ name }, i) => (
        <div className={earlier === i ? 'checkout-lane earlier' : 'checkout-lane'} key={i}>
          <span className="checkout-name" title={name}>
            {name}
          </span>
          {!summary && (
            <span
              className={lanes[i].commits === undefined ? 'unknown' : i ? 'peer' : 'reference'}
              title={
                i || pair
                  ? labels[i] + ' compared with ' + linked[i ? 0 : 1].name
                  : 'Other checkouts are compared with this device'
              }
            >
              {labels[i]}
            </span>
          )}
        </div>
      ))}
      {summary && (
        <span className={same ? 'checkout-summary good' : 'checkout-summary'}>
          {same && <Check size={14} aria-hidden="true" />}
          {summary}
        </span>
      )}
    </div>
  );
}

function Tracking({ git }: { git: Repo }) {
  if (!git.upstream) return git.detached ? null : <span>No upstream</span>;
  if (git.ahead === undefined || git.behind === undefined)
    return <span title={git.upstream}>Tracking ref unavailable</span>;
  if (git.ahead || git.behind) {
    const delta = (n: number, side: string) => n + ' commit' + (n === 1 ? '' : 's') + ' ' + side;
    return (
      <span title={'Compared with ' + git.upstream + ' · Local tracking ref'} className="git-tracking">
        <span>
          {[git.ahead && delta(git.ahead, 'ahead'), git.behind && delta(git.behind, 'behind')]
            .filter(Boolean)
            .join(' · ')}{' '}
          {git.behind ? '' : 'of '}
          {git.upstream}
        </span>
      </span>
    );
  }
  return (
    <span className="in-sync" title={'In sync with ' + git.upstream + ' · Local tracking ref'}>
      <Check aria-hidden="true" />
      <span className="sr-only">In sync with </span>
      <span>{git.upstream}</span>
    </span>
  );
}

function Source({ git, showRemote, open }: { git: Repo; showRemote: boolean; open?: () => void }) {
  const counts = [
    [git.conflicts, 'conflicted'],
    [git.staged, 'staged'],
    [git.modified, 'modified'],
    [git.untracked, 'untracked'],
  ] as const;
  return (
    <div className="git-details">
      <div className="git-line" role="group" aria-label="Git status from local tracking refs">
        <RepoLabel git={git} />
        {!showRemote && git.remote && <span className="sr-only">Repository {git.remote}</span>}
        {git.commit && (
          <code>
            <GitCommitHorizontal />
            {git.commit}
          </code>
        )}
        {git.detached && <span>Detached</span>}
        {dirty(git) ? (
          counts.map(
            ([n, label]) =>
              n > 0 && (
                <span key={label} className={label === 'conflicted' ? 'bad' : ''}>
                  {n} {label}
                </span>
              ),
          )
        ) : (
          <span className="good">Clean</span>
        )}
        <Tracking git={git} />
        {showRemote && git.remote && (
          <span className="git-origin">
            {git.github && open ? (
              <button className="text" title={'Open ' + git.remote} aria-label={git.remote} onClick={open}>
                <span>{git.github}</span>
                <ArrowUpRight aria-hidden="true" />
              </button>
            ) : (
              <span title={git.remote}>{git.remote}</span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

function CopyState({ device, published }: { device: Device; published?: string }) {
  const w = device.workspace;
  if (!device.online) return <span className="copy-state">Offline</span>;
  if (!w) return <span className="copy-state">No report</span>;
  if (w.recovery) return <span className="copy-state bad">Recovery needed</span>;
  if (!w.snapshot)
    return <span className="copy-state">{device.coordinator ? 'Source checkout' : 'No snapshot'}</span>;
  const current = w.snapshot === published;
  return (
    <span className={'copy-state' + (current ? ' current' : '')} title={w.snapshot}>
      <Layers2 aria-hidden="true" />
      {w.snapshot.slice(0, 8)}
      {published && <span>{current ? 'Current' : 'Different'}</span>}
    </span>
  );
}

export function ProjectStatus({ s, run }: { s: ViewState; run: (action: Action) => unknown }) {
  const p = s.project!;
  const devices: Device[] = [
    { name: 'This device', coordinator: p.authority, local: true, online: true, workspace: s.workspace },
  ];
  if (p.authority) {
    for (const device of s.devices.filter((d) => s.previewDevices.includes(d.id)))
      devices.push({
        name: device.name,
        online: device.online && !!s.coordinator,
        workspace: s.reports[device.id]?.workspace,
      });
  } else if (s.projectPaired && s.shared) {
    devices.push({ name: hostName(s), coordinator: true, online: s.connected, workspace: s.host?.workspace });
  }
  // The local checkout comes first so a common origin keeps its trusted local link.
  const repositories = devices.flatMap(({ workspace }) =>
    workspace?.git.state === 'git' ? [workspace.git] : [],
  );
  const sharedRemote = repositories.every((repo) => repo.remote === repositories[0].remote);
  const published = (p.authority ? s.workspace : s.host?.workspace)?.published;
  const canLink = !p.authority && !p.checkout && s.projectPaired && s.shared;
  if (devices.length === 1 && !canLink && s.workspace?.git.state === 'not-git') return null;
  return (
    <section className="card project-status" aria-label="Source and snapshots">
      <div className="row wide">
        <div className="heading">
          <Network />
          Source and snapshots
        </div>
        {published && (
          <small title={published}>
            Verified · <code>{published.slice(0, 8)}</code>
          </small>
        )}
      </div>
      <div className="checkout-list">
        {devices.map((device, i) => {
          const git = device.workspace?.git;
          const Icon = device.local ? Laptop : Monitor;
          return (
            <div key={i} className="source-row">
              <div className="row">
                <Icon aria-hidden="true" />
                <div className="grow">
                  <strong title={device.name}>{device.name}</strong>
                  {git && git.state !== 'git' && (
                    <small>
                      {
                        {
                          unmanaged: device.workspace?.snapshot ? 'Offline copy' : 'No linked checkout',
                          'not-git': 'Folder without Git',
                          loading: 'Reading Git status…',
                          unavailable: 'Git status unavailable',
                        }[git.state]
                      }
                    </small>
                  )}
                </div>
                <CopyState device={device} published={published} />
              </div>
              {git?.state === 'git' && (
                <Source
                  git={git}
                  showRemote={!sharedRemote || git === repositories[0]}
                  open={device.local ? () => run({ kind: 'open-github' }) : undefined}
                />
              )}
            </div>
          );
        })}
      </div>
      <CheckoutGraph devices={devices} />
      {canLink && (
        <div className="source-row row">
          <small className="grow">
            Link an existing checkout outside the snapshot folder to show Git status. Review project trust
            again after linking.
          </small>
          <button onClick={() => run({ kind: 'link-checkout' })}>
            <GitBranch />
            Link checkout
          </button>
        </div>
      )}
    </section>
  );
}
