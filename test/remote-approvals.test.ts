import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { reviewDigest, type ReviewIndex } from '../src/app/remote-approvals.js';
import { defaultRecipe, scriptDigest, type Recipe } from '../src/policy/index.js';
import { serve, type ExtensionRequest } from '../src/queue/index.js';
import { sha256 } from '../src/storage/manifest.js';

const command = 'node --test';
const recipe: Recipe = {
  suites: [{ id: 'project.test', script: 'test', scriptDigest: scriptDigest(command) }],
  rules: [{ id: 'source', paths: ['**'], checks: ['project.test'] }],
  fallback: ['project.test'],
  examples: [{ name: 'Source edit', paths: ['src/index.js'], expected: ['project.test'] }],
};

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-approvals-'));
  const host = new Portal(join(root, 'host'));
  const peer = new Portal(join(root, 'peer'));
  const other = new Portal(join(root, 'other'));
  const checkout = join(root, 'project');
  const sibling = join(root, 'sibling');
  mkdirSync(checkout);
  mkdirSync(sibling);
  const script = (test: string) =>
    writeFileSync(
      join(checkout, 'package.json'),
      JSON.stringify({ scripts: { test, unrelated: 'npm run private' } }),
    );
  script(command);
  const { id } = host.add(checkout);
  const second = host.add(sibling).id;
  const requests: ExtensionRequest[] = [];
  const server = await serve(host.queue, {
    extension(req) {
      requests.push(req);
      return host.bridge.receive(req);
    },
  });
  const connect = (portal: Portal, source = true) =>
    portal.pair(server.url, host.invite([id, second], source).code, 'Companion');
  t.after(async () => {
    await server.close();
    for (const portal of [host, peer, other]) portal.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { host, peer, other, checkout, connect, script, id, second, requests };
}

test('only a source-enabled Admin for this project can inspect or approve proposals', async (t) => {
  const { host, peer, other, connect, id, second } = await setup(t);
  const proposed = host.policy.propose(id, recipe);
  const sibling = host.policy.propose(second, defaultRecipe());
  const { workerId } = await connect(peer);
  const fixture = await connect(other, false);
  assert.equal(host.bridge.remoteApprovals(id), false);
  assert.equal(host.bridge.remoteApprovals(id, workerId), false);
  assert.equal(peer.bridge.remoteApprovals(id), false);
  assert.deepEqual(peer.bridge.remoteProposals(id), []);
  assert.throws(() => peer.bridge.setRemoteApprovals(id, workerId, true), /coordinator/);
  assert.throws(() => host.bridge.setRemoteApprovals(id, host.state.hostId, true), /source access/);
  assert.throws(() => host.bridge.setRemoteApprovals(id, fixture.workerId, true), /source access/);
  await assert.rejects(peer.bridge.reviewCommands(id, 1, proposed.id));
  await assert.rejects(peer.bridge.approveRemote(id, proposed.id, 1));
  host.bridge.setRemoteApprovals(id, workerId, true);
  await peer.bridge.refresh();
  await other.bridge.refresh();
  assert.equal(host.bridge.remoteApprovals(id, workerId), true);
  assert.equal(host.bridge.remoteApprovals(second, workerId), false);
  assert.deepEqual(peer.bridge.remoteProposals(id), [proposed]);
  assert.equal(peer.bridge.remoteApprovals(second), false);
  assert.deepEqual(peer.bridge.remoteProposals(second), []);
  assert.equal(other.bridge.remoteApprovals(id), false);
  assert.deepEqual(other.bridge.remoteProposals(id), []);
  const legacy = await peer.remote().request<{ review?: ReviewIndex }>(id, 'catalog');
  assert.equal(legacy.review, undefined);
  const { review } = await peer.remote().request<{ review: ReviewIndex }>(id, 'catalog', { review: true });
  const args = { grant: review.grant, version: 1, proposalId: proposed.id };
  for (const operation of ['review-commands', 'policy.proposal', 'policy.approve']) {
    await assert.rejects(other.remote().request(id, operation, args), /does not grant/);
    await assert.rejects(
      peer.remote().request(second, operation, { ...args, proposalId: sibling.id }),
      /access changed/,
    );
    await assert.rejects(
      peer.remote().request(id, operation, { ...args, proposalId: sibling.id }),
      /no longer current/,
    );
  }
  const digest = reviewDigest(workerId, review.grant, proposed);
  await assert.rejects(
    peer.remote().request(id, 'policy.approve', { ...args, digest, recipe: defaultRecipe() }),
    /again/,
  );
  await assert.rejects(peer.remote().request(id, 'policy.approve', { ...args, digest: 'wrong' }), /again/);
  assert.equal(host.project(id).version, 1);
});

test('Admin approval trusts the exact revision on the coordinator and leaves companion trust local', async (t) => {
  const { host, peer, other, connect, id, requests } = await setup(t);
  const { workerId } = await connect(peer);
  const sibling = await connect(other);
  host.bridge.setRemoteApprovals(id, workerId, true);
  host.bridge.setRemoteApprovals(id, sibling.workerId, true);
  peer.policy.trust(id, 1);
  const proposal = host.policy.propose(id, recipe);
  await peer.bridge.refresh();
  const fetched = () => requests.filter((r) => r.path === 'policy.proposal').length;
  assert.equal(fetched(), 1);
  assert.deepEqual(peer.bridge.remoteProposals(id), [proposal]);
  assert.deepEqual(await peer.bridge.reviewCommands(id, 1, proposal.id), { test: command });
  await peer.bridge.refresh();
  assert.equal(fetched(), 1);
  assert.equal(peer.policy.proposals(id).length, 0);
  const alt = host.policy.propose(id, defaultRecipe());
  await peer.bridge.refresh();
  assert.equal(fetched(), 2);
  assert.deepEqual(peer.bridge.remoteProposals(id), [alt, proposal]);
  await other.bridge.refresh();
  await peer.bridge.approveRemote(id, proposal.id, 1);
  const decision = requests.find((r) => r.path === 'policy.approve')!;
  for (const p of [host, peer]) {
    assert.equal(p.project(id).version, 2);
    assert.equal(p.project(id).trusted, p === host);
    assert.deepEqual(p.policy.policy(id), recipe);
    assert.equal(p.queue.list(id).length, 0);
  }
  assert.deepEqual(peer.bridge.remoteProposals(id), []);
  await assert.rejects(peer.remote().request(id, decision.path, decision.body), /no longer current/);
  await assert.rejects(other.bridge.approveRemote(id, alt.id, 1), /no longer current/);
  await other.bridge.refresh();
  assert.deepEqual(other.bridge.remoteProposals(id), []);
  assert.equal(other.project(id).version, 2);
  assert.equal(other.project(id).trusted, false);
  const fixture = host.policy.propose(id, defaultRecipe());
  await other.bridge.refresh();
  await other.bridge.approveRemote(id, fixture.id, 2);
  assert.equal(host.project(id).version, 3);
  assert.equal(host.project(id).trusted, true);
  assert.equal(other.project(id).trusted, false);
});

test('a stale approval cannot survive revocation, a new grant, a disconnect or a replacement pairing', async (t) => {
  const { host, peer, connect, id } = await setup(t);
  const proposal = host.policy.propose(id, recipe);
  const pair = await connect(peer);
  host.bridge.setRemoteApprovals(id, pair.workerId, true);
  await peer.bridge.refresh();
  host.bridge.setRemoteApprovals(id, pair.workerId, false);
  await assert.rejects(peer.bridge.reviewCommands(id, 1, proposal.id), /access changed/);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /access changed/);
  host.bridge.setRemoteApprovals(id, pair.workerId, true);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /access changed/);
  await peer.bridge.refresh();
  assert.equal(peer.bridge.remoteApprovals(id), true);
  host.queue.revoke(pair.workerId);
  assert.equal(host.bridge.remoteApprovals(id, pair.workerId), false);
  assert.throws(() => host.bridge.setRemoteApprovals(id, pair.workerId, true), /source access/);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /authorization/);
  await assert.rejects(peer.bridge.refresh(), /authorization/);
  assert.equal(peer.bridge.remoteApprovals(id), false);
  assert.deepEqual(peer.bridge.remoteProposals(id), []);
  peer.disconnect();
  const replaced = await connect(peer);
  assert.notEqual(replaced.workerId, pair.workerId);
  assert.equal(peer.bridge.remoteApprovals(id), false);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1));
  peer.disconnect();
  assert.deepEqual(peer.bridge.remoteProposals(id), []);
  await connect(peer, false);
  assert.deepEqual(peer.bridge.remoteProposals(id), []);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1));
  assert.equal(host.project(id).version, 1);
});

