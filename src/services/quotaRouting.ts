import { freshRows, rowWindowMs, windowDurationMs } from './accountLimits';
import { sortByOrder, type AccountOrder } from './accountOrder';
import { resolveAccountProfile, type AccountProfile } from './accountProfiles';
import { authFileAvailability, isOAuthCredentialFile, parseAuthFilePriority, type AuthFileRecord } from './authFiles';
import type { AccountReserve } from './modelReserves';
import { managementApi } from './managementApi';
import { usableReading, usableRow, widerTie } from './limitWindows';
import { providerLimits } from './providerLimits';
import { savedStore, storedRecord } from './savedStore';
import { fileName, providerForFile, quotaKey, type AuthFile, type QuotaProvider, type QuotaState } from './quotaService';
import { creditLots, firstLapseMs } from './resetLots';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Below this share of the headline window an account goes last: it is about to run out anyway. */
export const ROUTING_LOW_PERCENT = 10;
/** Resets this close together count as one, so a countdown drifting between refreshes can't reorder accounts. */
const SAME_RESET_MS = HOUR;

/**
 * Why an account sits where it does in the suggested order.
 * - `soonest`: ranked by when its headline window resets, or with `lapsesAtMs` by when a reset it holds lapses.
 * - `low`: nearly out of the window, so it goes last.
 * - `unknown`: no limit reading yet.
 * - `fixed`: a runtime-only credential or an API key, whose priority the core can't change.
 * - `blocked`: disabled, or the core can't use it until someone fixes it (a rejected sign-in, a billing problem).
 * The last three keep their priority.
 */
export type RoutingReason =
  | { kind: 'soonest'; percent: number; resetAtMs: number; lapsesAtMs?: number }
  | { kind: 'low'; percent: number }
  | { kind: 'unknown' }
  | { kind: 'fixed' }
  | { kind: 'blocked' };

export type RoutingItem = {
  key: string;
  name: string;
  /** The credential file name the core knows it by. */
  fileName: string;
  current: number;
  /** The priority to set, or null to leave the account as it is. */
  suggested: number | null;
  reason: RoutingReason;
  /** The share of its limit it keeps for extra models only it and some others have, and where that stands. */
  reserve?: AccountReserve;
  /** It holds a reset lapsing then that it would only reach its limit for by going first, which it isn't set to. */
  resetLapsesAtMs?: number;
};

export type RoutingPlan = { items: RoutingItem[]; changes: RoutingItem[] };
export type RoutingCandidate = { file: AuthFileRecord; quota: QuotaState | undefined; name: string };

const reasonFor = ({ file, quota }: RoutingCandidate, window: string, nowMs: number, provider?: QuotaProvider): RoutingReason => {
  if (!isOAuthCredentialFile(file)) return { kind: 'fixed' };
  const availability = authFileAvailability(file, nowMs).kind;
  if (availability === 'disabled' || availability === 'signin' || availability === 'access' || availability === 'unavailable') {
    return { kind: 'blocked' };
  }
  if (quota?.status !== 'success') return { kind: 'unknown' };
  // As it can be spent: a model's window behind an empty week is as good as empty, so it goes last.
  const row = usableRow(provider, freshRows(quota), window);
  if (!row || row.remainingPercent === null) return { kind: 'unknown' };
  if (row.remainingPercent < ROUTING_LOW_PERCENT) return { kind: 'low', percent: row.remainingPercent };
  if (row.resetAtMs === undefined) return { kind: 'unknown' };
  return { kind: 'soonest', percent: row.remainingPercent, resetAtMs: row.resetAtMs };
};

/**
 * Accounts with resets within an hour of each other form one group, in the
 * order of the first reset in each group. Inside a group the account with
 * more left goes first.
 */
