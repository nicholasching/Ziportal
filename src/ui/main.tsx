import { ProjectStatus, RepoLabel, hostName } from './project-status.js';
import { Verification, VerificationRules, levels } from './verification.js';
import { changedOutcome, recipeChanges } from './proposal-changes.js';
import { PreviewHeading } from './preview-setup.js';
import { PreviewButton } from './preview-button.js';
import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Activity,
  AlertCircle,
  Archive,
  ArrowRight,
  Box,
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Clock3,
  Code2,
  Copy,
  Cpu,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Laptop,
  LayoutGrid,
  Link2,
  Monitor,
  Moon,
  PanelLeftOpen,
  Plus,
  Power,
  RefreshCw,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Wifi,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import type { Action, Invite, Page, Reply, ViewState } from '../desktop/contract.js';
import { defaultDeviceName, deviceName, deviceNameLimit } from '../device-name.js';
import type { PreviewProfile } from '../storage/types.js';
import { Outcome, newOutcome, actionUpdate, type Update } from './cards.js';
import { Branch, Steps, Mosaic } from './glyphs.js';
import { Checks, ActivityPage } from './tracking.js';
import { groupJobs, issue } from './timeline.js';
import { ScriptReview } from './script-review.js';
import { SourceAllowlist } from './source-allowlist.js';
import { Dropdown } from './dropdown.js';
import './style.css';
import './dropdown.css';
import './device-tree.css';

const compact = new URLSearchParams(location.search).has('panel');
const api = window.ziportal;
type Run = (action: Action) => Promise<Reply | undefined>;
interface Screen {
  s: ViewState;
  run: Run;
}
const pages: Array<[Page, string, LucideIcon]> = [
  ['overview', 'Overview', LayoutGrid],
  ['activity', 'Activity', Activity],
  ['devices', 'Devices', Laptop],
  ['snapshots', 'Snapshots', Archive],
  ['rules', 'Test rules', ShieldCheck],
  ['settings', 'Settings', SlidersHorizontal],
];
const platformName: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
  macos: 'macOS',
  windows: 'Windows',
  any: 'Any device',
};
const ago = (t: number) => {
  const seconds = Math.max(0, (Date.now() - t) / 1000);
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' hr ago';
  return new Date(t).toLocaleDateString();
};
const short = (s?: string) => s?.slice(0, 8);
function Logo() {
  return <div className="logo">Ziportal</div>;
}
function Badge({ tone = 'quiet', children }: { tone?: string; children: ReactNode }) {
  return <span className={'badge ' + tone}>{children}</span>;
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      className="toggle"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}
function Confirm({
  label,
  accept,
  title,
  children,
  onConfirm,
  danger = false,
  disabled = false,
}: {
  label: string;
  accept?: string;
  title: string;
  children: ReactNode;
  onConfirm: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className={danger ? 'danger' : ''}
        disabled={disabled}
        onClick={() => modal.current?.showModal()}
      >
        {label}
      </button>
      <dialog ref={modal} aria-label={title}>
        <form method="dialog" className="form">
          <div className="decision">
            {danger ? (
              <Branch state="paused" label="Access change" />
            ) : (
              <Steps status="pending" label="Awaiting confirmation" />
            )}
            <h2>{title}</h2>
          </div>
          <p>{children}</p>
          <div className="buttons">
            <button value="cancel" autoFocus>
              Cancel
            </button>
            <button
              value="confirm"
              disabled={disabled}
              className={danger ? 'destructive' : 'primary'}
              onClick={() => onConfirm()}
            >
              {accept ?? label}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
function Projects({ s, run }: Screen) {
  return (
    <div className="picker">
      <Box size={17} />
      <Dropdown
        aria-label="Active project"
        title={s.project?.name}
        value={s.project?.id ?? ''}
        onChange={(e) => run({ kind: 'select', id: e.target.value })}
      >
        {!s.project && <option value="">No project</option>}
        {s.projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Dropdown>
    </div>
  );
}

function Welcome({ run }: { run: Run }) {
  return (
    <div className="welcome">
      <div className="pair-art">
        <Laptop />
        <span />
        <Monitor />
      </div>
      <h2>Connect your first project</h2>
      <p>Add a checkout on this device or pair with a coordinator that already has your project.</p>
      <div className="buttons">
        <button className="primary" onClick={() => run({ kind: 'add' })}>
          <FolderPlus />
          Add project
        </button>
        <button onClick={() => run({ kind: 'manage', page: 'devices' })}>
          <Link2 />
          Pair device
        </button>
      </div>
      {!compact && (
        <button className="text" onClick={() => run({ kind: 'sample' })}>
          Create Atlas example
          <ArrowRight />
        </button>
      )}
    </div>
  );
}

interface PreviewRequest {
  openSetup?: boolean;
  onSetupHandled?: () => void;
}

function Preview({ s, run, ...request }: Screen & PreviewRequest) {
  const p = s.project!;
  const inaccessible = !p.authority && (!s.projectPaired || s.denied);
  if (inaccessible || !s.shared)
    return (
      <section className="preview card">
        <div className="row wide">
          <div className="grow">
            {!compact && <strong>Live preview</strong>}
            <small>
              {inaccessible ? 'Pair again to open previews.' : 'This pairing includes fixture checks only.'}
            </small>
          </div>
          <button className="text" onClick={() => run({ kind: 'manage', page: 'devices' })}>
            <Link2 />
            Manage pairing
          </button>
        </div>
      </section>
    );
  return (
    <>
      {!p.trusted && (
        <section className="access-review" aria-labelledby="access-title">
          <span className="access-icon">
            <ShieldAlert aria-hidden="true" />
          </span>
          <div>
            <strong id="access-title">Revision {p.version} needs review</strong>
            <small>Project scripts and previews need your permission on this device.</small>
          </div>
          <button className="primary" onClick={() => run({ kind: 'manage', page: 'rules' })}>
            Review project access
            <ArrowRight aria-hidden="true" />
          </button>
        </section>
      )}
      {p.trusted && s.proposals.length > 0 && (
        <section className="access-review" aria-label="Proposed test rules">
          <span className="access-icon">
            <GitBranch aria-hidden="true" />
          </span>
          <div>
            <strong>
              {s.proposals.length === 1
                ? 'New test rules proposed'
                : s.proposals.length + ' proposals to review'}
            </strong>
            <small>Compare the changes with revision {p.version}.</small>
          </div>
          <button onClick={() => run({ kind: 'manage', page: 'rules' })}>
            Review changes <ArrowRight aria-hidden="true" />
          </button>
        </section>
      )}
      <PreviewControls s={s} run={run} {...request} />
    </>
  );
}

function PreviewControls({ s, run, ...request }: Screen & PreviewRequest) {
  const p = s.project!;
  const remote = s.devices.filter((w) => s.previewDevices.includes(w.id));
  const source = s.sessions.find((a) => a.id === s.selected);
  return (
    <section className="preview card">
      {!compact && (
        <PreviewHeading
          key={JSON.stringify([p.id, s.selected, s.selectedDevice])}
          s={s}
          run={run}
          compact={compact}
          {...request}
        />
      )}
      <div className="preview-grid">
        <Field label="Source session">
          <div className="picker">
            <GitBranch />
            <Dropdown
              aria-label="Source session"
              title={source?.name}
              value={s.selected ?? ''}
              onChange={(e) => run({ kind: 'preferences', session: e.target.value })}
            >
              {!s.selected && (
                <option value="">{s.sessions.length ? 'Choose a session' : 'No source available'}</option>
              )}
              {s.sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.name}
                </option>
              ))}
            </Dropdown>
          </div>
        </Field>
        <div className="field" role="group" aria-label="Local profile">
          <span>{remote.length ? 'Preview profile' : 'Profile on this device'}</span>
          <div className="segmented">
            {(['default', 'sandbox'] as PreviewProfile[]).map((profile) => (
              <button
                key={profile}
                type="button"
                aria-pressed={s.profile === profile}
                onClick={() => run({ kind: 'preferences', profile })}
              >
                {profile === 'default' ? 'Default' : 'Sandbox'}
              </button>
            ))}
          </div>
        </div>
      </div>
      {remote.length > 0 && (
        <Field label="Open on">
          <Dropdown
            value={s.selectedDevice ?? ''}
            onChange={(e) => run({ kind: 'preferences', device: e.target.value })}
          >
            <option value="">This device</option>
            {/* Chromium clones the selected option. Replace it when its label changes
                so a reconnect updates the face without closing or refocusing the picker. */}
            {remote.map((d) => (
              <option value={d.id} key={`${d.id}:${d.online}:${d.name}`}>
                {d.name}
                {!d.online ? ' · offline' : ''}
              </option>
            ))}
          </Dropdown>
        </Field>
      )}
      <PreviewButton
        key={JSON.stringify([p.id, s.selectedDevice, s.selected, s.profile])}
        s={s}
        run={run}
        compact={compact}
      />
    </section>
  );
}

