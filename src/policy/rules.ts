import type { Inventory } from './inventory.js';
import { sorted, supports, targetsFor } from './recipe.js';
import type { Comparison, Example, Finding, Recipe, SnapshotManifest } from './types.js';

/** Linear wildcard matching without executing user-provided regexes or expanding patterns. */
function wildcard(
  pattern: string[],
  input: string[],
  star: string,
  equals: (p: string, s: string) => boolean,
): boolean {
  let i = 0,
    j = 0,
    backtrack = -1,
    retry = 0;
  while (j < input.length) {
    if (pattern[i] === star) {
      backtrack = i++;
      retry = j;
    } else if (i < pattern.length && equals(pattern[i], input[j])) {
      i++;
      j++;
    } else if (backtrack < 0) return false;
    else {
      i = backtrack + 1;
      j = ++retry;
    }
  }
  while (pattern[i] === star) i++;
  return i === pattern.length;
}

export function matches(pattern: string, path: string): boolean {
  if (!pattern.includes('*')) return pattern === path;
  if (pattern === '**') return true;
  return wildcard(
    pattern.split('/'),
    path.split('/'),
    '**',
    (p, s) => p === '*' || (p.includes('*') ? wildcard([...p], [...s], '*', (a, b) => a === b) : p === s),
  );
}

export function changedPaths(current: SnapshotManifest, baseline?: SnapshotManifest): string[] {
  if (!baseline) return Object.keys(current.files);
  const before = new Set(baseline.executable),
    after = new Set(current.executable);
  return sorted([...Object.keys(current.files), ...Object.keys(baseline.files)]).filter(
    (path) => current.files[path] !== baseline.files[path] || before.has(path) !== after.has(path),
  );
}

const color = /^(?:color|background-color|border-color)$/;
const space = /^(?:(?:padding|margin)(?:-(?:left|right|top|bottom))?|gap|row-gap|column-gap)$/;
const size = /^(?:0|(?:[1-9]|[1-5]\d|6[0-4])px)$/;

/**
 * A deliberately small CSS language. Compare selector and property order as well as values.
 * Anything we cannot classify (variables, at-rules, new declarations, etc.) takes the wider path.
 */
function visualStructure(text: string, selectors: string[]): string | undefined {
  if (!text || text.length > 128_000) return;
  const structure: string[] = [];
  const rule = /([^{}]+)\{([^{}]+)\}\s*/gy;
  while (rule.lastIndex < text.length) {
    const match = rule.exec(text);
    if (!match || !selectors.includes(match[1].trim())) return;
    structure.push(match[1].trim());
    const declarations = match[2].trim().replace(/;$/, '').split(';');
    for (const declaration of declarations) {
      const pair = declaration.split(':').map((s) => s.trim());
      if (pair.length !== 2) return;
      const [property, value] = pair;
      if (color.test(property)) {
        if (!/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return;
      } else if (space.test(property)) {
        const parts = value.split(/\s+/);
        if (parts.length > 4 || parts.some((part) => !size.test(part))) return;
      } else return;
      structure.push(property);
    }
  }
  return JSON.stringify(structure);
}

type CssReader = (path: string) => { before: string; after: string } | undefined;
interface Match {
  ruleId: string;
  paths: string[];
}
export interface Selection {
  matched: Map<string, Match[]>;
  uncovered: string[];
  configuration: string[];
  visual: string[];
}

function config(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|(?:bun|pnpm)-?lock(?:b|\.yaml)?|\.nvmrc|\.node-version|\.tool-versions|\.npmrc|tsconfig(?:\..+)?\.json|(?:vitest|jest|playwright|vite|electron-vite|webpack|rollup|babel|cypress)\.config\..+)$/i.test(
    name,
  );
}

