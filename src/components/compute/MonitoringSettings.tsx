import { useState } from 'react';
import { useI18n } from '../../i18n';
import type { ProxmoxMonitoring } from '../../native/types';
import { monitoringDraft, saveMonitoring } from '../../services/proxmox';
import { SettingsRow } from '../layout/settings';
import { Button } from '../ui/button';
import { X } from '../ui/icons';
import { Input } from '../ui/input';
import { NumberField } from '../ui/number-field';
import { Switch } from '../ui/switch';
import { toast } from '../ui/toast';

/** Only the non-secret policy is controlled. The credential form is independent of this draft. */
export function MonitoringSettings({ dcId, policy, restricted }: { dcId: string; policy: ProxmoxMonitoring; restricted: boolean }) {
  const { t } = useI18n();
  const [pools, setPools] = useState(policy.servicePools.join(', '));
  const [targets, setTargets] = useState(policy.warmTargets);
  const [exemptions, setExemptions] = useState(policy.backupExemptions.join(', '));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const draft = monitoringDraft(pools, targets, exemptions);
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
  const error = failed ? (
    <p role="alert" className="text-xs text-error-foreground">
      {t('compute.monitoring.saveFailed')}
    </p>
  ) : null;
  return (
    <>
      <SettingsRow
        settingId="compute.monitor"
        title={t('compute.monitoring.monitor')}
        description={t('compute.monitoring.monitorHint')}
        control={
          <Switch
            aria-label={t('compute.monitoring.monitor')}
            checked={policy.enabled}
            disabled={busy}
            onCheckedChange={(enabled) => void save({ ...policy, enabled })}
          />
        }
      >
        {restricted && <p className="text-xs text-warning-foreground">{t('compute.monitoring.restricted')}</p>}
        {!policy.enabled && error}
      </SettingsRow>
      {policy.enabled && (
        <>
          <SettingsRow
            settingId="compute.service-pools"
            title={t('compute.monitoring.pools')}
            description={t('compute.monitoring.poolsHint')}
            control={
              <Input
                value={pools}
                disabled={busy}
                aria-label={t('compute.monitoring.pools')}
                placeholder={t('compute.monitoring.poolsExample')}
                onChange={(event) => setPools(event.target.value)}
              />
            }
          />
          <SettingsRow
            settingId="compute.warm-targets"
            title={t('compute.monitoring.targets')}
            description={t('compute.monitoring.targetsHint')}
            control={
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setTargets([...targets, { environment: '', count: 1 }])}>
                {t('common.add')}
              </Button>
            }
          >
            {targets.map((target, i) => {
              const edit = (patch: Partial<typeof target>) =>
                setTargets(targets.map((row, index) => (index === i ? { ...row, ...patch } : row)));
              return (
                <div key={i} className="flex items-center justify-end gap-2">
                  <Input
                    aria-label={t('compute.monitoring.environment')}
                    disabled={busy}
                    value={target.environment}
                    placeholder={t('compute.monitoring.environment')}
                    onChange={(event) => edit({ environment: event.target.value })}
                  />
                  <NumberField
                    wrapperClassName="w-24"
                    min={1}
                    max={999}
                    disabled={busy}
                    aria-label={t('compute.monitoring.count')}
                    value={target.count || null}
                    onValueChange={(count) => edit({ count: count ?? 0 })}
                  />
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={busy}
                    aria-label={t('compute.monitoring.remove')}
                    onClick={() => setTargets(targets.filter((_, index) => index !== i))}
                  >
                    <X />
                  </Button>
                </div>
              );
            })}
          </SettingsRow>
          <SettingsRow
            settingId="compute.backup-exemptions"
            title={t('compute.monitoring.exemptions')}
            description={t('compute.monitoring.exemptionsHint')}
            control={
              <Input
                value={exemptions}
                disabled={busy}
                aria-label={t('compute.monitoring.exemptions')}
                onChange={(event) => setExemptions(event.target.value)}
              />
            }
          >
            <div className="flex items-center justify-end gap-3">
              {error}
              <Button
                size="sm"
                disabled={busy || !draft}
                disabledReason={!draft ? t('compute.monitoring.invalid') : undefined}
                onClick={() => draft && void save(draft)}
              >
                {t('common.save')}
              </Button>
            </div>
          </SettingsRow>
        </>
      )}
    </>
  );
}
