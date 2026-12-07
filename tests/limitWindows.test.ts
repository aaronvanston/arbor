import { describe, expect, test } from 'bun:test';
import { accountStanding, heldBack, measureOf, sessionWindow, shortWindowName, usableReading, usableRow, widerTie, widerWindow } from '../src/services/limitWindows';
import type { QuotaRow } from '../src/services/quotaService';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIVE = '5-hour window';
const WEEK = '7-day window';
const FABLE = '7-day Fable window';

const rows = (fable: number | null, week: number | null, five: number | null = 80): QuotaRow[] => [
  { label: FIVE, remainingPercent: five, resetAtMs: 2 * HOUR },
  { label: WEEK, remainingPercent: week, resetAtMs: 3 * DAY },
  { label: FABLE, remainingPercent: fable, resetAtMs: 5 * DAY },
];

describe('how limit windows depend on each other', () => {
  test('a Claude model’s week sits inside the week for every model, and nothing else does', () => {
    expect(widerWindow('claude', FABLE)).toBe(WEEK);
    expect(widerWindow('claude', '7-day Opus window')).toBe(WEEK);
    expect(widerWindow('claude', WEEK)).toBeNull();
    expect(widerWindow('claude', FIVE)).toBeNull();
    expect(widerWindow('codex', 'Weekly limit')).toBeNull();
    expect(widerWindow(undefined, FABLE)).toBeNull();
  });

  test('names each provider’s short limit', () => {
    expect(sessionWindow('claude')).toBe(FIVE);
    expect(sessionWindow('codex')).toBe('5-hour limit');
    expect(sessionWindow('codex', 'Weekly limit')).toBe('5-hour limit');
    // A model's own pair of limits: its weekly one rests on its own short one.
    expect(sessionWindow('codex', 'GPT-5.3 Spark Weekly limit')).toBe('GPT-5.3 Spark 5-hour limit');
    expect(sessionWindow('xai')).toBeNull();
  });

  test('shortens a window’s name for a column or a choice', () => {
    expect([FIVE, WEEK, FABLE].map((label) => shortWindowName('claude', label))).toEqual(['5-hour', '7-day', 'Fable']);
    expect(['5-hour limit', 'Weekly limit', 'GPT-5.3 Spark Weekly limit', 'Code review'].map((label) => shortWindowName('codex', label)))
      .toEqual(['5-hour', 'Weekly', 'GPT-5.3 Spark Weekly', 'Code review']);
  });

  test('says what a pool measured by a window is capacity for', () => {
    const labels = [FIVE, WEEK, FABLE];
    expect(measureOf('claude', FABLE, labels)).toEqual({ kind: 'model', name: 'Fable' });
    expect(measureOf('claude', WEEK, labels)).toEqual({ kind: 'any' });
    expect(measureOf('claude', FIVE, labels)).toEqual({ kind: 'window', name: '5-hour' });
    // With no model's window reported, the week is just the week.
    expect(measureOf('claude', WEEK, [FIVE, WEEK])).toEqual({ kind: 'window', name: '7-day' });
    expect(measureOf('codex', 'Weekly limit', ['5-hour limit', 'Weekly limit'])).toEqual({ kind: 'window', name: 'Weekly' });
  });
});

