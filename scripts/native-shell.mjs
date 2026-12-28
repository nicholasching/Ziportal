// Electron waits for this ESM entry and the project's imports before emitting ready.
import { app, BrowserWindow } from 'electron';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let ready = false;
let stopping = false;
const renderer = process.env.ELECTRON_RENDERER_URL;

function fail(stage) {
  if (stopping) return;
  stopping = true;
  if (process.connected) process.send({ kind: 'error', stage }, () => app.exit(1));
  else app.exit(1);
}

process.once('disconnect', () => app.exit(0));
if (!process.connected) app.exit(1);
process.on('uncaughtException', () => fail('launch'));
process.on('unhandledRejection', () => fail('launch'));
const [start] = await once(process, 'message');
process.on('message', (msg) => {
  if (msg?.kind === 'stop') {
    stopping = true;
    app.quit();
  }
  if (msg?.kind === 'focus') {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

try {
  const root = process.cwd();
  const { name, productName, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  app.setAppPath(root);
  if (name || productName) app.setName(productName || name);
  if (version) app.setVersion(version);
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  mkdirSync(join(profile, 'Crashpad'), { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setPath('crashDumps', join(profile, 'Crashpad'));
  app.setAppLogsPath(join(profile, 'logs'));

  app.on('browser-window-created', (_event, win) => {
    const contents = win.webContents;
    win.once('closed', () => {
      if (ready && !stopping && !BrowserWindow.getAllWindows().length && process.connected)
        process.send({ kind: 'closed' });
    });
    contents.on('did-fail-load', (_event, code, _text, _url, mainFrame) => {
      if (!ready && mainFrame && code !== -3) fail('window');
    });
    contents.on('render-process-gone', () => fail('window'));
    contents.on('did-finish-load', () => {
      const url = contents.getURL();
      if (ready || stopping || !url || /^(?:about:blank|chrome-error:)/.test(url)) return;
      if (renderer && !url.startsWith(renderer + '/')) return;
      ready = true;
      process.send({ kind: 'did-finish-load' });
    });
  });
  await import(pathToFileURL(start.main).href);
} catch {
  fail('launch');
}
