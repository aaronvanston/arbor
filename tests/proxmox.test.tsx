import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { alertDestinationFocus, alertDestinationView } from '../src/alertNavigation';
import { SandboxView } from '../src/components/compute/SandboxView';
import { Datacenter, Infrastructure } from '../src/components/compute/Datacenter';
import { MonitoringSettings } from '../src/components/compute/MonitoringSettings';
import { mockDatacenter, mockProxmoxProvider, type ComputeScenario } from '../src/dev/mock/computeScenarios';
import { I18nProvider, translate } from '../src/i18n';
import { computeView } from '../src/navigation';
import type { ComputeProviderSnapshot, ProxmoxInventory } from '../src/native/types';
import { alertDestination, infrastructureFocus } from '../src/services/alertHistory';
import { runningCount } from '../src/services/compute';
import { computeAlertNotification, nextComputeAlerts } from '../src/services/computeAlerts';
import { monitoringDraft, warmCapacity } from '../src/services/proxmox';
import { nextInfrastructure, type InfrastructureHistory } from '../src/services/proxmoxAlerts';
import { itemAt, present } from './support/items';

const NOW = Date.parse('2026-11-17T15:52:00Z');
const minute = 60_000;
const guest = (dc: ProxmoxInventory) => itemAt(dc.guests, 0);
const store = (dc: ProxmoxInventory) => itemAt(dc.storage, 0);
const nas = (dc: ProxmoxInventory) => itemAt(dc.storage, 1);

function monitor(scenario: ComputeScenario, mutate?: (dc: ProxmoxInventory, provider: ComputeProviderSnapshot) => void) {
  let history: InfrastructureHistory = new Map();
  let keys: string[] = [];
  const read = (index: number, change?: (dc: ProxmoxInventory, provider: ComputeProviderSnapshot) => void) => {
    const now = NOW + index * minute;
    const provider = mockDatacenter(scenario, now);
    const dc = present(provider.inventory);
    mutate?.(dc, provider);
    change?.(dc, provider);
    const result = nextInfrastructure(history, keys, { providers: [provider] }, now);
    history = result.history;
    keys = [...result.open];
    return result.alert.map((problem) => `${problem.condition}:${problem.level}`);
  };
  return {
    read,
    open: () => keys,
    through: (last: number, from = 0) => Array.from({ length: last - from + 1 }, (_, i) => read(i + from)).flat(),
  };
}

