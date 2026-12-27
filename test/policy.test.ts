import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  Policy,
  defaultRecipe,
  scriptDigest,
  type Evidence,
  type Plan,
  type PlannedCheck,
  type Recipe,
  type SnapshotManifest,
  type Target,
} from '../src/policy/index.js';
import { manifestId, sha256 } from '../src/storage/manifest.js';

const scripts = { check: 'node --test', spelling: 'node check-copy.js' };
const pkg = JSON.stringify({ scripts, devDependencies: { vite: '1' } });
const initial = { 'package.json': pkg, 'src/main/reader/index.ts': 'original', 'docs/intro.md': 'intro' };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-policy-')));
  function checkout(name: string) {
    const folder = join(root, name);
    mkdirSync(join(folder, 'src/main/reader'), { recursive: true });
    mkdirSync(join(folder, 'docs'), { recursive: true });
    for (const [path, body] of Object.entries(initial)) writeFileSync(join(folder, path), body);
    return folder;
  }
  const source = checkout('one');
  const second = checkout('two');
  const file = join(root, 'local.sqlite');
  const handles: DatabaseSync[] = [];
  const blobs = new Map<string, Buffer>();
  let now = 100_000;
  function restart() {
    const db = new DatabaseSync(file);
    handles.push(db);
    db.exec('PRAGMA busy_timeout=8000; PRAGMA journal_mode=WAL');
    const policy = new Policy(
      db,
      () => ++now,
      (_project, _snapshot, digest) => {
        const bytes = blobs.get(digest);
        assert.ok(bytes);
        return bytes;
      },
    );
    return { db, policy };
  }
  t.after(() => {
    for (const db of handles) if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { db, policy } = restart();
  const project = policy.add(source, 'Sample project');
  function snap(
    contents: Record<string, string> = initial,
    projectId = project.id,
    executable: string[] = [],
  ): SnapshotManifest {
    const files = Object.fromEntries(
      Object.entries(contents).map(([path, body]) => {
        const digest = sha256(body);
        blobs.set(digest, Buffer.from(body));
        return [path, digest];
      }),
    );
    return { projectId, files, executable, id: manifestId(projectId, files, executable), createdAt: ++now };
  }
  return { db, policy, id: project.id, snap, source, second, root, restart, file };
}

function recipe(): Recipe {
  return {
    suites: [
      { id: 'fixture.pass' },
      { id: 'text', script: 'spelling', scriptDigest: scriptDigest(scripts.spelling) },
      { id: 'all', script: 'check', scriptDigest: scriptDigest(scripts.check) },
    ],
    rules: [
      { id: 'reader', paths: ['src/main/reader/**'], checks: ['fixture.pass'] },
      { id: 'copy', paths: ['docs/*.md'], checks: ['text'] },
    ],
    fallback: ['all'],
    examples: [
      { name: 'native', paths: ['src/main/reader/shortcut.ts'], expected: ['fixture.pass'] },
      {
        name: 'mixed',
        paths: ['src/main/reader/index.ts', 'docs/intro.md'],
        expected: ['fixture.pass', 'text'],
      },
      { name: 'unknown', paths: ['src/main/shared/input.ts'], expected: ['all'] },
    ],
  };
}

function install(policy: Policy, project: string, value = recipe()) {
  const proposal = policy.propose(project, value);
  assert.ok(proposal.comparisons.every((c) => c.matches));
  const p = policy.approve(project, proposal.id);
  return policy.trust(project, p.version);
}

function evidence(plan: Plan, check: PlannedCheck, overrides: Partial<Evidence> = {}): Evidence {
  const { platform, arch, workerId, desktop, runtimes, toolchain } = check.target;
  return {
    projectId: plan.projectId,
    planId: plan.id,
    snapshotId: plan.snapshotId,
    checkId: check.checkId,
    target: check.target,
    jobId: randomUUID(),
    passed: true,
    workerId,
    environment: {
      platform: platform === 'any' ? 'linux' : platform,
      arch: arch ?? 'x64',
      desktop,
      runtimes,
      toolchain,
    },
    ...overrides,
  };
}

function pass(policy: Policy, plan: Plan) {
  for (const check of plan.checks) if (check.dispatch) policy.record(evidence(plan, check));
  assert.equal(policy.gate(plan.projectId, plan.id).verified, true);
}

const requested = (plan: Plan) =>
  plan.checks
    .filter((c) => c.dispatch)
    .map((c) => c.checkId)
    .sort();

test('canonical enrollment and explicit bindings keep two projects and an unrelated nested repository isolated', (t) => {
  const { policy, id, source, second, root, snap, db, restart } = fixture(t);
  const other = policy.add(second, 'Other');
  assert.equal(policy.get('Sample PROJECT').id, id);
  assert.equal(policy.get(id).framework, 'vite');
  assert.deepEqual(policy.get(id).scripts, ['check', 'spelling']);
  assert.deepEqual(policy.inventory(id), {
    check: sha256(scripts.check),
    spelling: sha256(scripts.spelling),
  });
  assert.equal(policy.get(id).trusted, true);
  assert.equal(policy.resolve(join(source, 'src/main'))?.id, id);
  assert.throws(() => policy.add(join(source, 'src')), /bound/);
  assert.throws(() => policy.link(id, { store: second }));
  assert.throws(() => policy.link(id, { store: join(source, 'new') }), /overlaps/);
  const store = join(root, 'study');
  assert.equal(policy.link(id, { store }).store, store);
  assert.throws(() => policy.link(other.id, { store: join(store, 'nested') }), /bound/);
  const foreign = join(root, 'foreign');
  mkdirSync(join(foreign, '.git'), { recursive: true });
  assert.throws(() => policy.link(id, { store: join(foreign, 'study') }), /Git/);
  mkdirSync(join(source, 'embedded', '.git'), { recursive: true });
  assert.equal(policy.resolve(join(source, 'embedded')), undefined);
  const alias = join(root, 'alias');
  symlinkSync(second, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(policy.resolve(alias)?.id, other.id);
  assert.throws(() => policy.link(id, { store: alias }));
  const manifest = snap();
  assert.throws(() => policy.plan(other.id, manifest), /another project/);
  assert.throws(() => policy.plan(id, { ...manifest, files: {} }), /digest/);
  const plan = policy.plan(id, manifest, { reserve: true });
  assert.throws(() => policy.getPlan(other.id, plan.id), /Unknown plan/);
  assert.throws(() => policy.record(evidence(plan, plan.checks[0], { projectId: other.id })), /Unknown plan/);
  db.close();
  const recovered = restart().policy;
  assert.equal(recovered.resolve(source)?.id, id);
  assert.equal(recovered.get(id).store, store);
  assert.equal(recovered.resolve(second)?.id, other.id);
  assert.equal(recovered.resolve(root), undefined);
  assert.equal(recovered.context(root), '');
  assert.equal(recovered.context(''), '');
});

test('revision import cannot grant local trust, replace the coordinator, leak paths or silently change commands', (t) => {
  const { policy, id, source, second, root } = fixture(t);
  const catalog = policy.export(id);
  assert.deepEqual(Object.keys(catalog).sort(), ['framework', 'id', 'name', 'recipe', 'scripts', 'version']);
  assert.ok(!JSON.stringify(catalog).includes(root));
  assert.ok(!JSON.stringify(catalog).includes(scripts.check));
  assert.throws(() => policy.import(catalog), /coordinator/);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const remote = new Policy(db);
  assert.throws(() => remote.import(Object.assign({ checkout: source }, catalog)), /Unsupported/);
  assert.equal(remote.import(catalog).trusted, false);
  assert.equal(remote.link(id, { checkout: second }).authority, false);
  assert.throws(() => remote.propose(id, recipe()), /coordinator/);
  assert.throws(() => remote.trust(id, catalog.version + 1), /current/);
  remote.trust(id, catalog.version);
  assert.equal(remote.import(catalog).trusted, true);
  assert.throws(() => remote.import({ ...catalog, name: 'changed' }), /Conflicting/);
  const current = install(policy, id);
  const updated = remote.import(policy.export(id));
  assert.equal(updated.version, current.version);
  assert.equal(updated.trusted, false);
  assert.equal(updated.checkout, second);
  assert.throws(() => remote.import(catalog), /Stale/);
  assert.deepEqual(remote.export(id, 1), catalog);
  remote.trust(id, updated.version);
  assert.equal(remote.link(id, { checkout: source }).trusted, false);
});

test('disconnect persists local distrust without deleting the project, local store or approved catalog', (t) => {
  const { policy, id, second, root } = fixture(t);
  const project = install(policy, id);
  const catalog = policy.export(id);
  const dbFile = join(root, 'companion.sqlite');
  const db = new DatabaseSync(dbFile);
  const remote = new Policy(db);
  remote.import(catalog);
  remote.link(id, { checkout: second, store: join(root, 'offline') });
  const bound = remote.trust(id, project.version);
  const disconnected = remote.distrust(bound.name);
  assert.deepEqual(disconnected, { ...bound, trusted: false });
  assert.deepEqual(remote.distrust(id), disconnected);
  db.close();
  const reopened = new DatabaseSync(dbFile);
  t.after(() => reopened.close());
  const restored = new Policy(reopened);
  assert.deepEqual(restored.get(id), disconnected);
  assert.deepEqual(restored.export(id), catalog);
  assert.equal(restored.import(catalog).trusted, false);
  assert.equal(policy.get(id).trusted, true);
  assert.equal(restored.trust(id, project.version).trusted, true);
});

test('proposals require passing examples, reject unknown syntax and invalidate competing approvals', (t) => {
  const { policy, id } = fixture(t);
  assert.throws(() => policy.propose(id, { ...recipe(), examples: [] }), /list/);
  assert.throws(() => policy.propose(id, { ...recipe(), fallback: ['missing'] }), /Unknown/);
  assert.throws(() => policy.propose(id, Object.assign({ shell: 'command' }, recipe())), /Unsupported/);
  const invalid = recipe();
  invalid.rules[0].paths = ['../**'];
  assert.throws(() => policy.propose(id, invalid), /path/);
  invalid.rules[0].paths = ['src/**.js'];
  assert.throws(() => policy.propose(id, invalid), /pattern/);
  const badSuite = recipe();
  badSuite.suites[1].script = '--test';
  assert.throws(() => policy.propose(id, badSuite), /npm script/);
  const broken = recipe();
  broken.examples[0].expected = ['all'];
  const bad = policy.propose(id, broken);
  assert.deepEqual(bad.comparisons[0].after, ['fixture.pass']);
  assert.equal(bad.comparisons[0].matches, false);
  assert.throws(() => policy.approve(id, bad.id), /examples/);
  const older = policy.propose(id, recipe());
  const active = policy.approve(id, policy.propose(id, recipe()).id);
  assert.equal(active.trusted, false);
  assert.equal(active.version, 2);
  assert.throws(() => policy.approve(id, older.id), /Stale/);
  assert.equal(policy.proposals(id).filter((p) => p.approved).length, 1);
  assert.deepEqual(policy.policy(id, 1), defaultRecipe());
});

test('queued plans match the exact snapshot and target, retain failures and require fresh release evidence', (t) => {
  const { policy, id, snap } = fixture(t);
  const target: Target = { platform: 'windows', arch: 'x64', toolchain: 'node-24', workerId: 'worker-one' };
  const source = snap();
  const preview = policy.plan(id, source, { targets: [target] });
  assert.throws(() => policy.record(evidence(preview, preview.checks[0])), /dispatch/);
  assert.equal(policy.gate(id, preview.id).verified, false);
  const plan = policy.plan(id, source, { targets: [target], reserve: true });
  const check = plan.checks[0];
  assert.equal(policy.plan(id, source, { targets: [target], reserve: true }).id, plan.id);
  const accepted = evidence(plan, check, {
    workerId: 'worker-one',
    environment: { platform: 'windows', arch: 'x64', toolchain: 'node-24' },
  });
  assert.throws(() => policy.record({ ...accepted, snapshotId: 'other' }), /dispatch/);
  assert.throws(() => policy.record({ ...accepted, target: { platform: 'linux' } }), /requested/);
  assert.throws(() => policy.record({ ...accepted, workerId: 'worker-two' }), /worker/);
  assert.throws(
    () => policy.record({ ...accepted, environment: { platform: 'macos', arch: 'arm64' } }),
    /target/,
  );
  assert.equal(policy.gate(id, plan.id).pending.length, 1);
  policy.record(accepted);
  policy.record(accepted);
  assert.throws(() => policy.record({ ...accepted, passed: false }), /Conflicting/);
  assert.equal(policy.gate(id, plan.id).verified, true);
  const release = () => policy.plan(id, source, { targets: [target], reserve: true, milestone: 'release' });
  const failed = release();
  assert.equal(failed.checks[0].dedupeKey, undefined);
  assert.throws(() => policy.record({ ...accepted, planId: failed.id }), /UNIQUE/);
  policy.record({ ...accepted, jobId: randomUUID(), planId: failed.id, passed: false });
  assert.equal(policy.gate(id, failed.id).failed.length, 1);
  const next = release();
  assert.notEqual(next.id, failed.id);
  assert.equal(policy.gate(id, next.id).verified, false);
  assert.equal(policy.gate(id, failed.id).verified, false);
  const manual = policy.plan(id, source, { reserve: true, extra: ['fixture.fail'] });
  assert.deepEqual(requested(manual), ['fixture.fail', 'fixture.pass']);
  assert.throws(() => policy.plan(id, source, { extra: ['arbitrary'] }), /Unapproved/);
});

test('cumulative per-suite baselines remain isolated by lineage, architecture, toolchain and platform', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = recipe();
  value.targets = [
    { platform: 'macos', arch: 'arm64' },
    { platform: 'windows', arch: 'x64', toolchain: 'node-24' },
  ];
  install(policy, id, value);
  const start = snap();
  const first = policy.plan(id, start, { reserve: true });
  assert.equal(first.checks.length, 6);
  pass(policy, first);
  const edited = { ...initial, 'src/main/reader/index.ts': 'second' };
  const pending = policy.plan(id, snap(edited), { reserve: true });
  assert.deepEqual(requested(pending), ['fixture.pass', 'fixture.pass']);
  const mac = pending.checks.find((c) => c.target.platform === 'macos')!;
  policy.record(evidence(pending, mac));
  const next = policy.plan(id, snap({ ...edited, 'docs/intro.md': 'v2' }), { reserve: true });
  assert.deepEqual(requested(next), ['fixture.pass', 'text', 'text']);
  const cumulative = next.checks.find((c) => c.checkId === 'fixture.pass')!;
  assert.equal(cumulative.target.platform, 'windows');
  assert.equal(cumulative.baseline, start.id);
  assert.deepEqual(cumulative.paths, ['docs/intro.md', 'src/main/reader/index.ts']);
  pass(policy, next);
  policy.record(
    evidence(
      pending,
      pending.checks.find((c) => c.target.platform === 'windows')!,
    ),
  );
  const newContent = snap({ ...edited, 'src/main/reader/index.ts': 'third', 'docs/intro.md': 'v2' });
  const latest = policy.plan(id, newContent, { targets: [{ platform: 'macos', arch: 'arm64' }] });
  assert.equal(latest.checks.find((c) => c.target.platform === 'windows')?.baseline, next.snapshotId);
  assert.equal(latest.checks.find((c) => c.target.platform === 'macos')?.baseline, pending.snapshotId);
  assert.ok(policy.plan(id, newContent, { lineage: 'separate' }).checks.every((c) => !c.baseline));
  for (const target of [
    { platform: 'windows', arch: 'arm64', toolchain: 'node-24' },
    { platform: 'windows', arch: 'x64', toolchain: 'node-26' },
  ] as Target[]) {
    const special = policy.plan(id, newContent, { targets: [target] });
    assert.ok(
      special.checks.some(
        (c) => !c.baseline && c.target.arch === target.arch && c.target.toolchain === target.toolchain,
      ),
    );
  }
});

test('script drift and missing fixtures block verification without stopping independent checks', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = recipe();
  value.suites[1].requires = ['docs/intro.md'];
  const p = policy.approve(id, policy.propose(id, value).id);
  const untrusted = policy.plan(id, snap(), { reserve: true });
  assert.deepEqual(requested(untrusted), ['fixture.pass']);
  assert.equal(policy.gate(id, untrusted.id).verified, false);
  policy.trust(id, p.version);
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  const changed = snap({
    'src/main/reader/index.ts': 'new',
    'package.json': JSON.stringify({ scripts: { check: 'changed', spell: 'renamed' } }),
  });
  const plan = policy.plan(id, changed, { reserve: true });
  assert.deepEqual(requested(plan), ['fixture.pass']);
  assert.deepEqual(plan.findings.map((f) => f.code).sort(), [
    'changed-script',
    'missing-input',
    'missing-script',
    'stale-rule',
  ]);
  policy.record(evidence(plan, plan.checks[0]));
  assert.equal(policy.gate(id, plan.id).verified, false);
  assert.ok(policy.reviews(id).some((r) => r.code === 'changed-script'));
  const broken = policy.check(id, snap({ ...initial, 'package.json': '{' }));
  assert.ok(broken.some((f) => f.code === 'invalid-package'));
});

