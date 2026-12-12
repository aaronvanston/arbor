import { useState } from 'react';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';
import type { ProxmoxInventory, ProxmoxMonitoring } from '../../native/types';
import { saveMonitoring } from '../../services/proxmox';
import {
  matchRunning, monitoringKey, monitoringOptions, setTarget, toggleItem, validMonitoring, validPool,
} from '../../services/proxmoxSettings';
import { SettingsBlock, SettingsRow } from '../layout/settings';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Check, Minus, Plus, X } from '../ui/icons';
import { Input } from '../ui/input';
import { NumberField } from '../ui/number-field';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import { toast } from '../ui/toast';

function AddOption({ kind, busy, onAdd }: {
  kind: 'pool' | 'environment' | 'id';
  busy: boolean;
  onAdd: (name: string) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState<string | null>(null);
  const title = t(`compute.monitoring.add.${kind}`);
  if (value === null) return (
    <Button variant="ghost-muted" size="xs" disabled={busy} onClick={() => setValue('')}>
      <Plus />{title}
    </Button>
  );
  const name = value.trim();
  const valid = kind === 'id' ? /^[1-9]\d{0,8}$/.test(name) : validPool(name);
  const props = {
    autoFocus: true, disabled: busy, 'aria-label': title, placeholder: t(`compute.monitoring.${kind}`),
    'aria-invalid': !!name && !valid, wrapperClassName: 'w-40', size: 'sm' as const,
  };
  return (
    <form className="flex flex-wrap items-center gap-1" onKeyDown={(e) => {
      if (e.key === 'Escape') setValue(null);
    }} onSubmit={(event) => {
      event.preventDefault();
      if (!valid || busy) return;
      onAdd(name);
      setValue(null);
    }}>
      {kind === 'id' ? (
        <NumberField {...props} min={1} max={999999999} value={name ? Number(name) : null}
          onValueChange={(id) => setValue(id === null ? '' : String(id))} />
      ) : (
        <Input {...props} value={value} maxLength={64} onChange={(e) => setValue(e.currentTarget.value)} />
      )}
      <Button variant="outline" size="xs" type="submit" disabled={busy || !valid}>{t('common.add')}</Button>
      <Button variant="ghost-muted" size="icon-xs" aria-label={t('common.cancel')} onClick={() => setValue(null)}><X /></Button>
      {name && !valid && <span role="alert" className="text-xs text-error-foreground">
        {t(kind === 'id' ? 'compute.monitoring.invalidId' : 'compute.monitoring.invalidName')}
      </span>}
    </form>
  );
}

function TargetStepper({ environment, count, busy, onChange }: {
  environment: string;
  count: number;
  busy: boolean;
  onChange: (count: number) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-1">
      <Button size="icon-sm" variant="ghost-muted" aria-label={t('compute.monitoring.decrease', { environment })}
        disabled={busy || count <= 0} onClick={() => onChange(count - 1)}><Minus /></Button>
      <NumberField
        size="sm" min={0} max={999} allowOutOfRange={false} format={{ maximumFractionDigits: 0 }}
        className="px-1 text-center tabular-nums" wrapperClassName="w-12 [&_[data-slot=number-field-steppers]]:hidden"
        disabled={busy} aria-label={t('compute.monitoring.count', { environment })} value={count}
        onValueChange={(next) => onChange(next ?? 0)}
      />
      <Button size="icon-sm" variant="ghost-muted" aria-label={t('compute.monitoring.increase', { environment })}
        disabled={busy || count >= 999} onClick={() => onChange(count + 1)}><Plus /></Button>
    </div>
  );
}

type Props = { dcId: string; policy: ProxmoxMonitoring; inventory: ProxmoxInventory | null };

/** Keep edits across inventory reads. Only the switch saves immediately, independently of the draft. */
export function MonitoringSettings({ dcId, policy, inventory }: Props) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(policy);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { pools, environments, services, missing } = monitoringOptions(inventory, policy, draft);
  const { servicePools, warmTargets, backupExemptions } = draft;
  const dirty = monitoringKey(draft) !== monitoringKey(policy);
  const edit = (patch: Partial<ProxmoxMonitoring>) => {
    setFailed(false);
    setDraft({ ...draft, ...patch });
  };
  const target = (environment: string, count: number) => edit({ warmTargets: setTarget(warmTargets, environment, count) });
  const toggleExemption = (id: number) => edit({ backupExemptions: toggleItem(backupExemptions, id) });
  const save = async (next: ProxmoxMonitoring) => {
    setBusy(true);
    setFailed(false);
    try {
      await saveMonitoring(dcId, next);
      toast({ title: t('compute.monitoring.saved'), kind: 'success' });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SettingsRow
        settingId="compute.monitor"
        title={t('compute.monitoring.monitor')}
        description={t('compute.monitoring.monitorHint')}
        control={
          <>
            {busy && <Spinner />}
            <Switch aria-label={t('compute.monitoring.monitor')} checked={policy.enabled} disabled={busy}
              onCheckedChange={(enabled) => void save({ ...policy, enabled })} />
          </>
        }
        status={inventory?.restricted ? <span className="text-warning-foreground">{t('compute.monitoring.restricted')}</span>
          : policy.enabled && !inventory ? t('compute.monitoring.pending') : undefined}
      />
      {policy.enabled && (
        <>
          <SettingsRow settingId="compute.service-pools" title={t('compute.monitoring.pools')} description={t('compute.monitoring.poolsHint')}>
            <div className="flex flex-wrap items-center gap-1.5">
              {pools.map((pool) => {
                const selected = servicePools.includes(pool);
                return (
                  <Button key={pool} size="sm" variant="outline" disabled={busy} aria-pressed={selected}
                    className={cn('max-w-full rounded-full', selected && 'border-primary/30 bg-primary/10 text-primary hover:bg-primary/15 dark:bg-primary/15')}
                    onClick={() => edit({ servicePools: toggleItem(servicePools, pool) })}>
                    {selected && <Check className="size-3.5 text-primary" />}<span className="truncate">{pool}</span>
                  </Button>
                );
              })}
              <AddOption kind="pool" busy={busy} onAdd={(pool) => edit({ servicePools: [...new Set([...servicePools, pool])] })} />
            </div>
          </SettingsRow>
          <SettingsRow settingId="compute.warm-targets" title={t('compute.monitoring.targets')} description={t('compute.monitoring.targetsHint')}
            control={<Button variant="outline" size="sm" disabled={busy}
              disabledReason={!environments.some((row) => row.running) ? t('compute.monitoring.noRunning') : undefined}
              onClick={() => edit({ warmTargets: matchRunning(environments) })}>{t('compute.monitoring.match')}</Button>}>
            <div className="divide-y divide-border/50">
              {environments.map(({ environment, running, count }) => (
                <div key={environment} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <div className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="truncate">{environment}</span>
                    <Badge variant="muted">{inventory ? t('compute.monitoring.running', { count: running }) : t('compute.unknown')}</Badge>
                  </div>
                  <TargetStepper environment={environment} count={count} busy={busy} onChange={(n) => target(environment, n)} />
                </div>
              ))}
            </div>
            <AddOption kind="environment" busy={busy} onAdd={(env) => {
              if (!warmTargets.some((row) => row.environment === env)) target(env, 1);
            }} />
          </SettingsRow>
          <SettingsRow settingId="compute.backup-exemptions" title={t('compute.monitoring.exemptions')}
            description={t(services.length ? 'compute.monitoring.exemptionsHint' : 'compute.monitoring.selectPools')}>
            <div className="divide-y divide-border/50">
              {services.map(({ name, target: { kind, vmid } }) => {
                const exempt = backupExemptions.includes(vmid);
                const guest = t(`compute.dc.${kind}`, { id: vmid });
                return (
                  <div key={vmid} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="min-w-0 truncate">{name} <span className="text-muted-foreground">· {guest}</span></span>
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      {t(exempt ? 'compute.dc.exempt' : 'compute.monitoring.monitored')}
                      <Switch checked={!exempt} disabled={busy} aria-label={t('compute.monitoring.alerts', { name, guest })}
                        onCheckedChange={() => toggleExemption(vmid)} />
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {missing.map((id) => (
                <Button key={id} variant="secondary" size="xs" className="rounded-full" disabled={busy}
                  aria-label={t('compute.monitoring.removeId', { id })} onClick={() => toggleExemption(id)}>
                  {t('compute.monitoring.exemptId', { id })}<X />
                </Button>
              ))}
              <AddOption kind="id" busy={busy} onAdd={(id) => edit({ backupExemptions: [...new Set([...backupExemptions, Number(id)])] })} />
            </div>
          </SettingsRow>
        </>
      )}
      {failed && <SettingsBlock><p role="alert" className="text-xs text-error-foreground">{t('compute.monitoring.saveFailed')}</p></SettingsBlock>}
      {dirty && (
        <SettingsBlock className="flex flex-wrap items-center justify-end gap-2 bg-muted/40">
          <span className="me-auto text-sm">{t('compute.monitoring.unsaved')}</span>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => edit(policy)}>{t('compute.monitoring.discard')}</Button>
          <Button size="sm" disabled={busy} disabledReason={!validMonitoring(draft) ? t('compute.monitoring.invalid') : undefined}
            onClick={() => void save({ ...draft, enabled: policy.enabled })}>{t('common.save')}</Button>
        </SettingsBlock>
      )}
    </>
  );
}
