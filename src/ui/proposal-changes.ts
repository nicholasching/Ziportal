import type { Comparison, Recipe } from '../policy/types.js';

export function changedOutcome(row: Comparison) {
  if (!row.matches || row.beforeMilestone !== row.afterMilestone || row.before.length !== row.after.length)
    return true;
  const checks = new Set(row.after);
  return row.before.some((id) => !checks.has(id));
}

// Recipes are JSON. Ignore object key order while preserving ordered inputs such as preparation steps.
function fingerprint(value: unknown) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

function changedEntries<T>(before: T[], after: T[], key: (entry: T) => string) {
  const previous = new Map(before.map((entry) => [key(entry), entry]));
  const next = new Map(after.map((entry) => [key(entry), entry]));
  // With ambiguous names or a reordering, show the whole affected list rather than losing context.
  if (
    previous.size !== before.length ||
    next.size !== after.length ||
    fingerprint([...previous.keys()].filter((id) => next.has(id))) !==
      fingerprint([...next.keys()].filter((id) => previous.has(id)))
  )
    return [before, after];
  const changed = new Set([...previous.keys(), ...next.keys()]);
  for (const id of changed) {
    if (fingerprint(previous.get(id)) === fingerprint(next.get(id))) changed.delete(id);
  }
  return [
    before.filter((entry) => changed.has(key(entry))),
    after.filter((entry) => changed.has(key(entry))),
  ];
}

// Only the presentation is filtered. Approval and command checks always use the original proposal.
export function recipeChanges(current: Recipe, proposed: Recipe) {
  const before: Partial<Recipe> = {};
  const after: Partial<Recipe> = {};
  const fields = new Set([...Object.keys(current), ...Object.keys(proposed)] as (keyof Recipe)[]);
  for (const field of fields) {
    if (fingerprint(current[field]) === fingerprint(proposed[field])) continue;
    if (field === 'suites') {
      [before.suites, after.suites] = changedEntries(current.suites, proposed.suites, (suite) => suite.id);
    } else if (field === 'rules') {
      [before.rules, after.rules] = changedEntries(current.rules, proposed.rules, (rule) => rule.id);
    } else if (field === 'examples') {
      [before.examples, after.examples] = changedEntries(
        current.examples,
        proposed.examples,
        (example) => example.name,
      );
    } else if (field === 'sourceAllowlist') {
      [before.sourceAllowlist, after.sourceAllowlist] = changedEntries(
        current.sourceAllowlist ?? [],
        proposed.sourceAllowlist ?? [],
        (pin) => pin.path,
      );
    } else {
      Object.assign(before, { [field]: current[field] });
      Object.assign(after, { [field]: proposed[field] });
    }
  }
  const scripts = new Set(after.suites?.map((suite) => suite.id));
  if (current.smoke !== proposed.smoke) {
    if (current.smoke) scripts.add(current.smoke);
    if (proposed.smoke) scripts.add(proposed.smoke);
  }
  return { before, after, scripts, changed: Object.keys(after).length > 0 };
}
