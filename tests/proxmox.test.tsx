import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { alertDestinationFocus, alertDestinationView } from '../src/alertNavigation';
import { SandboxView } from '../src/components/compute/SandboxView';
import DatacenterPage from '../src/components/compute/DatacenterPage';
import { Datacenter, Infrastructure } from '../src/components/compute/Datacenter';
import { MonitoringSettings } from '../src/components/compute/MonitoringSettings';
import { mockDatacenter, mockProxmoxProvider, type ComputeScenario } from '../src/dev/mock/computeScenarios';
import { I18nProvider, translate } from '../src/i18n';
import { computeView, infrastructureView } from '../src/navigation';
import type { ComputeProviderSnapshot, ProxmoxInventory } from '../src/native/types';
import { alertDestination, infrastructureFocus } from '../src/services/alertHistory';
import { providerTone } from '../src/services/computeGlance';
import { findSandbox, runningCount } from '../src/services/compute';
import { computeAlertNotification, nextComputeAlerts } from '../src/services/computeAlerts';
import { formatDateTime } from '../src/lib/format';
import { matchRunning, monitoringKey, monitoringOptions, setTarget, toggleItem, validMonitoring } from '../src/services/proxmoxSettings';
import { serviceId, staleBackup, storageId, templateParity, warmCapacity } from '../src/services/proxmox';
import { nextInfrastructure, type InfrastructureHistory } from '../src/services/proxmoxAlerts';
import { currentView, pushView, startHistory, stepHistory } from '../src/services/viewHistory';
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
    const dc = present(itemAt(provider.datacenters, 0).inventory);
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
    const policy = present(itemAt(mockProxmoxProvider(NOW).datacenters, 0).monitoring);
    const settings = (enabled: boolean) =>
      renderToStaticMarkup(
        <I18nProvider>
          <MonitoringSettings dcId="dc-a" policy={{ ...policy, enabled }} inventory={null} />
        </I18nProvider>,
      );
    expect(settings(false)).toContain('Monitor infrastructure');
    expect(settings(false)).not.toContain('Service pools');
    for (const id of ['monitor', 'service-pools', 'warm-targets', 'backup-exemptions'])
      expect(settings(true)).toContain(`data-setting-id="compute.${id}"`);
    const target = { environment: 'base', count: 2 };
    expect(validMonitoring({ ...policy, servicePools: ['core', 'web'], warmTargets: [target], backupExemptions: [201] })).toBe(true);
    expect(validMonitoring({ ...policy, servicePools: ['bad/pool'] })).toBe(false);
    expect(validMonitoring({ ...policy, warmTargets: [target, target] })).toBe(false);
    expect(validMonitoring({ ...policy, warmTargets: [{ ...target, count: 0 }] })).toBe(false);
    expect(validMonitoring({ ...policy, backupExemptions: [-2] })).toBe(false);
  });

  it('merges discovery with saved choices, excludes expired standbys and omits zero targets', () => {
    const { inventory, monitoring } = itemAt(mockDatacenter('dc-auditor', NOW).datacenters, 0);
    const dc = present(inventory);
    monitoring.servicePools.push('remote');
    monitoring.warmTargets.push({ environment: 'undeployed', count: 2 });
    itemAt(dc.guests, 2).expiresAtMs = dc.resourcesAtMs;
    itemAt(dc.guests, 3).power = 'stopped';
    const draft = { ...monitoring, servicePools: ['web'], warmTargets: setTarget(monitoring.warmTargets, 'base', 0) };
    const options = monitoringOptions(dc, monitoring, draft);
    expect(options.pools).toEqual(['core', 'remote', 'web']);
    expect(options.services.map((g) => g.name)).toEqual(['core-ops', 'cache']);
    expect(options.missing).toEqual([205]);
    expect(options.environments).toEqual([
      { environment: 'base', count: 0, running: 2 },
      { environment: 'undeployed', count: 2, running: 0 },
      { environment: 'web', count: 0, running: 0 },
    ]);
    expect(draft.warmTargets).toEqual([{ environment: 'undeployed', count: 2 }]);
    expect(matchRunning(options.environments)).toEqual([{ environment: 'base', count: 2 }, { environment: 'undeployed', count: 2 }]);
    expect(monitoringKey(draft)).not.toBe(monitoringKey(monitoring));
    expect(monitoringKey({
      ...monitoring,
      warmTargets: setTarget(draft.warmTargets, 'base', 4),
      backupExemptions: toggleItem(toggleItem(monitoring.backupExemptions, 202), 202),
    })).toBe(monitoringKey(monitoring));
    expect(monitoringOptions(null, monitoring, monitoring).missing).toEqual([202, 205]);
  });

  it('shows verified task time without a size and never judges archive age from auditor task scans', () => {
    const { inventory, monitoring } = itemAt(mockDatacenter('dc-auditor', NOW).datacenters, 0);
    const dc = present(inventory);
    const service = guest(dc);
    const evidence = present(service.backup);
    expect(evidence.archivesAtMs).toBeNull();
    expect(evidence.size).toBeNull();
    const html = renderToStaticMarkup(<I18nProvider>
      <Datacenter dc={dc} policy={monitoring} nowMs={NOW} stale={false} />
    </I18nProvider>);
    expect(html).toContain(`<div>${formatDateTime(present(evidence.lastAtMs))}</div></td>`);
    expect(html).not.toContain('Backup overdue');
    expect(staleBackup(service)).toBeNull();
    for (const lastAtMs of [null, NOW - 72 * 60 * minute]) {
      const engine = monitor('dc-auditor', (d) => {
        const backup = present(guest(d).backup);
        backup.lastAtMs = lastAtMs;
        backup.expectedAtMs = NOW - 24 * 60 * minute;
      });
      expect(engine.read(0)).toEqual([]);
      expect(engine.read(10)).toEqual([]);
      expect(engine.read(20)).toEqual([]);
      expect(engine.open()).toEqual([]);
    }
    const failed = monitor('dc-auditor', (d) => { present(guest(d).backup).failedAtMs = NOW - minute; });
    failed.read(0);
    expect(failed.read(10)).toEqual(['backupFailed:warning']);
  });

  it('shows the DC without sandbox columns or actions and never counts guests as sandboxes', () => {
    const render = (scenario: ComputeScenario) => {
      const provider = mockDatacenter(scenario, NOW);
      expect(runningCount(provider)).toBe(runningCount(mockProxmoxProvider(NOW)));
      return renderToStaticMarkup(
        <I18nProvider>
          <Datacenter
            dc={present(itemAt(provider.datacenters, 0).inventory)}
            policy={present(itemAt(provider.datacenters, 0).monitoring)}
            stale={false}
            nowMs={NOW}
          />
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
          dc={present(itemAt(provider.datacenters, 0).inventory)}
          policy={present(itemAt(provider.datacenters, 0).monitoring)}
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
    const dc = present(itemAt(provider.datacenters, 0).inventory);
    const policy = present(itemAt(provider.datacenters, 0).monitoring);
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
        itemAt(provider.datacenters, 0).status = 'unreachable';
      }).through(6),
    ).toEqual(['endpoint:warning']);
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
        itemAt(p.datacenters, 0).monitoring.backupExemptions = [201];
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
    expect(alertDestinationView(destination)).toEqual(infrastructureView(present(message.subject?.infrastructure)));
    expect(alertDestinationFocus(destination).focus?.id).toBe(infrastructureFocus(present(message.subject?.infrastructure)));
    expect(nextComputeAlerts(incident.alerted, snapshot(NOW), NOW).alert).toEqual([]);
    expect(nextComputeAlerts(incident.alerted, { providers: [mockProxmoxProvider(NOW)] }, NOW).alerted).not.toContain(
      incident.alerted.find((k) => k.includes('infrastructure')),
    );
  });
});

