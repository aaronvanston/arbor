import type { ProxmoxDatacenter, ComputeSnapshot } from '../native/types';
import type { InfrastructureSubject } from './alertHistory';
import { providerStale, RATE_LIMITED_STALE_MS } from './compute';
import { backupExempt, memoryShare, serviceId, storageId, staleBackup, templateParity, warmCapacity } from './proxmox';

const MINUTE = 60_000;
const PREFIX = 'proxmox:infrastructure:';
// Failure backoff reaches ten minutes; identical snapshots in between don't wake the alert engine.
export const ENDPOINT_GAP_MS = 11 * MINUTE;

type Condition =
  | 'stopped'
  | 'memory'
  | 'data'
  | 'metadata'
  | 'space'
  | 'unavailable'
  | 'warm'
  | 'backup'
  | 'quorum'
  | 'backupFailed'
  | 'backupStale'
  | 'parity'
  | 'offline'
  | 'endpoint';
type Level = 'warning' | 'critical';
export type InfrastructureProblem = {
  kind: 'infrastructure';
  provider: 'proxmox';
  condition: Condition;
  runAtMs?: number;
  level: Level;
  resource: InfrastructureSubject;
  name: string;
};

type Reading = {
  condition: Condition;
  runAtMs?: number;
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
const incident = (problem: Pick<InfrastructureProblem, 'resource' | 'condition' | 'runAtMs'>) =>
  identity(problem.resource, problem.condition) + (problem.runAtMs ? `:${problem.runAtMs}` : '');
export const infrastructureKey = (problem: InfrastructureProblem) => `${incident(problem)}:${problem.level}`;
export const infrastructureAlert = (key: string) => key.startsWith(PREFIX);

/** Each reading has the clock of the source it judges. An unavailable source gives no reading,
 * including no recovery. Local link/unlink events carry the same clocks as the previous round. */
function readings(provider: ProxmoxDatacenter, now: number): Reading[] {
  const dc = provider.inventory;
  const policy = provider.monitoring;
  const result: Reading[] = [];
  if (!policy.enabled) return result;
  if (provider.attemptedAtMs && (provider.status === 'ok' || provider.status === 'unreachable')) {
    result.push({
      resource: { dcId: provider.dcId, kind: 'dc', id: provider.dcId },
      name: provider.name,
      condition: 'endpoint',
      at: provider.attemptedAtMs,
      maxGap: ENDPOINT_GAP_MS,
      warning: provider.status === 'unreachable',
      warnMinutes: 5,
      critical: false,
      clear: provider.status === 'ok',
    });
  }
  if (!dc || provider.conflict || providerStale(provider, now) || now - dc.resourcesAtMs > RATE_LIMITED_STALE_MS) return result;
  const at = dc.resourcesAtMs;
  const status = dc.statusAtMs;
  const resource = (kind: InfrastructureSubject['kind'], id: string): InfrastructureSubject => ({ dcId: dc.dcId, kind, id });
  const maxGap = RATE_LIMITED_STALE_MS;
  if (status === null || now - status > maxGap) return result;
  if (dc.clustered && dc.quorate !== null) {
    result.push({
      resource: resource('dc', dc.dcId),
      name: provider.name,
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
  for (const node of dc.nodes) {
    if (node.online === null || !dc.clustered) continue;
    result.push({
      resource: resource('node', node.name),
      name: node.name,
      condition: 'offline',
      at: status,
      maxGap,
      warning: false,
      critical: !node.online,
      criticalMinutes: 5,
      clear: node.online,
    });
  }
  for (const group of templateParity(dc)) {
    if (!group.nodes.length || group.nodes.some((n) => n.status === 'unknown') || online.size !== dc.nodes.length) continue;
    result.push({
      resource: resource('template', group.id),
      name: group.id,
      condition: 'parity',
      at: Math.min(...group.nodes.map((n) => n.at)),
      maxGap: 65 * MINUTE,
      warning: group.degraded,
      critical: false,
      clear: !group.degraded,
      twice: true,
    });
  }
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
      const evidence = guest.backup;
      if (guest.covered && evidence?.tasksAtMs) {
        result.push({
          ...base,
          condition: 'backupFailed',
          runAtMs: evidence.failedAtMs ?? undefined,
          at: evidence.tasksAtMs,
          maxGap: 16 * MINUTE,
          warning: !!evidence.failedAtMs,
          critical: false,
          clear: !evidence.failedAtMs,
          twice: true,
        });
      }
      const stale = staleBackup(guest);
      if (
        stale !== null &&
        evidence?.archivesAtMs &&
        evidence.stores.length &&
        evidence.stores.every((name) =>
          dc.storage.some((s) => s.name === name && s.enabled && s.active && (s.shared || s.nodes.includes(guest.node ?? ''))),
        )
      ) {
        result.push({
          ...base,
          condition: 'backupStale',
          at: evidence.archivesAtMs,
          maxGap: 65 * MINUTE,
          warning: !!stale,
          critical: stale === 'critical',
          clear: !stale,
          twice: true,
        });
      }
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
function openIncidents(provider: ProxmoxDatacenter, alerted: readonly string[], now: number) {
  const policy = provider.monitoring;
  const open = new Set<string>();
  if (!policy.enabled) return open;
  const dc = provider.inventory;
  const complete = dc && !dc.restricted && !providerStale(provider, now) && now - dc.resourcesAtMs <= RATE_LIMITED_STALE_MS;
  for (const key of alerted) {
    if (!key.startsWith(`${PREFIX}${provider.dcId}:`)) continue;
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
      if (/:backup(?:Stale|Failed)?:/.test(rest) && backupExempt(guest, policy)) continue;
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
  const dcs = provider?.datacenters ?? [];
  const open = new Set(dcs.flatMap((dc) => [...openIncidents(dc, alerted, now)]));
  for (const sample of dcs.flatMap((dc) => readings(dc, now))) {
    const { resource, condition, name, at, maxGap } = sample;
    if (at < settledSince || at > now || now - at > maxGap) continue;
    const id = incident(sample);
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
      if (condition === 'backupFailed') {
        for (const key of open) if (key.startsWith(`${id}:`)) open.delete(key);
      }
    }
    const sustained = (start: number | undefined, minutes = 0) =>
      start !== undefined && (sample.twice ? at > start : at - start >= minutes * MINUTE);
    const level = sustained(critical, sample.criticalMinutes) ? 'critical' : sustained(warning, sample.warnMinutes) ? 'warning' : null;
    if (!level || open.has(`${id}:critical`) || open.has(`${id}:${level}`)) continue;
    open.delete(`${id}:warning`);
    // A new confirmed failure replaces the previous run for this service, not another DC's.
    if (sample.runAtMs) {
      const prefix = `${identity(resource, condition)}:`;
      for (const key of open) if (key.startsWith(prefix)) open.delete(key);
    }
    open.add(`${id}:${level}`);
    alert.push({
      kind: 'infrastructure',
      provider: 'proxmox',
      resource,
      condition,
      name,
      level,
      ...(sample.runAtMs ? { runAtMs: sample.runAtMs } : {}),
    });
  }
  return { history, alert, open };
}
