/**
 * How a provider's limit windows depend on each other, which nothing in a provider's reply says.
 *
 * A Claude model's own weekly limit (Fable's, Opus's) sits inside the weekly limit for every model: work on that
 * model stops when either is empty, so 70% of Fable left behind an empty week is nothing to spend. Counting the model's
 * window alone had the pool, its forecast and the account order all promise capacity that wasn't there.
 *
 * The short limit (five hours) is different: empty, it stops the account until it resets, but takes nothing from what
 * the week has left. So it puts an account out for now without changing what the pool holds.
 *
 * Windows are known by their labels everywhere (saved choices, the limit history), so the ties are read from the
 * labels, built from the same strings the rows are.
 */
import { translate } from '../i18n';
import type { QuotaProvider, QuotaRow } from './quotaService';

const NAME = '\u0000';

/** The model in a Claude model's weekly label ("Fable" from "7-day Fable window"), or null for any other label. */
function claudeModelOf(label: string): string | null {
  const [before = '', after = ''] = translate('quota.service.window.sevenDayNamed', { name: NAME }).split(NAME);
  if (label.length <= before.length + after.length || !label.startsWith(before) || !label.endsWith(after)) return null;
  return label.slice(before.length, label.length - after.length);
}

/** The wider window a limit's use also counts against, by its label: null when it stands alone. */
export function widerWindow(provider: QuotaProvider | null | undefined, label: string | null): string | null {
  if (provider !== 'claude' || !label || claudeModelOf(label) === null) return null;
  return translate('quota.service.window.sevenDay');
}

/**
 * The short limit that goes with a window, by its label: empty, the account is out until it resets whatever else it
 * has left. A Codex model's own limits come as a pair under its name ("GPT-5.3 Spark Weekly limit"), so its short one
 * is that pair's.
 */
export function sessionWindow(provider: QuotaProvider | null | undefined, label?: string | null): string | null {
  if (provider === 'claude') return translate('quota.service.window.fiveHour');
  if (provider === 'codex') {
    const week = translate('quota.service.limit.week');
    const named = label && label.length > week.length && label.endsWith(week) ? label.slice(0, -week.length) : '';
    return `${named}${translate('quota.service.limit.fiveHours')}`;
  }
  return null;
}

/** A window's name where there's room for a word or two: a column's heading, a choice in a row of them. */
export function shortWindowName(provider: QuotaProvider | null | undefined, label: string): string {
  if (provider === 'claude') {
    if (label === translate('quota.service.window.fiveHour')) return translate('accounts.window.short.fiveHour');
    if (label === translate('quota.service.window.sevenDay')) return translate('accounts.window.short.sevenDay');
    return claudeModelOf(label) ?? label;
  }
  if (provider === 'codex') {
    // A model's own pair keeps its name in front: "GPT-5.3 Spark Weekly".
    const fiveHours = translate('quota.service.limit.fiveHours');
    const week = translate('quota.service.limit.week');
    if (label.endsWith(fiveHours)) return `${label.slice(0, -fiveHours.length)}${translate('accounts.window.short.fiveHour')}`;
    if (label.endsWith(week)) return `${label.slice(0, -week.length)}${translate('accounts.window.short.weekly')}`;
  }
  return label;
}

/**
 * What a pool measured by a window is capacity for: one model (its own limit, inside the wider one), any model (the
 * wider limit other windows sit inside), or just that window.
 */
export type Measure = { kind: 'model'; name: string } | { kind: 'any' } | { kind: 'window'; name: string };

export function measureOf(provider: QuotaProvider | null | undefined, label: string, labels: string[]): Measure {
  if (widerWindow(provider, label) !== null) return { kind: 'model', name: shortWindowName(provider, label) };
  if (labels.some((other) => widerWindow(provider, other) === label)) return { kind: 'any' };
  return { kind: 'window', name: shortWindowName(provider, label) };
}

/** How a window stands against the wider one it sits inside. */
export type UsableReading = {
  /** The window as it counts: its own row, with what's left and the reset of whichever limit holds it. */
  row: QuotaRow;
  /** The wider window, when the account reports it with a figure. */
  wider?: { label: string; left: number };
  /** The label of the limit that sets what's left: the wider window when it has less, else the window itself. */
  heldBy: string;
};

/**
 * A window's reading as it can be spent: no more than the wider window it sits inside has left. With one of them
 * empty the account is out until that one resets, and with both, until the later of the two.
 */
