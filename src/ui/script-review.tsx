import { useEffect, useState } from 'react';
import type { ViewState } from '../desktop/contract.js';
import type { Recipe } from '../policy/types.js';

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
  onReady,
}: {
  s: ViewState;
  recipe: Recipe;
  proposalId?: string;
  onReady?: (ready: boolean) => void;
}) {
  const project = s.project!;
  const scripts = recipe.suites.filter((suite) => suite.script);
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

  const ready =
    !!commands && canRead && scripts.every((suite) => Object.hasOwn(commands, suite.scriptDigest!));
  useEffect(() => {
    onReady?.(ready);
  }, [ready, onReady]);

  if (!scripts.length) return <p>This revision uses built-in checks only.</p>;
  const missing =
    !canRead || (commands && scripts.some((suite) => !Object.hasOwn(commands, suite.scriptDigest!)));
  return (
    <>
      {scripts.map((suite) => {
        const body = canRead && commands ? commands[suite.scriptDigest!] : undefined;
        return (
          <div className="review-script" key={suite.id}>
            <strong>npm run {suite.script}</strong>
            <span>
              {suite.id === recipe.smoke ? 'Checks and sync' : suite.manualOnly ? 'Manual' : 'Checks'}
            </span>
            {body !== undefined && <code dir="ltr">{visible(body) || '(empty script)'}</code>}
            <details>
              <summary>Script fingerprint</summary>
              <small>SHA-256 · {suite.scriptDigest}</small>
            </details>
          </div>
        );
      })}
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
