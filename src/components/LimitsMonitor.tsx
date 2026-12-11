import { useEffect, useMemo, useRef } from 'react';
import { invokeCommand } from '../native/commands';
import { useI18n } from '../i18n';
import { useAppPreferences } from '../appPreferences';
import { recordLimitReadings, unrecordedLimitReadings } from '../services/accountLimitHistory';
import { freshQuotas, partialHeadline, useAccountLimitPrefs, type PaceTone } from '../services/accountLimits';
import { getAccountReserves, useAccountReserves } from '../services/accountReserves';
import { getShelf, nextShelf, outOfPool, setShelf } from '../services/accountShelf';
import { afterLaunch } from '../services/launchSettle';
import { providersWithNewAccounts, useModelAccess, useReservePolicies } from '../services/extraModelHold';
import { resolveAccountProfile, useAccountProfiles } from '../services/accountProfiles';
import { useAccountOrder } from '../services/accountOrder';
import { ensureAccountsLoaded, getAccountsSnapshot, loadAccountFiles, refreshAccountQuotas, useAccountsStore } from '../services/accountsStore';
import { expiringCapacity, nextExpiringNotifications, type ExpiringCapacity } from '../services/expiringCapacity';
import { recordLimitSample } from '../services/limitsHistory';
import type { ForecastAlert } from '../services/limitForecast';
import { liftedRests, LIFTED_MIN_PERCENT } from '../services/liftedRests';
import { notify } from '../services/notify';
import { nextPassedOverAlerts, passedOverAccounts, PASSED_OVER_LOOKBACK_MS, PASSED_OVER_MIN_LEFT, type RankedAccount } from '../services/passedOver';
import { authFileAvailability, limitRestsEndAt, parseAuthFilePriority } from '../services/authFiles';
import { nextOutageNotifications, outageNotification } from '../services/outageAlerts';
import { formatResetCountdown, providerLabel, providerLimits, type ProviderLimit } from '../services/providerLimits';
import {
  activeStatus,
  isStatusProvider,
  refreshProviderStatuses,
  retainProviderStatuses,
  STATUS_POLL_INTERVAL_MS,
  useProviderStatuses,
  worstIndicator,
  type StatusIndicator,
  type StatusProvider,
} from '../services/providerStatus';
import { statusSummary } from '../services/providerStatusText';
import { useQuotaCache } from '../services/quotaCache';
import { applyRoutingPlan, routingCandidates, routingPlan, useRoutingAuto, type RoutingItem } from '../services/quotaRouting';
import { usableRow } from '../services/limitWindows';
import { clearProxyRest, fileName, providerForFile, quotaKey, type QuotaProvider } from '../services/quotaService';
import { useQuotaClock } from '../services/quotaTime';
import { formatDateTime, formatDuration, formatWhen } from '../lib/format';
import type { TrayDot, TrayRow } from '../native/types';
import { publishTrayRows } from '../services/trayMenu';
import { pushToTray } from '../services/bootMode';
import { nextResetNotifications, type ResetReady } from '../services/resetReadiness';
import { resetKindName } from '../services/resetKinds';

const NOTIFIED_KEY = 'arbor.limits-notified.v1';
const RESET_NOTIFIED_KEY = 'arbor.reset-notified.v1';
const EXPIRING_NOTIFIED_KEY = 'arbor.expiring-notified.v1';
const FORECAST_NOTIFIED_KEY = 'arbor.forecast-notified.v1';
/** How far ahead the alert's forecast looks: past the day it warns about, so a reset just after shows. */
const FORECAST_ALERT_HORIZON_DAYS = 2;
const OUTAGE_NOTIFIED_KEY = 'arbor.outage-notified.v1';
const PASSED_OVER_NOTIFIED_KEY = 'arbor.passed-over-notified.v1';
/** When each account was last seen with a limit out: ids and times only. */
const SEEN_OUT_KEY = 'arbor.limit-out-seen.v1';
/** How often each provider's accounts are checked for one passed over: it reads two days of limit history. */
const PASSED_OVER_CHECK_MS = 30 * 60_000;
/** The first check waits this long after the window loads: nothing about a stretch of hours needs reading at launch. */
const PASSED_OVER_FIRST_CHECK_MS = 5 * 60_000;
/** More at once would be noise; the banner names them all. */
const MAX_OUTAGE_NOTIFICATIONS = 3;
const TRAY_SUMMARY_MAX = 64;
/** A provider's status line in the tray takes the icon dot's color: red for an outage, amber for trouble, gray for maintenance. */
const STATUS_DOT: Record<StatusIndicator, TrayDot> = { none: 'green', minor: 'amber', unknown: 'amber', major: 'red', critical: 'red', maintenance: 'gray' };
const severity: Record<PaceTone, number> = { muted: 0, success: 1, warning: 2, error: 3 };

const readStored = <T,>(key: string): Record<string, T> => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, T>;
  } catch {
    return {};
  }
};
const writeStored = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* keep in memory */
  }
};

const lowerFirst = (value: string) => value.charAt(0).toLowerCase() + value.slice(1);
const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

