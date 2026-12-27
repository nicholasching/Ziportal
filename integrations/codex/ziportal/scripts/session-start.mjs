// Read-only, dependency-free. Never evaluate code or include text from a checkout.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

function database() {
  const base = process.platform === 'darwin' ? join(homedir(),'Library','Application Support') :
    process.platform === 'win32' ? process.env.LOCALAPPDATA || join(homedir(),'AppData','Local') :
    process.env.XDG_STATE_HOME || join(homedir(),'.local','state');
  return join(process.env.ZIPORTAL_HOME || join(base, process.platform === 'linux' ? 'ziportal' : 'Ziportal'),'ziportal.sqlite');
}

function enrolled(db, cwd) {
  const matches = db.prepare('SELECT id, checkout, trusted_version, version FROM policy_projects WHERE checkout IS NOT NULL').all()
    .filter(p => {
      const suffix = relative(p.checkout, cwd);
      return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
    });
  if (matches.length !== 1) return;
  const project = matches[0];
  if (project.trusted_version !== project.version || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(project.id)) return;
  for (let current = cwd; relative(project.checkout, current); current = dirname(current)) {
    if (dirname(current) === current || existsSync(join(current,'.git'))) return;
  }
  return project.id;
}

function context(input) {
  if (input.hook_event_name !== 'SessionStart' || !['startup','resume'].includes(input.source)
    || typeof input.cwd !== 'string' || !isAbsolute(input.cwd) || !existsSync(database())) return;
  const db = new DatabaseSync(resolve(database()), { readOnly:true });
  try {
    const id = enrolled(db, realpathSync(input.cwd));
    if (!id) return;
    const { count } = db.prepare("SELECT COUNT(*) AS count FROM policy_gaps WHERE project_id=? AND state='open'").get(id);
    if (!count) return;
    return `Ziportal project ${id} has ${count} open test selection review(s). Run ziportal rules check before verification.`;
  } finally { db.close(); }
}

try {
  const extra = context(JSON.parse(readFileSync(0,'utf8')));
  if (extra) console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart', additionalContext:extra}}));
} catch { /* Missing registration, database or malformed input must leave a chat alone. */ }
