import type { DisplayJob } from '../desktop/contract.js';
import { completed } from './timeline.js';

/** Rank the Overview cards without changing Activity's submission order. */
export function latestChecks(history: readonly DisplayJob[], selected = '', cardIndex = 0) {
  const recent = history.toSorted((a, b) => b.updatedAt - a.updatedAt);
  const running = recent.filter((job) => job.status === 'running');
  const others = recent.filter((job) => job.status !== 'running');
  const cards = running.slice(0, 4);
  if (cards.length < 4) {
    cards.push(...others.slice(0, 4 - cards.length));
  } else {
    // Keep one result that arrived during the current work, even as runners renew leases.
    const result = others.find(completed);
    if (result && running.some((job) => job.createdAt <= result.updatedAt)) cards[3] = result;
  }

  // Keep the open card in the same slot, but use its new status and attempt history.
  const pinned = selected && history.find((job) => job.id === selected);
  if (!pinned) return cards;
  const visible = cards.filter((job) => job !== pinned);
  visible.splice(cardIndex, 0, pinned);
  return visible.slice(0, 4);
}
