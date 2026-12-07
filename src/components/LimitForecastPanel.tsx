import { useMemo, useState } from 'react';
import { useAppPreferences } from '../appPreferences';
import type { OutOfPool } from '../services/accountShelf';
import { useI18n } from '../i18n';
import { formatDate, formatDuration, formatSoon, formatWhen } from '../lib/format';
import { cn } from '../lib/utils';
import { partialHeadline, staleLimits, staleNoteKey, type Headline } from '../services/accountLimits';
import { areaUnder, dayTicks, diamondPath, dryStretches, straightLine } from '../services/forecastChart';
import {
  buildForecast, forecastAccounts, FORECAST_HORIZON_OPTIONS, type Advice, type Forecast, type ForecastAccount, type ResetMark, type Resting,
} from '../services/limitForecast';
import { forecastHistoryMs, forecastSettingsFrom, setForecastView, useForecastView, useLimitTrend } from '../services/limitForecastView';
import type { Measure } from '../services/limitWindows';
import type { ClaudeResetKind } from '../services/quotaService';
import { useQuotaClock } from '../services/quotaTime';
import { resetKindCount, resetKindName } from '../services/resetKinds';
import { SettingsBlock } from './layout/settings';
import { formatPoolAmount, formatPoolPercent, LimitForecastChart, type ForecastTab } from './LimitForecastChart';
import { Button } from './ui/button';
import {
  ChevronDown, ChevronRight, History, MoreHorizontal, RotateCcw, Settings2,
} from './ui/icons';
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from './ui/menu';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from './ui/select';
import { Spinner } from './ui/spinner';

/** A suggested reset offers its button from this long before it's due: before then, using it would be spending it early. */
const CLAIM_DUE_MS = 3_600_000;

const rate = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;

/**
 * A provider's pool on Accounts › Limits, as one panel: what's left for the work it's measured by, how many accounts
 * can take that work now, a sentence on when it runs out and what to do, and the days ahead as a strip. The whole
 * chart, with its history, opens from the strip and stays open.
 */
