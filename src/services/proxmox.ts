import { invokeCommand } from '../native/commands';
import type { ProxmoxGuest, ProxmoxGuestRef, ProxmoxInventory, ProxmoxMonitoring, ProxmoxStorage } from '../native/types';
import { takeComputeSnapshot } from './compute';

export async function saveMonitoring(policy: ProxmoxMonitoring) {
  takeComputeSnapshot(await invokeCommand('set_proxmox_monitoring', { policy }));
}

export const openGuest = (target: ProxmoxGuestRef) => invokeCommand('open_proxmox_guest', { target });

const items = (text: string) => [
  ...new Set(
    text
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];
const validName = (name: string) => /^[a-z0-9_-]{1,64}$/i.test(name);

export function monitoringDraft(pools: string, targets: ProxmoxMonitoring['warmTargets'], exemptions: string): ProxmoxMonitoring | null {
  const servicePools = items(pools);
  const ids = items(exemptions);
  const warmTargets = targets.map(({ environment, count }) => ({ environment: environment.trim(), count }));
  if (servicePools.length > 64 || !servicePools.every(validName) || ids.length > 512 || !ids.every((id) => /^[1-9]\d{0,8}$/.test(id)))
    return null;
  if (
    warmTargets.length > 64 ||
    new Set(warmTargets.map((t) => t.environment)).size !== warmTargets.length ||
    warmTargets.some((t) => !validName(t.environment) || !Number.isInteger(t.count) || t.count < 1 || t.count > 999)
  )
    return null;
  return { enabled: true, servicePools, warmTargets, backupExemptions: ids.map(Number) };
}

/** IDs for alert subjects, focus and recovery. Never use a display name for guest identity. */
export const serviceId = ({ target }: ProxmoxGuest) => `${target.uid ?? `${target.kind}-${target.vmid}`}:${target.rtime ?? ''}`;
export const storageId = (store: ProxmoxStorage) => `${store.shared ? 'shared' : store.nodes.join(',')}/${store.name}`;
export const storageAttention = (store: ProxmoxStorage) =>
  store.enabled !== false &&
  (store.active === false ||
    (store.metadata ?? 0) >= 0.7 ||
    (store.data ?? 0) >= 0.8 ||
    (store.shared && store.total && store.available !== null && store.available / store.total < 0.15));
export const memoryShare = (guest: ProxmoxGuest) =>
  guest.usedRam !== null && guest.allocatedRam ? guest.usedRam / guest.allocatedRam : null;
export const backupExempt = (guest: ProxmoxGuest, policy: ProxmoxMonitoring) => policy.backupExemptions.includes(guest.target.vmid);
export const serviceAttention = (guest: ProxmoxGuest, policy: ProxmoxMonitoring) =>
  guest.role === 'service' &&
  ((guest.onboot && guest.power === 'stopped') ||
    (guest.power === 'running' && (memoryShare(guest) ?? 0) >= 0.85) ||
    (guest.covered === false && !backupExempt(guest, policy)));

/** A running guest isn't a claimability guarantee. Unidentified standbys make a shortfall uncertain. */
export function warmCapacity(dc: ProxmoxInventory, policy: ProxmoxMonitoring) {
  const guests = dc.guests.filter((g) => g.role === 'warmStandby');
  const ready = (g: ProxmoxGuest) => g.power === 'running' && (g.expiresAtMs === null || g.expiresAtMs > dc.resourcesAtMs);
  const uncertain =
    dc.restricted || guests.some((g) => !g.environment || g.power === 'unknown') || dc.guests.some((g) => g.role === 'unclassified');
  const targets = policy.warmTargets.map(({ environment, count }) => ({
    environment,
    count,
    running: guests.filter((g) => g.environment === environment && ready(g)).length,
  }));
  const target = targets.reduce((n, row) => n + row.count, 0);
  const running = target ? targets.reduce((n, row) => n + Math.min(row.running, row.count), 0) : guests.filter(ready).length;
  return {
    guests,
    targets,
    target,
    running,
    uncertain,
    stopped: guests.filter((g) => g.power === 'stopped').length,
    degraded: running < target,
  };
}
