const { app, BrowserWindow, session } = require('electron');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const markRunning = require('./running.cjs');

// An optional, standalone development shell. Ziportal previews load only renderer/.
let release;
async function launch() {
  release = markRunning();
  app.once('will-quit', release);
  app.on('window-all-closed', () => app.quit());
  const profile = process.env.ZIPORTAL_PROFILE_PATH || join(app.getPath('appData'), 'Atlas Example');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const window = new BrowserWindow({
    width: 1060,
    height: 740,
    minWidth: 360,
    minHeight: 420,
    title: 'Atlas',
    backgroundColor: '#f9f8f4',
    autoHideMenuBar: true,
    show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  await window.loadFile(join(__dirname, 'renderer', 'index.html'));
  window.show();
}

launch().catch((error) => {
  release?.();
  console.error(error.message);
  app.exit(1);
});
