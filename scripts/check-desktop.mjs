import { _electron as electron } from 'playwright';
import axe from 'axe-core';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exerciseHistory } from './desktop-data.mjs';
import { Portal } from '../dist/src/app/portal.js';

const root = mkdtempSync(join(tmpdir(), 'ziportal-ui-'));
const home = join(root, 'home');
const source = join(root, 'sample');
const shots = resolve(process.env.ZIPORTAL_SCREENSHOTS || 'out/desktop');
mkdirSync(shots, { recursive: true });
cpSync(resolve('examples/atlas'), source, { recursive: true });
const seed = new Portal(home);
const p = seed.add(source, 'Project Atlas');
await exerciseHistory(seed, p.id);
const longCheckout = join(root, 'another');
cpSync(source, longCheckout, { recursive: true });
const longProject = seed.add(
  longCheckout,
  'Design system and cross-platform application for very long project names',
);
seed.state.set('selected', p.id);
seed.close();
const env = { ...process.env, ZIPORTAL_DESKTOP_TEST: '1', ZIPORTAL_HOME: home };
delete env.CODEX_THREAD_ID;
delete env.ELECTRON_RUN_AS_NODE;
const errors = [];
let application;
try {
  application = await electron.launch({
    args: process.env.ZIPORTAL_EXECUTABLE ? [] : ['.'],
    env,
    executablePath: process.env.ZIPORTAL_EXECUTABLE,
    timeout: 25000,
  });
  application.process().stderr?.on('data', (d) => {
    if (process.env.ZIPORTAL_DEBUG) process.stderr.write(d);
  });
  const deadline = Date.now() + 15000;
  while (application.windows().length < 2 && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 90));
  assert.ok(application.windows().length >= 2, 'Expected a manager and tray panel');
  for (const w of application.windows()) {
    w.setDefaultTimeout(8000);
    w.on('pageerror', (error) => errors.push(error.message));
    w.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await w.waitForLoadState();
    const body = await w.locator('body').innerText();
    if (!body.includes('Ziportal')) console.log('Window:', w.url(), body.slice(0, 500));
  }
  const panel = application.windows().find((w) => w.url().includes('panel=1'));
  const manager = application.windows().find((w) => !w.url().includes('panel=1'));
  assert.ok(panel && manager);
  const audited = new WeakSet();
  const failures = [];
  const audit = async (page, name) => {
    if (!audited.has(page)) {
      await page.evaluate(axe.source);
      audited.add(page);
    }
    const result = await page.evaluate(async () => {
      const { violations } = await window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      });
      return violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => [n.target, n.failureSummary])]);
    });
    if (result.length) failures.push([name, result]);
  };
  const capture = async (page, name) => {
    if (page === panel)
      await page.waitForFunction(
        () => Math.abs(document.querySelector('main').clientHeight - innerHeight) < 2,
        undefined,
        { polling: 40, timeout: 3000 },
      );
    const file = join(shots, name + '.png');
    if (name.includes('enlarged')) {
      // DevTools screenshots clip the far edge of zoomed Electron views.
      const win = await application.browserWindow(page);
      const frame = await win.evaluate(async (w) => {
        const image = await w.webContents.capturePage();
        return {
          png: image.toPNG().toString('base64'),
          width: image.getSize().width,
          expected: w.getContentBounds().width,
        };
      });
      assert.ok(frame.width >= frame.expected - 1, 'Incomplete enlarged viewport');
      writeFileSync(file, Buffer.from(frame.png, 'base64'));
      await win.dispose();
    } else await page.screenshot({ path: file, animations: 'disabled' });
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll('main,body,.content')].some((el) => el.scrollWidth > el.clientWidth + 2),
    );
    assert.ok(!overflow, name + ' overflows horizontally');
    await audit(page, name);
  };
  await manager.getByRole('heading', { name: p.name }).waitFor();
  await panel.getByRole('button', { name: 'Start preview' }).waitFor();
  for (const mode of ['light', 'dark']) {
    await application.evaluate(({ nativeTheme }, mode) => {
      nativeTheme.themeSource = mode;
    }, mode);
    for (const [page, key] of [
      [manager, 'manager'],
      [panel, 'panel'],
    ]) {
      await page.emulateMedia({ colorScheme: mode });
      await page.waitForFunction((mode) => matchMedia('(prefers-color-scheme: ' + mode + ')').matches, mode, {
        polling: 50,
      });
      await capture(page, key + '-' + mode);
    }
  }
  const theme = async (mode) => {
    await application.evaluate(({ nativeTheme }, v) => {
      nativeTheme.themeSource = v;
    }, mode);
    await Promise.all([manager, panel].map((page) => page.emulateMedia({ colorScheme: mode })));
  };
  await theme('light');
  await panel.getByLabel('Snooze duration').selectOption('manual');
  await panel.getByRole('button', { name: 'Resume' }).waitFor();
  await capture(panel, 'panel-snoozed');
  assert.equal(await panel.locator('.outcome').count(), 0);
  await panel.getByRole('button', { name: 'Resume' }).click();
  await panel.getByRole('button', { name: 'Sandbox' }).click();
  await panel.getByRole('button', { name: 'Start preview' }).click();
  await panel.getByRole('button', { name: 'Stop preview' }).waitFor();
  await capture(panel, 'panel-preview');
  assert.equal(await panel.locator('.outcome').count(), 0);
  assert.equal(await panel.getByRole('button', { name: 'Sandbox' }).getAttribute('aria-pressed'), 'true');
  await panel.getByRole('button', { name: 'Stop preview' }).click();
  await panel.getByRole('button', { name: 'Start preview' }).waitFor();
  await manager.getByRole('button', { name: /fixture.fail/ }).click();
  await manager.getByText('Fixture failed as requested').waitFor();
  await capture(manager, 'manager-result');
  await manager.locator('nav').getByRole('button', { name: 'Activity', exact: true }).click();
  await manager.locator('.run-card.expanded .lane').first().waitFor();
  assert.equal(await manager.locator('.lane-chart button').count(), 5);
  await capture(manager, 'activity-light');
  await theme('dark');
  await capture(manager, 'activity-dark');
  await manager.locator('.track button').last().focus();
  await manager.keyboard.press('ArrowLeft');
  assert.equal(
    await manager.locator('.track button:nth-last-child(2)').evaluate((el) => document.activeElement === el),
    true,
  );
  await manager.keyboard.press('Home');
  assert.equal(
    await manager
      .locator('.track button')
      .first()
      .evaluate((el) => document.activeElement === el),
    true,
  );
  await manager.keyboard.press('End');
  assert.equal(
    await manager
      .locator('.track button')
      .last()
      .evaluate((el) => document.activeElement === el),
    true,
  );
  await manager.getByRole('button', { name: /Snapshot checks/ }).press('Enter');
  assert.equal(await manager.locator('.run-head').getAttribute('aria-expanded'), 'false');
  await capture(manager, 'activity-compact');
  await manager.getByRole('button', { name: /Snapshot checks/ }).press('Space');
  await manager.locator('.lane-chart button.failed').click();
  await manager.getByText('Fixture failed as requested').waitFor();
  await manager.keyboard.press('Escape');
  await manager.getByRole('button', { name: /^Issues/ }).click();
  await manager.getByLabel('Search checks').fill('fixture');
  assert.equal(await manager.locator('button.job').count(), 1);
  await manager.keyboard.press('Escape');
  assert.equal(await manager.getByLabel('Search checks').inputValue(), '');
  await theme('light');
  for (const page of ['Devices', 'Snapshots', 'Test rules', 'Settings']) {
    await manager.locator('nav').getByRole('button', { name: page }).click();
    await manager.getByRole('heading', { name: page, exact: true }).waitFor();
    await capture(manager, page.replace(' ', '-').toLowerCase());
  }
  await manager.getByRole('button', { name: 'Overview', exact: true }).click();
  await manager.getByLabel('Active project').selectOption(longProject.id);
  await manager.getByRole('heading', { name: longProject.name }).waitFor();
  await application.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows())
      if (!win.webContents.getURL().includes('panel=1')) win.webContents.setZoomFactor(1.25);
  });
  await manager.waitForFunction(() => devicePixelRatio >= 1.25, undefined, { polling: 50 });
  await manager.waitForFunction(() => innerWidth <= 840, undefined, { polling: 50 });
  await capture(manager, 'manager-enlarged');
  await panel.getByLabel('Active project').selectOption(longProject.id);
  await capture(panel, 'panel-long');
  await manager.keyboard.press('Tab');
  assert.ok(await manager.evaluate(() => document.activeElement !== document.body));
  if (failures.length) console.error('Accessibility failures', JSON.stringify(failures));
  assert.equal(failures.length, 0, 'WCAG A/AA automated checks');
  assert.deepEqual(errors, []);
  console.log('Desktop checks passed. Screenshots in ' + shots);
} finally {
  if (application) await application.close().catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