const rankBySoonestReset = <T extends { key: string; reason: { percent: number; resetAtMs: number; lapsesAtMs?: number } }>(items: T[]): T[] => {
  const due = (item: T) => item.reason.lapsesAtMs ?? item.reason.resetAtMs;
  const byReset = [...items].sort((a, b) => due(a) - due(b) || a.key.localeCompare(b.key));
  const groups: T[][] = [];
  byReset.forEach((item) => {
    const group = groups[groups.length - 1];
    if (group && due(item) - due(group[0]!) <= SAME_RESET_MS) group.push(item);
    else groups.push([item]);
  });
  return groups.flatMap((group) => group.sort((a, b) => b.reason.percent - a.reason.percent || a.key.localeCompare(b.key)));
};

/**
 * Suggests credential priorities for one provider's accounts so the core uses
 * capacity before it expires. The core only routes to its highest priority
 * with a usable credential, so the account whose headline window resets
 * soonest gets the highest priority, the next one the priority below, and so
 * on; when an account hits a limit the core moves on to the next. Accounts
 * nearly out of the window get priority 0 and go last. Accounts without a
 * reading, or that the core can't use or re-prioritize, keep their priority.
 *
 * A reset an account holds is capacity that expires too, and most can only be used at a limit. An account whose reset
 * for this window lapses before the window resets, and that would reach its limit in time only by going ahead of its
 * turn, is pointed out (`resetLapsesAtMs`). Its place changes only with `lapsingFirst`, which the user turns on:
 * going first spends the account sooner on the strength of a reset only they can use, so it's theirs to ask for.
 * Then it's ranked by the lapse instead, nearly out or not. "In time" goes by the pace so far: each account's average
 * spend since its window began, added up, against what's left on it and what the accounts ahead of it take.
 *
 * An account keeping a reserve for an extra model is ranked like any other:
 * above its reserve its limit is everyday capacity, and at it the account's
 * excluded models, not its place here, keep everyday requests off it.
 * `reserves` (by credential file name) only says so beside it.
 *
 * Returns null when there is nothing to order: a headline window shorter
 * than a day (it resets too often to plan around), or fewer than two
 * accounts with a reading.
 */
export function routingPlan(
  candidates: RoutingCandidate[],
  window: string | null,
  nowMs: number,
  reserves: ReadonlyMap<string, AccountReserve> = new Map(),
  lapsingFirst = false,
  provider?: QuotaProvider,
): RoutingPlan | null {
  if (!window) return null;
  const durationMs = windowDurationMs(window);
  if (durationMs === null || durationMs < DAY) return null;
  const entries = candidates.map((candidate) => {
    const reserve = reserves.get(fileName(candidate.file));
    return {
      key: quotaKey(candidate.file),
      name: candidate.name,
      fileName: fileName(candidate.file),
      current: parseAuthFilePriority(candidate.file.priority) ?? 0,
      reason: reasonFor(candidate, window, nowMs, provider),
      ...(reserve ? { reserve } : {}),
    };
  });
  type Soonest = (typeof entries)[number] & { reason: Extract<RoutingReason, { kind: 'soonest' }> };
  const holders = aheadOfLapse(entries, candidates, window, durationMs, nowMs, provider);
  const hints = new Map<string, number>();
  entries.forEach((entry) => {
    const holder = holders.get(entry.key);
    if (!holder) return;
    if (lapsingFirst) entry.reason = { kind: 'soonest', ...holder };
    else hints.set(entry.key, holder.lapsesAtMs);
  });
  const soonest = entries.filter((entry): entry is Soonest => entry.reason.kind === 'soonest');
  const ranked = rankBySoonestReset(soonest);
  const low = entries.filter((entry) => entry.reason.kind === 'low').sort((a, b) => a.key.localeCompare(b.key));
  if (ranked.length + low.length < 2) return null;
  const items: RoutingItem[] = [
    ...ranked.map((entry, index) => ({ ...entry, suggested: ranked.length - index })),
    ...low.map((entry) => ({ ...entry, suggested: 0 })),
    ...entries.filter((entry) => entry.reason.kind !== 'soonest' && entry.reason.kind !== 'low').map((entry) => ({ ...entry, suggested: null })),
  ];
  hints.forEach((resetLapsesAtMs, key) => {
    const item = items.find((entry) => entry.key === key);
    if (item) item.resetLapsesAtMs = resetLapsesAtMs;
  });
  return { items, changes: items.filter((item) => item.suggested !== null && item.suggested !== item.current) };
}

