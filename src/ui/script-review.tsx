import { accessLabel, ExecutionSummary } from './execution.js';
import { suiteScripts } from '../policy/execution.js';
import { SquareTerminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ViewState } from '../desktop/contract.js';
import type { Recipe } from '../policy/types.js';
import './script-review.css';

/** Make line control and bidirectional formatting visible while leaving normal commands readable. */
function visible(body: string) {
  return body.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => '\\u{' + character.codePointAt(0)!.toString(16) + '}',
  );
}

export function ScriptReview({
  s,
  recipe,
  proposalId,
  showSuites,
  onReady,
}: {
  s: ViewState;
  recipe: Recipe;
  proposalId?: string;
  showSuites?: ReadonlySet<string>;
  onReady?: (ready: boolean) => void;
}) {
  const project = s.project!;
  const scripts = recipe.suites
    .filter((suite) => suite.script)
    .map((suite) => ({ suite, steps: suiteScripts(suite) }));
  const pins = scripts.flatMap(({ steps }) => steps);
  const canRead = scripts.length > 0 && (project.authority || (s.shared && s.paired && !s.denied));
  const [commands, setCommands] = useState<Record<string, string>>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setCommands(undefined);
    if (!canRead) return;
    void window.ziportal
      .invoke({ kind: 'review-commands', version: project.version, proposalId }, project.id)
      .then((reply) => {
        if (
          current &&
          reply.state.project?.id === project.id &&
          reply.state.project.version === project.version
        )
          setCommands(reply.commands ?? {});
      })
      .catch(() => {
        if (current) setCommands({});
      });
    return () => {
      current = false;
    };
  }, [canRead, project.id, project.version, proposalId, attempt]);

  const ready = !!commands && canRead && pins.every((suite) => Object.hasOwn(commands, suite.scriptDigest!));
  useEffect(() => {
    onReady?.(ready);
  }, [ready, onReady]);

  if (!scripts.length) return showSuites ? null : <p>This revision uses built-in checks only.</p>;
  const missing = !canRead || (!!commands && !ready);
  const active = new Map(s.rules?.suites.map((suite) => [suite.id, suite]));
  const rows = scripts.flatMap(({ suite, steps }) => {
    const unavailable =
      missing && steps.some((step) => !commands || !Object.hasOwn(commands, step.scriptDigest));
    if (showSuites && !showSuites.has(suite.id) && !unavailable) return [];
    const prior = active.get(suite.id);
    const access = accessLabel(suite);
    const previous = prior && accessLabel(prior);
    return [{ suite, steps, unavailable, access, previous: previous !== access ? previous : undefined }];
  });
  const sharedAccess = rows.length > 1 && rows.every((row) => !row.previous && row.access === rows[0].access);
  const reviews = rows.map(({ suite, steps, unavailable, access, previous }) => {
    const before = suite.preparation?.steps?.length ?? 0;
    const mode = suite.id === recipe.smoke ? 'Checks and sync' : suite.manualOnly ? 'Manual' : 'Checks';
    const commandsView = (
      <div className="review-script" key={suite.id}>
        <ExecutionSummary suite={suite} showAccess={!proposalId} />
        {steps.map(({ script, scriptDigest }, index) => {
          const body = canRead && commands ? commands[scriptDigest] : undefined;
          return (
            <div className="review-command" key={index}>
              <strong>npm run {script}</strong>
              <span>{index < before ? 'Prepare' : index > before ? 'Clean up' : mode}</span>
              {body !== undefined && <code dir="ltr">{visible(body) || '(empty script)'}</code>}
              {body === undefined && missing && <b className="bad">Command unavailable</b>}
              <details>
                <summary>Script fingerprint</summary>
                <small>SHA-256 · {scriptDigest}</small>
              </details>
            </div>
          );
        })}
      </div>
    );
    if (!proposalId) return commandsView;
    return (
      <details key={suite.id} className="review-suite">
        <summary>
          <SquareTerminal aria-hidden />
          <span className="grow">
            <strong>{suite.id}</strong>
            {!sharedAccess && <small>{access}</small>}
            {previous && <small className="wait">Previous access · {previous}</small>}
            {unavailable && <small className="bad">Command unavailable</small>}
          </span>
          <span className="suite-mode">
            {mode} · {steps.length} {steps.length === 1 ? 'command' : 'commands'}
          </span>
        </summary>
        {commandsView}
      </details>
    );
  });
  return (
    <>
      {proposalId
        ? reviews.length > 0 && (
            <div className="review-suites">
              {sharedAccess && <small>{rows[0].access}</small>}
              {reviews}
            </div>
          )
        : reviews}
      {canRead && !commands && <small role="status">Checking package.json…</small>}
      {missing && (
        <div className="warning" role="status">
          A command is unavailable or has changed.{' '}
          {proposalId && !project.authority
            ? 'Check the coordinator checkout before approval.'
            : 'Compare its fingerprint with the source before approval.'}
          {canRead && (
            <button className="text" onClick={() => setAttempt(attempt + 1)}>
              Check again
            </button>
          )}
        </div>
      )}
    </>
  );
}