test('narrow visual examples require parsed color or spacing edits, isolated manual review and stable selectors', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = recipe();
  const file = 'style.css';
  const before = '.accent { color: #333; padding: 2px; }';
  const after = '.accent { color: #112233; padding: 4px; }';
  value.rules.push(
    { id: 'theme', paths: [file], checks: [], visualSelectors: ['.accent'] },
    { id: 'layout', paths: ['*.css'], checks: ['all'] },
  );
  value.examples.push({ name: 'palette', paths: [file], expected: [], css: { [file]: { before, after } } });
  install(policy, id, value);
  pass(policy, policy.plan(id, snap({ ...initial, [file]: before }), { reserve: true }));
  const visual = policy.plan(id, snap({ ...initial, [file]: after }), { reserve: true });
  assert.deepEqual(visual.checks, []);
  assert.equal(visual.manualReview, true);
  assert.equal(policy.gate(id, visual.id).verified, false);
  assert.equal(policy.confirm(id, visual.id).verified, true);
  const mixed = policy.plan(id, snap({ ...initial, [file]: after, 'src/main/reader/keys.ts': 'input' }));
  assert.deepEqual(requested(mixed), ['all', 'fixture.pass']);
  for (const css of [
    '.other { color: #556; padding: 1px; }',
    '.accent { top: 1px; }',
    '.accent { color: red; }',
    '.accent { color: #555; padding: 500px; }',
    '@import url(external);',
    '.accent { color: #abc; }',
  ]) {
    const plan = policy.plan(id, snap({ ...initial, [file]: css }));
    assert.deepEqual(requested(plan), ['all']);
    assert.equal(plan.manualReview, false);
  }
  assert.deepEqual(requested(policy.plan(id, snap({ ...initial, [file]: after }, id, [file]))), ['all']);
});

