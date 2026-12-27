import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalDir, hasGitAncestor, overlaps } from '../storage/files.js';
import type { Portal } from '../app/portal.js';

// The packaged example is explicit. A local profile, node_modules, or other files
// created while developing the sample must never become part of the installer.
export const exampleFiles = [
  'package.json',
  'dev.js',
  'main.cjs',
  'running.cjs',
  'test/notes.test.js',
  'renderer/index.html',
  'renderer/app.js',
  'renderer/styles.css',
  'renderer/notes.js',
];

export function createSample(portal: Portal, appRoot: string, parent: string) {
  const folder = join(canonicalDir(parent), 'Atlas');
  if (existsSync(folder)) throw new Error('Atlas already exists here. Choose a different parent folder.');
  if (
    hasGitAncestor(folder) ||
    overlaps(portal.state.home, folder) ||
    portal.policy.list().some((p) => [p.checkout, p.store].some((path) => path && overlaps(path, folder)))
  ) {
    throw new Error('Choose a location outside your checkouts, snapshot folders and Ziportal data.');
  }
  portal.previews.assertSeparate('sample', folder);
  const content = exampleFiles.map((file) => ({
    file,
    bytes: readFileSync(join(appRoot, 'examples', 'atlas', file)),
  }));
  mkdirSync(folder, { mode: 0o700 });
  for (const { file, bytes } of content) {
    const target = join(folder, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx' });
  }
  writeFileSync(join(folder, '.gitignore'), '.ziportal-running\n', { flag: 'wx' });
  // Like any other enrollment, this grants no permission to run project scripts.
  return portal.add(folder, 'Atlas');
}
