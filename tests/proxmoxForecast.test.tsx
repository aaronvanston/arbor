import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourcePool } from '../src/components/compute/ResourcePool';
import { mockDatacenter, mockProxmoxHistory } from '../src/dev/mock/computeScenarios';
import { I18nProvider } from '../src/i18n';
import { periods } from '../src/services/proxmoxCapacity';
import { forecast } from '../src/services/proxmoxForecast';
import { itemAt, present } from './support/items';

const now = 1_800_000_000_000;
const inventory = () => present(itemAt(mockDatacenter('dc-capacity', now).datacenters, 0).inventory);
const series = () => mockProxmoxHistory(inventory(), null, 'hour', false).map((s, i) => ({
  ...s, cpu: 0.1 + Math.floor(i / 10) * 0.05, usedRam: 100 + Math.floor(i / 10) * 10,
}));

describe('Proxmox planning', () => {
  it('projects block peaks and tolerates an isolated spike without inventing a trend', () => {
    const points = series();
    itemAt(points, 22).cpu = 1;
    const next = present(forecast(points, 'hour', now));
    expect(next.cpuPeak).toBeCloseTo(0.4);
    expect(next.ramPeak).toBe(160);
    expect(next.horizon).toBe(600_000);
  });

  it('rejects gaps in either metric, partial periods, duplicated times and stale readings', () => {
    const points = series();
    expect(forecast(points.slice(4), 'hour', now)).toBeNull();
    expect(forecast(points, 'hour', now + 300_000)).toBeNull();
    expect(forecast([...points, itemAt(points, 59)], 'hour', now)).toBeNull();
    expect(forecast(mockProxmoxHistory(inventory(), null, 'hour', true), 'hour', now)).toBeNull();
    const sparse = points.map((s, i) => ({ ...s, usedRam: i < 3 ? null : s.usedRam }));
    expect(forecast(sparse, 'hour', now)).toBeNull();
  });

  it('predicts the next interval for all four time ranges', () => {
    for (const period of ['hour', 'day', 'week', 'month'] as const) {
      const points = mockProxmoxHistory(inventory(), null, period, false);
      expect(forecast(points, period, now)?.horizon).toBe(periods[period] / (period === 'week' ? 7 : 6));
    }
  });

  it('shows scoped savings with the pricing basis and suppresses stale totals and node views', () => {
    const dc = inventory();
    const render = (stale: boolean, node: string | null = null) => renderToStaticMarkup(
      <I18nProvider><ResourcePool dc={dc} node={node} stale={stale} onNode={() => {}} /></I18nProvider>,
    );
    expect(render(false)).toContain('cloud cost avoided');
    expect(render(false)).toContain('December 2026');
    expect(render(true)).not.toContain('cloud cost avoided');
    expect(render(false, 'node-b')).not.toContain('cloud cost avoided');
    present(dc.sandboxUsage).unmatched = 1;
    expect(render(false)).toContain('Excluded from pricing');
    dc.sandboxUsage = null;
    expect(render(false)).not.toContain('cloud cost avoided');
  });
});
