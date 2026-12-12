import type { ProxmoxInventory, ProxmoxMonitoring } from '../native/types';
import { runningStandby } from './proxmox';

export const validPool = (value: string) => /^[a-z0-9_-]{1,64}$/i.test(value);
export const validDisplayName = (value: string) =>
  !!value.trim() && /^[\p{L}\p{N} _-]+$/u.test(value) && new TextEncoder().encode(value).length <= 64;

type Targets = ProxmoxMonitoring['warmTargets'];

// Selection order has no meaning. Undoing a change should also dismiss the save bar.
export function monitoringKey(policy: ProxmoxMonitoring) {
  return JSON.stringify([
    [...new Set(policy.servicePools)].sort(),
    policy.warmTargets.map(({ environment, count }) => [environment, count]).sort(),
    [...new Set(policy.backupExemptions)].sort(),
  ]);
}

export function validMonitoring(policy: ProxmoxMonitoring) {
  const { servicePools, warmTargets, backupExemptions } = policy;
  return servicePools.length <= 64 && servicePools.every(validPool) &&
    warmTargets.length <= 64 && new Set(warmTargets.map((t) => t.environment)).size === warmTargets.length &&
    warmTargets.every(({ environment, count }) => validPool(environment) && Number.isInteger(count) && count > 0 && count <= 999) &&
    backupExemptions.length <= 512 && backupExemptions.every((id) => Number.isInteger(id) && id > 0 && id <= 999_999_999);
}

export function toggleItem<T>(items: T[], value: T) {
  return items.includes(value) ? items.filter((item) => item !== value) : [...items, value];
}

export function setTarget(targets: Targets, environment: string, count: number) {
  const rest = targets.filter((target) => target.environment !== environment);
  return count === 0 ? rest : [...rest, { environment, count }];
}

export function monitoringOptions(inventory: ProxmoxInventory | null, saved: ProxmoxMonitoring, draft: ProxmoxMonitoring) {
  const pools = [...new Set([...(inventory?.availablePools ?? []), ...saved.servicePools, ...draft.servicePools])].sort();
  const running = new Map<string, number>();
  for (const { environment } of [...saved.warmTargets, ...draft.warmTargets]) running.set(environment, 0);
  if (inventory) {
    for (const guest of inventory.guests) {
      const { environment, role } = guest;
      if (!environment || !validPool(environment) || (role !== 'warmStandby' && role !== 'template')) continue;
      const ready = role === 'warmStandby' && runningStandby(guest, inventory.resourcesAtMs);
      running.set(environment, (running.get(environment) ?? 0) + Number(ready));
    }
  }
  const targets = new Map(draft.warmTargets.map((t) => [t.environment, t.count]));
  const environments = [...running.keys()].sort().map((environment) => ({
    environment, running: running.get(environment) ?? 0, count: targets.get(environment) ?? 0,
  }));
  const services = inventory?.guests.filter((guest) => guest.role === 'service') ?? [];
  const ids = new Set(services.map((g) => g.target.vmid));
  const missing = draft.backupExemptions.filter((id) => !ids.has(id));
  return { pools, environments, services, missing };
}

/** Never silence a shortfall just because an environment is currently absent or stopped. */
export function matchRunning(rows: ReturnType<typeof monitoringOptions>['environments']) {
  return rows.flatMap(({ environment, count, running }) => running || count ? [{ environment, count: running || count }] : []);
}