test('remote approval rechecks commands, source bytes and policy examples without sharing file contents', async (t) => {
  const { host, peer, connect, id, checkout, script } = await setup(t);
  const path = 'secrets.ts';
  const code = 'export const label = "hidden text";';
  writeFileSync(join(checkout, path), code);
  const proposal = host.policy.propose(id, { ...recipe, sourceAllowlist: [{ path, digest: sha256(code) }] });
  const mismatch = host.policy.propose(id, {
    ...recipe,
    examples: [{ ...recipe.examples[0], expected: [] }],
  });
  const { workerId } = await connect(peer);
  host.bridge.setRemoteApprovals(id, workerId, true);
  await peer.bridge.refresh();
  const proposals = peer.bridge.remoteProposals(id);
  assert.equal(JSON.stringify(proposals).includes('hidden text'), false);
  assert.equal(JSON.stringify(proposals).includes(checkout), false);
  assert.equal(proposals[0].comparisons[0].matches, false);
  await assert.rejects(peer.bridge.approveRemote(id, mismatch.id, 1), /examples/);
  // Distinct suites can name the same script. Every pin must match its current body.
  const conflicting = host.policy.propose(id, {
    ...recipe,
    suites: [
      ...recipe.suites,
      { id: 'project.other', script: 'test', scriptDigest: scriptDigest('old'), manualOnly: true },
    ],
  });
  await peer.bridge.refresh();
  await assert.rejects(peer.bridge.approveRemote(id, conflicting.id, 1), /command changed/);
  script('node changed.js');
  assert.deepEqual(await peer.bridge.reviewCommands(id, 1, proposal.id), {});
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /command changed/);
  script(command);
  writeFileSync(join(checkout, path), code + '\n// updated');
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /allowlisted files/);
  assert.equal(host.project(id).version, 1);
  assert.equal(host.project(id).trusted, true);
  assert.equal(
    host.policy.proposals(id).every((p) => !p.approved),
    true,
  );
  writeFileSync(join(checkout, path), code);
  await peer.bridge.approveRemote(id, proposal.id, 1);
  assert.equal(host.project(id).trusted, true);
  assert.equal(peer.project(id).trusted, false);
  assert.equal(host.capture(id).files[path], sha256(code));
});

