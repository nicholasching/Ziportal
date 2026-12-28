import { ExecutionSummary } from './execution.js';
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ListChecks, Play } from 'lucide-react';
import type { Action, Reply, ViewState } from '../desktop/contract.js';
import type { Milestone, Plan, Recipe } from '../policy/types.js';
import type { Target } from '../queue/types.js';
import './verification.css';

export const levels = { routine: 'Routine', stage: 'Stage', full: 'Full', release: 'Release' };
const ordered = Object.keys(levels) as Milestone[];
const targetName = (target: Target) =>
  [
    { macos: 'macOS', windows: 'Windows', linux: 'Linux', any: 'Any device' }[target.platform],
    target.arch,
    target.desktop ? 'Desktop' : undefined,
    target.workerId?.slice(0, 8),
    target.toolchain,
    ...(target.runtimes ?? []),
  ]
    .filter(Boolean)
    .join(' · ');

function scope(recipe: Recipe | undefined, level: Milestone) {
  if (level === 'routine') return 'Run affected checks and reuse prior passes';
  if (level === 'stage')
    return recipe?.verification?.stage === 'affected'
      ? 'Rerun affected and required stage checks'
      : 'Rerun all automatic checks for this stage';
  if (level === 'full') return 'Rerun all automatic and required full checks';
  const count = recipe?.verification?.releaseOnly?.length;
  return count
    ? 'Rerun all checks including ' + count + ' release-only'
    : 'Rerun all automatic and required release checks';
}

export function VerificationRules({ recipe }: { recipe: Recipe }) {
  return (
    <details className="verification-rules">
      <summary>Verification levels</summary>
      {ordered.map((level) => {
        const required = [
          ...(recipe.required?.[level] ?? []),
          ...(level === 'release' ? (recipe.verification?.releaseOnly ?? []) : []),
        ];
        return (
          <div className="line" key={level}>
            <strong>{levels[level]}</strong>
            <div>
              {scope(recipe, level)}
              {!!required.length && <small>Required here · {[...new Set(required)].join(', ')}</small>}
            </div>
          </div>
        );
      })}
      {recipe.verification && <small>Higher levels include the requirements of lower levels.</small>}
    </details>
  );
}

function Inspection({ plan }: { plan: Plan }) {
  const checks = plan.checks.filter((c) => c.dispatch).length;
  return (
    <>
      <div>
        <h2>Verification plan</h2>
        <small>
          {levels[plan.milestone]} · {plan.snapshotId.slice(0, 8)} · Revision {plan.version}
        </small>
      </div>
      {plan.promotedBy?.length && (
        <p className="level-note">
          Raised from {levels[plan.requestedMilestone!]} by {plan.promotedBy.join(', ')}
        </p>
      )}
      <div className="decision-counts">
        <strong>{checks} to run</strong>
        {!!plan.reused?.length && <span>{plan.reused.length} covered</span>}
        {plan.manualReview && <span>Visual review required</span>}
      </div>
      <div className="inspection-list" tabIndex={0} aria-label="Planned checks" role="region">
        {plan.overlaps?.map((o) => (
          <p key={o.planId}>
            {levels[o.milestone]} · {o.planId.slice(0, 8)} ·{' '}
            {o.sameSnapshot ? 'Same snapshot' : 'Different snapshot'}
            <br />
            Matching checks · {o.queued} queued · {o.running} running
          </p>
        ))}
        {plan.blocked.map((reason) => (
          <p className="bad" key={reason}>
            {reason}
          </p>
        ))}
        {plan.checks.map((check, i) => (
          <details key={i}>
            <summary>
              <span className="grow">
                {check.checkId}
                <small>
                  {targetName(check.target)}
                  {!check.dispatch
                    ? ' · Blocked'
                    : check.missingPrerequisites?.length
                      ? ' · No matching worker'
                      : ''}
                </small>
              </span>
            </summary>
            <p>{check.reason}</p>
            <ExecutionSummary suite={check} />
            {!!check.missingPrerequisites?.length && (
              <small className="bad">Missing · {check.missingPrerequisites.join(' · ')}</small>
            )}
            {!!check.ruleIds.length && <small>Rules · {check.ruleIds.join(', ')}</small>}
            {check.baseline && <small>Baseline · {check.baseline.slice(0, 8)}</small>}
            {check.paths.map((path) => (
              <small key={path}>{path}</small>
            ))}
          </details>
        ))}
        {!!plan.reused?.length && (
          <details>
            <summary>Existing coverage</summary>
            {plan.reused.map((c, i) => (
              <small key={i}>
                {c.checkId} · {targetName(c.target)} · {c.baseline.slice(0, 8)}
              </small>
            ))}
          </details>
        )}
        {!plan.checks.length && !plan.blocked.length && <p>No additional checks selected.</p>}
      </div>
      <small>Nothing has been queued. Starting will recheck the source and plan.</small>
    </>
  );
}

