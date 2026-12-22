import { useI18n } from '../../i18n';
import { formatDuration, formatNumber, formatWhen } from '../../lib/format';
import type { ComputeProviderId, ComputeSandbox } from '../../native/types';
import { sandboxActivity } from '../../services/sandboxActivity';
import { Badge } from '../ui/badge';

export function Activity({ sandbox, provider, nowMs }: { sandbox: ComputeSandbox; provider: ComputeProviderId; nowMs: number }) {
  const { t } = useI18n();
  const activity = sandboxActivity(sandbox, provider, nowMs);
  if (!activity) return null;
  const { state, since, reclaimable } = activity;
  const age = since === null ? null : formatDuration(Math.max(0, nowMs - since));
  const message = state === 'parked'
    ? sandbox.stopsAtMs === null ? t('compute.activity.saved') : t('compute.activity.savedUntil', { when: formatWhen(sandbox.stopsAtMs, { now: nowMs }) })
    : age === null ? null : state === 'active' ? t('compute.activity.seen', { age }) : t('compute.activity.quiet', { age });
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      <Badge variant={state === 'active' ? 'success' : state === 'abandoned' ? 'warning' : state === 'parked' ? 'info' : 'muted'} size="sm">
        {t(`compute.activity.${state}`)}
      </Badge>
      {message}
      {reclaimable !== null && reclaimable > 0 && <span>{t('compute.activity.reclaim', { gb: formatNumber(reclaimable, 1) })}</span>}
    </span>
  );
}
