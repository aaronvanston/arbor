import { useEffect, useMemo, useRef } from 'react';
import { invokeCommand } from '../native/commands';
import type { TrayRow } from '../native/types';
import { liveRefresh } from '../services/liveRefresh';
import { useAppPreferences } from '../appPreferences';
import { useI18n } from '../i18n';
import { compareFleetRows, fleetSessionName, useFleetBoard } from '../services/fleetBoard';
import { liveTrayRows, setLiveSessions, useLiveSessions, type TrayWaitingSession } from '../services/liveSessions';
import { machineNameIn, useMachineNames } from '../services/machineNames';
import { publishTrayRows } from '../services/trayMenu';

const USAGE_UPDATED_EVENT = 'usage-records-updated';
/** Records arrive every few seconds while agents run; the running sessions are checked at most this often. */
const CHECK_THROTTLE_MS = 10_000;
/** A session that goes quiet has to leave the board without a new record, so they're checked on a timer too. */
const CHECK_INTERVAL_MS = 30_000;

/**
 * Headless: keeps the running sessions fresh for Home's board and the tray menu. While the window is hidden it only
 * checks when the tray shows them, and then once a minute (services/hiddenPace.ts).
 */
export function LiveSessionsMonitor() {
  const { t } = useI18n();
  const { traySessions, sessionTitles } = useAppPreferences();
  const report = useLiveSessions();
  const { board, now } = useFleetBoard();
  const names = useMachineNames();
  const trayRef = useRef(traySessions);
  trayRef.current = traySessions;
  const checkRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    let disposed = false;
    const watch = liveRefresh(async () => {
      if (document.hidden && !trayRef.current) return;
      const next = await invokeCommand('get_live_sessions');
      if (!disposed) setLiveSessions(next);
    }, [USAGE_UPDATED_EVENT], CHECK_THROTTLE_MS, CHECK_INTERVAL_MS);
    checkRef.current = watch.check;
    watch.check();
    return () => {
      disposed = true;
      checkRef.current = () => undefined;
      watch.stop();
    };
  }, []);

  // Titles are read only while Settings › Harnesses' Session titles is on, and the native side drops them when it goes
  // off, so it's told on each change, and then the running sessions are read again. At launch it's only told when it's
  // on: the native side starts with titles off, and only this turns them on.
  const titlesToldRef = useRef(false);
  useEffect(() => {
    let stale = false;
    const changed = titlesToldRef.current;
    titlesToldRef.current = true;
    if (!changed && !sessionTitles) return;
    invokeCommand('set_session_titles', { enabled: sessionTitles })
      .catch((error) => console.warn('Failed to turn reading session titles on or off', error))
      .finally(() => {
        if (!stale && changed) checkRef.current();
      });
    return () => {
      stale = true;
    };
  }, [sessionTitles]);

  const waiting = useMemo((): TrayWaitingSession[] => (board?.rows ?? [])
    .filter((row) => row.countsAsWaiting && (row.status === 'approval' || row.status === 'question'))
    .sort(compareFleetRows)
    .map((row) => ({ name: fleetSessionName(row, t), status: row.status === 'approval' ? 'approval' : 'question', machine: row.machine, sinceMs: row.sinceMs })), [board, t]);
  const trayKey = useMemo(
    () => (traySessions ? JSON.stringify(liveTrayRows(report, waiting, t, { nowMs: now, machineName: (machine) => machineNameIn(names, machine) })) : '[]'),
    [names, now, report, traySessions, waiting, t],
  );
  useEffect(() => {
    publishTrayRows('sessions', JSON.parse(trayKey) as TrayRow[]);
  }, [trayKey]);

  return null;
}
