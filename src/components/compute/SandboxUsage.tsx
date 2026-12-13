import { useI18n } from '../../i18n';
import { formatDateTime, formatDuration, formatMoney, formatNumber, formatPercent } from '../../lib/format';
import type { ProxmoxSandboxUsage } from '../../native/types';

export function SandboxUsage({ usage }: { usage: ProxmoxSandboxUsage }) {
  const { t } = useI18n();
  const utilization = (value: number | null) => value === null ? t('compute.unknown') : formatPercent(value, 1);
  const missing = usage.unmatched > 0 || usage.unmatchedHours > 0;
  const allUnknown = usage.unmatched > 0 && usage.unmatched === usage.running;
  const unpriced = usage.unmatchedHours > 0 && usage.unmatchedHours === usage.sandboxHours;
  return (
    <div className="border-t border-border/60 px-4 py-3 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-medium">{t('compute.usage.running', { count: usage.running })}</span>
          {usage.running > 0 && <span className="text-muted-foreground">
            {t('compute.usage.shares', { cpu: utilization(usage.cpuShare), ram: utilization(usage.ramShare) })}
          </span>}
        </div>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-medium">
            {usage.observedMs === 0 ? t('compute.usage.collecting') :
              t('compute.usage.avoided', { amount: unpriced ? t('compute.unknown') : formatMoney(usage.cloudDollars) })}
          </span>
          <span className="text-muted-foreground">
            {t('compute.usage.rate', { amount: allUnknown ? t('compute.unknown') : formatMoney(usage.hourlyDollars) })}
          </span>
        </div>
      </div>
      <details className="mt-1.5 text-muted-foreground">
        <summary className="cursor-pointer hover:text-foreground">
          {t('compute.usage.coverage', { hours: formatNumber(usage.sandboxHours, 2), duration: formatDuration(usage.observedMs), since: formatDateTime(usage.sinceMs) })}
        </summary>
        <p className="mt-2">{t('compute.usage.method')}</p>
      </details>
      {missing && <p className="mt-1 text-warning-foreground">{t('compute.usage.unmatched', {
        count: usage.unmatched, hours: formatNumber(usage.unmatchedHours, 2),
      })}</p>}
    </div>
  );
}
