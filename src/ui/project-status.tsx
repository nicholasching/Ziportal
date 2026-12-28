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
import type { Workspace } from '../app/device-status.js';
import type { GitStatus } from '../app/git-status.js';
import { compareCheckouts, type Lane } from './checkout-comparison.js';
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
  return s.host?.platform === 'macos'
    ? 'Mac'
    : s.host?.platform === 'windows'
      ? 'Windows PC'
      : s.host?.platform === 'linux'
        ? 'Linux PC'
        : 'Paired computer';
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

// Use a single set of lanes for the device rows. The joint only appears
// when recent commits prove a shared base. An isolated dash indicates unknown ancestry.
function CheckoutGraph({ lanes }: { lanes: (Lane | undefined)[] }) {
  const height = lanes.length * 80;
  const center = (i: number) => (i + 0.5) * 80;
  const connected = lanes.flatMap((lane, i) => (lane?.commits !== undefined ? [center(i)] : []));
  const joint = connected.length ? (connected[0] + connected[connected.length - 1]) / 2 : 0;
  const shared = !lanes.some((lane) => lane?.commits);
  const reference = lanes.findIndex(Boolean);
  const paths = lanes.flatMap((lane, i) => {
    if (!lane) return [];
    const y = center(i);
    const direction = Math.sign(y - joint);
    // A shared tip gets one continuous blue connector. Only split the
    // lines into separate colors when the checkouts have distinct commits.
    const d =
      lane.commits === undefined
        ? `M43 ${y} H90`
        : shared
          ? `M30 ${joint} V${y - direction * 15} Q30 ${y} 45 ${y} H90`
          : `M9 ${joint} C30 ${joint} 20 ${y} 44 ${y} H90`;
    const tone = lane.commits === undefined ? 'unknown' : shared || i === reference ? 'reference' : 'peer';
    return [{ i, d, tone, cy: (y / height) * 100 + '%', dots: Math.min(lane.commits ?? 0, 4) }];
  });
  return (
    <svg className="checkout-graph" role="img" aria-label="Git checkout comparison across devices">
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" width="100%" height="100%">
        {paths.map(({ i, d, tone }) => (
          <path key={i} className={tone} d={d} />
        ))}
      </svg>
      {connected.length > 0 && (
        <circle className="joint" cx={shared ? '30%' : '9%'} cy={(joint / height) * 100 + '%'} r={4.5} />
      )}
      {paths.map(({ i, tone, cy, dots }) => (
        <g key={i} className={tone}>
          {Array.from({ length: dots }, (_, j) => (
            <circle key={j} cx={76 - j * 11 + '%'} cy={cy} r={3.5} />
          ))}
          <circle className="checkout-tip" cx="90%" cy={cy} r={5} />
        </g>
      ))}
    </svg>
  );
}

function Tracking({ git }: { git: Repo }) {
  if (!git.upstream) return git.detached ? null : <span>No upstream</span>;
  if (git.ahead === undefined || git.behind === undefined)
    return <span title={git.upstream}>Tracking ref unavailable</span>;
  if (git.ahead || git.behind)
    return (
      <span title={'Compared with ' + git.upstream + ' · Local tracking ref'} className="git-tracking">
        <span>{git.upstream}</span>
        {!!git.ahead && <span aria-label={git.ahead + ' ahead'}>↑{git.ahead}</span>}
        {!!git.behind && <span aria-label={git.behind + ' behind'}>↓{git.behind}</span>}
      </span>
    );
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
  const linked = devices.flatMap((device, index) => {
    const git = device.workspace?.git;
    return device.online && git?.state === 'git' && git.commit ? [{ git, index }] : [];
  });
  const compared = compareCheckouts(linked.map((r) => r.git));
  const lanes = Array<Lane | undefined>(devices.length).fill(undefined);
  compared.forEach((lane, i) => (lanes[linked[i].index] = lane));
  const reference = linked.length ? devices[linked[0].index] : undefined;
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
      <div className={compared.length ? 'checkout-list compared' : 'checkout-list'}>
        {compared.length > 0 && <CheckoutGraph lanes={lanes} />}
        {devices.map((device, i) => {
          const git = device.workspace?.git;
          const Icon = device.local ? Laptop : Monitor;
          const lane = lanes[i];
          return (
            <div key={i} className="source-row">
              <div className="row">
                <Icon aria-hidden="true" />
                <div className="grow">
                  <div className="checkout-name">
                    <strong>{device.name}</strong>
                    {lane?.label && (
                      <span title={lane.label + ' compared with ' + reference?.name}>
                        {lane.label}
                        <span className="sr-only"> compared with {reference?.name}</span>
                      </span>
                    )}
                  </div>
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
