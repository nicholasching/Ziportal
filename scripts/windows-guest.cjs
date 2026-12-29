// Runs inside the disposable Windows Sandbox VM. The one host mount is
// read-only. Never accept a command, URL or executable path from the guest.
const { fork } = require('node:child_process');
const {
  cpSync,
  existsSync,
  rmSync,
  rmdirSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const home = join(tmpdir(), 'ziportal');
const status = join(home, 'status');
if (process.argv[2] === 'status') {
  try {
    const state = JSON.parse(readFileSync(status, 'utf8'));
    if (state.stopped) process.exit(72);
    if (Date.now() - state.at < 6000) {
      if (state.ready) process.exit(73);
      if (state.restarting) process.exit(75);
    }
  } catch {
    /* waiting for first window */
  }
  process.exit(74);
}

mkdirSync(home, { recursive: true });
const profilePath = join(home, 'profile');
mkdirSync(profilePath, { recursive: true });
for (const file of ['native-preview.cjs', 'native-shell.mjs'])
  copyFileSync(join(__dirname, file), join(home, file));
const control = () => JSON.parse(readFileSync(join(__dirname, 'control.json'), 'utf8'));
if (Date.now() - control().at > 15000) process.exit(1);
const options = JSON.parse(readFileSync(join(__dirname, 'setup.json'), 'utf8'));
// Vite writes temporary ESM configuration beside its input. Use a
// disposable guest copy, leaving the sole mapped drive read-only.
const input = join(__dirname, 'app'),
  app = join(home, 'app');
const manifest = join(__dirname, 'manifest.json');
let files = {},
  revision = 0;
function update(next) {
  if (next === revision) return;
  const latest = JSON.parse(readFileSync(manifest, 'utf8'));
  for (const name of Object.keys(files)) {
    if (Object.hasOwn(latest, name)) continue;
    const path = join(app, name);
    rmSync(path, { force: true });
    for (let dir = dirname(path); dir !== app; dir = dirname(dir)) {
      try {
        rmdirSync(dir);
      } catch {
        break;
      }
    }
  }
  for (const [name, hash] of Object.entries(latest)) {
    if (files[name] === hash) continue;
    const path = join(app, name);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(input, name), path);
  }
  files = latest;
  revision = next;
}
if (existsSync(manifest)) {
  cpSync(join(input, 'node_modules'), join(app, 'node_modules'), { recursive: true });
  update(control().revision);
} else cpSync(input, app, { recursive: true });
const initial = control();
if (Date.now() - initial.at > 15000) process.exit(1);
const child = fork(join(home, 'native-preview.cjs'), [], {
  cwd: app,
  env: { ...process.env, ZIPORTAL_PROFILE: 'sandbox', ZIPORTAL_PROFILE_PATH: profilePath },
  windowsHide: true,
  silent: true,
});
child.stdout.resume();
child.stderr.resume();
let ready = false,
  restarting = false,
  stopped = false,
  generation = initial.generation;
const report = () => writeFileSync(status, JSON.stringify({ ready, restarting, stopped, at: Date.now() }));
child.on('message', (msg) => {
  if (msg?.kind === 'restarting') restarting = true;
  if (msg?.kind === 'ready' || msg?.kind === 'rebuilt') {
    restarting = false;
    ready = true;
  }
  if (msg?.kind === 'error') stopped = true;
  report();
});
child.once('close', () => {
  stopped = true;
  report();
  process.exit();
});
child.send({ ...options, kind: 'start', restricted: true, profilePath });
let lease = initial.at;
setInterval(() => {
  try {
    const state = control();
    update(state.revision);
    lease = state.at;
    if (ready && generation !== state.generation) {
      generation = state.generation;
      ready = false;
      child.send({ kind: 'rebuild' });
    }
  } catch {
    /* A missed heartbeat cannot extend the lease. */
  }
  if (Date.now() - lease > 15000) {
    if (child.connected) child.send({ kind: 'stop' });
    process.exit(1);
  }
  report();
}, 500);
