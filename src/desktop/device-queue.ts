import type { QueueWait } from '../queue/types.js';

const labels = {
  off: ['Off', 'Automated tests are off'],
  paused: ['Paused', 'Testing is paused'],
  coordinator: ['Paused', 'Testing snoozed by the coordinator'],
  snoozed: ['Paused', 'Testing is snoozed'],
  battery: ['Battery', 'Battery at or below cutoff · Connect power to resume'],
  power: ['Power', 'Battery level unknown · Connect power to resume'],
  exclusive: ['Busy', 'Another check is using a required resource'],
} as const;

function describe(wait: QueueWait) {
  if ('needed' in wait) {
    const memory = wait.kind === 'memory';
    const amount = (value: number) => {
      if (!memory) return value.toLocaleString('en-US');
      return value && value % 256 === 0 ? value / 1024 + ' GiB' : value.toLocaleString('en-US') + ' MiB';
    };
    const need = amount(wait.needed);
    const free = amount(wait.available);
    return {
      short: memory ? 'RAM' : 'CPU',
      message:
        (memory ? 'Memory' : 'CPU units') +
        ' · ' +
        (wait.count > 1 ? 'At least ' : '') +
        need +
        ' needed, ' +
        free +
        ' available',
    };
  }
  const [short, message] = labels[wait.kind];
  return { short, message };
}

/** The desktop may be both a coordinator and a companion. Never include project or check names here. */
export function deviceQueue(waits: QueueWait[], running: number) {
  const groups = new Map<string, { short: string; message: string; count: number }>();
  let pending = 0;
  for (const wait of waits) {
    pending += wait.count;
    const reason = describe(wait);
    const current = groups.get(reason.message);
    if (current) current.count += wait.count;
    else groups.set(reason.message, { ...reason, count: wait.count });
  }
  const reasons = [...groups.values()].sort((a, b) => b.count - a.count);
  return { pending, blocked: pending > 0 && !running, reasons };
}

export type DeviceQueue = ReturnType<typeof deviceQueue>;

export function trayText({ pending, blocked, reasons }: DeviceQueue) {
  if (!pending) return { title: '', tooltip: 'Ziportal' };
  const reason = blocked && reasons[0];
  const title = String(pending) + (reason ? ' ' + reason.short : '');
  const status = 'Ziportal · ' + pending + ' pending on this device';
  // Windows notification area tips allow 127 UTF-16 code units.
  const suffix = reasons.length > 1 ? ' · +' + (reasons.length - 1) + ' more' : '';
  const detail = reason ? '\n' + reason.message + suffix : '';
  return { title, tooltip: (status + detail).slice(0, 127) };
}
