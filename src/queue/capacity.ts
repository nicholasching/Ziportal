import { availableParallelism, cpus, freemem, loadavg, totalmem } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Capacity, HostSample, Power, WorkerSettings } from './types.js';
import { atomic } from './db.js';
import { ensure, positive, seconds, snoozeValue } from './validation.js';

const defaults: WorkerSettings = {
  enabled: true,
  snooze: null,
  batteryCutoff: null,
  cpu: null,
  memoryMb: null,
};

export function getWorkerSettings(db: DatabaseSync): WorkerSettings {
  db.exec(
    'CREATE TABLE IF NOT EXISTS queue_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL) STRICT',
  );
  const row = db.prepare('SELECT value FROM queue_settings WHERE id=1').get();
  return row ? JSON.parse(String(row.value)) : { ...defaults };
}

export function setWorkerSettings(db: DatabaseSync, patch: Partial<WorkerSettings>): WorkerSettings {
  return atomic(db, () => {
    ensure(
      Object.keys(patch).every((key) => key === 'maxSeconds' || Object.hasOwn(defaults, key)),
      'Invalid worker setting',
    );
    const next = { ...getWorkerSettings(db), ...patch };
    ensure(typeof next.enabled === 'boolean', 'Invalid test switch');
    if (next.snooze !== null) snoozeValue(next.snooze);
    if (next.cpu !== null) positive(next.cpu, 'CPU override');
    if (next.memoryMb !== null) positive(next.memoryMb, 'memory override');
    if (next.maxSeconds != null) seconds(next.maxSeconds);
    if (next.batteryCutoff !== null) ensure(positive(next.batteryCutoff, 'battery cutoff', 0) <= 100);
    db.prepare('INSERT OR REPLACE INTO queue_settings(id,value) VALUES(1,?)').run(JSON.stringify(next));
    return next;
  });
}

function counters() {
  let total = 0,
    idle = 0;
  for (const { times } of cpus()) {
    total += times.user + times.sys + times.nice + times.irq + times.idle;
    idle += times.idle;
  }
  return { total, idle, at: performance.now() };
}

// Windows loadavg() is always zero. Sample host-wide CPU time deltas instead.
let previous = process.platform === 'win32' ? counters() : undefined;
let busyFraction = 0.25;
function cpuLoad(cpu: number): number {
  if (!previous) return loadavg()[0];
  if (performance.now() - previous.at >= 500) {
    const current = counters();
    const total = current.total - previous.total;
    if (total > 0) busyFraction = Math.min(1, Math.max(0, 1 - (current.idle - previous.idle) / total));
    previous = current;
  }
  return busyFraction * cpu;
}

export function sampleHost(): HostSample {
  const mb = 1024 ** 2;
  const cpu = availableParallelism();
  const total = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  // On macOS free pages alone can exclude substantial reclaimable cache.
  const available = process.availableMemory() || freemem();
  return {
    cpu,
    load: cpuLoad(cpu),
    totalMb: Math.floor(total / mb),
    freeMb: Math.floor(Math.min(total, available) / mb),
  };
}

export function autoCapacity(sample: HostSample, settings: Partial<WorkerSettings> = {}): Capacity {
  const ceiling = Math.min(sample.cpu, settings.cpu ?? Math.max(1, Math.floor(sample.cpu * 0.75)));
  const memory = Math.min(sample.totalMb, settings.memoryMb ?? Math.floor(sample.totalMb * 0.75));
  const cpu = Math.max(0, Math.min(ceiling, Math.ceil(sample.cpu - sample.load)));
  const memoryMb = Math.max(0, Math.min(memory, Math.floor(sample.freeMb * 0.9)));
  return {
    cpu,
    memoryMb,
    limiting: cpu < ceiling ? 'CPU load' : memoryMb < memory ? 'Available memory' : 'Configured capacity',
  };
}

const exec = promisify(execFile);

/** Query the operating system with a fixed command and no user-supplied arguments. */
async function queryPower(): Promise<Power> {
  let power: Power = {};
  try {
    const options = { timeout: 3000, windowsHide: true, encoding: 'utf8' } as const;
    if (process.platform === 'darwin') {
      const { stdout } = await exec('/usr/bin/pmset', ['-g', 'batt'], options);
      const percent = stdout.match(/(\d+)%/);
      if (stdout.includes('AC Power')) power.plugged = true;
      if (stdout.includes('Battery Power')) power.plugged = false;
      if (percent) power.percent = Number(percent[1]);
    } else if (process.platform === 'win32') {
      const executable = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const { stdout } = await exec(
        executable,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.SystemInformation]::PowerStatus; ' +
            'Write-Output $p.PowerLineStatus; Write-Output ([int]($p.BatteryLifePercent*100))',
        ],
        options,
      );
      const [ac, percentage] = stdout.trim().split(/\s+/);
      if (ac === 'Online' || ac === 'Offline') power.plugged = ac === 'Online';
      if (Number(percentage) >= 0 && Number(percentage) <= 100) power.percent = Number(percentage);
    }
  } catch {
    // Unknown readings cannot satisfy a battery gate or clear an until-plugged snooze.
  }
  return power;
}

/** Share a single OS query across workers and views. Discard replies from before a power change. */
export function powerReader(probe: () => Promise<Power> = queryPower, now = Date.now) {
  let cached: { at: number; result: Promise<Power> } | undefined;
  const current = (start: number, end: number) => end >= start && end - start < 5000;
  return {
    read(): Promise<Power> {
      const at = now();
      if (cached && current(cached.at, at)) return cached.result;
      const result: Promise<Power> = probe()
        .then((power) => (cached?.result === result && current(at, now()) ? power : {}))
        .catch(() => ({}));
      cached = { at, result };
      return result;
    },
    reset() {
      cached = undefined;
    },
  };
}

export const detectPower = powerReader().read;

export function availability(
  db: DatabaseSync,
  now: number,
  power: Power,
): { settings: WorkerSettings; unavailable?: string } {
  let settings = getWorkerSettings(db);
  const elapsed = (s: WorkerSettings) =>
    (s.snooze === 'plugged' && power.plugged) || (typeof s.snooze === 'number' && s.snooze <= now);
  if (elapsed(settings)) {
    settings = atomic(db, () => {
      const current = getWorkerSettings(db);
      return elapsed(current) ? setWorkerSettings(db, { snooze: null }) : current;
    });
  }
  if (!settings.enabled) return { settings, unavailable: 'Testing off' };
  if (settings.snooze !== null) return { settings, unavailable: 'Snoozed' };
  if (settings.batteryCutoff !== null && !power.plugged) {
    if (power.plugged === undefined || power.percent === undefined)
      return { settings, unavailable: 'Unknown power state' };
    if (power.percent <= settings.batteryCutoff) return { settings, unavailable: 'Battery cutoff' };
  }
  return { settings };
}
