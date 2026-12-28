import type { GitStatus } from '../app/git-status.js';

type Checkout = Pick<Extract<GitStatus, { state: 'git' }>, 'commit' | 'recent' | 'comparison'>;

export type Lane = {
  label?: string;
  // Commits since the most recent common commit of the connected lanes.
  commits?: number;
};

function distance(base: Checkout, peer: Checkout) {
  if (!base.recent || !peer.recent) return;
  const behind = base.recent.findIndex((id) => peer.recent!.includes(id));
  if (behind >= 0) return { ahead: peer.recent.indexOf(base.recent[behind]), behind };
  // Ignore a cached comparison as soon as either tip moves.
  if (peer.comparison?.against === base.recent[0]) return peer.comparison;
  if (base.comparison?.against === peer.recent[0])
    return { ahead: base.comparison.behind, behind: base.comparison.ahead };
}

// Compare the reported tips directly. Upstream refs belong to each checkout
// independently and may be stale, different, or absent.
export function compareCheckouts(repos: Checkout[]): Lane[] {
  const base = repos[0];
  if (!base || repos.length < 2) return [];
  const reference = base.recent ?? [];
  const related = repos.filter((r) => r.recent?.some((id) => reference.includes(id)));
  const joint =
    related.length > 1 ? reference.find((id) => related.every((r) => r.recent?.includes(id))) : undefined;
  const distances = repos.map((r) => distance(base, r));
  const pair = repos.length === 2 ? distances[1] : undefined;
  return repos.map((repo, index) => {
    const commits = pair
      ? index
        ? pair.ahead
        : pair.behind
      : joint
        ? (repo.recent?.indexOf(joint) ?? -1)
        : -1;
    const lane: Lane = commits >= 0 ? { commits } : {};
    if (!index) return lane;
    const diff = distances[index];
    if (!diff) {
      lane.label =
        !repo.commit || !base.commit
          ? 'No commit'
          : repo.commit === base.commit && (!repo.recent || !base.recent)
            ? 'Matching short ID'
            : 'Shared history unavailable';
    } else {
      const { ahead, behind } = diff;
      lane.label =
        [ahead && ahead + ' ahead', behind && behind + ' behind'].filter(Boolean).join(' · ') ||
        'Same commit';
    }
    return lane;
  });
}
