import { FileCheck2, FileCode2, ListFilter, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Action, Reply, ViewState } from '../desktop/contract.js';
import type { Project, Proposal, Recipe } from '../policy/types.js';
import './source-allowlist.css';

type Pin = NonNullable<Recipe['sourceAllowlist']>[number];
type Candidate = NonNullable<Reply['candidates']>[number];
type Run = (action: Action) => Promise<Reply | undefined>;

// Make invisible direction changes and control characters explicit in the review.
function visible(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) =>
    c === '\n' || c === '\t' ? c : '\\u{' + c.codePointAt(0)!.toString(16) + '}',
  );
}

function Fingerprint({ digest }: Pick<Pin, 'digest'>) {
  return (
    <code className="file-digest">
      <span>SHA-256</span>
      <span>
        {digest.slice(0, 32)}
        <wbr />
        {digest.slice(32)}
      </span>
    </code>
  );
}

function SourceReview({
  project,
  file,
  pin,
  back,
  include,
}: {
  project: Project;
  file: Candidate;
  pin?: Pin;
  back: () => void;
  include: () => void;
}) {
  const { id, version } = project;
  const { path, digest } = file;
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    let current = true;
    void window.ziportal
      .invoke({ kind: 'review-source', version, path, digest }, id)
      .then(({ state, sourceText }) => {
        if (current && state.project?.id === id && state.project.version === version)
          setText(sourceText ?? null);
      })
      .catch(() => {
        if (current) setText(null);
      });
    return () => {
      current = false;
    };
  }, [id, version, path, digest]);
  return (
    <>
      <div className="file-intro" tabIndex={0}>
        <code dir="ltr">{visible(path)}</code>
        <Fingerprint digest={digest} />
      </div>
      {text === null ? (
        <p role="alert" className="warning">
          This file changed or is unavailable. Go back and refresh the list.
        </p>
      ) : text === undefined ? (
        <small role="status">Reading this file…</small>
      ) : (
        <pre className="file-body" dir="ltr" tabIndex={0}>
          {visible(text.replaceAll('\r\n', '\n'))}
        </pre>
      )}
      <small>Check the entire file for credentials and personal data before sharing it.</small>
      <div className="buttons">
        <button onClick={back} autoFocus>
          Back
        </button>
        {pin?.digest !== digest && (
          <button className="primary" disabled={typeof text !== 'string'} onClick={include}>
            {pin ? 'Update fingerprint' : 'Include file'}
          </button>
        )}
      </div>
    </>
  );
}