describe('Datacenters and evidence', () => {
  it('keeps each endpoint failure distinct even with no fresh inventory during backoff', () => {
    const outage = monitor('dc-stale');
    for (const minute of [0, 1, 3]) expect(outage.read(minute)).toEqual([]);
    expect(outage.read(7)).toEqual(['endpoint:warning']);
    expect(outage.read(15)).toEqual([]);
    const provider = mockDatacenter('dc-multi', NOW);
    for (const dc of provider.datacenters) dc.status = 'refused';
    const first = nextComputeAlerts([], { providers: [provider] }, NOW);
    const keyAlerts = first.alert.filter((p) => p.kind === 'key');
    expect(keyAlerts).toHaveLength(2);
    expect(new Set(keyAlerts.map((p) => computeAlertNotification(p, translate, NOW).topic)).size).toBe(2);
  });

  it('keeps duplicate VMIDs independent, and carries only the unreachable DC’s unresolved issues', () => {
    const snapshot = (now: number) => {
      const pve = mockDatacenter('dc-multi', now);
      const first = itemAt(pve.datacenters, 0);
      first.status = 'unreachable';
      const west = present(itemAt(pve.datacenters, 1).inventory);
      guest(west).power = 'stopped';
      return { providers: [pve] };
    };
    const initial = snapshot(NOW);
    const a = present(findSandbox(initial, 'proxmox', 'pve:dc-a:500'));
    const b = present(findSandbox(initial, 'proxmox', 'pve:dc-b:500'));
    expect(a.name).not.toBe(b.name);
    expect(findSandbox(initial, 'proxmox', 'pve:500')).toBeUndefined();
    expect(findSandbox({ providers: [mockProxmoxProvider(NOW)] }, 'proxmox', 'pve:500')?.id).toBe(a.id);
    const previous = 'proxmox:infrastructure:dc-a:storage:shared/vault:space:warning';
    let history: InfrastructureHistory = new Map();
    let keys = [previous];
    for (let i = 0; i <= 3; i++) {
      const now = NOW + i * minute;
      const next = nextInfrastructure(history, keys, snapshot(now), now);
      history = next.history;
      keys = [...next.open];
      expect(next.alert.map((p) => p.resource.dcId)).toEqual(i === 3 ? ['dc-b'] : []);
    }
    expect(keys).toContain(previous);
    expect(keys).toHaveLength(2);
    expect(providerTone(itemAt(initial.providers, 0), NOW)).toBe('error');
  });

  it('judges failures and stale archives only on distinct observations, with exemptions and unknowns', () => {
    for (const [scenario, expected, gap] of [
      ['dc-failed-backup', 'backupFailed:warning', 10],
      ['dc-stale-backup', 'backupStale:critical', 50],
    ] as const) {
      const engine = monitor(scenario, (dc) => {
        if (scenario === 'dc-failed-backup') present(guest(dc).backup).failedAtMs = NOW - 2 * minute;
      });
      expect(engine.read(0)).toEqual([]);
      expect(engine.read(0)).toEqual([]);
      expect(engine.read(gap)).toEqual([expected]);
      expect(engine.read(gap + 1)).toEqual([]);
      if (scenario === 'dc-failed-backup') {
        const nextRun = (dc: ProxmoxInventory) => {
          present(guest(dc).backup).failedAtMs = NOW + 15 * minute;
        };
        expect(engine.read(20, nextRun)).toEqual([]);
        expect(engine.read(30, nextRun)).toEqual(['backupFailed:warning']);
      }
      expect(
        monitor(scenario, (_, p) => {
          itemAt(p.datacenters, 0).monitoring.backupExemptions = [201];
        }).through(5),
      ).toEqual([]);
    }
    expect(
      monitor('dc-stale-backup', (dc) => {
        nas(dc).active = false;
      }).through(2),
    ).toEqual([]);
    const dc = present(itemAt(mockDatacenter('dc', NOW).datacenters, 0).inventory);
    const g = guest(dc);
    const evidence = present(g.backup);
    const at = present(evidence.archivesAtMs);
    evidence.lastAtMs = at - 36 * 60 * minute;
    expect(staleBackup(g)).toBe('warning');
    evidence.daily = false;
    expect(staleBackup(g)).toBeNull();
    evidence.expectedAtMs = at - 5 * 60 * minute;
    expect(staleBackup(g)).toBe(false);
    evidence.expectedAtMs = at - 7 * 60 * minute;
    expect(staleBackup(g)).toBe('warning');
    evidence.archivesAtMs = null;
    expect(staleBackup(g)).toBeNull();
    expect(
      monitor('dc-stale-backup', (d) => {
        d.backupsAtMs = null;
      }).through(2),
    ).toEqual([]);
  });

  it('uses registration and the missed run when a complete scan finds no retained archives', () => {
    const provider = mockDatacenter('dc-no-archives', NOW);
    const { inventory, monitoring } = itemAt(provider.datacenters, 0);
    const dc = present(inventory);
    const g = guest(dc);
    const evidence = present(g.backup);
    const at = present(evidence.archivesAtMs);
    const hour = 60 * minute;
    const render = () => renderToStaticMarkup(
      <I18nProvider>
        <Datacenter dc={dc} policy={monitoring} stale={false} nowMs={NOW} />
      </I18nProvider>,
    );
    expect(evidence.lastAtMs).toBeNull();
    g.target.rtime = at - 2 * hour;
    expect(staleBackup(g)).toBe(false);
    expect(render()).not.toContain('Backup overdue');
    g.target.rtime = at - 36 * hour;
    expect(staleBackup(g)).toBe('warning');
    expect(render()).toContain('text-warning-foreground">Backup overdue');
    g.target.rtime = at - 60 * hour;
    evidence.expectedAtMs = at - 6 * hour;
    expect(staleBackup(g)).toBe('critical');
    expect(render()).toContain('text-error-foreground">Backup overdue');
    evidence.daily = false;
    expect(staleBackup(g)).toBe('warning');
    evidence.expectedAtMs += 1;
    expect(staleBackup(g)).toBe(false);
    evidence.expectedAtMs = null;
    expect(staleBackup(g)).toBeNull();
    evidence.daily = true;
    evidence.archivesAtMs = null;
    expect(staleBackup(g)).toBeNull();
    expect(monitor('dc-no-archives').through(1)).toEqual(['backupStale:critical']);
  });

  it('clears an aged-out failed run only after two distinct, complete task scans', () => {
    const engine = monitor('dc');
    const failed = (dc: ProxmoxInventory) => {
      present(guest(dc).backup).failedAtMs = NOW - 2 * minute;
    };
    engine.read(0, failed);
    expect(engine.read(10, failed)).toEqual(['backupFailed:warning']);
    const later = 3 * 24 * 60;
    engine.read(later, (dc) => {
      present(guest(dc).backup).tasksAtMs = null;
    });
    expect(engine.open()).toHaveLength(1);
    engine.read(later + 10);
    engine.read(later + 10);
    expect(engine.open()).toHaveLength(1);
    engine.read(later + 20);
    expect(engine.open()).toHaveLength(0);
  });

  it('compares environment + guest kind, not VMIDs, with rollout grace and shared availability', () => {
    const dc = present(itemAt(mockDatacenter('dc-parity', NOW).datacenters, 0).inventory);
    const statuses = () => itemAt(templateParity(dc), 0).nodes.map((n) => n.status);
    expect(statuses()).toEqual(['current', 'different']);
    const first = present(dc.guests.find((g) => g.target.vmid === 9100));
    const second = present(dc.guests.find((g) => g.target.vmid === 9200));
    second.commit = first.commit;
    expect(statuses()).toEqual(['current', 'current']);
    second.builtAtMs = NOW - 32 * 24 * 60 * minute;
    expect(statuses()).toEqual(['current', 'stale']);
    second.target.kind = 'qemu';
    expect(statuses()).toEqual(['current', 'missing']);
    first.templateStore = nas(dc).name;
    nas(dc).nodes.push('node-b');
    expect(statuses()).toEqual(['current', 'current']);
    first.builtAtMs = NOW - 60 * minute;
    expect(statuses()).toEqual(['unknown', 'unknown']);
    itemAt(dc.nodes, 1).online = false;
    expect(statuses()).toHaveLength(1);
    const start = nextInfrastructure(new Map(), [], { providers: [mockDatacenter('dc-parity', NOW)] }, NOW);
    const later = NOW + 30 * minute;
    const secondRead = nextInfrastructure(start.history, [], { providers: [mockDatacenter('dc-parity', later)] }, later);
    expect(computeAlertNotification(itemAt(secondRead.alert, 0), translate, later)).toMatchObject({
      topic: 'parity',
      quiet: true,
      urgent: false,
    });
  });

  it('routes each infrastructure subject through flat, reversible view params and scopes the detail', () => {
    const provider = mockDatacenter('dc-multi', NOW);
    const dc = present(itemAt(provider.datacenters, 1).inventory);
    const subjects = [
      { kind: 'dc', id: dc.dcId },
      { kind: 'node', id: 'node-a' },
      { kind: 'service', id: serviceId(guest(dc)) },
      { kind: 'storage', id: storageId(nas(dc)) },
      { kind: 'warm', id: 'base' },
      { kind: 'template', id: 'lxc/base' },
    ] as const;
    for (const target of subjects) {
      const resource = { ...target, dcId: dc.dcId };
      const destination = present(alertDestination({ kind: 'computeInfrastructure', subject: { infrastructure: resource } }));
      const view = infrastructureView(resource);
      expect(alertDestinationView(destination)).toEqual(view);
      const history = pushView(pushView(startHistory(computeView('proxmox')), view), infrastructureView({ ...resource }));
      expect(history.entries).toHaveLength(2);
      expect(currentView(stepHistory(history, -1, () => true))).toEqual(computeView('proxmox'));
      const html = renderToStaticMarkup(
        <I18nProvider>
          <DatacenterPage
            provider={provider}
            nowMs={NOW}
            resource={resource}
            home={null}
            actions={null}
            onNavigate={() => {}}
            sandboxes={(scope) => scope.sandboxes.map((s) => s.id).join()}
          />
        </I18nProvider>,
      );
      expect(html).toContain('Meadow');
      expect(html).not.toContain('pve:dc-a:');
      if (target.kind === 'service') {
        expect(html).toContain('Last backup');
        expect(html).toContain('Starts on boot');
        expect(html).not.toContain('VM 202');
      }
      if (target.kind === 'warm') expect(html).toContain('Template builds by node');
    }
  });
});
