import { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, Tray, type Rectangle } from 'electron';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { defaultHome } from '../app/state.js';
import { Controller } from './controller.js';
import { trayText } from './device-queue.js';
import { queueIcon } from './tray-icon.js';
import { panelBounds } from './layout.js';
import type { Action, Page } from './contract.js';

const hidden = process.env.ZIPORTAL_DESKTOP_TEST === '1' && !!process.env.ZIPORTAL_HOME;
const darwin = process.platform === 'darwin';
const userData = join(defaultHome(), 'shell');
mkdirSync(userData, { recursive: true, mode: 0o700 });
app.setPath('userData', userData);
app.setName('Ziportal');
const renderer = join(app.getAppPath(), 'dist', 'ui', 'index.html');
const icon = join(app.getAppPath(), 'assets', 'icon.png');
type Surface = 'manager' | 'panel';
const windows: Partial<Record<Surface, { window: BrowserWindow; loaded: Promise<void> }>> = {};
let tray: Tray;
let badgeTimer: ReturnType<typeof setInterval> | undefined;
let controller: Controller;
let starting: Promise<void>;
let ready = false;
let closing = false;
let openOnReady = !hidden && !process.argv.includes('--tray');
let reopenAfterQuit = false;
let contentHeight = 486;

function live(window: BrowserWindow | undefined): window is BrowserWindow {
  return !!window && !window.isDestroyed() && !window.webContents.isDestroyed();
}