export function Verification({
  replan,
  s,
  run,
}: {
  replan?: string;
  s: ViewState;
  run: (action: Action) => Promise<Reply | undefined>;
}) {
  const [level, setLevel] = useState<Milestone>('routine');
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inspection, setInspection] = useState<Plan>();
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setMenu(false);
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('focusin', outside);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('focusin', outside);
    };
  }, [menu]);
  const choose = (value: Milestone) => {
    setMenu(false);
    setLevel(value);
    trigger.current?.focus();
  };
  const request = async (preview: boolean, inspected?: string) => {
    if (busy) return;
    setBusy(true);
    setMenu(false);
    try {
      const reply = await run(
        preview
          ? { kind: 'inspect-plan', milestone: level, replan }
          : { kind: 'check', milestone: level, inspected, replan },
      );
      if (reply?.inspection) {
        setInspection(reply.inspection);
        dialog.current?.showModal();
      } else if (!preview) {
        dialog.current?.close();
        if (reply) setLevel('routine');
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className={replan ? 'replan' : 'verification'}
      ref={root}
      onKeyDown={(e) => {
        if (menu && e.key === 'Escape') {
          e.stopPropagation();
          choose(level);
        }
      }}
    >
      {replan ? (
        <button disabled={busy} onClick={() => request(true)}>
          Replan
        </button>
      ) : (
        <>
          <button onClick={() => request(false)} disabled={busy} title={scope(s.rules, level)}>
            <Play />
            {level === 'routine' ? 'Run checks' : 'Run ' + levels[level]}
          </button>
          <button
            aria-label="Verification level"
            aria-expanded={menu}
            ref={trigger}
            disabled={busy}
            onClick={() => setMenu(!menu)}
          >
            <ChevronDown />
          </button>
          {menu && (
            <div className="level-menu" role="group" aria-label="Choose verification level">
              {ordered.map((value) => (
                <button key={value} aria-pressed={level === value} onClick={() => choose(value)}>
                  <span className="grow">
                    {levels[value]}
                    <small>{scope(s.rules, value)}</small>
                  </span>
                  {level === value && <Check />}
                </button>
              ))}
              <button className="text" onClick={() => request(true)}>
                <ListChecks />
                Preview plan
              </button>
            </div>
          )}
        </>
      )}
      <dialog className="inspection" ref={dialog} aria-label="Verification plan">
        {inspection && (
          <div className="form">
            {replan && (
              <small>Replanned from the current checkout. The original run stays in Activity.</small>
            )}
            <Inspection plan={inspection} />
            <div className="buttons">
              <button autoFocus onClick={() => dialog.current?.close()}>
                Close
              </button>
              <button
                className="primary"
                disabled={busy || !!inspection.blocked.length}
                onClick={() => request(false, inspection.id)}
              >
                Run {levels[inspection.milestone]}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