describe('what a window has to spend', () => {
  test('is its own figure while the wider window has more', () => {
    const reading = usableReading('claude', rows(30, 80), FABLE);
    expect(reading?.row).toMatchObject({ label: FABLE, remainingPercent: 30, resetAtMs: 5 * DAY });
    expect(reading?.heldBy).toBe(FABLE);
    expect(widerTie(reading ?? null)).toEqual({ label: WEEK, left: 80, holds: false });
  });

  test('is no more than the wider window has, back at that one’s reset', () => {
    // Fable has 70% of its own week, but the week for every model is empty: nothing to spend until it resets.
    const stuck = usableReading('claude', rows(70, 0), FABLE);
    expect(stuck?.row).toMatchObject({ label: FABLE, remainingPercent: 0, resetAtMs: 3 * DAY });
    expect(stuck?.heldBy).toBe(WEEK);
    expect(widerTie(stuck ?? null)).toEqual({ label: WEEK, left: 0, holds: true });
    expect(usableRow('claude', rows(60, 8), FABLE)).toMatchObject({ remainingPercent: 8, resetAtMs: 3 * DAY });
  });

  test('is nothing with its own window empty, whatever the week has left', () => {
    const reading = usableReading('claude', rows(0, 60), FABLE);
    expect(reading?.row).toMatchObject({ remainingPercent: 0, resetAtMs: 5 * DAY });
    expect(reading?.heldBy).toBe(FABLE);
    // A reset for Fable alone hands back up to what the week has.
    expect(widerTie(reading ?? null)).toEqual({ label: WEEK, left: 60, holds: false });
  });

  test('waits for the later reset with both empty', () => {
    expect(usableReading('claude', rows(0, 0), FABLE)?.row.resetAtMs).toBe(5 * DAY);
    const weekLater = rows(0, 0).map((row) => (row.label === WEEK ? { ...row, resetAtMs: 6 * DAY } : row));
    expect(usableReading('claude', weekLater, FABLE)?.row.resetAtMs).toBe(6 * DAY);
  });

  test('leaves a window that stands alone, or one whose wider window has no figure, as it is', () => {
    expect(usableRow('claude', rows(70, 0), WEEK)).toMatchObject({ label: WEEK, remainingPercent: 0 });
    expect(usableRow('claude', rows(70, null), FABLE)).toMatchObject({ remainingPercent: 70, resetAtMs: 5 * DAY });
    // Without the provider nothing is known to tie them.
    expect(usableRow(undefined, rows(70, 0), FABLE)).toMatchObject({ remainingPercent: 70 });
    expect(usableRow('claude', rows(70, 0), 'Extra usage')).toBeNull();
    expect(usableRow('claude', rows(70, 0), null)).toBeNull();
  });
});

describe('what the wider window keeps from being spent', () => {
  test('is the part of a model’s window above what the week has left', () => {
    expect(heldBack('claude', rows(60, 20), FABLE)).toEqual({ by: WEEK, usable: 20 });
    expect(heldBack('claude', rows(88, 0), FABLE)).toEqual({ by: WEEK, usable: 0 });
  });

  test('is nothing with room in the week, with the window itself empty, or under a percent', () => {
    expect(heldBack('claude', rows(20, 60), FABLE)).toBeNull();
    expect(heldBack('claude', rows(0, 0), FABLE)).toBeNull();
    expect(heldBack('claude', rows(20.5, 20), FABLE)).toBeNull();
    expect(heldBack('claude', rows(60, null), FABLE)).toBeNull();
  });

  test('is nothing for the week itself, or for a provider whose windows stand alone', () => {
    expect(heldBack('claude', rows(60, 20), WEEK)).toBeNull();
    expect(heldBack('codex', rows(60, 20), FABLE)).toBeNull();
  });
});

describe('where an account stands', () => {
  test('is usable with room in the window, the wider one and the short one', () => {
    expect(accountStanding('claude', rows(60, 8), FABLE)).toEqual({ state: 'usable', percent: 8, heldBy: WEEK });
    expect(accountStanding('claude', rows(30, 80), FABLE)).toEqual({ state: 'usable', percent: 30, heldBy: FABLE });
  });

  test('is out until the limit that holds it resets', () => {
    expect(accountStanding('claude', rows(70, 0), FABLE)).toEqual({ state: 'out', percent: 0, heldBy: WEEK, backAtMs: 3 * DAY });
    expect(accountStanding('claude', rows(0, 60), FABLE)).toEqual({ state: 'out', percent: 0, heldBy: FABLE, backAtMs: 5 * DAY });
  });

  test('rests while its short limit is empty, keeping what it has for the week', () => {
    expect(accountStanding('claude', rows(60, 80, 0), FABLE)).toEqual({ state: 'out', percent: 60, heldBy: FIVE, resting: true, backAtMs: 2 * HOUR });
    // Measured by the short limit itself, it's just out.
    expect(accountStanding('claude', rows(60, 80, 0), FIVE)).toEqual({ state: 'out', percent: 0, heldBy: FIVE, backAtMs: 2 * HOUR });
    const codex: QuotaRow[] = [{ label: '5-hour limit', remainingPercent: 0, resetAtMs: HOUR }, { label: 'Weekly limit', remainingPercent: 40, resetAtMs: DAY }];
    expect(accountStanding('codex', codex, 'Weekly limit')).toMatchObject({ state: 'out', percent: 40, resting: true, backAtMs: HOUR });
  });

  test('is unread without a figure', () => {
    expect(accountStanding('claude', [], FABLE)).toEqual({ state: 'unread' });
    expect(accountStanding('claude', rows(null, 50), FABLE)).toEqual({ state: 'unread' });
  });
});
