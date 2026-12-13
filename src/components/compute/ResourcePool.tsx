import { useState } from 'react';
import { useI18n } from '../../i18n';
import { formatNumber, formatPercent } from '../../lib/format';
import { cn } from '../../lib/utils';
import type { ProxmoxInventory, ProxmoxPoolUsage } from '../../native/types';
import { formatBytes } from '../../services/machineHealth';
import { resourcePool, type Capacity } from '../../services/proxmoxCapacity';
import { StatsGrid } from '../layout/stats';
import { ChevronDown } from '../ui/icons';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { SandboxUsage } from './SandboxUsage';
import { ResourceHistory } from './ResourceHistory';

type Resource = 'cpu' | 'memory' | 'local' | 'shared';
const colors = { cpu: 'bg-chart-1', memory: 'bg-chart-2', local: 'bg-chart-4', shared: 'bg-chart-3' };

function PoolMeter({ resource, value }: { resource: Resource; value: Capacity | null }) {
  const { t } = useI18n();
  const cpu = resource === 'cpu';
  const format = cpu ? (n: number) => formatNumber(n, 2) : formatBytes;
  const share = value && value.used / value.total;
  const storage = resource === 'local' || resource === 'shared';
  return (
    <div className="min-w-0 p-4" title={storage ? t('compute.pool.storeHint') : undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-1 text-xs text-muted-foreground">
        <span>{t(`compute.pool.${resource}`)}</span>
        {share !== null && <span className="font-medium text-foreground">{formatPercent(share, 1)}</span>}
      </div>
      {value && share !== null ? (
        <>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
            <span className="text-xl font-medium">{format(value.used)}</span>
            <span className="text-xs text-muted-foreground">/ {format(value.total)}</span>
          </div>
          <div className="my-2 h-1.5 overflow-hidden rounded-full bg-input/50" aria-hidden="true">
            <div className={cn('h-full rounded-full', colors[resource])} style={{ width: `${share * 100}%` }} />
          </div>
          <div className="text-xs text-muted-foreground">
            {cpu ? t('compute.pool.idle', { count: format(value.total - value.used) })
              : value.available === null ? t('compute.unknown') : t('compute.pool.free', { size: format(value.available) })}
          </div>
        </>
      ) : <div className="mt-2 text-sm text-muted-foreground">{t('compute.unknown')}</div>}
    </div>
  );
}

function GuestPools({ pools }: { pools: ProxmoxPoolUsage[] }) {
  const { t } = useI18n();
  const cpus = (n: number | null) => n === null ? t('compute.unknown') : formatNumber(n, 2);
  const bytes = (n: number | null) => n === null ? t('compute.unknown') : formatBytes(n);
  return (
    <>
      <Table aria-label={t('compute.pool.breakdown')} density="compact">
        <TableHeader>
          <TableRow>
            <TableHead>{t('compute.pool.name')}</TableHead>
            <TableHead>{t('compute.dc.running')}</TableHead>
            <TableHead>{t('compute.pool.guestCpu')}</TableHead>
            <TableHead>{t('compute.dc.memory')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pools.map((pool) => (
            <TableRow key={pool.name ?? ''}>
              <TableCell className="font-medium">{pool.name ?? t('compute.pool.unassigned')}</TableCell>
              <TableCell>{pool.running}</TableCell>
              <TableCell>{t('compute.dc.ratio', { used: cpus(pool.busyCpus), total: cpus(pool.allocatedCpus) })}</TableCell>
              <TableCell>{t('compute.dc.ratio', { used: bytes(pool.usedRam), total: bytes(pool.allocatedRam) })}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="px-4 py-2 text-xs text-muted-foreground">{t('compute.pool.guestNote')}</p>
    </>
  );
}

/** Summaries on the provider picker use the same arithmetic, without mounting any charts. */
export function CompactPool({ dc }: { dc: ProxmoxInventory }) {
  const { t } = useI18n();
  const { cpu, memory } = resourcePool(dc);
  if (!cpu || !memory) return null;
  return <span className="mt-1.5 block text-xs tabular-nums text-muted-foreground">
    {t('compute.pool.compact', { cpu: formatPercent(cpu.used / cpu.total, 1), used: formatBytes(memory.used), total: formatBytes(memory.total) })}
  </span>;
}

export function ResourcePool({ dc, node, stale, onNode }: {
  dc: ProxmoxInventory;
  node: string | null;
  stale: boolean;
  onNode: (name: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const pool = resourcePool(dc, node);
  if (pool.partial) return dc.nodes.length ? <p className="text-xs text-muted-foreground">{t('compute.pool.partial')}</p> : null;
  if (!pool.online) return null;
  const best = pool.online > 1 && !stale ? pool.largest : null;
  const assigned = [
    pool.assignedCpus !== null && t('compute.pool.cpus', { count: formatNumber(pool.assignedCpus, 2) }),
    pool.assignedRam !== null && t('compute.pool.ram', { size: formatBytes(pool.assignedRam) }),
  ].filter(Boolean).join(' · ');
  const summary = (
    <>
      <span className="text-muted-foreground">
        {pool.guests === null ? t('compute.pool.assigned')
          : t(pool.guests === 1 ? 'compute.pool.guests.one' : 'compute.pool.guests.other', { count: pool.guests })}
      </span>
      <span className="font-medium">{assigned || t('compute.unknown')}</span>
    </>
  );
  const names = dc.nodes.filter((n) => n.online && (!node || n.name === node)).map((n) => n.name);
  return (
    <div className="flex flex-col gap-3 tabular-nums">
      {!node && pool.online !== dc.nodes.length && <p className="text-xs text-warning-foreground">{t('compute.pool.excluded')}</p>}
      <div className="rounded-2xl border border-border/70 bg-card">
        <StatsGrid className="rounded-none rounded-t-2xl border-0 shadow-none">
          <PoolMeter resource="cpu" value={pool.cpu} />
          <PoolMeter resource="memory" value={pool.memory} />
          <PoolMeter resource="local" value={pool.local} />
          <PoolMeter resource="shared" value={pool.shared} />
        </StatsGrid>
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-t border-border/60 px-4 py-2.5 text-xs">
          {pool.pools.length ? (
            <button type="button" className="flex flex-wrap items-center gap-x-2 text-start hover:underline"
              title={t('compute.pool.assignedHint')} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
              {summary}
              <ChevronDown className={cn('size-3.5 text-icon-muted', expanded && 'rotate-180')} />
            </button>
          ) : <span className="flex flex-wrap gap-x-2">{summary}</span>}
          {best && best.availableRam !== null && (
            <span className="flex flex-wrap gap-x-2" title={t('compute.pool.largestHint')}>
              <span className="text-muted-foreground">{t('compute.pool.largest')}</span>
              <button type="button" className="font-medium hover:underline" onClick={() => onNode(best.name)}>
                {best.name} · {formatBytes(best.availableRam)}
              </button>
            </span>
          )}
        </div>
        {expanded && pool.pools.length > 0 && <GuestPools pools={pool.pools} />}
        {!node && !stale && dc.sandboxUsage && <SandboxUsage usage={dc.sandboxUsage} />}
      </div>
      {!stale && (pool.online > 64
        ? <p className="text-xs text-muted-foreground">{t('compute.history.large')}</p>
        : <ResourceHistory key={`${dc.dcId}:${node}:${names.join(',')}`} nodes={names} dc={dc} dcId={dc.dcId} node={node} at={dc.resourcesAtMs} />)}
    </div>
  );
}
