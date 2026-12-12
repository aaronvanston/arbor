import { useSyncExternalStore } from 'react';
import { passiveClaudePlan, passiveClaudeQuota, type AuthFile, type QuotaRow, type QuotaState } from './quotaService';

type QuotaCache = Record<string, QuotaState>;
type QuotaCacheUpdater = QuotaCache | ((current: QuotaCache) => QuotaCache);

let cache: QuotaCache = {};
let generation = 0;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const getSnapshot = () => cache;
export const getQuotaCacheSnapshot = getSnapshot;
export const subscribeQuotaCache = subscribe;
export const captureQuotaCacheGeneration = () => generation;

export const commitQuotaCacheIfCurrent = (expectedGeneration: number, commit: () => void) => {
  if (generation !== expectedGeneration) return false;
  commit();
  return true;
};

export const updateQuotaCache = (updater: QuotaCacheUpdater) => {
  const next = typeof updater === 'function' ? updater(cache) : updater;
  if (Object.is(next, cache)) return;
  cache = next;
  listeners.forEach((listener) => listener());
};

/**
 * Fallback wait after a 429 when the provider sends no Retry-After header: stepped per consecutive 429 so an
 * aggressive poller lets the provider's bucket refill instead of re-tripping it every few minutes.
 */
export const RATE_LIMIT_BACKOFF_MS = [5 * 60_000, 10 * 60_000, 15 * 60_000] as const;

export const fallbackRateLimitBackoffMs = (streak: number): number =>
  RATE_LIMIT_BACKOFF_MS[Math.min(Math.max(1, streak) - 1, RATE_LIMIT_BACKOFF_MS.length - 1)]!;

/** Whether an automatic refresh should wait on this account's active 429 cooldown. */
export const isRateLimited = (quota: QuotaState | undefined, nowMs = Date.now()): boolean =>
  quota?.status === 'error'
  && quota.errorKind === 'rate-limit'
  && quota.retryAfterMs !== undefined
  && quota.retryAfterMs > nowMs;

const withRateLimitCooldown = (previous: QuotaState | undefined, result: QuotaState, nowMs: number): QuotaState => {
  if (result.status !== 'error' || result.errorKind !== 'rate-limit') return result;
  const rateLimitStreak = (previous?.rateLimitStreak ?? 0) + 1;
  const retryAfterMs = result.retryAfterMs !== undefined && result.retryAfterMs > nowMs
    ? result.retryAfterMs
    : nowMs + fallbackRateLimitBackoffMs(rateLimitStreak);
  return { ...result, rateLimitStreak, retryAfterMs };
};

/**
 * How long limits are kept after they were read while checks keep failing. Past this it's no passing timeout but
 * a login or a provider that stays broken, and figures that old would only keep the account marked stale.
 */
export const STALE_ROWS_MAX_AGE_MS = 24 * 3_600_000;

/**
 * What a finished limit check leaves in the cache. A failed check keeps the rows of the last good one, marked
 * stale from the first failure, so one timeout doesn't blank the account's limits; its error still shows. Rows
 * never cross accounts: the cache is keyed per credential file and auth index.
 */
export const mergeQuotaResult = (previous: QuotaState | undefined, result: QuotaState, nowMs = Date.now()): QuotaState => {
  const next = withRateLimitCooldown(previous, result, nowMs);
  if (next.status !== 'error' || next.rows.length > 0 || !previous?.rows.length) return next;
  if (nowMs - (previous.fetchedAt ?? previous.staleSinceMs ?? nowMs) >= STALE_ROWS_MAX_AGE_MS) return next;
  // A limit that has reset since it was read says nothing about the account any more.
  const serverNowMs = nowMs + (previous.serverTimeOffsetMs ?? 0);
  const current = (row: QuotaRow) => row.resetAtMs === undefined || row.resetAtMs > serverNowMs;
  // One without a reset time (Claude's extra usage, an idle 5-hour window) can't tell when it went out of date,
  // so it goes with the last one that can.
  const dated = previous.rows.filter((row) => row.resetAtMs !== undefined);
  if (dated.length && !dated.some(current)) return next;
  const rows = previous.rows.filter(current);
  if (!rows.length) return next;
  return {
    ...next,
    rows,
    // A plan read beside the failed limits is newer than the last good check's.
    plan: next.plan ?? previous.plan,
    fetchedAt: previous.fetchedAt,
    serverTimeOffsetMs: previous.serverTimeOffsetMs,
    staleSinceMs: previous.staleSinceMs ?? nowMs,
  };
};

/**
 * Merges passive Claude rate-limit headers from the core's `/auth-files` listing into an existing
 * cached entry when the core observed newer live inference traffic than our last check. Updates
 * matching window rows (5h, 7d, 7d_oi, ...) while preserving plan, banked resets, credits, and
 * non-expired windows that weren't in the passive headers. Also heals a transient error/429 once
 * newer live traffic arrives. Leaves `idle` entries alone so cold launch still runs its initial
 * full `/api/oauth/usage` read for plan and banked resets.
 */
