import { powerReader } from '../queue/capacity.js';
import type { Power, WorkerSettings } from '../queue/types.js';

interface Monitor {
  isOnBatteryPower(): boolean;
  on(event: 'on-ac' | 'on-battery' | 'resume' | 'suspend', listener: () => void): unknown;
  off(event: 'on-ac' | 'on-battery' | 'resume' | 'suspend', listener: () => void): unknown;
}

/** Use the in-process AC signal for ordinary tray operation, including remote snooze. */
export function desktopPower(monitor: Monitor, settings: () => WorkerSettings, details = powerReader()) {
  const changes = ['on-ac', 'on-battery', 'resume', 'suspend'] as const;
  for (const event of changes) monitor.on(event, details.reset);
  return {
    async read(): Promise<Power> {
      try {
        if (!monitor.isOnBatteryPower()) return { plugged: true };
      } catch {
        return {};
      }
      const { batteryCutoff, enabled, snooze } = settings();
      if (batteryCutoff === null || !enabled || snooze !== null) return { plugged: false };
      const sample = await details.read();
      // A missing or contradictory reading must never lift an active cutoff.
      return sample.plugged === false ? sample : {};
    },
    close() {
      for (const event of changes) monitor.off(event, details.reset);
      details.reset();
    },
  };
}
