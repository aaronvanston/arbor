import type { ComputeProviderSnapshot, ComputeSnapshot } from '../native/types';
import type { InfrastructureSubject } from './alertHistory';
import { providerStale, RATE_LIMITED_STALE_MS } from './compute';
import { backupExempt, memoryShare, serviceId, storageId, warmCapacity } from './proxmox';

const MINUTE = 60_000;
const PREFIX = 'proxmox:infrastructure:';

type Condition = 'stopped' | 'memory' | 'data' | 'metadata' | 'space' | 'unavailable' | 'warm' | 'backup' | 'quorum';
type Level = 'warning' | 'critical';
export type InfrastructureProblem = {
  kind: 'infrastructure';
  provider: 'proxmox';
  condition: Condition;
  level: Level;
  resource: InfrastructureSubject;
  name: string;
};

type Reading = {
  condition: Condition;
  resource: InfrastructureSubject;
  name: string;
  at: number;
  maxGap: number;
  warning: boolean;
  critical: boolean;
  clear: boolean;
  warnMinutes?: number;
  criticalMinutes?: number;
  twice?: boolean;
};

type Streak = { at: number; warning?: number; critical?: number; good: boolean };
export type InfrastructureHistory = Map<string, Streak>;

const identity = (resource: InfrastructureSubject, condition: Condition) =>
  `${PREFIX}${resource.dcId}:${resource.kind}:${resource.id}:${condition}`;
export const infrastructureKey = (problem: InfrastructureProblem) => `${identity(problem.resource, problem.condition)}:${problem.level}`;
export const infrastructureAlert = (key: string) => key.startsWith(PREFIX);

/** Each reading has the clock of the source it judges. An unavailable source gives no reading,
 * including no recovery. Local link/unlink events carry the same clocks as the previous round. */
function readings(provider: ComputeProviderSnapshot, now: number): Reading[] {
  const dc = provider.inventory;
  const policy = provider.monitoring;
  if (!dc || !policy?.enabled || providerStale(provider, now) || now - dc.resourcesAtMs > RATE_LIMITED_STALE_MS) return [];
  const result: Reading[] = [];
  const at = dc.resourcesAtMs;
  const status = dc.statusAtMs;
  const resource = (kind: InfrastructureSubject['kind'], id: string): InfrastructureSubject => ({ dcId: dc.dcId, kind, id });
  const maxGap = RATE_LIMITED_STALE_MS;
  if (status === null || now - status > maxGap) return [];
  if (dc.clustered && dc.quorate !== null) {
    result.push({
      resource: resource('dc', dc.dcId),
      name: dc.name ?? dc.dcId,
      condition: 'quorum',
      at: status,
      maxGap,
      warning: false,
      critical: !dc.quorate,
      clear: dc.quorate,
      twice: true,
    });
  }
  if (dc.clustered && dc.quorate === false) return result;
  const online = new Set(dc.nodes.filter((node) => node.online === true).map((node) => node.name));
  for (const guest of dc.guests) {
    if (guest.role !== 'service' || !guest.node || !online.has(guest.node)) continue;
    const base = { resource: resource('service', serviceId(guest)), name: guest.name, at, maxGap };
    if (guest.power !== 'unknown' && guest.configAtMs !== null && at - guest.configAtMs <= 5 * MINUTE && guest.onboot !== null) {
      const down = guest.onboot && guest.power === 'stopped';
      result.push({ ...base, condition: 'stopped', warning: false, critical: down, criticalMinutes: 3, clear: !down });
    }
    const memory = memoryShare(guest);
    if (guest.power === 'running' && memory !== null) {
      result.push({
        ...base,
        condition: 'memory',
        warning: memory >= 0.85,
        warnMinutes: 15,
        critical: memory >= 0.95,
        criticalMinutes: 10,
        clear: memory < 0.8,
      });
    }
    if (guest.covered !== null && dc.backupsAtMs !== null && !backupExempt(guest, policy)) {
      result.push({
        ...base,
        at: dc.backupsAtMs,
        maxGap: 31 * MINUTE,
        condition: 'backup',
        warning: !guest.covered,
        critical: false,
        clear: guest.covered,
        twice: true,
      });
    }
  }
  for (const store of dc.storage) {
    if (!store.nodes.some((name) => online.has(name)) || store.enabled === false) continue;
    const base = { resource: resource('storage', storageId(store)), name: store.name, maxGap: 7 * MINUTE };
    if (store.thinAtMs !== null) {
      for (const [condition, value, warn, critical, clear] of [
        ['data', store.data, 0.8, 0.9, 0.75],
        ['metadata', store.metadata, 0.7, 0.85, 0.65],
      ] as const) {
        if (value === null) continue;
        result.push({
          ...base,
          condition,
          at: store.thinAtMs,
          warning: value >= warn,
          warnMinutes: 10,
          critical: value >= critical,
          criticalMinutes: 10,
          clear: value < clear,
        });
      }
    }
    if (!store.shared || store.statusAtMs === null || store.active === null) continue;
    result.push({
      ...base,
      at: store.statusAtMs,
      maxGap: 12 * MINUTE,
      condition: 'unavailable',
      warning: false,
      critical: !store.active,
      criticalMinutes: 10,
      clear: store.active,
    });
    if (store.active && store.total && store.available !== null && store.spaceAtMs !== null) {
      const free = store.available / store.total;
      result.push({
        ...base,
        at: store.spaceAtMs,
        maxGap: 12 * MINUTE,
        condition: 'space',
        warning: free < 0.15,
        warnMinutes: 10,
        critical: free < 0.08,
        criticalMinutes: 10,
        clear: free >= 0.15,
      });
    }
  }
  const capacity = warmCapacity(dc, policy);
  if (!capacity.uncertain && online.size && online.size === dc.nodes.length) {
    for (const target of capacity.targets) {
      result.push({
        resource: resource('warm', target.environment),
        name: target.environment,
        condition: 'warm',
        at,
        maxGap,
        warning: target.running < target.count,
        warnMinutes: 5,
        critical: false,
        clear: target.running >= target.count,
      });
    }
  }
  return result;
}