test('concurrent processes share one fallback reservation across retries, restarts and unrelated rule versions', async (t) => {
  const { policy, db, id, snap, file, restart, source, second, root } = fixture(t);
  install(policy, id);
  const other = policy.add(second, 'Other');
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  const moved = { 'package.json': pkg, 'src/main/viewer/index.ts': 'original', 'docs/intro.md': 'intro' };
  const first = snap(moved);
  const dry = policy.plan(id, first);
  assert.equal(dry.reviews.length, 1);
  assert.equal(dry.reviews[0].fallbackCount, 0);
  assert.equal(dry.reviews[0].ruleId, 'reader');
  assert.deepEqual(requested(dry), ['all', 'fixture.pass']);
  db.exec('BEGIN IMMEDIATE');
  const rolledBack = policy.plan(id, first, { reserve: true });
  assert.equal(rolledBack.reviews[0].fallbackCount, 1);
  db.exec('ROLLBACK');
  assert.equal(policy.reviews(id)[0].fallbackCount, 0);
  db.close();
  const program = `
    import { DatabaseSync } from 'node:sqlite';
    const { Policy } = await import(process.argv[1]);
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA busy_timeout=8000');
    const service = new Policy(db);
    const source = JSON.parse(process.argv[3]);
    console.log(JSON.stringify(service.plan(source.projectId, source, { reserve:true })));
    db.close();
  `;
  const race = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      program,
      new URL('../src/policy/index.js', import.meta.url).href,
      file,
      JSON.stringify(first),
    ]);
    return JSON.parse(stdout) as Plan;
  };
  const [a, b] = await Promise.all([race(), race()]);
  assert.equal(a.id, b.id);
  assert.deepEqual(requested(a), ['all', 'fixture.pass']);
  const recovered = restart().policy;
  const [gap] = recovered.reviews(id);
  assert.equal(gap.fallbackCount, 1);
  assert.equal(gap.subsystem, 'src/main/viewer');
  assert.equal(recovered.reviews(other.id).length, 0);
  const context = recovered.context(join(source, 'src'));
  assert.ok(context.includes(id) && !context.includes('viewer') && !context.includes('Sample'));
  assert.equal(recovered.context(source, 'another'), '');
  assert.equal(recovered.context(second), '');
  assert.equal(recovered.context(root), '');
  assert.equal(recovered.context(join(root, 'unknown')), '');
  for (const check of a.checks) {
    const result = evidence(a, check, { durationMs: 90_000 });
    recovered.record(result);
    recovered.record(result);
  }
  assert.equal(recovered.reviews(id)[0].runnerMinutes, 1.5);
  const again = snap({ ...moved, 'src/main/viewer/other.ts': 'new', 'docs/intro.md': 'v2' });
  const paused = recovered.plan(id, again, { reserve: true });
  assert.ok(paused.blocked.includes('Rule review needed'));
  assert.deepEqual(requested(paused), ['text']);
  assert.equal(recovered.gate(id, paused.id).verified, false);
  assert.equal(recovered.reviews(id).length, 1);
  assert.equal(recovered.reviews(id)[0].snapshots.length, 2);
  const unrelated = recipe();
  unrelated.rules[1].paths.push('guides/**');
  install(recovered, id, unrelated);
  const afterBump = recovered.plan(id, again, { reserve: true });
  assert.ok(!requested(afterBump).includes('all'));
  assert.ok(afterBump.blocked.includes('Rule review needed'));
  const full = recovered.plan(id, again, { reserve: true, milestone: 'full' });
  assert.deepEqual(requested(full), ['all', 'fixture.pass', 'text']);
  pass(recovered, full);
  assert.equal(recovered.reviews(id).length, 1);
  const repair = recipe();
  repair.rules[0].paths.push('src/main/viewer/**');
  repair.examples.push({
    name: 'moved source',
    paths: ['src/main/viewer/index.ts'],
    expected: ['fixture.pass'],
  });
  install(recovered, id, repair);
  assert.equal(recovered.reviews(id).length, 0);
  assert.equal(recovered.reviews(id, true)[0].state, 'resolved');
  assert.equal(recovered.context(source), '');
  const revised = recovered.plan(id, snap({ ...moved, 'src/main/viewer/index.ts': 'v3' }), { reserve: true });
  assert.ok(requested(revised).includes('fixture.pass') && !requested(revised).includes('all'));
});