export function usableReading(provider: QuotaProvider | null | undefined, rows: QuotaRow[], label: string | null): UsableReading | null {
  const own = label === null ? undefined : rows.find((row) => row.label === label);
  if (!own) return null;
  const widerLabel = widerWindow(provider, own.label);
  const wider = widerLabel === null ? undefined : rows.find((row) => row.label === widerLabel);
  if (own.remainingPercent === null || !wider || wider.remainingPercent === null) return { row: own, heldBy: own.label };
  const ownLeft = own.remainingPercent;
  const widerLeft = wider.remainingPercent;
  const tie = { label: wider.label, left: widerLeft };
  if (widerLeft >= ownLeft && ownLeft > 0) return { row: own, wider: tie, heldBy: own.label };
  if (ownLeft <= 0 && widerLeft > 0) return { row: own, wider: tie, heldBy: own.label };
  // Both empty: back when the later one resets, when both say when.
  const later = ownLeft <= 0 && own.resetAtMs !== undefined && (wider.resetAtMs === undefined || own.resetAtMs > wider.resetAtMs) ? own : wider;
  return {
    row: {
      ...own,
      remainingPercent: Math.min(ownLeft, widerLeft),
      reset: later.reset,
      resetAtMs: later.resetAtMs,
      ...(later.windowMs !== undefined ? { windowMs: later.windowMs } : {}),
    },
    wider: tie,
    heldBy: wider.label,
  };
}

/**
 * The wider window as a reset has to reckon with it: `holds` when it has no more left than the window itself, so
 * refilling the window alone hands nothing back.
 */
export type WiderTie = { label: string; left: number; holds: boolean };

export function widerTie(reading: UsableReading | null): WiderTie | undefined {
  if (!reading?.wider) return undefined;
  const { label, left } = reading.wider;
  return { label, left, holds: reading.heldBy === label || left <= (reading.row.remainingPercent ?? 0) };
}

/** A window's row as it counts toward a pool: see `usableReading`. */
export const usableRow = (provider: QuotaProvider | null | undefined, rows: QuotaRow[], label: string | null): QuotaRow | null =>
  usableReading(provider, rows, label)?.row ?? null;

/** A window with more left than can be spent: how much can, and the wider limit that holds it there. */
export type HeldBack = { by: string; usable: number };

/**
 * What the wider window keeps a window from spending, null when it has room for all of it. Under a percent isn't worth
 * drawing or saying.
 */
export function heldBack(provider: QuotaProvider | null | undefined, rows: QuotaRow[], label: string): HeldBack | null {
  const reading = usableReading(provider, rows, label);
  const own = rows.find((row) => row.label === label)?.remainingPercent ?? null;
  const usable = reading?.row.remainingPercent ?? null;
  if (!reading || own === null || usable === null || reading.heldBy === label || own - usable < 1) return null;
  return { by: reading.heldBy, usable: Math.max(0, usable) };
}

/**
 * Where an account stands for work measured by a window, right now.
 * - `usable`: it has room, `percent` of an account's worth.
 * - `out`: it can't take that work until `backAtMs`: the window or the wider one is empty (`heldBy` names which), or
 *   its short limit is (`resting`), which leaves what it has for the week untouched.
 * - `unread`: no figure for the window.
 */
export type Standing =
  | { state: 'usable'; percent: number; heldBy: string }
  | { state: 'out'; percent: number; heldBy: string; backAtMs?: number; resting?: true }
  | { state: 'unread' };

export function accountStanding(provider: QuotaProvider | null | undefined, rows: QuotaRow[], label: string | null): Standing {
  const reading = usableReading(provider, rows, label);
  const percent = reading?.row.remainingPercent ?? null;
  if (!reading || percent === null) return { state: 'unread' };
  if (percent <= 0) {
    return { state: 'out', percent: 0, heldBy: reading.heldBy, ...(reading.row.resetAtMs !== undefined ? { backAtMs: reading.row.resetAtMs } : {}) };
  }
  const sessionLabel = sessionWindow(provider, label);
  const session = sessionLabel === null || sessionLabel === label ? undefined : rows.find((row) => row.label === sessionLabel);
  if (session && session.remainingPercent !== null && session.remainingPercent <= 0) {
    return { state: 'out', percent, heldBy: session.label, resting: true, ...(session.resetAtMs !== undefined ? { backAtMs: session.resetAtMs } : {}) };
  }
  return { state: 'usable', percent, heldBy: reading.heldBy };
}
