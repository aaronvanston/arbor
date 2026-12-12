import { useEffect } from 'react';
import { IN_REAL_SHELL } from '../services/realShell';
import { invokeCommand } from '../native/commands';
import {
  backgroundBootUrl,
  CARRY_KEY,
  hiddenAt,
  lookedAt,
  RELOAD_CHECK_MS,
  REST_WINDOW_MS,
  reloadBlock,
  SHOWN_TRACK,
  writeCarry,
  type AwayTrack,
} from '../services/backgroundReload';
import { packCarry, reloadHolds } from '../services/reloadHolds';
import { savesSettled } from '../services/savedStore';
import { readPageHolds, readWindowPlace } from './usePageRest';

/**
 * Offer a closed Mac window a fresh webview after two minutes. Minimized windows, and browsers
 * without a native replacement, still use the half-hour navigation fallback. A monitor-only
 * page has nothing to release until the window has actually been shown.
 */
export function useBackgroundReload() {
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let track: AwayTrack = SHOWN_TRACK;
    const hidden = () => document.visibilityState === 'hidden';
    const due = (afterMs?: number) => !disposed && hidden() && reloadBlock({ track, nowMs: Date.now(), afterMs, page: readPageHolds(), holds: reloadHolds() }) === null;
    const look = (ms = RELOAD_CHECK_MS) => {
      timer = window.setTimeout(() => void check(), ms);
    };
    const check = async () => {
      timer = undefined;
      const place = await readWindowPlace();
      if (disposed || !hidden()) return;
      track = lookedAt(track, place, Date.now());
      if (IN_REAL_SHELL && due(REST_WINDOW_MS)) {
        const id = await invokeCommand('prepare_window_rest').catch(() => null);
        if (id !== null) {
          // The old window stays fully functional while the new one loads. Check the holds
          // again, including a CLI request or a save started in the meantime.
          await savesSettled();
          const carry = due(REST_WINDOW_MS) ? writeCarry(packCarry(), Date.now()) : null;
          if (await invokeCommand('finish_window_rest', { id, carry }).catch(() => false)) return;
        }
      }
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
      look(IN_REAL_SHELL ? REST_WINDOW_MS : RELOAD_CHECK_MS);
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
