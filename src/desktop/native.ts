import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratchEnv, type ScriptRuntime } from '../app/runner.js';
import type { PreviewSetup } from '../preview/options.js';
import { privateDir, processAlive } from '../storage/files.js';
import type { PreviewRequest } from '../storage/types.js';

const failures: Record<string, string> = {
  build: 'The Electron Vite build failed. Check the configuration, plugins and dependencies.',
  server: 'The local renderer server could not start. Check Vite and its renderer entry.',
  window: 'The app did not load a preview window. Check the renderer and preload.',
  launch: 'The native preview exited during startup. Check Electron, the main entry and native modules.',
};

/** Control a child only through our own handle. A PID can keep a profile reserved, never authorize a signal. */
export function reservedNative(receipt?: string) {
  const pid = receipt?.match(/^native:(\d+):/);
  return !!pid && processAlive(Number(pid[1]));
}

export function launchNative(
  req: PreviewRequest,
  setup: PreviewSetup,
  runtime: ScriptRuntime,
  onExit: (receipt: string) => void,
) {
  const { checkout, main, configFile } = setup.native;
  if (!setup.ready || !checkout || !main || setup.active === 'web')
    throw new Error(setup.problem ?? 'Review the native preview setup.');
  // Never share a Chromium profile with the built-in web viewer.
  const profile = privateDir(join(req.profilePath, 'native'));
  const tools = runtime.resolve({ path: checkout, profile });
  const work = mkdtempSync(join(profile, 'launch-'));
  const cleanup = () => rmSync(work, { force: true, recursive: true, maxRetries: 3 });
  const create = () => {
    for (const name of ['native-preview.cjs', 'native-shell.mjs']) {
      writeFileSync(join(work, name), readFileSync(new URL('../../../scripts/' + name, import.meta.url)), {
        flag: 'wx',
      });
    }
    const env = scratchEnv(work, tools);
    env.HOME = profile;
    env.USERPROFILE = profile;
    env.ZIPORTAL_PROFILE_PATH = profile;
    env.ZIPORTAL_PROFILE = req.profile;
    tools.assertCurrent();
    return spawn(tools.node, [join(work, 'native-preview.cjs')], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      cwd: checkout,
      env,
      windowsHide: true,
    });
  };
  let child;
  try {
    child = create();
  } catch (error) {
    cleanup();
    throw error;
  }
  const receipt = 'native:' + child.pid + ':' + randomUUID();
  const started = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const send = (kind: string) => {
    if (child.connected) child.send({ kind }, () => {});
  };
  let stopping = false;
  const stop = () => {
    if (!stopping) {
      stopping = true;
      send('stop');
      const force = setTimeout(() => child.kill('SIGKILL'), 4000);
      force.unref();
      void exited.promise.then(() => clearTimeout(force));
    }
    return exited.promise;
  };
  const fail = (message: string) => {
    started.reject(new Error(message));
    void stop();
  };
  const timeout = setTimeout(
    () => fail('Preview startup timed out. Check the build and application window.'),
    Math.max(1, (req.expiresAt ?? Date.now() + 30000) - Date.now()),
  );
  child.on('error', () => fail(failures.launch));
  child.on('message', (message: { kind?: string; stage?: string }) => {
    if (message?.kind === 'ready' && !stopping) {
      clearTimeout(timeout);
      started.resolve();
    } else if (message?.kind === 'error') fail(failures[message.stage ?? ''] ?? failures.launch);
  });
  child.once('close', () => {
    clearTimeout(timeout);
    started.reject(new Error(failures.launch));
    try {
      cleanup();
    } catch {
      /* Antivirus scanners can temporarily hold build artifacts. */
    }
    exited.resolve();
    onExit(receipt);
  });
  if (child.connected)
    child.send({ kind: 'start', adapter: setup.active, profilePath: profile, main, configFile }, (err) => {
      if (err) fail(failures.launch);
    });
  return { receipt, ready: started.promise, stop, focus: () => send('focus'), req };
}