test('no trusted fallback blocks the affected plan and retirement leaves an auditable state', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = recipe();
  value.fallback = [];
  value.examples.pop();
  install(policy, id, value);
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  const plan = policy.plan(id, snap({ ...initial, 'new.ts': 'x' }), { reserve: true });
  assert.ok(plan.blocked.some((b) => b.includes('No trusted fallback')));
  assert.equal(policy.gate(id, plan.id).verified, false);
  const item = policy.retire(id, policy.reviews(id)[0].id);
  assert.equal(item.state, 'retired');
  assert.equal(policy.reviews(id).length, 0);
  assert.equal(policy.reviews(id, true).length, 1);
});

test('a smoke probe explicitly names a pinned automatic script and survives catalog transfer', (t) => {
  const { policy, id } = fixture(t);
  const value = recipe();
  value.suites.push({
    id: 'manual',
    script: 'check',
    scriptDigest: scriptDigest(scripts.check),
    manualOnly: true,
  });
  for (const smoke of ['', 'fixture.pass', 'missing', 'manual', null, 1, ['all']]) {
    assert.throws(() => policy.propose(id, { ...value, smoke } as Recipe), /smoke/);
  }
  const proposal = policy.propose(id, { ...value, smoke: 'all' });
  const project = policy.approve(id, proposal.id);
  assert.equal(project.trusted, false);
  const catalog = policy.export(id);
  assert.equal(catalog.recipe.smoke, 'all');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const peer = new Policy(db);
  assert.throws(
    () => peer.import({ ...catalog, recipe: { ...catalog.recipe, smoke: 'fixture.pass' } }),
    /smoke/,
  );
  assert.equal(peer.import(catalog).trusted, false);
  assert.equal(peer.policy(id).smoke, 'all');
});

