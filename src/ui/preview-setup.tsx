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
  const [persistent, setPersistent] = useState(false);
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
  const stream = (local ? s.active : s.reports[s.selectedDevice!]?.active)?.find(
    (i) => i.profile === s.profile && i.sessionId === s.selected,
  );
  const open = () => {
    if (compact) return run({ kind: 'manage', page: 'overview' });
    if (!setup) return;
    setReview(setup);
    setChoice(setup.proposed ?? (setup.active === 'web' ? setup.suggested : setup.active));
    setIncoming(setup.incoming);
    setSandboxOnly(!setup.incoming || !!setup.sandboxOnly);
    setRestricted(!!setup.restricted);
    setLive(!!setup.liveOnly || !!setup.live);
    setPersistent(setup.active === 'web' || setup.persistent);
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
  const problem =
    choice === 'web'
      ? undefined
      : (review?.native.issue ??
        (restricted && live && review?.hostIsolationAvailable === false
          ? 'OS isolation for the shared Vite server is unavailable here.'
          : undefined));
  const changed =
    review?.sessionId !== setup?.sessionId ||
    (choice !== 'web' &&
      (review?.native.fingerprint !== setup?.native.fingerprint ||
        review?.native.scope !== setup?.native.scope ||
        review?.restricted !== setup?.restricted ||
        review?.isolationAvailable !== setup?.isolationAvailable));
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
            role="status"
            title={issue ?? (streaming ? 'Updates from the coordinator' : 'Runs the destination checkout')}
          >
            {stream?.restarting
              ? 'Restarting…'
              : streaming
                ? 'Live source' + (stream?.revision ? ' · ' + stream.revision.slice(0, 8) : '')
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
                trustScope: persistent ? review.native.scope : undefined,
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
                  <div>
                    <label className="choice">
                      <input
                        type="checkbox"
                        checked={persistent}
                        onChange={(e) => {
                          setPersistent(e.target.checked);
                          confirmProfile(false);
                        }}
                      />
                      Trust future launch changes
                    </label>
                    <small>
                      {persistent
                        ? 'This checkout can run updated code, dependencies and build settings without another review.'
                        : 'Review changes to launch files and dependencies before previewing again.'}
                      {review.isolationAvailable
                        ? ' Default uses your account’s file and network access.'
                        : ' Both profiles use your account’s file and network access. Sandbox uses disposable data.'}
                    </small>
                  </div>
                  {review.isolationAvailable ? (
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
                          ? 'Sandbox uses disposable data. Native code retains file and network access.'
                          : review.windowsSandbox
                            ? 'Opens in a separate Windows Sandbox desktop with no network or shared clipboard. The VM reads a disposable project copy. Live updates use the same isolated desktop.'
                            : choice === 'electron-vite'
                              ? 'Read access to the project and tools, writes to scratch, local TCP only. Also applies to the shared Vite server. Some desktop apps cannot start under these limits.'
                              : 'Read access to the project and tools, writes to scratch, offline. Some desktop apps cannot start under these limits.'}
                      </small>
                    </div>
                  ) : (
                    review.restricted && (
                      <div className="row wide isolation-notice" role="status">
                        {restricted ? (
                          <>
                            Sandbox is blocked. This device can’t enforce the saved isolation requirement.
                            <button type="button" onClick={() => setRestricted(false)}>
                              Remove requirement
                            </button>
                          </>
                        ) : (
                          <>
                            Saving will allow Sandbox to run without OS isolation.
                            <button type="button" onClick={() => setRestricted(true)}>
                              Undo
                            </button>
                          </>
                        )}
                      </div>
                    )
                  )}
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
                  <section className="profile-settings" aria-label="Default profile">
                    <div className="row wide profile-folder">
                      <div className="grow">
                        <strong>Default profile</strong>
                        <small>{profilePath ? 'Existing app data' : 'Separate preview data'}</small>
                      </div>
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
                    {profilePath && <small className="path">{profilePath}</small>}
                    <small>
                      {profilePath
                        ? 'Close the app before previewing. Only this device can start Default.'
                        : 'To use existing data, close the app first and make sure it allows only one instance.'}
                    </small>
                    {profilePath && (
                      <label className="choice">
                        <input
                          type="checkbox"
                          required
                          checked={confirmed}
                          onChange={(e) => confirmProfile(e.target.checked)}
                        />
                        I understand that preview code can change my existing app data.
                      </label>
                    )}
                  </section>
                </>
              )}
              {(active || problem || changed) && (
                <small className="warning" role="alert">
                  {active
                    ? 'Stop running previews for this source before saving.'
                    : (problem ?? 'Preview settings or launch files changed. Reopen setup to review them.')}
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
                {choice === 'web'
                  ? 'Use web viewer'
                  : review.active === choice
                    ? 'Save changes'
                    : 'Enable native preview'}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
