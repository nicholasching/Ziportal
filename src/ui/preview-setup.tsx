import { useEffect, useRef, useState } from 'react';
import { MonitorPlay, SlidersHorizontal } from 'lucide-react';
import type { Action, Reply, ViewState } from '../desktop/contract.js';
import { adapterName, type Adapter, type PreviewSetup } from '../preview/options.js';
import { Dropdown } from './dropdown.js';

export function destination(s: ViewState) {
  const setup = s.previewSetup;
  const remote = s.selectedDevice ? s.reports[s.selectedDevice] : undefined;
  if (!s.selectedDevice)
    return {
      adapter: setup?.active ?? 'web',
      issue:
        s.profile === 'sandbox' && setup?.restricted && !setup.isolationAvailable
          ? 'OS isolation required here is unavailable.'
          : setup?.problem,
    };
  if (!remote?.accepts) return { adapter: 'web' as const };
  const remoteNative =
    remote.native?.sessionId === s.selected
      ? remote.native
      : remote.otherNative?.find((n) => n.sessionId === s.selected);
  if (remoteNative) {
    return {
      adapter: remoteNative.adapter,
      issue:
        remoteNative.localDefault && s.profile === 'default'
          ? 'Start Default on the destination or choose Sandbox.'
          : remoteNative.live && (!setup?.live || !setup.ready)
            ? 'Select This device and enable live source sharing first.'
            : !remoteNative.ready
              ? 'Review native preview setup on the destination.'
              : !remoteNative.incoming
                ? 'Allow native requests in Live preview on the destination.'
                : undefined,
    };
  }
  return {
    adapter: 'web' as const,
    issue:
      setup && !setup.web
        ? 'Enable native preview on the destination or add a web entry on the coordinator.'
        : undefined,
  };
}

