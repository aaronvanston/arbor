import { invokeCommand } from '../native/commands';
import type {
  ComputeProviderSnapshot,
  ProxmoxChange,
  ProxmoxGuest,
  ProxmoxGuestRef,
  ProxmoxInventory,
  ProxmoxMonitoring,
  ProxmoxStorage,
} from '../native/types';
import { takeComputeSnapshot } from './compute';

export async function configureProxmox(change: ProxmoxChange, key?: string) {
  const snapshot = await invokeCommand('configure_proxmox', { change, key });
  takeComputeSnapshot(snapshot);
  return snapshot;
}

export async function saveMonitoring(dcId: string, policy: ProxmoxMonitoring) {
  takeComputeSnapshot(await invokeCommand('set_proxmox_monitoring', { dcId, policy }));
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
    (!backupExempt(guest, policy) && (guest.covered === false || !!guest.backup?.failedAtMs || !!staleBackup(guest))));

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

const HOUR = 3_600_000;

/** Compare with the archive observation, not wall time. A missed next-run needs six hours
 * of grace. Only a known daily schedule gets the 36/60 hour fallback. */
export function staleBackup(guest: ProxmoxGuest) {
  const evidence = guest.backup;
  if (!guest.covered || !evidence || evidence.archivesAtMs === null) return null;
  const { archivesAtMs, expectedAtMs, lastAtMs, daily } = evidence;
  // A complete but empty scan starts the first daily window at registration.
  const since = lastAtMs ?? guest.target.rtime;
  const dailyAge = daily && since !== null ? archivesAtMs - since : 0;
  if (dailyAge >= 60 * HOUR) return 'critical';
  if (expectedAtMs !== null && (lastAtMs === null || expectedAtMs > lastAtMs) && archivesAtMs >= expectedAtMs + 6 * HOUR) return 'warning';
  if (dailyAge >= 36 * HOUR) return 'warning';
  return daily || expectedAtMs !== null ? false : null;
}

type Parity = 'current' | 'different' | 'missing' | 'stale' | 'unknown';

/** VMIDs are local locators. Compare the newest dated build for each logical image,
 * and count shared images only on nodes that can actually see their store. */
export function templateParity(dc: ProxmoxInventory) {
  const templates = dc.guests.filter((g) => g.role === 'template');
  const groups = new Map<string, ProxmoxGuest[]>();
  for (const guest of templates) {
    if (!guest.environment) continue;
    const key = `${guest.target.kind}/${guest.environment}`;
    const group = groups.get(key) ?? [];
    group.push(guest);
    groups.set(key, group);
  }
  return Array.from(groups, ([id, builds]) => {
    const latest = builds
      .filter((g) => dc.nodes.some((n) => n.online && n.name === g.node) && g.commit && g.builtAtMs && g.builtAtMs <= dc.resourcesAtMs)
      .sort((a, b) => (b.builtAtMs ?? 0) - (a.builtAtMs ?? 0))[0];
    const rolling = !!latest?.builtAtMs && dc.resourcesAtMs - latest.builtAtMs < 2 * HOUR;
    const nodes = dc.nodes
      .filter((n) => n.online)
      .map(({ name }) => {
        const visible = builds.filter((g) => {
          const shared = dc.storage.find((s) => s.shared && s.name === g.templateStore);
          return shared
            ? shared.active === true && shared.enabled === true && shared.nodes.includes(name) && !shared.unavailableNodes.includes(name)
            : g.node === name;
        });
        const [build] = visible;
        let status: Parity = 'unknown';
        if (!dc.restricted && (dc.clustered || dc.nodes.length === 1) && latest && !rolling) {
          if (
            !build &&
            !builds.some((g) => g.templateStore && !dc.storage.some((s) => s.name === g.templateStore && s.shared === false)) &&
            !templates.some((g) => g.node === name && g.target.kind === latest.target.kind && !g.environment)
          )
            status = 'missing';
          if (visible.length === 1 && build?.commit && build.builtAtMs && build.builtAtMs <= dc.resourcesAtMs) {
            // PVE build metadata may abbreviate the same commit to different lengths.
            const a = latest.commit?.toLowerCase();
            const b = build.commit.toLowerCase();
            const same = a && (a.startsWith(b) || b.startsWith(a));
            status = !same ? 'different' : dc.resourcesAtMs - build.builtAtMs > 30 * 24 * HOUR ? 'stale' : 'current';
          }
        }
        return { name, status, commit: build?.commit, at: build?.configAtMs ?? dc.resourcesAtMs };
      });
    return { id, nodes, rolling, degraded: nodes.some((n) => n.status !== 'unknown' && n.status !== 'current') };
  });
}

/** One highest-priority issue across DCs, shared by Home and the sidebar. */
export function infrastructureIssue(provider: ComputeProviderSnapshot) {
  let warning;
  for (const connection of provider.datacenters) {
    const { dcId, name, monitoring, inventory: dc, conflict, status } = connection;
    const issue = (urgent: boolean) => ({ kind: 'infrastructure' as const, dcId, name, urgent });
    if (conflict || status === 'refused') return issue(true);
    if (status !== 'ok') {
      warning ??= issue(false);
      continue;
    }
    if (!monitoring.enabled || !dc) continue;
    if (
      dc.quorate === false ||
      dc.nodes.some((n) => n.online === false) ||
      dc.guests.some((g) => g.role === 'service' && g.onboot && g.power === 'stopped')
    )
      return issue(true);
    const warm = warmCapacity(dc, monitoring);
    if (
      dc.storage.some(storageAttention) ||
      dc.guests.some((g) => serviceAttention(g, monitoring)) ||
      (!warm.uncertain && warm.degraded) ||
      templateParity(dc).some((group) => group.degraded)
    )
      warning ??= issue(false);
  }
  return warning;
}
export type InfrastructureIssue = NonNullable<ReturnType<typeof infrastructureIssue>>;
