import { windowsSandbox } from '../app/windows-sandbox.js';
import { isolationAvailable } from '../app/isolation.js';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Portal } from '../app/portal.js';
import { atomic } from '../app/state.js';
import { canonicalDir, readRegular } from '../storage/files.js';
import { checkPath, sha256 } from '../storage/manifest.js';
import { sourceRoot } from './host.js';
import { assertExternalProfile } from '../storage/roots.js';
import { adapters, type Adapter, type PreviewSetup } from './options.js';

interface Access {
  trustScope?: string;
  sandboxOnly?: boolean;
  restricted?: boolean;
  live?: boolean;
  includeUntracked?: boolean;
  profilePath?: string;
}
function existingProfile(portal: Portal, path: string) {
  const folder = canonicalDir(path);
  if (folder !== path) throw new Error('Choose the original profile directory.');
  assertExternalProfile(portal.state.db, portal.state.home, folder);
  const stat = lstatSync(folder, { bigint: true });
  return sha256(JSON.stringify([folder, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]));
}
interface Setting {
  sessionId: string;
  proposed?: Adapter;
  approval?: Access & { adapter: Adapter; fingerprint: string; incoming: boolean; profileIdentity?: string };
}

export function webReady(checkout?: string) {
  if (!checkout) return false;
  try {
    sourceRoot(checkout);
    return true;
  } catch {
    return false;
  }
}

const locks = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
];
const configs = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].map((ext) => 'electron.vite.config.' + ext);
const chooseSource = 'Select a current preview source first.';
const missingWeb = 'Web preview needs renderer/index.html or index.html in the source checkout.';

