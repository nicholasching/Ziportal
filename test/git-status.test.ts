import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { compareCheckouts } from '../src/ui/checkout-comparison.js';
import {
  compareGitTips,
  gitStatus,
  peekGitStatus,
  requireGitCheckout,
  sanitizeGitStatus,
} from '../src/app/git-status.js';

function checkout(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'zp-git-status-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(root, 'checkout with spaces');
  mkdirSync(path);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: path,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '',
      },
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  const write = (file: string, text: string) => writeFileSync(join(path, file), text);
  const commit = (file: string, text: string) => {
    write(file, text);
    git('add', '--', file);
    git('commit', '-qm', 'sample');
    return git('rev-parse', 'HEAD').slice(0, 8);
  };
  return { root, path, git, write, commit };
}

async function summary(path: string) {
  const git = await gitStatus(path);
  assert.ok(git.state === 'git' && git.recent?.length);
  const { recent: _recent, ...rest } = git;
  return rest;
}

const clean = {
  state: 'git',
  detached: false,
  branch: 'main',
  staged: 0,
  modified: 0,
  untracked: 0,
  conflicts: 0,
};

test('Git detection distinguishes a plain folder, no checkout, a missing folder and an unborn branch', async (t) => {
  const { root, path } = checkout(t);
  assert.deepEqual(await gitStatus(), { state: 'unmanaged' });
  assert.deepEqual(await gitStatus(root), { state: 'not-git' });
  assert.deepEqual(await gitStatus(join(root, 'gone')), { state: 'unavailable' });
  assert.deepEqual(await gitStatus(path), clean);
});

test('Link checkout explains failures and immediately retries a repaired checkout', async (t) => {
  const { root, path, git } = checkout(t);
  await assert.rejects(requireGitCheckout(root), /No Git checkout/);
  await assert.rejects(requireGitCheckout(join(root, 'missing')), /folder access/);
  git('config', 'filter.private.clean', 'do-not-run');
  await assert.rejects(requireGitCheckout(path), /Git filter/);
  assert.deepEqual(await gitStatus(path), { state: 'unavailable' });
  git('config', '--unset', 'filter.private.clean');
  await requireGitCheckout(path);
  assert.deepEqual(await gitStatus(path), clean);
});

test('Git status uses local tracking refs and no credentials, paths or untrusted commands', async (t) => {
  const { git, path, commit, write } = checkout(t);
  commit('tracked', 'initial');
  git('remote', 'add', 'origin', 'git@github.com:sample/other.git');
  git('remote', 'add', 'upstream', 'https://user:fake@GitHub.com/Example/Project.git?key=secret#suffix');
  git('checkout', '-qb', 'upstream-copy');
  commit('remote', 'remote');
  git('update-ref', 'refs/remotes/upstream/main', 'HEAD');
  git('checkout', '-q', 'main');
  git('branch', '--set-upstream-to=upstream/main');
  const head = commit('local', 'local');
  write('tracked', 'staged');
  git('add', 'tracked');
  write('tracked', 'unstaged');
  mkdirSync(join(path, 'private'));
  write('private/one', 'one');
  write('private/two', 'two');
  write('.git/info/exclude', 'ignore-me\n');
  write('ignore-me', 'ignored');
  const index = readFileSync(join(path, '.git/index'));
  git('config', 'core.fsmonitor', 'echo executed > unexpected');
  const inherited = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_TRACE'];
  const previous = inherited.map((key) => process.env[key]);
  t.after(() => {
    for (const [i, key] of inherited.entries()) {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    }
  });
  for (const key of inherited) process.env[key] = join(path, 'unexpected');
  assert.deepEqual(await summary(path), {
    ...clean,
    commit: head,
    staged: 1,
    modified: 1,
    untracked: 2,
    upstream: 'upstream/main',
    ahead: 1,
    behind: 1,
    remote: 'github.com/Example/Project',
    github: 'Example/Project',
  });
  assert.deepEqual(readFileSync(join(path, '.git/index')), index);
  assert.equal(existsSync(join(path, 'unexpected')), false);
});

test('Git status supports detached linked worktrees and SSH URLs without an upstream', async (t) => {
  const { root, path, git, commit } = checkout(t);
  const head = commit('tracked', 'initial');
  git('remote', 'add', 'origin', 'git@github.com:Example/Repo.git');
  const linked = join(root, 'linked');
  git('worktree', 'add', '-q', '--detach', linked);
  const expected = { ...clean, commit: head, remote: 'github.com/Example/Repo', github: 'Example/Repo' };
  assert.deepEqual(await summary(path), expected);
  assert.deepEqual(await summary(linked), {
    state: 'git',
    detached: true,
    staged: 0,
    modified: 0,
    conflicts: 0,
    untracked: 0,
    commit: head,
    remote: expected.remote,
    github: expected.github,
  });
});

