import { activity, drain, publish, receive, respond, seed } from './host';
import { options, render, type ComponentChild } from 'preact';
import { useEffect } from 'react';
import { ComputeAlerts } from '../components/ComputeAlerts';
import { BackgroundMonitors } from '../BackgroundMonitors';
import { CoreRuntimeProvider, coreFeed, useCoreRuntime } from '../coreRuntime';
import { I18nProvider } from '../i18n';
import { trackWindowVisibility } from '../lib/windowVisibility';
import { useAppPreferences } from '../appPreferences';
import { invokeCommand } from '../native/commands';
import type { MonitorRequest } from '../native/types';
import { loadSystemRegion } from '../services/systemRegion';
import { installMonitorSettings } from '../services/savedStore';
import { markAlertRead, parseAlertHistory, removeAlerts, restoreAlerts, seeAlertsThrough, showUnreadAlertsInTray } from '../services/alertHistory';
import { presentAlertsInApp } from '../services/notify';
import { readPhoneAlertSecrets } from '../services/phoneAlerts';
import { machineHostsChanged } from '../services/machineHealth';
import { noteResetUsed, type ResetUse } from '../services/accountLimitHistory';
import { ensureAccountsLoaded, getAccountsSnapshot, loadAccountFiles, openAccounts, refreshAccountQuotas } from '../services/accountsStore';
import { quotaKey, renameClaudeAccountCacheKeys, type QuotaState } from '../services/quotaService';
import { renameQuotaCacheKeys, updateQuotaCache } from '../services/quotaCache';
import { loadFleetSources } from '../services/fleetBoard';
import { feeds } from './feeds';

function Service() {
  const { status } = useCoreRuntime();
  useEffect(() => coreFeed.set(status), [status]);
  const { quitGuard } = useAppPreferences();
  useEffect(() => { void invokeCommand('set_quit_guard', { enabled: quitGuard }); }, [quitGuard]);
  return <BackgroundMonitors compute={ComputeAlerts} coreReady={Boolean(status?.ready)} />;
}

function start(settings: Record<string, string>) {
  seed(settings);
  installMonitorSettings(settings);
  trackWindowVisibility();
  showUnreadAlertsInTray();
  presentAlertsInApp((alerts) => publish({ alerts }));
  void loadSystemRegion();
  // Every leaf returns null. Preact only needs somewhere to hold the tree, not a document
  // or a layout engine. Effects run at the end of the turn, never on an animation timer.
  options.requestAnimationFrame = (run) => queueMicrotask(run);
  const tree = <I18nProvider><CoreRuntimeProvider><Service /></CoreRuntimeProvider></I18nProvider>;
  render(tree as ComponentChild, {} as Element);
}

let subscriptions: (() => void)[] = [];
function detach() {
  for (const stop of subscriptions) stop();
  subscriptions = [];
  activity(false, false);
}

async function request(action: MonitorRequest) {
  switch (action.kind) {
    case 'attach':
      detach();
      subscriptions = feeds.map((feed) => feed.follow((name, data) => publish({ name, data })));
      activity(action.visible, action.focused);
      break;
    case 'activity':
      if (subscriptions.length) activity(action.visible, action.focused);
      break;
    case 'seen': seeAlertsThrough(action.at); break;
    case 'readAlert': markAlertRead(action.id); break;
    case 'removeAlerts': removeAlerts(action.ids); break;
    case 'restoreAlerts': restoreAlerts({ entries: parseAlertHistory(action.history).entries, order: action.order }); break;
    case 'hosts': machineHostsChanged(); break;
    case 'phone': await readPhoneAlertSecrets(); break;
    case 'board': await loadFleetSources(); break;
    case 'openAccounts': await openAccounts(); break;
    case 'ensure': await ensureAccountsLoaded(); break;
    case 'list': return loadAccountFiles({ quiet: action.quiet });
    case 'refresh': {
      const { files, disabled } = getAccountsSnapshot();
      const keys = new Set(action.keys);
      await refreshAccountQuotas([...files, ...disabled].filter((file) => keys.has(quotaKey(file))), { force: action.force });
      break;
    }
    case 'rename':
      renameQuotaCacheKeys(action.moves);
      renameClaudeAccountCacheKeys(action.moves);
      break;
    case 'reading': {
      // The window confirms and performs a reset. Only the resulting observation comes back;
      // there is deliberately no action in this protocol that can spend one.
      const used = action.used as (ResetUse & { atMs: number }) | null;
      if (used) noteResetUsed(action.key, used, used.atMs);
      const next = action.quota as QuotaState;
      updateQuotaCache((current) => {
        const previous = current[action.key];
        if (!previous || (previous.fetchedAt ?? 0) > (next.fetchedAt ?? 0)) return current;
        return { ...current, [action.key]: next };
      });
      break;
    }
  }
  return null;
}

/** Only the embedded entry is evaluated. Native input, including strings from other programs,
 * is always a JSON argument, never script text. */
export function turn(input?: string) {
  if (input === undefined) return drain();
  const message = JSON.parse(input) as Parameters<typeof receive>[0] & {
    settings?: Record<string, string>; detach?: boolean; request?: MonitorRequest; reply: number;
  };
  if (message.settings) start(message.settings);
  if (message.detach) detach();
  if (message.request) void request(message.request).then((value) => respond(message.reply, value), () => respond(message.reply, null, true));
  receive(message);
  return '';
}
