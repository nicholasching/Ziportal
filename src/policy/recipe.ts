import { identifier, identifiers, isFixture, seconds, submission, tools } from '../queue/validation.js';
import { checkDigest, checkPath, sha256, validateSourcePins } from '../storage/manifest.js';
import type { CatalogItem, Milestone, Project, Recipe, Suite, Target } from './types.js';

export const milestones = ['routine', 'stage', 'release', 'full'] as const;
const frameworks: Project['framework'][] = ['electron-vite', 'electron', 'vite', 'node', 'generic'];
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const scriptName = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/;
export const scriptDigest = (body: string) => sha256(body);
export const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

export function defaultRecipe(): Recipe {
  return {
    suites: [{ id: 'fixture.pass' }, { id: 'fixture.fail', manualOnly: true }],
    rules: [{ id: 'source', paths: ['**'], checks: ['fixture.pass'] }],
    fallback: ['fixture.pass'],
    examples: [{ name: 'Source edit', paths: ['src/example.ts'], expected: ['fixture.pass'] }],
  };
}

export function assert(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error(message);
}

export function objectKeys(value: unknown, allowed: string[]): void {
  assert(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).every((key) => allowed.includes(key)),
    'Unsupported policy field',
  );
}

function array(value: unknown, required = false): void {
  assert(Array.isArray(value) && (!required || value.length) && value.length <= 256, 'Invalid policy list');
}

export function projectName(value: string): string {
  assert(typeof value === 'string', 'Missing project name');
  const name = value.normalize('NFC').trim();
  assert(
    name.length > 0 &&
      name.length <= 120 &&
      !/[\p{Cc}\p{Cf}/\\]/u.test(name) &&
      !uuid.test(name.normalize('NFKC')),
    'Invalid project name',
  );
  return name;
}

/** Reuse the queue wire format when computing target keys, including runtime ordering. */
export function targetKey(target: Target): string {
  objectKeys(target, ['platform', 'arch', 'toolchain', 'workerId', 'desktop', 'runtimes']);
  const normalized = submission({
    projectId: 'policy',
    snapshotId: 'policy',
    checkId: 'fixture.pass',
    target,
  }).target;
  // Explicitly empty requirements select exactly the same worker pool. They must
  // share the same baseline, queue key and automatic fallback allowance.
  if (!normalized.desktop) delete normalized.desktop;
  if (!normalized.runtimes?.length) delete normalized.runtimes;
  return JSON.stringify(normalized);
}

export function covers(required: Target, requested: Target): boolean {
  return (
    (required.platform === 'any' || requested.platform === required.platform) &&
    (!required.arch || required.arch === requested.arch) &&
    (!required.workerId || required.workerId === requested.workerId) &&
    (!required.toolchain || required.toolchain === requested.toolchain) &&
    (!required.desktop || !!requested.desktop) &&
    (!required.runtimes || required.runtimes.every((r) => requested.runtimes?.includes(r)))
  );
}

export function targetsFor(recipe: Recipe, requested?: Target[]): Target[] {
  const required = recipe.targets ?? [{ platform: 'any' }];
  if (requested) array(requested, true);
  const targets = requested ?? required;
  const result = new Set(targets.map(targetKey));
  for (const target of required) {
    // A more specific request may refine a configured platform, but cannot remove one.
    if (!targets.some((request) => covers(target, request))) result.add(targetKey(target));
  }
  return [...result].sort().map((key) => JSON.parse(key) as Target);
}

function pathPattern(pattern: string) {
  assert(typeof pattern === 'string' && pattern.length <= 512, 'Invalid rule path');
  checkPath(pattern.replaceAll('*', 'x'));
  assert(
    !/[{}[\]!]/.test(pattern) && pattern.split('/').every((part) => !part.includes('**') || part === '**'),
    'Unsupported path pattern',
  );
}

export function supports(suite: Suite, target: Target): boolean {
  return !suite.platforms || suite.platforms.includes('any') || suite.platforms.includes(target.platform);
}

export function automaticAt(recipe: Recipe, suite: Suite, milestone: Milestone): boolean {
  return (
    !suite.manualOnly && (milestone === 'release' || !recipe.verification?.releaseOnly?.includes(suite.id))
  );
}