test('Status is scoped to the enrolled subdirectory and skips the old path in rename records', async (t) => {
  const { path, git, commit, write } = checkout(t);
  const nested = join(path, 'folder');
  mkdirSync(nested);
  const head = commit('folder/before', 'original');
  git('mv', 'folder/before', 'folder/after');
  write('unrelated', 'outside');
  git('remote', 'add', 'origin', 'file:///private/sensitive.git');
  assert.deepEqual(await summary(nested), { ...clean, commit: head, staged: 1 });
});

test('Merge conflicts have their own count and do not reveal conflicted paths', async (t) => {
  const { path, git, commit } = checkout(t);
  commit('note', 'base\n');
  git('checkout', '-qb', 'other');
  commit('note', 'remote\n');
  git('checkout', '-q', 'main');
  const head = commit('note', 'local\n');
  assert.throws(() => git('merge', '--no-edit', 'other'));
  assert.deepEqual(await summary(path), { ...clean, commit: head, conflicts: 1 });
});

test('Git status fails closed on executable filters and never invokes them', async (t) => {
  const { path, git, commit, write } = checkout(t);
  commit('note', 'original');
  write('.gitattributes', 'note filter=example\n');
  git('config', 'filter.example.clean', 'echo executed > unexpected');
  write('note', 'different');
  assert.deepEqual(await gitStatus(path), { state: 'unavailable' });
  assert.equal(existsSync(join(path, 'unexpected')), false);
});

test('Repeated reads share a short-lived result and refresh changed worktrees', async (t) => {
  const { path, write } = checkout(t);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  assert.deepEqual(peekGitStatus(), { state: 'unmanaged' });
  assert.deepEqual(peekGitStatus(path), { state: 'loading' });
  const result = gitStatus(path);
  assert.equal(gitStatus(path), result);
  assert.deepEqual(await result, clean);
  write('note', 'new');
  assert.equal(gitStatus(path), result);
  clock.mock.mockImplementation(() => now + 5001);
  assert.deepEqual(peekGitStatus(path), clean);
  assert.deepEqual(await gitStatus(path), { ...clean, untracked: 1 });
  assert.deepEqual(peekGitStatus(path), { ...clean, untracked: 1 });
});

test('Peer status is reconstructed from bounded metadata and sanitized remote identities', () => {
  assert.deepEqual(sanitizeGitStatus({ ...clean, untracked: -1 }), { state: 'unavailable' });
  assert.deepEqual(sanitizeGitStatus({ ...clean, staged: Infinity }), { state: 'unavailable' });
  assert.deepEqual(sanitizeGitStatus({ ...clean, conflicts: 0.5 }), { state: 'unavailable' });
  assert.deepEqual(
    sanitizeGitStatus({
      ...clean,
      commit: '12345678',
      github: 'rogue/link',
      remote: 'git.example.test/a/b',
      ahead: 5,
      behind: 1,
    }),
    {
      ...clean,
      commit: '12345678',
      remote: 'git.example.test/a/b',
    },
  );
  for (const remote of [
    'https://x:y@github.com/a/b',
    'github.com/a/..',
    'github.com/a/b?x',
    'github.com/a/b#fragment',
    'github.com/a/%2f',
    'other:secret',
    'github.com/a/ghp_Example',
    'github.com/a/b/extra',
    'C:/user/repo',
    '/tmp/secret',
  ]) {
    assert.deepEqual(
      sanitizeGitStatus({
        ...clean,
        github: 'rogue/link',
        remote,
        upstream: '../bad',
        commit: 'no',
        files: ['private'],
      }),
      clean,
    );
  }
  assert.deepEqual(
    sanitizeGitStatus({
      ...clean,
      branch: 'name\nsecret',
      remote: 'github.com/User/Project',
      github: 'rogue/link',
    }),
    {
      state: 'git',
      detached: false,
      staged: 0,
      modified: 0,
      untracked: 0,
      conflicts: 0,
      remote: 'github.com/User/Project',
      github: 'User/Project',
    },
  );
});

