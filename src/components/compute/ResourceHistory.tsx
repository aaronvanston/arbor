import { useEffect, useId, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { formatDate, formatDateTime, formatDuration, formatPercent, formatTime } from '../../lib/format';
import { cn } from '../../lib/utils';
import { whenWindowInFront } from '../../lib/windowVisibility';
import type { ProxmoxInventory, ProxmoxPeriod, ProxmoxSample } from '../../native/types';
import { formatBytes, formatRate } from '../../services/machineHealth';
import { forecast } from '../../services/proxmoxForecast';
import { periods, resourcePool, readProxmoxHistory, resourceAxis, resourceSeries, type ResourceMetric } from '../../services/proxmoxCapacity';
import { TimeSeries } from '../charts/TimeSeries';
import { Button } from '../ui/button';
import { ChevronDown } from '../ui/icons';
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from '../ui/menu';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { Toggle, ToggleGroup } from '../ui/toggle-group';

const groups = { load: ['cpu', 'usedRam'], io: ['received', 'sent', 'ioWait'] } as const;
const colors = { cpu: 'text-chart-1', usedRam: 'text-chart-2', received: 'text-chart-4', sent: 'text-chart-1', ioWait: 'text-chart-3' };
const height = 128;
const ranges = Object.keys(periods) as ProxmoxPeriod[];

function label(metric: ResourceMetric, value: number) {
  if (metric === 'cpu' || metric === 'ioWait') return formatPercent(value, value < 0.01 ? 2 : 1);
  if (metric === 'usedRam') return formatBytes(value);
  const rate = formatRate(value);
  return `${rate.value} ${rate.unit}`;
}

type Chart = ReturnType<typeof resourceSeries> & { metric: ResourceMetric };

type Cursor = { at: number | null; move: (time: number | null) => void };

function Trend({ chart, period, end, scale, cursor }: {
  chart: Chart;
  period: ProxmoxPeriod;
  end: number;
  scale?: number;
  cursor: Cursor;
}) {
  const { t } = useI18n();
  const id = useId();
  const { points, metric, average, peak } = chart;
  const series = useMemo(() => [points], [points]);
  const title = t(`compute.history.${metric}`);
  const windowMs = periods[period];
  const stamp = windowMs > periods.day ? (at: number) => formatDate(at, { year: 'never' }) : formatTime;
  const format = (n: number) => label(metric, n);
  const max = scale ?? resourceAxis(peak ?? 0, metric === 'cpu' || metric === 'ioWait');
  return (
    <div className="flex min-w-0 flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="me-auto flex items-center gap-1.5 font-medium text-foreground">
          <span aria-hidden="true" className={cn('size-2 rounded-sm bg-current', colors[metric])} />{title}
        </span>
        {average !== null && <span>{t('compute.history.avg', { value: format(average) })}</span>}
        {peak !== null && <span className="font-medium text-foreground">{t('compute.history.peak', { value: format(peak) })}</span>}
      </div>
      {peak === null ? (
        <div className="grid place-items-center text-xs text-muted-foreground" style={{ height }}>{t('compute.history.empty')}</div>
      ) : (
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-2xs text-muted-foreground">
          <div className="relative grid text-end" style={{ height }} aria-hidden="true">
            <span className="self-start -translate-y-1/2">{format(max)}</span>
            <span className="self-center">{format(max / 2)}</span>
            <span className="self-end translate-y-1/2">{format(0)}</span>
          </div>
          <div style={{ height }}>
            <TimeSeries id={id} cursor={cursor} series={series} windowMs={windowMs} height={height} max={max}
              guides={[0, max / 2, max]} strokeClass={[colors[metric]]} ariaLabel={title}
              format={format} formatTime={period === 'hour' ? formatTime : formatDateTime} />
          </div>
          <span />
          <div className="flex justify-between pt-2" aria-hidden="true">
            <span>{stamp(end - windowMs)}</span>
            <span>{stamp(end - windowMs / 2)}</span>
            <span>{t('compute.sandbox.load.now')}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function Readings({ samples, metrics }: { samples: ProxmoxSample[]; metrics: readonly ResourceMetric[] }) {
  const { t } = useI18n();
  return (
    <Table density="compact" stickyHeader containerClassName="max-h-64" aria-label={t('compute.history.title')}>
      <TableHeader>
        <TableRow>
          <TableHead>{t('compute.sandbox.load.time')}</TableHead>
          {metrics.map((key) => <TableHead className="text-end" key={key}>{t(`compute.history.${key}`)}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {[...samples].reverse().map((p) => (
          <TableRow key={p.atMs}>
            <TableCell>{formatDateTime(p.atMs)}</TableCell>
            {metrics.map((key) => <TableCell key={key} className="text-end">{p[key] === null ? t('compute.unknown') : label(key, p[key])}</TableCell>)}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

type Props = { dc: ProxmoxInventory; dcId: string; node: string | null; at: number };

function TrendGrid({ charts, period, at }: { charts: Chart[]; period: ProxmoxPeriod; at: number }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const network = (key: ResourceMetric) => key === 'received' || key === 'sent';
  const scale = resourceAxis(Math.max(...charts.map((c) => network(c.metric) ? c.peak ?? 0 : 0)), false);
  return (
    <div className={cn('grid divide-y divide-border/60', charts.length === 2
        ? '@min-[40rem]:grid-cols-2 @min-[40rem]:divide-x @min-[40rem]:divide-y-0'
        : '@min-[58rem]:grid-cols-3 @min-[58rem]:divide-x @min-[58rem]:divide-y-0')}>
      {charts.map((c) => <Trend cursor={{ at: hovered, move: setHovered }} key={c.metric} chart={c} period={period} end={at} scale={network(c.metric) ? scale : undefined} />)}
    </div>
  );
}

function Outlook({ dc, node, samples, period, at }: Props & { samples: ProxmoxSample[]; period: ProxmoxPeriod }) {
  const { t } = useI18n();
  const next = useMemo(() => forecast(samples, period, at), [samples, period, at]);
  const total = resourcePool(dc, node).memory?.total;
  const pressure = next && (next.cpuPeak >= 0.85 || (total && next.ramPeak >= total * 0.85));
  return (
    <details className="border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground">
      <summary className="cursor-pointer hover:text-foreground">
        {next ? (
          <span className="inline-flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="font-medium text-foreground">{t('compute.outlook.next', { duration: formatDuration(next.horizon) })}</span>
            <span>{t('compute.outlook.peak', { cpu: formatPercent(next.cpuPeak, 1), ram: formatBytes(next.ramPeak) })}</span>
            {total && <span>{next.ramPeak > total ? t('compute.outlook.excess', { size: formatBytes(next.ramPeak - total) })
              : t('compute.outlook.free', { size: formatBytes(total - next.ramPeak) })}</span>}
            {pressure && <span className="text-warning-foreground">{t('compute.outlook.pressure')}</span>}
          </span>
        ) : t('compute.outlook.waiting')}
      </summary>
      <p className="mt-2">{t('compute.outlook.note')}</p>
    </details>
  );
}

function HistoryBody({ dc, dcId, node, at, period, metrics }: Props & { period: ProxmoxPeriod; metrics: readonly ResourceMetric[] }) {
  const { t } = useI18n();
  const [samples, setSamples] = useState<ProxmoxSample[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [table, setTable] = useState(false);
  // Follow successful inventory reads while visible. Long ranges use coarser buckets and need fewer reads.
  const revision = Math.floor(at / (period === 'hour' ? 60_000 : period === 'day' ? 300_000 : 1_800_000));
  useEffect(() => {
    let live = true;
    let started = false;
    const stop = whenWindowInFront(() => {
      if (started) return;
      started = true;
      readProxmoxHistory(dcId, node, period).then(
        (result) => { if (live) { setSamples(result); setFailed(false); } },
        () => { if (live) setFailed(true); },
      );
    });
    return () => { live = false; stop(); };
  }, [dcId, node, period, revision, retry]);
  const charts = useMemo(() => metrics.map((metric) => ({ metric, ...resourceSeries(samples ?? [], metric) })), [samples, metrics]);
  if (failed) return (
    <div className="flex flex-wrap items-center justify-center gap-2 p-5 text-xs text-muted-foreground" role="status">
      {t('compute.history.failed')}
      <Button size="xs" variant="outline" onClick={() => { setSamples(null); setFailed(false); setRetry((n) => n + 1); }}>{t('compute.page.tryAgain')}</Button>
    </div>
  );
  if (!samples || !charts.some((c) => c.count)) return (
    <div role="status" className="grid h-36 place-items-center text-xs text-muted-foreground">
      {t(samples ? 'compute.history.empty' : 'compute.history.loading')}
    </div>
  );
  return (
    <>
      <TrendGrid key={metrics[0]} charts={charts} period={period} at={at} />
      <div className="flex items-center gap-3 px-3 pb-2 text-xs text-muted-foreground">
        <span>
          {t('compute.history.pointCount', { count: samples.filter((p) => metrics.every((key) => p[key] !== null)).length })}
          {charts.some((c) => c.gaps > 0) && <> · {t('compute.history.gaps')}</>}
        </span>
        <Button className="ms-auto" variant="ghost-muted" size="xs" aria-expanded={table} onClick={() => setTable((shown) => !shown)}>
          {t(table ? 'compute.sandbox.load.hideTable' : 'compute.sandbox.load.showTable')}
        </Button>
      </div>
      {metrics === groups.load && <Outlook dc={dc} dcId={dcId} node={node} samples={samples} at={at} period={period} />}
      {table && <Readings samples={samples} metrics={metrics} />}
    </>
  );
}

export function ResourceHistory({ nodes, ...props }: Props & { nodes: string[] }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(props.node);
  const [period, setPeriod] = useState<ProxmoxPeriod>('hour');
  const [group, setGroup] = useState<keyof typeof groups>('load');
  return (
    <section className="@container rounded-2xl border border-border/70 bg-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-2.5">
        <div className="me-auto flex flex-wrap items-center gap-1.5">
          <h3 title={t('compute.history.note')} className="text-sm font-medium">{t('compute.history.title')}</h3>
          {nodes.length > 1 && (
            <Menu>
              <MenuTrigger aria-label={t('compute.history.selectNode')} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent">
                {selected ?? t('compute.history.nodes')} <ChevronDown className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="start">
                <MenuRadioGroup value={selected ?? ''} onValueChange={(value: string) => setSelected(value || null)}>
                  <MenuRadioItem closeOnClick value="">{t('compute.history.nodes')}</MenuRadioItem>
                  {nodes.map((name) => <MenuRadioItem closeOnClick key={name} value={name}>{name}</MenuRadioItem>)}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          )}
        </div>
        <ToggleGroup aria-label={t('compute.history.group')} value={[group]} onValueChange={([v]) => { if (v === 'load' || v === 'io') setGroup(v); }}>
          <Toggle value="load">{t('compute.history.load')}</Toggle>
          <Toggle value="io">{t('compute.history.io')}</Toggle>
        </ToggleGroup>
        <ToggleGroup aria-label={t('compute.history.range')} value={[period]} onValueChange={([v]) => {
          const selected = ranges.find((key) => key === v);
          if (selected) setPeriod(selected);
        }}>
          {ranges.map((range) => <Toggle key={range} value={range}>{t(`compute.history.${range}`)}</Toggle>)}
        </ToggleGroup>
      </div>
      <HistoryBody key={`${period}:${selected ?? ''}`} {...props} node={selected} period={period} metrics={groups[group]} />
    </section>
  );
}