function validateExecution(suite: Suite) {
  const { preparation, timeouts, isolation } = suite;
  if (preparation !== undefined) {
    objectKeys(preparation, [
      'version',
      'steps',
      'cleanup',
      'arch',
      'desktop',
      'runtimes',
      'tools',
      'network',
    ]);
    assert(preparation.version === 1, 'Unsupported preparation version');
    for (const steps of [preparation.steps, preparation.cleanup]) {
      if (steps === undefined) continue;
      array(steps);
      for (const step of steps) {
        objectKeys(step, ['script', 'scriptDigest']);
        assert(
          typeof step.script === 'string' && scriptName.test(step.script),
          'Expected an npm script name',
        );
        checkDigest(step.scriptDigest);
      }
    }
    if (preparation.arch !== undefined) identifier(preparation.arch, 'architecture');
    if (preparation.runtimes !== undefined) identifiers(preparation.runtimes, 'runtimes');
    if (preparation.tools !== undefined) tools(preparation.tools);
    if (preparation.desktop !== undefined)
      assert(typeof preparation.desktop === 'boolean', 'Invalid desktop requirement');
    if (preparation.network !== undefined)
      assert(typeof preparation.network === 'boolean', 'Invalid network requirement');
  }
  if (timeouts !== undefined) {
    objectKeys(timeouts, ['installation', 'preparation', 'execution', 'cleanup', 'overall']);
    for (const value of Object.values(timeouts)) seconds(value);
  }
  if (isolation !== undefined) {
    objectKeys(isolation, ['filesystem', 'installation', 'runtime']);
    assert(isolation.filesystem === 'restricted', 'Invalid filesystem restriction');
    assert(
      isolation.installation === 'offline' || isolation.installation === 'online',
      'Invalid installation network',
    );
    assert(isolation.runtime === 'offline' || isolation.runtime === 'loopback', 'Invalid runtime network');
    assert(
      !preparation?.network || isolation.installation === 'online',
      'A network requirement conflicts with offline installation',
    );
  }
}

export function validateSuite(suite: Suite, smoke?: string): void {
  objectKeys(suite, [
    'id',
    'script',
    'scriptDigest',
    'platforms',
    'resources',
    'requires',
    'manualOnly',
    'preparation',
    'timeouts',
    'isolation',
  ]);
  identifier(suite.id, 'suite id');
  if (isFixture(suite.id) || suite.id === smoke) {
    assert(
      suite.preparation === undefined && suite.timeouts === undefined && suite.isolation === undefined,
      'Fixtures and smoke checks do not support preparation, timeouts or isolation',
    );
  } else validateExecution(suite);
  if (isFixture(suite.id)) {
    assert(
      suite.script === undefined && suite.scriptDigest === undefined,
      'Built-in check cannot run a script',
    );
  } else {
    assert(
      !suite.id.startsWith('fixture.') && typeof suite.script === 'string' && scriptName.test(suite.script),
      'Expected an npm script name',
    );
    checkDigest(suite.scriptDigest);
  }
  if (suite.manualOnly !== undefined) assert(typeof suite.manualOnly === 'boolean', 'Invalid manual flag');
  if (suite.platforms !== undefined) {
    array(suite.platforms, true);
    suite.platforms.forEach((platform) => targetKey({ platform }));
  }
  if (suite.requires !== undefined) {
    array(suite.requires);
    suite.requires.forEach(checkPath);
  }
  if (suite.resources !== undefined) {
    objectKeys(suite.resources, ['cpu', 'memoryMb', 'exclusive']);
    submission({
      projectId: 'policy',
      snapshotId: 'policy',
      checkId: suite.id,
      policyVersion: 1,
      target: { platform: 'any' },
      resources: suite.resources,
    });
  }
}

