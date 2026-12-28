import { useRef, useState } from 'react';
import { MonitorPlay, SlidersHorizontal } from 'lucide-react';
import type { Action, Reply, ViewState } from '../desktop/contract.js';
import { adapterName, type Adapter, type PreviewSetup } from '../preview/options.js';
import { Dropdown } from './dropdown.js';

export function destination(s: ViewState) {
  const setup = s.previewSetup;
  const remote = s.selectedDevice ? s.reports[s.selectedDevice] : undefined;
  if (!s.selectedDevice) return { adapter: setup?.active ?? 'web', issue: setup?.problem };
  if (!remote?.accepts) return { adapter: 'web' as const };
  if (remote.native && remote.native.sessionId === s.selected) {
    return {
      adapter: remote.native.adapter,
      issue: !remote.native.ready
        ? 'Review native preview setup on the destination.'
        : !remote.native.incoming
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
}: {
  s: ViewState;
  run: (action: Action) => Promise<Reply | undefined>;
  compact: boolean;
}) {
  const setup = s.previewSetup;
  const { adapter, issue } = destination(s);
  const [review, setReview] = useState<PreviewSetup>();
  const [choice, setChoice] = useState<Adapter>('web');
  const [incoming, setIncoming] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  const local = !s.selectedDevice;
  const native = adapter !== 'web';
  const proposed = local && setup?.proposed;
  const needsSetup = s.project?.trusted && (!!issue || !!proposed);
  const active = s.active.some((i) => i.sessionId === setup?.sessionId);
  if (compact && !needsSetup && !native) return null;
  const open = () => {
    if (compact) return run({ kind: 'manage', page: 'overview' });
    if (!setup) return;
    setReview(setup);
    setChoice(setup.proposed ?? (setup.active === 'web' ? setup.suggested : setup.active));
    setIncoming(setup.incoming);
    modal.current?.showModal();
  };
  const problem = choice === 'web' ? undefined : review?.native.issue;
  const changed = choice !== 'web' && review?.native.fingerprint !== setup?.native.fingerprint;
  return (
    <>
      <div className="row wide preview-heading">
        <div className="heading grow">
          <MonitorPlay />
          {compact && native ? adapterName[adapter] : 'Live preview'}
        </div>
        {!compact && native && <span className="badge quiet">{adapterName[adapter]}</span>}
        {local && setup && s.project?.trusted && (
          <button className={needsSetup ? '' : 'text'} onClick={open}>
            <SlidersHorizontal />
            {proposed ? 'Review setup' : needsSetup ? 'Set up' : 'Manage'}
          </button>
        )}
      </div>
      {s.project?.trusted && (needsSetup || native) && (
        <small className="wide preview-hint">
          {issue ??
            (proposed
              ? adapterName[proposed] + ' suggested. Review before enabling.'
              : local
                ? 'Runs this device’s checkout with a separate app profile.'
                : 'Runs the destination’s linked checkout. Edits on this device stay here.')}
        </small>
      )}
      <dialog ref={modal} aria-label="Preview setup">
        {review && (
          <form
            className="form preview-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (active || changed || problem) return;
              const result = await run({
                kind: 'preview-configure',
                adapter: choice,
                session: review.sessionId,
                fingerprint: review.native.fingerprint,
                incoming,
              });
              if (result) modal.current?.close();
            }}
          >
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
            {choice === 'web' ? (
              <p>
                {review.web
                  ? 'Open the source renderer in Ziportal’s isolated web viewer.'
                  : 'The source needs renderer/index.html or index.html. Saving Web turns off native launch.'}
              </p>
            ) : (
              <>
                <div className="inset launch-files">
                  <strong>{review.native.main ?? 'Local checkout'}</strong>
                  {review.native.configFile && <small>{review.native.configFile}</small>}
                  <small>{review.native.checkout}</small>
                </div>
                <p>
                  This runs the local app, its plugins and dependencies with your account’s permissions.
                  Future edits run too. Sandbox discards the preview profile but the app can still access your
                  files and network.
                </p>
                {!s.project?.authority && (
                  <label className="choice">
                    <input
                      type="checkbox"
                      checked={incoming}
                      onChange={(e) => setIncoming(e.target.checked)}
                    />{' '}
                    Allow the coordinator to launch this checkout when remote previews are enabled
                  </label>
                )}
              </>
            )}
            {(active || problem || changed) && (
              <small className="warning" role="alert">
                {active
                  ? 'Stop running previews for this source before saving.'
                  : (problem ?? 'Launch files changed. Reopen setup to review them.')}
              </small>
            )}
            <div className="buttons">
              <button type="button" autoFocus onClick={() => modal.current?.close()}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={active || !!problem || changed}>
                {choice === 'web' ? 'Use web viewer' : 'Enable native preview'}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