function nativeCheck(checkout: string | undefined, identity: string, device: string, runtimeIssue?: string) {
  const result: PreviewSetup['native'] = { checkout, adapter: 'electron' };
  if (!checkout)
    return { ...result, issue: 'Link this device’s checkout under Snapshots and select the main source.' };
  try {
    if (canonicalDir(checkout) !== checkout) throw new Error();
    const directory = lstatSync(checkout, { bigint: true });
    if (!directory.isDirectory()) throw new Error();
    const exists = (name: string) => !!lstatSync(join(checkout, name), { throwIfNoEntry: false });
    const files = new Map<string, string>();
    const read = (name: string) => {
      const bytes = readRegular(checkout, name).bytes;
      files.set(name, sha256(bytes));
      return bytes.toString();
    };
    const found = configs.filter(exists);
    if (found.length) result.adapter = 'electron-vite';
    if (!exists('package.json'))
      return { ...result, issue: 'Native preview requires a package.json with an Electron main entry.' };
    const pkg = JSON.parse(read('package.json'));
    if (pkg?.devDependencies?.['electron-vite'] || pkg?.dependencies?.['electron-vite'])
      result.adapter = 'electron-vite';
    if (typeof pkg?.main !== 'string' || !/\.[cm]?js$/.test(pkg.main))
      return { ...result, issue: 'Set a JavaScript main entry in package.json.' };
    const main = pkg.main.replace(/^\.\//, '');
    checkPath(main);
    result.main = main;
    if (result.adapter === 'electron-vite') {
      if (found.length !== 1)
        return { ...result, issue: 'Provide exactly one electron.vite.config file at the checkout root.' };
      if (!/^out\/main\/[^/]+\.[cm]?js$/.test(main))
        return { ...result, issue: 'Electron Vite requires an out/main JavaScript entry.' };
      result.configFile = found[0];
      read(found[0]);
    } else {
      if (!exists(main)) return { ...result, issue: 'Build the Electron main entry before launching.' };
      read(main);
    }
    if (runtimeIssue) return { ...result, issue: runtimeIssue };
    for (const name of locks) if (exists(name)) read(name);
    for (const dep of result.adapter === 'electron-vite'
      ? ['electron', 'electron-vite', 'vite']
      : ['electron']) {
      const file = 'node_modules/' + dep + '/package.json';
      if (!exists(file)) return { ...result, issue: 'Install ' + dep + ' in this checkout on this device.' };
      const installed = JSON.parse(read(file));
      if (installed.name !== dep) throw new Error();
      if (
        (dep === 'electron-vite' && parseInt(installed.version, 10) !== 4) ||
        (dep === 'vite' && parseInt(installed.version, 10) !== 7)
      )
        return { ...result, issue: 'This adapter supports Electron Vite 4 with Vite 7.' };
      if (dep === 'electron' && !(parseInt(installed.version, 10) >= 28))
        return { ...result, issue: 'Native preview needs Electron 28 or newer.' };
    }
    const electron = 'node_modules/electron/';
    const binary =
      process.platform === 'darwin'
        ? 'Electron.app/Contents/MacOS/Electron'
        : process.platform === 'win32'
          ? 'electron.exe'
          : 'electron';
    if (
      !exists(electron + 'path.txt') ||
      read(electron + 'path.txt').trim() !== binary ||
      !lstatSync(join(checkout, electron + 'dist/' + binary), { throwIfNoEntry: false })?.isFile()
    )
      return { ...result, issue: 'Install the Electron binary for this device in the checkout.' };
    // A review always pins the exact files displayed. Only an explicit persistent
    // grant may survive later edits, and only in this same physical directory.
    result.scope = sha256(
      JSON.stringify([
        'preview-scope-v1',
        device,
        identity,
        checkout,
        result.adapter,
        String(directory.dev),
        String(directory.ino),
        String(directory.birthtimeNs),
      ]),
    );
    result.fingerprint = sha256(JSON.stringify([identity, checkout, result.adapter, [...files]]));
    return result;
  } catch {
    return {
      ...result,
      issue: 'Check the checkout, package metadata and dependencies for unreadable files or links.',
    };
  }
}

export function previewSettings(portal: Portal, id: string) {
  return portal.state.get<Setting[]>('preview-setup.' + id) ?? [];
}

function sourceAccess(portal: Portal, id: string) {
  const credentials = portal.credentials();
  return (
    !!credentials?.projectIds.includes(id) &&
    portal.state.get('shared.' + id) === true &&
    !portal.bridge.revoked(credentials.workerId)
  );
}

export function previewSetup(
  portal: Portal,
  id: string,
  sessionId?: string,
  runtimeIssue?: string,
): PreviewSetup {
  const p = portal.project(id);
  const session = portal.selectedSession(p.id, sessionId);
  if (!session) throw new Error(chooseSource);
  const setting = previewSettings(portal, p.id).find((s) => s.sessionId === session.id);
  const approval = setting?.approval;
  const shared = p.authority || sourceAccess(portal, p.id);
  const checkout = p.authority
    ? session.checkout
    : session.primary === true || session.live
      ? p.checkout
      : undefined;
  const liveOnly = !p.authority && !session.primary && session.live === true;
  const web = p.authority ? webReady(session.checkout) : session.web !== false;
  const native = nativeCheck(
    checkout,
    JSON.stringify([p.id, session.id, session.hostId, p.authority ? null : portal.credentials()?.workerId]),
    portal.state.hostId,
    runtimeIssue,
  );
  const suggested = web ? 'web' : native.adapter;
  const active = approval?.adapter ?? 'web';
  let profileIssue = false;
  if (approval?.profilePath) {
    try {
      profileIssue = existingProfile(portal, approval.profilePath) !== approval.profileIdentity;
    } catch {
      profileIssue = true;
    }
  }
  const persistent = approval?.trustScope !== undefined;
  const launchIssue = persistent
    ? approval.trustScope !== native.scope || active !== native.adapter
      ? 'Preview device, source, checkout or adapter changed. Review native preview again.'
      : undefined
    : approval && (approval.fingerprint !== native.fingerprint || active !== native.adapter)
      ? 'Launch configuration changed. Review native preview again.'
      : undefined;
  const problem = profileIssue
    ? 'The selected application profile changed. Review preview setup.'
    : !shared
      ? 'Pair with source access to use previews.'
      : !p.trusted
        ? 'Review project access first.'
        : active === 'web'
          ? web
            ? undefined
            : native.fingerprint
              ? 'Review ' +
                (native.adapter === 'electron-vite' ? 'Electron Vite' : 'Electron') +
                ' to launch the local checkout.'
              : missingWeb
          : (native.issue ?? launchIssue);
  return {
    sessionId: session.id,
    active,
    persistent,
    suggested,
    proposed: setting?.proposed,
    incoming: approval?.incoming === true,
    sandboxOnly: !!approval?.profilePath || approval?.sandboxOnly === true,
    live: approval?.live === true,
    liveOnly,
    restricted: approval?.restricted === true,
    isolationAvailable: process.platform === 'win32' ? !!windowsSandbox() : isolationAvailable(),
    ...(process.platform === 'win32' &&
      p.authority &&
      windowsSandbox() && { hostIsolationAvailable: isolationAvailable(() => portal.scriptRuntime()) }),
    ...(process.platform === 'win32' && { windowsSandbox: true }),
    includeUntracked: approval?.includeUntracked === true,
    profilePath: approval?.profilePath,
    ready: !problem,
    problem,
    web,
    native,
  };
}

/** CLI suggestions are inert. Only an explicit local desktop decision can authorize native code. */
export function configurePreview(
  portal: Portal,
  id: string,
  sessionId: string,
  adapter: Adapter,
  decision?: Access & { fingerprint?: string; incoming: boolean },
  runtimeIssue?: string,
) {
  return atomic(portal.state.db, () => {
    if (!adapters.includes(adapter)) throw new Error('Unknown preview adapter.');
    const current = previewSetup(portal, id, sessionId, runtimeIssue);
    const settings = previewSettings(portal, id);
    const setting: Setting = settings.find((s) => s.sessionId === sessionId) ?? { sessionId };
    if (adapter !== 'web' && adapter !== current.native.adapter)
      throw new Error('Choose the detected native adapter for this checkout.');
    if (!decision) {
      setting.proposed = adapter;
    } else {
      if (portal.previews.active(id).some((i) => i.sessionId === sessionId))
        throw new Error('Close the running preview before changing its setup.');
      if (adapter === 'web') delete setting.approval;
      else {
        const project = portal.project(id);
        if (!project.trusted || (!project.authority && !sourceAccess(portal, id)))
          throw new Error('Review local project access first.');
        if (!current.native.fingerprint || current.native.fingerprint !== decision.fingerprint)
          throw new Error(current.native.issue ?? 'Launch configuration changed. Review it again.');
        if (decision.trustScope !== undefined && decision.trustScope !== current.native.scope)
          throw new Error('Preview checkout changed. Review it again.');
        if (current.liveOnly && !decision.live) throw new Error('An alternate source requires live sharing.');
        if (decision.live && adapter !== 'electron-vite')
          throw new Error('Live sharing requires Electron Vite.');
        // A previously saved requirement still blocks launches until explicitly removed.
        if (decision.restricted && !current.isolationAvailable && !current.restricted)
          throw new Error('OS isolation is unavailable on this device.');
        if (decision.restricted && decision.live && current.hostIsolationAvailable === false)
          throw new Error('OS isolation for the shared Vite server is unavailable on this device.');
        const profilePath = decision.profilePath;
        const profileIdentity = profilePath ? existingProfile(portal, profilePath) : undefined;
        setting.approval = {
          trustScope: decision.trustScope,
          sandboxOnly: !!profilePath || decision.sandboxOnly === true,
          profilePath,
          profileIdentity,
          restricted: decision.restricted === true,
          live: decision.live === true,
          includeUntracked: project.authority && decision.live === true && decision.includeUntracked === true,
          adapter,
          fingerprint: current.native.fingerprint,
          incoming: !project.authority && decision.incoming === true,
        };
      }
      delete setting.proposed;
    }
    const kept = settings.filter((s) => s.sessionId !== sessionId && portal.selectedSession(id, s.sessionId));
    if (setting.approval || setting.proposed) kept.push(setting);
    portal.state.set('preview-setup.' + id, kept.length ? kept : undefined);
    return previewSetup(portal, id, sessionId, runtimeIssue);
  });
}
