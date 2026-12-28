// Explicit, user-level opt-in. Copy the reviewed skill so a future pull cannot change a trusted hook.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  existsSync,
  mkdirSync,
  cpSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
const target = join(home, 'skills', 'ziportal');
const source = fileURLToPath(new URL('../integrations/codex/ziportal', import.meta.url));
const args = new Set(process.argv.slice(2));
const usage = 'Usage: node scripts/install-codex.mjs (--skill [--hook] | --update-skill)';
if (args.has('--help') || args.has('-h')) {
  console.log(usage);
  console.log('  --skill  Copy the Ziportal skill for this user.');
  console.log('  --hook   Register a read-only startup and resume hook for enrolled projects.');
  console.log('  --update-skill  Back up and replace only the installed SKILL.md. Leave hooks unchanged.');
  console.log('Review and trust the hook in Codex Settings > Hooks after installation.');
  process.exit(0);
}
if (args.has('--update-skill') && process.argv.length === 3) {
  const file = join(target, 'SKILL.md');
  if (
    !lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(file, { throwIfNoEntry: false })?.isFile()
  ) {
    throw Error('Expected an existing Ziportal skill directory and regular SKILL.md. Check --help.');
  }
  const previous = readFileSync(file);
  const next = readFileSync(join(source, 'SKILL.md'));
  for (const content of [previous, next]) {
    if (!/^---\r?\nname: ziportal\r?\n/.test(content.toString('utf8'))) {
      throw Error('Unexpected Ziportal skill. Existing files preserved.');
    }
  }
  if (previous.equals(next)) {
    console.log('Ziportal skill already current.');
    process.exit(0);
  }
  const backup = file + '.' + randomUUID() + '.bak';
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(backup, previous, { flag: 'wx', mode: 0o600 });
  console.log('Saved previous instructions at', backup);
  try {
    writeFileSync(tmp, next, { flag: 'wx', mode: 0o600 });
    if (!lstatSync(file).isFile() || !readFileSync(file).equals(previous)) {
      throw Error('Skill changed during update. Existing files preserved.');
    }
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  console.log('Updated Ziportal skill instructions. Hooks unchanged.');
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
