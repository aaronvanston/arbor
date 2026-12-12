import { coreFeed } from '../coreRuntime';
import { accountFeed } from '../services/accountsStore';
import { resetFeed } from '../services/accountLimitHistory';
import { capFailureFeed } from '../services/accountReserves';
import { automationsFeed } from '../services/automations';
import { boardFeed } from '../services/fleetBoard';
import { healthFeed } from '../services/fleetHealth';
import { heavyFeed } from '../services/heavySessions';
import { limitHistoryFeed } from '../services/limitsHistory';
import { sessionsFeed } from '../services/liveSessions';
import { phoneFeed } from '../services/phoneAlerts';
import { statusFeed } from '../services/providerStatus';
import { checksFeed } from '../services/proxyChecks';
import { quotaFeed } from '../services/quotaCache';
import { replaceEqualDeep } from '../services/stableValue';

/** Read models, not saved settings. In particular no fleet rows or titles are parked in Rust
 * waiting for a future window. Subscribe on attach, send changes only, disconnect on destroy. */
function feed<T>(name: string, store: { get: () => T; set: (value: T) => void; subscribe: (fn: () => void) => () => void }) {
  return {
    name,
    follow(send: (name: string, value: unknown) => void) {
      const publish = () => send(name, store.get());
      publish();
      return store.subscribe(publish);
    },
    apply(value: unknown) {
      const before = store.get();
      const next = replaceEqualDeep(before, value as T);
      if (before !== next) store.set(next);
    },
  };
}

export const feeds = [
  feed('core', coreFeed), feed('accounts', accountFeed), feed('quotas', quotaFeed), feed('failures', capFailureFeed), feed('resets', resetFeed),
  feed('history', limitHistoryFeed), feed('statuses', statusFeed), feed('health', healthFeed), feed('board', boardFeed), feed('sessions', sessionsFeed),
  feed('heavy', heavyFeed), feed('checks', checksFeed), feed('automations', automationsFeed), feed('phone', phoneFeed),
];