export function PreviewHeading({
  s,
  run,
  compact,
  openSetup,
  onSetupHandled,
}: {
  openSetup?: boolean;
  onSetupHandled?: () => void;
  s: ViewState;
  run: (action: Action) => Promise<Reply | undefined>;
  compact: boolean;
}) {
  const setup = s.previewSetup;
  const { adapter, issue } = destination(s);
  const [review, setReview] = useState<PreviewSetup>();
  const [choice, setChoice] = useState<Adapter>('web');
  const [sandboxOnly, setSandboxOnly] = useState(true);
  const [incoming, setIncoming] = useState(false);
  const [restricted, setRestricted] = useState(false);
  const [live, setLive] = useState(false);
  const [untracked, setUntracked] = useState(false);
  const [profilePath, setProfile] = useState<string>();
  const [confirmed, confirmProfile] = useState(false);
  const [saving, setSaving] = useState(false);
  const info = useRef<HTMLDialogElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const local = !s.selectedDevice;
  const native = adapter !== 'web';
  const proposed = local && setup?.proposed;
  const needsSetup = s.project?.trusted && (!!issue || !!proposed);
  const active = s.active.some((i) => i.sessionId === setup?.sessionId);
  const streaming = local
    ? !s.project?.authority && setup?.live
    : [s.reports[s.selectedDevice!]?.native, ...(s.reports[s.selectedDevice!]?.otherNative ?? [])].some(
        (n) => n?.sessionId === s.selected && n?.live,
      );
  const revision = (local ? s.active : s.reports[s.selectedDevice!]?.active)?.find(
    (i) => i.profile === s.profile && i.sessionId === s.selected,
  )?.revision;
  const open = () => {
    if (compact) return run({ kind: 'manage', page: 'overview' });
    if (!setup) return;
    setReview(setup);
    setChoice(setup.proposed ?? (setup.active === 'web' ? setup.suggested : setup.active));
    setIncoming(setup.incoming);
    setSandboxOnly(!setup.incoming || !!setup.sandboxOnly);
    setRestricted(!!setup.restricted);
    setLive(!!setup.liveOnly || !!setup.live);
    setUntracked(!!setup.includeUntracked);
    setProfile(setup.profilePath);
    confirmProfile(false);
    modal.current?.showModal();
  };
  useEffect(() => {
    if (openSetup && !compact && setup) {
      if (local && s.project?.trusted && !modal.current?.open) open();
      onSetupHandled?.();
    }
  }, [openSetup, compact, !!setup]);
  if (compact) return null;
  const problem = choice === 'web' ? undefined : review?.native.issue;
  const changed =
    review?.sessionId !== setup?.sessionId ||
    (choice !== 'web' && review?.native.fingerprint !== setup?.native.fingerprint);
  const needConfirmation = choice !== 'web' && !!profilePath && !confirmed;
  return (
    <>
      <div className="row wide preview-heading">
        <div className="heading grow">
          <MonitorPlay />
          Live preview
        </div>
        {native && (
          <span
            className="badge quiet"
            title={issue ?? (streaming ? 'Updates from the coordinator' : 'Runs the destination checkout')}
          >
            {streaming
              ? 'Live source' + (revision ? ' · ' + revision.slice(0, 8) : '')
              : adapterName[adapter]}
          </span>
        )}
        {!local && issue && (
          <button type="button" title={issue} onClick={() => info.current?.showModal()}>
            Setup details
          </button>
        )}
        {local && setup && s.project?.trusted && (
          <button className={needsSetup ? '' : 'text'} onClick={open}>
            <SlidersHorizontal />
            {proposed ? 'Review setup' : needsSetup ? 'Set up' : 'Manage'}
          </button>
        )}
      </div>
      <dialog ref={info} aria-label="Preview requirements">
        <div className="form">
          <h2>Preview requirements</h2>
          <p>{issue}</p>
          <div className="buttons">
            <button onClick={() => info.current?.close()}>Close</button>
          </div>
        </div>
      </dialog>
      <dialog
        ref={modal}
        className="preview-dialog"
        aria-label="Preview setup"
        closedby={saving ? 'none' : 'any'}
        onClose={() => setReview(undefined)}
      >
        {review && (
          <form
            className="form preview-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (saving || active || changed || problem || needConfirmation) return;
              setSaving(true);
              const result = await run({
                kind: 'preview-configure',
                adapter: choice,
                session: review.sessionId,
                fingerprint: review.native.fingerprint,
                incoming,
                live,
                restricted,
                sandboxOnly,
                includeUntracked: untracked,
                profilePath,
              }).finally(() => setSaving(false));
              if (result) modal.current?.close();
            }}
          >
            <header className="row wide">
              <div className="decision">
                <h2>Preview setup</h2>
                <small>{s.project?.name} · This device</small>
              </div>
              <label className="field">
                <span>Preview adapter</span>
                <Dropdown value={choice} onChange={(e) => setChoice(e.target.value as Adapter)}>
                  <option value="web">Web</option>
                  <option value={review.native.adapter}>{adapterName[review.native.adapter]}</option>
                </Dropdown>
              </label>
            </header>
            <div className="form preview-body">
              {choice === 'web' ? (
                <p>
                  {review.web
                    ? 'Open the source renderer in Ziportal’s isolated web viewer.'
                    : 'The source needs renderer/index.html or index.html. Saving Web turns off native launch.'}
                </p>
              ) : (
                <>
                  <div className="inset launch-files launch-entry">
                    <strong>{review.native.main ?? 'Local checkout'}</strong>
                    {review.native.configFile && <small>{review.native.configFile}</small>}
                    <small>{review.native.checkout}</small>
                  </div>
                  <p>
                    Default uses your account permissions. Future code, plugins and dependencies can read
                    files and use the network.
                  </p>
                  <div className="inset launch-files">
                    <label className="choice">
                      <input
                        type="checkbox"
                        checked={restricted}
                        onChange={(e) => setRestricted(e.target.checked)}
                      />
                      Require OS isolation for Sandbox
                    </label>
                    <small>
                      {!restricted
                        ? 'Disposable profile with a preview-only browser connection. Native code retains account and network access.'
                        : !review.isolationAvailable
                          ? 'Unavailable here. Restricted launches will be blocked.'
                          : choice === 'electron-vite'
                            ? 'Read access to the project and tools, writes to scratch, local TCP only. Also applies to the shared Vite server. Some desktop apps cannot start under these limits.'
                            : 'Read access to the project and tools, writes to scratch, offline. Some desktop apps cannot start under these limits.'}
                    </small>
                  </div>
                  {choice === 'electron-vite' && (
                    <div className="inset launch-files">
                      <label className="choice">
                        <input
                          type="checkbox"
                          checked={live}
                          disabled={review.liveOnly}
                          onChange={(e) => {
                            setLive(e.target.checked);
                            confirmProfile(false);
                          }}
                        />
                        {s.project?.authority
                          ? 'Share live source with paired devices'
                          : 'Run live source from the coordinator'}
                      </label>
                      {live && (
                        <small>
                          {s.project?.authority
                            ? 'Devices with source access can start the development server and receive eligible edits. Review the files and plugins first.'
                            : 'The coordinator’s code runs here with your permissions. Interface edits update live. Native edits restart the app and can discard unsaved changes.'}
                        </small>
                      )}
                      {live && s.project?.authority && (
                        <label className="choice">
                          <input
                            type="checkbox"
                            checked={untracked}
                            onChange={(e) => setUntracked(e.target.checked)}
                          />
                          Include eligible new files outside Git tracking
                        </label>
                      )}
                    </div>
                  )}
                  {!s.project?.authority && (
                    <label className="choice">
                      <input
                        type="checkbox"
                        checked={incoming}
                        onChange={(e) => setIncoming(e.target.checked)}
                      />{' '}
                      Allow the coordinator to start this preview remotely
                    </label>
                  )}
                  {!s.project?.authority && incoming && (
                    <label className="choice">
                      <input
                        type="checkbox"
                        checked={!!profilePath || sandboxOnly}
                        disabled={!!profilePath}
                        onChange={(e) => setSandboxOnly(e.target.checked)}
                      />
                      Limit remote controls to Sandbox
                    </label>
                  )}
                  <details open={!!profilePath}>
                    <summary>
                      Default profile · {profilePath ? 'Existing app data' : 'Separate preview data'}
                    </summary>
                    <p>
                      Only select an existing Electron user data folder if the app enforces a single instance.
                      Close the app first. Sandbox always uses a disposable profile.
                    </p>
                    <div className="row profile-folder">
                      {profilePath && <small className="path grow">{profilePath}</small>}
                      <button
                        type="button"
                        onClick={async () => {
                          if (profilePath) setProfile(undefined);
                          else {
                            const result = await run({ kind: 'choose-profile' });
                            if (result?.profilePath) setProfile(result.profilePath);
                          }
                          confirmProfile(false);
                        }}
                      >
                        {profilePath ? 'Use separate preview data' : 'Choose existing profile'}
                      </button>
                    </div>
                    {profilePath && (
                      <label className="choice">
                        <input
                          type="checkbox"
                          checked={confirmed}
                          onChange={(e) => confirmProfile(e.target.checked)}
                        />
                        I understand that preview code can change real data. Default launches must be started
                        here.
                      </label>
                    )}
                  </details>
                </>
              )}
              {(active || problem || changed) && (
                <small className="warning" role="alert">
                  {active
                    ? 'Stop running previews for this source before saving.'
                    : (problem ?? 'Launch files changed. Reopen setup to review them.')}
                </small>
              )}
            </div>
            <div className="buttons">
              <button type="button" autoFocus disabled={saving} onClick={() => modal.current?.close()}>
                Cancel
              </button>
              <button
                type="submit"
                className="primary"
                disabled={saving || active || !!problem || changed || needConfirmation}
              >
                {choice === 'web' ? 'Use web viewer' : 'Enable native preview'}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