/** Decides whether a pace change deserves a notification: crossing into amber/red, or headroom coming back. */
export function notificationKind(previous: PaceTone | undefined, next: PaceTone): 'warning' | 'error' | 'recovered' | null {
  if (previous === undefined || next === 'muted' || previous === next) return null;
  if (next === 'error') return 'error';
  if (next === 'warning' && severity[previous] < severity.warning) return 'warning';
  if (next === 'success' && severity[previous] >= severity.warning) return 'recovered';
  return null;
}

type PaceNotice = ReturnType<typeof notificationKind>;

/**
 * What a provider's pace does now. `saved` is the level it last settled on, `lastFresh` the pace of the accounts
 * still read at the previous look and `next` their pace now. `held` is the pace with the limits held over from
 * before a failed check, while those still hold (see `staleHoldMs`), else null.
 *
 * Leaving out a held-over account can skew the remaining pool either way: dropping a depleted account makes the rest
 * look healthier ("back on track" from a failed check), while dropping a healthy account makes the rest look critical
 * ("0% left · 1 of 5 reporting" from a transient 429). While held-over limits hold, the pool's pace stays bounded by
 * `held`: it neither eases below `held` nor escalates above it, though a genuine rise in `held` itself still notifies.
 * A rise among the accounts still read below or at `held` is measured from their own last pace, so a new run on
 * another account still notifies.
 *
 * `regrouped` is set when the accounts counted changed since the last look: one turned off or on, by hand or at a cap,
 * signed in or removed. The pooled pace then moves because of who's counted, not how fast limits run down, so it
 * settles on the new pace without a word.
 */
export function paceStep(
  saved: PaceTone | undefined,
  lastFresh: PaceTone | undefined,
  next: PaceTone,
  held: PaceTone | null,
  regrouped = false,
): { saved: PaceTone | undefined; kind: PaceNotice } {
  if (next === 'muted') return { saved, kind: null };
  if (saved === undefined || regrouped) return { saved: next, kind: null };
  const hold = held && held !== 'muted' ? held : null;
  const effective = hold !== null && severity[next] > severity[hold] ? hold : next;
  const rose = hold !== null
    && severity[next] <= severity[hold]
    && lastFresh !== undefined
    && severity[next] > severity[lastFresh]
    ? notificationKind(lastFresh, next)
    : null;
  if (severity[effective] > severity[saved]) return { saved: effective, kind: notificationKind(saved, effective) };
  if (effective === saved || (hold !== null && severity[effective] < severity[hold])) return { saved, kind: rose };
  return { saved: effective, kind: notificationKind(saved, effective) };
}

/**
 * How long held-over limits keep a provider's pace from coming down and its sparkline from moving: a check or two,
 * the flaky stretch they are kept for. Past that the accounts still read decide.
 */
export const staleHoldMs = (refreshIntervalMinutes: number) => 2 * (refreshIntervalMinutes > 0 ? refreshIntervalMinutes : 15) * 60_000;

/** Whether a provider's held-over limits still hold, by when the latest of them started failing. */
export const staleHolds = (stale: ProviderLimit['stale'], nowMs: number, holdMs: number) =>
  stale !== null && nowMs - stale.latestSinceMs < holdMs;

/**
 * Headless companion to the sidebar: polls limits and the providers' status pages in the background,
 * mirrors both into the tray menu, records history for the sparklines and each account's limits, keeps
 * the suggested routing priorities applied where that is switched on, has the proxy stop resting an account whose
 * limit was refilled, and raises native notifications on pace changes, when a reset can get an account past a limit,
 * when capacity is about to reset unused, when an account goes unused and when a status page reports a new incident.
 */
