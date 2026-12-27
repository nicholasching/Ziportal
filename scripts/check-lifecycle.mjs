import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = mkdtempSync(join(tmpdir(), 'ziportal-lifecycle-'));
const env = { ...process.env, ZIPORTAL_HOME: home, ZIPORTAL_DESKTOP_TEST: '1' };
delete env.CODEX_THREAD_ID;
delete env.ELECTRON_RUN_AS_NODE;
const executablePath = process.env.ZIPORTAL_EXECUTABLE;
const args = executablePath ? [] : ['.'];
const overview = 'Connect your first project';

async function expectExit(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const result = await Promise.race([once(child, 'exit'), delay(10000, null, { ref: false })]);
    if (!result) {
      child.kill('SIGKILL');
      throw new Error('Ziportal still running 10 seconds after quit');
    }
  }
  assert.equal(child.exitCode, 0, 'Expected a normal process exit');
}

async function duplicate(primary) {
  const second = spawn(primary.spawnfile, args, { env, stdio: 'ignore', windowsHide: true });
  await expectExit(second);
  assert.equal(primary.exitCode, null, 'The first instance should stay alive');
}

async function surface(application, panel = false, heading = overview) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const page = application
      .windows()
      .find((w) => w.url().startsWith('file:') && w.url().includes('panel=1') === panel);
    if (page) {
      page.setDefaultTimeout(8000);
      await (
        panel ? page.getByTitle('Quit Ziportal') : page.getByRole('heading', { name: heading, exact: true })
      ).waitFor();
      return page;
    }
    await delay(40);
  }
  throw new Error('Missing ' + (panel ? 'quick controls' : 'manager'));
}

async function run(check, expectRelaunch = false) {
  const application = await electron.launch({ executablePath, args, env, timeout: 25000 });
  const child = application.process();
  let diagnostics = '';
  child.stderr.on('data', (data) => {
    diagnostics += data;
  });
  try {
    const manager = await surface(application);
    const panel = await surface(application, true);
    await application.evaluate(({ app, dialog }) => {
      // Never leave a detached copy or blocking error dialog behind in a failed test.
      app.relaunch = () => process.stderr.write('TEST:relaunch\n');
      dialog.showErrorBox = (title, message) =>
        process.stderr.write('TEST:error ' + title + ' ' + message + '\n');
      process.on('uncaughtExceptionMonitor', (error) =>
        process.stderr.write('TEST:error ' + error.stack + '\n'),
      );
      process.on('unhandledRejection', (reason) => process.stderr.write('TEST:error ' + reason + '\n'));
    });
    await check({ application, child, manager, panel });
    // Playwright's application.close() could mask a stuck native quit.
    await expectExit(child);
    assert.doesNotMatch(diagnostics, /TEST:error|Object has been destroyed|database is not open/i);
    assert.equal(diagnostics.match(/TEST:relaunch/g)?.length ?? 0, expectRelaunch ? 1 : 0);
    if (expectRelaunch) assert.match(diagnostics, /TEST:drained[\s\S]*TEST:relaunch/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  }
}

try {
  await run(async ({ application, child, manager, panel }) => {
    await panel.getByTitle('Open settings').click();
    await surface(application, false, 'Settings');
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('panel=1'));
      window.close();
      if (window.isDestroyed()) throw new Error('Closing the manager should keep the tray alive');
    });
    await duplicate(child);
    assert.equal(await surface(application), manager);
    await panel.getByTitle('Quit Ziportal').click({ noWaitAfter: true });
  });

  // Reusing the same home also proves that Quit released the single-instance lock.
  await run(async ({ application, panel }) => {
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((w) => !w.webContents.getURL().includes('panel=1'))
        .destroy();
    });
    await panel.getByTitle('Open settings').click();
    await surface(application, false, 'Settings');
    assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 2);
    await panel.getByTitle('Quit Ziportal').click({ noWaitAfter: true });
  });

  await run(async ({ application, child, manager, panel }) => {
    await panel.getByTitle('Open settings').click();
    await surface(application, false, 'Settings');
    await application.evaluate(({ app, BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((w) => w.webContents.getURL().includes('panel=1'))
        .destroy();
      app.emit('second-instance', {}, [], process.cwd(), {});
    });
    assert.equal(await surface(application), manager);
    await application.evaluate(({ app, BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
      app.emit('activate', {}, false);
      app.emit('second-instance', {}, [], process.cwd(), {});
      app.emit('activate', {}, false);
    });
    if (!manager.isClosed()) await manager.waitForEvent('close');
    const replacement = await surface(application);
    assert.notEqual(replacement, manager);
    assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
    await replacement.getByRole('button', { name: 'Settings', exact: true }).click();
    await surface(application, false, 'Settings');
    await duplicate(child);
    assert.equal(await surface(application), replacement);
    await application.evaluate(({ app, dialog }) => {
      // Quit with an admitted IPC call still waiting on a native dialog.
      dialog.showOpenDialog = async () => {
        setImmediate(() => app.quit());
        await new Promise((resolve) => setTimeout(resolve, 200));
        process.stderr.write('TEST:drained\n');
        return { canceled: true, filePaths: [] };
      };
      app.once('before-quit', () => {
        // This runs after Ziportal's cleanup has started, while the lock is still held.
        app.emit('activate', {}, false);
        app.emit('second-instance', {}, [], process.cwd(), {});
        app.emit('second-instance', {}, [], process.cwd(), {});
      });
    });
    await replacement.getByRole('button', { name: 'Add project', exact: true }).click();
  }, true);
  console.log(
    'Desktop lifecycle passed. Reopened, recovered destroyed windows, quit and reclaimed the same profile.',
  );
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
