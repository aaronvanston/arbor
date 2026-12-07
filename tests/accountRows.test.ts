import { describe, expect, test } from 'bun:test';
import { byReturn, capHold, heldUp, limitBars, placeAccounts } from '../src/services/accountRows';
import type { AuthFileAvailability } from '../src/services/authFiles';
import { accountStanding } from '../src/services/limitWindows';
import type { AuthFile, QuotaRow, QuotaState } from '../src/services/quotaService';
import { itemAt } from './support/items';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 100 * DAY;
const FIVE = '5-hour window';
const WEEK = '7-day window';
const FABLE = '7-day Fable window';
const OPUS = '7-day Opus window';
const COLUMNS = [FIVE, WEEK, FABLE, OPUS];

const rows = (fable: number, week: number, five = 80): QuotaRow[] => [
  { label: FIVE, remainingPercent: five, resetAtMs: NOW + 2 * HOUR, windowMs: 5 * HOUR },
  { label: WEEK, remainingPercent: week, resetAtMs: NOW + 3 * DAY, windowMs: 7 * DAY },
  { label: FABLE, remainingPercent: fable, resetAtMs: NOW + 5 * DAY, windowMs: 7 * DAY },
  { label: OPUS, remainingPercent: 90, resetAtMs: NOW + 5 * DAY, windowMs: 7 * DAY },
];
const quota = (list: QuotaRow[]): QuotaState => ({ status: 'success', rows: list });
const account = (name: string, list: QuotaRow[]) => ({ name, file: { name: `${name}.json`, provider: 'claude' } as AuthFile, quota: quota(list) });
const ready = (): AuthFileAvailability => ({ kind: 'ready' });
const solids = (list: QuotaRow[], label: string, options: Partial<Parameters<typeof limitBars>[5]> = {}) =>
  limitBars('claude', list, COLUMNS, label, accountStanding('claude', list, label), { nowMs: NOW, ...options })
    .map((bar) => (bar ? [bar.left, bar.solid, bar.counted] : null));

describe('placing accounts', () => {
  test('puts an account out while a limit that bears on the measure is empty, with when it’s back', () => {
    const placed = placeAccounts('claude', [
      account('cam-work', rows(60, 8)),
      account('cam-home', rows(70, 0)),
      account('cam-spare', rows(50, 50, 0)),
    ], FABLE, ready);
    expect(placed.map((item) => [item.account.name, item.out, item.backAtMs])).toEqual([
      ['cam-work', false, undefined],
      ['cam-home', true, NOW + 3 * DAY],
      ['cam-spare', true, NOW + 2 * HOUR],
    ]);
    expect(byReturn(placed.filter((item) => item.out)).map((item) => item.account.name)).toEqual(['cam-spare', 'cam-home']);
  });

  test('puts an account the core can’t use out, and leaves one that’s only retrying', () => {
    const states: Record<string, AuthFileAvailability> = {
      'cam-work.json': { kind: 'limit', retryAtMs: NOW + HOUR },
      'cam-home.json': { kind: 'signin', message: 'Sign in again' },
      'cam-spare.json': { kind: 'retrying', message: 'Retrying' },
    };
    const placed = placeAccounts('claude', ['cam-work', 'cam-home', 'cam-spare'].map((name) => account(name, rows(60, 60))), FABLE,
      (file) => states[String(file.name)] ?? ready());
    expect(placed.map((item) => [item.out, item.backAtMs])).toEqual([[true, NOW + HOUR], [true, undefined], [false, undefined]]);
    // One that needs signing in again isn't back when its limit resets.
    const signedOut = placeAccounts('claude', [account('cam-home', rows(70, 0))], FABLE, () => ({ kind: 'signin', message: 'Sign in again' }));
    expect(itemAt(signedOut, 0)).toMatchObject({ out: true });
    expect(itemAt(signedOut, 0).backAtMs).toBeUndefined();
    // Those with no time to come back go last.
    expect(byReturn(placed.filter((item) => item.out).reverse()).map((item) => item.account.name)).toEqual(['cam-work', 'cam-home']);
  });
});

describe('an account’s bars', () => {
  test('show the measured window only as far as the wider one allows, and the rest as they are', () => {
    // Fable has 60% of its own week, and the week for every model 8%: 8% of Fable is solid, the rest pale.
    expect(solids(rows(60, 8), FABLE)).toEqual([[80, 80, true], [8, 8, true], [60, 8, true], [90, 90, false]]);
    expect(solids(rows(30, 80), FABLE)).toEqual([[80, 80, true], [80, 80, true], [30, 30, true], [90, 90, false]]);
    // Measured for any model, a model's own week doesn't bear on it.
    expect(solids(rows(60, 8), WEEK)).toEqual([[80, 80, true], [8, 8, true], [60, 60, false], [90, 90, false]]);
  });

  test('have nothing solid on an account that’s out', () => {
    expect(solids(rows(70, 0), FABLE)).toEqual([[80, 0, true], [0, 0, true], [70, 0, true], [90, 90, false]]);
    // Resting on its short limit: the week is there, and can't be spent until that's back.
    expect(solids(rows(60, 80, 0), FABLE)).toEqual([[0, 0, true], [80, 0, true], [60, 0, true], [90, 90, false]]);
    // Out because the core can't use it, whatever its limits say.
    expect(itemAt(solids(rows(60, 80), FABLE, { out: true }), 2)).toEqual([60, 0, true]);
  });

  test('hold back what the account’s cap keeps', () => {
    // A cap of 70% used pauses the account with 30% left.
    const capped = solids(rows(60, 80), FABLE, { cap: { percent: 70, ease: false } });
    expect(capped).toEqual([[80, 50, true], [80, 50, true], [60, 30, true], [90, 90, false]]);
    const list = rows(60, 80);
    expect(capHold(list, accountStanding('claude', list, FABLE), { percent: 70, ease: false }, NOW)).toBe(30);
    // With less left than the cap keeps, all of it is held.
    const low = rows(20, 80);
    expect(capHold(low, accountStanding('claude', low, FABLE), { percent: 70, ease: false }, NOW)).toBe(20);
    expect(capHold(list, accountStanding('claude', list, FABLE), null, NOW)).toBe(0);
    expect(capHold(rows(70, 0), accountStanding('claude', rows(70, 0), FABLE), { percent: 70, ease: false }, NOW)).toBe(0);
  });

  test('are shown as they stand on an account that’s turned off, and leave a gap for a window it doesn’t report', () => {
    const bars = limitBars('claude', rows(60, 8).slice(0, 2), COLUMNS, null, { state: 'unread' }, { nowMs: NOW, off: true });
    expect(bars.map((bar) => (bar ? [bar.left, bar.solid, bar.counted] : null))).toEqual([[80, 80, false], [8, 8, false], null, null]);
    expect(bars.every((bar) => heldUp(bar) === 0)).toBe(true);
  });

  test('say how much is held up once it’s enough to draw', () => {
    const bars = limitBars('claude', rows(60, 8), COLUMNS, FABLE, accountStanding('claude', rows(60, 8), FABLE), { nowMs: NOW });
    expect(bars.map(heldUp)).toEqual([0, 0, 52, 0]);
    const close = rows(60, 59.6);
    expect(limitBars('claude', close, COLUMNS, FABLE, accountStanding('claude', close, FABLE), { nowMs: NOW }).map(heldUp)).toEqual([0, 0, 0, 0]);
  });
});