export function LimitsMonitor({ coreReady }: { coreReady: boolean }) {
  const { t } = useI18n();
  const preferences = useAppPreferences();
  const { files, disabled, loaded, error: accountsError, listedAt } = useAccountsStore();
  const quotas = useQuotaCache();
  const profiles = useAccountProfiles();
  const order = useAccountOrder();
  const prefs = useAccountLimitPrefs();
  const statuses = useProviderStatuses();
  const routingAuto = useRoutingAuto();
  const reserves = useAccountReserves();
  const modelAccess = useModelAccess();
  const reservePolicies = useReservePolicies();
  const now = useQuotaClock();
  const lastRefreshRef = useRef(0);
  const notifiedRef = useRef<Record<string, PaceTone>>(typeof localStorage === 'undefined' ? {} : readStored<PaceTone>(NOTIFIED_KEY));
  const resetNotifiedRef = useRef<Record<string, true>>(typeof localStorage === 'undefined' ? {} : readStored<true>(RESET_NOTIFIED_KEY));
  const expiringNotifiedRef = useRef<Record<string, number>>(typeof localStorage === 'undefined' ? {} : readStored<number>(EXPIRING_NOTIFIED_KEY));
  const outageNotifiedRef = useRef<Record<string, number>>(typeof localStorage === 'undefined' ? {} : readStored<number>(OUTAGE_NOTIFIED_KEY));
  const forecastNotifiedRef = useRef<Record<string, number>>(typeof localStorage === 'undefined' ? {} : readStored<number>(FORECAST_NOTIFIED_KEY));
  // Each provider's latest refresh the alert's forecast was worked out for, so it reads the history once a refresh.
  const forecastReadRef = useRef<Record<string, number>>({});

  const limits = useMemo(() => providerLimits(files, quotas, profiles, prefs, now, order), [files, quotas, profiles, prefs, now, order]);
  // What alerts and routing act on: limits held over from before a failed check read as unknown.
  const freshCache = useMemo(() => freshQuotas(quotas), [quotas]);
  const freshLimits = useMemo(() => providerLimits(files, freshCache, profiles, prefs, now, order), [files, freshCache, profiles, prefs, now, order]);

  // Background polling. While the window is hidden it carries on only for the tray menu, notifications,
  // automatic routing and account caps, which use the limits without the window; otherwise it pauses and
  // catches up when the window is shown.
  const pollWhileHidden = preferences.trayLimits || preferences.limitNotifications || preferences.resetNotifications
    || preferences.expiringNotifications || preferences.forecastAlerts || preferences.passedOverNotifications || Object.values(routingAuto).some(Boolean) || Object.keys(reserves.caps).length > 0
    // An extra model only some accounts have: their reserves for it are kept by the limits.
    || Object.values(modelAccess.access).some((models) => Object.values(models).includes('no'));
  // The shelf follows the account list: an account turned off by hand, however it was, goes on it, and comes off when
  // it's back on. Only a listing that loaded says which are off. Nothing on screen waits on it, so it's saved after
  // launch.
  useEffect(() => {
    if (!loaded || accountsError) return;
    let current = true;
    void afterLaunch().then(() => {
      if (!current) return;
      const shelf = getShelf();
      const next = nextShelf(shelf, { on: files.map(quotaKey), off: disabled.map(quotaKey) }, reserves.paused, Date.now());
      if (next !== shelf) setShelf(next);
    });
    return () => { current = false; };
  }, [files, disabled, loaded, accountsError, reserves.paused]);

  useEffect(() => {
    const intervalMs = preferences.refreshIntervalMinutes * 60_000;
    if (!coreReady || intervalMs <= 0) return;
    void ensureAccountsLoaded();
    const refresh = () => {
      if (document.visibilityState !== 'visible' && !pollWhileHidden) return;
      lastRefreshRef.current = Date.now();
      const { files: listed, disabled: off } = getAccountsSnapshot();
      // Turned-off accounts are only shown, never acted on, so they're read only while the window is.
      void refreshAccountQuotas(document.visibilityState === 'visible' ? [...listed, ...off] : listed);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshRef.current >= intervalMs) refresh();
    };
    lastRefreshRef.current = Date.now();
    const timer = setInterval(refresh, intervalMs);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [coreReady, preferences.refreshIntervalMinutes, pollWhileHidden]);

  // Status pages for the providers that have accounts. They are public and don't go through the core.
  const statusKey = useMemo(
    () => [...new Set(files.map(providerForFile).filter(isStatusProvider))].sort().join(','),
    [files],
  );
  useEffect(() => {
    const providers = preferences.providerStatus && statusKey ? (statusKey.split(',') as StatusProvider[]) : [];
    retainProviderStatuses(providers);
    if (!providers.length) return;
    void refreshProviderStatuses(providers);
    const timer = setInterval(() => void refreshProviderStatuses(providers), STATUS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [preferences.providerStatus, statusKey]);

  // Providers whose figure includes held-over limits that still hold, with the pace those give it.
  const holdMs = staleHoldMs(preferences.refreshIntervalMinutes);
  const heldPaces = limits.filter((limit) => staleHolds(limit.stale, now, holdMs)).map((limit) => `${limit.provider}:${limit.pace.tone}`).join(',');

  // History samples for the sparklines, of the accounts still read. While held-over limits hold, a provider waits
  // for a good check rather than record the jump from leaving an account out.
  useEffect(() => {
    const held = new Set(heldPaces.split(',').map((item) => item.split(':')[0]));
    freshLimits.forEach((limit) => {
      if (!limit.loading && !held.has(limit.provider)) recordLimitSample(limit.provider, limit.headline.percent);
    });
  }, [freshLimits, heldPaces]);

  // Each account's limits after every refresh, kept for the capacity report.
  const recordedLimitsRef = useRef<Record<string, number>>({});
  useEffect(() => {
    const { readings, recorded } = unrecordedLimitReadings(files, quotas, recordedLimitsRef.current);
    recordedLimitsRef.current = recorded;
    void recordLimitReadings(readings);
  }, [files, quotas]);

  // Tray menu rows. A provider mid-refresh keeps its last published row so the menu never shows a half-pooled figure.
  const trayRowRef = useRef<Partial<Record<string, TrayRow>>>({});
  const trayRows = useMemo((): TrayRow[] => {
    if (!preferences.trayLimits) return [];
    return limits.flatMap((limit) => {
      const held = trayRowRef.current[limit.provider];
      if (limit.loading) return held ? [held] : [];
      if (limit.headline.percent === null) {
        delete trayRowRef.current[limit.provider];
        return [];
      }
      // Absolute reset times stay correct in the tray while the window is hidden for hours.
      const resetAt = limit.headline.nextResetMs ? formatDateTime(limit.headline.nextResetMs) : '';
      const text = [
        t('tray.limitLine', { provider: providerLabel[limit.provider], percent: Math.round(limit.headline.percent) }),
        partialHeadline(limit.headline) ? t('accounts.headline.reporting', { reporting: limit.headline.reporting, total: limit.headline.total }) : '',
        resetAt ? t('tray.resetsAt', { time: resetAt }) : '',
        limit.pace.tone === 'error' ? t('tray.pace.critical') : limit.pace.tone === 'warning' ? t('tray.pace.ahead') : '',
        limit.stale ? t('tray.asOf', { time: formatWhen(limit.stale.asOfMs, { now }) }) : '',
      ].filter(Boolean).join(' · ');
      const dot: TrayDot = limit.stale ? 'gray' : limit.pace.tone === 'error' ? 'red' : limit.pace.tone === 'warning' ? 'amber' : 'green';
      const row = { text, dot };
      trayRowRef.current[limit.provider] = row;
      return [row];
    });
  }, [limits, preferences.trayLimits, now, t]);
  const activeStatuses = useMemo(() => {
    if (!preferences.providerStatus) return [];
    return (['claude', 'codex'] as const).flatMap((provider) => {
      const status = activeStatus(statuses[provider], now);
      return status ? [{ provider, status }] : [];
    });
  }, [preferences.providerStatus, statuses, now]);
  const statusRows = activeStatuses.map(({ provider, status }): TrayRow => ({
    text: t('tray.status', { provider: providerLabel[provider], summary: truncate(statusSummary(status, t), TRAY_SUMMARY_MAX) }),
    dot: STATUS_DOT[status.indicator],
  }));
  const trayKey = JSON.stringify([...trayRows, ...statusRows]);
  useEffect(() => {
    publishTrayRows('limits', JSON.parse(trayKey) as TrayRow[]);
  }, [trayKey]);
  const trayIndicator = worstIndicator(activeStatuses.map(({ status }) => status.indicator));
  useEffect(() => {
    pushToTray('status', trayIndicator === 'none', () => {
      invokeCommand('set_tray_status', { indicator: trayIndicator }).catch((error) => console.warn('Failed to update the tray icon', error));
    });
  }, [trayIndicator]);

  // Native notifications on pace transitions.
  const freshPaceRef = useRef<Record<string, PaceTone>>({});
  // Which accounts each provider's pace counted at the last look, so a change in who's counted isn't news.
  const countedRef = useRef<Record<string, string>>({});
  useEffect(() => {
    if (!preferences.limitNotifications) return;
    const pending: { id: string; provider: string; kind: 'warning' | 'error' | 'recovered'; percent: number; reporting: string; countdown: string }[] = [];
    let changed = false;
    const held = new Map(heldPaces ? heldPaces.split(',').map((item) => item.split(':') as [string, PaceTone]) : []);
    freshLimits.forEach((limit) => {
      if (limit.loading || limit.headline.percent === null) return;
      const previous = notifiedRef.current[limit.provider];
      const next = limit.pace.tone;
      const counted = limit.accounts.map((account) => account.key).sort().join('\n');
      const regrouped = countedRef.current[limit.provider] !== undefined && countedRef.current[limit.provider] !== counted;
      countedRef.current[limit.provider] = counted;
      const { saved, kind } = paceStep(previous, freshPaceRef.current[limit.provider], next, held.get(limit.provider) ?? null, regrouped);
      if (next !== 'muted') freshPaceRef.current[limit.provider] = next;
      if (saved !== undefined && saved !== previous) {
        notifiedRef.current[limit.provider] = saved;
        changed = true;
      }
      if (kind) {
        pending.push({
          id: limit.provider,
          provider: providerLabel[limit.provider],
          kind,
          percent: Math.round(limit.headline.percent),
          reporting: partialHeadline(limit.headline) ? t('accounts.headline.reporting', { reporting: limit.headline.reporting, total: limit.headline.total }) : '',
          countdown: formatResetCountdown(limit.headline.nextResetMs, now),
        });
      }
    });
    if (changed) writeStored(NOTIFIED_KEY, notifiedRef.current);
    void notify(pending.map((item) => {
      const reset = item.countdown ? `${t('accounts.resetsIn', { time: item.countdown })}.` : '';
      return {
        title: t(`notifications.${item.kind}.title`, { provider: item.provider }),
        body: [t(`notifications.${item.kind}.body`, { provider: item.provider, percent: item.percent }), item.reporting ? `${item.reporting}.` : '', reset].filter(Boolean).join(' '),
        kind: item.kind === 'error' ? 'limitCritical' : item.kind === 'warning' ? 'limitWarning' : 'limitRecovered',
        urgent: item.kind === 'error',
        // Each kind has its own title, so the provider is what makes "back on track" news between two warnings.
        subject: { provider: item.id },
      };
    }));
  }, [freshLimits, heldPaces, preferences.limitNotifications, now, t]);

  // Native notifications when an account reaches a limit that a reset can refill, once per stretch at the limit.
  // Waiting for a refresh round to finish lets accounts that get there together share one notification per provider.
  useEffect(() => {
    if (!preferences.resetNotifications) return;
    if (files.some((file) => quotas[quotaKey(file)]?.status === 'loading')) return;
    const accounts = files.map((file) => ({ key: quotaKey(file), file, quota: quotas[quotaKey(file)] }));
    const { notified, ready, changed } = nextResetNotifications(resetNotifiedRef.current, accounts, loaded && !accountsError);
    if (!changed) return;
    resetNotifiedRef.current = notified;
    writeStored(RESET_NOTIFIED_KEY, notified);
    const byProvider = new Map<ResetReady['provider'], typeof ready>();
    ready.forEach((item) => byProvider.set(item.provider, [...(byProvider.get(item.provider) ?? []), item]));
    void notify([...byProvider].map(([provider, items]) => {
      const names = items.map((item) => resolveAccountProfile(item.key, fileName(item.file), profiles[item.key]).name);
      if (names.length > 1) {
        const accounts = t('quota.service.list', { items: names.slice(0, -1).join(', '), last: names[names.length - 1]! });
        return {
          title: t('notifications.resetReady.titleMany', { provider: providerLabel[provider] }),
          body: t(provider === 'codex' ? 'notifications.resetReady.manualMany' : 'notifications.resetReady.bankedMany', { accounts }),
          kind: 'resetReady',
          subject: { accounts: items.map((item) => item.key) },
        };
      }
      const [item] = items;
      const account = names[0]!;
      const limit = item!.limit ? lowerFirst(item!.limit) : '';
      return {
        title: t('notifications.resetReady.title', { provider: providerLabel[provider] }),
        body: item!.provider === 'codex'
          ? t('notifications.resetReady.manual', { account, limit })
          // A Fable reset at the weekly limit doesn't refill it, so the alert doesn't say it does.
          : item!.givesBackOnly ? t('notifications.resetReady.givesBack', { account })
            : limit ? t('notifications.resetReady.bankedLimit', { account, limit, reset: resetKindName(t, item!.reset) })
              : t('notifications.resetReady.banked', { account, reset: resetKindName(t, item!.reset) }),
        kind: 'resetReady',
        subject: { account: item!.key },
      };
    }));
  }, [files, quotas, loaded, accountsError, profiles, preferences.resetNotifications, t]);

  // Suggested routing priorities, for the providers set to apply them automatically. Each provider is
  // looked at once per refresh round (the newest limit reading), so a failing update waits for the next round.
  const routedRoundRef = useRef<Record<string, number>>({});
  const { routingLapsingResets } = preferences;
  const routingRef = useRef(false);
  useEffect(() => {
    if (!coreReady || !loaded || accountsError || routingRef.current || freshLimits.some((limit) => limit.loading)) return;
    const due = freshLimits.flatMap((limit): { provider: QuotaProvider; changes: RoutingItem[] }[] => {
      if (!routingAuto[limit.provider]) {
        // Switching it back on applies straight away rather than at the next refresh.
        delete routedRoundRef.current[limit.provider];
        return [];
      }
      const providerFiles = files.filter((file) => providerForFile(file) === limit.provider);
      const round = Math.max(0, ...providerFiles.map((file) => freshCache[quotaKey(file)]?.fetchedAt ?? 0));
      if (!round || routedRoundRef.current[limit.provider] === round) return [];
      routedRoundRef.current[limit.provider] = round;
      // An account goes ahead of its turn for a reset about to lapse only when that's been asked for.
      const changes = routingPlan(routingCandidates(providerFiles, freshCache, profiles), limit.headline.label, Date.now(), undefined, routingLapsingResets, limit.provider)?.changes ?? [];
      return changes.length ? [{ provider: limit.provider, changes }] : [];
    });
    if (!due.length) return;
    routingRef.current = true;
    void applyRoutingPlan(due.flatMap((entry) => entry.changes))
      // Accounts › Routing lists what automatic order changed, to put back.
      .then(() => import('../services/routingLog'))
      .then(({ recordRoutingDecisions }) => recordRoutingDecisions(due.map(({ provider, changes }) => ({
        kind: 'order',
        provider,
        changes: changes.flatMap((change) => (change.suggested === null ? [] : [{ fileName: change.fileName, from: change.current, to: change.suggested }])),
      }))))
      .catch((error) => console.warn('Failed to apply the suggested routing priorities', error))
      .finally(() => {
        routingRef.current = false;
        void loadAccountFiles();
      });
  }, [coreReady, loaded, accountsError, freshLimits, files, freshCache, profiles, routingAuto, routingLapsingResets]);

  // Rests the proxy took when an account hit a limit, which it keeps until the reset time it saw then. An account
  // seen out whose limits all read some left again is one it's told to stop resting.
  const seenOutRef = useRef<Record<string, number>>(typeof localStorage === 'undefined' ? {} : readStored<number>(SEEN_OUT_KEY));
  const restsRef = useRef(false);
  useEffect(() => {
    if (!coreReady || !loaded || accountsError || restsRef.current || freshLimits.some((limit) => limit.loading)) return;
    const accounts = files.map((file) => ({ key: quotaKey(file), file, quota: freshCache[quotaKey(file)] }));
    const { lifted, seenOut } = liftedRests(accounts, listedAt, seenOutRef.current, Date.now());
    const remember = (next: Record<string, number>) => {
      if (JSON.stringify(next) === JSON.stringify(seenOutRef.current)) return;
      seenOutRef.current = next;
      writeStored(SEEN_OUT_KEY, next);
    };
    const before = seenOutRef.current;
    remember(seenOut);
    const due = lifted.flatMap(({ key, file }) => {
      const authIndex = typeof file.auth_index === 'string' ? file.auth_index.trim() : '';
      const provider = providerForFile(file);
      return authIndex && provider ? [{ key, authIndex, provider, account: fileName(file) }] : [];
    });
    if (!due.length) return;
    restsRef.current = true;
    void Promise.all(due.map(async (item) => ({ item, told: await clearProxyRest(item.authIndex) })))
      .then(async (results) => {
        // One the proxy couldn't be told about is tried again at the next round.
        const failed = results.filter((result) => !result.told).map(({ item }) => [item.key, before[item.key] ?? Date.now()] as const);
        if (failed.length) remember({ ...seenOutRef.current, ...Object.fromEntries(failed) });
        const dropped = results.filter((result) => result.told).map(({ item }) => item);
        if (!dropped.length) return;
        const { recordRoutingDecisions } = await import('../services/routingLog');
        recordRoutingDecisions(dropped.map(({ provider, account }) => ({ kind: 'rested', provider, account })));
      })
      .catch((error) => console.warn('Failed to have the proxy stop resting refilled accounts', error))
      .finally(() => {
        restsRef.current = false;
        void loadAccountFiles({ quiet: true });
      });
  }, [coreReady, loaded, accountsError, freshLimits, files, freshCache, listedAt]);

  // Extra models on only some accounts: when an account is added, removed or signed out, ask the provider's accounts
  // again which models each has, so a model stays off the accounts without it. Otherwise keep its use fresh, which
  // sizes the reserve its accounts keep for it.
  const accessRunRef = useRef(false);
  useEffect(() => {
    if (!coreReady || !loaded || accountsError || accessRunRef.current) return;
    const changed = providersWithNewAccounts(modelAccess, files);
    // Nothing to read until a model is only on some accounts, so most installs never load the code that checks.
    const due = changed.length > 0 || Object.values(modelAccess.providers).some((entry) => entry.models.length > 0);
    if (!due) return;
    accessRunRef.current = true;
    const run = import('../services/extraModelAccess').then(async ({ keepRecentUseFresh, runModelAccessCheck }) => {
      if (changed.length === 0) return keepRecentUseFresh(files, freshCache);
      const [view, codexVersion] = await Promise.all([
        invokeCommand('get_extra_models'),
        changed.includes('codex') ? invokeCommand('get_agent_latest_versions').then((latest) => latest.codex ?? undefined, () => undefined) : undefined,
      ]);
      if (!view.coreRunning) return;
      const { changes } = await runModelAccessCheck(view, { codexVersion, only: changed });
      const { announceAccessChanges } = await import('./extraModelAccessToast');
      announceAccessChanges(changes, t);
    });
    void run
      .catch((error) => console.warn('Failed to check which accounts have each extra model', error))
      .finally(() => {
        accessRunRef.current = false;
      });
  }, [coreReady, loaded, accountsError, files, freshCache, modelAccess, t]);

  // Reserves for extra models: an account at its reserve serves only those models, and opens again once it lends
  // its reserve (every other account is out) or its limit resets. Each set of fences is tried once per refresh round,
  // so one that fails waits for the next round rather than retrying straight away.
  const fenceRef = useRef<{ running: boolean; tried: string }>({ running: false, tried: '' });
  useEffect(() => {
    if (!coreReady || !loaded || accountsError || fenceRef.current.running || freshLimits.some((limit) => limit.loading)) return;
    const providers = Object.keys(modelAccess.providers);
    if (providers.length === 0 && Object.keys(modelAccess.fenced).length === 0) return;
    const round = Math.max(0, ...files.map((file) => freshCache[quotaKey(file)]?.fetchedAt ?? 0));
    fenceRef.current = { ...fenceRef.current, running: true };
    void Promise.all([import('../services/extraModelAccess'), import('../services/routingLog')])
      .then(async ([{ applyFences, getModelAccess, reserveRound, sameFences, setModelAccess }, { fenceDecisions, recordRoutingDecisions }]) => {
        const { fenced, reserves, learned } = reserveRound(files, freshCache, modelAccess, reservePolicies, Date.now());
        // How each reserve fared this window, which tunes the next one's size at the reset.
        if (JSON.stringify(learned) !== JSON.stringify({ tuning: modelAccess.tuning, watch: modelAccess.watch })) {
          setModelAccess({ ...getModelAccess(), ...learned });
        }
        const tried = `${round}:${JSON.stringify(fenced)}`;
        if (sameFences(fenced, modelAccess.fenced) || fenceRef.current.tried === tried) return;
        fenceRef.current.tried = tried;
        const view = await invokeCommand('get_extra_models');
        if (!view.coreRunning) return;
        const before = getModelAccess().fenced;
        const { changes, error } = await applyFences(view, fenced);
        if (error) console.warn('Failed to keep reserves for extra models', error);
        else {
          const providerOf = (name: string) => providerForFile(files.find((file) => fileName(file) === name) ?? {}) ?? null;
          const lending = new Set([...reserves].filter(([, reserve]) => reserve.state === 'lending').map(([name]) => name));
          recordRoutingDecisions(fenceDecisions(before, fenced, providerOf, lending, (name) => reserves.get(name)?.percent ?? 0));
        }
        if (changes.length > 0) void loadAccountFiles({ quiet: true });
      })
      .catch((error) => console.warn('Failed to keep reserves for extra models', error))
      .finally(() => {
        fenceRef.current = { ...fenceRef.current, running: false };
      });
  }, [coreReady, loaded, accountsError, freshLimits, files, freshCache, modelAccess, reservePolicies]);

  // Native notifications when an account is about to reset with much of its headline limit unused, once per reset.
  useEffect(() => {
    if (!preferences.expiringNotifications || freshLimits.some((limit) => limit.loading)) return;
    const { notified, fresh, changed } = nextExpiringNotifications(expiringNotifiedRef.current, expiringCapacity(freshLimits, now), now);
    if (!changed) return;
    expiringNotifiedRef.current = notified;
    writeStored(EXPIRING_NOTIFIED_KEY, notified);
    const byProvider = new Map<QuotaProvider, ExpiringCapacity[]>();
    fresh.forEach((item) => byProvider.set(item.provider, [...(byProvider.get(item.provider) ?? []), item]));
    void notify([...byProvider].map(([provider, items]) => {
      const title = t('notifications.expiring.title', { provider: providerLabel[provider] });
      const window = lowerFirst(items[0]!.window);
      if (items.length === 1) {
        const [item] = items;
        return {
          title,
          body: t('notifications.expiring.body', { account: item!.name, percent: Math.round(item!.percent), window, time: formatResetCountdown(item!.resetAtMs, now) }),
          kind: 'expiring',
          subject: { account: item!.key },
        };
      }
      const names = items.map((item) => t('notifications.expiring.account', { account: item.name, percent: Math.round(item.percent) }));
      const accounts = t('quota.service.list', { items: names.slice(0, -1).join(', '), last: names[names.length - 1]! });
      return { title, body: t('notifications.expiring.bodyMany', { accounts, window }), kind: 'expiring', subject: { accounts: items.map((item) => item.key) } };
    }));
  }, [freshLimits, now, preferences.expiringNotifications, t]);

  // Native notifications when a provider's whole pool is forecast to run dry within a day, once for each refill it
  // waits on. Off unless asked for, since it reads weeks of limit history after every refresh; the forecast's code
  // loads only then.
  const { forecastModel, forecastLookbackDays, forecastRatePerHour } = preferences;
  useEffect(() => {
    if (!preferences.forecastAlerts || freshLimits.some((limit) => limit.loading)) return;
    let current = true;
    void (async () => {
      const [{ buildForecast, forecastAccounts, forecastAlert, nextForecastAlerts }, { forecastSettingsFrom, loadLimitTrend }] = await Promise.all([
        import('../services/limitForecast'),
        import('../services/limitForecastView'),
      ]);
      const settings = forecastSettingsFrom({ forecastModel, forecastLookbackDays, forecastRatePerHour });
      const alerts: Array<ForecastAlert & { provider: QuotaProvider; claim?: string }> = [];
      for (const limit of freshLimits) {
        const label = limit.headline.label;
        const version = Math.max(0, ...limit.accounts.map((account) => account.quota.fetchedAt ?? 0));
        if (!label || !version || forecastReadRef.current[limit.provider] === version) continue;
        forecastReadRef.current[limit.provider] = version;
        const accounts = forecastAccounts(limit.headline, (account) => ('key' in account && typeof account.key === 'string' ? account.key : account.name));
        if (!accounts.length) continue;
        const readings = await loadLimitTrend(limit.provider, label).catch(() => []);
        const nowMs = Date.now();
        // Shelved, an account is out of the history for that time too; one paused at its cap still spent what it spent.
        const { paused } = getAccountReserves();
        const shelved = getAccountsSnapshot().disabled
          .filter((file) => providerForFile(file) === limit.provider && !paused[quotaKey(file)]).map(quotaKey);
        const forecast = buildForecast({
          accounts, readings, settings, horizonDays: FORECAST_ALERT_HORIZON_DAYS, historyMs: 0, nowMs, out: outOfPool(getShelf(), shelved),
        });
        const alert = forecastAlert(limit.provider, forecast, nowMs);
        // The alert's line says "when it runs out", which a reset spent early or after a change of order isn't.
        const claim = forecast.advice.find((item) => item.kind === 'claim' && item.early === undefined && !item.first);
        if (alert) alerts.push({ ...alert, provider: limit.provider, claim: claim?.kind === 'claim' ? claim.name : undefined });
      }
      if (!current) return;
      const { notified, fresh, changed } = nextForecastAlerts(forecastNotifiedRef.current, alerts, Date.now());
      if (!changed) return;
      forecastNotifiedRef.current = notified;
      writeStored(FORECAST_NOTIFIED_KEY, notified);
      void notify(fresh.flatMap((alert) => {
        const item = alerts.find((candidate) => candidate.key === alert.key);
        if (!item) return [];
        const provider = providerLabel[item.provider];
        const body = t('notifications.forecast.body', { provider, time: formatDateTime(item.dryAtMs) });
        return [{
          title: t('notifications.forecast.title', { provider }),
          body: item.claim ? `${body} ${t('notifications.forecast.claim', { name: item.claim })}` : body,
          kind: 'limitForecast' as const,
          subject: { provider: item.provider },
        }];
      }));
    })();
    return () => { current = false; };
  }, [freshLimits, preferences.forecastAlerts, forecastModel, forecastLookbackDays, forecastRatePerHour, t]);

  // Native notifications when an account ahead in the order, with limit left, stands still for hours while the
  // accounts behind it run down: the proxy is passing it over. Once for each such stretch.
  const passedOverNotifiedRef = useRef<Record<string, number>>(typeof localStorage === 'undefined' ? {} : readStored<number>(PASSED_OVER_NOTIFIED_KEY));
  const passedOverCheckedRef = useRef<Record<string, number>>({});
  const passedOverRunRef = useRef(false);
  const passedOverFromRef = useRef(Date.now());
  useEffect(() => {
    if (!preferences.passedOverNotifications || !loaded || accountsError || passedOverRunRef.current || freshLimits.some((limit) => limit.loading)) return;
    if (Date.now() - passedOverFromRef.current < PASSED_OVER_FIRST_CHECK_MS) return;
    passedOverRunRef.current = true;
    void (async () => {
      const nowMs = Date.now();
      const fileOf = new Map(files.map((file) => [quotaKey(file), file]));
      const found: Array<ReturnType<typeof passedOverAccounts>[number] & { provider: QuotaProvider; window: string; restsUntilMs?: number }> = [];
      for (const limit of freshLimits) {
        const window = limit.headline.label;
        if (!window || nowMs - (passedOverCheckedRef.current[limit.provider] ?? 0) < PASSED_OVER_CHECK_MS) continue;
        const ranked = limit.accounts.flatMap((account): RankedAccount[] => {
          const file = fileOf.get(account.key);
          if (!file) return [];
          const rows = account.quota.status === 'success' ? account.quota.rows.filter((row) => !row.extra && row.remainingPercent !== null) : [];
          const availability = authFileAvailability(file, nowMs).kind;
          return [{
            key: account.key,
            name: account.name,
            priority: parseAuthFilePriority(file.priority) ?? 0,
            percent: usableRow(limit.provider, rows, window)?.remainingPercent ?? null,
            usable: rows.length > 0 && rows.every((row) => (row.remainingPercent ?? 0) >= LIFTED_MIN_PERCENT)
              && (availability === 'ready' || availability === 'limit' || availability === 'retrying')
              // Fenced to its reserve, it serves only the extra models it keeps that for.
              && !modelAccess.fenced[fileName(file)],
          }];
        });
        // Nothing to read history for unless an account with limit left is ahead of another.
        const lowest = Math.min(...ranked.map((account) => account.priority));
        if (!ranked.some((account) => account.usable && (account.percent ?? 0) >= PASSED_OVER_MIN_LEFT && account.priority > lowest)) continue;
        passedOverCheckedRef.current[limit.provider] = nowMs;
        const readings = await invokeCommand('get_limit_trend', { provider: limit.provider, window, sinceMs: nowMs - PASSED_OVER_LOOKBACK_MS }).catch(() => []);
        passedOverAccounts(ranked, readings, nowMs).forEach((item) => {
          const file = fileOf.get(item.key);
          const rests = file ? limitRestsEndAt(file, listedAt.receivedAtMs, listedAt.observedAt).filter((endsAtMs) => endsAtMs > nowMs) : [];
          found.push({ ...item, provider: limit.provider, window, ...(rests.length ? { restsUntilMs: Math.max(...rests) } : {}) });
        });
      }
      const { notified, fresh, changed } = nextPassedOverAlerts(passedOverNotifiedRef.current, found, files.map(quotaKey), Date.now());
      if (!changed) return;
      passedOverNotifiedRef.current = notified;
      writeStored(PASSED_OVER_NOTIFIED_KEY, notified);
      void notify(fresh.flatMap((alert) => {
        const item = found.find((candidate) => candidate.key === alert.key);
        if (!item) return [];
        const body = t('notifications.passedOver.body', {
          account: item.name,
          provider: providerLabel[item.provider],
          percent: Math.round(item.percent),
          window: lowerFirst(item.window),
          time: formatDuration(nowMs - item.sinceMs),
          other: item.by,
          used: Math.round(item.used),
        });
        const next = item.restsUntilMs ? t('notifications.passedOver.resting', { time: formatDateTime(item.restsUntilMs) }) : t('notifications.passedOver.check');
        return [{
          title: t('notifications.passedOver.title', { account: item.name }),
          body: `${body} ${next}`,
          kind: 'accountPassedOver' as const,
          subject: { account: item.key },
        }];
      }));
    })()
      .catch((error) => console.warn('Failed to check for accounts going unused', error))
      .finally(() => {
        passedOverRunRef.current = false;
      });
  }, [freshLimits, files, loaded, accountsError, listedAt, modelAccess, preferences.passedOverNotifications, t]);

  // Native notifications for each new incident on a status page, once. Statuses too old to trust are left out.
  useEffect(() => {
    if (!preferences.providerStatus || !preferences.outageNotifications) return;
    const current = { claude: activeStatus(statuses.claude, now), codex: activeStatus(statuses.codex, now) };
    const { notified, fresh, changed } = nextOutageNotifications(outageNotifiedRef.current, current, now);
    if (!changed) return;
    outageNotifiedRef.current = notified;
    writeStored(OUTAGE_NOTIFIED_KEY, notified);
    void notify(fresh.slice(0, MAX_OUTAGE_NOTIFICATIONS).map((item) => outageNotification(item, t)));
  }, [statuses, now, preferences.providerStatus, preferences.outageNotifications, t]);

  return null;
}
