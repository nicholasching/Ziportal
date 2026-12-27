import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Portal } from '../src/app/portal.js';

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
  const nested = join(source, 'nested');
  mkdirSync(join(nested, '.git'), { recursive: true });
  assert.equal(hook(nested), '');
});
