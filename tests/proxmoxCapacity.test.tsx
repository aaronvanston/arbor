import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourcePool } from '../src/components/compute/ResourcePool';
import { mockDatacenter, mockProxmoxHistory, type ComputeScenario } from '../src/dev/mock/computeScenarios';
import { I18nProvider } from '../src/i18n';
import { resourceAxis, resourcePool, resourceSeries } from '../src/services/proxmoxCapacity';
import { itemAt, present } from './support/items';

const gib = 2 ** 30;
const inventory = (scenario: ComputeScenario = 'dc-capacity') =>
  present(itemAt(mockDatacenter(scenario, 1_800_000_000_000).datacenters, 0).inventory);

describe('Proxmox resource pool', () => {
  it('weights CPU by logical CPUs, keeps guest limits separate and shows the largest single node', () => {
    const dc = inventory();
    const pool = resourcePool(dc);
    expect(pool.cpu?.total).toBe(32);
    expect(pool.cpu?.used).toBeCloseTo(6.24);
    expect(pool.memory).toEqual({ used: 31 * gib, total: 96 * gib, available: 65 * gib });
    expect(pool.assignedCpus).toBe(34);
    expect(pool.assignedRam).toBe(68 * gib);
    expect(pool.guests).toBe(11);
    expect(pool.largest?.name).toBe('node-a');
    expect(pool.largest?.availableRam).toBe(41 * gib);
    itemAt(dc.nodes, 1).allocatedRam = 88 * gib;
    expect(resourcePool(dc).assignedRam).toBe(144 * gib);
    expect(resourcePool(dc).memory).toEqual(pool.memory);
  });

  it('combines guests in the same pool without treating unreported use as zero', () => {
    const dc = inventory();
    const jobs = (node: string | null) => present(resourcePool(dc, node).pools.find((p) => p.name === 'jobs'));
    expect(jobs(null)).toMatchObject({ running: 8, allocatedCpus: 26, allocatedRam: 52 * gib, usedRam: 16 * gib });
    expect(jobs(null).busyCpus).toBeCloseTo(3.05);
    expect(jobs('node-b').running).toBe(2);
    itemAt(itemAt(dc.nodes, 1).pools, 0).usedRam = null;
    expect(jobs(null).usedRam).toBeNull();
    expect(jobs(null).allocatedRam).toBe(52 * gib);
    itemAt(dc.nodes, 1).runningGuests = null;
    expect(resourcePool(dc).pools).toEqual([]);
  });

  it('adds node-local stores of the same name, counts shared space once and preserves reserved blocks', () => {
    const dc = inventory();
    itemAt(dc.storage, 0).available = 490 * gib;
    const pool = resourcePool(dc);
    expect(pool.local).toEqual({ used: 640 * gib, total: 2000 * gib, available: 1350 * gib });
    expect(pool.shared).toEqual({ used: 1200 * gib, total: 2000 * gib, available: 800 * gib });
    const single = resourcePool(dc, 'node-b');
    expect(single.local?.used).toBe(140 * gib);
    expect(single.shared).toEqual(pool.shared);
    expect(single.guests).toBe(2);
    expect(single.memory?.available).toBe(24 * gib);
    itemAt(dc.storage, 2).enabled = false;
    expect(resourcePool(dc).local?.total).toBe(1000 * gib);
    expect(resourcePool(inventory('dc-nas')).shared).toBeNull();
  });

  it('excludes offline nodes and does not turn missing readings into empty space', () => {
    const dc = inventory();
    const second = itemAt(dc.nodes, 1);
    second.online = false;
    expect(resourcePool(dc).cpu?.total).toBe(24);
    expect(resourcePool(dc).local?.used).toBe(500 * gib);
    expect(resourcePool(dc, second.name).memory).toBeNull();
    second.online = null;
    expect(resourcePool(dc).partial).toBe(true);
    expect(resourcePool(dc).memory).toBeNull();
    second.online = true;
    second.logicalCpus = null;
    second.allocatedRam = null;
    expect(resourcePool(dc).cpu).toBeNull();
    expect(resourcePool(dc).assignedRam).toBeNull();
    expect(resourcePool(dc).memory?.total).toBe(96 * gib);
    second.availableRam = null;
    expect(resourcePool(dc).largest).toBeNull();
    expect(resourcePool(dc).memory).toBeNull();
    expect(resourcePool(inventory('dc-restricted')).cpu).toBeNull();
  });

  it('offers graphs and node selection only for current monitored readings', () => {
    const render = (scenario: ComputeScenario, stale = false) => renderToStaticMarkup(
      <I18nProvider><ResourcePool dc={inventory(scenario)} node={null} stale={stale} onNode={() => {}} /></I18nProvider>,
    );
    const html = render('dc-capacity');
    for (const label of ['Logical CPUs', 'Host memory', 'Local storage', 'Shared storage', 'Allocated to 11 running guests',
      'Most RAM available on one node', 'Resource history', 'All online nodes', '1h', '24h', '7d', '30d', 'Network &amp; I/O'])
      expect(html).toContain(label);
    expect(render('dc-restricted')).not.toContain('Logical CPUs');
    expect(render('dc-capacity', true)).not.toContain('Resource history');
    expect(render('dc-offline')).toContain('only the nodes online now');
    expect(render('dc-offline')).not.toContain('Most RAM available');
  });
});

describe('Proxmox resource graphs', () => {
  it('breaks the line over explicit and omitted buckets and excludes both from averages', () => {
    const samples = [0, 1, 2, 6, 7].map((atMs, i) => ({
      atMs: atMs * 60_000, cpu: i === 1 ? null : i / 10, usedRam: null, ioWait: 0, received: 0, sent: 0,
    }));
    const cpu = resourceSeries(samples, 'cpu');
    expect(cpu.points.map((p) => p.v)).toEqual([0, null, 0.2, null, 0.3, 0.4]);
    expect(cpu.average).toBeCloseTo(0.225);
    expect(cpu.peak).toBe(0.4);
    expect(cpu.gaps).toBe(2);
    expect(resourceSeries(samples, 'usedRam').average).toBeNull();
    expect(resourceSeries(samples, 'ioWait').peak).toBe(0);
    expect(resourceSeries([], 'received').peak).toBeNull();
    expect(resourceAxis(0, true)).toBeGreaterThan(0);
    expect(resourceAxis(0.004, true)).toBe(0.005);
    expect(resourceAxis(0.99, true)).toBe(1);
    expect(resourceAxis(25 * gib, false)).toBeGreaterThanOrEqual(25 * gib);
  });

  it('keeps the same timeline when narrowing to a single host and exposes gaps in long ranges', () => {
    const dc = inventory();
    const pooled = mockProxmoxHistory(dc, null, 'month', true);
    const one = mockProxmoxHistory(dc, 'node-a', 'month', true);
    expect(pooled.map((s) => s.atMs)).toEqual(one.map((s) => s.atMs));
    expect(resourceSeries(pooled, 'usedRam').gaps).toBeGreaterThan(0);
    expect(present(resourceSeries(pooled, 'usedRam').peak)).toBeGreaterThan(present(resourceSeries(one, 'usedRam').peak));
  });
});