function AllowlistEditor({
  project,
  recipe,
  proposal,
  run,
  close,
}: {
  project: Project;
  recipe: Recipe;
  proposal?: Proposal;
  run: Run;
  close: () => void;
}) {
  const { id, version } = project;
  const dialog = useRef<HTMLDialogElement>(null);
  const original = recipe.sourceAllowlist ?? [];
  const [pins, setPins] = useState<Pin[]>(original);
  const [candidates, setCandidates] = useState<Candidate[]>();
  const [review, setReview] = useState<Candidate>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    let current = true;
    setError('');
    setCandidates(undefined);
    void window.ziportal
      .invoke({ kind: 'source-candidates', version }, id)
      .then(({ state, candidates }) => {
        if (current && state.project?.id === id && state.project.version === version)
          setCandidates(candidates ?? []);
      })
      .catch(() => {
        if (current) setError('Unable to read this checkout. Check the current revision and try again.');
      });
    return () => {
      current = false;
    };
  }, [id, version, refresh]);

  const byPath = new Map(candidates?.map((c) => [c.path, c]));
  const pinned = new Map(pins.map((p) => [p.path, p.digest]));
  const changed = original.length !== pins.length || original.some((p) => pinned.get(p.path) !== p.digest);
  const stale = pins.some((p) => byPath.get(p.path)?.digest !== p.digest);
  const save = async () => {
    setSaving(true);
    const next = { ...recipe };
    if (pins.length) next.sourceAllowlist = pins;
    else delete next.sourceAllowlist;
    const result = await run({ kind: 'propose', version, recipe: next });
    if (result) dialog.current?.close();
    else {
      setSaving(false);
      setError('Unable to prepare this proposal. Refresh the files and review any changes.');
    }
  };

  return (
    <dialog
      className="source-dialog"
      aria-label="Source allowlist"
      ref={dialog}
      onClose={close}
      onCancel={(e) => {
        if (review || saving) e.preventDefault();
        setReview(undefined);
      }}
    >
      <div className="form">
        <header className="row">
          <div className="grow">
            <h2>Source allowlist</h2>
            <small>
              {project.name} · {proposal ? 'Proposal ' + proposal.id.slice(0, 8) : 'Revision ' + version}
            </small>
          </div>
          {!review && (
            <button
              className="icon"
              aria-label="Refresh files"
              title="Refresh files"
              disabled={saving || (!candidates && !error)}
              onClick={() => setRefresh(refresh + 1)}
            >
              <RefreshCw />
            </button>
          )}
        </header>
        {review ? (
          <SourceReview
            project={project}
            file={review}
            pin={pins.find((p) => p.path === review.path)}
            back={() => setReview(undefined)}
            include={() => {
              setPins([
                ...pins.filter((p) => p.path !== review.path),
                { path: review.path, digest: review.digest },
              ]);
              setReview(undefined);
            }}
          />
        ) : (
          <>
            <p>
              Review excluded source files for this project. Approval applies only to the exact file contents.
              Changes require a new review.
            </p>
            {error && (
              <div className="warning" role="alert">
                {error}
              </div>
            )}
            {!candidates ? (
              !error && <small role="status">Looking for eligible files…</small>
            ) : (
              <div className="source-files">
                {pins.map((pin) => {
                  const file = byPath.get(pin.path);
                  const outdated = file?.digest !== pin.digest;
                  return (
                    <div className="row" key={pin.path}>
                      <FileCheck2 className={outdated ? 'wait' : 'good'} />
                      <div className="grow">
                        <code dir="ltr">{visible(pin.path)}</code>
                        <small className={outdated ? 'wait' : ''}>
                          {!file ? 'Unavailable' : outdated ? 'Changed' : 'Included'} ·{' '}
                          {pin.digest.slice(0, 12)}
                        </small>
                      </div>
                      <div className="buttons">
                        {file && (
                          <button disabled={saving} onClick={() => setReview(file)}>
                            {outdated ? 'Review update' : 'View file'}
                          </button>
                        )}
                        <button
                          className="danger"
                          disabled={saving}
                          onClick={() => setPins(pins.filter((p) => p.path !== pin.path))}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  );
                })}
                {candidates
                  .filter((c) => !pinned.has(c.path))
                  .map((file) => (
                    <div className="row" key={file.path}>
                      <FileCode2 />
                      <div className="grow">
                        <code dir="ltr">{visible(file.path)}</code>
                        <small>Excluded · {file.size.toLocaleString()} bytes</small>
                      </div>
                      <button disabled={saving} onClick={() => setReview(file)}>
                        Review file
                      </button>
                    </div>
                  ))}
                {!pins.length && !candidates.length && (
                  <small>No excluded source files are eligible for review.</small>
                )}
              </div>
            )}
            {candidates && stale && (
              <small className="wait">
                Review changed files or remove outdated entries before continuing.
              </small>
            )}
            <div className="buttons">
              <button disabled={saving} onClick={() => dialog.current?.close()}>
                Cancel
              </button>
              <button
                disabled={!candidates || !changed || stale || saving}
                className="primary"
                onClick={save}
              >
                Create proposal
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}

export function SourceAllowlist({
  s,
  run,
  proposal,
  embedded,
  changesOnly,
}: {
  s: ViewState;
  run: Run;
  proposal?: Proposal;
  embedded?: boolean;
  changesOnly?: boolean;
}) {
  const [openVersion, setOpenVersion] = useState<number>();
  const project = s.project!;
  const recipe = proposal?.recipe ?? s.rules!;
  const pins = recipe.sourceAllowlist ?? [];
  const active = new Map(s.rules?.sourceAllowlist?.map((p) => [p.path, p.digest]));
  const removed = [...active.keys()].filter((path) => !pins.some((p) => p.path === path));
  const visiblePins = changesOnly ? pins.filter((pin) => active.get(pin.path) !== pin.digest) : pins;
  if ((changesOnly || !project.authority) && !visiblePins.length && !removed.length) return null;
  return (
    <section className={embedded ? 'source-pins embedded' : 'source-pins card'}>
      <div className="row">
        <div className="heading grow">
          <ListFilter /> Source allowlist
          <span className="badge quiet">
            {changesOnly ? visiblePins.length + removed.length + ' changed' : pins.length}
          </span>
        </div>
        {project.authority && (
          <button onClick={() => setOpenVersion(project.version)}>
            {proposal ? 'Edit allowlist' : 'Manage files'}
          </button>
        )}
      </div>
      {project.authority && !proposal && s.proposals.length > 0 && (
        <small>
          To keep a pending proposal’s checks, open its <b>Full plan</b> and choose <b>Edit allowlist</b>.
        </small>
      )}
      {!!visiblePins.length && (
        <small>Snapshots can include these exact versions of normally excluded files.</small>
      )}
      {proposal && !project.authority && !!visiblePins.length && (
        <small>
          Only paths and fingerprints are shared for review. Verify file contents on the coordinator.
        </small>
      )}
      {visiblePins.map((pin) => (
        <div className="pin-entry" key={pin.path}>
          <div className="row">
            <code className="grow" dir="ltr">
              {visible(pin.path)}
            </code>
            {proposal && active.get(pin.path) !== pin.digest && (
              <span className="badge blue">{active.has(pin.path) ? 'Updated' : 'Added'}</span>
            )}
          </div>
          <Fingerprint digest={pin.digest} />
        </div>
      ))}
      {removed.map((path) => (
        <div className="row pin-entry" key={path}>
          <code className="grow" dir="ltr">
            {visible(path)}
          </code>
          <span className="badge quiet">Removed</span>
        </div>
      ))}
      {openVersion === project.version && project.authority && (
        <AllowlistEditor
          project={project}
          recipe={recipe}
          proposal={proposal}
          run={run}
          close={() => setOpenVersion(undefined)}
        />
      )}
    </section>
  );
}
