import type { DisplayJob } from '../desktop/contract.js';
import { completed } from './timeline.js';

/** Keep the four Overview slots useful without changing Activity's submission order. */
export function latestChecks(history: readonly DisplayJob[], selected = '', cardIndex = 0) {
  const recent = history.toSorted((a, b) => b.updatedAt - a.updatedAt);
  const running = recent.filter((job) => job.status === 'running');
  const results = recent.filter((j) => completed(j) && j.status !== 'cancelled' && j.status !== 'superseded');
  // The coordinator can skip unavailable targets. Without its hint, use submission order.
  const waiting = history.filter((job) => job.status === 'pending').reverse();
  const next = waiting.find((job) => job.queueHead) ?? waiting[0];
  // Keep this batch's newest outcome, including a sibling that finished before another job started.
  const active = [...running, ...waiting];
  const plans = new Set(active.map((job) => job.planId));
  const start = Math.min(...active.map((job) => job.createdAt));
  const fresh = results.filter((job) => job.updatedAt >= start || (job.planId && plans.has(job.planId)));

  const pinned = selected && history.find((job) => job.id === selected);
  const cards = new Set<DisplayJob>();
  const include = (job: DisplayJob | undefined) => {
    if (job && cards.size < 4) cards.add(job);
  };
  // Reserve a place for each state before filling spare slots with additional activity.
  if (pinned) include(pinned);
  include(running[0]);
  include(fresh[0]);
  include(next);
  running.forEach(include);
  // Give a recent retirement one slot without burying the live queue in a batch of cancellations.
  include(recent.slice(0, 4).find((job) => job.status === 'cancelled' || job.status === 'superseded'));
  fresh.forEach(include);
  waiting.forEach(include);
  results.forEach(include);
  recent.forEach(include);

  const visible = [...cards].filter((job) => job !== pinned);
  // Group the live runners first. Keep an expanded card in its original slot through transitions.
  visible.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
  if (pinned) visible.splice(cardIndex, 0, pinned);
  return visible;
}
