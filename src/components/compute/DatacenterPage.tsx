import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import type { ComputeProviderSnapshot, ProxmoxDatacenter } from '../../native/types';
import { computeSandboxView, computeView, infrastructureView, type AppView } from '../../navigation';
import type { InfrastructureSubject } from '../../services/alertHistory';
import { providerStale, runningCount } from '../../services/compute';
import { computeProviderName } from '../../services/computeHint';
import { serviceId } from '../../services/proxmox';
import { Page, PageBody, PageBreadcrumb, PageCrumbButton, PageTopbar } from '../layout/page';
import { Button } from '../ui/button';
import { ChevronDown } from '../ui/icons';
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from '../ui/menu';
import { Datacenter, Infrastructure } from './Datacenter';

type Props = { provider: ComputeProviderSnapshot; nowMs: number; onNavigate: (view: AppView) => void };
const overview = (dcId: string) => infrastructureView({ dcId, kind: 'dc', id: dcId });

function connectionMessage(dc: ProxmoxDatacenter) {
  if (dc.conflict) return 'compute.dc.conflict';
  if (dc.status === 'refused') return 'compute.settings.status.refused';
  if (dc.status === 'unreachable') return 'compute.settings.status.notAnswering';
  if (dc.status === 'rateLimited') return 'compute.status.rateLimited';
  if (!dc.identityConfirmed) return 'compute.dc.unconfirmed';
  if (!dc.monitoring.enabled) return 'compute.dc.sandboxOnly';
  if (!dc.inventory) return 'compute.page.dcPending';
  return dc.endpointIds[0] !== dc.activeEndpoint ? 'compute.dc.failover' : null;
}

function ConnectionNote({ dc }: { dc: ProxmoxDatacenter }) {
  const { t } = useI18n();
  const message = connectionMessage(dc);
  return message && <span className="text-xs text-muted-foreground">{t(message)}</span>;
}

export function Summaries({ provider, nowMs, onNavigate }: Props) {
  return (
    <div className="flex flex-col gap-2">
      {provider.datacenters.map((dc) => (
        <div className="flex flex-col gap-1" key={dc.dcId}>
          {dc.inventory ? (
            <Infrastructure
              dc={dc.inventory}
              displayName={dc.name}
              stale={providerStale(dc, nowMs)}
              policy={dc.monitoring}
              nowMs={nowMs}
              open={() => onNavigate(overview(dc.dcId))}
            />
          ) : (
            <button
              type="button"
              className="rounded-xl border p-3 text-start text-sm font-medium hover:bg-accent"
              onClick={() => onNavigate(overview(dc.dcId))}
            >
              {dc.name}
            </button>
          )}
          <ConnectionNote dc={dc} />
        </div>
      ))}
    </div>
  );
}

export default function DatacenterPage({
  provider,
  resource,
  nowMs,
  onNavigate,
  home,
  actions,
  sandboxes,
}: Props & {
  resource?: InfrastructureSubject;
  home: ReactNode;
  actions: ReactNode;
  sandboxes: (scope: ComputeProviderSnapshot) => ReactNode;
}) {
  const { t } = useI18n();
  const dcs = provider.datacenters;
  const dc = resource ? dcs.find((d) => d.dcId === resource.dcId) : dcs.length === 1 ? dcs[0] : undefined;
  const detail = resource && resource.kind !== 'dc' ? resource : undefined;
  const inventory = dc?.inventory;
  const segments = [
    home,
    <PageCrumbButton key="provider" onClick={() => onNavigate(computeView('proxmox'))}>
      {computeProviderName('proxmox')}
    </PageCrumbButton>,
  ];
  if (dcs.length > 1)
    segments.push(
      <Menu key="picker">
        <MenuTrigger aria-label={t('compute.dc.pick')} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-accent">
          {dc?.name ?? t('compute.dc.all')}
          <ChevronDown className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={dc?.dcId ?? ''} onValueChange={(id: string) => onNavigate(id ? overview(id) : computeView('proxmox'))}>
            <MenuRadioItem closeOnClick value="">
              {t('compute.dc.all')}
            </MenuRadioItem>
            {dcs.map((d) => (
              <MenuRadioItem closeOnClick key={d.dcId} value={d.dcId}>
                {d.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>,
    );
  else if (dc)
    segments.push(
      <PageCrumbButton key="dc" onClick={() => onNavigate(overview(dc.dcId))}>
        {dc.name}
      </PageCrumbButton>,
    );
  if (detail && dc)
    segments.push(
      detail.kind === 'service'
        ? (inventory?.guests.find((g) => serviceId(g) === detail.id)?.name ?? t('compute.dc.service'))
        : detail.kind === 'node'
          ? detail.id
          : detail.kind === 'storage'
            ? t('compute.dc.storage')
            : t('compute.dc.environments'),
    );
  const scoped = dc ? provider.sandboxes.filter((s) => s.id.startsWith(`pve:${dc.dcId}:`)) : [];
  const scope = dc && {
    ...provider,
    status: dc.status,
    checkedAtMs: dc.checkedAtMs,
    datacenters: [dc],
    sandboxes: scoped,
    listPartial: dc.listPartial,
    limits: provider.limits.map((limit) => ({ ...limit, used: runningCount({ sandboxes: scoped }) })),
  };
  return (
    <Page width="main">
      <PageTopbar actions={actions}>
        <PageBreadcrumb segments={segments} />
      </PageTopbar>
      <PageBody gap="gap-6">
        {!dc ? (
          <>
            {resource && <p className="text-sm text-muted-foreground">{t('compute.dc.gone')}</p>}
            <Summaries provider={provider} nowMs={nowMs} onNavigate={onNavigate} />
          </>
        ) : (
          <>
            <ConnectionNote dc={dc} />
            {detail && (
              <div>
                <Button variant="ghost-muted" size="sm" onClick={() => onNavigate(overview(dc.dcId))}>
                  {t('compute.dc.back', { name: dc.name })}
                </Button>
              </div>
            )}
            {inventory && (
              <Datacenter
                dc={inventory}
                displayName={dc.name}
                policy={dc.monitoring}
                nowMs={nowMs}
                stale={providerStale(dc, nowMs)}
                detail={detail}
                onOpen={(kind, id) => onNavigate(infrastructureView({ dcId: dc.dcId, kind, id }))}
              />
            )}
            {detail?.kind === 'node' && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {t('compute.dc.sandboxes')}
                {scoped
                  .filter((s) => s.node === detail.id)
                  .map((s) => (
                    <Button size="sm" variant="outline" key={s.id} onClick={() => onNavigate(computeSandboxView('proxmox', s.id))}>
                      {s.name}
                    </Button>
                  ))}
              </div>
            )}
            {!detail && scope && sandboxes(scope)}
          </>
        )}
      </PageBody>
    </Page>
  );
}
