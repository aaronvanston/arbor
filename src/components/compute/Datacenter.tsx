import { memo, useEffect, type ReactNode } from 'react';
import { clearFocusRequest, useFocusRequest } from '../../focusRequests';
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard';
import { useI18n } from '../../i18n';
import { formatAgo, formatDuration, formatPercent } from '../../lib/format';
import { cn } from '../../lib/utils';
import type { ProxmoxGuest, ProxmoxInventory, ProxmoxMonitoring, ProxmoxStorage } from '../../native/types';
import { infrastructureFocus, type InfrastructureSubject } from '../../services/alertHistory';
import { computeProviderName } from '../../services/computeHint';
import { formatBytes } from '../../services/machineHealth';
import { backupExempt, openGuest, serviceAttention, serviceId, storageAttention, storageId, warmCapacity } from '../../services/proxmox';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { TableCard, TableEmpty } from '../ui/data-table';
import { Copy, ExternalLink, Info } from '../ui/icons';
import { Progress } from '../ui/progress';
import { StatusDot } from '../ui/status-dot';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { toast } from '../ui/toast';
import { CpuSparkline } from './parts';

type Props = { dc: ProxmoxInventory; policy: ProxmoxMonitoring; nowMs: number; stale: boolean };
const focusId = (dc: ProxmoxInventory, kind: InfrastructureSubject['kind'], id: string) =>
  infrastructureFocus({ dcId: dc.dcId, kind, id });

