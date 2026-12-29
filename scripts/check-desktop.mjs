import { _electron as electron } from 'playwright';
import axe from 'axe-core';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { addDenseMapping, exerciseHistory } from './desktop-data.mjs';
import { Portal } from '../dist/src/app/portal.js';
import { hostEnvironment, setWorkerSettings } from '../dist/src/queue/index.js';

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
// This project has no web entry and needs preview setup on this device.
cpSync(source, longCheckout, {
  recursive: true,
  filter: (path) => path !== join(source, 'renderer', 'index.html'),
});
const longProject = seed.add(
  longCheckout,
  'Design system and cross-platform application for very long project names',
);
const denseMapping = addDenseMapping(seed.policy, longProject.id);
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
    // Native zoom captures and the accessibility scan must see the final theme colors.
    await page.evaluate(() =>
      Promise.allSettled(
        document
          .getAnimations()
          .filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().endTime < 1000)
          .map((a) => a.finished),
      ),
    );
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
  const activityHere = panel.locator('.test-status .device-activity');
  assert.equal(await activityHere.innerText(), 'Idle on this device');
  assert.equal(
    await activityHere.evaluate((item) => {
      item.classList.add('blue');
      const content = getComputedStyle(item, '::before').content;
      item.classList.remove('blue');
      return content;
    }),
    'none',
  );
  for (const page of [manager, panel])
    assert.equal(await page.locator('header img, aside img, link[rel="icon"]').count(), 0);
  assert.ok(await manager.locator('.logo').evaluate((el) => parseFloat(getComputedStyle(el).fontSize) >= 24));
  assert.ok(
    await panel
      .getByLabel('Active project')
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize) >= 18),
  );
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
  const deviceLink = manager.locator('.link-row');
  await deviceLink.hover();
  await capture(manager, 'device-link-hover-dark');
  assert.equal(
    await deviceLink.evaluate((button) => getComputedStyle(button).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  const theme = async (mode) => {
    await application.evaluate(({ nativeTheme }, v) => {
      nativeTheme.themeSource = v;
    }, mode);
    await Promise.all([manager, panel].map((page) => page.emulateMedia({ colorScheme: mode })));
  };
  // A screenshot chord can independently switch Chromium's :focus-visible
  // heuristic on. Only explicit navigation should show a focus outline.
  const overview = manager.locator('nav').getByRole('button', { name: 'Overview' });
  const outline = (page) => page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
  const checkShortcuts = async (page) => {
    // Playwright's Meta maps to Command on macOS and the Windows key on Windows.
    for (const chord of ['Shift', 'Meta+Shift+4', 'Meta+Shift+s', 'PrintScreen']) {
      await page.keyboard.press(chord);
      assert.equal(await outline(page), 'none');
    }
  };
  await overview.click();
  await checkShortcuts(manager);
  await manager.keyboard.press('Tab');
  assert.equal(await outline(manager), 'solid');
  await overview.click();
  assert.equal(await outline(manager), 'none');

  const duration = panel.getByLabel('Snooze duration');
  await duration.click();
  assert.equal(await duration.evaluate((el) => el.matches(':open')), true);
  assert.equal(await duration.evaluate((el) => getComputedStyle(el).appearance), 'base-select');
  const choices = duration.locator('option:enabled');
  await choices.last().hover();
  await capture(panel, 'panel-menu-dark');
  assert.ok(
    await choices.evaluateAll((items) =>
      items.every((item) => {
        const { top, bottom, left, right } = item.getBoundingClientRect();
        return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth;
      }),
    ),
    'Snooze menu exceeds the tray viewport',
  );
  await panel.keyboard.press('Escape');
  assert.equal(await duration.evaluate((el) => el.matches(':open')), false);
  assert.equal(await duration.inputValue(), '');
  await checkShortcuts(panel);
  await theme('light');
  await duration.click();
  await panel.keyboard.press('End');
  await panel.keyboard.press('Enter');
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
  // Observe commits rather than sleeping for a particular frame on a hidden window.
  await manager.emulateMedia({ reducedMotion: 'no-preference' });
  await manager.evaluate(() => {
    const seen = new Set();
    const observer = new MutationObserver(() => {
      if (document.querySelector('.progress,.run-fallback')) seen.add('loading');
      for (const panel of document.querySelectorAll('.check-reveal:has(.job-detail)')) {
        if (!panel.querySelector('.history')) seen.add('partial');
        if (panel.getAnimations().length)
          seen.add(panel.inert ? 'closing' : panel.closest('.recent') ? 'recent' : 'activity');
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ['inert', 'aria-hidden'],
    });
    window.finishMotionCheck = () => {
      observer.disconnect();
      return [...seen].sort();
    };
  });
  const recent = manager.locator('.recent');
  const baselineGap = await recent.locator('.mini-main:has(.bars)').evaluate(async (card) => {
    await Promise.allSettled(card.getAnimations({ subtree: true }).map((animation) => animation.finished));
    const baseline = document.createElement('span');
    baseline.style.cssText = 'display:inline-block; width:0; height:0; vertical-align:baseline';
    card.querySelector('.copy > span').append(baseline);
    const gap =
      baseline.getBoundingClientRect().bottom -
      card.querySelector('.bars rect').getBoundingClientRect().bottom;
    baseline.remove();
    return gap;
  });
  assert.ok(Math.abs(baselineGap) < 1, 'Bar chart does not align with caption: ' + baselineGap);
  const edges = await recent.locator('.bars, .steps.failed').evaluateAll((glyphs) =>
    Promise.all(
      glyphs.map(async (glyph) => {
        await Promise.allSettled(
          glyph.getAnimations({ subtree: true }).map((animation) => animation.finished),
        );
        const marks = glyph.querySelectorAll('rect, circle');
        const left = glyph.getBoundingClientRect().left;
        return [
          marks[0].getBoundingClientRect().left - left,
          marks[marks.length - 1].getBoundingClientRect().right - left,
        ];
      }),
    ),
  );
  assert.equal(edges.length, 2);
  assert.ok(
    edges[0].every((x, i) => Math.abs(x - edges[1][i]) < 0.5),
    'Bar and line edges differ: ' + edges,
  );
  assert.match(
    await recent.locator('.bars title').textContent(),
    /queue .* execution, oldest first.*\(this run\)$/s,
  );
  assert.match(await recent.locator('.branch title').textContent(), /Passed on retry · 2 attempts/);
  assert.match(
    await recent.locator('.steps.failed title').textContent(),
    /Submitted → Queued → Running → Result/,
  );
  await manager.getByRole('button', { name: /fixture.fail/ }).click();
  await manager.getByText('Fixture failed as requested').waitFor();
  await capture(manager, 'manager-result');
  const panelBox = await manager.locator('.recent .check-reveal').elementHandle();
  await manager.getByRole('button', { name: /sync.recovery/ }).click();
  await manager.getByText(/Attempt 2 ·/).waitFor();
  await manager.getByRole('button', { name: /core.notes/ }).click();
  await manager.getByRole('button', { name: /fixture.fail/ }).click();
  await manager.getByText('Fixture failed as requested').waitFor();
  assert.ok(await panelBox.evaluate((el) => el.isConnected), 'Switching checks removed the shared panel');
  await panelBox.dispose();
  await manager.locator('nav').getByRole('button', { name: 'Activity', exact: true }).click();
  await manager.locator('.run-card.expanded .lane').first().waitFor();
  assert.equal(await manager.locator('.lane-chart button').count(), 5);
  await capture(manager, 'activity-light');
  await theme('dark');
  await capture(manager, 'activity-dark');
  // The automation window is hidden. Exercise a foreground chart without focusing it.
  const motion = await manager.evaluate(async () => {
    const chart = document.querySelector('.lane-chart');
    const active = (hidden) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const target = chart.querySelector('.lane.failed .lane-period');
    const wire = chart.querySelector('.wire.failed:not(.return)');
    const origin = chart.querySelector('.wire.pending');
    const waiting = chart.querySelector('.lane.pending .lane-period');
    const tip = (path) => path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM());
    const xs = new Set();
    let error = 0;
    active(false);
    for (let i = 0; i < 12; i++) {
      await new Promise(requestAnimationFrame);
      const bar = target.getBoundingClientRect();
      xs.add(bar.x);
      const dot = tip(wire);
      error = Math.max(
        error,
        Math.abs(dot.x - bar.x),
        Math.abs(dot.y - (bar.y + bar.height / 2)),
        Math.abs(tip(origin).x - waiting.getBoundingClientRect().x),
      );
    }
    active(true);
    const paused = !chart.style.getPropertyValue('--clock');
    active(false);
    return { positions: xs.size, error, paused };
  });
  assert.ok(motion.positions >= 6 && motion.error < 0.1 && motion.paused, JSON.stringify(motion));
  await manager.emulateMedia({ reducedMotion: 'reduce' });
  const paused = () =>
    manager.waitForFunction(() => !document.querySelector('.lane-chart').style.getPropertyValue('--clock'));
  await paused();
  await manager.emulateMedia({ reducedMotion: 'no-preference' });
  await manager.waitForFunction(
    () => !!document.querySelector('.lane-chart').style.getPropertyValue('--clock'),
  );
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
  await paused();
  await manager.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await capture(manager, 'activity-compact');
  await manager.getByRole('button', { name: /Snapshot checks/ }).press('Space');
  await manager.locator('.lane-chart button.failed').click();
  await manager.getByText('Fixture failed as requested').waitFor();
  const expanded = manager.locator('.job-block.open');
  // A rotating chevron has a wider bounding box partway through its transition.
  await expanded.locator('.job > svg:last-child').evaluate(async (icon) => {
    await Promise.allSettled(icon.getAnimations().map((a) => a.finished));
  });
  const gutter = await expanded.evaluate((row) => {
    const bounds = (selector) => row.querySelector(selector).getBoundingClientRect();
    const inset = bounds('.job-detail');
    const card = row.closest('.checks').getBoundingClientRect();
    return [
      inset.left - bounds('.job > svg:first-child').left,
      inset.right - bounds('.job > svg:last-child').right,
      inset.left - card.left - (card.right - inset.right),
    ];
  });
  assert.ok(
    gutter.every((diff) => Math.abs(diff) <= 1),
    'Uneven job detail gutters: ' + gutter,
  );
  const details = manager.getByRole('button', { name: 'Job details' });
  assert.equal(await details.getAttribute('aria-expanded'), 'false');
  const copySnapshot = manager.getByRole('button', { name: 'Copy snapshot ID' });
  assert.equal(await copySnapshot.count(), 0);
  await details.press('Space');
  assert.equal(await details.getAttribute('aria-expanded'), 'true');
  await copySnapshot.waitFor();
  await details.evaluate((button) => button.blur());
  await expanded.evaluate((row) => row.scrollIntoView({ block: 'center' }));
  await capture(manager, 'job-details-dark');
  await theme('light');
  await capture(manager, 'job-details-light');
  // Check the exact copy value without overwriting the user's system clipboard.
  await manager.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (value) => {
        window.copiedId = value;
      },
    });
  });
  const value = await expanded.locator('dd code').nth(1).textContent();
  await copySnapshot.click();
  await manager.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  assert.equal(await manager.evaluate(() => window.copiedId), value);
  await manager.evaluate(() => {
    delete navigator.clipboard.writeText;
    delete window.copiedId;
  });
  await manager.emulateMedia({ reducedMotion: 'reduce' });
  await details.press('Enter');
  assert.equal(await details.getAttribute('aria-expanded'), 'false');
  await details.evaluate((button) => button.blur());
  assert.equal(await expanded.locator('.disclosure-content').evaluate((el) => el.clientHeight), 0);
  await manager.emulateMedia({ reducedMotion: 'no-preference' });
  await capture(manager, 'job-summary-light');
  await manager.keyboard.press('Escape');
  await manager.locator('.job-detail').waitFor({ state: 'detached' });
  await manager.locator('button.job').nth(5).click();
  await manager.locator('.job-block.open .history').waitFor();
  await manager.waitForFunction(
    () => document.querySelectorAll('.lane-chart button').length === 1,
    undefined,
    {
      polling: 50,
    },
  );
  assert.deepEqual(await manager.evaluate(() => window.finishMotionCheck()), [
    'activity',
    'closing',
    'recent',
  ]);
  await manager.emulateMedia({ reducedMotion: 'reduce' });
  await manager.keyboard.press('Escape');
  assert.equal(await manager.locator('.job-detail').count(), 0);
  await manager.emulateMedia({ reducedMotion: 'no-preference' });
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
  const aligned = await manager.locator('.settings-grid').evaluate((grid) => {
    const bounds = (selector) => grid.querySelector(selector).getBoundingClientRect();
    return [
      bounds('.device-settings').top - bounds('.capacity-settings').top,
      bounds('.source-settings').bottom - bounds('.capacity-settings').bottom,
      bounds('.source-settings > button').bottom - bounds('.capacity-settings > button').bottom,
    ];
  });
  assert.ok(
    aligned.every((diff) => Math.abs(diff) <= 1),
    'Uneven settings cards: ' + aligned,
  );
  await theme('dark');
  await capture(manager, 'settings-dark');
  await manager.getByRole('button', { name: 'Save limits' }).click();
  const feedback = manager.locator('.outcome[role="status"]');
  await feedback.getByText('Limits saved').waitFor();
  await capture(manager, 'notification-dark');
  const insets = await feedback.evaluate((card) => {
    const bounds = card.getBoundingClientRect();
    return [bounds.top, innerWidth - bounds.right];
  });
  assert.deepEqual(insets, [22, 22], 'Notification hugs the top right');
  await feedback.getByRole('button', { name: 'Dismiss Limits saved' }).click();
  await feedback.waitFor({ state: 'detached' });
  const display = (name, pressed) => manager.getByRole('button', { name, exact: true, pressed });
  await display('Hybrid', true).waitFor();
  await display('Status line', false).click();
  await display('Status line', true).waitFor();
  // Discard the renderer and read the saved device setting on a fresh Overview.
  await manager.reload();
  audited.delete(manager);
  await recent.locator('.steps').first().waitFor();
  assert.equal(await recent.locator('.steps').count(), 4);
  assert.equal(await recent.locator('.bars,.branch').count(), 0);
  await capture(manager, 'all-status-lines');
  await manager.locator('nav').getByRole('button', { name: 'Settings' }).click();
  await display('Status line', true).waitFor();
  await display('Hybrid', false).click();
  await display('Hybrid', true).waitFor();
  await manager.locator('nav').getByRole('button', { name: 'Overview', exact: true }).click();
  await recent.locator('.bars').waitFor();
  await recent.locator('.branch').waitFor();
  await manager.locator('nav').getByRole('button', { name: 'Settings' }).click();
  await manager.getByRole('button', { name: 'Remove project' }).click();
  const dialog = manager.getByRole('dialog', { name: 'Remove Project Atlas from Ziportal?' });
  await dialog.waitFor();
  await capture(manager, 'remove-project-dark');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await theme('light');
  await manager.getByRole('button', { name: 'Overview', exact: true }).click();
  const projects = manager.getByLabel('Active project');
  await projects.click();
  await manager.keyboard.press('d');
  assert.equal(await outline(manager), 'solid');
  await manager.keyboard.press('Enter');
  await manager.getByRole('heading', { name: longProject.name }).waitFor();
  assert.equal(await projects.inputValue(), longProject.id);
  assert.equal(await projects.locator('selectedcontent').textContent(), longProject.name);
  await manager.locator('nav').getByRole('button', { name: 'Test rules' }).click();
  const mapping = manager.locator('.line').filter({ hasText: denseMapping.id });
  const checkMapping = async (name, minShare) => {
    await capture(manager, name);
    const pathShare = await mapping.evaluate(
      (row) => row.querySelector('small').clientWidth / row.clientWidth,
    );
    assert.ok(pathShare >= minShare, 'Suite IDs squeezed the mapping paths to ' + pathShare);
    assert.deepEqual(await mapping.locator('small').allTextContents(), denseMapping.paths);
    assert.deepEqual(await mapping.getByRole('listitem').allTextContents(), denseMapping.checks);
  };
  await checkMapping('active-mappings', 0.4);
  await application.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows())
      if (!win.webContents.getURL().includes('panel=1')) win.webContents.setZoomFactor(1.25);
  });
  await manager.waitForFunction(() => devicePixelRatio >= 1.25, undefined, { polling: 50 });
  await manager.waitForFunction(() => innerWidth <= 840, undefined, { polling: 50 });
  await checkMapping('active-mappings-enlarged', 0.95);
  await overview.click();
  await capture(manager, 'manager-enlarged');
  await manager.locator('nav').getByRole('button', { name: 'Settings' }).click();
  await capture(manager, 'settings-enlarged');
  await manager.getByRole('button', { name: 'Remove project' }).click();
  await capture(manager, 'remove-long-enlarged');
  await manager.keyboard.press('Escape');
  await panel.getByLabel('Active project').selectOption(longProject.id);
  const setup = panel.getByRole('button', { name: 'Set up preview' });
  await setup.waitFor();
  assert.equal(await panel.locator('.preview-heading,.preview-hint').count(), 0);
  assert.equal(await panel.getByRole('button', { name: 'Start preview' }).count(), 0);
  await capture(panel, 'panel-long');
  await setup.click();
  const review = manager.getByRole('dialog', { name: 'Preview setup' });
  await review.waitFor();
  await capture(manager, 'setup-from-tray-enlarged');
  await review.getByRole('button', { name: 'Cancel' }).click();
  // Capture calls to the native tray while both automation windows are hidden.
  await application.evaluate(({ Tray }) => {
    const calls = (globalThis.queueCalls = {});
    for (const method of ['setTitle', 'setImage', 'setToolTip']) {
      const original = Tray.prototype[method];
      Tray.prototype[method] = function (...args) {
        const result = original.apply(this, args);
        if (method === 'setTitle') calls.title = this.getTitle();
        if (method === 'setToolTip') calls.tip = args[0];
        if (method === 'setImage') calls.size = args[0].getSize();
        return result;
      };
    }
  });
  const readTray = () => application.evaluate(() => globalThis.queueCalls);
  const refreshQueue = async (count) => {
    const deadline = Date.now() + 13000;
    do {
      await panel.evaluate(() => window.dispatchEvent(new Event('focus')));
      await panel.waitForTimeout(160);
      const calls = await readTray();
      if (
        count
          ? calls.tip?.includes(count + ' pending') &&
            (await panel.getByText(count + ' pending on this device').isVisible())
          : calls.tip === 'Ziportal' && !(await panel.locator('.device-queue').count())
      )
        return calls;
    } while (Date.now() < deadline);
    throw new Error('Tray failed to refresh ' + JSON.stringify(await readTray()));
  };
  const fixture = new Portal(home);
  try {
    assert.equal(await panel.locator('.device-queue').count(), 0, 'other device is excluded');
    setWorkerSettings(fixture.state.db, { memoryMb: 1024 });
    const env = { ...hostEnvironment(), desktop: true, capacity: { cpu: 8, memoryMb: 4096 } };
    for (const projectId of [p.id, longProject.id, longProject.id]) {
      fixture.queue.submit({
        projectId,
        checkId: 'fixture.pass',
        snapshotId: 'queue-demo',
        target: { platform: env.platform },
        resources: { cpu: 1, memoryMb: 2048 },
      });
    }
    const held = await refreshQueue(3);
    assert.match(held.tip, /Memory.*2 GiB.*available/);
    if (process.platform === 'darwin') assert.equal(held.title, '3 RAM');
    if (process.platform === 'win32') assert.equal(held.size.width, 32);
    await panel.getByLabel('Active project').selectOption(p.id);
    await theme('dark');
    await capture(panel, 'tray-memory-dark');
    await theme('light');
    await capture(panel, 'tray-memory-light');
    assert.equal(await activityHere.innerText(), 'Idle', 'Held jobs should not count as running here');
    assert.match(await panel.locator('.queue-reasons').innerText(), /2 GiB/);
    assert.equal(await panel.getByText('Ready for checks').count(), 0);
    const spare = fixture.local([p.id, longProject.id], 'spare');
    for (let i = 0; i < 3; i++) {
      const task = await spare.claim(env);
      assert.ok(task);
      await spare.complete(task, { status: 'passed', summary: 'Completed on another device' });
    }
    const clear = await refreshQueue(0);
    if (process.platform === 'darwin') assert.equal(clear.title, '');
    await manager.evaluate(() => window.dispatchEvent(new Event('focus')));
    await manager.getByRole('heading', { name: p.name }).waitFor();
    await checkOutcomes([manager, panel], fixture, spare, env);
  } finally {
    fixture.close();
  }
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

