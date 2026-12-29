import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CircleAlert,
  LoaderCircle,
  Play,
  Shield,
  SlidersHorizontal,
  Square,
  WifiOff,
} from 'lucide-react';
import type { Action, Reply, ViewState } from '../desktop/contract.js';
import { destination } from './preview-setup.js';
import './preview-button.css';

type Pending = { stop: boolean; id?: string };
type Feedback = 'started' | 'stopped' | 'failed' | 'expired' | 'unconfirmed';

export function PreviewButton({
  s,
  run,
  compact,
}: {
  s: ViewState;
  run: (action: Action) => Promise<Reply | undefined>;
  compact: boolean;
}) {
  const [pending, setPending] = useState<Pending>();
  const [feedback, setFeedback] = useState<Feedback>();
  const guidance = useRef<HTMLDialogElement>(null);
  const peer = s.selectedDevice ? s.reports[s.selectedDevice] : undefined;
  const offline = s.selectedDevice
    ? !s.coordinator || !s.devices.some((device) => device.id === s.selectedDevice && device.online)
    : !s.project?.authority && !s.connected;
  const matches = (item: { profile: string; sessionId: string }) =>
    item.profile === s.profile && item.sessionId === s.selected;
  const local = s.selectedDevice ? undefined : s.active.find(matches);
  const remote = peer?.active.find(matches);
  const localState = local?.state;
  const active = s.selectedDevice ? !!remote : localState === 'running';
  const restarting = active && (remote ?? local)?.restarting;
  const request = s.previewStatus;
  const queued = request && ['pending', 'received'].includes(request.status);
  const busy = pending || queued || localState === 'starting' || localState === 'stopping';
  const stop = pending?.stop ?? (queued ? request.action === 'stop' : localState === 'stopping' || active);
  const missing = !!s.selectedDevice && !peer;
  const denied = !!peer && !peer.accepts;
  const { adapter, issue: setupIssue } = destination(s);
  const defaultLocal =
    s.profile === 'default' &&
    [peer?.native, ...(peer?.otherNative ?? [])].some((n) => n?.sessionId === s.selected && n?.localDefault);
  const unavailable =
    defaultLocal ||
    (!active && !!setupIssue) ||
    !s.selected ||
    !s.project?.trusted ||
    offline ||
    missing ||
    denied;

  // Only acknowledge actions from this surface. A delayed receipt must never
  // overwrite the currently reported session, device or profile.
  useEffect(() => {
    if (!pending?.id) return;
    if (!request || request.id !== pending.id) {
      setPending(undefined);
      return;
    }
    if (queued) return;
    setPending(undefined);
    if (request.status === 'done') {
      if (peer && active !== pending.stop) setFeedback(active ? 'started' : 'stopped');
    } else
      setFeedback(
        request.status === 'expired' || request.status === 'unconfirmed' ? request.status : 'failed',
      );
  }, [pending, request?.id, request?.status, active, !!peer, queued]);

  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(
      () => setFeedback(undefined),
      feedback === 'started' || feedback === 'stopped' ? 1050 : 3400,
    );
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  if (
    compact &&
    setupIssue &&
    s.project?.trusted &&
    s.selected &&
    !active &&
    !busy &&
    !offline &&
    !missing &&
    !denied
  ) {
    const destinationName = s.devices.find((device) => device.id === s.selectedDevice)?.name;
    return (
      <div className="preview-actions">
        <button
          type="button"
          className="preview-trigger primary"
          onClick={() => {
            if (s.selectedDevice) guidance.current?.showModal();
            else void run({ kind: 'manage', page: 'preview-setup' });
          }}
        >
          <SlidersHorizontal aria-hidden="true" />
          Set up preview
        </button>
        {s.selectedDevice && (
          <dialog
            ref={guidance}
            aria-label="Set up preview"
            onKeyDown={(event) => {
              if (event.key === 'Escape') event.stopPropagation();
            }}
          >
            <form className="form" method="dialog">
              <strong>Preview on {destinationName ?? 'the destination device'}</strong>
              <p>{setupIssue}</p>
              <button autoFocus>Close</button>
            </form>
          </dialog>
        )}
      </div>
    );
  }

  const submit = async () => {
    if (busy || unavailable || !s.selected) return;
    setFeedback(undefined);
    setPending({ stop: active });
    const reply = await run({
      kind: 'preview',
      session: s.selected,
      profile: s.profile,
      device: s.selectedDevice,
      stop: active,
      native: adapter !== 'web',
    });
    if (!reply) {
      setPending(undefined);
      setFeedback('failed');
      return;
    }
    if (s.selectedDevice && reply.state.previewStatus) {
      setPending({ stop: active, id: reply.state.previewStatus.id });
    } else {
      setPending(undefined);
      setFeedback(active ? 'stopped' : 'started');
    }
  };
  const ok = !unavailable && ((feedback === 'started' && active) || (feedback === 'stopped' && !active));
  const issue = feedback === 'unconfirmed' || feedback === 'expired' || feedback === 'failed';
  const waiting = missing && !offline;
  const label =
    restarting && compact ? 'Restarting… · Stop preview' : active ? 'Stop preview' : 'Start preview';
  const [Icon, description] = busy
    ? ([LoaderCircle, stop ? 'Stopping…' : 'Starting…'] as const)
    : offline
      ? ([WifiOff, 'Offline'] as const)
      : waiting
        ? ([LoaderCircle, 'Checking…'] as const)
        : denied
          ? ([Shield, 'Access off'] as const)
          : ok
            ? ([Check, active ? 'Started' : 'Stopped'] as const)
            : issue
              ? ([
                  CircleAlert,
                  feedback === 'expired'
                    ? 'Expired'
                    : feedback === 'unconfirmed'
                      ? 'Unconfirmed'
                      : 'Try again',
                ] as const)
              : ([restarting && compact ? LoaderCircle : active ? Square : Play, label] as const);
  const help = offline
    ? 'Waiting for the other device to reconnect.'
    : waiting
      ? 'Waiting for device status. Both desktops need Ziportal 0.1.3 or later.'
      : denied
        ? 'Trust this project and enable remote previews in Devices on the other computer.'
        : issue
          ? 'The device did not confirm the request. Check the other device and try again.'
          : undefined;
  return (
    <div className="preview-actions">
      <button
        type="button"
        className={
          'preview-trigger ' + (ok ? 'accepted' : issue ? 'retry' : active ? 'secondary' : 'primary')
        }
        title={help ?? (!active ? setupIssue : undefined)}
        aria-busy={!!busy}
        disabled={!!busy || unavailable || ok}
        data-phase={ok ? 'success' : busy ? 'pending' : issue ? 'error' : 'idle'}
        onClick={submit}
      >
        <span aria-live="polite" aria-atomic="true">
          <span className="preview-face" key={description}>
            <Icon aria-hidden="true" />
            {description}
          </span>
        </span>
      </button>
    </div>
  );
}
