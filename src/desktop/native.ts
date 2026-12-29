import { launchWindows } from './windows-preview.js';
import { previewCommand } from '../app/isolation.js';
import type { receiveLive } from '../preview/live-client.js';
import { spawnPreview } from '../preview/launch.js';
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
  live?: Awaited<ReturnType<typeof receiveLive>>,
  privateRoot?: string,
) {
  const { checkout, main, configFile } = setup.native;
  if (!setup.ready || !checkout || !main || setup.active === 'web')
    throw new Error(setup.problem ?? 'Review the native preview setup.');
  if (process.platform === 'win32' && setup.restricted && req.profile === 'sandbox')
    return launchWindows(req, setup, runtime, onExit, live);
  // Never share a Chromium profile with the built-in web viewer.
  const externalProfile = !!setup.profilePath && req.profile === 'default';
  if (externalProfile && (!privateRoot || req.incoming || req.profilePath !== setup.profilePath))
    throw new Error('Open an existing profile on this device.');
  const profile = externalProfile ? req.profilePath : privateDir(join(req.profilePath, 'native'));
  const tools = runtime.resolve({ path: checkout, profile });
  const work = mkdtempSync(
    join(externalProfile ? privateDir(join(privateRoot!, 'preview')) : profile, 'launch-'),
  );
  const cleanup = () => rmSync(work, { force: true, recursive: true, maxRetries: 3 });
  const create = () => {
    for (const name of ['native-preview.cjs', 'native-shell.mjs']) {
      writeFileSync(join(work, name), readFileSync(new URL('../../../scripts/' + name, import.meta.url)), {
        flag: 'wx',
      });
    }
    const env = scratchEnv(work, tools);
    if (!externalProfile) {
      env.HOME = profile;
      env.USERPROFILE = profile;
    }
    env.ZIPORTAL_PROFILE_PATH = profile;
    env.ZIPORTAL_PROFILE = req.profile;
    tools.assertCurrent();
    const args = [join(work, 'native-preview.cjs')];
    const command =
      setup.restricted && req.profile === 'sandbox'
        ? previewCommand(
            tools.node,
            args,
            { path: live?.root ?? checkout, profile },
            join(checkout, 'node_modules'),
            setup.active === 'electron-vite' ? 'loopback' : 'offline',
          )
        : { file: tools.node, args };
    return spawnPreview(command, live?.root ?? checkout, env);
  };
  let control;
  try {
    control = create();
  } catch (error) {
    cleanup();
    throw error;
  }
  const { child } = control;
  const receipt = 'native:' + child.pid + ':' + randomUUID();
  const started = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const send = (kind: string) => {
    if (control.connected()) control.send({ kind }, () => {});
  };
  let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const rebuild = async () => {
    if (stopping || pending || !control.connected()) throw new Error('Preview cannot restart.');
    pending = Promise.withResolvers<void>();
    send('rebuild');
    try {
      await pending.promise;
    } finally {
      pending = undefined;
    }
  };
  let stopping = false;
  const stop = () => {
    if (!stopping) {
      stopping = true;
      send('stop');
      if (externalProfile) return exited.promise;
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
    () =>
      fail(
        'No visible preview window appeared in time. Check the build and make sure the app shows its window.',
      ),
    Math.max(1, (req.expiresAt ?? Date.now() + 30000) - Date.now()),
  );
  child.on('error', () => fail(failures.launch));
  child.on('message', (message: { kind?: string; stage?: string }) => {
    if (message?.kind === 'ready' && !stopping) {
      clearTimeout(timeout);
      started.resolve();
      live?.watch(rebuild, () => void stop());
    } else if (message?.kind === 'restarting' && pending && !stopping) live?.setRestarting(true);
    else if (message?.kind === 'rebuilt' && pending) {
      live?.setRestarting(false);
      pending.resolve();
    } else if (message?.kind === 'error') fail(failures[message.stage ?? ''] ?? failures.launch);
  });
  child.once('close', async () => {
    pending?.reject(new Error('Native preview exited during restart.'));
    await live?.close().catch(() => {});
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
  if (control.connected())
    control.send(
      {
        kind: 'start',
        adapter: setup.active,
        restricted: setup.restricted && req.profile === 'sandbox',
        profilePath: profile,
        main,
        configFile,
        externalProfile,
        rendererKey: live?.rendererKey,
        rendererUrl: live?.rendererUrl,
        modules: live?.modules,
      },
      (err) => {
        if (err) fail(failures.launch);
      },
    );
  return { receipt, ready: started.promise, stop, focus: () => send('focus'), req };
}
