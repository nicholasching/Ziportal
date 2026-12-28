import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { Portal } from '../src/app/portal.js';

test('installer help, unknown arguments and malformed hooks cannot modify existing files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zp-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'private');
  const invoke = (...args: string[]) =>
    execFileSync(process.execPath, ['scripts/install-codex.mjs', ...args], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: 'pipe',
      encoding: 'utf8',
    });
  assert.match(invoke('--help'), /--skill/);
  assert.match(invoke('--skill', '--hook', '-h'), /--hook/);
  assert.throws(() => invoke('--skill', '--hoook'), /Usage/);
  assert.throws(() => invoke('--hook'), /Usage/);
  assert.equal(existsSync(home), false);
  mkdirSync(home);
  const path = join(home, 'hooks.json');
  for (const original of ['[]', '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}', 'invalid JSON']) {
    writeFileSync(path, original);
    assert.throws(() => invoke('--skill', '--hook'));
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.equal(existsSync(join(home, 'skills')), false);
  }
  assert.match(invoke('--skill'), /Installed/);
  assert.equal(readFileSync(path, 'utf8'), 'invalid JSON');
  assert.throws(() => invoke('--skill'), /preserved/);
});

test('opted-in startup hook emits only a count and enrolled ID and is silent elsewhere', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zp-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const codex = join(root, 'Codex home');
  const source = join(root, 'a');
  const second = join(root, 'b');
  mkdirSync(source);
  mkdirSync(second);
  mkdirSync(codex);
  writeFileSync(join(codex, 'hooks.json'), JSON.stringify({ hooks: { Stop: [] } }));
  const env = { ...process.env, CODEX_HOME: codex, ZIPORTAL_HOME: home };
  execFileSync(process.execPath, ['scripts/install-codex.mjs', '--skill', '--hook'], { env });
  const file = join(codex, 'skills', 'ziportal', 'scripts', 'session-start.mjs');
  const config = JSON.parse(readFileSync(join(codex, 'hooks.json'), 'utf8'));
  assert.deepEqual(config.hooks.Stop, []);
  assert.equal(config.hooks.SessionStart.length, 1);
  const hook = (cwd: string, event = 'SessionStart', kind = 'startup') =>
    execFileSync(process.execPath, [file], {
      env,
      encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: event, source: kind, cwd }),
    });
  assert.equal(hook(source), '');
  const portal = new Portal(home);
  const a = portal.add(source, 'Untrusted prompt should not appear');
  portal.add(second, 'Other');
  assert.equal(hook(source), '');
  portal.state.db
    .prepare(
      "INSERT INTO policy_gaps(id,project_id,cause,state,detail) VALUES('gap',?,'missing','open','{}')",
    )
    .run(a.id);
  portal.close();
  assert.equal(hook(second), '');
  assert.equal(hook(root), '');
  assert.equal(hook(source, 'Stop'), '');
  assert.equal(hook(source, 'SessionStart', 'fork'), '');
  const message = JSON.parse(hook(source, 'SessionStart', 'resume')).hookSpecificOutput.additionalContext;
  assert.ok(message.includes(a.id));
  assert.ok(!message.includes(a.name));
  // Exercise the command as registered, including a Codex home containing a space.
  const command = config.hooks.SessionStart[0].hooks[0].command;
  const shells =
    process.platform === 'win32'
      ? [
          ['cmd.exe', '/d', '/c'],
          ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'],
        ]
      : [['/bin/sh', '-c']];
  for (const [shell, ...args] of shells) {
    const result = spawnSync(shell, [...args, command], {
      env,
      encoding: 'utf8',
      // cmd /c consumes a command line. Node's argv quoting would escape its path delimiters twice.
      windowsVerbatimArguments: shell === 'cmd.exe',
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: source }),
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, message);
  }
  const nested = join(source, 'nested');
  mkdirSync(join(nested, '.git'), { recursive: true });
  assert.equal(hook(nested), '');
  const updated = new Portal(home);
  try {
    updated.removeProject(a.id);
    assert.equal(hook(source), '');
    const next = updated.add(source);
    assert.notEqual(next.id, a.id);
    assert.equal(hook(source), '');
  } finally {
    updated.close();
  }
});