function Testing({ s, run }: Screen) {
  const { settings, deviceQueue, runningHere } = s;
  const { pending, blocked, reasons } = deviceQueue;
  const snooze = settings.snooze;
  const paused = !!snooze || !settings.enabled;
  const limited = settings.batteryCutoff !== null && !s.power.plugged;
  const low = limited && s.power.percent !== undefined && s.power.percent <= settings.batteryCutoff!;
  const unknown = limited && (s.power.plugged === undefined || s.power.percent === undefined);
  const description =
    snooze === 'plugged'
      ? 'Until plugged in'
      : snooze === 'manual'
        ? 'Until resumed'
        : snooze
          ? 'Until ' + new Date(snooze).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
          : !settings.enabled
            ? 'Testing off'
            : unknown
              ? 'Power level unknown'
              : low
                ? 'Battery cutoff'
                : s.project && !s.project.authority && !s.projectPaired
                  ? 'Project not paired'
                  : s.project && !s.project.authority && !s.connected
                    ? 'Coordinator offline'
                    : s.runtime.issue || (s.project && !s.project.trusted)
                      ? 'Fixture checks only'
                      : undefined;
  const activity = runningHere
    ? runningHere + (runningHere === 1 ? ' check' : ' checks') + ' running'
    : 'Idle';
  const queue = pending > 0 && (
    <span className={'device-queue ' + (blocked ? 'wait' : 'blue')}>{pending} pending on this device</span>
  );
  return (
    <div className="tools">
      <div className="row test-status">
        <Cpu />
        <div className="grow">
          <strong>{snooze ? 'Tests snoozed' : 'Automated tests'}</strong>
          <small role="status">
            {compact ? (
              <>
                <span className={'device-activity' + (runningHere ? ' blue' : '')}>
                  {activity}
                  {!pending && ' on this device'}
                </span>
                {queue && <> · {queue}</>}
                {description && (!pending || paused) && <span className="test-condition">{description}</span>}
              </>
            ) : queue ? (
              <>
                {paused && description + ' · '}
                {queue}
              </>
            ) : (
              (description ?? 'Ready for checks')
            )}
          </small>
        </div>
        {snooze ? (
          <button className="text" onClick={() => run({ kind: 'configure', settings: { snooze: null } })}>
            Resume
          </button>
        ) : (
          <Toggle
            label="Automated tests"
            checked={settings.enabled}
            onChange={(enabled) => run({ kind: 'configure', settings: { enabled } })}
          />
        )}
        {blocked && !paused && reasons.length > 0 && (
          <ul className="queue-reasons" aria-label="Why checks are waiting on this device">
            {reasons.map(({ count, message }) => (
              <li key={message}>
                {reasons.length === 1 ? (
                  <Clock3 aria-hidden="true" />
                ) : (
                  <b>
                    {count}
                    <span className="sr-only">{count === 1 ? ' check' : ' checks'}</span>
                  </b>
                )}
                <span>{message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {!snooze && settings.enabled && (
        <div className="row snooze">
          <Moon />
          <div className="grow">Snooze testing</div>
          <Dropdown
            className="inline-select"
            disabled={!settings.enabled}
            aria-label="Snooze duration"
            value=""
            onChange={(e) => {
              const v = e.target.value;
              void run({
                kind: 'configure',
                settings: { snooze: v === 'manual' || v === 'plugged' ? v : Date.now() + Number(v) * 60000 },
              });
            }}
          >
            <option value="" disabled>
              Choose…
            </option>
            <option value="30">30 min</option>
            <option value="60">1 hour</option>
            <option value="plugged">Until plugged in</option>
            <option value="manual">Until resumed</option>
          </Dropdown>
        </div>
      )}
      {!!runningHere && (!settings.enabled || snooze || low || unknown) && (
        <div className="row">
          <small className="grow">
            {compact
              ? 'Current checks will finish'
              : 'Finishing ' + runningHere + ' active check' + (runningHere === 1 ? '' : 's')}
          </small>
          <Confirm
            label="Interrupt"
            title="Interrupt running checks?"
            onConfirm={() => run({ kind: 'interrupt' })}
          >
            Ziportal will ask to requeue checks running in this companion. Interrupted attempts count toward
            the retry limit.
          </Confirm>
        </div>
      )}
    </div>
  );
}

function SnapshotRow({ s, run }: Screen) {
  return (
    <div className="row">
      <Archive />
      <div className="grow">
        <strong>Local snapshot</strong>
        <small>
          {s.store?.snapshotId
            ? short(s.store.snapshotId) + ' · ' + ago(s.store.updatedAt!)
            : s.store
              ? 'Ready to sync'
              : 'No folder linked'}
        </small>
      </div>
      {s.store?.snapshotId && (
        <button className="icon" title="Open snapshot folder" onClick={() => run({ kind: 'open-folder' })}>
          <FolderOpen />
        </button>
      )}
      <button
        className="text"
        disabled={!!s.store && !canSync(s)}
        onClick={() => run({ kind: s.store ? 'sync' : 'link' })}
      >
        {s.store ? 'Sync' : 'Link folder'}
      </button>
    </div>
  );
}

function canSync(s: ViewState) {
  return s.shared && s.project?.trusted && (s.project.authority || s.connected);
}

function Panel({ s, run, children }: Screen & { children?: ReactNode }) {
  const content = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = content.current!;
    const fit = () => api.fitPanel(Math.ceil(element.getBoundingClientRect().height));
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    fit();
    return () => observer.disconnect();
  }, []);
  const count = s.jobs.filter((j) => ['pending', 'running'].includes(j.status)).length;
  // Older coordinators send only history. Standalone projects use their newest snapshot.
  const recent = s.planCounts ? [] : groupJobs(s.jobs, s.jobs.find((j) => j.planId)?.id);
  const failures = s.planCounts?.issues ?? recent.filter(issue).length;
  const passed = s.planCounts?.passed ?? recent.filter((j) => j.status === 'passed').length;
  return (
    <main className="compact" ref={content}>
      <header>
        {s.project ? <Projects s={s} run={run} /> : <Logo />}
        <button
          className="icon"
          title="Open settings"
          onClick={() => run({ kind: 'manage', page: 'settings' })}
        >
          <Settings2 />
        </button>
      </header>
      {children}
      {s.project ? (
        <>
          <Preview s={s} run={run} />
          <div className="controls">
            <SnapshotRow s={s} run={run} />
            <Testing s={s} run={run} />
          </div>
          <button className="summary" onClick={() => run({ kind: 'manage', page: 'activity' })}>
            {s.jobs.length ? (
              <Mosaic
                label="Recent check outcomes"
                items={s.jobs
                  .slice(0, 30)
                  .map((j) => j.status)
                  .reverse()}
              />
            ) : (
              <Activity />
            )}
            <strong className="clip">{count ? count + ' active in project' : 'Check activity'}</strong>
            <span>
              {failures ? failures + ' issue' + (failures === 1 ? '' : 's') : passed + ' completed'}
            </span>
            <ChevronRight />
          </button>
        </>
      ) : (
        <Welcome run={run} />
      )}
      <footer>
        <button className="text" onClick={() => run({ kind: 'manage', page: 'overview' })}>
          <PanelLeftOpen />
          Open Ziportal
        </button>
        <button className="icon" title="Quit Ziportal" onClick={() => run({ kind: 'quit' })}>
          <Power />
        </button>
      </footer>
    </main>
  );
}

function Overview({ s, run, ...request }: Screen & PreviewRequest) {
  const p = s.project;
  if (!p) return <Welcome run={run} />;
  const plan = s.lastPlan;
  return (
    <>
      <div className="title">
        <div className="grow">
          <h1 title={p.name}>{p.name}</h1>
          <p>
            {p.authority ? 'Local project' : s.projectPaired ? 'Paired project' : 'Offline project'} ·{' '}
            {s.rules?.suites.every((s) => !s.script) ? 'Fixture checks only' : 'Policy v' + p.version}
            <RepoLabel git={s.workspace?.git} />
          </p>
        </div>
        {p.authority && <Verification key={p.id} s={s} run={run} />}
      </div>
      <Preview s={s} run={run} {...request} />
      <div className="columns lower">
        <section className="card">
          <Testing s={s} run={run} />
        </section>
        <section className="card">
          <SnapshotRow s={s} run={run} />
          <button className="link-row" onClick={() => run({ kind: 'manage', page: 'devices' })}>
            <Laptop />
            Devices
            <span className="grow right">
              {p.authority
                ? s.devices.filter((d) => d.online).length + ' online'
                : !s.projectPaired
                  ? 'Not paired'
                  : s.connected
                    ? 'Connected'
                    : s.denied
                      ? 'Access denied'
                      : 'Offline'}
            </span>
            <ChevronRight />
          </button>
        </section>
      </div>
      {plan && (
        <div className="gate row">
          {plan.verified ? <CircleCheck className="good" /> : <CircleDashed />}
          <span className="grow">
            {plan.verified
              ? 'Plan verified'
              : (plan.blocked[0] ??
                (plan.failed
                  ? plan.failed + ' failed'
                  : plan.manualPending
                    ? 'Visual review required'
                    : plan.pending + (plan.pending === 1 ? ' check pending' : ' checks pending')))}{' '}
            · {levels[plan.milestone]} · {short(plan.snapshotId)}
            {plan.promotedBy?.length ? ' · Raised by ' + plan.promotedBy.join(', ') : ''}
          </span>
          {plan.manualPending && (
            <button onClick={() => run({ kind: 'confirm', id: plan.id })}>Confirm review</button>
          )}
        </div>
      )}
      <Checks s={s} run={run} compact />
    </>
  );
}

function DeviceRole({
  device,
  project,
  run,
}: {
  device: ViewState['devices'][number];
  project: string;
  run: Run;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const admin = device.role === 'admin';
  if (!device.sourceAccess)
    return (
      <span className="badge quiet" title="Only devices with source access can be Admins">
        Runner
      </span>
    );
  const title = admin ? 'Change to Runner?' : 'Make this device an Admin?';
  return (
    <>
      <Dropdown
        className="role-picker"
        aria-label={'Role for ' + device.name}
        value={device.role}
        onChange={() => dialog.current?.showModal()}
      >
        <option value="runner">Runner</option>
        <option value="admin">Admin</option>
      </Dropdown>
      <dialog ref={dialog} aria-label={title} className="role-dialog">
        <form method="dialog" className="form">
          <div className="decision">
            <ShieldCheck />
            <h2>{title}</h2>
          </div>
          <p>
            {admin ? (
              <>
                {' '}
                <b>{device.name}</b> can still run checks for {project}. It will lose permission to approve
                test rules. Current trust stays in place.
              </>
            ) : (
              <>
                When <b>{device.name}</b> approves new test rules for <b>{project}</b>, this coordinator will
                automatically trust that revision. It can run project scripts and share allowlisted files.
              </>
            )}
          </p>
          <div className="buttons">
            <button value="cancel" autoFocus>
              Cancel
            </button>
            <button
              className="primary"
              value="confirm"
              onClick={() => run({ kind: 'device-role', id: device.id, role: admin ? 'runner' : 'admin' })}
            >
              {admin ? 'Change to Runner' : 'Make Admin'}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}

function Devices({ s, run }: Screen) {
  const peers = s.devices.filter((device) => device.invitationId);
  const onlinePeer = (device: ViewState['devices'][number]) =>
    !!s.coordinator && device.online && !device.revoked;
  const connected = (s.projectPaired && s.connected) || peers.some(onlinePeer);
  const networkLabel = connected
    ? 'Connected to network'
    : s.projectPaired
      ? s.denied
        ? 'Disconnected'
        : 'Reconnecting'
      : s.coordinator
        ? 'Waiting for devices'
        : s.listening
          ? 'Reconnecting'
          : s.lastAddress
            ? 'Sharing off'
            : 'Standalone';
  const [invite, setInvite] = useState<Invite>();
  const [source, setSource] = useState(false);
  const others = s.projects.filter((p) => p.authority && p.id !== s.project?.id);
  const [also, setAlso] = useState<string[]>([]);
  const [privateNet, setPrivateNet] = useState(s.tailnet);
  const [copied, setCopied] = useState(false);
  const openInvite =
    invite &&
    s.coordinator === invite.url &&
    Date.now() < invite.expiresAt &&
    !s.devices.some((d) => d.invitationId === invite.invitationId);
  const pair = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    await run({
      kind: 'pair',
      url: String(form.get('url')).trim(),
      code: String(form.get('code')).trim(),
      name: String(form.get('name')).trim(),
    });
  };
  return (
    <>
      <div className="title">
        <h1>Devices</h1>
      </div>
      <section className="card">
        <div className="heading">
          <Laptop />
          Connected devices
        </div>
        <ul className="device-tree" aria-label="Connections from this device">
          <li className="row device-node" data-link="local">
            <span className="device-point" aria-hidden="true" />
            <div className="grow">
              <strong>This device</strong>
              <small>
                {platformName[s.platform]} ·{' '}
                {s.project?.authority
                  ? 'Coordinator and worker'
                  : s.deviceRole === 'admin'
                    ? 'Admin'
                    : s.deviceRole === 'runner'
                      ? 'Runner'
                      : 'Local companion'}
              </small>
            </div>
            <Badge tone={connected ? 'good' : 'quiet'}>{networkLabel}</Badge>
          </li>
          {s.projectPaired && (
            <li
              className="row device-node"
              data-coordinator
              data-link={s.denied ? 'revoked' : s.connected ? 'online' : 'offline'}
            >
              <span className="device-point" aria-hidden="true" />
              <div className="grow">
                <strong title={hostName(s)}>{hostName(s)}</strong>
                <small>
                  {[s.host && platformName[s.host.platform], s.host?.arch, 'Coordinator']
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </div>
              <Badge tone={s.connected ? 'good' : 'quiet'}>
                {s.connected ? 'Online' : s.denied ? 'Revoked' : 'Offline'}
              </Badge>
            </li>
          )}
          {peers.map((d) => {
            const online = onlinePeer(d);
            return (
              <li
                key={d.id}
                className="row device-node"
                data-link={d.revoked ? 'revoked' : online ? 'online' : 'offline'}
              >
                <span className="device-point" aria-hidden="true" />
                <div className="grow">
                  <strong title={d.name}>{d.name}</strong>
                  <small>
                    {d.revoked
                      ? 'Access removed'
                      : d.capabilities
                        ? [
                            platformName[d.capabilities.platform],
                            d.capabilities.arch,
                            d.capabilities.unavailable,
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        : 'Awaiting capabilities'}
                  </small>
                </div>
                <Badge tone={online ? 'good' : 'quiet'}>
                  {d.revoked ? 'Revoked' : online ? 'Online' : 'Offline'}
                </Badge>
                {d.role && s.project?.authority && (
                  <DeviceRole
                    key={s.project.id + d.id + d.role}
                    device={d}
                    project={s.project.name}
                    run={run}
                  />
                )}
                {!d.revoked && (
                  <Confirm
                    danger
                    label="Revoke"
                    title="Revoke device access?"
                    onConfirm={() => run({ kind: 'revoke', id: d.id })}
                  >
                    {d.name} will lose access to all paired projects. Any assigned checks will return to the
                    queue.
                  </Confirm>
                )}
              </li>
            );
          })}
        </ul>
        {s.lastAddress && (
          <div className="row line">
            <Server />
            <div className="grow">
              <strong>
                {s.coordinator ? 'Sharing enabled' : s.listening ? 'Reconnecting' : 'Sharing stopped'}
              </strong>
              <small className="path">{s.coordinator ?? s.lastAddress}</small>
            </div>
            {s.listening ? (
              <Confirm
                label="Stop sharing"
                title="Stop sharing on this device?"
                onConfirm={() => run({ kind: 'stop-sharing' })}
              >
                This pauses the coordinator for all projects and closes remote previews. Paired devices can
                reconnect when sharing resumes.
              </Confirm>
            ) : (
              <button onClick={() => run({ kind: 'start-sharing' })}>Resume sharing</button>
            )}
          </div>
        )}
      </section>
      <div className={s.project?.authority ? 'columns align-start' : 'companion-settings'}>
        {s.project?.authority && (
          <section className="card form">
            <div className="heading">
              <Link2 />
              Invite a device
            </div>
            <p>
              Pair a companion with <b>{s.project.name}</b>. Each code works once and expires in five minutes.
            </p>
            {others.length > 0 && (
              <details>
                <summary>Include other projects {also.length ? '(' + also.length + ')' : ''}</summary>
                {others.map((project) => (
                  <label className="checkbox" key={project.id}>
                    <input
                      type="checkbox"
                      disabled={openInvite}
                      checked={also.includes(project.id)}
                      onChange={(e) => {
                        setInvite(undefined);
                        setAlso(
                          e.target.checked ? [...also, project.id] : also.filter((i) => i !== project.id),
                        );
                      }}
                    />
                    {project.name}
                  </label>
                ))}
              </details>
            )}
            <label className="checkbox">
              <input
                type="checkbox"
                checked={privateNet}
                disabled={!s.tailnet || openInvite}
                onChange={(e) => {
                  setInvite(undefined);
                  setPrivateNet(e.target.checked);
                }}
              />
              Use Tailscale
            </label>
            {!privateNet && <small>Loopback only. Other computers cannot connect.</small>}
            <label className="checkbox">
              <input
                type="checkbox"
                disabled={openInvite}
                checked={source}
                onChange={(e) => {
                  setInvite(undefined);
                  setSource(e.target.checked);
                }}
              />
              Share source, checks and previews
            </label>
            <small>
              {source
                ? 'Share source, Git and snapshot status. Run approved checks and allow optional remote previews.'
                : 'Only built-in fixtures and project results are shared.'}
            </small>
            {!openInvite && (
              <button
                className="primary"
                onClick={async () => {
                  const reply = await run({ kind: 'invite', source, tailnet: privateNet, also });
                  setInvite(reply?.invite);
                  setCopied(false);
                }}
              >
                Create pairing code
              </button>
            )}
            {openInvite && (
              <div className="pair-code">
                <code>{invite.url}</code>
                <strong>{invite.code}</strong>
                <button
                  onClick={async () => {
                    await navigator.clipboard.writeText(invite.url + ' ' + invite.code);
                    setCopied(true);
                  }}
                >
                  {copied ? <Check /> : <Copy />}
                  {copied ? 'Copied' : 'Copy details'}
                </button>
                <button
                  className="text"
                  onClick={async () => {
                    if (await run({ kind: 'cancel-invite', id: invite.invitationId })) setInvite(undefined);
                  }}
                >
                  Cancel code
                </button>
              </div>
            )}
          </section>
        )}
        <section className="card">
          {s.paired ? (
            <div className="form">
              <div className="heading">
                <Server />
                Paired coordinator
              </div>
              <p>{s.connected ? 'Catalog connected' : s.denied ? 'Access denied' : 'Waiting to reconnect'}</p>
              <div className="buttons paired-actions">
                <button onClick={() => run({ kind: 'refresh' })}>
                  <RefreshCw />
                  Refresh projects
                </button>
                <Confirm
                  danger
                  label="Disconnect"
                  title="Disconnect this device?"
                  onConfirm={() => run({ kind: 'disconnect' })}
                >
                  Local snapshot folders will stay on this device. Connecting again requires a new pairing
                  code.
                </Confirm>
              </div>
              {s.project && !s.project.authority && s.shared && (
                <div className="row">
                  <div className="grow">
                    Allow remote previews
                    <small>Accept preview requests for {s.project.name} on this device.</small>
                  </div>
                  <Toggle
                    checked={s.allowRemote}
                    label="Allow remote previews"
                    onChange={(allowRemote) => run({ kind: 'preferences', allowRemote })}
                  />
                </div>
              )}
            </div>
          ) : (
            <form className="form" onSubmit={pair}>
              <div className="heading">
                <Wifi />
                Join a coordinator
              </div>
              <Field label="Coordinator URL">
                <input type="url" placeholder="http://100.x.x.x:45822" required name="url" />
              </Field>
              <Field label="One-time code">
                <input required autoComplete="off" placeholder="XXXX-XXXX-XXXX-XXXX" name="code" />
              </Field>
              <Field label="This device">
                <input
                  required
                  maxLength={deviceNameLimit}
                  name="name"
                  defaultValue={s.deviceName ?? defaultDeviceName(s.platform)}
                />
              </Field>
              <small>This name appears on all paired devices.</small>
              <button type="submit">
                Pair device
                <ArrowRight />
              </button>
            </form>
          )}
        </section>
      </div>
    </>
  );
}

function Snapshots({ s, run }: Screen) {
  const [name, setName] = useState('');
  const [preview, setPreview] = useState(false);
  if (!s.project) return <Welcome run={run} />;
  return (
    <>
      <div className="title">
        <h1>Snapshots</h1>
      </div>
      <ProjectStatus s={s} run={run} />
      <section className="card form">
        <div className="heading">
          <Folder />
          Local snapshot folder
        </div>
        <p className="path">{s.project.store ?? 'Choose a new or empty folder outside your checkout.'}</p>
        {s.rules?.smoke && <small>Sync runs {s.rules.smoke} in staging before switching versions.</small>}
        {!s.shared && <p>Pair with source access to sync snapshots.</p>}
        {s.store?.recoveryPending && (
          <div className="warning row">
            <span className="grow">An update was interrupted. Close the running copy before recovery.</span>
            <button onClick={() => run({ kind: 'recover' })}>Recover locally</button>
          </div>
        )}
        {s.store?.snapshotId && (
          <div className="row">
            <Badge tone="good">
              <Check />
              Installed
            </Badge>
            <code>{short(s.store.snapshotId)}</code>
            <small>{ago(s.store.updatedAt!)}</small>
          </div>
        )}
        <div className="buttons">
          <button
            className="primary"
            disabled={!!s.store && !canSync(s)}
            onClick={() => run({ kind: s.store ? 'sync' : 'link' })}
          >
            {s.store ? (
              <>
                <RefreshCw />
                Sync verified
              </>
            ) : (
              <>
                <FolderPlus />
                Link folder
              </>
            )}
          </button>
          {s.store?.snapshotId && (
            <button onClick={() => run({ kind: 'open-folder' })}>
              <FolderOpen />
              Open folder
            </button>
          )}
          {s.store?.previousId && (
            <Confirm
              label="Roll back"
              title="Restore the previous snapshot?"
              onConfirm={() => run({ kind: 'rollback' })}
            >
              The working source will switch to {short(s.store.previousId)}. Application profiles stay
              unchanged.
            </Confirm>
          )}
          {s.store && canSync(s) && (
            <Confirm
              label="Sync preview"
              title="Allow an unverified version?"
              accept="Sync latest"
              onConfirm={() => run({ kind: 'sync', preview: true })}
            >
              The newest published code may include changes that have not passed verification. Close any
              running copy before syncing.
            </Confirm>
          )}
        </div>
      </section>
      {s.project.authority && (
        <section className="card form">
          <div className="heading">
            <Archive />
            Publish a checkpoint
          </div>
          <p>
            {s.publication
              ? 'Latest · ' + s.publication.name + ' · ' + short(s.publication.snapshotId)
              : 'No snapshot published yet.'}
          </p>
          {s.lastPlan?.verified && !preview && (
            <small>
              Publishing the exact source from plan {short(s.lastPlan.id)} · {short(s.lastPlan.snapshotId)}
              {s.rules?.suites.every((c) => !c.script) ? ' · Fixture checks only' : ''}
            </small>
          )}
          <Field label="Snapshot name">
            <input
              maxLength={80}
              placeholder="Checkpoint name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <label className="checkbox">
            <input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} />
            Publish the current source as an unverified preview
          </label>
          <div className="buttons">
            <button
              className="primary"
              disabled={!name.trim() || (!preview && !s.lastPlan?.verified)}
              onClick={() => run({ kind: 'publish', name, planId: preview ? undefined : s.lastPlan?.id })}
            >
              Publish {preview ? 'preview' : 'verified snapshot'}
            </button>
            {!s.lastPlan?.verified && (
              <button onClick={() => run({ kind: 'check', full: true })}>Run full verification</button>
            )}
          </div>
        </section>
      )}
    </>
  );
}

function ProposalCard({ s, run, p }: Screen & { p: ViewState['proposals'][number] }) {
  const [ready, setReady] = useState(false);
  const project = s.project!;
  const [full, setFull] = useState(false);
  const valid = p.comparisons.every((c) => c.matches);
  const rows = full ? p.comparisons : p.comparisons.filter(changedOutcome);
  const changes = recipeChanges(s.rules!, p.recipe);
  const approve = () => run({ kind: 'approve', id: p.id, version: p.baseVersion });
  return (
    <section className="card form proposal">
      <div className="row wide proposal-heading">
        <div className="heading">
          <GitBranch />
          Proposed revision {p.baseVersion + 1}
          <small>{short(p.id)}</small>
        </div>
        <div className="segmented" role="group" aria-label="Proposal view">
          <button aria-pressed={!full} onClick={() => setFull(false)}>
            Changes
          </button>
          <button aria-pressed={full} onClick={() => setFull(true)}>
            Full plan
          </button>
        </div>
      </div>
      <ScriptReview
        s={s}
        recipe={p.recipe}
        proposalId={p.id}
        onReady={setReady}
        showSuites={full ? undefined : changes.scripts}
      />
      <SourceAllowlist s={s} run={run} proposal={p} embedded changesOnly={!full} />
      {rows.length === 0 ? (
        <small>
          {changes.changed ? 'No changes to example outcomes.' : 'This proposal matches the current plan.'}
        </small>
      ) : (
        <div className="comparison headings">
          <b>Example</b>
          <b>Current checks</b>
          <b>Proposed checks</b>
        </div>
      )}
      {rows.map((c, index) => (
        <div className="comparison" key={index}>
          <span>{c.name}</span>
          <span>
            {c.beforeMilestone && <small>{levels[c.beforeMilestone]}</small>}
            {c.before.length
              ? c.before.map((id) => (
                  <span className={c.after.includes(id) ? '' : 'bad'} key={id}>
                    {c.after.includes(id) ? '' : '− '}
                    {id}{' '}
                  </span>
                ))
              : 'None'}
          </span>
          <span>
            {c.afterMilestone && (
              <small className={c.afterMilestone !== c.beforeMilestone ? 'blue' : undefined}>
                {levels[c.afterMilestone]}
              </small>
            )}
            {c.after.length
              ? c.after.map((id) => (
                  <span className={c.before.includes(id) ? '' : 'good'} key={id}>
                    {c.before.includes(id) ? '' : '+ '}
                    {id}{' '}
                  </span>
                ))
              : 'None'}
            {!c.matches && (
              <strong className="bad">
                Expected {c.expectedMilestone ? levels[c.expectedMilestone] + ' · ' : ''}
                {c.expected.join(', ') || 'none'}
              </strong>
            )}
          </span>
        </div>
      ))}
      {full && <VerificationRules recipe={p.recipe} />}
      {(full || changes.changed) && (
        <details>
          <summary>{full ? 'Review full recipe' : 'Review recipe changes'}</summary>
          <div className="columns">
            <div>
              <small>Current</small>
              <pre>{JSON.stringify(full ? s.rules : changes.before, null, 2)}</pre>
            </div>
            <div>
              <small>Proposed</small>
              <pre>{JSON.stringify(full ? p.recipe : changes.after, null, 2)}</pre>
            </div>
          </div>
        </details>
      )}
      {project.authority ? (
        <button disabled={!valid} onClick={approve}>
          Approve revision
        </button>
      ) : (
        <Confirm
          label="Approve revision"
          title={'Approve revision ' + (p.baseVersion + 1) + '?'}
          accept="Approve and trust"
          disabled={
            !valid ||
            !s.connected ||
            s.deviceRole !== 'admin' ||
            (!ready && p.recipe.suites.some((suite) => suite.script))
          }
          onConfirm={approve}
        >
          This approves the test rules for {project.name} and lets {hostName(s)} run project scripts and share
          allowlisted files. You’ll still review trust on this device.
        </Confirm>
      )}
    </section>
  );
}

function Rules({ s, run }: Screen) {
  const [editVersion, setEditVersion] = useState<number>();
  const [access, setAccess] = useState(false);
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState('');
  const [pin, setPin] = useState(s.project?.scripts.includes('test') ? 'test' : '');
  const [smoke, setSmoke] = useState(false);
  if (!s.project || !s.rules) return <Welcome run={run} />;
  const editing = editVersion === s.project.version;
  return (
    <>
      <div className="title">
        <div className="grow">
          <h1>Test rules</h1>
          <p>
            {s.project.name} · Revision {s.project.version}
          </p>
        </div>
        {s.project.authority && (
          <button
            onClick={() => {
              setValue(JSON.stringify(s.rules, null, 2));
              setEditVersion(editing ? undefined : s.project!.version);
            }}
          >
            <Code2 />
            {editing ? 'Close editor' : 'Propose changes'}
          </button>
        )}
      </div>
      {!s.project.trusted && s.shared && (
        <section className="card form">
          <div className="heading">
            <ShieldCheck />
            Review local access
          </div>
          <p>Trust only sources you control. A trusted recipe can run project code on this device.</p>
          <ScriptReview s={s} recipe={s.rules} />
          <SourceAllowlist s={s} run={run} embedded />
          <details>
            <summary>Review all checks and resource limits</summary>
            <pre>{JSON.stringify(s.rules.suites, null, 2)}</pre>
          </details>
          <button
            className="primary"
            onClick={() => run({ kind: 'trust', projectId: s.project!.id, version: s.project!.version })}
          >
            Trust revision {s.project.version}
          </button>
        </section>
      )}
      {s.project.authority &&
        s.project.version === 1 &&
        !!s.project.scripts.length &&
        !editing &&
        !s.proposals.length && (
          <section className="card form">
            <div className="heading">
              <Code2 />
              Choose a project check
            </div>
            <p>
              The starter fixture tests the connection. Select a local npm script to propose it for every
              source change.
            </p>
            <Field label="Script in package.json">
              <Dropdown value={pin} onChange={(e) => setPin(e.target.value)}>
                <option value="">Choose a script</option>
                {s.project.scripts.map((script) => (
                  <option key={script} value={script}>
                    {script}
                  </option>
                ))}
              </Dropdown>
            </Field>
            <label className="checkbox">
              <input type="checkbox" checked={smoke} onChange={(e) => setSmoke(e.target.checked)} />
              Also run this check before activating a synced copy
            </label>
            <div className="buttons">
              <button
                className="primary"
                disabled={!pin}
                onClick={() => run({ kind: 'starter', script: pin, smoke })}
              >
                Review proposal
              </button>
            </div>
          </section>
        )}
      {editing && (
        <section className="card form">
          <Field label="Proposed recipe and test cases">
            <textarea value={value} rows={15} spellCheck={false} onChange={(e) => setValue(e.target.value)} />
          </Field>
          {invalid && <p className="warning">{invalid}</p>}
          <button
            onClick={async () => {
              try {
                setInvalid('');
                const reply = await run({
                  kind: 'propose',
                  version: editVersion,
                  recipe: JSON.parse(value),
                });
                if (reply) setEditVersion(undefined);
              } catch {
                setInvalid('Enter valid JSON.');
              }
            }}
          >
            Compare decisions
          </button>
        </section>
      )}
      {s.project.trusted && s.shared && (s.project.authority || !s.proposals.length) && (
        <SourceAllowlist s={s} run={run} />
      )}
      {s.proposals.map((p) => (
        <ProposalCard key={p.id} p={p} s={s} run={run} />
      ))}
      {s.project.authority &&
        (!s.reviews.length ? (
          <div className="row gate">
            <CircleCheck className="good" />
            No outstanding coverage gaps
          </div>
        ) : (
          <section className="card">
            <div className="heading">
              <AlertCircle />
              Needs review<Badge>{s.reviews.length}</Badge>
            </div>
            {s.reviews.map((r) => (
              <div className="line" key={r.id}>
                <strong>
                  {r.subsystem} · {platformName[r.target.platform]}
                </strong>
                <p>{r.reason}</p>
                <small>
                  {r.fallbackCount} automatic fallback · {r.runnerMinutes.toFixed(1)} runner min
                </small>
                <div className="buttons">
                  <button onClick={() => run({ kind: 'check', full: true })}>Run full once</button>
                  <Confirm
                    label="Retire target"
                    title="Close this review?"
                    onConfirm={() => run({ kind: 'retire', id: r.id })}
                  >
                    Confirm this affected target was retired. This closes the review and does not verify any
                    outstanding checks.
                  </Confirm>
                </div>
              </div>
            ))}
          </section>
        ))}
      <section className="card">
        <div className="heading">
          <GitBranch />
          Active mappings
        </div>
        {s.rules.rules.map((r) => (
          <div key={r.id} className="line rule-mapping">
            <div>
              <strong>{r.id}</strong>
              {r.minimum && <small className="level-note">At least {levels[r.minimum]}</small>}
              {r.paths.map((path, i) => (
                <small key={i}>{path}</small>
              ))}
            </div>
            {!!r.checks.length && (
              <ul aria-label={'Checks for ' + r.id}>
                {r.checks.map((check, i) => (
                  <li key={i} className="badge quiet">
                    {check}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        <VerificationRules recipe={s.rules} />
      </section>
      {s.shared && s.project.trusted && (
        <details
          key={s.project.version}
          className="card access-review"
          onToggle={(event) => setAccess(event.currentTarget.open)}
        >
          <summary>Trusted on this device · Revision {s.project.version}</summary>
          {access && (
            <div className="form">
              <ScriptReview s={s} recipe={s.rules} />
              <div className="buttons">
                <Confirm
                  label="Remove trust"
                  title="Remove trust on this device?"
                  danger
                  onConfirm={() =>
                    run({ kind: 'distrust', projectId: s.project!.id, version: s.project!.version })
                  }
                >
                  Previews for {s.project.name} will close. New project scripts, previews and syncs will
                  require approval again. Running checks can finish. Pairings and files stay in place.
                </Confirm>
              </div>
            </div>
          )}
        </details>
      )}
    </>
  );
}

function DeviceName({ s, run }: Screen) {
  const current = s.deviceName ?? defaultDeviceName(s.platform);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const value = draft ?? current;
  const name = deviceName(value);
  const changed = name && name !== current;
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 1800);
    return () => window.clearTimeout(timer);
  }, [saved]);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name || !changed || saving) return;
    setSaving(true);
    const result = await run({ kind: 'rename-device', name });
    setSaving(false);
    if (result?.state.deviceName === name) {
      setDraft(undefined);
      setSaved(true);
    }
  };
  return (
    <form className="device-name field" onSubmit={save}>
      <span>
        <label htmlFor="device-name">Device name</label>
      </span>
      <div>
        <input
          id="device-name"
          aria-describedby="device-name-hint"
          autoComplete="off"
          spellCheck={false}
          maxLength={deviceNameLimit}
          value={value}
          readOnly={saving}
          onChange={(e) => {
            setDraft(e.target.value);
            setSaved(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setDraft(undefined);
          }}
        />
        <button
          type="submit"
          aria-label="Save name"
          disabled={!changed || saving}
          className={saved ? 'saved' : changed ? 'primary' : ''}
        >
          {saved && <Check aria-hidden="true" />}
          <span role="status">{saved ? 'Saved' : 'Save name'}</span>
        </button>
      </div>
      <small id="device-name-hint">Shown to paired devices across all projects.</small>
    </form>
  );
}

function Settings({ s, run }: Screen) {
  const project = s.project;
  const capacity = (
    <div className="metrics" title={s.capacity.limiting}>
      <div>
        <strong>{s.capacity.cpu}</strong>
        <small>CPU units</small>
      </div>
      <div>
        <strong>{(s.capacity.memoryMb / 1024).toFixed(1)}</strong>
        <small>GiB available</small>
      </div>
    </div>
  );
  const tools = s.runtime.environment.runtimes
    ?.filter((tool) => /^(node|npm):[0-9]+[.]/.test(tool))
    .map((tool) => tool.replace('node:', 'Node.js ').replace('npm:', 'npm '));
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const number = (name: string) => (data.get(name) ? Number(data.get(name)) : null);
    void run({
      kind: 'configure',
      settings: {
        cpu: number('cpu'),
        memoryMb: number('memory'),
        batteryCutoff: number('battery'),
        maxSeconds: number('maxSeconds'),
      },
    });
  };
  return (
    <>
      <div className="title">
        <h1>Settings</h1>
      </div>
      <div className="columns settings-grid">
        <div className="settings-stack">
          <section className="card form device-settings">
            <div className="heading">
              <Laptop />
              This device
            </div>
            <DeviceName s={s} run={run} />
            <Testing s={s} run={run} />
            <small>When testing is paused, you can still run previews and work offline.</small>
            {!!s.runningHere && s.settings.enabled && !s.settings.snooze && (
              <Confirm
                label="Interrupt active checks"
                title="Interrupt running checks?"
                onConfirm={() => run({ kind: 'interrupt' })}
              >
                Ziportal will ask to requeue {s.runningHere} active check{s.runningHere === 1 ? '' : 's'}. New
                work can start while testing stays on.
              </Confirm>
            )}
            {s.runtime.issue ? (
              <small className="warning">{s.runtime.issue}</small>
            ) : (
              !!tools?.length && (
                <div className="runner-versions">
                  <Code2 />
                  <small>{tools.join(' · ')}</small>
                </div>
              )
            )}
          </section>
          {project?.authority ? (
            <section className="card form source-settings">
              <div className="heading">
                <GitBranch />
                Preview sources
              </div>
              {s.sessions.map((session) => (
                <div key={session.id} className="row">
                  <div className="grow">
                    <strong title={session.name}>{session.name}</strong>
                    <small className="path" title={session.checkout}>
                      <bdi dir="ltr">{session.checkout}</bdi>
                    </small>
                  </div>
                  {(session.checkout !== project.checkout || session.configuration !== 'default') && (
                    <Confirm
                      label="Remove"
                      title="Remove this preview source?"
                      onConfirm={() => run({ kind: 'remove-session', id: session.id })}
                    >
                      Paired devices will lose access to {session.name}. The checkout and its files will stay
                      on this device.
                    </Confirm>
                  )}
                </div>
              ))}
              <button onClick={() => run({ kind: 'add-session' })}>
                <Plus />
                Add checkout
              </button>
            </section>
          ) : (
            <section className="card form capacity-summary">
              <div className="heading">
                <Cpu />
                Available now
              </div>
              {capacity}
            </section>
          )}
        </div>
        <form className="card form capacity-settings" onSubmit={save}>
          <div className="heading">
            <SlidersHorizontal />
            {project?.authority ? 'Capacity' : 'Testing limits'}
          </div>
          {project?.authority && capacity}
          <small>Leave CPU and memory blank for automatic limits.</small>
          <Field label="CPU units">
            <input name="cpu" type="number" min={1} placeholder="Auto" defaultValue={s.settings.cpu ?? ''} />
          </Field>
          <Field label="Memory in MiB">
            <input
              name="memory"
              type="number"
              min={64}
              placeholder="Auto"
              defaultValue={s.settings.memoryMb ?? ''}
            />
          </Field>
          <Field label="Maximum phase or overall budget (seconds)">
            <input
              name="maxSeconds"
              type="number"
              min={1}
              max={86400}
              placeholder="Auto"
              defaultValue={s.settings.maxSeconds ?? ''}
            />
          </Field>
          <Field label="Battery cutoff when unplugged (%)">
            <input
              name="battery"
              type="number"
              min={0}
              max={100}
              placeholder="Off"
              defaultValue={s.settings.batteryCutoff ?? ''}
            />
          </Field>
          {!project?.authority && (
            <small>On battery power, new tests pause when the charge reaches this level.</small>
          )}
          <button type="submit">Save limits</button>
        </form>
      </div>
      <section className="card row check-display">
        <Activity aria-hidden="true" />
        <div className="grow">
          <strong>Latest checks</strong>
          <small id="check-view-description">Hybrid adds bars after three passes and marks retries.</small>
        </div>
        <div
          className="segmented"
          role="group"
          aria-label="Check display on this device"
          aria-describedby="check-view-description"
        >
          {(['status', 'hybrid'] as const).map((view) => (
            <button
              key={view}
              type="button"
              aria-pressed={s.checkView === view}
              onClick={() => run({ kind: 'check-view', view })}
            >
              <svg aria-hidden="true" viewBox="0 0 26 16" fill="currentColor">
                {view === 'status' ? (
                  <>
                    <path d="M3 8H23" stroke="currentColor" strokeWidth="1.4" />
                    {[3, 9, 15, 22].map((x) => (
                      <circle key={x} cx={x} cy="8" r={x === 22 ? 3.2 : 1.85} />
                    ))}
                  </>
                ) : (
                  [5, 12, 8, 4].map((height, i) => (
                    <rect key={i} x={2 + i * 6} y={14 - height} width={4} height={height} rx={1.2} />
                  ))
                )}
              </svg>
              {view === 'status' ? 'Status line' : 'Hybrid'}
            </button>
          ))}
        </div>
      </section>
      {project && (
        <section className="card row project-settings">
          <Box />
          <div className="grow">
            <strong title={project.name}>{project.name}</strong>
            <small>Stop tracking this project and keep its files on disk.</small>
          </div>
          <Confirm
            danger
            label="Remove project"
            title={`Remove ${project.name} from Ziportal?`}
            onConfirm={() => run({ kind: 'remove-project', id: project.id })}
          >
            {project.authority
              ? 'Queued checks will stop. Paired devices will lose access to this project and pending invitations that include it will be canceled.'
              : 'This device will stop tracking the project. Other devices can keep using it.'}{' '}
            Your folders and files will stay on disk.
          </Confirm>
        </section>
      )}
    </>
  );
}

// Chromium can switch :focus-visible on for a focused control when a global
// shortcut starts with Shift. Only deliberate navigation should reveal rings.
function useKeyboardNavigation() {
  useEffect(() => {
    const root = document.documentElement;
    const clear = () => root.removeAttribute('data-keyboard');
    const key = (event: KeyboardEvent) => {
      const inMenu = event.target instanceof HTMLOptionElement;
      if (event.key === 'Escape' && inMenu) {
        // Let the picker dismiss itself without closing the surrounding tray.
        event.stopPropagation();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (
        /^(Tab|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(event.key) ||
        (inMenu && event.key.length === 1)
      )
        root.setAttribute('data-keyboard', '');
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('pointerdown', clear, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerdown', clear, true);
      window.removeEventListener('blur', clear);
    };
  }, []);
}

function App() {
  useKeyboardNavigation();
  const [view, setView] = useState<ViewState>();
  const [page, setPage] = useState<Page>('overview');
  const pendingSetup = useRef(false);
  const [openSetup, setOpenSetup] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<Update>();
  const last = useRef<ViewState | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const work = useRef(Promise.resolve());
  const queued = useRef(0);
  const version = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const perform: Run = async (action) => {
    const read = action.kind === 'state';
    const seq = ++version.current;
    if (!read) {
      setPending(true);
      setError('');
    }
    try {
      const reply = await api.invoke(action, view?.project?.id);
      if (!reply || seq !== version.current) return;
      const changed = last.current?.project?.id !== reply.state.project?.id;
      const redundant = action.kind === 'preview' || (compact && action.kind === 'configure');
      const update =
        (redundant ? undefined : actionUpdate(action, reply)) ?? newOutcome(last.current, reply.state);
      last.current = reply.state;
      setView(reply.state);
      // The hidden manager may still have the tray's previous project or session.
      if (pendingSetup.current) {
        pendingSetup.current = false;
        setOpenSetup(
          !!reply.state.previewSetup && !!reply.state.project?.trusted && !reply.state.selectedDevice,
        );
      }
      if (changed || redundant) {
        setError('');
        setNotice(undefined);
      }
      if (update) {
        setNotice(update);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setNotice(undefined), 3800);
      }
      if (
        ['add', 'pair', 'sample', 'remove-project'].includes(action.kind) ||
        (changed && !reply.state.project)
      )
        setPage('overview');
      return reply;
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^.*?Error: /, '') : 'Request failed.');
      return;
    } finally {
      if (!read && seq === version.current) setPending(false);
    }
  };
  // Serialize clicks in order. A background refresh may be skipped, a user action may not.
  const run: Run = (action) => {
    if (action.kind === 'state') return queued.current ? Promise.resolve(undefined) : perform(action);
    queued.current++;
    const next = work.current
      .then(() => perform(action))
      .finally(() => {
        queued.current--;
      });
    work.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  useEffect(() => {
    const refresh = () => {
      void run({ kind: 'state' });
    };
    refresh();
    const interval = window.setInterval(() => {
      if (!document.hidden) refresh();
    }, 1800);
    const unlisten = api.listen((next) => {
      pendingSetup.current = next === 'preview-setup';
      setPage(next === 'preview-setup' ? 'overview' : next);
      refresh();
    });
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setError('');
        setNotice(undefined);
        if (compact) void run({ kind: 'close-panel' });
      }
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('ziportal-preview-changed', refresh);
    window.addEventListener('keydown', escape);
    return () => {
      unlisten();
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('ziportal-preview-changed', refresh);
      window.removeEventListener('keydown', escape);
    };
  }, []);
  useEffect(() => {
    document.querySelector('.management')?.scrollTo({ top: 0 });
  }, [page, view?.project?.id]);
  if (!view)
    return (
      <div className="empty" role="status">
        {error || 'Opening Ziportal…'}
      </div>
    );
  const s = view;
  const Body = {
    overview: Overview,
    activity: ActivityPage,
    devices: Devices,
    snapshots: Snapshots,
    rules: Rules,
    settings: Settings,
  }[page];
  const feedback = (
    <Outcome
      value={error || notice}
      dismiss={() => {
        setError('');
        setNotice(undefined);
      }}
    />
  );
  return (
    <>
      {compact ? (
        <Panel s={s} run={run}>
          {feedback}
        </Panel>
      ) : (
        <div className={'app ' + s.platform}>
          <aside>
            <Logo />
            {s.project && (
              <div className="projects">
                <Projects s={s} run={run} />
                <button className="icon" title="Add project" onClick={() => run({ kind: 'add' })}>
                  <Plus />
                </button>
              </div>
            )}
            <nav>
              {pages
                .filter(([id]) => s.project || ['overview', 'devices', 'settings'].includes(id))
                .map(([id, label, Icon]) => (
                  <button
                    key={id}
                    aria-label={label}
                    aria-current={id === page ? 'page' : undefined}
                    onClick={() => setPage(id)}
                  >
                    <Icon />
                    {label}
                    {id === 'rules' && s.reviews.length + s.proposals.length > 0 && (
                      <Badge tone="wait">{s.reviews.length + s.proposals.length}</Badge>
                    )}
                  </button>
                ))}
            </nav>
            <div className="local-info">
              <div className="row">
                {s.paired && !s.connected ? <WifiOff /> : <Laptop />}
                <div>
                  <strong>{s.paired ? (s.connected ? 'Connected' : 'Offline') : 'This device'}</strong>
                  <small>
                    {platformName[s.platform]} · {s.coordinator ? 'Coordinator' : 'Companion'}
                  </small>
                </div>
              </div>
            </div>
          </aside>
          <main className="management">
            <div className="content" key={page + '-' + s.project?.id}>
              {s.error && (
                <div className="warning row">
                  <AlertCircle />
                  {s.error}
                </div>
              )}
              <Body s={s} run={run} openSetup={openSetup} onSetupHandled={() => setOpenSetup(false)} />
            </div>
          </main>
        </div>
      )}
      {pending && <div className="progress" role="progressbar" aria-label="Processing request" />}
      {!compact && feedback}
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
