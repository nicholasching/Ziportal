import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { Origin } from '../queue/types.js';

const run = promisify(execFile);
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export type ThreadState = 'idle' | 'busy' | 'unavailable';
export interface Messenger {
  status(threadId: string): Promise<ThreadState>;
  send(threadId: string, message: string): Promise<string | undefined>;
}

/** Only invoked by the dispatching CLI. No inheritance from a background process. */
export function captureOrigin(hostId: string, threadId?: string): Origin {
  return { hostId, ...(threadId && uuid.test(threadId) ? { threadId } : {}) };
}

export function messageFor(id: string, group: boolean) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid completion identifier.');
  return `Ziportal ${group ? 'plan' : 'job'} ${id} completed. Check its stored ${group ? 'results' : 'result'}.`;
}

function codexExecutable() {
  const chosen = process.env.ZIPORTAL_CODEX;
  if (chosen) {
    if (!isAbsolute(chosen)) throw new Error('ZIPORTAL_CODEX must specify an absolute path.');
    return chosen;
  }
  if (process.platform === 'darwin' && process.versions.electron) {
    const bundled = [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
    ].find((path) => existsSync(path));
    if (bundled) return bundled;
  }
  return 'codex';
}

/** Ask the running daemon for exactly one thread's status, with no turns or resume. */
export class Codex implements Messenger {
  constructor(
    private executable?: string,
    private socket = process.env.ZIPORTAL_CODEX_SOCKET,
  ) {}

  async status(threadId: string): Promise<ThreadState> {
    if (!uuid.test(threadId) || (this.socket && !isAbsolute(this.socket))) return 'unavailable';
    let executable: string;
    try {
      executable = this.executable ?? codexExecutable();
    } catch {
      return 'unavailable';
    }
    return new Promise((resolve) => {
      const child = spawn(
        executable,
        ['app-server', 'proxy', ...(this.socket ? ['--sock', this.socket] : [])],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      );
      const timer = setTimeout(() => finish('unavailable'), 5000);
      const lines = createInterface({ input: child.stdout });
      let done = false;
      function finish(result: ThreadState) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        child.kill();
        resolve(result);
      }
      child.on('error', () => finish('unavailable'));
      child.stdin.on('error', () => finish('unavailable'));
      child.on('exit', () => finish('unavailable'));
      const send = (packet: unknown) => child.stdin.write(JSON.stringify(packet) + '\n');
      lines.on('line', (line) => {
        try {
          const response = JSON.parse(line);
          if (response.error) return finish('unavailable');
          if (response.id === 1 && response.result) {
            send({ method: 'initialized' });
            send({ id: 2, method: 'thread/read', params: { threadId, includeTurns: false } });
          }
          if (response.id === 2) {
            const thread = response.result?.thread;
            const type = thread?.id === threadId && thread.status?.type;
            finish(type === 'idle' ? 'idle' : type === 'active' ? 'busy' : 'unavailable');
          }
        } catch {
          finish('unavailable');
        }
      });
      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'ziportal', version: '0.1.11', title: 'Ziportal' },
          capabilities: null,
        },
      });
    });
  }

  async send(threadId: string, message: string) {
    if (!uuid.test(threadId)) throw new Error('Invalid thread ID.');
    const { stdout } = await run(
      this.executable ?? codexExecutable(),
      ['queue', '--thread', threadId, '--message', message],
      { timeout: 15000, maxBuffer: 65536, windowsHide: true },
    );
    // Acknowledgement is separate. Never persist raw CLI output or retry an ambiguous response.
    return stdout.match(/(?:queue|receipt|message)[ _-]?id["':=\s]+([a-z0-9-]{8,128})/i)?.[1];
  }
}