export function LimitForecastPanel({ provider, providerName, headline, measure, usable, outUntil = {}, resting, out, loading = false, resettable, onReset, onOpenSettings }: {
  provider: string;
  providerName: string;
  headline: Headline;
  /** What the window the pool is measured by is capacity for. */
  measure: Measure | null;
  /** How many of the pool's accounts can take that work right now, and how many it has. */
  usable: { now: number; total: number };
  /**
   * The accounts that can't take that work right now, by key, with when each is back: null for one that waits on the
   * person (a new sign-in, a plan), which is never named as what brings the pool back.
   */
  outUntil?: Readonly<Record<string, number | null>>;
  /** Accounts Arbor paused at their cap, by key: counted from when they come back. */
  resting: Readonly<Record<string, Resting>>;
  /** The stretches accounts spent shelved, by key: out of the history for those times too. */
  out: OutOfPool;
  /** Whether limits are being read for the first time, before there's a window to measure by. */
  loading?: boolean;
  /** Whether an account is at a limit with a reset it can use now: the kind of Claude reset given, or any. */
  resettable: (key: string, reset?: ClaudeResetKind) => boolean;
  onReset?: (key: string, reset?: ClaudeResetKind) => void;
  onOpenSettings?: () => void;
}) {
  const { t } = useI18n();
  const nowMs = useQuotaClock();
  const preferences = useAppPreferences();
  const view = useForecastView();
  const settings = forecastSettingsFrom(preferences);
  const keyOf = (account: Headline['segments'][number]['account']) => ('key' in account && typeof account.key === 'string' ? account.key : account.name);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `resting` is rebuilt each render; its entries are what matter.
  const accounts = useMemo(() => forecastAccounts(headline, keyOf, resting), [headline, JSON.stringify(resting)]);
  const outKey = JSON.stringify(out);
  // Read again after each refresh, which the latest reading time marks.
  const version = Math.max(0, ...headline.segments.map((segment) => segment.account.quota.fetchedAt ?? 0));
  const trend = useLimitTrend(provider, headline.label, version);
  const historyMs = forecastHistoryMs(view.horizonDays, trend.readings, nowMs);
  const forecast = useMemo(() => (trend.readings === null || !accounts.length ? null : buildForecast({
    accounts, readings: trend.readings, settings, horizonDays: view.horizonDays, historyMs, nowMs, out,
  })),
  // Settings are rebuilt every render from the preferences; their fields are what matter.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [accounts, trend.readings, settings.model, settings.lookbackDays, settings.ratePerHour, view.horizonDays, historyMs, nowMs, outKey]);

  if (!headline.label) {
    return (
      <SettingsBlock className="text-sm text-muted-foreground">
        {loading ? <span className="inline-flex items-center gap-2"><Spinner className="size-3.5" />{t('quota.querying')}</span> : t('accounts.headline.none')}
      </SettingsBlock>
    );
  }
  const capacity = forecast?.capacity ?? accounts.length * 100;
  const left = forecast?.left ?? accounts.reduce((sum, account) => sum + ((account.availableFromMs ?? nowMs) <= nowMs ? account.left : 0), 0);
  const dryAtMs = forecast?.projection.dryAtMs ?? null;
  const when = (ms: number) => formatSoon(ms, { now: nowMs });
  const stale = staleLimits(headline);
  const facts = [
    forecast && forecast.burn.perHour > 0 ? t('forecast.perDay', { amount: formatPoolAmount(t, forecast.burn.perHour * 24, capacity) }) : null,
    forecast?.nextRefill ? t('forecast.nextReset', { gain: formatPoolAmount(t, forecast.nextRefill.gain, capacity), time: when(forecast.nextRefill.atMs) }) : null,
  ].filter((fact): fact is string => fact !== null);
  // Out now when the forecast has the pool empty, and when no account can take the work whatever the pool holds.
  const allOut = usable.total > 0 && usable.now === 0;
  const outNow = allOut || (dryAtMs !== null && dryAtMs - nowMs < OUT_NOW_MS);
  const firstBack = Object.entries(outUntil)
    .flatMap(([key, atMs]) => {
      const name = accounts.find((account) => account.key === key)?.name;
      return atMs !== null && atMs > nowMs && name !== undefined ? [{ name, atMs }] : [];
    })
    .sort((a, b) => a.atMs - b.atMs)[0];

  return (
    <SettingsBlock className="flex flex-col gap-3 py-4" data-pool-panel>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 tabular-nums">
          <span className={cn('text-3xl font-semibold leading-none tracking-tight', outNow ? 'text-error-foreground' : 'text-foreground', stale && 'opacity-60')}>
            {/* The share of the whole pool, as the sidebar and the alerts say it. */}
            {!accounts.length ? '—' : formatPoolPercent(Math.round((left * 100) / capacity))}
          </span>
          <span className="text-sm text-foreground">
            {measure?.kind === 'model' ? t('accounts.pool.leftFor', { name: measure.name }) : measure?.kind === 'any' ? t('accounts.pool.leftAny') : t('accounts.left')}
          </span>
          {usable.total > 1 ? (
            <span className="ms-auto text-xs text-muted-foreground">{t('accounts.pool.usableNow', { usable: usable.now, count: usable.total })}</span>
          ) : null}
        </div>
        {partialHeadline(headline) ? (
          <span className="text-xs text-muted-foreground" title={t('accounts.headline.reportingHint')}>
            {t('accounts.headline.reporting', { reporting: headline.reporting, total: headline.total })}
          </span>
        ) : null}
        {stale ? (
          <span
            className="inline-flex max-w-full items-center gap-1 text-xs text-warning-foreground"
            title={stale.error ? t('accounts.stale.failed', { error: stale.error }) : undefined}
          >
            <History className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t(staleNoteKey(stale), { count: stale.accounts, time: formatWhen(stale.asOfMs, { now: nowMs }) })}</span>
          </span>
        ) : null}
      </div>
      {!accounts.length ? null : !forecast ? (
        <div className="flex h-16 items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-3.5" />
          {t('forecast.loading')}
        </div>
      ) : (
        <>
          <NextStep
            forecast={forecast}
            accounts={accounts}
            failed={trend.failed}
            when={when}
            nowMs={nowMs}
            outNow={outNow}
            allOut={allOut ? { back: firstBack } : undefined}
            waiting={outUntil}
            resettable={resettable}
            onReset={onReset}
          />
          {view.open ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  className="-mx-1 inline-flex items-center gap-1 rounded-md px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  aria-expanded
                  onClick={() => setForecastView({ open: false })}
                >
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                  {t('forecast.strip.less')}
                </button>
                <div className="flex items-center gap-1">
                  <Select value={String(view.horizonDays)} onValueChange={(value) => setForecastView({ horizonDays: Number(value ?? 7) })}>
                    <SelectTrigger size="sm" className="w-auto min-w-28" aria-label={t('forecast.horizon.label')}>
                      <SelectValue>{horizonLabel(t, view.horizonDays)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end">
                      {FORECAST_HORIZON_OPTIONS.map((days) => <SelectItem key={days} value={String(days)}>{horizonLabel(t, days)}</SelectItem>)}
                    </SelectPopup>
                  </Select>
                  <Menu>
                    <MenuTrigger render={<Button variant="ghost-muted" size="icon-sm" aria-label={t('forecast.menu', { provider: providerName })} />}>
                      <MoreHorizontal />
                    </MenuTrigger>
                    <MenuPopup align="end" className="min-w-52">
                      <MenuGroup>
                        <MenuGroupLabel>{t('forecast.tabs.label')}</MenuGroupLabel>
                        <MenuRadioGroup value={view.tab} onValueChange={(value: string) => { if (value === 'remaining' || value === 'drain') setForecastView({ tab: value }); }}>
                          <MenuRadioItem value="remaining">{t('forecast.tabs.remaining')}</MenuRadioItem>
                          <MenuRadioItem value="drain">{t('forecast.tabs.drain')}</MenuRadioItem>
                        </MenuRadioGroup>
                      </MenuGroup>
                      {onOpenSettings ? (
                        <>
                          <MenuSeparator />
                          <MenuItem onClick={onOpenSettings}>
                            <Settings2 />
                            {t('forecast.settings')}
                          </MenuItem>
                        </>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                </div>
              </div>
              <LimitForecastChart forecast={forecast} provider={providerName} tab={view.tab} nowMs={nowMs} startMs={nowMs - historyMs} />
              <Legend tab={view.tab} marks={forecast.marks} capacityChanged={forecast.history.some((point) => point.capacity !== undefined && point.capacity !== forecast.capacity)} />
              {facts.length ? (
                <p className="text-xs tabular-nums text-muted-foreground">{facts.join(' · ')}</p>
              ) : null}
            </div>
          ) : (
            <ForecastStrip forecast={forecast} providerName={providerName} horizon={horizonLabel(t, view.horizonDays)} nowMs={nowMs} />
          )}
        </>
      )}
    </SettingsBlock>
  );
}

/** A pool that runs dry this soon is out now, not about to be. */
const OUT_NOW_MS = 5 * 60_000;
/** The strip's drawing box: stretched to the panel's width, so only its shape is in these units. */
const STRIP_WIDTH = 1000;
const STRIP_HEIGHT = 48;
/** A dry stretch names its length once it's this share of the strip wide. */
const STRIP_LABEL_MIN = 0.09;

const horizonLabel = (t: ReturnType<typeof useI18n>['t'], days: number) =>
  days === 1 ? t('forecast.horizon.one') : t('forecast.horizon.option', { days });

/**
 * The days ahead as one shape: how full the pool is at this pace, and the stretches it has nothing, each saying how
 * long. It's a button: the whole chart, with the history behind it, opens from here.
 */
function ForecastStrip({ forecast, providerName, horizon, nowMs }: { forecast: Forecast; providerName: string; horizon: string; nowMs: number }) {
  const { t } = useI18n();
  const endMs = forecast.horizonEndMs;
  const span = Math.max(1, endMs - nowMs);
  const share = (atMs: number) => Math.max(0, Math.min(1, (atMs - nowMs) / span));
  const points = forecast.projection.points;
  const max = Math.max(100, forecast.capacity);
  const scale = { x: (atMs: number) => share(atMs) * STRIP_WIDTH, y: (value: number) => (1 - Math.max(0, Math.min(max, value)) / max) * (STRIP_HEIGHT - 2) + 1 };
  const line = straightLine(points, scale);
  const dry = dryStretches(points);
  return (
    <button
      type="button"
      className="group/strip -mx-1 flex flex-col gap-1 rounded-md px-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-expanded={false}
      aria-label={t('forecast.strip.aria', { provider: providerName })}
      onClick={() => setForecastView({ open: true })}
      data-forecast-strip
    >
      <span className="relative block w-full" style={{ height: STRIP_HEIGHT }}>
        {dry.map((stretch) => {
          const width = share(stretch.to) - share(stretch.from);
          return (
            <span
              key={stretch.from}
              className="absolute inset-y-0 flex items-center justify-center overflow-hidden whitespace-nowrap rounded-sm bg-error/10 text-2xs font-medium text-error-foreground"
              style={{ left: `${share(stretch.from) * 100}%`, width: `${Math.max(0.3, width * 100)}%` }}
            >
              {width >= STRIP_LABEL_MIN ? t('forecast.strip.out', { duration: formatDuration(stretch.to - stretch.from) }) : null}
            </span>
          );
        })}
        <svg className="absolute inset-0 size-full text-primary" viewBox={`0 0 ${STRIP_WIDTH} ${STRIP_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          <path d={areaUnder(line, points, scale, STRIP_HEIGHT)} fill="currentColor" opacity="0.12" />
          <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="absolute inset-x-0 bottom-0 border-b border-border" aria-hidden="true" />
      </span>
      <span className="relative block h-3.5 w-full text-2xs tabular-nums text-muted-foreground" aria-hidden="true">
        {dayTicks(nowMs, endMs, 560).map((day) => (
          <span key={day} className="absolute top-0 border-s border-border ps-1 leading-none" style={{ left: `${share(day) * 100}%` }}>
            {formatDate(day, { now: nowMs })}
          </span>
        ))}
      </span>
      <span className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <span>{t('forecast.strip.ahead', { horizon })}</span>
        <span className="inline-flex items-center gap-0.5 group-hover/strip:text-foreground">
          {t('forecast.strip.more')}
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </span>
      </span>
    </button>
  );
}

/** A mark's diamond as the legend shows it: filled for a reset on record, hollow for a refill with none, fainter for one suggested. */
function MarkSwatch({ hollow = false, faint = false }: { hollow?: boolean; faint?: boolean }) {
  return (
    <svg className={cn('size-3 text-primary', faint && 'opacity-60')} viewBox="0 0 12 12">
      <path d={diamondPath(6, 6, 4.5)} fill={hollow ? 'none' : 'currentColor'} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

/** What the chart draws. The marks are named only while the chart has one of them. */
function Legend({ tab, marks, capacityChanged }: { tab: ForecastTab; marks: ResetMark[]; capacityChanged: boolean }) {
  const { t } = useI18n();
  const shown = tab === 'remaining' ? marks : [];
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-2xs text-muted-foreground" aria-hidden="true">
      <span className="inline-flex items-center gap-1.5">
        <span className={cn('bg-primary', tab === 'remaining' ? 'h-0.5 w-3 rounded-full' : 'size-2 rounded-[2px]')} />
        {t(tab === 'remaining' ? 'forecast.series.remaining' : 'forecast.series.spent')}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="w-3 border-t-2 border-dashed border-primary" />
        {t(tab === 'remaining' ? 'forecast.series.projected' : 'forecast.series.rate')}
      </span>
      {tab === 'remaining' && capacityChanged ? (
        <span className="inline-flex items-center gap-1.5"><span className="w-3 border-t border-dotted border-muted-foreground" />{t('forecast.series.capacity')}</span>
      ) : null}
      {shown.some((mark) => mark.how === 'used') ? (
        <span className="inline-flex items-center gap-1.5"><MarkSwatch />{t('forecast.series.resetUsed')}</span>
      ) : null}
      {shown.some((mark) => mark.how === 'early') ? (
        <span className="inline-flex items-center gap-1.5"><MarkSwatch hollow />{t('forecast.series.refilledEarly')}</span>
      ) : null}
      {shown.some((mark) => mark.how === 'planned') ? (
        <>
          <span className="inline-flex items-center gap-1.5"><MarkSwatch faint />{t('forecast.series.resetSuggested')}</span>
          <span className="inline-flex items-center gap-1.5"><span className="w-3 border-t-2 border-dotted border-primary/60" />{t('forecast.series.withResets')}</span>
        </>
      ) : null}
    </div>
  );
}

/**
 * When the pool runs out and what to do about it, as a sentence or two: that it's out or when it will be, who brings
 * it back, and the reset to use, a pace that would last, or that nothing is needed. The rest of the forecast's
 * advice, and what it's based on when that isn't the usual, folds under "more".
 */
function NextStep({ forecast, accounts, failed, when, nowMs, outNow, allOut, waiting, resettable, onReset }: {
  forecast: Forecast;
  accounts: ForecastAccount[];
  failed: boolean;
  when: (ms: number) => string;
  nowMs: number;
  outNow: boolean;
  /** Set while no account can take the work, with the first one back when something says when. */
  allOut?: { back?: { name: string; atMs: number } };
  /** Accounts out right now, by key: one with no time to come back is never named as what brings the pool back. */
  waiting: Readonly<Record<string, number | null>>;
  resettable: (key: string, reset?: ClaudeResetKind) => boolean;
  onReset?: (key: string, reset?: ClaudeResetKind) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { advice, burn, projection } = forecast;
  const claims = advice.filter((item): item is Extract<Advice, { kind: 'claim' }> => item.kind === 'claim').sort((a, b) => a.atMs - b.atMs);
  const firstClaim = claims[0];
  const slow = advice.find((item) => item.kind === 'slow');
  const lasts = advice.find((item) => item.kind === 'lasts');
  // A pool that runs dry even with every reset spent needs its pace said, beside the first reset.
  const primary: Advice[] = [];
  const lead = firstClaim ?? lasts;
  // With every account out though the pool holds something, the forecast's pace and how long it lasts aren't the
  // news: only a reset that could be used says more.
  const stuck = allOut !== undefined && !(projection.dryAtMs !== null && projection.dryAtMs - nowMs < OUT_NOW_MS);
  if (lead && !(stuck && lead.kind !== 'claim')) primary.push(lead);
  if (slow && !stuck) primary.push(slow);
  const rest = advice.filter((item) => !primary.includes(item));
  const basis = failed ? t('forecast.loadFailed')
    : burn.basis === 'manual' ? t('forecast.basis.manual', { rate: rate(burn.perHour) })
      : burn.basis === 'window' ? t('forecast.basis.window')
        : burn.fellBack ? t('forecast.basis.fellBack') : null;
  const line = (item: Advice) => adviceLine(t, item, when, advice.some((other) => other.kind === 'claim'));
  const more = rest.length + (basis ? 1 : 0);
  const dryAtMs = projection.dryAtMs;
  // Who ends the first dry stretch: the first account whose own reset hands something back after it.
  const reset = dryAtMs === null || stuck ? undefined
    : projection.events.find((event) => event.kind === 'reset' && event.before < 100 && event.atMs >= dryAtMs && waiting[event.key] !== null);
  const resetName = reset ? accounts.find((account) => account.key === reset.key)?.name : undefined;
  const back = stuck ? allOut?.back : reset && resetName !== undefined ? { name: resetName, atMs: reset.atMs } : undefined;
  const due = firstClaim !== undefined && firstClaim.atMs - nowMs <= CLAIM_DUE_MS;
  // The sentence has just said when the pool runs out and who brings it back, so a reset to use then is said in a
  // few words rather than with both times again.
  const covers = firstClaim !== undefined && dryAtMs !== null && !stuck && lead === firstClaim && !firstClaim.first && firstClaim.early === undefined
    && !firstClaim.beforeLapse && Math.abs(firstClaim.atMs - dryAtMs) <= CLAIM_DUE_MS;
  const cover = (claim: Extract<Advice, { kind: 'claim' }>) => {
    const reset = claim.reset ? resetKindName(t, claim.reset) : null;
    return outNow
      ? reset ? t('forecast.advice.coverNowKind', { reset, name: claim.name }) : t('forecast.advice.coverNow', { name: claim.name })
      : reset ? t('forecast.advice.coverKind', { reset, name: claim.name }) : t('forecast.advice.cover', { name: claim.name });
  };
  return (
    <section className="flex flex-col gap-1.5" aria-label={t('forecast.next.title')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 max-w-[72ch] flex-1 basis-80 text-sm leading-relaxed text-foreground">
          {outNow || dryAtMs !== null ? (
            <>
              <span className="font-medium text-error-foreground">{outNow || dryAtMs === null ? t('forecast.outNow') : t('forecast.runsOut', { time: when(dryAtMs) })}</span>
              {' '}
              {back ? <>{t('forecast.backWith', { name: back.name, time: when(back.atMs) })}{' '}</> : null}
            </>
          ) : null}
          {primary.map((item) => (covers && item === firstClaim ? cover(firstClaim) : line(item))).join(' ')}
        </p>
        {firstClaim && due && onReset && resettable(firstClaim.key, firstClaim.reset) ? (
          <Button size="sm" onClick={() => onReset(firstClaim.key, firstClaim.reset)}>
            <RotateCcw />
            {t('forecast.advice.claimNow')}
          </Button>
        ) : null}
      </div>
      {more ? (
        <>
          <button
            type="button"
            className="-mx-1 inline-flex w-fit items-center gap-1 rounded-md px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
            {t(more === 1 ? 'forecast.next.more.one' : 'forecast.next.more.other', { count: more })}
          </button>
          {open ? (
            <ul className="flex flex-col gap-1.5 ps-5 text-xs text-muted-foreground">
              {rest.map((item, index) => (
                <li key={`${item.kind}-${index}`} className="flex items-start gap-2">
                  <span className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', dotOf(item))} aria-hidden="true" />
                  <span className="min-w-0 flex-1">{line(item)}</span>
                </li>
              ))}
              {basis ? (
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1">{basis}</span>
                </li>
              ) : null}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

const dotOf = (item: Advice) => (
  item.kind === 'claim' || item.kind === 'slow' || (item.kind === 'expiring' && item.use.how !== 'none') ? 'bg-warning'
    : item.kind === 'expiring' ? 'bg-error' : item.kind === 'givesBack' ? 'bg-muted-foreground' : 'bg-success'
);

function adviceLine(t: ReturnType<typeof useI18n>['t'], item: Advice, when: (ms: number) => string, claimed: boolean): string {
  switch (item.kind) {
    case 'claim': {
      // Claude's resets refill different limits, so the advice names the one that refills this window.
      const reset = item.reset ? resetKindName(t, item.reset) : null;
      const { name, bridge } = item;
      const time = when(item.atMs);
      const early = item.early !== undefined && reset && item.lapsesAtMs !== undefined;
      const action = early ? t('forecast.advice.claimEarlyKind', { reset, name, time: when(item.lapsesAtMs ?? item.atMs), percent: formatPoolPercent(Math.round(item.early ?? 0)) })
        : item.first ? (reset ? t('forecast.advice.claimFirstKind', { reset, name, time }) : t('forecast.advice.claimFirst', { name, time }))
          : item.beforeLapse ? (reset ? t('forecast.advice.claimBeforeLapseKind', { reset, name, time }) : t('forecast.advice.claimBeforeLapse', { name, time }))
            : reset ? t('forecast.advice.claimKind', { reset, name, time }) : t('forecast.advice.claim', { name, time });
      const why = item.lapsesAtMs !== undefined && !early && !item.beforeLapse ? t('forecast.advice.why.lapses', { time: when(item.lapsesAtMs) }) : null;
      // What it's for: the regular reset it carries the pool to, or how much longer the pool goes.
      const lasts = item.gainMs === null;
      const account = bridge?.names[0];
      const then = bridge && account !== undefined
        ? bridge.names.length === 1
          ? t(lasts ? 'forecast.advice.then.bridgeLasts.one' : 'forecast.advice.then.bridge.one', { time: when(bridge.atMs), account })
          : t(lasts ? 'forecast.advice.then.bridgeLasts.other' : 'forecast.advice.then.bridge.other', { time: when(bridge.atMs), count: bridge.names.length })
        : item.gainMs === null ? t('forecast.advice.then.lasts') : t('forecast.advice.then.gain', { gain: formatDuration(item.gainMs) });
      return [action, why, then].filter(Boolean).join(' ');
    }
    case 'slow':
      return t(claimed ? 'forecast.advice.slowAfterResets' : 'forecast.advice.slow', { rate: rate(item.perHour) });
    case 'expiring': {
      const { name, use } = item;
      const time = when(item.expiresAtMs);
      const what = item.reset
        ? item.count === 1
          ? t('forecast.advice.expiringKind.one', { reset: resetKindName(t, item.reset), name, time })
          : t('forecast.advice.expiringKind.other', { resets: resetKindCount(t, item.reset, item.count), name, time })
        : item.count === 1 ? t('forecast.advice.expiring.one', { name, time }) : t('forecast.advice.expiring.other', { count: item.count, name, time });
      const how = use.how === 'atLimit' ? t(use.first ? 'forecast.advice.expiring.first' : 'forecast.advice.expiring.atLimit', { name, time: when(use.atMs) })
        : use.how === 'early' ? t('forecast.advice.expiring.early', { name, percent: formatPoolPercent(Math.round(use.percent)) })
          : t('forecast.advice.expiring.none', { name });
      return `${what} ${how}`;
    }
    case 'givesBack':
      return item.count === 1
        ? t('forecast.advice.givesBack.one', { name: item.name })
        : t('forecast.advice.givesBack.other', { name: item.name, count: item.count });
    case 'unused':
      return t('forecast.advice.unused', { percent: formatPoolPercent(item.percent), time: when(item.byMs) });
    case 'lasts':
      return item.credits <= 0 ? t('forecast.advice.lasts', { time: when(item.untilMs) })
        : item.credits === 1 ? t('forecast.advice.lastsBanked.one', { time: when(item.untilMs) })
          : t('forecast.advice.lastsBanked.other', { time: when(item.untilMs), count: item.credits });
  }
}