test('a full pass supersedes a blocked routine decision for the same snapshot without resetting the gap', (t) => {
  const { policy, id, db, restart, snap } = fixture(t);
  install(policy, id);
  const reserve = { reserve: true };
  pass(policy, policy.plan(id, snap(), reserve));
  const edit = (value: string) => snap({ ...initial, 'src/new/index.ts': value });
  pass(policy, policy.plan(id, edit('one'), reserve));
  const source = edit('two');
  const blocked = policy.plan(id, source, reserve);
  assert.deepEqual(blocked.blocked, ['Rule review needed']);
  assert.equal(policy.plan(id, source, reserve).id, blocked.id);
  const full = policy.plan(id, source, { ...reserve, milestone: 'full' });
  pass(policy, full);
  db.close();
  const resumed = restart().policy;
  const fresh = resumed.plan(id, source, reserve);
  assert.notEqual(fresh.id, blocked.id);
  assert.equal(resumed.plan(id, source, reserve).id, fresh.id);
  assert.deepEqual(fresh.checks, []);
  assert.equal(resumed.gate(id, fresh.id).verified, true);
  assert.equal(resumed.gate(id, blocked.id).verified, false);
  assert.equal(resumed.reviews(id)[0].fallbackCount, 1);
  const later = resumed.plan(id, edit('three'), reserve);
  assert.deepEqual(later.blocked, ['Rule review needed']);
  assert.equal(resumed.gate(id, later.id).verified, false);
});

test('each release needs its own complete clean target matrix even after a routine or full pass', (t) => {
  const { policy, db, id, restart, snap } = fixture(t);
  const value = defaultRecipe();
  value.targets = [
    { platform: 'macos', arch: 'arm64' },
    { platform: 'windows', arch: 'x64' },
  ];
  value.required = { routine: ['fixture.pass'], release: ['fixture.pass'] };
  install(policy, id, value);
  const source = snap();
  const reserve = { reserve: true };
  const first = policy.plan(id, source, reserve);
  for (const check of first.checks) policy.record(evidence(first, check, { passed: false }));
  const full = policy.plan(id, source, { ...reserve, milestone: 'full' });
  pass(policy, full);
  assert.equal(policy.gate(id, first.id).verified, false);
  const fresh = policy.plan(id, source, reserve);
  assert.deepEqual(fresh.checks, []);
  assert.equal(policy.gate(id, fresh.id).verified, true);
  const release = policy.plan(id, source, {
    ...reserve,
    milestone: 'release',
    targets: [{ platform: 'macos', arch: 'arm64' }],
  });
  assert.equal(release.checks.length, 2);
  assert.ok(release.checks.every((check) => !check.dedupeKey));
  const mac = release.checks.find((check) => check.target.platform === 'macos')!;
  const win = release.checks.find((check) => check.target.platform === 'windows')!;
  const good = evidence(release, mac, { environment: { platform: 'macos', arch: 'arm64' } });
  policy.record(good);
  assert.throws(() => policy.record({ ...good, target: win.target, jobId: randomUUID() }), /target/);
  db.close();
  const resumed = restart().policy;
  const next = resumed.plan(id, source, { ...reserve, milestone: 'release' });
  assert.notEqual(next.id, release.id);
  assert.equal(resumed.gate(id, next.id).pending.length, 2);
  assert.throws(() => resumed.record({ ...good, planId: next.id }), /UNIQUE/);
  resumed.record(evidence(release, win, { environment: { platform: 'windows', arch: 'x64' } }));
  assert.equal(resumed.gate(id, release.id).verified, true);
  assert.equal(resumed.gate(id, next.id).pending.length, 2);
  pass(resumed, next);
  resumed.distrust(id);
  assert.equal(resumed.gate(id, next.id).verified, false);
});

