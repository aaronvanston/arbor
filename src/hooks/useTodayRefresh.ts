import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { isWindowInFront, onWindowActivity } from '../lib/windowVisibility';

/** Both Home summaries roll forward together. While away a whole stream of events costs one dirty bit. */
export function useTodayRefresh(load: () => Promise<void>, waiting = false) {
  useEffect(() => {
    if (waiting) return;
    let stopped = false;
    let dirty = false;
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = undefined;
      dirty = !isWindowInFront(document);
      if (!dirty && !stopped) void load();
    };
    const stop = onWindowActivity((front) => {
      if (front && dirty) refresh();
    });
    const updates = listen('usage-records-updated', () => {
      if (stopped || dirty) return;
      dirty = true;
      if (isWindowInFront(document)) timer = window.setTimeout(refresh, 10_000);
    }).catch(() => undefined);
    // Read once even if the initial paint precedes the first focus event.
    void load();
    const tick = window.setInterval(refresh, 5 * 60_000);
    return () => {
      stopped = true;
      stop();
      void updates.then((off) => off?.());
      window.clearInterval(tick);
      window.clearTimeout(timer);
    };
  }, [load, waiting]);
}
