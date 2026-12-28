// Deliberately separate from the quick suite. Exercise a real clock across the old 15 minute phase boundary.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { Portal } from '../dist/src/app/portal.js';
import { scriptDigest } from '../dist/src/policy/recipe.js';
const root = mkdtempSync(join(tmpdir(), 'ziportal-long-'));
const host = new Portal(join(root, 'state'));
const source = join(root, 'app');
let timer;
try {
  mkdirSync(source);
  const script = 'node pause.cjs';
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({ name: 'long-test', scripts: { test: script } }),
  );
  writeFileSync(join(source, 'pause.cjs'), 'setTimeout(()=>{},905000);');
  const { id } = host.add(source, 'Long worker');
  const suite = {
    id: 'long.test',
    script: 'test',
    scriptDigest: scriptDigest(script),
    timeouts: { execution: 1000, overall: 1030 },
  };
  const recipe = {
    suites: [suite],
    rules: [{ id: 'all', paths: ['**'], checks: [suite.id] }],
    fallback: [suite.id],
    examples: [{ name: 'Run', paths: ['pause.cjs'], expected: [suite.id] }],
  };
  const proposal = host.policy.propose(id, recipe);
  host.policy.trust(id, host.policy.approve(id, proposal.id).version);
  const worker = host.worker(host.local());
  const { jobs, plan } = host.plan(id, { reserve: true });
  assert.equal(jobs.length, 1);
  const start = Date.now();
  let renewals = 0,
    previous = 0;
  timer = setInterval(() => {
    const current = host.queue.inspect(id, jobs[0].id);
    if (current?.leaseUntil > previous) {
      if (previous) renewals++;
      previous = current.leaseUntil;
    }
    console.log(
      'Elapsed',
      Math.round((Date.now() - start) / 1000),
      's',
      current?.status,
      'lease advances',
      renewals,
    );
  }, 15000);
  assert.equal(await worker.tick(), 'accepted');
  assert.equal(host.queue.inspect(id, jobs[0].id)?.status, 'passed');
  assert.equal(host.gate(id, plan.id).verified, true);
  assert.ok(renewals > 1 && Date.now() - start > 900000);
  console.log('Verified past 15 minutes with', renewals, 'lease advances in one attempt.');
} finally {
  clearInterval(timer);
  host.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
