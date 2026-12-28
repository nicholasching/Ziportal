// Synthetic checks against a real Windows host. No paired home or existing app profile.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  existsSync,
  readFileSync,
  cpSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { windowsSandbox } from '../dist/src/app/windows-sandbox.js';
import { isolationAvailable } from '../dist/src/app/isolation.js';
import { scriptRuntime } from '../dist/src/app/runner.js';
import { launchNative } from '../dist/src/desktop/native.js';

assert.equal(process.platform, 'win32');
assert.ok(isolationAvailable(), 'Expected a supported Windows process container');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ziportal windows-')));
const checkout = join(root, 'sample app');
const profilePath = join(root, 'scratch');
const secret = join(root, 'sentinel');

try {
  mkdirSync(profilePath);
  cpSync(resolve('node_modules/electron'), join(checkout, 'node_modules/electron'), { recursive: true });
  writeFileSync(secret, 'private');
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ name: 'sample', version: '1.0.0', main: 'main.cjs' }),
  );
  writeFileSync(
    join(checkout, 'main.cjs'),
    [
      'const {app,BrowserWindow}=require("electron"),fs=require("node:fs"),assert=require("node:assert/strict");',
      'assert.throws(()=>fs.readFileSync(' + JSON.stringify(secret) + '),/ENOENT|EACCES|EPERM/);',
      'assert.throws(()=>fs.writeFileSync("C:/Ziportal/app/unexpected","no"),/EACCES|EPERM|EROFS/);',
      'app.whenReady().then(async()=>{',
      'const win=new BrowserWindow({width:320,height:180,show:false,webPreferences:{sandbox:true}});',
      'await win.loadURL("data:text/html,<title>Isolated</title>Ziportal sample");',

      'assert.equal(await win.webContents.executeJavaScript("document.title"),"Isolated");',
      'win.showInactive();assert.equal(win.isVisible(),true);',
      '});',
    ].join('\n'),
  );
  const launch = () =>
    launchNative(
      { profilePath, profile: 'sandbox' },
      {
        ready: true,
        active: 'electron',
        restricted: true,
        native: { checkout, main: 'main.cjs' },
      },
      scriptRuntime(),
      () => {},
    );
  if (!windowsSandbox()) {
    assert.throws(launch, /Windows Sandbox/);
    console.log('Windows Sandbox unavailable. Confirmed required native isolation blocks launch.');
  } else {
    const preview = launch();
    try {
      await preview.ready;
      assert.equal(readFileSync(secret, 'utf8'), 'private');
      assert.equal(existsSync(join(checkout, 'unexpected')), false);
      console.log('Restricted Windows Electron window passed.');
    } finally {
      await preview.stop();
    }
  }
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 5 });
}