test('observation cannot relabel an any-platform pass as a specific target or broaden the tested environment', (t) => {
  const { policy, id, snap } = fixture(t);
  const source = snap();
  const plan = policy.plan(id, source, { reserve: true });
  const item = evidence(plan, plan.checks[0], { environment: { platform: 'macos', arch: 'arm64' } });
  assert.throws(() => policy.record({ ...item, environment: { platform: 'macos', arch: '' } }), /target/);
  policy.record(item);
  for (const target of [
    { platform: 'windows' },
    { platform: 'macos', arch: 'arm64' },
    { platform: 'any', workerId: 'specific' },
    { platform: 'any', runtimes: ['node'] },
    { platform: 'any', desktop: true },
  ] as Target[]) {
    const explicit = policy.plan(id, source, { reserve: true, targets: [target] });
    assert.equal(explicit.checks[0].baseline, undefined);
    assert.equal(policy.gate(id, explicit.id).pending.length, 1);
  }
});

test('fresh successful reverts advance the baseline while late work on the intervening edit does not', (t) => {
  const { policy, id, snap, db, restart } = fixture(t);
  install(policy, id);
  const original = snap();
  const edited = snap({ ...initial, 'src/main/reader/index.ts': 'edited' });
  const reserve = { reserve: true };
  pass(policy, policy.plan(id, original, reserve));
  pass(policy, policy.plan(id, edited, reserve));
  const pending = policy.plan(id, edited, { ...reserve, milestone: 'stage' });
  const reverted = policy.plan(id, original, { ...reserve, milestone: 'full' });
  pass(policy, reverted);
  db.close();
  const resumed = restart().policy;
  pass(resumed, pending);
  const next = resumed.plan(id, snap({ ...initial, 'docs/intro.md': 'later' }));
  assert.deepEqual(requested(next), ['text']);
  assert.equal(next.checks[0].baseline, original.id);
});

test('a reverted policy cannot resurrect superseded evidence or invalidate unaffected suites', (t) => {
  const { policy, id, db, snap, restart } = fixture(t);
  install(policy, id);
  const source = snap();
  const first = policy.plan(id, source, { reserve: true });
  pass(policy, first);
  const revision = recipe();
  revision.rules[1].paths.push('guides/**');
  revision.required = { stage: ['text'] };
  install(policy, id, revision);
  assert.equal(policy.gate(id, first.id).verified, false);
  assert.deepEqual(requested(policy.plan(id, source)), ['text']);
  install(policy, id);
  db.close();
  const resumed = restart().policy;
  const restored = resumed.plan(id, source, { reserve: true });
  assert.deepEqual(requested(restored), ['text']);
  assert.equal(restored.checks[0].baseline, undefined);
  pass(resumed, restored);
  assert.deepEqual(resumed.plan(id, source).checks, []);
});

test('full automated evidence cannot erase the visual review requirement on a replan or restart', (t) => {
  const { policy, id, db, snap, restart } = fixture(t);
  const value = recipe();
  value.rules.push(
    { id: 'palette', paths: ['accent.css'], visualSelectors: ['.accent'], checks: [] },
    { id: 'layout', paths: ['*.css'], checks: ['all'] },
  );
  install(policy, id, value);
  const reserve = { reserve: true };
  pass(policy, policy.plan(id, snap({ ...initial, 'accent.css': '.accent { color: #333; }' }), reserve));
  const edit = snap({ ...initial, 'accent.css': '.accent { color: #999; }' });
  const full = policy.plan(id, edit, { ...reserve, milestone: 'full' });
  assert.equal(full.manualReview, true);
  for (const check of full.checks) policy.record(evidence(full, check));
  assert.equal(policy.gate(id, full.id).manualPending, true);
  db.close();
  const resumed = restart().policy;
  const routine = resumed.plan(id, edit, reserve);
  assert.equal(resumed.plan(id, edit, reserve).id, routine.id);
  assert.deepEqual(routine.checks, []);
  assert.equal(resumed.gate(id, routine.id).verified, false);
  assert.equal(resumed.confirm(id, routine.id).verified, true);
  assert.equal(resumed.gate(id, full.id).verified, false);
  const release = resumed.plan(id, edit, { ...reserve, milestone: 'release' });
  assert.equal(release.manualReview, true);
  value.rules[1].paths.push('guides/**');
  install(resumed, id, value);
  assert.equal(resumed.plan(id, edit, reserve).manualReview, true);
});

test('unavailable initial targets block the gate even when another platform can pass', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = defaultRecipe();
  value.suites.push({
    id: 'desktop',
    script: 'check',
    scriptDigest: scriptDigest(scripts.check),
    platforms: ['windows'],
  });
  value.targets = [{ platform: 'macos' }];
  value.initial = ['fixture.pass', 'desktop'];
  install(policy, id, value);
  const source = snap();
  const initial = policy.plan(id, source, { reserve: true });
  assert.deepEqual(requested(initial), ['fixture.pass']);
  policy.record(evidence(initial, initial.checks[0]));
  assert.ok(initial.findings.some((f) => f.code === 'unsupported-target' && f.checkId === 'desktop'));
  assert.equal(policy.gate(id, initial.id).verified, false);
  const fixed = policy.plan(id, source, { reserve: true, targets: [{ platform: 'windows' }] });
  assert.deepEqual(requested(fixed), ['desktop', 'fixture.pass']);
  pass(policy, fixed);
});

