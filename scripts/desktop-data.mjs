// Test-only timelines. The clock and operating systems here are simulated. All the rows
// go through ordinary queue transitions, so the desktop reads the production data shape.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Queue } from '../dist/src/queue/index.js';

export function addDenseMapping(policy, projectId) {
  const recipe = policy.policy(projectId);
  const scriptDigest = policy.inventory(projectId).test;
  const checks = Array.from({ length: 12 }, (_, i) => 'desktop.integration.' + (i + 1));
  checks.push('desktop.renderer.projectWorkspacePreferencesPanel.keyboardNavigation');
  const paths = [
    'packages/desktop/renderer/**',
    'packages/shared/preferences/ProjectWorkspacePreferences.ts',
  ];
  const mapping = { id: 'desktop-renderer', paths, checks };
  recipe.suites.push(...checks.map((id) => ({ id, script: 'test', scriptDigest })));
  recipe.rules.push(mapping);
  const proposal = policy.propose(projectId, recipe);
  const approved = policy.approve(projectId, proposal.id);
  policy.trust(projectId, approved.version);
  return mapping;
}

export async function exerciseHistory(portal, projectId) {
  let now = Date.now() - 240_000;
  const queue = new Queue(portal.state.db, { now: () => now });
  const submit = (checkId, platform, snapshotId, workerId) =>
    queue.submit({ projectId, policyVersion: 1, checkId, snapshotId, target: { platform, workerId } });
  const checks = ['core.notes', 'sync.recovery', 'renderer.preview', 'desktop.input'];
  const trusted = checks.map((checkId) => ({ projectId, policyVersion: 1, checkId }));
  const mac = queue.localWorker('studio', [projectId], 'Studio');
  const pc = queue.localWorker('notebook', [projectId], 'Notebook');
  const claim = async (worker, platform) => {
    const result = await worker.claim({
      platform,
      arch: platform === 'macos' ? 'arm64' : 'x64',
      desktop: true,
      capacity: { cpu: 4, memoryMb: 8192 },
      trusted,
    });
    assert.ok(result);
    return result;
  };
  const finish = async (worker, attempt, failed = false) => {
    assert.equal(
      await worker.complete(attempt, {
        status: failed ? 'failed' : 'passed',
        summary: failed ? 'Expected a saved note after reload' : 'All checks passed',
      }),
      'accepted',
    );
  };
  for (let i = 0; i < 28; i++) {
    const snapshot = createHash('sha256')
      .update('preview-' + i)
      .digest('hex');
    const worker = i % 2 ? pc : mac;
    const platform = worker === mac ? 'macos' : 'windows';
    submit(checks[i % 4], platform, snapshot, worker.workerId);
    now += 250 + i * 8;
    const lease = await claim(worker, platform);
    now += 1500 + i * 13;
    await finish(worker, lease, [3, 7, 16, 17, 24].includes(i));
    now += 1200;
  }
  now = Date.now() - 30_000;
  const snapshot = portal.capture(projectId).id;
  submit(checks[0], 'macos', snapshot, mac.workerId);
  submit(checks[1], 'windows', snapshot, pc.workerId);
  submit('fixture.fail', 'macos', snapshot, mac.workerId);
  submit(checks[3], 'windows', snapshot, 'standby');
  now += 1800;
  const notes = await claim(mac, 'macos');
  now += 4300;
  const attempt = await claim(pc, 'windows');
  now += 5400;
  await finish(mac, notes);
  now += 2000;
  assert.ok(await pc.interrupt(attempt));
  now += 2200;
  const retry = await claim(pc, 'windows');
  now += 700;
  const failure = await claim(mac, 'macos');
  now += 7300;
  assert.equal(
    await mac.complete(failure, { status: 'failed', summary: 'Fixture failed as requested' }),
    'accepted',
  );
  now += 1600;
  await finish(pc, retry);
}
