// Exercise a hidden desktop and its real background worker with an isolated, dependency-free npm project.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Portal } from '../dist/src/app/portal.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ziportal-verification-')));
const home = join(root, 'state');
const source = join(root, 'checkout');
const shots = resolve(process.env.ZIPORTAL_SCREENSHOTS || 'out/desktop');
const portal = new Portal(home);
const count = 1024;
const errors = [];
let app, page;

function prepare() {
  mkdirSync(join(source, 'src'), { recursive: true });
  // Multiple paths per blob keep the first capture fast while forcing a full workspace copy.
  for (let i = 0; i < count; i++) {
    const name = String(i).padStart(4, '0') + '.js';
    writeFileSync(join(source, 'src', name), 'export default ' + (i % 64) + ';\n//' + 'x'.repeat(1000));
  }
  const scripts = { verify: 'node verify.cjs', package: 'node --check verify.cjs' };
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'notebook', scripts }));
  writeFileSync(join(source, 'index.html'), '<title>Notebook</title><h1>Notes</h1>');
  writeFileSync(
    join(source, 'verify.cjs'),
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    assert.equal(process.env.npm_lifecycle_event, 'verify');
    assert.equal(process.env.ZIPORTAL_PROFILE, 'sandbox');
    assert.equal(fs.readdirSync('src').length, ${count});
    fs.writeFileSync('scratch-only', 'ok');
    // Hold the real assignment until the tray observes it, even on fast machines.
    const deadline = Date.now() + 15000;
    const wait = setInterval(() => {
      if (fs.existsSync('tray-observed')) clearInterval(wait);
      else assert.ok(Date.now() < deadline, 'Tray did not report this running check');
    }, 50);
  `,
  );
  const { id } = portal.add(source, 'Notebook');
  const pins = portal.policy.inventory(id);
  const proposal = portal.policy.propose(id, {
    suites: Object.keys(scripts).map((name) => ({
      id: name,
      script: name,
      scriptDigest: pins[name],
      resources: { cpu: 1, memoryMb: 128 },
    })),
    targets: [{ platform: 'any', desktop: true }],
    rules: [
      { id: 'storage', paths: ['src/0000.js'], checks: ['verify'], minimum: 'full' },
      { id: 'modules', paths: ['src/**', 'verify.cjs', 'index.html'], checks: ['verify'] },
    ],
    fallback: ['verify'],
    verification: { stage: 'affected', releaseOnly: ['package'] },
    required: { stage: ['verify'] },
    examples: [
      { name: 'Storage', paths: ['src/0000.js'], expected: ['verify'], expectedMilestone: 'full' },
      { name: 'Editor', paths: ['src/0001.js'], expected: ['verify'] },
      { name: 'Release', paths: ['verify.cjs'], milestone: 'release', expected: ['verify', 'package'] },
    ],
  });
  const approved = portal.policy.approve(id, proposal.id);
  portal.policy.trust(id, approved.version);
  return id;
}

async function until(ready, label) {
  const deadline = Date.now() + 25000;
  do {
    const value = await ready();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + label);
}

const button = (container, name) => container.getByRole('button', { name, exact: true });
const menu = () => page.getByRole('group', { name: 'Choose verification level' });
const dialog = () => page.getByRole('dialog', { name: 'Verification plan' });
const toggle = () => button(page, 'Verification level').click();
const screenshot = async (name) => {
  assert.ok(
    await page.evaluate(() =>
      [...document.querySelectorAll('main,body,dialog[open]')].every(
        (el) => el.scrollWidth <= el.clientWidth + 2,
      ),
    ),
    name + ' overflowed',
  );
  await page.screenshot({ path: join(shots, 'verification-' + name + '.png'), animations: 'disabled' });
};

async function preview(level, expected) {
  await toggle();
  await button(menu(), 'Preview plan').click();
  await dialog().waitFor();
  await button(dialog(), 'Run ' + level).waitFor();
  await dialog()
    .getByText(expected.length + ' to run', { exact: true })
    .waitFor();
  const checks = dialog().getByRole('region', { name: 'Planned checks' }).locator('summary');
  assert.equal(await checks.count(), expected.length);
  for (const name of expected) await checks.filter({ hasText: new RegExp('^' + name) }).waitFor();
  const [displayedLevel, snapshot] = (await dialog().locator('small').first().innerText()).split(' · ');
  assert.equal(displayedLevel, level);
  assert.match(snapshot, /^[a-f0-9]{8}$/);
  return snapshot;
}

async function reviewChanges(id) {
  const propose = async (recipe) => {
    const proposal = portal.policy.propose(id, recipe);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const card = page.locator('section.proposal').filter({ hasText: proposal.id.slice(0, 8) });
    await button(card, 'Changes').waitFor();
    assert.equal(await button(card, 'Changes').getAttribute('aria-pressed'), 'true');
    return card;
  };
  const rows = (card) => card.locator('.comparison:not(.headings)');
  const recipe = portal.policy.policy(id);
  // Storage changes level only, Editor gains a check, and Release stays identical.
  delete recipe.verification.releaseOnly;
  recipe.rules[0].minimum = 'stage';
  recipe.examples[0].expectedMilestone = 'stage';
  recipe.rules.push({ id: 'editor', paths: ['src/0001.js'], checks: ['package'] });
  recipe.examples[1].expected.push('package');
  await button(page.locator('nav'), 'Test rules').click();
  await page.emulateMedia({ colorScheme: 'dark' });
  const card = await propose(recipe);
  const examples = rows(card);
  assert.equal(await examples.count(), 2);
  assert.match(await examples.filter({ hasText: 'Storage' }).innerText(), /Full.*Stage/s);
  assert.match(await examples.filter({ hasText: 'Editor' }).innerText(), /package/);
  const release = examples.filter({ hasText: 'Release' });
  assert.equal(await release.count(), 0);
  assert.equal(await card.locator('.review-script').count(), 0);
  await card.scrollIntoViewIfNeeded();
  await screenshot('proposal-changes');
  await card.getByText('Review recipe changes').click();
  const delta = JSON.parse(await card.locator('pre').last().innerText());
  assert.deepEqual(
    delta.rules.map((rule) => rule.id),
    ['storage', 'editor'],
  );
  assert.equal(delta.suites, undefined);
  await card.getByText('Review recipe changes').click();
  await button(card, 'Full plan').click();
  await release.waitFor();
  assert.equal(await examples.count(), 3);
  assert.equal(await card.locator('.review-script').count(), 2);
  assert.equal(
    await card
      .locator('.review-suites')
      .getByText(/Normal file and network access/)
      .count(),
    1,
  );
  await card.scrollIntoViewIfNeeded();
  await screenshot('proposal-full');

  // A failed expectation must stay visible even with identical checks and levels.
  const invalid = portal.policy.policy(id);
  invalid.examples[0].expected = [];
  const other = await propose(invalid);
  assert.equal(await rows(other).count(), 1);
  assert.match(await rows(other).innerText(), /Storage/);
  assert.ok(await button(other, 'Approve revision').isDisabled());
  assert.equal(await button(card, 'Full plan').getAttribute('aria-pressed'), 'true');
  await button(card, 'Changes').click();
  await release.waitFor({ state: 'detached' });
  assert.equal(await examples.count(), 2);

  // A multi-step proposal should be scannable without hiding permission changes or failed pins.
  const file = join(source, 'package.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(manifest.scripts, {
    'prepare:sqlite': 'node scripts/prepare.mjs sqlite',
    'test:editor': 'node --test tests/editor.test.js tests/formatting.test.js tests/toolbar.test.js',
    'clean:sqlite': 'node scripts/cleanup.mjs sqlite',
  });
  writeFileSync(file, JSON.stringify(manifest));
  const inventory = portal.policy.inventory(id);
  const pin = (script) => ({ script, scriptDigest: inventory[script] });
  const native = portal.policy.policy(id);
  native.suites[0].isolation = { filesystem: 'restricted', installation: 'offline', runtime: 'offline' };
  native.suites.push({
    id: 'notebook.editor',
    ...pin('test:editor'),
    manualOnly: true,
    preparation: {
      version: 1,
      steps: [pin('prepare:sqlite')],
      cleanup: [pin('clean:sqlite')],
      arch: 'x64',
      desktop: true,
      tools: ['python'],
    },
    timeouts: { preparation: 1800, overall: 3600 },
  });
  const compact = await propose(native);
  const suites = compact.locator('.review-suite');
  assert.equal(await suites.count(), 2);
  await suites
    .first()
    .getByText(/Previous access/)
    .waitFor();
  const editor = suites.filter({ hasText: 'notebook.editor' });
  const heading = editor.locator(':scope > summary');
  assert.match(await heading.innerText(), /3 commands/);
  assert.equal(await editor.locator('code').first().isVisible(), false);
  await compact.scrollIntoViewIfNeeded();
  await screenshot('proposal-compact');
  await heading.focus();
  await page.keyboard.press('Enter');
  await editor.locator('code').last().waitFor();
  assert.deepEqual(await editor.locator('code').allTextContents(), [
    manifest.scripts['prepare:sqlite'],
    manifest.scripts['test:editor'],
    manifest.scripts['clean:sqlite'],
  ]);
  await editor.getByText(/Overall 60 min/).waitFor();
  await editor.scrollIntoViewIfNeeded();
  await screenshot('proposal-expanded');
  await heading.click();
  // Turn a previously matching script into a missing command and reload the review.
  await button(page.locator('nav'), 'Overview').click();
  delete manifest.scripts['prepare:sqlite'];
  writeFileSync(file, JSON.stringify(manifest));
  await button(page.locator('nav'), 'Test rules').click();
  await heading.getByText('Command unavailable').waitFor();
  assert.equal(await editor.evaluate((el) => el.open), false);
}

try {
  const id = prepare();
  mkdirSync(shots, { recursive: true });
  const env = {
    ...process.env,
    ZIPORTAL_HOME: home,
    ZIPORTAL_DESKTOP_TEST: '1',
    ZIPORTAL_NODE: process.execPath,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CODEX_THREAD_ID;
  const executablePath = process.env.ZIPORTAL_EXECUTABLE;
  app = await electron.launch({ env, args: executablePath ? [] : ['.'], executablePath, timeout: 25000 });
  app.process().stderr?.on('data', (data) => {
    if (process.env.ZIPORTAL_DEBUG) process.stderr.write(data);
  });
  page = await until(
    () => app.windows().find((w) => w.url().startsWith('file:') && !w.url().includes('panel=1')),
    'manager',
  );
  page.setDefaultTimeout(12500);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('heading', { name: 'Notebook', exact: true }).waitFor();
  const panel = await until(() => app.windows().find((w) => w.url().includes('panel=1')), 'tray');
  await panel.emulateMedia({ colorScheme: 'dark' });
  const trayState = async (text) => {
    await panel.evaluate(() => window.dispatchEvent(new Event('focus')));
    return panel.locator('.test-status').getByText(text, { exact: true }).isVisible();
  };
  await page.emulateMedia({ colorScheme: 'light' });
  await toggle();
  await menu()
    .getByText(/Rerun affected and required stage checks/)
    .waitFor();
  await menu()
    .getByText(/1 release-only/)
    .waitFor();
  await screenshot('levels');
  await menu()
    .getByRole('button', { name: /^Release/ })
    .click();
  await button(page, 'Run Release').waitFor();
  const releaseSnapshot = await preview('Release', ['verify', 'package']);
  assert.deepEqual(portal.queue.list(id), []);
  await button(dialog(), 'Close').click();
  await toggle();
  await menu()
    .getByRole('button', { name: /^Stage/ })
    .click();
  await button(page, 'Run Stage').waitFor();
  const snapshot = await preview('Stage', ['verify']);
  assert.equal(snapshot, releaseSnapshot);
  assert.deepEqual(portal.queue.list(id), []);
  assert.equal(portal.state.get('last-plan.' + id), undefined);
  await screenshot('stage');

  // Sample the Electron main process itself. Count ticks while only part of the source exists,
  // so time spent waiting for the next claim or for the npm child cannot mask a blocked copy.
  await app.evaluate(
    (_, { home, count }) => {
      const { existsSync, readdirSync } = process.getBuiltinModule('node:fs');
      const { join } = process.getBuiltinModule('node:path');
      const scratch = join(home, 'scratch');
      const last = String(count - 1).padStart(4, '0') + '.js';
      const stats = { pulses: 0, copying: 0, longestGapMs: 0 };
      const start = performance.now();
      let previous = start;
      let copied = false;
      const timer = setInterval(() => {
        const now = performance.now();
        stats.pulses++;
        stats.longestGapMs = Math.max(stats.longestGapMs, Math.round(now - previous));
        previous = now;
        if (copied || !existsSync(scratch)) return;
        const job = readdirSync(scratch)[0];
        if (!job) return;
        const dir = join(scratch, job, 'source');
        copied = existsSync(join(dir, 'src', last));
        if (!copied && existsSync(join(dir, 'src', '0000.js'))) stats.copying++;
      }, 3);
      globalThis.endVerificationSample = () => {
        clearInterval(timer);
        return { ...stats, elapsedMs: Math.round(performance.now() - start) };
      };
    },
    { home, count },
  );
  await button(dialog(), 'Run Stage').click();
  await dialog().waitFor({ state: 'hidden' });
  const job = await until(() => portal.queue.list(id)[0], 'dispatch');
  const workspace = await until(() => {
    const scratch = join(home, 'scratch');
    if (!existsSync(scratch)) return;
    for (const dir of readdirSync(scratch)) {
      const path = join(scratch, dir, 'source');
      if (existsSync(join(path, 'scratch-only'))) return path;
    }
  }, 'isolated npm script');
  await until(() => trayState('1 check running on this device'), 'local activity in the tray');
  await panel.screenshot({ path: join(shots, 'tray-running-dark.png'), animations: 'disabled' });
  writeFileSync(join(workspace, 'tray-observed'), 'ok');
  const result = await until(() => portal.queue.result(id, job.id), 'desktop worker result');
  const stats = await app.evaluate(() => globalThis.endVerificationSample());
  console.log('Electron main process during dispatch and execution', { files: count, ...stats });
  assert.ok(stats.copying > 0, 'No main process heartbeat during workspace creation');
  assert.equal(result.status, 'passed', result.diagnostics);
  assert.equal(result.environment.desktop, true);
  await until(() => trayState('Idle on this device'), 'tray returned to idle');
  await panel.locator('.summary').getByText('1 completed', { exact: true }).waitFor();
  assert.equal(job.snapshotId.slice(0, 8), snapshot);
  assert.equal(portal.policy.getPlan(id, job.planId).milestone, 'stage');
  assert.equal(portal.queue.list(id).length, 1);
  assert.ok(!existsSync(join(source, 'scratch-only')));
  assert.deepEqual(readdirSync(join(home, 'scratch')), []);
  // Hidden windows refresh on focus, as they do when the manager is reopened.
  await until(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    return page.getByText('Plan verified · Stage · ' + snapshot, { exact: true }).isVisible();
  }, 'verified Stage on Overview');
  assert.ok(portal.gate(id, job.planId).verified);
  await page.keyboard.press('Escape');
  await button(page.locator('nav'), 'Activity').click();
  await page
    .locator('.run-head')
    .getByText('Stage · Verification plan ' + snapshot, { exact: true })
    .waitFor();
  await page.setViewportSize({ width: 1040, height: 1020 });
  await page.locator('button.job').filter({ hasText: 'verify' }).filter({ hasText: 'Passed' }).click();
  await button(page, 'Job details').click();
  for (const value of [job.id, job.planId, job.snapshotId, 'Stage'])
    await page.locator('.job-metadata').getByText(value, { exact: true }).waitFor();
  await screenshot('activity');
  await button(page, 'Job details').click();
  await page.setViewportSize({ width: 1040, height: 760 });

  writeFileSync(join(source, 'src', '0000.js'), 'export default 100;');
  assert.notEqual(await preview('Full', ['verify']), snapshot);
  await dialog().getByText('Raised from Routine by storage', { exact: true }).waitFor();
  await dialog().locator('summary').click();
  await dialog()
    .getByText('Baseline · ' + snapshot, { exact: true })
    .waitFor();
  await dialog().getByText('src/0000.js', { exact: true }).waitFor();
  assert.equal(portal.queue.list(id).length, 1);
  await screenshot('promotion');
  await button(dialog(), 'Close').click();
  // Pin the test to an absent worker so the queue can be inspected deterministically.
  const queued = portal.plan(id, {
    reserve: true,
    milestone: 'full',
    targets: [{ platform: 'any', desktop: true, workerId: 'away' }],
  });
  const next = portal.policy.propose(id, portal.policy.policy(id));
  portal.policy.trust(id, portal.policy.approve(id, next.id).version);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const retired = page.locator('button.job').filter({ hasText: 'Retired' });
  await retired.first().waitFor();
  assert.equal(await retired.count(), queued.jobs.length);
  await retired.first().click();
  await button(page, 'Replan').waitFor();
  await screenshot('retired');
  await button(page, 'Replan').click();
  await dialog().waitFor();
  assert.equal(portal.queue.list(id).length, 1 + queued.jobs.length);
  await button(dialog(), 'Run Full').click();
  const pending = page.locator('button.job').filter({ hasText: 'Pending' });
  await pending.first().click();
  await button(page, 'Cancel queued check').click();
  await button(page, 'Confirm cancellation').click();
  await page.locator('button.job').filter({ hasText: 'Cancelled' }).first().waitFor();
  await button(page.locator('nav'), 'Overview').click();
  await page.locator('svg.steps.superseded').first().waitFor();
  assert.equal(await page.locator('svg.steps.superseded .current').first().getAttribute('cx'), '83');
  await screenshot('retired-overview');
  await button(page.locator('nav'), 'Activity').click();
  await reviewChanges(id);
  assert.deepEqual(errors, []);
  console.log(
    'Desktop verification passed for Release inspection, Stage execution, Activity, Routine promotion and proposal review.',
  );
} catch (error) {
  if (page)
    console.error(
      (
        await page
          .locator('body')
          .innerText({ timeout: 1000 })
          .catch(() => '')
      ).slice(-650),
    );
  throw error;
} finally {
  await app?.close().catch(() => {});
  portal.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