export function select(recipe: Recipe, paths: string[], css?: CssReader): Selection {
  const matched = new Map<string, Match[]>();
  const configuration = paths.filter(config);
  const visual = new Set<string>();
  const byRule = new Map<string, string[]>();
  const classified = new Set(configuration);
  for (const rule of recipe.rules) {
    const inputs = paths.filter((path) => rule.paths.some((pattern) => matches(pattern, path)));
    const selectors = rule.visualSelectors;
    if (!selectors) {
      byRule.set(rule.id, inputs);
      continue;
    }
    const valid = inputs.filter((path) => {
      const patch = css?.(path);
      if (!patch || patch.before === patch.after) return false;
      const before = visualStructure(patch.before, selectors);
      return !!before && before === visualStructure(patch.after, selectors);
    });
    for (const path of valid) visual.add(path);
    byRule.set(rule.id, valid);
  }
  for (const rule of recipe.rules) {
    if (!rule.visualSelectors && visual.size === paths.length) continue;
    const inputs = byRule.get(rule.id) ?? [];
    if (!inputs.length) continue;
    for (const path of inputs) classified.add(path);
    for (const id of rule.checks) {
      const list = matched.get(id) ?? [];
      list.push({ ruleId: rule.id, paths: inputs });
      matched.set(id, list);
    }
  }
  return { matched, uncovered: paths.filter((p) => !classified.has(p)), configuration, visual: [...visual] };
}

function simulate(recipe: Recipe, example: Example): string[] {
  const targets = targetsFor(recipe, example.targets);
  const selection = select(recipe, sorted(example.paths), (path) => example.css?.[path]);
  const ids = new Set([...selection.matched.keys(), ...(recipe.required?.routine ?? [])]);
  if (selection.uncovered.length) recipe.fallback.forEach((id) => ids.add(id));
  if (selection.configuration.length)
    recipe.suites.filter((s) => !s.manualOnly).forEach((s) => ids.add(s.id));
  for (const suite of recipe.suites) {
    if (!suite.manualOnly && suite.requires?.some((path) => example.paths.includes(path))) ids.add(suite.id);
  }
  return sorted(
    recipe.suites.filter((s) => ids.has(s.id) && targets.some((t) => supports(s, t))).map((s) => s.id),
  );
}

export function compare(before: Recipe, after: Recipe): Comparison[] {
  return after.examples.map((example) => {
    const expected = sorted(example.expected);
    const result = simulate(after, example);
    return {
      name: example.name,
      before: simulate(before, example),
      after: result,
      expected,
      matches: JSON.stringify(expected) === JSON.stringify(result),
    };
  });
}

export function findings(recipe: Recipe, inventory: Inventory): Finding[] {
  const result: Finding[] = [];
  const paths = new Set(inventory.paths);
  if (inventory.invalid) {
    result.push({
      code: 'invalid-package',
      reason: 'Package scripts cannot be verified.',
      paths: ['package.json'],
    });
  }
  for (const suite of recipe.suites) {
    const checkId = suite.id;
    if (suite.script && !Object.hasOwn(inventory.scripts, suite.script)) {
      result.push({
        code: 'missing-script',
        checkId,
        reason: 'Approved script is missing.',
        paths: ['package.json'],
      });
    } else if (suite.script && inventory.scripts[suite.script] !== suite.scriptDigest) {
      result.push({
        code: 'changed-script',
        checkId,
        reason: 'Script body differs from approval.',
        paths: ['package.json'],
      });
    }
    const missing = suite.requires?.filter((p) => !paths.has(p));
    if (missing?.length) {
      result.push({ code: 'missing-input', checkId, reason: 'Required input is missing.', paths: missing });
    }
    if (
      !suite.manualOnly &&
      !suite.requires?.length &&
      !recipe.initial?.includes(checkId) &&
      !recipe.rules.some((r) => r.checks.includes(checkId)) &&
      !recipe.fallback.includes(checkId) &&
      !Object.values(recipe.required ?? {}).some((a) => a.includes(checkId))
    ) {
      result.push({ code: 'unreachable', checkId, reason: 'No rule selects this suite.', paths: [] });
    }
  }
  for (const rule of recipe.rules) {
    if (!inventory.paths.some((path) => rule.paths.some((pattern) => matches(pattern, path)))) {
      result.push({
        code: 'stale-rule',
        ruleId: rule.id,
        reason: 'Rule matches no files.',
        paths: rule.paths,
      });
    }
  }
  const uncovered = inventory.paths.filter(
    (path) => !config(path) && !recipe.rules.some((r) => r.paths.some((pattern) => matches(pattern, path))),
  );
  if (uncovered.length)
    result.push({ code: 'uncovered', reason: 'No rule covers these files.', paths: uncovered });
  return result;
}
