/**
 * Accounts › Limits' rows: which accounts can take the work a pool is measured by right now, which are out and until
 * when, and how much of each limit's bar can be spent.
 */
import { capForRow, type AccountCap } from './accountReserves';
import { displayRows } from './accountLimits';
import type { AuthFileAvailability } from './authFiles';
import { accountStanding, sessionWindow, widerWindow, type Standing } from './limitWindows';
import type { AuthFile, QuotaProvider, QuotaRow, QuotaState } from './quotaService';

/**
 * An account as the list places it: with the usable ones, or out until `backAtMs` when something says when. One that
 * waits on the person (a new sign-in, a plan) has no time: no reset brings it back.
 */
export type PlacedAccount<T> = {
  account: T;
  standing: Standing;
  availability: AuthFileAvailability;
  out: boolean;
  backAtMs?: number;
};

/**
 * Each account's place for work measured by a window. One is out when the window, the wider one it sits inside or its
 * short limit is empty, and when the core can't use the credential: at a limit, signed out, or refused. One that's
 * only retrying stays with the usable, since it comes back in moments.
 */
export function placeAccounts<T extends { file: AuthFile; quota: QuotaState }>(
  provider: QuotaProvider,
  accounts: T[],
  label: string | null,
  availabilityOf: (file: AuthFile) => AuthFileAvailability,
): PlacedAccount<T>[] {
  return accounts.map((account) => {
    const standing = accountStanding(provider, displayRows(account.quota), label);
    const availability = availabilityOf(account.file);
    const waits = availability.kind === 'signin' || availability.kind === 'access';
    const refused = waits || availability.kind === 'limit' || availability.kind === 'unavailable';
    const retryAtMs = availability.kind === 'limit' || availability.kind === 'unavailable' ? availability.retryAtMs : undefined;
    const backAtMs = waits ? undefined : (standing.state === 'out' ? standing.backAtMs : undefined) ?? retryAtMs;
    return { account, standing, availability, out: standing.state === 'out' || refused, ...(backAtMs !== undefined ? { backAtMs } : {}) };
  });
}

/** The out accounts in the order they come back, those with no time last. */
export const byReturn = <T extends { backAtMs?: number }>(items: T[]): T[] =>
  [...items].sort((a, b) => (a.backAtMs ?? Number.POSITIVE_INFINITY) - (b.backAtMs ?? Number.POSITIVE_INFINITY));

/** One limit on an account's row. */
export type LimitBar = {
  row: QuotaRow;
  /** What the limit has left, 0 to 100, or null with no figure. */
  left: number | null;
  /** How much of that can be spent on the measured work right now: the rest is there, but held up. */
  solid: number;
  /** Whether the limit bears on the measured work: the window itself, the wider one and the short one. */
  counted: boolean;
};

const clamp = (value: number) => Math.max(0, Math.min(100, value));

/**
 * An account's limits, one per column, null where it doesn't report that window. What can be spent is nothing on an
 * account that's out, no more of the measured window than the wider one allows, and no more of any than the account's
 * cap leaves. Limits that don't bear on the measure, and every limit of an account that's turned off, are shown as
 * they stand.
 */
export function limitBars(
  provider: QuotaProvider,
  rows: QuotaRow[],
  columns: string[],
  label: string | null,
  standing: Standing,
  { cap = null, nowMs, off = false, out = false }: { cap?: AccountCap | null; nowMs: number; off?: boolean; out?: boolean },
): Array<LimitBar | null> {
  const wider = widerWindow(provider, label);
  const session = sessionWindow(provider, label);
  return columns.map((column) => {
    const row = rows.find((item) => item.label === column);
    if (!row) return null;
    const left = row.remainingPercent === null ? null : clamp(row.remainingPercent);
    const counted = !off && (column === label || column === wider || column === session);
    if (left === null || !counted) return { row, left, solid: left ?? 0, counted };
    if (out || standing.state === 'out') return { row, left, solid: 0, counted };
    let solid = left;
    if (column === label && standing.state === 'usable') solid = Math.min(solid, standing.percent);
    const capped = cap ? capForRow(row, cap, nowMs) : null;
    // The cap pauses the account at this much left, so that much stays unspent.
    if (capped) solid = Math.min(solid, Math.max(0, left - (100 - capped.percent)));
    return { row, left, solid, counted };
  });
}

/** How much of a bar is there but can't be spent, when it's enough to draw and say. */
export const heldUp = (bar: LimitBar | null): number => {
  if (!bar || !bar.counted || bar.left === null) return 0;
  const held = bar.left - bar.solid;
  return held >= 1 ? held : 0;
};

/**
 * How much of what an account has for the measured work its cap holds back right now, in percent of the account. Zero
 * without a cap, on an account that's out, and where the cap's line is below what's left to hold.
 */
export function capHold(rows: QuotaRow[], standing: Standing, cap: AccountCap | null | undefined, nowMs: number): number {
  if (!cap || standing.state !== 'usable') return 0;
  const row = rows.find((item) => item.label === standing.heldBy);
  const capped = row ? capForRow(row, cap, nowMs) : null;
  return capped ? Math.max(0, Math.min(standing.percent, 100 - capped.percent)) : 0;
}
