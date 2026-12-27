import {
  ArrowUpRight,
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

// The fork is a comparison of the last known tracking ref and local HEAD.
// A node represents one commit up to the drawing limit. Counts remain exact.
function Comparison({ git }: { git: Repo }) {
  const { ahead, behind, upstream, branch } = git;
  if (!upstream || ahead === undefined || behind === undefined) return null;
  if (!ahead && !behind) return null;
  return (
    <div className="comparison" title="Compared with locally stored Git refs">
      <svg viewBox="0 0 140 54" aria-hidden="true">
        <path d="M8 27H24" className="joint" />
        <circle cx={8} cy={27} r={4} className="joint" />
        {[ahead, behind].map((count, index) => {
          const y = index ? 42 : 12;
          const total = Math.min(count, 6);
          return (
            <g key={index} className={index ? 'upstream-ref' : 'local-ref'}>
              <path d={`M24 27 C39 27,33 ${y},54 ${y} H130`} className={!count ? 'ref-empty' : ''} />
              {Array.from({ length: total }, (_, n) => (
                <circle key={n} cx={130 - (total - n - 1) * 14} cy={y} r={4} />
              ))}
            </g>
          );
        })}
      </svg>
      <div className="ref-names">
        <span title={branch}>{branch}</span>
        <span title={upstream}>{upstream}</span>
      </div>
      <div className="ref-count">
        <span>{ahead} ahead</span>
        <span>{behind} behind</span>
      </div>
    </div>
  );
}

function Tracking({ git }: { git: Repo }) {
  if (!git.upstream) return git.detached ? null : <span>No upstream</span>;
  if (git.ahead === undefined || git.behind === undefined)
    return <span title={git.upstream}>Tracking ref unavailable</span>;
  if (git.ahead || git.behind) return null;
  return (
    <span className="in-sync" title={'In sync with ' + git.upstream + ' · Local tracking ref'}>
      In sync<span className="sr-only"> with {git.upstream}</span>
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
      <Comparison git={git} />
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
      {devices.map((device, i) => {
        const git = device.workspace?.git;
        const Icon = device.local ? Laptop : Monitor;
        return (
          <div key={i} className="source-row">
            <div className="row">
              <Icon aria-hidden="true" />
              <div className="grow">
                <strong>{device.name}</strong>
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