test('checkout graph compares recent tips across devices independently of branch, edits or upstream', async (t) => {
  const { root, path, git, commit, write } = checkout(t);
  const base = commit('base', 'initial');
  // Both worktrees have an independent tip and neither has an upstream.
  git('checkout', '-qb', 'peer');
  commit('remote', 'peer');
  const peerPath = join(root, 'peer');
  git('worktree', 'add', '-q', '--detach', peerPath);
  git('checkout', '-q', 'main');
  commit('local', 'one');
  commit('local', 'two');
  const samePath = join(root, 'same');
  git('worktree', 'add', '-q', '--detach', samePath);
  write('local', 'edited');
  const earlierPath = join(root, 'earlier');
  git('worktree', 'add', '-q', '--detach', earlierPath, base);
  const [local, peer, same, earlier] = await Promise.all(
    [path, peerPath, samePath, earlierPath].map(gitStatus),
  );
  assert.ok(local.state === 'git' && peer.state === 'git' && same.state === 'git' && earlier.state === 'git');
  assert.equal(local.modified, 1);
  assert.equal(same.modified, 0);
  assert.equal(local.recent?.length, 3);
  assert.ok(local.recent?.every((id) => /^[0-9a-f]{24}$/.test(id)));
  assert.equal(JSON.stringify(local).includes(git('rev-parse', 'HEAD')), false);
  assert.deepEqual(sanitizeGitStatus(local), local);
  assert.deepEqual(compareCheckouts([local]), []);
  assert.deepEqual(compareCheckouts([local, same]), [{ commits: 0 }, { commits: 0, label: 'Same commit' }]);
  assert.deepEqual(compareCheckouts([local, peer, earlier, same]), [
    { commits: 2 },
    { commits: 1, label: '1 ahead · 2 behind' },
    { commits: 0, label: '2 behind' },
    { commits: 2, label: 'Same commit' },
  ]);
  assert.deepEqual(compareCheckouts([earlier, local]), [{ commits: 0 }, { commits: 2, label: '2 ahead' }]);
  assert.deepEqual(compareCheckouts([local, peer, { commit: '12345678' }]), [
    { commits: 2 },
    { commits: 1, label: '1 ahead · 2 behind' },
    { label: 'Shared history unavailable' },
  ]);
  assert.deepEqual(compareCheckouts([local, { commit: local.commit }]), [{}, { label: 'Matching short ID' }]);
});

test('checkout comparison verifies merged ancestry when either checkout knows both tips', async (t) => {
  const { path, git, commit, root } = checkout(t);
  commit('base', 'initial');
  git('checkout', '-qb', 'other');
  commit('other', 'one');
  git('checkout', '-q', 'main');
  commit('local', 'one');
  const earlier = join(root, 'earlier');
  git('worktree', 'add', '-q', '--detach', earlier);
  git('merge', '--no-edit', 'other');
  const [merged, parent] = await Promise.all([gitStatus(path), gitStatus(earlier)]);
  assert.ok(merged.state === 'git' && parent.state === 'git');
  assert.equal(merged.recent?.length, 1);
  assert.deepEqual(compareCheckouts([parent, merged]), [{}, { label: 'Shared history unavailable' }]);
  const comparison = await compareGitTips(path, merged, parent);
  assert.deepEqual(comparison, { against: parent.recent![0], ahead: 2, behind: 0 });
  const report = sanitizeGitStatus({ ...merged, comparison });
  assert.ok(report.state === 'git');
  assert.deepEqual(compareCheckouts([parent, report]), [{ commits: 0 }, { commits: 2, label: '2 ahead' }]);
  assert.deepEqual(compareCheckouts([report, parent]), [{ commits: 2 }, { commits: 0, label: '2 behind' }]);
  assert.deepEqual(compareCheckouts([report, { ...parent, recent: ['a'.repeat(24)] }]), [
    {},
    { label: 'Shared history unavailable' },
  ]);
  assert.equal(await compareGitTips(path, merged, { ...parent, recent: ['a'.repeat(24)] }), undefined);
  assert.deepEqual(sanitizeGitStatus({ ...merged, comparison: { ...comparison, ahead: -1 } }), merged);
  assert.deepEqual(
    sanitizeGitStatus({ ...merged, comparison: { ...comparison, against: 'hidden' } }),
    merged,
  );
});

test('recent checkout metadata is bounded and excludes malformed or repeated identifiers', async (t) => {
  const { path, git, commit } = checkout(t);
  commit('a', 'first');
  for (let i = 0; i < 18; i++) git('commit', '--allow-empty', '-qm', 'test');
  const report = await gitStatus(path);
  assert.ok(report.state === 'git');
  assert.equal(report.recent?.length, 17);
  const { recent, ...minimal } = report;
  for (const value of [
    [...recent!, 'f'.repeat(24)],
    ['a'.repeat(40)],
    ['invalid'],
    [recent![0], recent![0]],
    [],
    'secret',
  ]) {
    assert.deepEqual(sanitizeGitStatus({ ...report, recent: value }), minimal);
  }
});
