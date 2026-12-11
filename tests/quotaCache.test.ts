import { describe, expect, it, spyOn } from 'bun:test';
import { CLAUDE_MIN_AUTO_REFRESH_MS, refreshAccountQuotas } from '../src/services/accountsStore';
import { managementApi } from '../src/services/managementApi';
import {
  captureQuotaCacheGeneration,
  commitQuotaCacheIfCurrent,
  getQuotaCacheSnapshot,
  isRateLimited,
  mergeQuotaResult,
  pruneQuotaCache,
  RATE_LIMIT_BACKOFF_MS,
  renameQuotaCacheKeys,
  STALE_ROWS_MAX_AGE_MS,
  updateQuotaCache,
} from '../src/services/quotaCache';
import { quotaKey, type QuotaState } from '../src/services/quotaService';

describe('额度跨页面缓存', () => {
  it('保留仍存在的认证文件额度并清理失效项', () => {
    updateQuotaCache({
      first: { status: 'success', rows: [], fetchedAt: 1 },
      removed: { status: 'error', rows: [], error: 'old' },
    });
    pruneQuotaCache(new Set(['first']));

    expect(getQuotaCacheSnapshot()).toEqual({
      first: { status: 'success', rows: [], fetchedAt: 1 },
    });
  });

  it('认证文件集合变化后拒绝过期请求写回', () => {
    updateQuotaCache({
      stale: { status: 'loading', rows: [] },
      retained: { status: 'loading', rows: [] },
    });
    const generation = captureQuotaCacheGeneration();
    pruneQuotaCache(new Set(['retained']));
    let committed = false;

    expect(commitQuotaCacheIfCurrent(generation, () => {
      committed = true;
    })).toBe(false);
    expect(committed).toBe(false);
    expect(getQuotaCacheSnapshot().retained).toEqual({ status: 'idle', rows: [] });
  });

  it('releases every in-flight fetch when a rename retires the generation', () => {
    // The rename discards all running fetches, not just the renamed one's; an
    // entry left loading would spin forever and block Refresh All.
    updateQuotaCache({
      old: { status: 'success', rows: [], fetchedAt: 1 },
      busy: { status: 'loading', rows: [] },
    });
    const generation = captureQuotaCacheGeneration();
    renameQuotaCacheKeys([{ from: 'old', to: 'new' }]);

    expect(commitQuotaCacheIfCurrent(generation, () => {})).toBe(false);
    expect(getQuotaCacheSnapshot()).toEqual({
      new: { status: 'success', rows: [], fetchedAt: 1 },
      busy: { status: 'idle', rows: [] },
    });
  });
});