test('Admin grants are isolated across devices and projects, including role changes and cleanup', async (t) => {
  const { host, peer, other, connect, id, second } = await setup(t);
  const admin = await connect(peer);
  const runner = await connect(other);
  const proposal = host.policy.propose(id, recipe);
  const sibling = host.policy.propose(second, defaultRecipe());
  host.bridge.setRemoteApprovals(id, admin.workerId, true);
  host.bridge.setRemoteApprovals(second, runner.workerId, true);
  await peer.bridge.refresh();
  await other.bridge.refresh();
  assert.deepEqual(peer.bridge.remoteProposals(id), [proposal]);
  assert.deepEqual(peer.bridge.remoteProposals(second), []);
  assert.deepEqual(other.bridge.remoteProposals(id), []);
  assert.deepEqual(other.bridge.remoteProposals(second), [sibling]);
  const { review } = await peer.remote().request<{ review: ReviewIndex }>(id, 'catalog', { review: true });
  const args = {
    grant: review.grant,
    proposalId: proposal.id,
    version: 1,
    digest: reviewDigest(runner.workerId, review.grant, proposal),
  };
  for (const path of ['review-commands', 'policy.proposal', 'policy.approve']) {
    await assert.rejects(other.remote().request(id, path, args), /access changed/);
  }
  host.bridge.setRemoteApprovals(id, runner.workerId, true);
  host.bridge.setRemoteApprovals(second, admin.workerId, true);
  await peer.bridge.refresh();
  await other.bridge.refresh();
  assert.deepEqual(other.bridge.remoteProposals(id), [proposal]);
  await assert.rejects(other.remote().request(id, 'policy.approve', args), /access changed/);
  host.bridge.setRemoteApprovals(id, runner.workerId, false);
  await other.bridge.refresh();
  assert.deepEqual(other.bridge.remoteProposals(id), []);
  assert.deepEqual(other.bridge.remoteProposals(second), [sibling]);
  host.bridge.dropRemoteApprovals(admin.workerId);
  assert.equal(host.state.get('remote-approvals.' + id), undefined);
  assert.equal(host.bridge.remoteApprovals(id, admin.workerId), false);
  assert.equal(host.bridge.remoteApprovals(second, admin.workerId), false);
  assert.equal(host.bridge.remoteApprovals(second, runner.workerId), true);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /access changed/);
  await other.bridge.approveRemote(second, sibling.id, 1);
  assert.equal(host.project(second).version, 2);
  assert.equal(host.project(id).version, 1);
  host.revokeDevice(runner.workerId);
  assert.equal(host.state.get('remote-approvals.' + second), undefined);
  await assert.rejects(other.bridge.refresh(), /authorization/);
});