async function checkOutcomes(pages, fixture, worker, env) {
  const both = (fn) => Promise.all(pages.map(fn));
  const cleared = () => both((page) => page.locator('.outcome').waitFor({ state: 'detached' }));
  const dismiss = async () => {
    await both((page) => page.locator('.outcome .dismiss').click());
    await cleared();
  };
  const complete = async (status) => {
    fixture.queue.submit({
      projectId: p.id,
      checkId: 'fixture.pass',
      snapshotId: 'notification',
      target: { platform: env.platform, workerId: worker.workerId },
    });
    const lease = await worker.claim(env);
    assert.ok(lease);
    await worker.complete(lease, { status, summary: 'Notification check' });
    await both(async (page) => {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page
        .locator('.outcome')
        .getByText('Check ' + status)
        .waitFor();
    });
  };
  await cleared();
  const panel = pages[1];
  const panelGeometry = () =>
    panel.evaluate(() => [
      innerHeight,
      document.querySelector('.compact').getBoundingClientRect().height,
      document.querySelector('.preview').getBoundingClientRect().top,
      document.querySelector('.summary').getBoundingClientRect().top,
    ]);
  const initial = await panelGeometry();
  await both(async (page) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      const seen = [];
      const observer = new MutationObserver(() => {
        const card = document.querySelector('.outcome[inert]');
        if (!card) return;
        const end = (node) => node.getAnimations()[0]?.effect.getKeyframes().at(-1);
        seen.push([end(card)?.opacity, end(card.parentElement)?.height === '0px']);
      });
      observer.observe(document.querySelector('.outcome-slot'), {
        subtree: true,
        attributeFilter: ['inert'],
      });
      window.finishOutcomes = () => {
        observer.disconnect();
        return seen;
      };
    });
  });
  await complete('passed');
  assert.deepEqual(await panelGeometry(), initial);
  await panel.screenshot({ path: join(shots, 'tray-outcome.png'), animations: 'disabled' });
  await complete('failed'); // Replace the previous notification.
  assert.deepEqual(await panelGeometry(), initial);
  await dismiss();
  assert.deepEqual(await panelGeometry(), initial);
  await complete('passed');
  await cleared(); // Timeout.
  assert.deepEqual(await panelGeometry(), initial);
  await both((page) => page.emulateMedia({ reducedMotion: 'reduce' }));
  await complete('failed');
  await dismiss();
  await both(async (page) => {
    const events = await page.evaluate(() => window.finishOutcomes());
    assert.deepEqual(events, [
      ['0', false],
      ['0', false],
      ['0', false],
    ]);
  });
}
