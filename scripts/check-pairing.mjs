// Two real Electron companions, isolated homes, and a loopback-only invitation.
// Only the native folder picker is substituted. All state changes use visible controls.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
async function open(home, folders) {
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
  await page.getByRole('heading', { name: 'Connect your first project' }).waitFor();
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
  const { page: host } = await open('host', [source, feature]);
  const { page: peer, app: peerApp } = await open('peer', [store]);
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
  await script(host).waitFor();
  await host.getByText('Script fingerprint').click();
  await host.getByText(/SHA-256 · f90321a3f3be/).waitFor();
  await host.getByText('Script fingerprint').click();
  await host.keyboard.press('Escape');
  await screenshot(host, 'review');
  await button(host, 'Approve revision').click();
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
  await go(peer, 'Test rules');
  await script(peer).waitFor();
  assert.equal(await peer.getByText('node dev.js').count(), 0);
  await screenshot(peer, 'local-trust');
  // The host is paused and the peer has yet to approve the script.
  await go(host, 'Overview');
  await button(host, 'Run checks').click();
  await host.getByText(/^1 check pending ·/).waitFor();
  await button(peer, 'Trust revision 2').click();
  await button(peer, 'Trust revision 2').waitFor({ state: 'detached' });
  await go(peer, 'Devices');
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
  await go(host, 'Overview');
  await host.getByLabel('Source session').selectOption({ label: 'Main checkout' });
  await host.getByLabel('Open on').selectOption({ label: 'Test companion' });
  await button(host, 'Sandbox').click();
  await button(host, 'Start preview').click();
  const visiblePreview = () => peerApp.windows().find((w) => w.url().startsWith('http://127.0.0.1:'));
  await poll(host, () => visiblePreview()?.locator('#title').isVisible() ?? false, 'a remote preview');
  await poll(host, () => host.getByText('Preview opened on the selected device').isVisible(), 'its receipt');
  await host.keyboard.press('Escape');
  await screenshot(host, 'paired-preview');
  await button(host, 'Stop').click();
  await poll(host, () => !visiblePreview(), 'remote close');
  await go(peer, 'Overview');
  await peer.getByLabel('Source session').selectOption({ label: 'Main checkout' });
  await button(peer, 'Sandbox').click();
  await button(peer, 'Start preview').click();
  await poll(peer, () => visiblePreview()?.locator('#title').isVisible() ?? false, 'a paired sandbox');
  await go(peer, 'Test rules');
  await peer.getByText('Trusted on this device · Revision 2').click();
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
  await button(host, 'Revoke').click();
  await host.emulateMedia({ colorScheme: 'dark' });
  await screenshot(host, 'confirm-dark');
  await host.emulateMedia({ colorScheme: 'light' });
  await button(host.getByRole('dialog'), 'Cancel').click();
  await button(host, 'Revoke').click();
  await button(host.getByRole('dialog'), 'Revoke').click();
  await host.getByText('Revoked', { exact: true }).waitFor();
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
