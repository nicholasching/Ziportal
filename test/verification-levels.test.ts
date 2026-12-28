import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { reviewedProposal } from '../src/app/remote-approvals.js';
import { scriptDigest, type Plan, type PlanOptions, type Recipe } from '../src/policy/index.js';

const ordinary = ['core', 'layout', 'lint', 'stage-test', 'wide'];
const release = [...ordinary, 'publish'].sort();
const script = 'node --test';

function recipe(): Recipe {
  return {
    suites: [...release, 'manual'].map((id) => ({
      id,
      script: 'test',
      scriptDigest: scriptDigest(script),
      manualOnly: id === 'manual',
      ...(id === 'publish' && { requires: ['core.ts'] }),
    })),
    rules: [
      { id: 'backend', paths: ['core.ts'], checks: ['core'], minimum: 'stage' },
      { id: 'ui', paths: ['layout.ts'], checks: ['layout'] },
      { id: 'protocol', paths: ['contract.ts'], checks: ['wide'], minimum: 'full' },
    ],
    verification: { stage: 'affected', releaseOnly: ['publish'] },
    required: { routine: ['lint'], stage: ['stage-test'] },
    fallback: ['wide'],
    examples: [
      {
        name: 'Scope',
        paths: ['core.ts'],
        expected: ['core', 'lint', 'stage-test'],
        expectedMilestone: 'stage',
      },
      { name: 'Mixed', paths: ['core.ts', 'contract.ts'], expected: ordinary, expectedMilestone: 'full' },
      { name: 'Configuration', paths: ['package.json'], expected: ordinary },
      { name: 'Distribution', paths: ['layout.ts'], milestone: 'release', expected: release },
    ],
  };
}

