// Explicit, user-level opt-in. Copy the reviewed skill so a future pull cannot change a trusted hook.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, cpSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
const target = join(home, 'skills', 'ziportal');
const source = fileURLToPath(new URL('../integrations/codex/ziportal', import.meta.url));
const args = process.argv.slice(2);
if (!args.includes('--skill')) throw Error('Pass --skill and optionally --hook to install for your user.');
if (existsSync(target)) throw Error('Existing Ziportal skill preserved. Review it before replacing.');
const path = join(home, 'hooks.json');
const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
if (args.includes('--hook')) {
  config.hooks ??= {};
  config.hooks.SessionStart ??= [];
  const quote = (s) => {
    if (process.platform === 'win32') {
      if (/["%\r\n]/.test(s)) throw Error('Unsupported hook path.');
      return '"' + s + '"';
    }
    return "'" + s.replaceAll("'", "'\\''") + "'";
  };
  const command = [process.execPath, join(target, 'scripts', 'session-start.mjs')].map(quote).join(' ');
  if (!config.hooks.SessionStart.some((group) => group.hooks?.some((h) => h.command === command))) {
    config.hooks.SessionStart.push({
      matcher: '^(startup|resume)$',
      hooks: [{ type: 'command', command, timeout: 3 }],
    });
  }
}
mkdirSync(join(home, 'skills'), { recursive: true, mode: 0o700 });
cpSync(source, target, { recursive: true, force: false, errorOnExist: true });
console.log('Installed the Ziportal skill.');
if (args.includes('--hook')) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
  console.log('Registered the startup hook. Review its definition in Codex Settings > Hooks.');
}