// A native window can disappear independently of the tray or its sibling.
// Cache the load as well, so simultaneous reopen requests share one renderer.
function windowFor(name: Surface) {
  const existing = windows[name];
  if (existing && live(existing.window)) return existing;
  const compact = name === 'panel';
  const window = new BrowserWindow({
    show: false,
    width: compact ? 374 : 1040,
    height: compact ? contentHeight : 760,
    minWidth: compact ? 320 : 800,
    minHeight: compact ? 200 : 560,
    resizable: !compact,
    maximizable: !compact,
    fullscreenable: !compact,
    title: compact ? 'Ziportal quick controls' : 'Ziportal',
    icon,
    frame: !compact,
    skipTaskbar: compact,
    alwaysOnTop: compact,
    autoHideMenuBar: true,
    backgroundColor: '#f7f8fc',
    ...(darwin && !compact ? { titleBarStyle: 'hiddenInset' as const } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => {
    if (closing) return;
    event.preventDefault();
    window.hide();
  });
  window.once('closed', () => {
    if (windows[name]?.window === window) delete windows[name];
  });
  window.webContents.on('render-process-gone', () => {
    if (!closing && !window.isDestroyed()) window.destroy();
  });
  if (compact)
    window.on('blur', () => {
      if (!hidden && !closing && live(window)) window.hide();
    });
  const loaded = window.loadFile(renderer, compact ? { query: { panel: '1' } } : {}).catch((error) => {
    if (!closing && live(window)) throw error;
  });
  windows[name] = { window, loaded };
  return windows[name];
}

function present(name: Surface, show: (window: BrowserWindow) => void) {
  if (closing || !ready) return;
  const { window, loaded } = windowFor(name);
  void loaded
    .then(() => {
      if (!closing && live(window)) show(window);
    })
    .catch(fail);
}

function closePanel() {
  const panel = windows.panel?.window;
  if (!closing && live(panel)) panel.hide();
}

function fitPanel(panel: BrowserWindow) {
  if (closing || tray.isDestroyed()) return;
  const iconBounds = tray.getBounds();
  const cursor = screen.getCursorScreenPoint();
  const anchor: Rectangle =
    iconBounds.width || iconBounds.height ? iconBounds : { ...cursor, width: 1, height: 1 };
  const area = screen.getDisplayMatching(anchor).workArea;
  const height = Math.ceil(contentHeight * panel.webContents.getZoomFactor());
  panel.setBounds(panelBounds(anchor, area, panel.getBounds().width, height), false);
}

function quick() {
  present('panel', (panel) => {
    if (panel.isVisible()) return panel.hide();
    fitPanel(panel);
    panel.show();
    panel.focus();
  });
}

function manage(page: Page | 'preview-setup' = 'overview') {
  closePanel();
  present('manager', (manager) => {
    manager.webContents.send('page', page);
    if (hidden) return;
    if (manager.isMinimized()) manager.restore();
    manager.show();
    manager.focus();
  });
}

/** The tray outlives both renderers. Read the live workers, even with every window hidden. */
function trackQueue(normal: Electron.NativeImage) {
  let lastTitle = '';
  let lastTip = '';
  let lastImage = '';
  const refresh = () => {
    if (closing || tray.isDestroyed()) return;
    const queue = controller.deviceQueue;
    const { title, tooltip } = trayText(queue);
    if (darwin && lastTitle !== title) {
      tray.setTitle(title, { fontType: 'monospacedDigit' });
      lastTitle = title;
    }
    if (process.platform === 'win32') {
      const key = queue.pending ? Math.min(100, queue.pending) + '/' + queue.blocked : '';
      if (key !== lastImage) {
        const size = 32;
        tray.setImage(
          queue.pending
            ? nativeImage.createFromBitmap(queueIcon(queue.pending, queue.blocked, size), {
                width: size,
                height: size,
              })
            : normal,
        );
        lastImage = key;
      }
    }
    if (lastTip !== tooltip) {
      tray.setToolTip(tooltip);
      lastTip = tooltip;
    }
  };
  refresh();
  badgeTimer = setInterval(refresh, 1000);
}

// A native window can restart between two regular polls. Refresh open
// controls on both edges without creating windows or moving focus.
function previewChanged() {
  if (closing) return;
  for (const { window } of Object.values(windows)) {
    if (live(window) && (hidden || window.isVisible())) window.webContents.send('preview-changed');
  }
}

async function launch() {
  if (darwin) app.dock?.hide();
  controller = new Controller(
    { manage, closePanel, previewChanged, quit: () => setImmediate(() => app.quit()) },
    hidden,
  );
  starting = controller.start();
  await starting;
  if (closing) return;
  ipcMain.on('ziportal:fit', (event, height: unknown) => {
    const panel = windows.panel?.window;
    if (
      closing ||
      !live(panel) ||
      event.sender !== panel.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height <= 0
    )
      return;
    contentHeight = Math.min(2000, height);
    fitPanel(panel);
  });
  ipcMain.handle('ziportal', async (event, action: Action, projectId?: string) => {
    if (closing || event.sender.isDestroyed()) throw new Error('Ziportal is closing.');
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (
      !owner ||
      !live(owner) ||
      (owner !== windows.manager?.window && owner !== windows.panel?.window) ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url.split('?')[0] !== pathToFileURL(renderer).href
    )
      throw new Error('Invalid companion frame.');
    return controller.act(action, projectId);
  });
  const image = nativeImage.createFromPath(
    darwin ? join(app.getAppPath(), 'assets', 'trayTemplate.png') : icon,
  );
  if (darwin) image.setTemplateImage(true);
  const normal = darwin ? image : image.resize({ width: 32, height: 32 });
  tray = new Tray(normal);
  trackQueue(normal);
  tray.on('click', quick);
  tray.on('right-click', () => {
    if (closing || tray.isDestroyed()) return;
    tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Ziportal', click: () => manage() },
        { label: 'Quick controls', click: quick },
        { type: 'separator' },
        { role: 'quit' },
      ]),
    );
  });
  const edit: Electron.MenuItemConstructorOptions = { role: 'editMenu' };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(darwin ? [{ role: 'appMenu' as const }] : []),
      edit,
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]),
  );
  await Promise.all([windowFor('manager').loaded, windowFor('panel').loaded]);
  if (closing) return;
  ready = true;
  if (openOnReady) manage();
}

function fail(error: unknown) {
  console.error(error);
  void shutdown(1);
}

async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  clearInterval(badgeTimer);
  try {
    // Don't race listener startup or let a second quit close the controller twice.
    await starting?.catch(() => {});
    await controller?.close();
  } catch (error) {
    console.error(error);
    code = 1;
  } finally {
    try {
      if (tray && !tray.isDestroyed()) tray.destroy();
      // Reopen the installed app normally, without forwarding another process's arguments.
      if (reopenAfterQuit && code === 0) app.relaunch({ args: app.isPackaged ? [] : [app.getAppPath()] });
      app.releaseSingleInstanceLock();
    } finally {
      // Cleanup is complete. Do not re-enter the preventable window-close sequence.
      app.exit(code);
    }
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('window-all-closed', () => {});
  app.on('second-instance', () => {
    if (closing) reopenAfterQuit = true;
    else if (!ready) openOnReady = true;
    else manage();
  });
  app.on('activate', () => {
    if (ready && !closing) manage();
  });
  app.on('before-quit', (event) => {
    if (!controller) return;
    event.preventDefault();
    void shutdown();
  });
  app.whenReady().then(launch).catch(fail);
}