test('a partially available fallback cannot silently rerun its available checks for every edit', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = recipe();
  value.fallback.push('fixture.pass');
  value.examples[2].expected.push('fixture.pass');
  install(policy, id, value);
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  policy.distrust(id);
  const run = (text: string) =>
    policy.plan(id, snap({ ...initial, 'unknown/index.ts': text }), { reserve: true });
  const first = run('one');
  assert.deepEqual(requested(first), ['fixture.pass']);
  assert.equal(first.reviews[0].fallbackCount, 1);
  assert.equal(policy.gate(id, first.id).verified, false);
  const second = run('two');
  assert.deepEqual(requested(second), []);
  assert.ok(second.blocked.includes('Rule review needed'));
});

test('a simultaneous rebind cannot convert an old snapshot into a checkout or replace the previous source', (t) => {
  const { policy, id, root, source, second } = fixture(t);
  const store = join(root, 'offline');
  mkdirSync(store);
  const previous = policy.link(id, { store });
  assert.throws(() => policy.link(id, { checkout: store, store: join(root, 'other') }), /overlaps/);
  assert.throws(() => policy.link(id, { checkout: second, store: join(source, 'empty') }), /overlaps/);
  assert.deepEqual(policy.get(id), previous);
  const alias = join(root, 'alias');
  symlinkSync(store, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => policy.link(id, { checkout: alias, store: join(root, 'other') }), /overlaps/);
  assert.equal(policy.resolve(store), undefined);
  assert.equal(policy.resolve(source)?.id, id);
});

test('catalog import replays policy examples before it can replace a trusted local revision', (t) => {
  const { policy, id, second } = fixture(t);
  const published = policy.export(id);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const peer = new Policy(db);
  peer.import(published);
  peer.link(id, { checkout: second });
  const trusted = peer.trust(id, published.version);
  const { suites, rules, examples, fallback } = published.recipe;
  const reordered = { ...published, recipe: { examples, fallback, rules, suites } };
  assert.deepEqual(peer.import(reordered), trusted);
  const revision = install(policy, id);
  const rejected = policy.export(id);
  rejected.recipe.examples[0].expected = [];
  assert.throws(() => peer.import(rejected), /examples/);
  assert.deepEqual(peer.get(id), trusted);
  assert.throws(() => peer.export(id, revision.version), /Unknown policy/);
  const next = peer.import(policy.export(id));
  assert.equal(next.version, revision.version);
  assert.equal(next.trusted, false);
  assert.equal(next.checkout, second);
  assert.throws(() => peer.trust(id, published.version), /current/);
});

test('empty capability options cannot split an existing baseline, reservation or fallback review', (t) => {
  const { policy, id, snap, db, restart } = fixture(t);
  install(policy, id);
  const reserve = { reserve: true };
  pass(policy, policy.plan(id, snap(), reserve));
  const moved = snap({ ...initial, 'src/library/index.js': 'first' });
  const first = policy.plan(id, moved, reserve);
  const target: Target = { platform: 'any', desktop: false, runtimes: [] };
  const same = policy.plan(id, moved, { ...reserve, targets: [target, { platform: 'any' }] });
  assert.equal(same.id, first.id);
  assert.deepEqual(requested(first), ['all']);
  pass(policy, first);
  db.close();
  const next = restart().policy;
  const newSource = snap({ ...initial, 'src/library/index.js': 'second' });
  const blocked = next.plan(id, newSource, { ...reserve, targets: [target] });
  assert.deepEqual(blocked.blocked, ['Rule review needed']);
  assert.deepEqual(requested(blocked), []);
  assert.equal(next.reviews(id).length, 1);
  assert.equal(next.reviews(id)[0].fallbackCount, 1);
});

test('a review retains every affected path beyond the displayed examples and requires a tested repair', (t) => {
  const { policy, id, snap, db, restart } = fixture(t);
  install(policy, id);
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  const files = Object.fromEntries(
    Array.from({ length: 40 }, (_, n) => ['src/moved/item-' + n + '.js', String(n)]),
  );
  const hidden = 'src/moved/z.ts';
  const source = snap({ ...initial, ...files, [hidden]: 'still uncovered' });
  const gap = policy.plan(id, source, { reserve: true });
  pass(policy, gap);
  assert.equal(gap.reviews.length, 1);
  assert.equal(gap.reviews[0].paths.length, 32);
  assert.equal(gap.reviews[0].paths.includes(hidden), false);
  db.close();
  const resumed = restart().policy;
  const repair = recipe();
  repair.rules.push({ id: 'moved-js', paths: ['src/moved/*.js'], checks: ['fixture.pass'] });
  repair.examples.push({
    name: 'Moved JavaScript',
    paths: ['src/moved/item-1.js'],
    expected: ['fixture.pass'],
  });
  install(resumed, id, repair);
  assert.equal(resumed.reviews(id)[0].id, gap.reviews[0].id);
  repair.rules.push({ id: 'moved-ts', paths: ['src/moved/*.ts'], checks: ['fixture.pass'] });
  install(resumed, id, repair);
  assert.equal(resumed.reviews(id)[0].fallbackCount, 1);
  repair.examples.push({ name: 'Moved TypeScript', paths: [hidden], expected: ['fixture.pass'] });
  install(resumed, id, repair);
  assert.equal(resumed.reviews(id).length, 0);
  assert.equal(resumed.reviews(id, true)[0].state, 'resolved');
});

