// Two real Electron companions, isolated homes, and a loopback-only invitation.
// Only the native folder picker is substituted. All state changes use visible controls.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Portal } from '../dist/src/app/portal.js';

const root = mkdtempSync(join(tmpdir(), 'ziportal-pair-ui-'));
const source = join(root, 'Atlas');
const feature = join(root, 'Alternate');
const store = join(root, 'Working offline');
const shots = resolve(process.env.ZIPORTAL_SCREENSHOTS || 'out/desktop');
mkdirSync(shots, { recursive: true });
for (const path of [source, feature]) cpSync(resolve('examples/atlas'), path, { recursive: true });
mkdirSync(store);
const applications = [];
const errors = [];
const button = (page, name) => page.getByRole('button', { name, exact: true });
const go = async (page, name) => {
  await button(page.locator('nav'), name).click();
  await page.getByRole('heading', { name: name === 'Overview' ? 'Atlas' : name, exact: true }).waitFor();
};
async function open(home, folders, returning = false) {
  const env = { ...process.env, ZIPORTAL_DESKTOP_TEST: '1', ZIPORTAL_HOME: join(root, home) };
  delete env.CODEX_THREAD_ID;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    args: process.env.ZIPORTAL_EXECUTABLE ? [] : ['.'],
    env,
    executablePath: process.env.ZIPORTAL_EXECUTABLE,
    timeout: 25000,
  });
  applications.push(app);
  app.process().stderr?.on('data', (data) => {
    if (process.env.ZIPORTAL_DEBUG) process.stderr.write(data);
  });
  await app.evaluate(({ dialog, nativeTheme }, folders) => {
    nativeTheme.themeSource = 'light';
    dialog.showOpenDialog = async () => {
      const next = folders.shift();
      if (!next) throw new Error('Unexpected folder request');
      return { canceled: false, filePaths: [next] };
    };
  }, folders);
  // Chromium can finish loading the tray first. Choose the manager by its page,
  // so the controls used here match the ones the user sees on first launch.
  const deadline = Date.now() + 15_000;
  const manager = () =>
    app.windows().find((w) => w.url().startsWith('file:') && !w.url().includes('panel=1'));
  while (!manager() && Date.now() < deadline) await delay(50);
  const page = manager();
  assert.ok(page, 'Expected the management window');
  page.setDefaultTimeout(12500);
  page.on('pageerror', (error) => errors.push(error.message));
  await page
    .getByRole('heading', { name: returning ? 'Atlas' : 'Connect your first project', exact: true })
    .waitFor();
  return { app, page };
}
async function poll(page, condition, label, timeout = 22_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    // Hidden automation windows never get an OS focus event. Exercise the normal foreground refresh.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await delay(200);
    if (await condition()) return;
  }
  throw Error('Timed out waiting for ' + label);
}
const screenshot = async (page, id) => {
  const parent = page.locator('.management');
  await parent.evaluate((el) => (el.scrollTop = 0));
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll('main,body,.content')].some((el) => el.scrollWidth > el.clientWidth + 2),
  );
  assert.equal(overflow, false, id + ' overflows horizontally');
  await page.screenshot({ path: join(shots, id + '.png'), animations: 'disabled' });
};
try {
  const trial = join(root, 'example');
  mkdirSync(trial);
  const sample = await open('sample', [trial, join(trial, 'Atlas')]);
  await button(sample.page, 'Create Atlas example').click();
  await sample.page.getByRole('heading', { name: 'Atlas', exact: true }).waitFor();
  assert.ok(existsSync(join(trial, 'Atlas', 'test', 'notes.test.js')));
  await sample.page
    .getByText(/Fixture checks only/)
    .first()
    .waitFor();
  await button(sample.page, 'Sandbox').click();
  await button(sample.page, 'Start preview').click();
  await button(sample.page, 'Stop preview').waitFor();
  const remove = async (page) => {
    await button(page, 'Remove project').click();
    const dialog = page.getByRole('dialog', { name: 'Remove Atlas from Ziportal?' });
    await button(dialog, 'Remove project').click();
  };
  await go(sample.page, 'Settings');
  await remove(sample.page);
  await sample.page
    .getByRole('alert')
    .getByText(/Close all previews/)
    .waitFor();
  await sample.page.keyboard.press('Escape');
  await go(sample.page, 'Overview');
  await button(sample.page, 'Stop preview').click();
  await button(sample.page, 'Start preview').waitFor();
  await go(sample.page, 'Settings');
  const oldId = await sample.page.getByLabel('Active project').inputValue();
  await button(sample.page, 'Remove project').click();
  await button(sample.page.getByRole('dialog'), 'Cancel').click();
  assert.equal(await sample.page.getByLabel('Active project').inputValue(), oldId);
  await remove(sample.page);
  await sample.page.getByRole('heading', { name: 'Connect your first project' }).waitFor();
  assert.ok(existsSync(join(trial, 'Atlas', 'test', 'notes.test.js')));
  await button(sample.page, 'Add project').click();
  await sample.page.getByRole('heading', { name: 'Atlas', exact: true }).waitFor();
  assert.notEqual(await sample.page.getByLabel('Active project').inputValue(), oldId);
  await sample.app.close();
  applications.pop();
  // Divergent local refs. Never contact the example remote or use personal Git configuration.
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-C',
        source,
        '-c',
        'user.name=Atlas',
        '-c',
        'user.email=qa@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
      },
    ).trim();
  git('init', '-q', '-b', 'notes');
  const included = 'secrets.ts';
  const excluded = 'credentials.ts';
  const moduleText = 'export function readLabel() { return "demo" }';
  appendFileSync(join(source, included), moduleText);
  appendFileSync(join(source, excluded), 'excluded');
  git('add', '.');
  git('commit', '-qm', 'Start notebook');
  git('remote', 'add', 'origin', 'https://github.com/example/atlas.git');
  const upstream = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Remote change');
  git('update-ref', 'refs/remotes/origin/main', upstream);
  git('branch', '--set-upstream-to=origin/main');
  git('commit', '--allow-empty', '-qm', 'Local change');
  git('commit', '--allow-empty', '-qm', 'Second local change');
  const laptop = join(root, 'Laptop checkout');
  cpSync(source, laptop, { recursive: true });
  git('-C', laptop, 'checkout', '-q', '-b', 'main', 'origin/main');
  const { page: host } = await open('host', [source, feature]);
  let { page: peer, app: peerApp } = await open('peer', [store, laptop]);
  await screenshot(host, 'empty');
  await host.getByRole('main').getByRole('button', { name: 'Add project' }).click();
  await host.getByRole('heading', { name: 'Atlas', exact: true }).waitFor();
  const toggle = host.getByRole('switch', { name: 'Automated tests' });
  await toggle.click();
  await host.locator('[role=switch][aria-checked=false]').waitFor();
  await go(host, 'Test rules');
  await host.getByLabel('Script in package.json').selectOption('test');
  await host.getByLabel(/before activating a synced/).check();
  await button(host, 'Review proposal').click();
  await button(host, 'Approve revision').waitFor();
  const script = (page) => page.locator('.review-script code', { hasText: /^node --test$/ });
  await host.locator('.review-suite > summary').click();
  await script(host).waitFor();
  await host.getByText('Script fingerprint').click();
  await host.getByText(/SHA-256 · f90321a3f3be/).waitFor();
  await host.getByText('Script fingerprint').click();
  await host.keyboard.press('Escape');
  await screenshot(host, 'review');
  // Review an excluded module on top of a pending recipe without losing the test or smoke suite.
  const firstProposal = host.locator('section.proposal');
  assert.equal(await button(firstProposal, 'Edit allowlist').count(), 0);
  await button(firstProposal, 'Full plan').click();
  await button(host, 'Edit allowlist').click();
  const editor = host.getByRole('dialog', { name: 'Source allowlist' });
  await button(editor, 'Review file').waitFor();
  assert.equal(await editor.getByText(excluded, { exact: true }).count(), 0);
  await button(editor, 'Review file').click();
  await editor.getByText(moduleText, { exact: true }).waitFor();
  await screenshot(host, 'source-review');
  await button(editor, 'Include file').click();
  await button(editor, 'Create proposal').click();
  await host.locator('dialog.source-dialog').waitFor({ state: 'detached' });
  const reviewed = host
    .locator('section.card.form')
    .filter({ has: host.locator('.pin-entry').getByText(included, { exact: true }) });
  await reviewed.locator('.review-suite > summary').click();
  await script(reviewed).waitFor();
  assert.equal(await button(host, 'Approve revision').count(), 2);
  await button(reviewed, 'Approve revision').click();
  await script(host).waitFor();
  await button(host, 'Trust revision 2').click();
  await button(host, 'Trust revision 2').waitFor({ state: 'detached' });
  await go(host, 'Settings');
  await button(host, 'Add checkout').click();
  await host.getByText('Alternate', { exact: true }).waitFor();
  await go(host, 'Devices');
  const tailnet = host.getByLabel('Use Tailscale');
  if (await tailnet.isChecked()) await tailnet.uncheck();
  await host.getByLabel('Share source, checks and previews').check();
  await button(host, 'Create pairing code').click();
  const canceled = await host.locator('.pair-code strong').innerText();
  await button(host, 'Cancel code').click();
  await button(host, 'Create pairing code').click();
  const url = await host.locator('.pair-code code').innerText();
  const code = await host.locator('.pair-code strong').innerText();
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.notEqual(canceled, code);
  await button(peer, 'Pair device').click();
  await peer.getByLabel('Coordinator URL').fill(url);
  await peer.getByLabel('One-time code').fill(code);
  await peer.getByLabel('This device', { exact: true }).fill('Test companion');
  await button(peer, 'Pair device').click();
  await peer.getByRole('heading', { name: 'Atlas', exact: true }).waitFor();
  assert.equal(await button(peer, 'Start preview').isDisabled(), true);
  const review = peer.getByRole('region', { name: 'Revision 2 needs review' });
  await review.waitFor();
  const prompt = await review.boundingBox();
  assert.ok(prompt.y + prompt.height <= (await peer.locator('.preview.card').boundingBox()).y);
  await peer.keyboard.press('Escape');
  await peer.emulateMedia({ colorScheme: 'dark' });
  await screenshot(peer, 'review-access-dark');
  await review.screenshot({ path: join(shots, 'access-card.png'), animations: 'disabled' });
  const quick = peerApp.windows().find((page) => page.url().includes('panel=1'));
  await poll(quick, () => button(quick, 'Review project access').isVisible(), 'access prompt in tray');
  assert.ok(await quick.locator('.access-review').evaluate((el) => el.scrollWidth <= el.clientWidth));
  await quick.screenshot({ path: join(shots, 'access-panel.png'), animations: 'disabled' });
  await peer.emulateMedia({ colorScheme: 'light' });
  await screenshot(peer, 'review-access-light');
  await button(review, 'Review project access').click();
  await peer.getByRole('heading', { name: 'Test rules', exact: true }).waitFor();
  await script(peer).waitFor();
  await peer.getByText(included, { exact: true }).waitFor();
  assert.equal(await peer.getByText(moduleText, { exact: true }).count(), 0);
  assert.equal(await peer.getByText('node dev.js').count(), 0);
  await screenshot(peer, 'local-trust');
  // The host is paused and the peer has yet to approve the script.
  await go(host, 'Overview');
  await button(host, 'Run checks').click();
  await host.getByText(/^1 check pending ·/).waitFor();
  await button(peer, 'Trust revision 2').click();
  await button(peer, 'Trust revision 2').waitFor({ state: 'detached' });
  await poll(quick, async () => !(await quick.locator('.access-review').count()), 'access prompt dismissed');
  await go(peer, 'Devices');
  await poll(
    peer,
    () => peer.locator('[data-coordinator]').getByText('Online', { exact: true }).isVisible(),
    'coordinator on the companion',
  );
  await poll(
    peer,
    () =>
      peer
        .locator('[data-coordinator]')
        .getByText(/· Coordinator/)
        .isVisible(),
    'coordinator system identity',
  );
  await peer.keyboard.press('Escape');
  const links = (page) =>
    page.locator('.device-tree [data-link]').evaluateAll((rows) =>
      rows.map((row) => {
        const dot = row.querySelector('.device-point').getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        const line = getComputedStyle(row, '::after');
        return [
          row.dataset.link,
          line.borderBottomStyle,
          Math.round(dot.y + dot.height / 2 - bounds.y - bounds.height / 2),
        ];
      }),
    );
  assert.deepEqual(await links(peer), [
    ['local', 'none', 0],
    ['online', 'solid', 0],
  ]);
  const connection = (page) => page.locator('[data-link="local"] .badge');
  assert.equal(await connection(peer).innerText(), 'Connected to network');
  const actions = peer.locator('.paired-actions > button');
  const bounds = await actions.evaluateAll((buttons) =>
    buttons.map((button) => {
      const { top, height } = button.getBoundingClientRect();
      return [top, height];
    }),
  );
  assert.equal(bounds.length, 2);
  assert.ok(bounds[0][1] >= 36);
  assert.deepEqual(bounds[0], bounds[1], 'Refresh and Disconnect share the same top and height');
  await peer.emulateMedia({ colorScheme: 'dark' });
  await screenshot(peer, 'paired-devices-dark');
  await peer.emulateMedia({ colorScheme: 'light' });
  await screenshot(peer, 'paired-devices');
  await peer.getByRole('switch', { name: 'Allow remote previews' }).click();
  await peer.locator('[role=switch][aria-checked=true]').waitFor();
  await poll(host, () => host.getByText(/Plan verified/).isVisible(), 'an accepted peer check');
  const evidence = new Portal(join(root, 'host'));
  try {
    const project = evidence.project('Atlas');
    const [job] = evidence.queue.list(project.id);
    const assigned = evidence.queue.workers(project.id).find((w) => w.name === 'Test companion');
    assert.ok(assigned?.invitationId);
    assert.equal(job.workerId, assigned.id);
    assert.equal(job.status, 'passed');
    assert.equal(job.attemptCount, 1);
    assert.equal(evidence.queue.events(project.id).length, 1);
  } finally {
    evidence.close();
  }
  await go(host, 'Snapshots');
  await host.getByLabel('Snapshot name').fill('First checkpoint');
  await button(host, 'Publish verified snapshot').click();
  await host.getByText(/Latest · First checkpoint/).waitFor();
  await go(peer, 'Snapshots');
  await button(peer, 'Link folder').click();
  await button(peer, 'Sync verified').click();
  await peer.getByText('Installed', { exact: true }).waitFor();
  assert.equal(
    readFileSync(join(store, 'renderer/app.js'), 'utf8'),
    readFileSync(join(source, 'renderer/app.js'), 'utf8'),
  );
  assert.ok(!existsSync(join(store, '.git')));
  assert.equal(readFileSync(join(store, included), 'utf8'), moduleText);
  assert.ok(!existsSync(join(store, excluded)));
  await go(host, 'Snapshots');
  await poll(
    host,
    () => host.getByLabel('Source and snapshots').getByText('Current', { exact: true }).isVisible(),
    'companion snapshot',
  );
  await host.keyboard.press('Escape');
  const status = host.getByLabel('Source and snapshots');
  await status.getByText('2 commits ahead', { exact: false }).waitFor();
  await status.getByText('1 commit behind', { exact: false }).waitFor();
  await status.getByRole('button', { name: 'github.com/example/atlas' }).waitFor();
  assert.equal(await status.locator('.git-line .git-origin').count(), 1);
  assert.equal(await status.locator('.checkout-graph').count(), 0);
  await peer.keyboard.press('Escape');
  await poll(
    peer,
    () => peer.getByLabel('Source and snapshots').getByText('2 commits ahead', { exact: false }).isVisible(),
    'shared Git status',
  );
  await peer.keyboard.press('Escape');
  await peer.emulateMedia({ colorScheme: 'dark' });
  await screenshot(peer, 'companion-snapshots-dark');
  await peer.emulateMedia({ colorScheme: 'light' });
  // A matching tracking ref should take up no more vertical space than the branch itself.
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  const synced = status.locator('.git-line .in-sync[title*="origin/main"]');
  await poll(host, () => synced.isVisible(), 'inline upstream status');
  assert.equal(await status.locator('.checkout-graph').count(), 0);
  const branchBox = await status.locator('.git-line .repo-label').boundingBox();
  const syncBox = await synced.boundingBox();
  assert.ok(Math.abs(branchBox.y - syncBox.y) < 3, 'sync state shares the branch row');
  // Both tracking refs now match their local branch. The two checkouts still differ.
  await button(peer, 'Link checkout').click();
  await button(peer, 'Link checkout').waitFor({ state: 'detached' });
  await go(peer, 'Test rules');
  await button(peer, 'Trust revision 2').click();
  await button(peer, 'Trust revision 2').waitFor({ state: 'detached' });
  await go(peer, 'Snapshots');
  const comparison = (page, label) =>
    page.locator('.checkout-graph').getByText(label, { exact: true }).isVisible();
  await poll(host, () => comparison(host, '1 ahead · 2 behind'), 'peer compared to host');
  await poll(peer, () => comparison(peer, '2 ahead · 1 behind'), 'host compared to peer');
  assert.equal(await status.locator('.checkout-graph').count(), 1);
  assert.equal(await status.locator('.checkout-graph .checkout-tip').count(), 2);
  assert.equal(await status.locator('.git-line .git-origin').count(), 1);
  assert.equal(await status.locator('.checkout-graph .peer .checkout-tip').count(), 1);
  const graph = status.locator('.checkout-graph');
  const branch = graph.locator('.reference path');
  const drawing = await branch.elementHandle();
  await host.emulateMedia({ reducedMotion: 'no-preference' });
  assert.deepEqual(
    await branch.evaluate((path) => [path.getAttribute('pathLength'), getComputedStyle(path).animationName]),
    ['1', 'checkout-draw'],
  );
  await host.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await graph.evaluate((g) => g.getAnimations({ subtree: true }).length), 0);
  await host.emulateMedia({ reducedMotion: 'no-preference' });
  const halfway = await branch.evaluate((path) => {
    const animation = path.getAnimations()[0];
    animation.currentTime = 270;
    return parseFloat(getComputedStyle(path).strokeDashoffset);
  });
  assert.ok(halfway > 0 && halfway < 1, 'branch should be partially drawn');
  await host.evaluate(() => window.dispatchEvent(new Event('focus')));
  await delay(620);
  assert.equal(await drawing.evaluate((path) => path.isConnected), true, 'polling replaced graph');
  const rows = status.locator('.checkout-list .source-row');
  assert.deepEqual(await graph.locator('.checkout-name').allTextContents(), [
    'This device',
    'Test companion',
  ]);
  assert.equal(await graph.locator('.checkout-lane').last().getByText('1 ahead · 2 behind').count(), 1);
  const last = await rows.last().boundingBox();
  const inset = await graph.boundingBox();
  assert.ok(inset.y >= last.y + last.height, 'comparison is below every device');
  assert.ok(
    Math.abs(inset.x - last.x) < 1 && Math.abs(inset.width - last.width) < 1,
    'device rows and graph share both edges',
  );
  assert.ok(
    Math.abs((await status.locator('.heading').first().boundingBox()).x - last.x) < 1,
    'device labels are not indented by the graph',
  );
  const dots = await graph
    .locator('.checkout-tip')
    .evaluateAll((es) => es.map((e) => e.getBoundingClientRect().toJSON()));
  assert.ok(
    dots.every((d) => Math.abs(d.width - d.height) < 0.5),
    'round comparison dots',
  );
  await screenshot(host, 'paired-snapshots');
  await status.screenshot({ path: join(shots, 'checkout-different.png'), animations: 'disabled' });
  assert.equal(await graph.getAttribute('data-history'), 'branched');
  // Only one checkout knows both tips. Include a merge and exceed the linear history limit.
  git('update-ref', 'refs/remotes/origin/main', upstream);
  git('checkout', '-qb', 'ahead', 'origin/main');
  git('branch', '--set-upstream-to=origin/main');
  git('merge', '--no-edit', 'notes');
  for (let i = 0; i < 17; i++) git('commit', '--allow-empty', '-qm', 'Later work');
  await poll(host, () => comparison(host, '20 ahead'), 'exact local history across a merge');
  await poll(peer, () => comparison(peer, '20 behind'), 'comparison shared back to older checkout');
  assert.equal(await graph.getAttribute('data-history'), 'linear');
  await status.getByText('20 commits ahead of origin/main', { exact: true }).waitFor();
  for (const [page, older] of [
    [host, 'peer'],
    [peer, 'reference'],
  ]) {
    const history = page.locator('.checkout-graph');
    const shortArm = history.locator('g.' + older);
    assert.equal(await shortArm.locator('circle').count(), 0);
    const junction = await history.locator('.checkout-junction.' + older).boundingBox();
    const fork = await history.locator('g:not(.' + older + ') path').evaluate((path) => {
      const dot = path.ownerSVGElement.querySelector('.checkout-junction');
      const start = path.getPointAtLength(0);
      const edge = path.getPointAtLength(dot.r.baseVal.value);
      return {
        x: start.x - dot.cx.baseVal.value,
        y: start.y - dot.cy.baseVal.value,
        gap: Math.abs(edge.y - start.y),
      };
    });
    assert.ok(fork.x === 0 && fork.y === 0 && fork.gap > 2, 'the curve separates at the junction dot');
    const arm = await shortArm.locator('path').boundingBox();
    assert.ok(
      arm.x + arm.width > junction.x + junction.width + 10,
      'short arm continues past the shared commit',
    );
    assert.equal(await history.locator('.checkout-tip').count(), 1);
    const before = await history.locator('.earlier .checkout-name').boundingBox();
    const after = await history.locator('.checkout-lane:not(.earlier) .checkout-name').boundingBox();
    assert.ok(arm.x + arm.width < before.x, 'line ends before the device name');
    assert.ok(before.x + 40 < after.x, 'the earlier checkout label sits closer to the bend');
  }
  await status.screenshot({ path: join(shots, 'checkout-linear-reverse.png'), animations: 'disabled' });
  await peer.emulateMedia({ colorScheme: 'dark' });
  await peer
    .getByLabel('Source and snapshots')
    .screenshot({ path: join(shots, 'checkout-linear.png'), animations: 'disabled' });
  await peer.emulateMedia({ colorScheme: 'light' });
  git('checkout', '-q', 'notes');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  // A shared tip survives separate working edits. These edits remain local.
  git('-C', laptop, 'checkout', '-q', 'notes');
  appendFileSync(join(laptop, 'dev.js'), '\n// Unsaved test change\n');
  await poll(host, () => comparison(host, 'Same commit'), 'same commit after change of branch');
  assert.equal(await drawing.evaluate((path) => path.isConnected), false, 'changed checkout should redraw');
  await drawing.dispose();
  await status.getByText('1 modified', { exact: true }).waitFor();
  assert.equal(await status.locator('.checkout-graph .checkout-tip').count(), 2);
  assert.equal(await status.locator('.checkout-list').getByText('Same commit').count(), 0);
  await poll(peer, () => comparison(peer, 'Same commit'), 'same tip on the companion');
  await peer.emulateMedia({ colorScheme: 'dark' });
  await screenshot(peer, 'same-checkout-dark');
  await peer.getByLabel('Source and snapshots').screenshot({
    path: join(shots, 'checkout-same.png'),
    animations: 'disabled',
  });
  await peer.emulateMedia({ colorScheme: 'light' });
  await go(host, 'Overview');
  await host.getByLabel('Source session').selectOption({ label: 'Main checkout' });
  const target = host.getByLabel('Open on');
  const [targetId] = await target.selectOption({ label: 'Test companion' });
  await button(host, 'Sandbox').click();
  // Keep the target selected through a rename and a disconnection. Inspect the visible face, since
  // Chromium can keep an outdated clone of an option when its value stays the same.
  await button(host, 'Start preview').waitFor();
  const targetLabel = target.locator('selectedcontent');
  const deviceName = (page) => page.getByRole('textbox', { name: 'Device name', exact: true });
  const renameDevice = async (page, name) => {
    await go(page, 'Settings');
    const input = deviceName(page);
    const save = button(page, 'Save name');
    assert.ok(await save.isDisabled(), 'unchanged device name');
    await input.fill('   ');
    assert.ok(await save.isDisabled(), 'blank device name');
    await input.fill(name);
    await save.click();
    await poll(page, () => save.isDisabled(), 'saved device name');
  };
  await renameDevice(peer, 'Travel laptop');
  await poll(host, async () => (await targetLabel.textContent()) === 'Travel laptop', 'renamed target');
  assert.equal(await target.inputValue(), targetId);
  await peerApp.close();
  applications.splice(applications.indexOf(peerApp), 1);
  await poll(host, () => button(host, 'Offline').isVisible(), 'heartbeat expiry', 40_000);
  assert.equal(await targetLabel.textContent(), 'Travel laptop · offline');
  ({ page: peer, app: peerApp } = await open('peer', [], true));
  await go(peer, 'Settings');
  assert.equal(await deviceName(peer).inputValue(), 'Travel laptop');
  await screenshot(peer, 'device-name');
  const action = host.locator('.preview-actions button');
  await poll(
    host,
    () =>
      button(host, 'Start preview')
        .isEnabled({ timeout: 300 })
        .catch(() => false),
    'incoming previews enabled',
  );
  assert.equal(await targetLabel.textContent(), 'Travel laptop');
  assert.equal(await target.inputValue(), targetId);
  assert.equal(await action.count(), 1);
  await action.click();
  const visiblePreview = () => peerApp.windows().find((w) => w.url().startsWith('http://127.0.0.1:'));
  await poll(host, () => visiblePreview()?.locator('#title').isVisible() ?? false, 'a remote preview');
  await poll(host, () => action.evaluate((el) => el.dataset.phase === 'success'), 'button success');
  await button(host, 'Stop preview').waitFor();
  assert.equal(await action.count(), 1);
  assert.equal(await host.locator('.preview .hint').count(), 0);
  await host.keyboard.press('Escape');
  await screenshot(host, 'paired-preview');
  await button(host, 'Default').click();
  await button(host, 'Start preview').waitFor();
  await button(host, 'Sandbox').click();
  await button(host, 'Stop preview').click();
  await poll(host, () => !visiblePreview(), 'remote close');
  await poll(host, () => button(host, 'Start preview').isVisible(), 'stop reflected on the controller');
  await go(peer, 'Overview');
  await peer.getByLabel('Source session').selectOption({ label: 'Main checkout' });
  await button(peer, 'Sandbox').click();
  await button(peer, 'Start preview').click();
  await poll(peer, () => visiblePreview()?.locator('#title').isVisible() ?? false, 'a paired sandbox');
  await poll(host, () => button(host, 'Stop preview').isVisible(), 'independent launch on companion');
  await visiblePreview().close();
  await poll(host, () => button(host, 'Start preview').isVisible(), 'manual window close on companion');
  await poll(peer, () => button(peer, 'Start preview').isVisible(), 'local stopped state');
  await button(peer, 'Start preview').click();
  await poll(peer, () => visiblePreview()?.locator('#title').isVisible() ?? false, 'another paired sandbox');
  await go(peer, 'Test rules');
  const trust = peer.getByText('Trusted on this device · Revision 2');
  assert.equal(await trust.evaluate((summary) => getComputedStyle(summary).listStyleType), 'none');
  assert.equal(
    await trust.evaluate((summary) => getComputedStyle(summary, '::after').borderRightStyle),
    'solid',
  );
  await screenshot(peer, 'trusted-rules');
  await trust.click();
  await script(peer).waitFor();
  await button(peer, 'Remove trust').click();
  await button(peer.getByRole('dialog'), 'Remove trust').click();
  await button(peer, 'Trust revision 2').waitFor();
  await poll(peer, () => !visiblePreview(), 'sandbox close after removing local trust');
  await go(peer, 'Overview');
  assert.equal(await button(peer, 'Start preview').isDisabled(), true);
  await go(peer, 'Test rules');
  await script(peer).waitFor();
  await button(peer, 'Trust revision 2').click();
  await button(peer, 'Trust revision 2').waitFor({ state: 'detached' });
  await go(peer, 'Devices');
  assert.equal(
    await peer.getByRole('switch', { name: 'Allow remote previews' }).getAttribute('aria-checked'),
    'false',
  );
  assert.ok(existsSync(join(store, 'dev.js')));
  await go(host, 'Devices');
  assert.deepEqual(await links(host), [
    ['local', 'none', 0],
    ['online', 'solid', 0],
  ]);
  assert.equal(await connection(host).innerText(), 'Connected to network');
  await screenshot(host, 'devices');
  await host.locator('.device-tree').getByTitle('Travel laptop', { exact: true }).waitFor();
  await renameDevice(host, 'Studio Mac');
  await host.emulateMedia({ colorScheme: 'dark' });
  await host.locator('.device-settings').screenshot({
    path: join(shots, 'device-name-card.png'),
    animations: 'disabled',
  });
  await host.emulateMedia({ colorScheme: 'light' });
  await peer.keyboard.press('Escape');
  await poll(
    peer,
    () => peer.locator('[data-coordinator]').getByText('Studio Mac', { exact: true }).isVisible(),
    'renamed coordinator',
  );
  await screenshot(peer, 'renamed-coordinator');
  await peer.locator('.device-tree').screenshot({
    path: join(shots, 'renamed-device-list.png'),
    animations: 'disabled',
  });
  for (const [page, name] of [
    [host, 'Travel laptop'],
    [peer, 'Studio Mac'],
  ]) {
    await go(page, 'Snapshots');
    await poll(page, () => comparison(page, name), 'renamed checkout on ' + name);
    await page.locator('.checkout-list').getByText(name, { exact: true }).waitFor();
    assert.deepEqual(await page.locator('.checkout-name').allTextContents(), ['This device', name]);
    await go(page, 'Devices');
  }
  // Device roles start at Runner. Cancel must leave the pairing unchanged.
  const rolePicker = host.getByLabel('Role for Travel laptop');
  assert.equal(await rolePicker.inputValue(), 'runner');
  await rolePicker.selectOption('admin');
  const grantDialog = host.getByRole('dialog', { name: 'Make this device an Admin?' });
  await button(grantDialog, 'Cancel').click();
  assert.equal(await rolePicker.inputValue(), 'runner');
  await rolePicker.selectOption('admin');
  await button(grantDialog, 'Make Admin').click();
  await poll(host, async () => (await rolePicker.inputValue()) === 'admin', 'grant Admin');
  await host.keyboard.press('Escape');
  await host.emulateMedia({ colorScheme: 'dark' });
  await host
    .locator('.device-tree')
    .screenshot({ path: join(shots, 'device-roles.png'), animations: 'disabled' });
  await host.emulateMedia({ colorScheme: 'light' });
  await poll(
    peer,
    () =>
      peer
        .locator('.device-tree')
        .getByText(/· Admin$/)
        .isVisible(),
    'companion role',
  );
  await go(host, 'Test rules');
  await button(host, 'Propose changes').click();
  const edit = host.getByLabel('Proposed recipe and test cases');
  const proposal = JSON.parse(await edit.inputValue());
  delete proposal.smoke;
  await edit.fill(JSON.stringify(proposal));
  await button(host, 'Compare decisions').click();
  await button(host, 'Approve revision').waitFor();
  await go(peer, 'Overview');
  await poll(peer, () => button(peer, 'Review changes').isVisible(), 'pending proposal');
  await button(peer, 'Review changes').click();
  const pending = peer.locator('section.proposal');
  await pending.locator('.review-suite > summary').click();
  await script(pending).waitFor();
  assert.equal(await pending.locator('.comparison, .source-pins').count(), 0);
  await button(pending, 'Full plan').click();
  await pending.locator('.comparison.headings').waitFor();
  await pending.locator('.pin-entry').first().waitFor();
  await button(pending, 'Changes').click();
  assert.equal(await peer.getByText(moduleText, { exact: true }).count(), 0);
  assert.equal(await button(peer, 'Edit allowlist').count(), 0);
  await peer.emulateMedia({ colorScheme: 'dark' });
  await screenshot(peer, 'paired-proposal');
  await button(peer, 'Approve revision').click();
  const confirm = peer.getByRole('dialog', { name: 'Approve revision 3?' });
  await confirm.waitFor();
  await screenshot(peer, 'paired-confirmation');
  await button(confirm, 'Cancel').click();
  await button(peer, 'Approve revision').click();
  await button(confirm, 'Approve and trust').click();
  await button(peer, 'Trust revision 3').waitFor();
  await poll(
    host,
    () => host.getByText('Trusted on this device · Revision 3').isVisible(),
    'remote approval grants coordinator trust',
  );
  await button(peer, 'Trust revision 3').click();
  await peer.getByText('Trusted on this device · Revision 3').waitFor();
  assert.equal(await button(host, 'Approve revision').count(), 0);
  await peer.emulateMedia({ colorScheme: 'light' });
  await go(host, 'Devices');
  await go(peer, 'Devices');
  await rolePicker.selectOption('runner');
  await button(host.getByRole('dialog'), 'Change to Runner').click();
  await poll(
    peer,
    () =>
      peer
        .locator('.device-tree')
        .getByText(/· Runner$/)
        .isVisible(),
    'demotion updates companion',
  );
  await button(host, 'Revoke').click();
  await host.emulateMedia({ colorScheme: 'dark' });
  await screenshot(host, 'confirm-dark');
  await host.emulateMedia({ colorScheme: 'light' });
  await button(host.getByRole('dialog'), 'Cancel').click();
  await button(host, 'Revoke').click();
  await button(host.getByRole('dialog'), 'Revoke').click();
  await host.getByText('Revoked', { exact: true }).waitFor();
  assert.equal(await connection(host).innerText(), 'Waiting for devices');
  assert.deepEqual(await links(host), [
    ['local', 'none', 0],
    ['revoked', 'dashed', 0],
  ]);
  await poll(peer, () => peer.getByText('Offline', { exact: true }).isVisible(), 'revocation');
  assert.ok(existsSync(join(store, 'dev.js')));
  await go(peer, 'Overview');
  await peer.keyboard.press('Escape');
  await screenshot(peer, 'offline');
  await button(host, 'Stop sharing').click();
  await button(host.getByRole('dialog'), 'Stop sharing').click();
  await button(host, 'Resume sharing').click();
  await host.getByText('Sharing enabled', { exact: true }).waitFor();
  await go(host, 'Settings');
  assert.equal(await deviceName(host).inputValue(), 'Studio Mac');
  await screenshot(host, 'settings-multiple');
  await button(host, 'Remove').click();
  await button(host.getByRole('dialog'), 'Remove').click();
  await host.getByText('Alternate', { exact: true }).waitFor({ state: 'detached' });
  assert.ok(existsSync(join(feature, 'package.json')));
  await go(peer, 'Settings');
  await screenshot(peer, 'settings-peer');
  await remove(peer);
  await peer.getByRole('heading', { name: 'Connect your first project' }).waitFor();
  assert.ok(existsSync(join(store, 'dev.js')));
  await go(host, 'Overview');
  assert.deepEqual(errors, []);
  console.log(
    'Desktop round trip passed: enrolled, reviewed, trusted, paired, executed, published, synced, previewed, revoked.',
  );
} catch (e) {
  for (const app of applications) {
    const page = app
      .windows()
      .find((window) => window.url().startsWith('file:') && !window.url().includes('panel=1'));
    if (page)
      console.error(
        (
          await page
            .locator('body')
            .innerText({ timeout: 1200 })
            .catch(() => '')
        )
          .replace(/[A-Z0-9]{4}(-[A-Z0-9]{4}){3}/g, '[code]')
          .slice(-450),
      );
  }
  throw e;
} finally {
  for (const app of applications.reverse()) await app.close().catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