/** Rules are data. Reject unknown fields to keep unsupported syntax from silently reducing coverage. */
export function validateRecipe(recipe: Recipe): Recipe {
  objectKeys(recipe, [
    'suites',
    'rules',
    'initial',
    'fallback',
    'targets',
    'required',
    'verification',
    'examples',
    'smoke',
    'sourceAllowlist',
  ]);
  if (recipe.sourceAllowlist !== undefined) validateSourcePins(recipe.sourceAllowlist);
  array(recipe.suites, true);
  array(recipe.rules);
  array(recipe.examples, true);
  const automatic = new Set<string>();
  const ids = new Set<string>();
  for (const suite of recipe.suites) {
    validateSuite(suite, recipe.smoke);
    assert(!ids.has(suite.id), 'Duplicate suite');
    ids.add(suite.id);
    if (!suite.manualOnly) automatic.add(suite.id);
  }
  assert(automatic.size, 'No automatic checks');
  if (recipe.smoke !== undefined) {
    assert(
      automatic.has(recipe.smoke) && recipe.suites.some((s) => s.id === recipe.smoke && s.script),
      'A smoke check must name a pinned, automatic script suite',
    );
  }
  const releaseOnly = new Set<string>();
  function checks(list: string[], required = false, release = false) {
    array(list, required);
    assert(
      list.every((id) => automatic.has(id)),
      'Unknown or manual-only suite',
    );
    assert(release || list.every((id) => !releaseOnly.has(id)), 'Release-only suite used below release');
  }
  if (recipe.verification !== undefined) {
    objectKeys(recipe.verification, ['stage', 'releaseOnly']);
    const { stage, releaseOnly: ids } = recipe.verification;
    assert(stage === 'affected' || stage === 'all', 'Invalid stage selection');
    if (ids !== undefined) {
      checks(ids);
      for (const id of ids) releaseOnly.add(id);
      assert(releaseOnly.size < automatic.size, 'No automatic checks below release');
      assert(!recipe.smoke || !releaseOnly.has(recipe.smoke), 'A smoke check cannot be release-only');
    }
  }
  if (recipe.targets !== undefined) {
    array(recipe.targets, true);
    recipe.targets.forEach(targetKey);
  }
  if (recipe.initial !== undefined) checks(recipe.initial, true);
  if (recipe.required !== undefined) {
    objectKeys(recipe.required, [...milestones]);
    for (const [level, list] of Object.entries(recipe.required)) checks(list, false, level === 'release');
  }
  checks(recipe.fallback);
  const ruleIds = new Set<string>();
  for (const rule of recipe.rules) {
    objectKeys(rule, ['id', 'paths', 'checks', 'visualSelectors', 'minimum']);
    identifier(rule.id, 'rule id');
    assert(!ruleIds.has(rule.id), 'Duplicate rule');
    ruleIds.add(rule.id);
    array(rule.paths, true);
    rule.paths.forEach(pathPattern);
    if (rule.visualSelectors !== undefined) {
      array(rule.visualSelectors, true);
      assert(
        rule.paths.every((path) => path.endsWith('.css') && !path.includes('*')),
        'Visual rules need explicit CSS files',
      );
      for (const selector of rule.visualSelectors) {
        assert(
          typeof selector === 'string' &&
            selector.length <= 160 &&
            /^\.[a-zA-Z_][\w-]*(?: \.[a-zA-Z_][\w-]*)*$/.test(selector),
          'Unsupported visual selector',
        );
      }
    }
    if (rule.minimum !== undefined)
      assert(rule.minimum === 'stage' || rule.minimum === 'full', 'Invalid rule minimum');
    checks(rule.checks, !rule.visualSelectors || !!rule.minimum);
  }
  for (const example of recipe.examples) {
    objectKeys(example, ['name', 'paths', 'targets', 'expected', 'css', 'milestone', 'expectedMilestone']);
    assert(
      typeof example.name === 'string' &&
        example.name.trim() &&
        example.name.length <= 160 &&
        !/[\p{Cc}\p{Cf}]/u.test(example.name),
      'Invalid example name',
    );
    array(example.paths, true);
    example.paths.forEach(checkPath);
    if (example.targets !== undefined) targetsFor(recipe, example.targets);
    for (const level of [example.milestone, example.expectedMilestone])
      assert(level === undefined || milestones.includes(level), 'Invalid example milestone');
    checks(example.expected, false, true);
    if (example.css !== undefined) {
      objectKeys(example.css, example.paths);
      for (const patch of Object.values(example.css)) {
        objectKeys(patch, ['before', 'after']);
        assert(
          typeof patch.before === 'string' &&
            typeof patch.after === 'string' &&
            patch.before.length + patch.after.length <= 16_384,
          'Invalid example CSS',
        );
      }
    }
  }
  assert(JSON.stringify(recipe).length <= 1_048_576, 'Policy too large');
  return structuredClone(recipe);
}

export function validateCatalog(item: CatalogItem): CatalogItem {
  objectKeys(item, ['id', 'name', 'version', 'framework', 'scripts', 'recipe']);
  assert(
    typeof item.id === 'string' && uuid.test(item.id) && item.id === item.id.toLowerCase(),
    'Invalid project id',
  );
  assert(Number.isSafeInteger(item.version) && item.version > 0, 'Invalid policy version');
  assert(frameworks.includes(item.framework), 'Unknown framework');
  array(item.scripts);
  assert(
    item.scripts.every((name) => typeof name === 'string' && scriptName.test(name)),
    'Invalid script catalog',
  );
  return {
    id: item.id,
    name: projectName(item.name),
    version: item.version,
    framework: item.framework,
    scripts: sorted(item.scripts),
    recipe: validateRecipe(item.recipe),
  };
}
