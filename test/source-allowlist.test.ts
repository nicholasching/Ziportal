import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Portal } from '../src/app/portal.js';
import { defaultRecipe } from '../src/policy/index.js';
import { sha256, validateManifest, validateSourcePins, REVIEW_LIMIT } from '../src/storage/manifest.js';

const path = 'lib/secrets.ts';
const code = 'export const label = "demo";\n';
const pin = { path, digest: sha256(code) };
const recipe = { ...defaultRecipe(), sourceAllowlist: [pin] };
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ziportal-review-'));
  const home = join(root, 'state');
  const checkout = join(root, 'project');
  mkdirSync(join(checkout, 'lib'), { recursive: true });
  const source = join(checkout, path);
  writeFileSync(source, code);
  const portal = new Portal(home);
  const { id } = portal.add(checkout);
  t.after(() => {
    portal.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { portal, id, checkout, home, source, policy: portal.policy };
}

test('review follows tracked paths and excludes private locations, unsafe content and links', (t) => {
  const { policy, id, checkout } = setup(t);
  const forbidden = [
    '.env.secrets.ts',
    'auth/credentials.ts',
    'lib/secret.env.ts',
    'vault/secrets.ts',
    'private/my-secret.js',
    'node_modules/secrets.ts',
    'lib/private-key.secrets.ts',
    'lib/secrets.json',
    'lib/secrets.pem.ts',
    'lib/.secret.ts',
    'lib/secrets.key',
    'lib/passwords.ts',
    'lib/secrets.ts/other-secret.ts',
  ];
  for (const name of forbidden) assert.throws(() => validateSourcePins([{ ...pin, path: name }]), name);
  for (const name of [
    '../secrets.ts',
    'lib/*secrets.ts',
    'lib\\secrets.ts',
    '/secrets.ts',
    'lib/../secrets.ts',
    'lib/secrets.ts:stream',
  ])
    assert.throws(() => validateSourcePins([{ ...pin, path: name }]));
  assert.throws(() => validateSourcePins([pin, { ...pin, path: path.toUpperCase() }]));
  assert.throws(() => validateSourcePins([{ ...pin, digest: 'invalid' }]));
  assert.throws(() => validateSourcePins([{ ...pin, pattern: '**' } as typeof pin]));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: checkout,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
  git('init', '-q');
  git('add', path);
  const rejected = [
    '-----BEGIN PRIVATE KEY-----',
    'export const password = "test-only"',
    '\0\x01',
    'a'.repeat(REVIEW_LIMIT + 1),
    '\u202e',
  ];
  for (const [i, data] of rejected.entries()) {
    const name = 'lib/blocked-' + i + '-secrets.ts';
    writeFileSync(join(checkout, name), data);
    git('add', name);
    assert.throws(() => policy.reviewSource(id, 1, name, sha256(data)));
  }
  if (process.platform !== 'win32') {
    symlinkSync('secrets.ts', join(checkout, 'lib/link-secrets.ts'));
    git('add', 'lib/link-secrets.ts');
  }
  writeFileSync(join(checkout, 'untracked-secrets.ts'), code);
  assert.deepEqual(policy.sourceCandidates(id, 1), [{ ...pin, size: Buffer.byteLength(code) }]);
  assert.throws(() => policy.reviewSource(id, 1, 'untracked-secrets.ts', pin.digest));
  assert.equal(policy.reviewSource(id, 1, path, pin.digest), code);
  assert.throws(() => policy.reviewSource(id, 2, path, pin.digest));
  assert.throws(() => policy.reviewSource(id, 1, path, sha256('older')));
});

test('source exceptions require current proposal, approval and local trust, even for fixture-only recipes', (t) => {
  const { portal, policy, id, source } = setup(t);
  const proposal = policy.propose(id, recipe, 1);
  assert.equal(portal.capture(id).files[path], undefined);
  writeFileSync(source, code + '// updated');
  assert.throws(() => policy.approve(id, proposal.id), /changed/);
  assert.equal(policy.get(id).version, 1);
  writeFileSync(source, code);
  const revision = policy.approve(id, proposal.id);
  assert.equal(revision.trusted, false);
  assert.equal(portal.capture(id).files[path], undefined);
  assert.throws(() => policy.propose(id, recipe, 1), /current revision/);
  writeFileSync(source, code + '// newer');
  assert.throws(() => policy.trust(id, 2), /changed/);
  writeFileSync(source, code);
  policy.trust(id, 2);
  const captured = portal.capture(id);
  assert.equal(captured.files[path], pin.digest);
  assert.throws(() => validateManifest({ ...captured, sourceAllowlist: [pin] }), /Excluded/);
  assert.deepEqual(policy.check(id, captured), []);
  assert.equal(portal.plan(id).plan.snapshotId, captured.id);
  policy.distrust(id);
  assert.throws(() => portal.storage.workspace(id, captured.id), /Excluded/);
  assert.throws(() => policy.plan(id, captured), /Excluded/);
});

test('changed bytes do not reach the object store and missing pin never silently reduces coverage', (t) => {
  const { policy, id, portal, home, source } = setup(t);
  const revision = policy.approve(id, policy.propose(id, recipe).id);
  policy.trust(id, revision.version);
  const next = code + '// changed\n';
  const hash = sha256(next);
  writeFileSync(source, next);
  assert.throws(() => portal.plan(id, { reserve: true }), /fingerprint/);
  assert.equal(existsSync(join(home, 'objects', hash.slice(0, 2), hash)), false);
  assert.throws(() => policy.propose(id, recipe), /changed/);
  assert.equal(portal.queue.list(id).length, 0);
  renameSync(source, source + '.bak');
  assert.throws(() => portal.capture(id), /missing/);
  assert.throws(() => policy.propose(id, recipe), /missing/);
  const clear = policy.propose(id, defaultRecipe());
  policy.approve(id, clear.id);
  assert.equal(portal.capture(id).files[path], undefined);
});
