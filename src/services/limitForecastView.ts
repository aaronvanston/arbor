import { useEffect, useState } from 'react';
import type { AppPreferences } from '../appPreferences';
import { invokeCommand } from '../native/commands';
import type { LimitTrendAccount } from '../native/types';
import { useResetUsesRecorded } from './accountLimitHistory';
import {
  FORECAST_HISTORY_MS, FORECAST_HORIZON_OPTIONS, FORECAST_LOOKBACK_OPTIONS, type ForecastModel, type ForecastSettings,
} from './limitForecast';
import { widerWindow } from './limitWindows';
import type { QuotaProvider } from './quotaService';
import { savedStore, storedRecord } from './savedStore';

const DAY = 86_400_000;

/** How the forecast panel is laid out in this window: how far ahead it looks, and which chart. */
export type ForecastView = { horizonDays: number; tab: 'remaining' | 'drain'; /** The whole chart, with its history, rather than the strip of the days ahead. */ open: boolean };
const DEFAULT_VIEW: ForecastView = { horizonDays: 7, tab: 'remaining', open: false };

function parseView(raw: string | null): ForecastView {
  const record = storedRecord(raw);
  const horizon = Number(record.horizonDays);
  return {
    horizonDays: (FORECAST_HORIZON_OPTIONS as readonly number[]).includes(horizon) ? horizon : DEFAULT_VIEW.horizonDays,
    tab: record.tab === 'drain' ? 'drain' : 'remaining',
    open: record.open === true,
  };
}

const view = savedStore<ForecastView>({ key: 'arbor.limit-forecast.v1', parse: parseView, fallback: DEFAULT_VIEW, place: 'window' });
export const useForecastView = view.useValue;
export const setForecastView = (change: Partial<ForecastView>) => view.set({ ...view.get(), ...change });

/** The forecast's settings from the app's preferences, with anything unknown (set by hand, or by the CLI) as its default. */
export function forecastSettingsFrom(preferences: Pick<AppPreferences, 'forecastModel' | 'forecastLookbackDays' | 'forecastRatePerHour'>): ForecastSettings {
  const model: ForecastModel = preferences.forecastModel === 'recent' ? 'recent' : 'weekly';
  const lookback = (FORECAST_LOOKBACK_OPTIONS as readonly number[]).includes(preferences.forecastLookbackDays) ? preferences.forecastLookbackDays : 7;
  const rate = Number(preferences.forecastRatePerHour);
  return { model, lookbackDays: lookback, ratePerHour: Number.isFinite(rate) && rate > 0 ? rate : null };
}

/**
 * How far back the chart draws for a horizon: as far as it looks ahead, so now sits in the middle. With readings that
 * don't go back that far it draws what there is, and never less than a quarter of the horizon (a day at least), so
 * a new install isn't half an empty chart.
 */
export function forecastHistoryMs(horizonDays: number, readings: LimitTrendAccount[] | null = null, nowMs = Date.now()) {
  const ahead = horizonDays * DAY;
  if (readings === null) return ahead;
  const oldest = Math.min(nowMs, ...readings.map((account) => account.readings[0]?.[0] ?? nowMs));
  return Math.min(ahead, Math.max(DAY, ahead / 4, nowMs - oldest));
}

/**
 * A window's readings as they could be spent, given those of the wider window it sits inside: at each moment either
 * was read, the lower of the two as they then stood, with that one's reset. An account the wider window has nothing
 * for keeps its own readings.
 */
export function usableTrend(own: LimitTrendAccount[], wider: LimitTrendAccount[]): LimitTrendAccount[] {
  const widerOf = new Map(wider.map((account) => [account.account, account.readings]));
  return own.map((account) => {
    const outer = widerOf.get(account.account);
    if (!outer?.length) return account;
    const times = [...new Set([...account.readings, ...outer].map(([t]) => t))].sort((a, b) => a - b);
    const readings: LimitTrendAccount['readings'] = [];
    let inner = -1;
    let around = -1;
    times.forEach((t) => {
      while ((account.readings[inner + 1]?.[0] ?? Number.POSITIVE_INFINITY) <= t) inner += 1;
      while ((outer[around + 1]?.[0] ?? Number.POSITIVE_INFINITY) <= t) around += 1;
      const mine = account.readings[inner];
      const theirs = outer[around];
      // Before the window's own first reading there's nothing of it to hold back.
      if (!mine) return;
      const held = theirs && theirs[1] < mine[1] ? theirs : mine;
      readings.push([t, held[1], held[2]]);
    });
    return { ...account, readings };
  });
}

/** A window's readings over the forecast's history, held to the wider window it sits inside where the provider has one. */
export async function loadLimitTrend(provider: string, window: string, nowMs = Date.now()) {
  const sinceMs = nowMs - FORECAST_HISTORY_MS;
  const wider = widerWindow(provider as QuotaProvider, window);
  const [own, outer] = await Promise.all([
    invokeCommand('get_limit_trend', { provider, window, sinceMs }),
    wider === null ? null : invokeCommand('get_limit_trend', { provider, window: wider, sinceMs }),
  ]);
  return outer === null ? own : usableTrend(own, outer);
}

/**
 * A provider window's readings over the last four weeks, read again whenever `version` changes (the accounts' latest
 * refresh), so the chart follows the limits without polling. Null until the first read lands. Read once more when a
 * reset Arbor used lands in the history: that write races the read its refresh sets off, and names the reset.
 */
export function useLimitTrend(provider: string, window: string | null, version: number) {
  const resetsRecorded = useResetUsesRecorded();
  const [state, setState] = useState<{ key: string; readings: LimitTrendAccount[] | null; failed: boolean }>({ key: '', readings: null, failed: false });
  const key = `${provider}\u0000${window ?? ''}`;
  useEffect(() => {
    if (!window) return;
    let current = true;
    loadLimitTrend(provider, window)
      .then((readings) => { if (current) setState({ key, readings, failed: false }); })
      .catch((error: unknown) => {
        console.warn('Failed to read limit history', error);
        if (current) setState((previous) => ({ key, readings: previous.key === key ? previous.readings : [], failed: true }));
      });
    return () => { current = false; };
  }, [key, provider, window, version, resetsRecorded]);
  return state.key === key ? state : { key, readings: null, failed: false };
}
