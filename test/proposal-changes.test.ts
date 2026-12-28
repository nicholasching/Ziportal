import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultRecipe } from '../src/policy/recipe.js';
import { changedOutcome, recipeChanges } from '../src/ui/proposal-changes.js';

test('proposal comparisons show changed membership, level, or a failed expectation', () => {
  const same = { name: 'Editor', before: ['a', 'b'], after: ['b', 'a'], expected: ['a', 'b'], matches: true };
  assert.equal(changedOutcome(same), false);
  assert.equal(changedOutcome({ ...same, after: ['a', 'c'] }), true);
  assert.equal(changedOutcome({ ...same, after: ['b'] }), true);
  assert.equal(changedOutcome({ ...same, beforeMilestone: 'routine', afterMilestone: 'stage' }), true);
  assert.equal(changedOutcome({ ...same, matches: false }), true);
});

test('recipe changes retain removed definitions, smoke role edits and file exceptions without touching either plan', () => {
  const current = defaultRecipe();
  current.suites.push({ id: 'unit', script: 'test', scriptDigest: 'a'.repeat(64) });
  current.sourceAllowlist = [
    { path: 'key.ts', digest: 'a'.repeat(64) },
    { path: 'stable.ts', digest: 'b'.repeat(64) },
  ];
  current.smoke = 'unit';
  const proposed = structuredClone(current);
  proposed.suites.splice(1, 1);
  proposed.sourceAllowlist![0].digest = 'c'.repeat(64);
  proposed.rules[0] = { paths: ['**'], checks: ['fixture.pass'], id: 'source' };
  delete proposed.smoke;
  const original = structuredClone([current, proposed]);
  const changes = recipeChanges(current, proposed);
  assert.equal(changes.changed, true);
  assert.deepEqual(changes.before.suites, [current.suites[1]]);
  assert.deepEqual(changes.after.suites, []);
  assert.equal(changes.before.rules, undefined);
  assert.deepEqual(changes.after.sourceAllowlist, [proposed.sourceAllowlist![0]]);
  assert.equal(changes.before.smoke, 'unit');
  assert.deepEqual([...changes.scripts], ['unit']);
  assert.deepEqual([current, proposed], original);
  assert.equal(recipeChanges(current, structuredClone(current)).changed, false);
});

test('ordered preparation and duplicate example names retain their review context', () => {
  const current = defaultRecipe();
  const a = { script: 'a', scriptDigest: 'a'.repeat(64) };
  const b = { script: 'b', scriptDigest: 'b'.repeat(64) };
  current.suites.push({ id: 'test', ...a, preparation: { version: 1, steps: [a, b] } });
  current.examples.push({ ...current.examples[0], paths: ['new.ts'] });
  const next = structuredClone(current);
  next.suites[2].preparation!.steps!.reverse();
  next.examples[1].paths = ['other.ts'];
  const changes = recipeChanges(current, next);
  assert.deepEqual(changes.after.examples, next.examples);
  assert.deepEqual(changes.after.suites, [next.suites[2]]);
  assert.deepEqual([...changes.scripts], ['test']);
});
