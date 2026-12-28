// Explicit, user-level opt-in. Copy the reviewed skill so a future pull cannot change a trusted hook.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, cpSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
const target = join(home, 'skills', 'ziportal');
const source = fileURLToPath(new URL('../integrations/codex/ziportal', import.meta.url));
const args = new Set(process.argv.slice(2));
const usage = 'Usage: node scripts/install-codex.mjs --skill [--hook]';
if (args.has('--help') || args.has('-h')) {
  console.log(usage);
  console.log('  --skill  Copy the Ziportal skill for this user.');
  console.log('  --hook   Register a read-only startup and resume hook for enrolled projects.');
  console.log('Review and trust the hook in Codex Settings > Hooks after installation.');
  process.exit(0);
}
if (!args.has('--skill') || [...args].some((arg) => !['--skill', '--hook'].includes(arg))) {
  console.error(usage);
  process.exit(1);
}
if (existsSync(target)) throw Error('Existing Ziportal skill preserved. Review it before replacing.');
const path = join(home, 'hooks.json');
const original = args.has('--hook') && existsSync(path) ? readFileSync(path, 'utf8') : undefined;
const config = original === undefined ? {} : JSON.parse(original);
if (args.has('--hook')) {
  const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
  if (
    !object(config) ||
    (config.hooks !== undefined && !object(config.hooks)) ||
    (config.hooks?.SessionStart !== undefined && !Array.isArray(config.hooks.SessionStart))
  )
    throw Error('Unexpected hooks configuration. Existing files preserved.');
  config.hooks ??= {};
  config.hooks.SessionStart ??= [];
  const quote = (s, index) => {
    if (process.platform === 'win32') {
      if (/["%!`$\r\n]/.test(s)) throw Error('Unsupported hook path.');
      // A quoted executable by itself is a string expression in PowerShell.
      if (index === 0 && /^[a-z]:\\[\w.\\-]+$/i.test(s)) return s;
      return '"' + s + '"';
    }
    return "'" + s.replaceAll("'", "'\\''") + "'";
  };
  let command = [process.execPath, join(target, 'scripts', 'session-start.mjs')].map(quote).join(' ');
  if (process.platform === 'win32' && command.startsWith('"')) {
    // Use an absolute interpreter when Node lives under e.g. Program Files.
    const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe');
    if (!/^[a-z]:\\[\w.\\-]+$/i.test(cmd)) throw Error('Unsupported Windows system path.');
    command = cmd + ' /d /v:off /c call ' + command;
  }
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
if (args.has('--hook')) {
  if ((existsSync(path) ? readFileSync(path, 'utf8') : undefined) !== original)
    throw Error('Hooks changed during installation. Existing hooks preserved. Only the skill was installed.');
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
  console.log('Registered the startup hook. Review its definition in Codex Settings > Hooks.');
}