function setup(t: TestContext, value = recipe()) {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-levels-'));
  const portal = new Portal(join(root, 'state'));
  t.after(() => {
    portal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const source = join(root, 'project');
  mkdirSync(source);
  const write = (name: string, body: string) => writeFileSync(join(source, name), body);
  write('package.json', JSON.stringify({ scripts: { test: script } }));
  for (const file of ['core.ts', 'contract.ts', 'layout.ts']) write(file, 'initial');
  const { id } = portal.add(source);
  const { policy } = portal;
  const proposal = policy.propose(id, value);
  assert.ok(
    proposal.comparisons.every((c) => c.matches),
    JSON.stringify(proposal.comparisons),
  );
  const approved = policy.approve(id, proposal.id);
  policy.trust(id, approved.version);
  const plan = (options: PlanOptions = {}) =>
    policy.plan(id, portal.capture(id), { reserve: true, ...options });
  function finish(plan: Plan, failed?: string) {
    for (const check of plan.checks) {
      const { target, checkId } = check;
      policy.record({
        planId: plan.id,
        projectId: id,
        snapshotId: plan.snapshotId,
        target,
        checkId,
        jobId: randomUUID(),
        passed: checkId !== failed,
        environment: { platform: target.platform === 'any' ? 'linux' : target.platform, arch: 'x64' },
      });
    }
    assert.equal(policy.gate(id, plan.id).verified, !failed);
  }
  return { id, portal, policy, plan, write, finish, proposal };
}

const selected = (plan: Plan) => plan.checks.map((c) => c.checkId).sort();

test('a matching baseline raises the entire plan, while an unrelated older baseline cannot retrigger it', (t) => {
  const { plan, write, finish, policy, id } = setup(t);
  const first = plan();
  assert.equal(first.milestone, 'routine');
  assert.deepEqual(selected(first), ordinary);
  assert.equal(plan().id, first.id);
  finish(first);
  const stage = plan({ milestone: 'stage' });
  assert.deepEqual(selected(stage), ['lint', 'stage-test']);
  assert.ok(stage.checks.every((c) => !c.dedupeKey));
  write('core.ts', 'changed');
  const preview = plan({ reserve: false });
  assert.equal(preview.milestone, 'stage');
  assert.equal(policy.gate(id, preview.id).verified, false);
  const promoted = plan();
  assert.equal(promoted.requestedMilestone, 'routine');
  assert.deepEqual(promoted.promotedBy, ['backend']);
  assert.deepEqual(selected(promoted), ['core', 'lint', 'stage-test']);
  assert.deepEqual(selected(preview), selected(promoted));
  assert.ok(promoted.checks.every((c) => !c.dedupeKey));
  assert.deepEqual(
    promoted.reused,
    ['layout', 'wide'].map((checkId) => ({
      checkId,
      target: { platform: 'any' },
      baseline: first.snapshotId,
    })),
  );
  const retry = plan();
  assert.notEqual(retry.id, promoted.id);
  finish(promoted, 'stage-test');
  assert.equal(plan().milestone, 'stage');
  finish(retry);
  assert.deepEqual(plan().checks, []);
  write('layout.ts', 'new UI');
  const ui = plan();
  assert.equal(ui.milestone, 'routine');
  assert.deepEqual(selected(ui), ['layout', 'lint']);
  assert.equal(plan({ lineage: 'another' }).milestone, 'routine');
});

test('previewing a promoted scope queues nothing and each dispatch requests fresh work', (t) => {
  const { portal, id, plan, finish, write } = setup(t);
  finish(plan());
  write('core.ts', 'changed');
  const preview = portal.plan(id);
  assert.equal(preview.plan.milestone, 'stage');
  assert.deepEqual(preview.jobs, []);
  const dispatch = () => portal.plan(id, { reserve: true }, { inspected: preview.plan.id });
  const first = dispatch();
  const next = dispatch();
  assert.equal(first.jobs.length, 3);
  assert.equal(next.jobs.length, 3);
  assert.ok([...first.jobs, ...next.jobs].every((job) => job.clean && !job.dedupeKey));
  assert.ok(next.jobs.every((job) => !first.jobs.some((prior) => prior.id === job.id)));
  write('contract.ts', 'wider scope');
  assert.throws(dispatch, /preview/i);
  assert.equal(portal.queue.list(id).length, 6);
});

test('the highest matching rule wins without implicitly selecting release-only checks', (t) => {
  const { plan, write, finish } = setup(t);
  finish(plan());
  write('core.ts', 'core');
  write('contract.ts', 'contract');
  const full = plan();
  assert.equal(full.milestone, 'full');
  assert.deepEqual(full.promotedBy, ['backend', 'protocol']);
  assert.deepEqual(selected(full), ordinary);
  const fromStage = plan({ milestone: 'stage' });
  assert.equal(fromStage.milestone, 'full');
  assert.deepEqual(fromStage.promotedBy, ['protocol']);
  assert.equal(fromStage.requestedMilestone, 'stage');
  const explicit = plan({ milestone: 'release' });
  assert.equal(explicit.milestone, 'release');
  assert.equal(explicit.promotedBy, undefined);
  assert.deepEqual(selected(explicit), release);
  assert.deepEqual(selected(plan({ extra: ['publish', 'manual'] })), [...release, 'manual'].sort());
  write('contract.ts', 'later');
  finish(plan());
  finish(full);
  assert.deepEqual(plan().checks, []);
  write('package.json', JSON.stringify({ scripts: { test: script }, version: '2.0.0' }));
  assert.deepEqual(selected(plan()), ordinary);
  assert.deepEqual(selected(plan({ milestone: 'full' })), ordinary);
});

test('a single eligible target can raise the level for every target and release requires compatible support', (t) => {
  const value = recipe();
  value.targets = [{ platform: 'macos' }, { platform: 'windows' }];
  value.suites.find((s) => s.id === 'core')!.platforms = ['windows'];
  value.suites.find((s) => s.id === 'publish')!.platforms = ['linux'];
  value.examples[3].targets = [{ platform: 'linux' }];
  const { plan, write, finish, id, policy } = setup(t, value);
  finish(plan());
  write('core.ts', 'changed');
  const affected = plan();
  assert.equal(affected.milestone, 'stage');
  assert.deepEqual(selected(affected), ['core', 'lint', 'lint', 'stage-test', 'stage-test']);
  assert.equal(affected.checks.find((c) => c.checkId === 'core')?.target.platform, 'windows');
  finish(affected);
  const blocked = plan({ milestone: 'release' });
  assert.ok(blocked.findings.some((f) => f.code === 'unsupported-target' && f.checkId === 'publish'));
  assert.equal(policy.gate(id, blocked.id).verified, false);
  const available = plan({ milestone: 'release', targets: [{ platform: 'linux' }] });
  assert.deepEqual(available.blocked, []);
  assert.equal(available.checks.filter((c) => c.checkId === 'publish').length, 1);
  finish(available);
});

test('affected stages preserve fallback limits and explicit full checks remain fresh', (t) => {
  const { plan, finish, write } = setup(t);
  finish(plan());
  write('core.ts', 'first');
  write('new.ts', 'first');
  const stage = plan();
  assert.equal(stage.milestone, 'stage');
  assert.deepEqual(selected(stage), ['core', 'lint', 'stage-test', 'wide']);
  assert.equal(stage.reviews[0].fallbackCount, 1);
  finish(stage);
  write('core.ts', 'second');
  write('new.ts', 'second');
  assert.deepEqual(plan().blocked, ['Rule review needed']);
  const full = plan({ milestone: 'full' });
  assert.deepEqual(selected(full), ordinary);
  assert.deepEqual(full.blocked, []);
  finish(full);
});

test('opted-in higher levels require compatible targets for lower-level obligations', (t) => {
  const value = recipe();
  value.suites.find((s) => s.id === 'stage-test')!.platforms = ['windows'];
  value.targets = [{ platform: 'macos' }];
  value.examples = [{ name: 'Layout', paths: ['layout.ts'], expected: ['layout', 'lint'] }];
  const { plan } = setup(t, value);
  for (const milestone of ['stage', 'full', 'release'] as const) {
    assert.deepEqual(plan({ milestone }).blocked, ['No compatible target for stage-test.']);
    assert.deepEqual(plan({ milestone, targets: [{ platform: 'windows' }] }).blocked, []);
  }
});

test('legacy stage and explicit all-stage recipes still run all applicable automatic checks', (t) => {
  for (const legacy of [true, false]) {
    const value = recipe();
    value.verification = legacy ? undefined : { stage: 'all', releaseOnly: ['publish'] };
    value.examples = [{ name: 'Stage', paths: ['core.ts'], expected: legacy ? release : ordinary }];
    const { plan, finish, write } = setup(t, value);
    finish(plan());
    const full = plan({ milestone: 'stage' });
    assert.deepEqual(selected(full), legacy ? release : ordinary);
    write('core.ts', 'next');
    assert.deepEqual(selected(plan()), selected(full));
  }
});

test('proposal examples verify both levels and checks on the coordinator and companion', (t) => {
  const { id, proposal, policy } = setup(t);
  const remote = reviewedProposal(
    proposal,
    { id: proposal.id, projectId: id, version: proposal.baseVersion },
    policy.policy(id, proposal.baseVersion),
  );
  assert.deepEqual(remote.comparisons, proposal.comparisons);
  assert.equal(remote.comparisons[0].beforeMilestone, 'routine');
  assert.equal(remote.comparisons[0].afterMilestone, 'stage');
  const value = recipe();
  value.examples[0].expectedMilestone = 'full';
  const wrong = policy.propose(id, value);
  assert.equal(wrong.comparisons[0].matches, false);
  assert.throws(() => policy.approve(id, wrong.id), /examples/);
  for (const change of [
    { verification: { stage: 'all', releaseOnly: ['manual'] } },
    { verification: { stage: 'all', releaseOnly: ['missing'] } },
    { verification: { stage: 'partial' } },
    { verification: { stage: 'all', extra: true } },
    { smoke: 'publish' },
    { initial: ['publish'] },
    { fallback: ['publish'] },
    { required: { routine: ['publish'] } },
    { required: { stage: ['publish'] } },
    { required: { full: ['publish'] } },
    { rules: [{ id: 'bad', paths: ['**'], checks: ['publish'] }] },
    { rules: [{ id: 'bad', paths: ['**'], checks: ['core'], minimum: 'release' }] },
    { examples: [{ ...value.examples[0], milestone: 'unknown' }] },
  ])
    assert.throws(() => policy.propose(id, { ...value, ...change } as Recipe));
});