test('a repair example on one platform cannot close the other platform’s open mapping', (t) => {
  const { policy, id, snap } = fixture(t);
  install(policy, id);
  const mac: Target = { platform: 'macos' };
  const windows: Target = { platform: 'windows' };
  const reserve = { reserve: true, targets: [mac, windows] };
  pass(policy, policy.plan(id, snap(), reserve));
  const path = 'src/moved/library.ts';
  const source = snap({ ...initial, [path]: 'new module' });
  pass(policy, policy.plan(id, source, reserve));
  assert.equal(policy.reviews(id).length, 2);
  const repair = recipe();
  repair.rules.push({ id: 'moved', paths: ['src/moved/**'], checks: ['fixture.pass'] });
  repair.examples.push({ name: 'Mac repair', paths: [path], targets: [mac], expected: ['fixture.pass'] });
  install(policy, id, repair);
  assert.deepEqual(
    policy.reviews(id).map((item) => item.target),
    [windows],
  );
  repair.examples.push({
    name: 'Windows repair',
    paths: [path],
    targets: [windows],
    expected: ['fixture.pass'],
  });
  install(policy, id, repair);
  assert.equal(policy.reviews(id).length, 0);
  const next = policy.plan(id, snap({ ...initial, [path]: 'another edit' }), reserve);
  assert.deepEqual(requested(next), ['fixture.pass', 'fixture.pass']);
});

test('required input examples agree with dispatch and unrelated stale rules have no move attribution', (t) => {
  const { policy, id, snap } = fixture(t);
  const value = recipe();
  const file = 'src/main/reader/index.ts';
  value.suites[2].requires = [file];
  value.examples[1].expected.push('all');
  value.examples.push({ name: 'Required fixture', paths: [file], expected: ['all', 'fixture.pass'] });
  value.rules.push({ id: 'unused', paths: ['src/obsolete/**'], checks: ['text'] });
  install(policy, id, value);
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  const changed = policy.plan(id, snap({ ...initial, [file]: 'updated' }));
  assert.deepEqual(requested(changed), ['all', 'fixture.pass']);
  const mapping = policy.plan(id, snap({ ...initial, 'src/elsewhere/index.ts': 'unrelated' }));
  assert.equal(mapping.reviews[0].ruleId, undefined);
  const noInputs = policy.plan(id, snap({ 'docs/intro.md': 'unchanged' }));
  const review = noInputs.reviews.find((item) => item.subsystem === 'suite/all');
  assert.deepEqual(review?.paths, ['package.json', file]);
});

test('reordering a recipe or making default settings explicit cannot force another broad run', (t) => {
  const { policy, id, snap } = fixture(t);
  install(policy, id);
  pass(policy, policy.plan(id, snap(), { reserve: true }));
  const source = snap({ ...initial, 'src/moved/index.ts': 'first' });
  pass(policy, policy.plan(id, source, { reserve: true }));
  const value = recipe();
  value.rules = value.rules.reverse().map(({ id, paths, checks }) => ({ paths, checks, id }));
  value.suites = value.suites.reverse().map(({ id, script, scriptDigest }) => ({
    scriptDigest,
    script,
    id,
    platforms: ['any'],
    requires: [],
    manualOnly: false,
  }));
  install(policy, id, value);
  const same = policy.plan(id, source, { reserve: true });
  assert.deepEqual(same.checks, []);
  assert.equal(policy.gate(id, same.id).verified, true);
  const next = policy.plan(id, snap({ ...initial, 'src/moved/index.ts': 'second' }), { reserve: true });
  assert.deepEqual(next.blocked, ['Rule review needed']);
  assert.deepEqual(requested(next), []);
  assert.equal(policy.reviews(id)[0].fallbackCount, 1);
});

test('constrained evidence needs the actual runtime, toolchain and desktop and survives restart only for matching requests', (t) => {
  const { policy, id, snap, db, restart } = fixture(t);
  const target: Target = {
    platform: 'windows',
    arch: 'x64',
    workerId: 'pc-one',
    desktop: true,
    toolchain: 'sdk-1',
    runtimes: ['npm', 'node'],
  };
  const source = snap();
  const plan = policy.plan(id, source, { reserve: true, targets: [target] });
  const item = evidence(plan, plan.checks[0]);
  assert.throws(() => policy.record({ ...item, environment: undefined }), /observed/);
  for (const difference of [
    { toolchain: 'sdk-2' },
    { desktop: false },
    { runtimes: ['node'] },
    { arch: 'arm64' },
  ]) {
    assert.throws(
      () => policy.record({ ...item, environment: { ...item.environment!, ...difference } }),
      /target/,
    );
  }
  policy.record(item);
  policy.record({ ...item, environment: { ...item.environment!, runtimes: ['npm', 'node'] } });
  assert.throws(
    () =>
      policy.record({
        ...item,
        environment: { ...item.environment!, runtimes: ['npm', 'node', 'unrecorded'] },
      }),
    /Conflicting/,
  );
  db.close();
  const resumed = restart().policy;
  const replan = (change: Partial<Target>) =>
    resumed.plan(id, source, { targets: [{ ...target, ...change }] });
  assert.deepEqual(replan({ runtimes: ['node', 'npm', 'node'] }).checks, []);
  for (const change of [
    { toolchain: 'sdk-2' },
    { workerId: 'pc-two' },
    { runtimes: ['node', 'npm', 'electron'] },
  ]) {
    const current = replan(change);
    assert.deepEqual(requested(current), ['fixture.pass']);
    assert.equal(current.checks[0].baseline, undefined);
  }
});
