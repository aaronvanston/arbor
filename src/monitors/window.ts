import { listen } from '@tauri-apps/api/event';
import { translate } from '../i18n';
import { onWindowActivity } from '../lib/windowVisibility';
import { invokeCommand } from '../native/commands';
import { readPageHolds } from '../hooks/usePageRest';
import { carriedHistory } from '../services/backgroundReload';
import { onMachineHostsSaved } from '../services/machineHealth';
import { askMonitors, connectMonitorService, tellMonitors, windowListening } from '../services/monitorLink';
import { presentMonitorAlerts, type InAppAlert } from '../services/notify';
import { reloadHolds } from '../services/reloadHolds';
import { savesSettled } from '../services/savedStore';
import { windowRelease } from '../services/windowRelease';
import { resetViewHistory, viewHistoryNow } from '../services/viewHistory';
import type { ExclusionChange } from '../services/extraModelAccess';
import { feeds } from './feeds';
import monitorMarks from './marks.json';

const activity = () => ({ visible: !document.hidden, focused: document.hasFocus() });
const held = () => Object.values(readPageHolds()).some(Boolean) || reloadHolds().length > 0;

async function watchClose() {
  const { close, cancel } = windowRelease(held, savesSettled, (ticket) =>
    invokeCommand('release_window', { ticket, history: JSON.stringify(viewHistoryNow()) }));
  await listen<number>('window-closed', ({ payload }) => close(payload));
  window.addEventListener('focus', cancel);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) cancel(); });
  windowListening('window-closed');
}

function marks(): Record<string, string> {
  const values: Record<string, string> = {};
  try {
    for (const name of monitorMarks) {
      const value = localStorage.getItem(name);
      if (value !== null) values[name] = value;
    }
  } catch { /* a window without local storage has no marks to migrate */ }
  return values;
}

type Update = { name: string; data: unknown } | { alerts: InAppAlert[] } | { access: ExclusionChange[] };

/** A cold page gets a fresh copy of the live stores. No monitors, command-line requests or
 * settings transfer ownership during this subscription. */
export async function connectWindow() {
  if (!await invokeCommand('start_monitors', { marks: marks() })) return;
  connectMonitorService();
  try {
    const history = await invokeCommand('window_history');
    const restored = history && carriedHistory(JSON.parse(history));
    if (restored) resetViewHistory(restored);
  } catch { /* A bad history starts on Home; it must not stop the window attaching. */ }
  await listen<Update>('monitor-data', ({ payload }) => {
    if ('alerts' in payload) presentMonitorAlerts(payload.alerts);
    else if ('access' in payload) void import('../components/extraModelAccessToast').then(({ announceAccessChanges }) => announceAccessChanges(payload.access, translate));
    else feeds.find((feed) => feed.name === payload.name)?.apply(payload.data);
  });
  onMachineHostsSaved(() => tellMonitors({ kind: 'hosts' }));
  const update = () => tellMonitors({ kind: 'activity', ...activity() });
  onWindowActivity(update);
  document.addEventListener('visibilitychange', update);
  // The service is already the owner. An interrupted attach can be retried without
  // installing a second copy of its rules or replaying an account operation.
  const attach = () => askMonitors({ kind: 'attach', ...activity() });
  await attach().catch(attach);
  await watchClose();
}