export const mergePassiveClaudeQuota = (
  previous: QuotaState | undefined,
  file: AuthFile,
  nowMs = Date.now(),
): QuotaState | undefined => {
  if (!previous || previous.status === 'idle' || previous.status === 'loading') return previous;
  const passive = passiveClaudeQuota(file);
  if (!passive) return previous;
  if (nowMs - passive.observedAtMs >= STALE_ROWS_MAX_AGE_MS) return previous;
  const lastAt = Math.max(previous.fetchedAt ?? 0, previous.staleSinceMs ?? 0);
  if (passive.observedAtMs <= lastAt) return previous;

  const passiveByLabel = new Map(passive.rows.map((row) => [row.label.toLowerCase(), row]));
  const mergedRows: QuotaRow[] = [];
  const seen = new Set<string>();
  for (const row of previous.rows) {
    const key = row.label.toLowerCase();
    const updated = passiveByLabel.get(key);
    if (updated) {
      mergedRows.push(updated);
      seen.add(key);
    } else if (row.resetAtMs === undefined || row.resetAtMs > passive.observedAtMs) {
      mergedRows.push(row);
      seen.add(key);
    }
  }
  for (const row of passive.rows) {
    const key = row.label.toLowerCase();
    if (!seen.has(key)) mergedRows.push(row);
  }
  if (!mergedRows.length) return previous;

  return {
    status: 'success',
    rows: mergedRows,
    plan: previous.plan ?? passiveClaudePlan(file),
    subscriptionActiveUntil: previous.subscriptionActiveUntil,
    resetCredits: previous.resetCredits,
    resetCreditsApplicable: previous.resetCreditsApplicable,
    resetCreditsEarliestExpiry: previous.resetCreditsEarliestExpiry,
    bankedReset: previous.bankedReset,
    usageCredits: previous.usageCredits,
    serverTimeOffsetMs: previous.serverTimeOffsetMs,
    fetchedAt: passive.observedAtMs,
  };
};

/**
 * Seeds a cold-start failed Claude check (with no previous rows to keep) from fresh passive headers
 * on the auth file, so Accounts › Limits still shows live bars during an initial 429.
 */
export const withPassiveClaudeFallback = (result: QuotaState, file: AuthFile, nowMs = Date.now()): QuotaState => {
  if (result.status !== 'error' || result.rows.length > 0) return result;
  const passive = passiveClaudeQuota(file);
  if (!passive || nowMs - passive.observedAtMs >= STALE_ROWS_MAX_AGE_MS) return result;
  const rows = passive.rows.filter((row) => row.resetAtMs === undefined || row.resetAtMs > nowMs);
  if (!rows.length) return result;
  return {
    ...result,
    rows,
    plan: result.plan ?? passiveClaudePlan(file),
    fetchedAt: passive.observedAtMs,
    staleSinceMs: result.staleSinceMs ?? nowMs,
  };
};

/** Stores a finished limit check. Every refresh goes through here. */
export const storeQuotaResult = (key: string, result: QuotaState, file?: AuthFile) =>
  updateQuotaCache((current) => {
    const merged = mergeQuotaResult(current[key], result);
    return { ...current, [key]: file ? withPassiveClaudeFallback(merged, file) : merged };
  });

export const pruneQuotaCache = (validKeys: Set<string>) => {
  updateQuotaCache((current) => {
    const next = Object.fromEntries(
      Object.entries(current)
        .filter(([key]) => validKeys.has(key))
        .map(([key, value]) => [
          key,
          value.status === 'loading' ? { status: 'idle', rows: [] } : value,
        ]),
    ) as QuotaCache;
    const unchanged = Object.keys(next).length === Object.keys(current).length;
    if (unchanged) return current;
    generation += 1;
    return next;
  });
};

/**
 * Moves cached limits to a credential's new key after a rename. Like pruning,
 * it retires the cache generation so a fetch still running for the old key
 * cannot write it back. That discards every fetch in flight, so like pruning it
 * returns every loading entry to idle rather than leave it loading for good.
 */
export const renameQuotaCacheKeys = (renames: { from: string; to: string }[]) => {
  updateQuotaCache((current) => {
    let next = current;
    for (const { from, to } of renames) {
      const moved = next[from];
      if (from === to || !moved) continue;
      next = { ...next };
      delete next[from];
      if (!next[to] || next[to].status === 'idle') next[to] = moved;
    }
    if (next === current) return current;
    generation += 1;
    return Object.fromEntries(Object.entries(next).map(([key, value]) => [
      key,
      value.status === 'loading' ? { status: 'idle', rows: [] } : value,
    ])) as QuotaCache;
  });
};

export function useQuotaCache() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** A confirmed reset stays the window's own operation until its result is in. */
export const quotaFeed = { get: getSnapshot, subscribe, set(next: QuotaCache) {
  for (const [key, value] of Object.entries(cache)) {
    if (value.pendingAction && next[key]) next[key] = value;
    if (!next[key]) generation += 1;
  }
  updateQuotaCache(next);
} };
