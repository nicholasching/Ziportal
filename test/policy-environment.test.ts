import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { ApprovalService, reviewDigest } from '../src/app/remote-approvals.js';
import { matchingCommands } from '../src/app/script-review.js';
import {
  limits,
  requirements,
  scriptDigest,
  suiteScripts,
  type Plan,
  type Recipe,
  type Suite,
} from '../src/policy/index.js';
import { signature } from '../src/policy/planner.js';
import { validateRecipe } from '../src/policy/recipe.js';
import type { Environment } from '../src/queue/types.js';

const commands = {
  compile: 'node compile.js',
  build: 'node build.js',
  test: 'node --test',
  reset: 'node reset.js',
};
const pin = (script: keyof typeof commands) => ({ script, scriptDigest: scriptDigest(commands[script]) });
function recipe(): Recipe {
  return {
    suites: [
      {
        id: 'native',
        ...pin('test'),
        preparation: {
          version: 1,
          steps: [pin('compile'), pin('build')],
          cleanup: [pin('reset')],
          arch: 'x64',
          tools: ['c++', 'make'],
          desktop: true,
          network: true,
          runtimes: ['node-abi:137', 'node:24'],
        },
        timeouts: { execution: 3600, cleanup: 30 },
        isolation: { filesystem: 'restricted', installation: 'online', runtime: 'loopback' },
      },
      { id: 'fixture.pass' },
    ],
    rules: [{ id: 'source', paths: ['**'], checks: ['native', 'fixture.pass'] }],
    fallback: ['native'],
    examples: [{ name: 'Source', paths: ['index.js'], expected: ['native', 'fixture.pass'] }],
  };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-execution-policy-'));
  const portal = new Portal(join(root, 'state'));
  t.after(() => {
    portal.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const source = join(root, 'project');
  mkdirSync(source);
  const write = (scripts: Partial<typeof commands> = commands) =>
    writeFileSync(
      join(source, 'package.json'),
      JSON.stringify({ scripts: { ...scripts, other: 'unreviewed' } }),
    );
  write();
  const { id } = portal.add(source);
  const { policy } = portal;
  const install = (value: Recipe) => {
    const next = policy.approve(id, policy.propose(id, value).id);
    assert.equal(next.trusted, false);
    policy.trust(id, next.version);
  };
  const plan = () => policy.plan(id, portal.capture(id), { reserve: true });
  return { portal, policy, id, write, install, plan };
}

test('execution policy pins commands in order and projects only prerequisites and reviewed time limits', () => {
  const [suite, fixture] = validateRecipe(recipe()).suites;
  assert.deepEqual(suiteScripts(suite), [pin('compile'), pin('build'), pin('test'), pin('reset')]);
  assert.deepEqual(suiteScripts(fixture), []);
  assert.equal(requirements(fixture), undefined);
  const simple = { id: 'ordinary', ...pin('test') };
  assert.equal(requirements(simple), undefined);
  assert.deepEqual(limits(simple), { installation: 900, preparation: 900, execution: 900, cleanup: 60 });
  assert.deepEqual(requirements(suite), {
    seconds: 3600,
    arch: 'x64',
    tools: ['c++', 'make'],
    desktop: true,
    network: true,
    runtimes: ['node-abi:137', 'node:24'],
    isolation: true,
  });
  assert.equal(requirements({ ...simple, timeouts: { preparation: 5000, cleanup: 86400 } })?.seconds, 900);
  assert.equal(requirements({ ...suite, timeouts: { preparation: 5000, cleanup: 86400 } })?.seconds, 86400);
  assert.equal(requirements({ ...suite, timeouts: { overall: 1 } })?.seconds, 1);
});

test('unknown settings, invalid pins and unbounded or ambiguous phase requests are rejected', () => {
  const invalid = (options: unknown) => {
    const value = recipe();
    Object.assign(value.suites[0], options);
    assert.throws(() => validateRecipe(value), JSON.stringify(options));
  };
  for (const phase of ['installation', 'preparation', 'execution', 'cleanup', 'overall'])
    for (const seconds of [0, -1, 0.1, 86401, NaN, Infinity, '900', true, null])
      invalid({ timeouts: { [phase]: seconds } });
  for (const change of [
    { version: 2 },
    { hook: 'run' },
    { steps: {} },
    { cleanup: null },
    { tools: ['../compiler'] },
    { tools: ['--flag'] },
    { tools: Array(257).fill('make') },
    { runtimes: ['bad runtime'] },
    { arch: 64 },
    { network: 'yes' },
    { desktop: 1 },
  ])
    invalid({ preparation: { version: 1, ...change } });
  for (const phase of ['steps', 'cleanup']) {
    for (const step of [
      { script: 'prepare' },
      { ...pin('compile'), script: '-bad' },
      { ...pin('compile'), scriptDigest: 'no' },
      { ...pin('reset'), args: ['other'] },
    ])
      invalid({ preparation: { version: 1, [phase]: [step] } });
  }
  const isolated = recipe().suites[0].isolation;
  for (const change of [
    { runtime: 'online' },
    { filesystem: 'open' },
    { installation: 'auto' },
    { other: true },
  ])
    invalid({ isolation: { ...isolated, ...change } });
  invalid({ isolation: { ...isolated, installation: 'offline' } });
  invalid({ isolation: {} });
  invalid({ timeouts: { run: 15 } });
  for (const field of ['preparation', 'timeouts', 'isolation'] as const) {
    const value = recipe();
    const option = { [field]: value.suites[0][field] };
    value.suites[0] = { id: 'native', ...pin('test'), ...option };
    assert.throws(() => validateRecipe({ ...value, smoke: 'native' }), /smoke/);
    Object.assign(value.suites[1], option);
    assert.throws(() => validateRecipe(value), /Fixtures/);
  }
});

test('proposal, activation, local trust and captured source recheck every command', (t) => {
  const { policy, id, write, plan } = fixture(t);
  const value = recipe();
  const proposal = policy.propose(id, value);
  assert.deepEqual(matchingCommands(value, { ...commands, other: 'unreviewed' }), commands);
  for (const script of Object.keys(commands)) {
    const changed = { ...commands, [script]: 'new body' };
    write(changed);
    assert.ok(!Object.hasOwn(matchingCommands(value, changed), script));
    assert.throws(() => policy.propose(id, value), /command/);
    assert.throws(() => policy.approve(id, proposal.id), /command/);
    assert.equal(policy.get(id).version, 1);
  }
  write();
  const activated = policy.approve(id, proposal.id);
  write({ ...commands, reset: 'different' });
  assert.throws(() => policy.trust(id, activated.version), /reset/);
  assert.equal(policy.get(id).trusted, false);
  write();
  policy.trust(id, activated.version);
  write({ test: commands.test, compile: commands.compile, build: 'different' });
  const blocked = plan();
  assert.deepEqual(
    blocked.findings.map((finding) => finding.code),
    ['changed-script', 'missing-script'],
  );
  assert.equal(blocked.checks.find((c) => c.checkId === 'native')?.dispatch, false);
  assert.equal(blocked.checks.find((c) => c.checkId === 'fixture.pass')?.dispatch, true);
  assert.equal(policy.gate(id, blocked.id).verified, false);
});

test('remote approval binds the full policy and rechecks preparation and cleanup at approval', (t) => {
  const { portal, policy, id, write } = fixture(t);
  const proposal = policy.propose(id, recipe());
  const { workerId } = portal.queue.pair(portal.invite([id], true).code, 'Companion');
  const service = new ApprovalService(portal);
  service.configure(id, workerId, true);
  const grant = service.grant(id, workerId)!;
  const request = { projectId: id, workerId };
  const body = { proposalId: proposal.id, grant, version: 1 };
  const review = () =>
    portal.bridge.receive({ ...request, path: 'review-commands', body }) as {
      commands: Record<string, string>;
    };
  const digest = reviewDigest(workerId, grant, proposal);
  const approve = (hash = digest) =>
    portal.bridge.receive({ ...request, path: 'policy.approve', body: { ...body, digest: hash } });
  assert.deepEqual(review().commands, commands);
  const changed = recipe();
  changed.suites[0].timeouts = { overall: 86400 };
  assert.throws(() => approve(reviewDigest(workerId, grant, { ...proposal, recipe: changed })), /again/);
  for (const script of ['compile', 'reset']) {
    write({ ...commands, [script]: 'changed' });
    assert.ok(!Object.hasOwn(review().commands, script));
    assert.throws(() => approve(), /command changed/);
    assert.equal(policy.get(id).version, 1);
  }
  write();
  approve();
  assert.equal(policy.get(id).trusted, true);
  assert.equal(policy.get(id).version, 2);
});

const worker: Environment = {
  platform: 'linux',
  arch: 'x64',
  executionVersion: 1,
  isolation: true,
  runtimes: ['node:24', 'node-abi:137'],
  tools: ['make', 'c++'],
  desktop: true,
  network: true,
  maxSeconds: 7200,
};
function evidence(plan: Plan, check = plan.checks[0]) {
  return {
    planId: plan.id,
    snapshotId: plan.snapshotId,
    projectId: plan.projectId,
    checkId: check.checkId,
    target: check.target,
    jobId: randomUUID(),
    passed: true,
    environment: worker,
  };
}

test('plans expose reviewed settings and successful evidence requires a capable worker', (t) => {
  const { policy, id, install, plan } = fixture(t);
  const value = recipe();
  install(value);
  const current = plan();
  const [native, fixtureCheck] = current.checks;
  assert.deepEqual(native.timeouts, { installation: 900, preparation: 900, execution: 3600, cleanup: 30 });
  assert.deepEqual(native.preparation, value.suites[0].preparation);
  assert.deepEqual(native.isolation, value.suites[0].isolation);
  assert.deepEqual(requirements(native), requirements(value.suites[0]));
  assert.equal(fixtureCheck.timeouts, undefined);
  assert.equal(requirements(fixtureCheck), undefined);
  const result = evidence(current);
  assert.throws(() => policy.record({ ...result, environment: undefined }), /observed/);
  for (const mismatch of [
    { arch: 'arm64' },
    { desktop: false },
    { network: false },
    { executionVersion: undefined },
    { isolation: false },
    { runtimes: ['node:24'] },
    { tools: ['make'] },
    { maxSeconds: 3599 },
  ])
    assert.throws(
      () => policy.record({ ...result, environment: { ...worker, ...mismatch } }),
      /capabilities/,
    );
  assert.equal(policy.gate(id, current.id).verified, false);
  policy.record(result);
  policy.record({ ...result, environment: { ...worker, tools: ['c++', 'make'] } });
  assert.throws(
    () => policy.record({ ...result, environment: { ...worker, maxSeconds: 5400 } }),
    /Conflicting/,
  );
  policy.record(evidence(current, fixtureCheck));
  assert.equal(policy.gate(id, current.id).verified, true);
  assert.deepEqual(plan().checks, []);
});

test('a change to execution policy retires only the affected suite baseline, including after a revert', (t) => {
  const { policy, install, plan } = fixture(t);
  const value = recipe();
  const [suite] = value.suites;
  install(value);
  const first = plan();
  for (const check of first.checks) policy.record(evidence(first, check));
  const initial = signature(value, suite);
  suite.preparation!.tools!.reverse();
  suite.preparation!.runtimes!.reverse();
  suite.timeouts = { cleanup: 30, preparation: 900, execution: 3600 };
  assert.equal(signature(value, suite), initial);
  install(value);
  assert.deepEqual(plan().checks, []);
  const changes: Partial<Suite>[] = [
    { preparation: { ...suite.preparation!, steps: [pin('build'), pin('compile')] } },
    { preparation: { ...suite.preparation!, cleanup: [pin('build')] } },
    { preparation: { ...suite.preparation!, tools: ['make'] } },
    { timeouts: { execution: 3601 } },
    { isolation: { ...suite.isolation!, runtime: 'offline' } },
  ];
  for (const change of changes) {
    const updated = structuredClone(value);
    Object.assign(updated.suites[0], change);
    assert.notEqual(signature(updated, updated.suites[0]), initial);
    for (const next of [updated, value]) {
      install(next);
      const current = plan();
      assert.deepEqual(
        current.checks.map((c) => c.checkId),
        ['native'],
      );
      assert.equal(current.checks[0].baseline, undefined);
      assert.equal(current.reused?.[0].checkId, 'fixture.pass');
      policy.record(evidence(current));
    }
  }
});