/** A replaced service or removed target is no longer monitored. Missing evidence (including
 * a lost storage read) is different: keep those incidents through outages and restarts. */
function openIncidents(provider: ComputeProviderSnapshot | undefined, alerted: readonly string[], now: number) {
  const policy = provider?.monitoring;
  const open = new Set<string>();
  if (!provider || !policy?.enabled) return open;
  const dc = provider.inventory;
  const complete = dc && !dc.restricted && !providerStale(provider, now) && now - dc.resourcesAtMs <= RATE_LIMITED_STALE_MS;
  for (const key of alerted) {
    if (!infrastructureAlert(key)) continue;
    if (!dc) {
      open.add(key);
      continue;
    }
    const prefix = `${PREFIX}${dc.dcId}:`;
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (rest.startsWith('warm:') && !policy.warmTargets.some((target) => rest.startsWith(`warm:${target.environment}:`))) continue;
    if (complete && rest.startsWith('service:')) {
      const guest = dc.guests.find((g) => rest.startsWith(`service:${serviceId(g)}:`));
      if (!guest || (guest.role !== 'service' && guest.role !== 'unclassified')) continue;
      if (rest.endsWith(':backup:warning') && backupExempt(guest, policy)) continue;
    }
    open.add(key);
  }
  return open;
}

/** Only incident keys survive reload. Don't count time spent asleep, offline or without a source
 * toward a sustained breach. Recovery needs two distinct good observations, not two renders. */
export function nextInfrastructure(
  previous: InfrastructureHistory,
  alerted: readonly string[],
  snapshot: ComputeSnapshot,
  now: number,
  settledSince = 0,
) {
  const history: InfrastructureHistory = new Map();
  const alert: InfrastructureProblem[] = [];
  const provider = snapshot.providers.find((p) => p.id === 'proxmox');
  const open = openIncidents(provider, alerted, now);
  if (!provider) return { history, alert, open };
  for (const sample of readings(provider, now)) {
    const { resource, condition, name, at, maxGap } = sample;
    if (at < settledSince || at > now || now - at > maxGap) continue;
    const id = identity(resource, condition);
    const last = previous.get(id);
    if (last && at <= last.at) {
      history.set(id, last);
      continue;
    }
    const before = last && at - last.at <= maxGap ? last : undefined;
    const warning = sample.warning ? (before?.warning ?? at) : undefined;
    const critical = sample.critical ? (before?.critical ?? at) : undefined;
    history.set(id, { at, warning, critical, good: sample.clear });
    if (sample.clear && before?.good) {
      open.delete(`${id}:warning`);
      open.delete(`${id}:critical`);
    }
    const sustained = (start: number | undefined, minutes = 0) =>
      start !== undefined && (sample.twice ? at > start : at - start >= minutes * MINUTE);
    const level = sustained(critical, sample.criticalMinutes) ? 'critical' : sustained(warning, sample.warnMinutes) ? 'warning' : null;
    if (!level || open.has(`${id}:critical`) || open.has(`${id}:${level}`)) continue;
    open.delete(`${id}:warning`);
    open.add(`${id}:${level}`);
    alert.push({ kind: 'infrastructure', provider: 'proxmox', resource, condition, name, level });
  }
  return { history, alert, open };
}
