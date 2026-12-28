import { randomUUID } from 'node:crypto';
import { spawnLaunch, type Launch } from '../app/isolation.js';

// MXC forwards the standard handles, not Node's extra IPC descriptor. Only the
// two preview controllers use this channel. Project output never becomes a log.
export function spawnPreview(command: Launch, cwd: string, env: NodeJS.ProcessEnv) {
  const prefix = command.windows ? 'ziportal-' + randomUUID() + ' ' : '';
  if (prefix) env.ZIPORTAL_CONTROL = prefix;
  const child = spawnLaunch(command, cwd, env, 'preview');
  if (prefix) {
    let line = '';
    child.stdin!.on('error', () => {
      /* Writes report the error to the sender. */
    });
    child.stdout!.setEncoding('utf8').on('data', (text: string) => {
      const parts = text.split('\n');
      for (let i = 0; i < parts.length; i++) {
        if (line.length <= 8192) line += parts[i];
        if (i === parts.length - 1) break;
        if (line.length <= 8192 && line.startsWith(prefix)) {
          let msg;
          try {
            msg = JSON.parse(line.slice(prefix.length));
          } catch {
            /* unrelated output */
          }
          if (msg && typeof msg.kind === 'string') child.emit('message', msg);
        }
        line = '';
      }
    });
  }
  return {
    child,
    connected: () => (prefix ? !!child.stdin?.writable : child.connected),
    send(message: object, done: (error?: Error | null) => void) {
      if (prefix) child.stdin!.write(JSON.stringify(message) + '\n', done);
      else child.send(message, done);
    },
  };
}