function InventoryTable({ title, columns, children, empty }: { title: string; columns: string[]; children: ReactNode; empty: string }) {
  return (
    <TableCard title={title}>
      {Array.isArray(children) && !children.length ? (
        <TableEmpty>{empty}</TableEmpty>
      ) : (
        <Table aria-label={title} className="tabular-nums">
          <TableHeader>
            <TableRow>
              {columns.map((column) => (
                <TableHead key={column}>{column}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>{children}</TableBody>
        </Table>
      )}
    </TableCard>
  );
}

function ServiceRow({ dc, guest, policy }: Pick<Props, 'dc' | 'policy'> & { guest: ProxmoxGuest }) {
  const { t } = useI18n();
  const { copy } = useCopyToClipboard();
  const { target, power, cpu, uptimeSeconds } = guest;
  const unknown = t('compute.unknown');
  const bytes = (n: number | null) => (n === null ? unknown : formatBytes(n));
  const label = t('compute.openIn', { provider: computeProviderName('proxmox') });
  const open = () => void openGuest(target).catch(() => toast({ kind: 'error', title: t('compute.dc.openFailed') }));
  const exempt = backupExempt(guest, policy);
  return (
    <TableRow id={focusId(dc, 'service', serviceId(guest))} tabIndex={-1} className="focus:bg-accent">
      <TableCell>
        <div className="flex items-center gap-2 font-medium">
          <StatusDot tone={power === 'running' ? 'success' : guest.onboot && power === 'stopped' ? 'error' : 'muted'} />
          {guest.name}
        </div>
        <span className="ps-4 text-xs text-muted-foreground">{power === 'unknown' ? unknown : t(`compute.state.${power}`)}</span>
      </TableCell>
      <TableCell>
        <button
          type="button"
          className="flex items-center gap-1 text-xs hover:underline"
          title={t('compute.copyId')}
          onClick={() => void copy(String(target.vmid), { label: t('compute.copiedId', { id: target.vmid }) })}
        >
          {t(`compute.dc.${target.kind}`, { id: target.vmid })}
          <Copy className="size-3 text-icon-muted" />
        </button>
        <span className="text-xs text-muted-foreground">{guest.node ?? unknown}</span>
      </TableCell>
      <TableCell>{power === 'running' && uptimeSeconds !== null ? formatDuration(uptimeSeconds * 1000) : unknown}</TableCell>
      <TableCell>
        {cpu !== null && power === 'running' ? (
          <div className="flex items-center gap-2">
            <CpuSparkline points={guest.points} tone="primary" />
            {formatPercent(cpu)}
          </div>
        ) : (
          unknown
        )}
      </TableCell>
      <TableCell>{t('compute.dc.ratio', { used: bytes(guest.usedRam), total: bytes(guest.allocatedRam) })}</TableCell>
      <TableCell>
        {guest.rootUsed === null ? unknown : t('compute.dc.ratio', { used: bytes(guest.rootUsed), total: bytes(guest.rootTotal) })}
      </TableCell>
      <TableCell>
        <Badge variant={guest.covered === false && !exempt ? 'warning' : 'muted'}>
          {exempt
            ? t('compute.dc.exempt')
            : guest.covered === null
              ? unknown
              : t(guest.covered ? 'compute.dc.covered' : 'compute.dc.uncovered')}
        </Badge>
      </TableCell>
      <TableCell>
        <Button size="icon-sm" variant="ghost" aria-label={label} title={label} onClick={open}>
          <ExternalLink />
        </Button>
      </TableCell>
    </TableRow>
  );
}

function ThinMeter({ store, field }: { store: ProxmoxStorage; field: 'data' | 'metadata' }) {
  const { t } = useI18n();
  const value = store[field];
  if (value === null) return store.backend === 'lvmthin' ? t('compute.unknown') : t('compute.dc.none');
  const [warn, critical] = field === 'data' ? [0.8, 0.9] : [0.7, 0.85];
  return (
    <div className="flex items-center gap-2">
      <Progress
        className="w-16"
        aria-label={t(`compute.dc.${field}`)}
        value={value * 100}
        tone={value >= critical ? 'error' : value >= warn ? 'warning' : 'primary'}
      />
      {formatPercent(value, 1)}
    </div>
  );
}

function WarmSummary({ dc, policy }: Pick<Props, 'dc' | 'policy'>) {
  const { t } = useI18n();
  const { running, target, stopped, uncertain, degraded } = warmCapacity(dc, policy);
  return (
    <span className={cn(!uncertain && degraded && 'text-warning-foreground')}>
      {uncertain
        ? t('compute.dc.warmUnknown')
        : target
          ? t('compute.dc.warmCount', { running, target })
          : t('compute.dc.noTarget', { running })}
      {stopped > 0 && t('compute.dc.stopped', { stopped })}
    </span>
  );
}

export function Infrastructure({ open, ...props }: Props & { open?: () => void }) {
  if (!open) return <Datacenter {...props} />;
  return (
    <button type="button" className="rounded-xl border p-3 text-start hover:bg-accent" onClick={open}>
      <DatacenterSummary {...props} />
    </button>
  );
}

function DatacenterSummary({ dc, policy, nowMs, stale }: Props) {
  const { t } = useI18n();
  const attention = dc.guests.filter((guest) => serviceAttention(guest, policy)).length;
  const online = dc.nodes.filter((node) => node.online === true).length;
  const warm = warmCapacity(dc, policy);
  const uncertain =
    dc.restricted ||
    warm.uncertain ||
    dc.guests.some(
      (guest) =>
        guest.role === 'service' &&
        (guest.power === 'unknown' || guest.configAtMs === null || (guest.covered === null && !backupExempt(guest, policy))),
    );
  const warning = uncertain || attention || online < dc.nodes.length || warm.degraded || dc.storage.some(storageAttention);
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs tabular-nums text-muted-foreground">
      <span className="flex items-center gap-2 text-sm font-medium text-foreground">
        <StatusDot tone={stale ? 'muted' : dc.quorate === false ? 'error' : warning ? 'warning' : 'success'} />
        {dc.name ?? computeProviderName('proxmox')}
      </span>
      <Badge variant="outline">
        {t(dc.clustered === null ? 'compute.unknown' : dc.clustered ? 'compute.dc.cluster' : 'compute.dc.standalone')}
      </Badge>
      {dc.clustered && (
        <Badge variant={dc.quorate === false ? 'error' : 'muted'}>
          {t(dc.quorate === null ? 'compute.dc.quorumUnknown' : dc.quorate ? 'compute.dc.quorum' : 'compute.dc.noQuorum')}
        </Badge>
      )}
      {dc.nodes.length && dc.nodes.every((node) => node.online !== null)
        ? t('compute.dc.onlineCount', { online, total: dc.nodes.length })
        : t('compute.dc.nodesUnknown')}
      <span className={cn(attention > 0 && 'text-warning-foreground')}>
        {uncertain && !attention ? t('compute.dc.partial') : t('compute.dc.attention', { count: attention })}
      </span>
      <WarmSummary dc={dc} policy={policy} />
      <span className="ms-auto">{t('compute.readAgo', { ago: formatAgo(dc.resourcesAtMs, nowMs) })}</span>
    </span>
  );
}

export const Datacenter = memo(function Datacenter(props: Props) {
  const { dc, policy, nowMs, stale } = props;
  const { t } = useI18n();
  const focus = useFocusRequest('infrastructure');
  useEffect(() => {
    if (!focus) return;
    const row = document.getElementById(focus);
    row?.closest('details')?.setAttribute('open', '');
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'center' });
    clearFocusRequest('infrastructure');
  }, [focus]);
  const unknown = t('compute.unknown');
  const bytes = (n: number | null) => (n === null ? unknown : formatBytes(n));
  const services = dc.guests.filter((g) => g.role === 'service');
  const templates = dc.guests.filter((g) => g.role === 'template');
  const other = dc.guests.filter((g) => g.role === 'otherPersistent' || g.role === 'unclassified');
  const warm = warmCapacity(dc, policy);
  return (
    <div className={cn('flex flex-col gap-4', stale && 'opacity-65')}>
      <div tabIndex={-1} id={focusId(dc, 'dc', dc.dcId)}>
        <DatacenterSummary {...props} />
      </div>
      {dc.restricted && (
        <Alert icon={<Info />}>
          <AlertDescription>{t('compute.monitoring.restricted')}</AlertDescription>
        </Alert>
      )}
      <InventoryTable
        title={t('compute.dc.services')}
        empty={t('compute.dc.noServices')}
        columns={[
          t('compute.dc.service'),
          t('compute.dc.guest'),
          t('compute.dc.uptime'),
          t('compute.page.column.cpu'),
          t('compute.dc.memory'),
          t('compute.dc.disk'),
          t('compute.dc.backup'),
          t('compute.sandbox.open'),
        ]}
      >
        {services.map((guest) => (
          <ServiceRow key={serviceId(guest)} dc={dc} guest={guest} policy={policy} />
        ))}
      </InventoryTable>
      <InventoryTable
        title={t('compute.dc.nodes')}
        empty={t('compute.dc.noNodes')}
        columns={[
          t('compute.dc.node'),
          t('compute.page.column.cpu'),
          t('compute.dc.used'),
          t('compute.dc.available'),
          t('compute.dc.allocated'),
          t('compute.dc.running'),
        ]}
      >
        {dc.nodes.map((node) => (
          <TableRow key={node.name}>
            <TableCell>
              <span className="flex items-center gap-2">
                <StatusDot tone={node.online === null ? 'muted' : node.online ? 'success' : 'error'} />
                {node.name}
                <span className="text-xs text-muted-foreground">
                  {node.online === null ? unknown : t(node.online ? 'compute.dc.online' : 'compute.dc.offline')}
                </span>
              </span>
            </TableCell>
            <TableCell>{node.cpu === null ? unknown : formatPercent(node.cpu)}</TableCell>
            <TableCell>{bytes(node.usedRam)}</TableCell>
            <TableCell>{bytes(node.availableRam)}</TableCell>
            <TableCell>{bytes(node.allocatedRam)}</TableCell>
            <TableCell>{node.runningGuests ?? unknown}</TableCell>
          </TableRow>
        ))}
      </InventoryTable>
      <InventoryTable
        title={t('compute.dc.storage')}
        empty={t('compute.dc.noStorage')}
        columns={[
          t('compute.dc.store'),
          t('compute.dc.nodes'),
          t('compute.dc.capacity'),
          t('compute.dc.free'),
          t('compute.dc.data'),
          t('compute.dc.metadata'),
        ]}
      >
        {dc.storage.map((store) => (
          <TableRow key={storageId(store)} tabIndex={-1} id={focusId(dc, 'storage', storageId(store))} className="focus:bg-accent">
            <TableCell>
              <div className="flex items-center gap-2">
                <StatusDot
                  tone={
                    store.enabled === false || store.active === null
                      ? 'muted'
                      : !store.active
                        ? 'error'
                        : storageAttention(store)
                          ? 'warning'
                          : 'success'
                  }
                />
                {store.name}
                {store.shared && <Badge variant="outline">{t('compute.dc.shared')}</Badge>}
              </div>
              <span className="ps-4 text-xs text-muted-foreground">
                {store.backend ?? unknown}{' '}
                {store.enabled === false
                  ? t('compute.dc.disabled')
                  : store.active === false
                    ? t('compute.dc.unavailable')
                    : store.active === null
                      ? unknown
                      : null}
              </span>
            </TableCell>
            <TableCell>
              {store.nodes.join(', ')}
              {store.unavailableNodes.length > 0 && (
                <p className="text-xs text-destructive-foreground">
                  {t('compute.dc.unavailableOn', { nodes: store.unavailableNodes.join(', ') })}
                </p>
              )}
            </TableCell>
            <TableCell>{bytes(store.total)}</TableCell>
            <TableCell>{bytes(store.available)}</TableCell>
            <TableCell>
              <ThinMeter store={store} field="data" />
            </TableCell>
            <TableCell>
              <ThinMeter store={store} field="metadata" />
            </TableCell>
          </TableRow>
        ))}
      </InventoryTable>
      <div className="divide-y rounded-2xl border border-border/70 bg-card text-sm">
        <details className="px-4 py-3" open={warm.degraded || warm.stopped > 0}>
          <summary className="cursor-pointer font-medium">
            {t('compute.dc.warm')}{' '}
            <span className="ms-2 text-xs text-muted-foreground">
              <WarmSummary dc={dc} policy={policy} />
            </span>
          </summary>
          {warm.targets.map(({ environment, running, count }) => (
            <p className="mt-2 text-xs" tabIndex={-1} key={environment} id={focusId(dc, 'warm', environment)}>
              {environment} · {warm.uncertain ? unknown : t('compute.dc.warmCount', { running, target: count })}
            </p>
          ))}
          {warm.guests.map((guest) => (
            <p key={guest.target.vmid} className="mt-2 text-xs text-muted-foreground">
              {guest.name} · {guest.environment ?? unknown} · {guest.node ?? unknown} ·{' '}
              {guest.power === 'unknown' ? unknown : t(`compute.state.${guest.power}`)}
            </p>
          ))}
        </details>
        <details className="px-4 py-3">
          <summary className="cursor-pointer font-medium">{t('compute.dc.templates', { count: templates.length })}</summary>
          {templates.map((guest) => (
            <p key={guest.target.vmid} className="mt-2 text-xs">
              {guest.environment ?? guest.name} · {guest.node ?? unknown} · {guest.commit && <code>{guest.commit} · </code>}
              {guest.builtAtMs === null
                ? t('compute.dc.buildUnknown')
                : t('compute.dc.built', { ago: formatAgo(guest.builtAtMs, nowMs) })}
            </p>
          ))}
        </details>
        {!!other.length && (
          <details className="px-4 py-3" open={other.some((g) => g.warning)}>
            <summary className="cursor-pointer font-medium">{t('compute.dc.other', { count: other.length })}</summary>
            {other.map((guest) => (
              <p key={guest.target.vmid} className="mt-2 text-xs">
                {guest.name} · {t(`compute.dc.${guest.target.kind}`, { id: guest.target.vmid })} · {guest.node ?? unknown} ·{' '}
                {guest.warning ? t(`compute.dc.warning.${guest.warning}`) : t('compute.dc.persistent')}
              </p>
            ))}
          </details>
        )}
      </div>
    </div>
  );
});