test('failed coordinator trust rolls back an Admin approval and leaves the original proposal intact', async (t) => {
  const { host, peer, connect, id } = await setup(t);
  const { workerId } = await connect(peer);
  const proposal = host.policy.propose(id, recipe);
  host.bridge.setRemoteApprovals(id, workerId, true);
  await peer.bridge.refresh();
  const job = host.plan(id, { reserve: true, milestone: 'full' }).jobs[0];
  assert.equal((await peer.bridge.jobs(id))[0].status, 'pending');
  host.state.db.exec(`CREATE TEMP TRIGGER reject_trust BEFORE UPDATE OF trusted_version ON policy_projects
    WHEN NEW.version=2 AND NEW.trusted_version=2 BEGIN SELECT RAISE(ABORT,'Simulated failure'); END`);
  await assert.rejects(peer.bridge.approveRemote(id, proposal.id, 1), /Approval failed/);
  assert.equal(host.project(id).version, 1);
  assert.equal(host.project(id).trusted, true);
  assert.deepEqual(host.policy.proposals(id), [proposal]);
  assert.equal(peer.project(id).version, 1);
  assert.equal(host.queue.inspect(id, job.id)?.status, 'pending');
  host.state.db.exec('DROP TRIGGER reject_trust');
  await peer.bridge.approveRemote(id, proposal.id, 1);
  assert.equal(host.project(id).version, 2);
  assert.equal(host.project(id).trusted, true);
  assert.equal(peer.project(id).trusted, false);
  assert.equal(host.queue.inspect(id, job.id)?.status, 'superseded');
  assert.equal((await peer.bridge.jobs(id))[0].supersededBy, 2);
  assert.equal((await peer.bridge.inspect(id, job.id))?.job.status, 'superseded');
  assert.throws(() => peer.cancelJob(id, job.id), /coordinator/);
  const legacy = await peer.remote().request<{ status: string }[]>(id, 'jobs');
  assert.equal(legacy[0].status, 'exhausted');
});
