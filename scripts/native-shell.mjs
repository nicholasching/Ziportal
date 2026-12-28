// Electron waits for this ESM entry and the project's imports before emitting ready.
import { app, BrowserWindow, screen, session } from 'electron';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let ready = false;
let stopping = false;
const renderer = process.env.ELECTRON_RENDERER_URL;
const presented = new Set();

// A loaded renderer can be an intentionally hidden helper. Only remember windows
// the app itself presented, so a later focus request cannot expose a helper.
function onScreen(win) {
  const { x, y, width, height } = win.getBounds();
  return screen
    .getAllDisplays()
    .some(
      ({ workArea: area }) =>
        x < area.x + area.width && x + width > area.x && y < area.y + area.height && y + height > area.y,
    );
}

function authenticate(key) {
  const socket = renderer.replace(/^http:/, 'ws:');
  session.defaultSession.webRequest.onBeforeSendHeaders((details, done) => {
    const { requestHeaders, url } = details;
    // Recheck each redirect as well. Never carry a proxy key into another origin.
    for (const header of Object.keys(requestHeaders)) {
      if (header.toLowerCase() === 'x-ziportal-local') delete requestHeaders[header];
    }
    if (url.startsWith(renderer + '/') || url.startsWith(socket + '/')) {
      requestHeaders['X-Ziportal-Local'] = key;
    }
    done({ requestHeaders });
  });
}

// Extra protection against accidental browser traffic in a disposable profile.
// A native application controls its own sessions. OS enforcement is a separate decision.
function disposableRenderer() {
  const current = session.defaultSession;
  const socket = renderer?.replace(/^http:/, 'ws:');
  current.setPermissionCheckHandler(() => false);
  current.setPermissionRequestHandler((_web, _permission, done) => done(false));
  current.on('will-download', (event) => event.preventDefault());
  current.webRequest.onBeforeRequest(({ url }, done) => {
    const network = /^(?:https?|wss?|ftp):/i.test(url);
    const preview = renderer && (url.startsWith(renderer + '/') || url.startsWith(socket + '/'));
    done({ cancel: network && !preview });
  });
}

function fail(stage) {
  if (stopping) return;
  stopping = true;
  if (process.connected) process.send({ kind: 'error', stage }, () => app.exit(1));
  else app.exit(1);
}

process.once('disconnect', () => app.quit());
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
    const win = presented.values().next().value;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    if (!onScreen(win)) win.center();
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
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  if (start.externalProfile) {
    if (!app.requestSingleInstanceLock()) throw new Error();
  } else {
    mkdirSync(join(profile, 'Crashpad'), { recursive: true });
    app.setPath('crashDumps', join(profile, 'Crashpad'));
    app.setAppLogsPath(join(profile, 'logs'));
  }
  if (process.env.ZIPORTAL_PROFILE === 'sandbox') {
    if (app.isReady()) disposableRenderer();
    else app.prependOnceListener('ready', disposableRenderer);
  }
  if (start.rendererKey) {
    if (app.isReady()) authenticate(start.rendererKey);
    else app.prependOnceListener('ready', () => authenticate(start.rendererKey));
  }

  app.on('browser-window-created', (_event, win) => {
    const contents = win.webContents;
    let retry;
    win.once('closed', () => {
      clearTimeout(retry);
      presented.delete(win);
      if (ready && !stopping && !BrowserWindow.getAllWindows().length && process.connected)
        process.send({ kind: 'closed' });
    });
    contents.on('did-fail-load', (_event, code, _text, _url, mainFrame) => {
      if (!ready && mainFrame && code !== -3) fail('window');
    });
    contents.on('did-navigate', (_event, url, status) => {
      // An HTTP error page can still emit did-finish-load.
      if (renderer && url.startsWith(renderer + '/') && status >= 400) fail('window');
    });
    contents.on('render-process-gone', () => fail('window'));
    // The app may show before or after loading. A blank, hidden, minimized or
    // off-screen window is not a usable preview in either order.
    let loaded = false;
    function checkWindow() {
      clearTimeout(retry);
      if (!loaded || stopping || win.isDestroyed() || presented.has(win)) return;
      const url = contents.getURL();
      if (!url || /^(?:about:blank|chrome-error:)/.test(url)) return;
      if (renderer && !url.startsWith(renderer + '/')) return;
      if (!win.isVisible() || win.isMinimized() || !onScreen(win)) return;
      if (win.getOpacity() === 0) {
        // A fade-in can finish without another show event. Only retry during startup.
        if (!ready) retry = setTimeout(checkWindow, 150);
        return;
      }
      presented.add(win);
      if (ready) return;
      ready = true;
      process.send({ kind: 'window-ready' });
    }
    contents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) loaded = false;
    });
    contents.on('did-finish-load', () => {
      loaded = true;
      checkWindow();
    });
    win.on('show', checkWindow);
    win.on('restore', checkWindow);
    win.on('move', checkWindow);
  });
  await import(pathToFileURL(start.main).href);
} catch {
  fail('launch');
}