describe('limits kept after a failed check', () => {
  // Resets long after any clock these tests use, the real one included.
  const rows = [{ label: 'Weekly limit', remainingPercent: 60, resetAtMs: Date.UTC(2100, 0, 1) }];
  const good: QuotaState = { status: 'success', rows, plan: 'pro', fetchedAt: 1_000, serverTimeOffsetMs: 40, resetCredits: 2 };
  const failed: QuotaState = { status: 'error', rows: [], error: 'Couldn’t reach chatgpt.com.' };

  it('keeps the last good rows, marked stale from the first failure, with the error', () => {
    const stale = mergeQuotaResult({ ...good, status: 'loading' }, failed, 5_000);
    expect(stale).toEqual({
      status: 'error', rows, error: 'Couldn’t reach chatgpt.com.', plan: 'pro', fetchedAt: 1_000, serverTimeOffsetMs: 40, staleSinceMs: 5_000,
    });
    // Another failure keeps when it went stale and when the rows were read.
    expect(mergeQuotaResult({ ...stale, status: 'loading' }, { ...failed, error: 'timeout' }, 9_000))
      .toMatchObject({ rows, error: 'timeout', fetchedAt: 1_000, staleSinceMs: 5_000 });
  });

  // A subscription that lapsed since the last good check: its profile now says free while its limits read fails.
  it('takes the plan read with the failed check over the last good one', () => {
    expect(mergeQuotaResult({ ...good, status: 'loading' }, { ...failed, plan: 'Free' }, 5_000))
      .toMatchObject({ rows, plan: 'Free', staleSinceMs: 5_000 });
  });

  it('drops the stale mark once a check succeeds', () => {
    const stale = mergeQuotaResult(good, failed, 5_000);
    const next: QuotaState = { status: 'success', rows: [{ ...rows[0]!, remainingPercent: 40 }], fetchedAt: 8_000 };
    expect(mergeQuotaResult({ ...stale, status: 'loading' }, next, 8_000)).toBe(next);
  });

  it('lets go of a kept limit once it has reset, and of the rows once none are left', () => {
    const weekly = { label: 'Weekly limit', remainingPercent: 60, resetAtMs: 9_000 };
    const fiveHour = { label: '5-hour limit', remainingPercent: 10, resetAtMs: 20_000 };
    const both: QuotaState = { ...good, rows: [weekly, fiveHour] };
    // The weekly limit reset at 9 000; the 5-hour one hasn't yet.
    expect(mergeQuotaResult({ ...both, status: 'loading' }, failed, 12_000)).toMatchObject({ rows: [fiveHour], staleSinceMs: 12_000 });
    // Reset times are on the provider's clock, 40 ms ahead of this one.
    expect(mergeQuotaResult(both, failed, 8_970).rows).toEqual([fiveHour]);
    expect(mergeQuotaResult(both, failed, 8_950).rows).toEqual([weekly, fiveHour]);
    expect(mergeQuotaResult({ ...good, rows: [weekly] }, failed, 10_000)).toBe(failed);
  });

  it('lets a limit with no reset time go with the last one that has one, and every limit a day after it was read', () => {
    const weekly = { label: '7-day window', remainingPercent: 60, resetAtMs: 9_000 };
    // Claude's extra usage never has a reset time, nor does a 5-hour window idle when it was read.
    const extra = { label: 'Extra usage', remainingPercent: 80 };
    const idle = { label: '5-hour window', remainingPercent: 100 };
    const claude: QuotaState = { ...good, rows: [idle, weekly, extra] };
    expect(mergeQuotaResult(claude, failed, 8_000).rows).toEqual([idle, weekly, extra]);
    // Once the weekly limit has reset, nothing kept is known to be current, so the account isn't stale for ever.
    expect(mergeQuotaResult(claude, failed, 9_000)).toBe(failed);
    // With no reset time anywhere they stay until a day after they were read, however often checks fail.
    const credits: QuotaState = { ...good, rows: [extra] };
    let kept = mergeQuotaResult(credits, failed, 5_000);
    kept = mergeQuotaResult({ ...kept, status: 'loading' }, failed, 1_000 + STALE_ROWS_MAX_AGE_MS - 1);
    expect(kept).toMatchObject({ rows: [extra], staleSinceMs: 5_000 });
    expect(mergeQuotaResult({ ...kept, status: 'loading' }, failed, 1_000 + STALE_ROWS_MAX_AGE_MS)).toBe(failed);
    // So do limits that haven't reset yet.
    const later = { ...weekly, resetAtMs: 1e13 };
    expect(mergeQuotaResult({ ...good, rows: [later, extra] }, failed, 1_000 + STALE_ROWS_MAX_AGE_MS)).toBe(failed);
    expect(mergeQuotaResult({ ...good, rows: [later, extra] }, failed, STALE_ROWS_MAX_AGE_MS).rows).toEqual([later, extra]);
  });

  it('stays empty when there were never rows to keep', () => {
    expect(mergeQuotaResult(undefined, failed)).toBe(failed);
    expect(mergeQuotaResult({ status: 'loading', rows: [] }, failed)).toBe(failed);
    expect(mergeQuotaResult({ status: 'success', rows: [], fetchedAt: 1 }, failed)).toBe(failed);
  });

  it('keeps rows while a refresh runs and after it fails, and drops them with the credential', async () => {
    const file = { name: 'codex-work.json', provider: 'codex', auth_index: 'c1' };
    const readAtMs = Date.now() - 60_000;
    updateQuotaCache({ [quotaKey(file)]: { ...good, fetchedAt: readAtMs } });
    let answer = () => {};
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const post = spyOn(managementApi, 'post').mockImplementation(async () => {
      await answered;
      return { status_code: 502, body: '{"error":"bad gateway"}' } as never;
    });
    try {
      const refresh = refreshAccountQuotas([file]);
      expect(getQuotaCacheSnapshot()[quotaKey(file)]).toMatchObject({ status: 'loading', rows });
      answer();
      await refresh;
    } finally {
      post.mockRestore();
    }
    const stale = getQuotaCacheSnapshot()[quotaKey(file)]!;
    expect(stale).toMatchObject({ status: 'error', rows, fetchedAt: readAtMs });
    expect(stale.error).toBeTruthy();
    expect(stale.staleSinceMs).toBeNumber();
    // Another credential (a different file or auth index) never inherits them.
    pruneQuotaCache(new Set(['codex-work.json::c2']));
    expect(getQuotaCacheSnapshot()).toEqual({});
  });

  it('backs off consecutive 429s and skips automatic refreshes until cooldown expires unless forced', async () => {
    const rateLimited: QuotaState = { status: 'error', rows: [], error: 'Rate limited', errorKind: 'rate-limit' };
    const first = mergeQuotaResult(good, rateLimited, 10_000);
    expect(first).toMatchObject({
      status: 'error',
      rows,
      errorKind: 'rate-limit',
      rateLimitStreak: 1,
      retryAfterMs: 10_000 + RATE_LIMIT_BACKOFF_MS[0],
    });
    expect(isRateLimited(first, 10_000 + 60_000)).toBe(true);
    expect(isRateLimited(first, 10_000 + RATE_LIMIT_BACKOFF_MS[0])).toBe(false);

    // Consecutive 429s step up the fallback backoff; a provider Retry-After overrides the fallback.
    const second = mergeQuotaResult({ ...first, status: 'loading' }, rateLimited, 20_000);
    expect(second).toMatchObject({ rateLimitStreak: 2, retryAfterMs: 20_000 + RATE_LIMIT_BACKOFF_MS[1] });
    const withHeader = mergeQuotaResult({ ...second, status: 'loading' }, { ...rateLimited, retryAfterMs: 99_000 }, 30_000);
    expect(withHeader).toMatchObject({ rateLimitStreak: 3, retryAfterMs: 99_000 });
    // Even with no previous rows to keep, a 429 still records its cooldown.
    expect(mergeQuotaResult(undefined, rateLimited, 5_000)).toMatchObject({
      rateLimitStreak: 1,
      retryAfterMs: 5_000 + RATE_LIMIT_BACKOFF_MS[0],
    });

    const file = { name: 'claude-429.json', provider: 'claude', auth_index: 'c429' };
    const key = quotaKey(file);
    const now = Date.now();
    updateQuotaCache({ [key]: { ...first, retryAfterMs: now + 300_000 } });
    const post = spyOn(managementApi, 'post').mockImplementation(async () => ({
      status_code: 200,
      body: { five_hour: { utilization: 10 } },
    }) as never);
    try {
      await refreshAccountQuotas([file], { nowMs: now });
      expect(post).not.toHaveBeenCalled();
      // Manual force bypasses cooldown and clears rate-limit state on success.
      await refreshAccountQuotas([file], { force: true, nowMs: now });
      expect(post).toHaveBeenCalled();
      const recovered = getQuotaCacheSnapshot()[key]!;
      expect(recovered.status).toBe('success');
      expect(recovered.errorKind).toBeUndefined();
      expect(recovered.retryAfterMs).toBeUndefined();
      expect(recovered.rateLimitStreak).toBeUndefined();
    } finally {
      post.mockRestore();
      pruneQuotaCache(new Set());
    }
  });

  it('skips fresh Claude accounts on non-forced refreshes within the minimum window while still refreshing Codex and forced calls', async () => {
    const claude = { name: 'claude-fresh.json', provider: 'claude', auth_index: 'cf1' };
    const codex = { name: 'codex-fresh.json', provider: 'codex', auth_index: 'cx1' };
    const now = 1_000_000;
    updateQuotaCache({
      [quotaKey(claude)]: { ...good, fetchedAt: now - 180_000 },
      [quotaKey(codex)]: { ...good, fetchedAt: now - 180_000 },
    });
    const post = spyOn(managementApi, 'post').mockImplementation(async (_path, body) => {
      const url = (body as { url?: string })?.url ?? '';
      if (url.includes('chatgpt.com')) {
        return { status_code: 200, body: { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000 } } } } as never;
      }
      return { status_code: 200, body: { five_hour: { utilization: 10 } } } as never;
    });
    try {
      // At 3m old (< 4.5m), non-forced refresh queries Codex but skips fresh Claude.
      await refreshAccountQuotas([claude, codex], { nowMs: now });
      expect(post.mock.calls.some(([, b]) => String((b as { url?: string })?.url).includes('chatgpt.com'))).toBe(true);
      expect(post.mock.calls.some(([, b]) => String((b as { url?: string })?.url).includes('anthropic.com'))).toBe(false);

      // Forced refresh bypasses the Claude freshness window.
      post.mockClear();
      await refreshAccountQuotas([claude], { force: true, nowMs: now });
      expect(post.mock.calls.some(([, b]) => String((b as { url?: string })?.url).includes('anthropic.com'))).toBe(true);

      // Once older than CLAUDE_MIN_AUTO_REFRESH_MS, non-forced refresh queries Claude again.
      post.mockClear();
      updateQuotaCache({ [quotaKey(claude)]: { ...good, fetchedAt: now - CLAUDE_MIN_AUTO_REFRESH_MS } });
      await refreshAccountQuotas([claude], { nowMs: now });
      expect(post.mock.calls.some(([, b]) => String((b as { url?: string })?.url).includes('anthropic.com'))).toBe(true);
    } finally {
      post.mockRestore();
      pruneQuotaCache(new Set());
    }
  });
});