describe('Proxmox monitoring', () => {
  it('keeps the connection opt-in, and validates pools, distinct warm targets and exempt guest IDs', () => {
    const policy = present(mockProxmoxProvider(NOW).monitoring);
    const settings = (enabled: boolean) =>
      renderToStaticMarkup(
        <I18nProvider>
          <MonitoringSettings policy={{ ...policy, enabled }} restricted={false} />
        </I18nProvider>,
      );
    expect(settings(false)).toContain('Monitor infrastructure');
    expect(settings(false)).not.toContain('Service pools');
    for (const id of ['monitor', 'service-pools', 'warm-targets', 'backup-exemptions'])
      expect(settings(true)).toContain(`data-setting-id="compute.${id}"`);
    const target = { environment: 'base', count: 2 };
    expect(monitoringDraft(' core, core, web ', [target], '200, 201')).toEqual({
      enabled: true,
      servicePools: ['core', 'web'],
      warmTargets: [target],
      backupExemptions: [200, 201],
    });
    expect(monitoringDraft('bad/pool', [], '')).toBeNull();
    expect(monitoringDraft('', [target, target], '')).toBeNull();
    expect(monitoringDraft('', [{ ...target, count: 0 }], '')).toBeNull();
    expect(monitoringDraft('', [], '-2')).toBeNull();
  });

  it('shows the DC without sandbox columns or actions and never counts guests as sandboxes', () => {
    const render = (scenario: ComputeScenario) => {
      const provider = mockDatacenter(scenario, NOW);
      expect(runningCount(provider)).toBe(runningCount(mockProxmoxProvider(NOW)));
      return renderToStaticMarkup(
        <I18nProvider>
          <Datacenter dc={present(provider.inventory)} policy={present(provider.monitoring)} stale={false} nowMs={NOW} />
        </I18nProvider>,
      );
    };
    const html = render('dc');
    for (const text of [
      'Standalone',
      'Long-running services',
      'Running',
      'CT 201',
      'VM 202',
      'Open in Proxmox',
      'RAM available',
      'RAM allocated',
      'Thin data',
      'Thin metadata',
      'Build unknown',
      'eda711f',
      '4/4 running',
    ])
      expect(html).toContain(text);
    for (const text of ['Quorum', 'Healthy', 'Started by', 'Stops in', 'Plan hours', 'Run backup', 'Terminal'])
      expect(html).not.toContain(text);
    expect(render('dc-warm')).toContain('1/4 running · 3 stopped');
    expect(render('dc-stopped')).toContain('Stopped');
    expect(render('dc-backup')).toContain('Not covered');
    expect(render('dc-quorum')).toContain('Quorum lost');
    expect(render('dc-restricted')).toContain('Unclassified');
    expect(render('dc-empty')).toContain('No services visible');
    expect(render('dc-thin')).toContain('aria-valuenow="91"');
  });

  it('keeps the cross-provider summary compact and never presents a missing lease as disabled', () => {
    const provider = mockDatacenter('dc-restricted', NOW);
    const summary = renderToStaticMarkup(
      <I18nProvider>
        <Infrastructure
          dc={present(provider.inventory)}
          policy={present(provider.monitoring)}
          stale={false}
          nowMs={NOW}
          open={() => {}}
        />
      </I18nProvider>,
    );
    expect(summary).toContain('Limited visibility');
    expect(summary).toContain('Warm capacity unknown');
    expect(summary).not.toContain('Long-running services');
    const detail = renderToStaticMarkup(
      <I18nProvider>
        <SandboxView provider="proxmox" sandbox={itemAt(provider.sandboxes, 0)} nowMs={NOW} onNavigate={() => {}} />
      </I18nProvider>,
    );
    expect(detail).toContain('Couldn’t read the auto-stop setting.');
    expect(detail).not.toContain('No auto-stop');
    expect(nextComputeAlerts([], { providers: [provider] }, NOW).alert).toEqual([]);
  });

  it('does not substitute excess warm capacity for the wrong environment or rely on expiry as a classifier', () => {
    const provider = mockDatacenter('dc', NOW);
    const dc = present(provider.inventory);
    const policy = present(provider.monitoring);
    policy.warmTargets = [
      { environment: 'base', count: 2 },
      { environment: 'worker', count: 2 },
    ];
    expect(warmCapacity(dc, policy).running).toBe(2);
    policy.warmTargets = [];
    present(dc.guests.find((g) => g.role === 'warmStandby')).expiresAtMs = NOW - minute;
    expect(warmCapacity(dc, policy)).toMatchObject({ running: 3, degraded: false });
  });
});

