import { askMonitors, hasMonitorService } from './monitorLink';
import { holdReload } from './reloadHolds';
import type { JsonValue } from '../native/types';
import {
  captureQuotaCacheGeneration,
  commitQuotaCacheIfCurrent,
  getQuotaCacheSnapshot,
  updateQuotaCache,
} from './quotaCache';
import { noteResetUsed, type ResetUse } from './accountLimitHistory';
import { readBoolean } from './managementApi';
import {
  claimClaudeBankedReset, consumeCodexResetCredit, idleQuota, providerForFile, quotaKey, usableClaudeReset,
  type AuthFile, type ClaudeResetKind, type QuotaState,
} from './quotaService';

const pendingActions = new Set<string>();
type QuotaActionResult = NonNullable<QuotaState['actionResult']>;
type QuotaActionOutcome = 'canceled' | QuotaActionResult['status'];

/** The last reset's outcome is unknown, so quota has to be refreshed before another is offered. */
export const resetUnconfirmed = (quota: QuotaState): boolean =>
  quota.actionResult?.action === 'reset'
  && (quota.actionResult.status === 'error' || quota.actionResult.status === 'refresh-error');

export const canResetCodexQuota = (file: AuthFile, quota: QuotaState): boolean =>
  providerForFile(file) === 'codex'
  && !readBoolean(file, 'disabled')
  && quota.status === 'success'
  && (quota.resetCredits ?? 0) > 0
  && quota.resetCreditsApplicable !== 0
  && !resetUnconfirmed(quota);

/** Whether a Claude banked reset can be used now: the kind given, or any. */
export const canResetClaudeQuota = (file: AuthFile, quota: QuotaState, kind?: ClaudeResetKind): boolean =>
  providerForFile(file) === 'claude'
  && !readBoolean(file, 'disabled')
  && quota.status === 'success'
  && Boolean(usableClaudeReset(quota, kind))
  && !resetUnconfirmed(quota);

export const canResetQuota = (file: AuthFile, quota: QuotaState): boolean =>
  canResetCodexQuota(file, quota) || canResetClaudeQuota(file, quota);

async function runConfirmedQuotaAction(
  file: AuthFile,
  action: 'reset',
  confirmAction: () => Promise<boolean>,
  execute: (file: AuthFile) => Promise<QuotaState>,
  /** The reset this spends, for the limit history. */
  use: ResetUse,
): Promise<QuotaActionOutcome> {
  const key = quotaKey(file);
  const original = getQuotaCacheSnapshot()[key];
  const previous = original ?? idleQuota();
  if (pendingActions.has(key) || previous.status === 'loading' || readBoolean(file, 'disabled')) return 'canceled';
  const generation = captureQuotaCacheGeneration();
  pendingActions.add(key);
  const release = holdReload('confirmation');
  let usedAt: number | null = null;
  let pending: QuotaState | undefined;
  const commit = (quota: QuotaState) => {
    commitQuotaCacheIfCurrent(generation, () => {
      updateQuotaCache((current) => current[key] === pending ? { ...current, [key]: quota } : current);
    });
  };
  try {
    if (await confirmAction() !== true || captureQuotaCacheGeneration() !== generation
      || getQuotaCacheSnapshot()[key] !== original) return 'canceled';
    pending = { ...previous, status: 'loading', pendingAction: action, actionResult: undefined };
    updateQuotaCache((current) => ({ ...current, [key]: pending! }));
    const startedAtMs = Date.now();
    const result = await execute(file);
    // A provider that reports its own outcome sets it on the result.
    const reported = result.actionResult;
    // Only a reset known to have gone through is put in the limit history, even when the refresh after it failed.
    if (reported ? reported.status === 'success' : result.status !== 'error') {
      usedAt = startedAtMs;
      if (!hasMonitorService()) noteResetUsed(key, use, startedAtMs);
    }
    if (result.status === 'error') {
      // The refresh afterward failed, so keep the last quota shown. Only an
      // outcome that spent nothing stands; anything else needs a refresh first.
      const actionResult: QuotaActionResult = reported && reported.status !== 'success'
        ? reported
        : { action, status: 'refresh-error', error: result.error };
      commit({ ...previous, actionResult });
      return actionResult.status;
    }
    const actionResult: QuotaActionResult = reported ?? { action, status: 'success' };
    commit({ ...result, actionResult });
    return actionResult.status;
  } catch (error) {
    if (!pending) throw error;
    commit({ ...previous, actionResult: { action, status: 'error', error: error instanceof Error ? error.message : String(error) } });
    return 'error';
  } finally {
    try {
      const quota = getQuotaCacheSnapshot()[key];
      if (hasMonitorService() && pending && quota && !quota.pendingAction && generation === captureQuotaCacheGeneration()) {
        // A failed observation must not turn a successful, irreversible reset into a retry.
        await askMonitors({ kind: 'reading', key, quota: quota as JsonValue, used: usedAt === null ? null : { ...use, atMs: usedAt } })
          .catch(() => console.warn('Could not share the latest limit reading'));
      }
    } finally {
      pendingActions.delete(key);
      release();
    }
  }
}

export function resetCodexQuotaWithConfirmation(file: AuthFile, confirmReset: () => Promise<boolean>): Promise<QuotaActionOutcome> {
  if (!canResetCodexQuota(file, getQuotaCacheSnapshot()[quotaKey(file)] ?? idleQuota())) return Promise.resolve('canceled');
  return runConfirmedQuotaAction(file, 'reset', confirmReset, consumeCodexResetCredit, { reset: 'manual', windows: null });
}

/** Uses a Claude banked reset shown on the account, once confirmed: the kind given, or the one that leads. */
export function resetClaudeQuotaWithConfirmation(
  file: AuthFile,
  confirmReset: () => Promise<boolean>,
  kind?: ClaudeResetKind,
): Promise<QuotaActionOutcome> {
  const quota = getQuotaCacheSnapshot()[quotaKey(file)] ?? idleQuota();
  const offer = usableClaudeReset(quota, kind);
  const grantId = offer?.grantId;
  if (!grantId || !canResetClaudeQuota(file, quota, kind)) return Promise.resolve('canceled');
  const expected = { grantId, earlyUse: offer.earlyUse !== undefined };
  // A Fable reset hands some of the week back too, so the week's history names it as well.
  const windows = [...offer.windows, ...(offer.givesBackTo ? [offer.givesBackTo] : [])];
  return runConfirmedQuotaAction(file, 'reset', confirmReset, (target) => claimClaudeBankedReset(target, expected), { reset: offer.kind, windows });
}
