import { hasMonitorService } from '../services/monitorLink';
import { useEffect } from 'react';
import {
  backgroundBootUrl,
  CARRY_KEY,
  hiddenAt,
  lookedAt,
  RELOAD_CHECK_MS,
  reloadBlock,
  SHOWN_TRACK,
  writeCarry,
  type AwayTrack,
} from '../services/backgroundReload';
import { packCarry, reloadHolds } from '../services/reloadHolds';
import { savesSettled } from '../services/savedStore';
import { readPageHolds, readWindowPlace } from './usePageRest';

/** Only the shell schedules this: a monitor-only page has nothing to release until first shown. */
export function useBackgroundReload() {
  useEffect(() => {
    if (hasMonitorService()) return;
    let disposed = false;
    let timer: number | undefined;
    let track: AwayTrack = SHOWN_TRACK;
    const hidden = () => document.visibilityState === 'hidden';
    const due = () => !disposed && hidden() && reloadBlock({ track, nowMs: Date.now(), page: readPageHolds(), holds: reloadHolds() }) === null;
    const look = () => {
      timer = window.setTimeout(() => void check(), RELOAD_CHECK_MS);
    };
    const check = async () => {
      timer = undefined;
      const place = await readWindowPlace();
      if (disposed || !hidden()) return;
      track = lookedAt(track, place, Date.now());
      if (due()) {
        // What the app is still saving lands first; then it's asked again, as the wait may have let something start.
        await savesSettled();
        if (due()) {
          try {
            window.sessionStorage.setItem(CARRY_KEY, writeCarry(packCarry(), Date.now()));
          } catch {
            /* nothing carried: it comes back on Home */
          }
          disposed = true;
          window.location.replace(backgroundBootUrl(window.location.href));
          return;
        }
      }
      if (!disposed && hidden() && timer === undefined) look();
    };
    const follow = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (!hidden()) {
        track = SHOWN_TRACK;
        return;
      }
      track = hiddenAt(track, Date.now());
      look();
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', follow);
    };
  }, []);
}
