import { useEffect, useRef } from 'react';
import type { RunHarness } from '../native/types';
import { liveRefresh } from '../services/liveRefresh';
import { useAppPreferences } from '../appPreferences';
import { currentFleetBoard, currentFleetSources, loadFleetSources, recentSessionIds, useFleetBoard, waitingCount, workingByMachine } from '../services/fleetBoard';
import { ATTENTION_ALERT_AFTER_MS } from '../services/agentAttention';
import { isWindowHidden } from '../services/hiddenPace';
import { reportWorkingSessions } from '../services/pools';
import { getFleetTrayCounts, setT3ThreadsEnabled, setT3ThreadTitles, setTrayWaiting, T3_THREADS_UPDATED_EVENT } from '../services/fleetSources';
import { runHarnessesOff, setRunHarnessesOff } from '../services/runs';

/** New events from a machine's reporter, and new requests, which can end a wait or start work. */
const SOURCE_EVENTS = [T3_THREADS_UPDATED_EVENT, 'agent-attention-updated', 'usage-records-updated'];
const CHECK_THROTTLE_MS = 5_000;
/** Work goes quiet and turns go stale with nothing arriving, so the board is read on a timer too. */
const CHECK_INTERVAL_MS = 15_000;

/**
 * Headless: keeps the live board fresh for Sessions › Live and Home, and the number of sessions waiting on you beside
 * the tray icon, and each machine's working sessions for the pools. It keeps reading while the window is hidden, since
 * then the tray is all that shows, but once a minute (services/hiddenPace.ts), and at once when it shows. It tells the backend whether to read T3 Code's threads, which it does nothing about
 * until told.
 */
export function FleetMonitor() {
  const { fleetT3Threads, fleetT3Titles, runsToOrca } = useAppPreferences();
  const { board } = useFleetBoard();
  const checkRef = useRef<() => void>(() => undefined);
  const trayWaitingRef = useRef<number | null>(null);
  const updateTrayWaiting = (waiting: number) => {
    if (waiting === trayWaitingRef.current) return Promise.resolve();
    trayWaitingRef.current = waiting;
    return setTrayWaiting(waiting).catch((error) => {
      trayWaitingRef.current = null;
      console.warn('Failed to show the sessions waiting on you on the tray icon', error);
    });
  };

  useEffect(() => {
    const watch = liveRefresh(async (changed) => {
      // A count alone can't refresh pool slots or mature a reporter's Needs you alert.
      const previous = currentFleetSources();
      const waitingForAlert = previous?.attention.items.some((item) => previous.nowMs - item.sinceMs < ATTENTION_ALERT_AFTER_MS[item.kind]);
      if (document.hidden && !changed && previous && !waitingForAlert) {
        trayWaitingRef.current = (await getFleetTrayCounts()).waiting;
      } else {
        await loadFleetSources();
        const next = currentFleetBoard();
        if (next) await updateTrayWaiting(waitingCount(next));
      }
    }, SOURCE_EVENTS, CHECK_THROTTLE_MS, CHECK_INTERVAL_MS);
    checkRef.current = watch.check;
    return () => {
      checkRef.current = () => undefined;
      watch.stop();
    };
  }, []);

  // Told first, then read at once: switching it off drops what was read, and on reads it again.
  useEffect(() => {
    let stale = false;
    // Both settings change the same snapshot. Don't read it halfway through applying them.
    void Promise.allSettled([setT3ThreadsEnabled(fleetT3Threads), setT3ThreadTitles(fleetT3Titles)]).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') console.warn('Failed to apply T3 Code thread settings', result.reason);
      }
      if (!stale) checkRef.current();
    });
    return () => {
      stale = true;
    };
  }, [fleetT3Threads, fleetT3Titles]);

  // The native side picks members for runs, queued ones too, so it's told which harnesses are off.
  const harnessesOff = runHarnessesOff({ runsToOrca }).join(',');
  useEffect(() => {
    setRunHarnessesOff(harnessesOff ? (harnessesOff.split(',') as RunHarness[]) : [])
      .catch((error) => console.warn('Failed to tell Arbor which harnesses take runs', error));
  }, [harnessesOff]);

  // Snoozing, seeing a row and time passing change the count as much as a new read does.
  const waiting = board ? waitingCount(board) : null;
  useEffect(() => {
    if (!isWindowHidden() && waiting !== null) void updateTrayWaiting(waiting);
  }, [waiting]);

  // Pools count a machine's agents as its sessions working now, so they read the same as the sidebar and Home; the
  // native side picks for automations even while the window is hidden, which this keeps reporting through. The ids of
  // sessions just started let go of the slots the pools held for them.
  const working = board ? JSON.stringify({ counts: workingByMachine(board), seen: recentSessionIds(board) }) : null;
  const reportedRef = useRef<string | null>(null);
  useEffect(() => {
    if (working === null || working === reportedRef.current) return;
    reportedRef.current = working;
    const { counts, seen } = JSON.parse(working) as { counts: Record<string, number>; seen: string[] };
    reportWorkingSessions(counts, seen).catch((error) => {
      reportedRef.current = null;
      console.warn('Failed to tell the pools which sessions are working', error);
    });
  }, [working]);

  return null;
}
