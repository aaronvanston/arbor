import { afterEach, expect, jest, test } from 'bun:test';
import { windowRelease } from '../src/services/windowRelease';

const tick = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
afterEach(() => jest.useRealTimers());

test('a reopen cancels the old ticket even if a save settles after another close', async () => {
  jest.useFakeTimers();
  const tickets: number[] = [];
  let finish = () => {};
  const saving = new Promise<void>((resolve) => { finish = resolve; });
  const guard = windowRelease(() => false, () => saving, async (ticket) => { tickets.push(ticket); return true; });
  guard.close(1);
  await tick(5_000);
  guard.cancel();
  guard.close(2);
  finish();
  await tick(4_999);
  expect(tickets).toEqual([]);
  await tick(1);
  expect(tickets).toEqual([2]);
});

test('an edit started during a save, a continued hold and a native refusal each postpone release', async () => {
  jest.useFakeTimers();
  let busy = false;
  let saves = 0;
  let attempts = 0;
  const guard = windowRelease(() => busy, async () => { busy = ++saves === 1; }, async () => ++attempts >= 2);
  guard.close(1);
  await tick(5_000);
  await tick(30_000);
  expect(saves).toBe(1);
  expect(attempts).toBe(0);
  busy = false;
  await tick(30_000);
  expect(attempts).toBe(1);
  await tick(30_000);
  await tick(30_000);
  expect(attempts).toBe(2);
});
