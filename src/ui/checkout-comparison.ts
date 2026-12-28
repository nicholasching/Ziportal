import type { GitStatus } from '../app/git-status.js';

type Checkout = Pick<Extract<GitStatus, { state: 'git' }>, 'commit' | 'recent'>;

export type Lane = {
  label?: string;
  // Commits since the most recent common commit of the connected lanes.
  commits?: number;
};

// Compare the reported tips directly. Upstream refs belong to each checkout
// independently and may be stale, different, or absent.
export function compareCheckouts(repos: Checkout[]): Lane[] {
  const base = repos[0];
  if (!base || repos.length < 2) return [];
  const reference = base.recent ?? [];
  const related = repos.filter((r) => r.recent?.some((id) => reference.includes(id)));
  const joint =
    related.length > 1 ? reference.find((id) => related.every((r) => r.recent?.includes(id))) : undefined;

  return repos.map((repo, index) => {
    const history = repo.recent ?? [];
    const commits = joint ? history.indexOf(joint) : -1;
    const lane: Lane = commits >= 0 ? { commits } : {};
    if (!index) return lane;
    const behind = reference.findIndex((id) => history.includes(id));
    if (behind === -1) {
      lane.label =
        !repo.commit || !base.commit
          ? 'No commit'
          : repo.commit === base.commit && (!repo.recent || !base.recent)
            ? 'Matching short ID'
            : 'Different commits';
    } else {
      const ahead = history.indexOf(reference[behind]);
      lane.label =
        [ahead && ahead + ' ahead', behind && behind + ' behind'].filter(Boolean).join(' · ') ||
        'Same commit';
    }
    return lane;
  });
}