const MIN_ELAPSED = 0.05;

type LapsingHolder = { percent: number; resetAtMs: number; lapsesAtMs: number };

/**
 * The accounts that would only reach their limit before a reset they hold lapses by going ahead of their turn: see
 * `routingPlan`. The soonest lapse is settled first, since an account moved ahead pushes back the ones behind it.
 */
function aheadOfLapse(
  entries: { key: string; reason: RoutingReason }[],
  candidates: RoutingCandidate[],
  window: string,
  durationMs: number,
  nowMs: number,
  provider?: QuotaProvider,
): Map<string, LapsingHolder> {
  const ahead = new Map<string, LapsingHolder>();
  const readings = entries.flatMap((entry, index) => {
    const quota = candidates[index]?.quota;
    if ((entry.reason.kind !== 'soonest' && entry.reason.kind !== 'low') || quota?.status !== 'success') return [];
    const reading = usableReading(provider, freshRows(quota), window);
    const row = reading?.row;
    if (!row || row.remainingPercent === null || row.resetAtMs === undefined) return [];
    const windowMs = rowWindowMs(row) ?? durationMs;
    const elapsedMs = Math.max(MIN_ELAPSED * windowMs, Math.min(windowMs, windowMs - (row.resetAtMs - nowMs)));
    return [{
      key: entry.key,
      percent: row.remainingPercent,
      resetAtMs: row.resetAtMs,
      // Nearly out, it goes last in its usual place.
      usualDueMs: entry.reason.kind === 'soonest' ? row.resetAtMs : Number.POSITIVE_INFINITY,
      perMs: (100 - row.remainingPercent) / elapsedMs,
      lapseMs: firstLapseMs(creditLots(quota, window, widerTie(reading)), nowMs),
    }];
  });
  const perMs = readings.reduce((total, item) => total + item.perMs, 0);
  if (perMs <= 0) return ahead;
  // When an account runs out, ranked by `dueMs`: each account ahead of it takes the work until it's out or its
  // window resets, which sends it to the back, and then it's this one's turn.
  const outAtMs = (item: (typeof readings)[number], dueMs: number) => {
    const before = readings.flatMap((other) => {
      const otherDue = ahead.get(other.key)?.lapsesAtMs ?? other.usualDueMs;
      return other !== item && otherDue < dueMs ? [{ percent: other.percent, dueMs: otherDue }] : [];
    }).sort((a, b) => a.dueMs - b.dueMs);
    const turnMs = before.reduce((atMs, other) => Math.min(atMs + other.percent / perMs, Math.max(atMs, other.dueMs)), nowMs);
    return turnMs + item.percent / perMs;
  };
  readings
    .flatMap((item) => (item.lapseMs !== null && item.lapseMs < item.resetAtMs ? [{ item, lapseMs: item.lapseMs }] : []))
    .sort((a, b) => a.lapseMs - b.lapseMs || a.item.key.localeCompare(b.item.key))
    .forEach(({ item, lapseMs }) => {
      if (outAtMs(item, item.usualDueMs) <= lapseMs || outAtMs(item, lapseMs) > lapseMs) return;
      ahead.set(item.key, { percent: item.percent, resetAtMs: item.resetAtMs, lapsesAtMs: lapseMs });
    });
  return ahead;
}

