import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Portal } from '../app/portal.js';
import { atomic } from '../app/state.js';
import { canonicalDir, readRegular } from '../storage/files.js';
import { checkPath, sha256 } from '../storage/manifest.js';
import { sourceRoot } from './host.js';
import { adapters, type Adapter, type PreviewSetup } from './options.js';

interface Setting {
  sessionId: string;
  proposed?: Adapter;
  approval?: { adapter: Adapter; fingerprint: string; incoming: boolean };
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

function nativeCheck(checkout: string | undefined, identity: string, runtimeIssue?: string) {
  const result: PreviewSetup['native'] = { checkout, adapter: 'electron' };
  if (!checkout)
    return { ...result, issue: 'Link this device’s checkout under Snapshots and select the main source.' };
  try {
    if (canonicalDir(checkout) !== checkout) throw new Error();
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
  const checkout = p.authority ? session.checkout : session.primary === true ? p.checkout : undefined;
  const web = p.authority ? webReady(session.checkout) : session.web !== false;
  const native = nativeCheck(
    checkout,
    JSON.stringify([p.id, session.id, session.hostId, p.authority ? null : portal.credentials()?.workerId]),
    runtimeIssue,
  );
  const suggested = web ? 'web' : native.adapter;
  const active = approval?.adapter ?? 'web';
  const problem = !shared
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
        : (native.issue ??
          (approval?.fingerprint !== native.fingerprint || active !== native.adapter
            ? 'Launch configuration changed. Review native preview again.'
            : undefined));
  return {
    sessionId: session.id,
    active,
    suggested,
    proposed: setting?.proposed,
    incoming: approval?.incoming === true,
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
  decision?: { fingerprint?: string; incoming: boolean },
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
        setting.approval = {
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
