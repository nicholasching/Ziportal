// A real desktop, local CLI, launcher and disposable Electron project. No network or package installation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { Portal } from '../dist/src/app/portal.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'zp-native-ui-')));
const home = join(root, 'home');
const source = join(root, 'sample');
const shots = resolve(process.env.ZIPORTAL_SCREENSHOTS || 'out/desktop');
const cli = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, ['dist/src/cli.js', '--home', home, '--json', '-p', 'Notebook', ...args], {
      encoding: 'utf8',
    }),
  );
const portal = new Portal(home);
let app;
try {
  mkdirSync(source);
  mkdirSync(shots, { recursive: true });
  cpSync('node_modules/electron', join(source, 'node_modules/electron'), {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({
      name: 'notebook',
      version: '1.0.0',
      main: 'app.cjs',
      devDependencies: { electron: '*' },
    }),
  );
  const script = `
    const {app,BrowserWindow}=require('electron');
    const {writeFileSync}=require('node:fs');
    app.whenReady().then(async ()=>{
      app.dock?.hide();
      const win=new BrowserWindow({show:false,width:280,height:140});
      if(app.getPath('userData')!==process.env.ZIPORTAL_PROFILE_PATH)throw new Error();
      writeFileSync(require('node:path').join(app.getPath('userData'),'proof'),'ok');
      await win.loadURL('data:text/html,<h1>Hello</h1>');
      win.showInactive();
    });`;
  writeFileSync(join(source, 'app.cjs'), script);
  const project = portal.add(source, 'Notebook');
  assert.equal(cli('preview-check').ready, false);
  assert.equal(cli('preview-setup', '--adapter', 'electron').requiresReview, true);
  assert.equal(cli('preview-check').active, 'web');
  const env = {
    ...process.env,
    ZIPORTAL_HOME: home,
    ZIPORTAL_DESKTOP_TEST: '1',
    ZIPORTAL_NODE: process.execPath,
  };
  delete env.CODEX_THREAD_ID;
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({
    args: process.env.ZIPORTAL_EXECUTABLE ? [] : ['.'],
    env,
    executablePath: process.env.ZIPORTAL_EXECUTABLE,
  });
  const manager = () =>
    app.windows().find((w) => w.url().startsWith('file:') && !w.url().includes('panel=1'));
  for (let i = 0; i < 150 && !manager(); i++) await delay(100);
  const page = manager();
  page.setDefaultTimeout(14000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await button('Review setup').click();
  const modal = page.getByRole('dialog', { name: 'Preview setup' });
  assert.ok((await modal.innerText()).includes('app.cjs'));
  await page.screenshot({ path: join(shots, 'native-setup.png'), animations: 'disabled' });
  const isolation = modal.getByLabel('Require OS isolation for Sandbox');
  await isolation.check();
  const box = await modal.boundingBox();
  assert.ok(box.width >= 500 && box.height < (await page.evaluate(() => innerHeight)));
  await page.mouse.move(box.x + 15, box.y + 15);
  await page.mouse.down();
  await page.mouse.move(box.x - 12, box.y + 15);
  await page.mouse.up();
  assert.ok(await isolation.isChecked(), 'Dragging out of setup preserves the form');
  await page.mouse.click(box.x - 12, box.y + 15);
  await modal.waitFor({ state: 'hidden' });
  assert.equal(cli('preview-check').active, 'web');
  await button('Review setup').click();
  assert.equal(await isolation.isChecked(), false, 'A backdrop click discards edits');
  await modal.getByRole('combobox').click();
  await modal.getByRole('option', { name: 'Web' }).click();
  assert.ok(await button('Use web viewer').isVisible(), 'Selecting an adapter keeps setup open');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  await button('Review setup').click();
  await page.setViewportSize({ width: 800, height: 520 });
  await modal.getByText(/Default profile/).click();
  assert.ok(
    await button('Cancel').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight),
    'Actions stay visible with the profile expanded in a short window',
  );
  await button('Cancel').click();
  await modal.waitFor({ state: 'hidden' });
  await button('Review setup').click();
  await button('Enable native preview').click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(cli('preview-check').active, 'electron');
  await button('Sandbox').click();
  await button('Start preview').click();
  try {
    await button('Stop preview').waitFor();
  } catch (e) {
    console.error(await page.locator('body').innerText());
    throw e;
  }
  const [window] = portal.previews.active(project.id);
  assert.equal(window.profile, 'sandbox');
  assert.ok(existsSync(join(window.profilePath, 'native/proof')));
  await button('Stop preview').click();
  await button('Start preview').waitFor();
  assert.equal(existsSync(window.profilePath), false);
  writeFileSync(join(source, 'app.cjs'), script + '\n// Changed entry');
  await button('Set up').waitFor();
  assert.match(await button('Start preview').getAttribute('title'), /Launch configuration changed/);
  assert.equal(await page.getByText(/Launch configuration changed/).isVisible(), false);
  assert.equal(await button('Start preview').isDisabled(), true);
  assert.equal(cli('preview-check').ready, false);
  console.log(
    'Native review, CLI suggestion, actual desktop launch, sandbox cleanup and review after drift passed.',
  );
} finally {
  await app?.close();
  portal.close();
  rmSync(root, { force: true, recursive: true, maxRetries: 4 });
}
