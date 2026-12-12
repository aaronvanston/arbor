import { listen } from '@tauri-apps/api/event';
import { onWindowActivity } from '../lib/windowVisibility';
import { isWindowInBackground, throttleWaitMs } from './hiddenPace';

/** One timer for both silence and bursts, one read in flight. The first event pulls the next poll
 * forward; more events only set a dirty bit. Preference changes and focus bypass the throttle. */
export function liveRefresh(read: (changed: boolean) => Promise<void>, events: string[], throttleMs: number, intervalMs: number) {
  let stopped = false;
  let running = false;
  let dirty = false;
  let urgent = false;
  let last = Date.now();
  let timer: number | undefined;
  const schedule = () => {
    window.clearTimeout(timer);
    if (stopped || running) return;
    const delay = throttleWaitMs(last, Date.now(), dirty ? throttleMs : intervalMs, isWindowInBackground());
    timer = window.setTimeout(() => void check(), delay);
  };
  const check = async () => {
    if (stopped) return;
    if (running) {
      urgent = true;
      return;
    }
    window.clearTimeout(timer);
    const changed = dirty;
    dirty = urgent = false;
    last = Date.now();
    running = true;
    try {
      await read(changed);
    } catch {
      // Keep the last tray report; a failed read is retried on the next tick.
    } finally {
      running = false;
      if (urgent) void check();
      else schedule();
    }
  };
  const force = () => {
    dirty = true;
    void check();
  };
  const stop = onWindowActivity((front) => {
    if (front) force();
    else {
      urgent = false;
      schedule();
    }
  });
  const listeners = events.map((event) => listen(event, () => {
    if (dirty) return;
    dirty = true;
    schedule();
  }).catch(() => undefined));
  return {
    check: force,
    stop() {
      stopped = true;
      window.clearTimeout(timer);
      stop();
      for (const listener of listeners) void listener.then((off) => off?.());
    },
  };
}