/** Accounts as the plan sees them: the credential, its latest limits and the name it goes by. */
export const routingCandidates = (
  files: AuthFile[],
  quotas: Record<string, QuotaState>,
  profiles: Record<string, AccountProfile | undefined>,
): RoutingCandidate[] => files.map((file) => {
  const key = quotaKey(file);
  return { file, quota: quotas[key], name: resolveAccountProfile(key, fileName(file), profiles[key]).name };
});

export type ProviderRouting = { provider: QuotaProvider; window: string; plan: RoutingPlan };

/**
 * The suggested priorities for each provider with accounts to order, ranked on
 * the headline window the Accounts page sums its accounts up by. `files` are
 * the accounts in use.
 */
export function providerRoutingPlans(
  files: AuthFile[],
  quotas: Record<string, QuotaState>,
  profiles: Record<string, AccountProfile | undefined>,
  prefs: { hidden: Record<string, string[]>; headline: Record<string, string> },
  nowMs: number,
  order: AccountOrder = {},
  reserves: (provider: QuotaProvider, files: AuthFile[]) => ReadonlyMap<string, AccountReserve> = () => new Map(),
  lapsingFirst = false,
): ProviderRouting[] {
  return providerLimits(files, quotas, profiles, prefs, nowMs, order).flatMap(({ provider, headline }) => {
    const window = headline.label;
    const providerFiles = sortByOrder(files.filter((file) => providerForFile(file) === provider), order[provider], quotaKey);
    const plan = routingPlan(routingCandidates(providerFiles, quotas, profiles), window, nowMs, reserves(provider, providerFiles), lapsingFirst, provider);
    return plan && window ? [{ provider, window, plan }] : [];
  });
}

/** The most accounts any one provider has among these: ordering a provider's accounts takes two. */
export function mostAccountsForOneProvider(files: AuthFile[]): number {
  const counts = new Map<string, number>();
  files.forEach((file) => {
    const provider = providerForFile(file);
    if (provider) counts.set(provider, (counts.get(provider) ?? 0) + 1);
  });
  return Math.max(0, ...counts.values());
}

/**
 * Why Settings › Routing's account order has nothing to show, so it says so rather than vanishing: the core isn't
 * running, the accounts are still being read, there are none in use, or none has a limit reading to order by yet.
 */
export function accountOrderGap({ coreReady, loaded, accounts, mostForOneProvider, reading, routings }: {
  coreReady: boolean;
  loaded: boolean;
  /** Accounts in use. */
  accounts: number;
  /** The most accounts in use any one provider has: an order needs two. */
  mostForOneProvider: number;
  /** Whether any of their limits is being read. */
  reading: boolean;
  routings: number;
}): 'core' | 'loading' | 'none' | 'single' | 'unread' | null {
  if (routings > 0) return null;
  if (!coreReady) return 'core';
  if (!loaded) return 'loading';
  if (accounts === 0) return 'none';
  if (mostForOneProvider < 2) return 'single';
  return reading ? 'loading' : 'unread';
}

/** Sets the suggested priorities through the core. It picks each one up straight away. */
export async function applyRoutingPlan(
  changes: Pick<RoutingItem, 'fileName' | 'suggested'>[],
  api: { patch: (path: string, body: Record<string, unknown>) => Promise<unknown> } = managementApi,
) {
  // Callers read the shared account list again after, which a run that failed partway may still have changed.
  for (const change of changes) {
    if (change.suggested === null) continue;
    await api.patch('/auth-files/fields', { name: change.fileName, priority: change.suggested });
  }
}

/** Providers whose suggested priorities are applied after every limit refresh. */
const parseAuto = (raw: string | null): Record<string, boolean> =>
  Object.fromEntries(Object.entries(storedRecord(raw)).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
const auto = savedStore<Record<string, boolean>>({ key: 'arbor.routing-auto.v1', parse: parseAuto, fallback: {} });
export const useRoutingAuto = auto.useValue;
export const getRoutingAuto = auto.get;
export function setRoutingAuto(provider: string, enabled: boolean) {
  auto.set({ ...auto.get(), [provider]: enabled });
}

