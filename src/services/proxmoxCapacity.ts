import { invokeCommand } from '../native/commands';
import type { ProxmoxInventory, ProxmoxPeriod, ProxmoxPoolUsage, ProxmoxSample, ProxmoxStorage } from '../native/types';

export const readProxmoxHistory = (dcId: string, node: string | null, period: ProxmoxPeriod) =>
  invokeCommand('get_proxmox_history', { dcId, node, period });

function sum<T>(rows: T[], select: (row: T) => number | null) {
  if (!rows.length) return null;
  let result = 0;
  for (const row of rows) {
    const value = select(row);
    if (value === null || !Number.isFinite(value) || value < 0) return null;
    result += value;
  }
  return result;
}

export type Capacity = { used: number; total: number; available: number | null };

function capacity(used: number | null, total: number | null, available: number | null): Capacity | null {
  return used !== null && total !== null && total > 0 && used <= total ? { used, total, available } : null;
}

// Rust has already merged mounts of a shared store. Two local stores with the same ID are separate.
// Free space excludes reserved blocks, so never reconstruct it from the other two numbers.
function space(stores: ProxmoxStorage[], shared: boolean) {
  const rows = stores.filter((s) => s.enabled !== false && (s.shared === shared || s.shared === null));
  if (rows.some((s) => s.shared === null || s.active !== true)) return null;
  return capacity(sum(rows, (s) => s.used), sum(rows, (s) => s.total), sum(rows, (s) => s.available));
}

function groupUsage(rows: ProxmoxPoolUsage[]): ProxmoxPoolUsage[] {
  const groups = new Map<string | null, ProxmoxPoolUsage[]>();
  for (const row of rows) {
    const group = groups.get(row.name) ?? [];
    group.push(row);
    groups.set(row.name, group);
  }
  return [...groups].map(([name, group]) => ({
    name,
    running: group.reduce((count, row) => count + row.running, 0),
    allocatedCpus: sum(group, (r) => r.allocatedCpus),
    busyCpus: sum(group, (r) => r.busyCpus),
    allocatedRam: sum(group, (r) => r.allocatedRam),
    usedRam: sum(group, (r) => r.usedRam),
  }));
}

export function resourcePool(dc: ProxmoxInventory, node: string | null = null) {
  const members = dc.nodes.filter((n) => !node || n.name === node);
  const online = members.filter((n) => n.online === true);
  const partial = (!node && dc.restricted) || members.some((n) => n.online === null);
  const hosts = partial ? [] : online;
  const logical = sum(hosts, (n) => n.logicalCpus);
  const busy = sum(hosts, (n) => n.cpu !== null && n.logicalCpus ? n.cpu * n.logicalCpus : null);
  const used = sum(hosts, (n) => n.usedRam);
  const free = sum(hosts, (n) => n.availableRam);
  const stores = dc.storage.filter((s) => hosts.some((n) => s.nodes.includes(n.name)));
  const largest = free === null ? null : hosts.reduce((a, b) => (b.availableRam ?? 0) > (a.availableRam ?? 0) ? b : a);
  return {
    partial,
    online: online.length,
    cpu: capacity(busy, logical, null),
    memory: capacity(used, used !== null && free !== null ? used + free : null, free),
    local: space(stores, false),
    shared: space(stores, true),
    largest,
    pools: hosts.every((n) => n.runningGuests !== null) ? groupUsage(hosts.flatMap((n) => n.pools)) : [],
    guests: sum(hosts, (n) => n.runningGuests),
    assignedRam: sum(hosts, (n) => n.allocatedRam),
    assignedCpus: sum(hosts, (n) => n.allocatedCpus),
  };
}

const HOUR = 3_600_000;
export const periods = { hour: HOUR, day: 24 * HOUR, week: 168 * HOUR, month: 720 * HOUR } satisfies Record<ProxmoxPeriod, number>;
export type ResourceMetric = Exclude<keyof ProxmoxSample, 'atMs'>;

/** PVE versions differ in their rollup intervals. Preserve explicit nulls and break across omitted buckets. */
export function resourceSeries(samples: ProxmoxSample[], metric: ResourceMetric) {
  const steps = samples.slice(1).map((point, index) => point.atMs - (samples[index]?.atMs ?? point.atMs)).sort((a, b) => a - b);
  const step = steps[Math.floor(steps.length / 2)] ?? 0;
  const points: { t: number; v: number | null }[] = [];
  let peak = 0;
  let total = 0;
  let count = 0;
  for (const sample of samples) {
    const previous = points[points.length - 1];
    if (previous && step && sample.atMs - previous.t > step * 1.5) points.push({ t: previous.t + step, v: null });
    const value = sample[metric];
    points.push({ t: sample.atMs, v: value });
    if (value === null) continue;
    peak = Math.max(peak, value);
    total += value;
    count++;
  }
  return { points, peak: count ? peak : null, average: count ? total / count : null, count, gaps: points.length - count };
}

/** Zoom into low utilization without cutting off zero or changing the scale on each small move. */
export function resourceAxis(peak: number, fraction: boolean) {
  if (fraction) return [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.4, 0.6, 0.8, 1].find((n) => n >= peak) ?? 1;
  return 2 ** Math.ceil(Math.log2(Math.max(1024, peak)));
}