describe('Proxmox incidents use source timestamps', () => {
  it('requires three minutes stopped with on-boot intent and a reachable parent, not link events', () => {
    const engine = monitor('dc-stopped');
    for (let i = 0; i < 8; ++i) expect(engine.read(0)).toEqual([]);
    expect(engine.through(2, 1)).toEqual([]);
    expect(engine.read(3)).toEqual(['stopped:critical']);
    expect(
      engine.read(4, (dc) => {
        itemAt(dc.nodes, 0).online = false;
      }),
    ).toEqual([]);
    expect(engine.open()).toHaveLength(1);
    expect(engine.through(10, 5)).toEqual([]);
    expect(
      monitor('dc-stopped', (dc) => {
        guest(dc).onboot = null;
      }).through(6),
    ).toEqual([]);
    expect(
      monitor('dc-stopped', (dc) => {
        itemAt(dc.nodes, 0).online = false;
      }).through(6),
    ).toEqual([]);
    expect(
      monitor('dc-stopped', (_, provider) => {
        provider.status = 'unreachable';
      }).through(6),
    ).toEqual([]);
    const gap = monitor('dc-stopped');
    expect(gap.read(0)).toEqual([]);
    expect(gap.read(12)).toEqual([]);
  });

  it('escalates sustained pressure, holds through noise and needs two good distinct reads below 80%', () => {
    let share = 0.85;
    const engine = monitor('dc', (dc) => {
      guest(dc).usedRam = share * present(guest(dc).allocatedRam);
    });
    expect(engine.through(14)).toEqual([]);
    expect(engine.read(15)).toEqual(['memory:warning']);
    share = 0.95;
    expect(engine.through(25, 16)).toEqual([]);
    expect(engine.read(26)).toEqual(['memory:critical']);
    share = 0.81;
    expect(engine.through(29, 27)).toEqual([]);
    share = 0.79;
    engine.read(30);
    engine.read(30);
    expect(engine.open()).toHaveLength(1);
    engine.read(31);
    expect(engine.open()).toHaveLength(0);
    share = 0.96;
    expect(engine.through(42, 32)).toEqual(['memory:critical']);
  });

  it('holds independent thin data and metadata incidents across failed enrichments without repeating cached evidence', () => {
    const engine = monitor('dc', (dc) => {
      store(dc).data = 0.8;
      store(dc).metadata = 0.7;
    });
    engine.read(0);
    for (let i = 1; i < 5; ++i)
      expect(
        engine.read(i, (dc) => {
          store(dc).thinAtMs = NOW - 15_000;
        }),
      ).toEqual([]);
    expect(engine.read(5)).toEqual([]);
    expect(engine.read(10)).toEqual(['data:warning', 'metadata:warning']);
    const critical = (dc: ProxmoxInventory) => {
      store(dc).metadata = 0.85;
      store(dc).data = 0.9;
    };
    expect(engine.read(15, critical)).toEqual([]);
    expect(engine.read(20, critical)).toEqual([]);
    expect(engine.read(25, critical)).toEqual(['data:critical', 'metadata:critical']);
    engine.read(30, (dc) => {
      store(dc).thinAtMs = null;
    });
    expect(engine.open()).toHaveLength(2);
    expect(engine.read(35)).toEqual([]);
  });

  it('needs ten minutes of distinct thin-pool observations even when the first reading is critical', () => {
    const engine = monitor('dc-thin', (dc) => {
      store(dc).data = 0.9;
    });
    expect(engine.read(0)).toEqual([]);
    expect(engine.read(5)).toEqual([]);
    expect(
      engine.read(10, (dc) => {
        store(dc).thinAtMs = dc.resourcesAtMs - 5 * minute;
      }),
    ).toEqual([]);
    expect(engine.read(10)).toEqual(['data:critical', 'metadata:critical']);
  });

  it('needs ten minutes of low shared storage space at either severity, not just fresh status checks', () => {
    for (const [free, level] of [
      [0.14, 'warning'],
      [0.07, 'critical'],
    ] as const) {
      const engine = monitor('dc', (dc) => {
        nas(dc).available = present(nas(dc).total) * free;
      });
      expect(engine.read(0)).toEqual([]);
      expect(engine.read(9)).toEqual([]);
      expect(
        engine.read(10, (dc) => {
          nas(dc).spaceAtMs = dc.resourcesAtMs - minute;
        }),
      ).toEqual([]);
      expect(engine.read(10)).toEqual([`space:${level}`]);
    }
  });

  it('checks shared storage, warm targets, backup exemptions and explicit clustered quorum', () => {
    expect(monitor('dc-nas').through(10)).toEqual(['unavailable:critical']);
    expect(monitor('dc-warm').through(5)).toEqual(['warm:warning']);
    expect(
      monitor('dc-warm', (dc) => {
        dc.restricted = true;
      }).through(10),
    ).toEqual([]);
    const backup = monitor('dc-backup');
    backup.read(0);
    expect(
      backup.read(5, (dc) => {
        dc.backupsAtMs = NOW - 15_000;
      }),
    ).toEqual([]);
    expect(backup.read(20)).toEqual(['backup:warning']);
    expect(
      monitor('dc-backup', (_, p) => {
        present(p.monitoring).backupExemptions = [201];
      }).through(25),
    ).toEqual([]);
    const cluster = monitor('dc-quorum');
    expect(cluster.read(0)).toEqual([]);
    expect(cluster.read(0)).toEqual([]);
    expect(cluster.read(1)).toEqual(['quorum:critical']);
    expect(
      monitor('dc-quorum', (dc) => {
        dc.clustered = false;
      }).through(3),
    ).toEqual([]);
    expect(
      monitor('dc', (dc) => {
        dc.statusAtMs = null;
      }).through(10),
    ).toEqual([]);
  });

  it('uses the storage clock for recovery, and retires replaced service incarnations', () => {
    const space = monitor('dc');
    const full = (dc: ProxmoxInventory) => {
      nas(dc).available = 0;
    };
    space.read(-10, full);
    expect(space.read(0, full)).toEqual(['space:critical']);
    space.read(1);
    space.read(2, (dc) => {
      nas(dc).spaceAtMs = NOW + minute - 15_000;
    });
    expect(space.open()).toHaveLength(1);
    space.read(3);
    expect(space.open()).toHaveLength(0);
    const service = monitor('dc-stopped');
    service.through(3);
    expect(service.open()).toHaveLength(1);
    service.read(4, (dc) => {
      dc.restricted = true;
      dc.guests = [];
    });
    expect(service.open()).toHaveLength(1);
    service.read(5, (dc) => {
      guest(dc).target.rtime = NOW;
    });
    expect(service.open()).toHaveLength(0);
  });

  it('keeps backup warnings quiet and ignores evidence collected before the wake grace period', () => {
    const first = nextComputeAlerts([], { providers: [mockDatacenter('dc-backup', NOW)] }, NOW);
    const later = NOW + 20 * minute;
    const second = nextComputeAlerts(first.alerted, { providers: [mockDatacenter('dc-backup', later)] }, later, first.history);
    const problem = present(second.alert.find((p) => p.kind === 'infrastructure'));
    expect(computeAlertNotification(problem, translate, later)).toMatchObject({ quiet: true, urgent: false, topic: 'backup' });
    const muted = nextInfrastructure(new Map(), [], { providers: [mockDatacenter('dc-thin', later)] }, later, later);
    expect(muted.alert).toEqual([]);
    expect(muted.history.size).toBe(0);
  });

  it('routes a typed resource to the Proxmox page, folds across restarts and carries no provider payload', () => {
    const snapshot = (at: number) => ({ providers: [mockDatacenter('dc-thin', at)] });
    const start = nextComputeAlerts([], snapshot(NOW - 10 * minute), NOW - 10 * minute);
    const mid = nextComputeAlerts(start.alerted, snapshot(NOW - 5 * minute), NOW - 5 * minute, start.history);
    const incident = nextComputeAlerts(mid.alerted, snapshot(NOW), NOW, mid.history);
    const problem = present(incident.alert.find((p) => p.kind === 'infrastructure'));
    const message = computeAlertNotification(problem, translate, NOW);
    expect(message.kind).toBe('computeInfrastructure');
    expect(message.urgent).toBe(true);
    expect(JSON.stringify(message)).not.toMatch(/description|ipconfig|token|SECRET|tags|notes|points/i);
    const destination = present(alertDestination(message));
    expect(alertDestinationView(destination)).toEqual(computeView('proxmox'));
    expect(alertDestinationFocus(destination).focus?.id).toBe(infrastructureFocus(present(message.subject?.infrastructure)));
    expect(nextComputeAlerts(incident.alerted, snapshot(NOW), NOW).alert).toEqual([]);
    expect(nextComputeAlerts(incident.alerted, { providers: [mockProxmoxProvider(NOW)] }, NOW).alerted).not.toContain(
      incident.alerted.find((k) => k.includes('infrastructure')),
    );
  });
});
