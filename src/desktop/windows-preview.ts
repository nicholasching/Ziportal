import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cp, copyFile, mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sandboxConfig, windowsSandbox } from '../app/windows-sandbox.js';
import type { ScriptRuntime } from '../app/runner.js';
import type { receiveLive } from '../preview/live-client.js';
import type { PreviewSetup } from '../preview/options.js';
import type { PreviewRequest } from '../storage/types.js';
import { overlaps } from '../storage/files.js';

type Live = Awaited<ReturnType<typeof receiveLive>>;
const failure =
  'Windows Sandbox could not open the isolated preview. Check Windows Sandbox and project dependencies.';

// The VM sees only copies. Never expose a host profile, checkout junction,
// writable return directory or the authenticated connection to the other device.
export async function stageTree(source: string, dest: string) {
  if (overlaps(source, dest)) throw new Error(failure);
  await cp(source, dest, {
    recursive: true,
    filter(path) {
      if (basename(path) === '.git') return false;
      const item = lstatSync(path);
      if (!item.isDirectory() && (!item.isFile() || item.nlink !== 1))
        throw new Error('Windows Sandbox needs a link-free copy of the project and dependencies.');
      return true;
    },
  });
}

// Mirror updates are already authenticated and checked by NativeMirror. Advance
// the guest's code in the same order, without ever opening a writable host share.
export function stagedSource(live: Pick<Live, 'files' | 'root'>, app: string) {
  let previous: Readonly<Record<string, string>> = {};
  return async () => {
    const current = live.files();
    for (const path of Object.keys(previous)) {
      if (!Object.hasOwn(current, path)) {
        const file = join(app, path);
        await rm(file, { force: true });
        for (let parent = dirname(file); parent !== app; parent = dirname(parent)) {
          try {
            await rmdir(parent);
          } catch {
            break;
          }
        }
      }
    }
    for (const [name, digest] of Object.entries(current)) {
      if (previous[name] === digest) continue;
      const path = join(app, name);
      await mkdir(dirname(path), { recursive: true });
      const temp = path + '.' + randomUUID();
      await copyFile(join(live.root, name), temp);
      await rename(temp, path);
    }
    previous = current;
  };
}

export function launchWindows(
  req: PreviewRequest,
  setup: PreviewSetup,
  runtime: ScriptRuntime,
  onExit: (receipt: string) => void,
  live?: Live,
) {
  const file = windowsSandbox(),
    { checkout, main, configFile } = setup.native;
  if (!file || !checkout || !main || !setup.restricted || req.profile !== 'sandbox') throw new Error(failure);
  const tools = runtime.resolve({ path: checkout, profile: req.profilePath });
  const stage = mkdtempSync(join(req.profilePath, 'vm-')),
    app = join(stage, 'app');
  const id = randomUUID(),
    receipt = 'native:' + process.pid + ':' + id;
  const opts = { cwd: dirname(file), timeout: 15000, windowsHide: true, maxBuffer: 65536 };
  const exec = (action: string, ...args: string[]) =>
    promisify(execFile)(file, [action, '--id', id, ...args], {
      ...opts,
      timeout: action === 'start' ? 60000 : opts.timeout,
    });
  const connect = () => {
    // Only the session identifier generated for this preview is ever addressed.
    const client = spawn(file, ['connect', '--id', id], {
      cwd: opts.cwd,
      windowsHide: false,
      stdio: 'ignore',
    });
    client.on('error', () => void stop());
  };
  const started = Promise.withResolvers<void>();
  const deadline = req.expiresAt ?? Date.now() + 120000;
  let revision = 0,
    generation = 0,
    owned = false,
    stopping = false,
    ready = false;
  let heartbeat: NodeJS.Timeout | undefined;
  const beat = () => {
    const path = join(stage, 'control.json');
    writeFileSync(path + '.tmp', JSON.stringify({ at: Date.now(), generation, revision }));
    renameSync(path + '.tmp', path);
  };
  const update = live && stagedSource(live, app);
  const run = async () => {
    tools.assertCurrent();
    for (const script of ['windows-guest.cjs', 'native-preview.cjs', 'native-shell.mjs']) {
      await writeFile(
        join(stage, script),
        readFileSync(new URL('../../../scripts/' + script, import.meta.url)),
        { flag: 'wx' },
      );
    }
    await copyFile(tools.node, join(stage, 'node.exe'));
    await writeFile(join(stage, 'setup.json'), JSON.stringify({ adapter: setup.active, main, configFile }));
    if (live && update) {
      const stageRevision = async () => {
        await update();
        const path = join(stage, 'manifest.json');
        await writeFile(path + '.tmp', JSON.stringify(live.files()));
        await rename(path + '.tmp', path);
        revision++;
      };
      await stageRevision();
      live.watch(
        async () => {
          generation++;
        },
        () => void stop(),
        stageRevision,
      );
      await stageTree(join(checkout, 'node_modules'), join(app, 'node_modules'));
    } else await stageTree(checkout, app);
    if (stopping || Date.now() >= deadline) throw new Error(failure);
    tools.assertCurrent();
    beat();
    heartbeat = setInterval(() => {
      try {
        beat();
      } catch {
        void stop();
      }
    }, 2000);
    const config = sandboxConfig(stage);
    owned = true;
    const result = await exec('start', '--config', config);
    if (!result.stdout.toLowerCase().includes(id) || stopping) throw new Error(failure);
    connect();
    let lastSeen = 0;
    while (!stopping) {
      if (!ready && Date.now() >= deadline) throw new Error(failure);
      // wsb exec returns only an exit code. A normal CLI error or a zero
      // exit cannot be confused with a successfully loaded, visible window.
      const status = await exec(
        'exec',
        '--run-as',
        'ExistingLogin',
        '--command',
        'C:\\Ziportal\\node.exe C:\\Ziportal\\windows-guest.cjs status',
      ).then(
        () => 0,
        (e: NodeJS.ErrnoException) => Number(e.code),
      );
      if (status === 72) break;
      if (status === 75 && ready && !stopping) live?.setRestarting(true);
      if (status === 73 && !stopping) {
        live?.setRestarting(false);
        ready = true;
        lastSeen = Date.now();
        started.resolve();
      } else if (ready && Date.now() - lastSeen > 35000) break;
      await delay(ready ? 1200 : 450);
    }
  };
  const done = run()
    .catch(() => {})
    .finally(async () => {
      stopping = true;
      clearInterval(heartbeat);
      started.reject(new Error(failure));
      let stopped = !owned;
      if (owned)
        for (let attempt = 0; attempt < 3 && !stopped; attempt++) {
          try {
            await exec('stop');
            stopped = true;
          } catch {
            const list = await promisify(execFile)(file, ['list'], opts).catch(() => undefined);
            stopped = !!list && !list.stdout.toLowerCase().includes(id);
            if (!stopped) await delay(600);
          }
        }
      await live?.close().catch(() => {});
      try {
        await rm(stage, { recursive: true, force: true, maxRetries: 4 });
      } finally {
        onExit(receipt);
      }
      if (!stopped) throw new Error('Close the Windows Sandbox window to finish stopping this preview.');
    });
  void done.catch(() => {});
  function stop() {
    stopping = true;
    return done;
  }
  return {
    receipt,
    ready: started.promise,
    stop,
    focus: () => {
      if (owned && !stopping) connect();
    },
    req,
  };
}
