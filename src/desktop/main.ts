import { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, Tray, type Rectangle } from 'electron';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { defaultHome } from '../app/state.js';
import { Controller } from './controller.js';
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
let tray: Tray;
let panel: BrowserWindow;
let manager: BrowserWindow;
let controller: Controller;
let quitting = false;
let closing = false;
let contentHeight = 486;

function createWindow(compact: boolean) {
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
    if (!quitting) {
      event.preventDefault();
      window.hide();
    }
  });
  if (compact)
    window.on('blur', () => {
      if (!hidden && !quitting) window.hide();
    });
  return window;
}

function fitPanel() {
  const iconBounds = tray.getBounds();
  const cursor = screen.getCursorScreenPoint();
  const anchor: Rectangle =
    iconBounds.width || iconBounds.height ? iconBounds : { ...cursor, width: 1, height: 1 };
  const area = screen.getDisplayMatching(anchor).workArea;
  const height = Math.ceil(contentHeight * panel.webContents.getZoomFactor());
  panel.setBounds(panelBounds(anchor, area, panel.getBounds().width, height), false);
}

function quick() {
  if (panel.isVisible()) {
    panel.hide();
    return;
  }
  fitPanel();
  panel.show();
  panel.focus();
}

function manage(page: Page = 'overview') {
  panel.hide();
  manager.webContents.send('page', page);
  if (hidden) return;
  if (manager.isMinimized()) manager.restore();
  manager.show();
  manager.focus();
}

async function launch() {
  if (darwin) app.dock?.hide();
  controller = new Controller(
    { manage, closePanel: () => panel.hide(), quit: () => setImmediate(() => app.quit()) },
    hidden,
  );
  await controller.start();
  manager = createWindow(false);
  panel = createWindow(true);
  ipcMain.on('ziportal:fit', (event, height: unknown) => {
    if (
      event.sender !== panel.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height <= 0
    )
      return;
    contentHeight = Math.min(2000, height);
    fitPanel();
  });
  ipcMain.handle('ziportal', async (event, action: Action, projectId?: string) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (
      (owner !== manager && owner !== panel) ||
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
  tray = new Tray(darwin ? image : image.resize({ width: 32, height: 32 }));
  tray.setToolTip('Ziportal');
  tray.on('click', quick);
  tray.on('right-click', () =>
    tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Ziportal', click: () => manage() },
        { label: 'Quick controls', click: quick },
        { type: 'separator' },
        { role: 'quit' },
      ]),
    ),
  );
  const edit: Electron.MenuItemConstructorOptions = { role: 'editMenu' };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(darwin ? [{ role: 'appMenu' as const }] : []),
      edit,
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]),
  );
  await Promise.all([manager.loadFile(renderer), panel.loadFile(renderer, { query: { panel: '1' } })]);
  if (!hidden && !process.argv.includes('--tray')) manage();
  app.on('activate', () => manage());
  app.on('second-instance', () => manage());
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting || !controller) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void controller.close().finally(() => {
      quitting = true;
      tray?.destroy();
      app.quit();
    });
  });
  app
    .whenReady()
    .then(launch)
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
