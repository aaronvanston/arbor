/**
 * The browser mock's answers for Compute: the cloud sandboxes of the providers the user connected. `?compute=` picks
 * a scenario (computeScenarios.ts), and `?computeconnect=refused|unreachable` has Connect fail that way; both are
 * listed at the top of mockTauri.ts. With no flag nothing is connected, unless a Connect in an earlier load left the
 * saved hint behind, which the real app's saved key would match.
 */
import { emit } from '@tauri-apps/api/event';
import type { ComputeCommands } from '../../native/compute';
import type { CommandError, ComputeProviderId, ComputeProviderSnapshot, ComputeSnapshot, ProxmoxDatacenter, ProxmoxMonitoring } from '../../native/types';
import { COMPUTE_HINT_KEY, COMPUTE_PROVIDER_IDS, COMPUTE_UPDATED_EVENT, parseComputeHint } from '../../services/computeHint';
import type { CommandAnswers } from './answers';
import { computeScenarioSnapshot, isComputeScenario, mockDatacenter, mockHistory, mockProxmoxHistory, mockProxmoxProvider, type ComputeScenario } from './computeScenarios';
import { mockLog, params } from './scenario';

const flag = params.get('compute');
/** The scenario the flag names, or null with none (or one the mock doesn't know). */
export const computeFlag: ComputeScenario | null = isComputeScenario(flag) ? flag : null;
const connectFlag = params.get('computeconnect');

/** The provider ids a `?compute=` scenario connects, for seeding the saved hint. */
export const computeFlagProviders = (scenario: ComputeScenario | null): ComputeProviderId[] => {
  if (!scenario || scenario === 'none') return [];
  if (scenario === 'proxmox' || scenario.startsWith('dc')) return ['proxmox'];
  if (scenario === 'both') return ['boat', 'proxmox'];
  return ['boat'];
};

const monitoring = new Map<string, ProxmoxMonitoring>();
let edited: ProxmoxDatacenter[] | undefined;
let sequence = 0;
let scenario: ComputeScenario | null = null;
/** Providers connected in this load; overrides the initial scenario once Connect or Disconnect is used. */
let connectedOverride: Set<ComputeProviderId> | null = null;
/** Changes made in this load on top of the scenario: sandboxes unlinked (`provider/sandboxId`). */
const unlinked = new Set<string>();

/** Read on first use, after installTauriMock has seeded the hint, so a hint left by an earlier Connect counts. */
function current(): ComputeScenario {
  if (scenario) return scenario;
  if (computeFlag) scenario = computeFlag;
  else {
    let hinted: ComputeProviderId[] = [];
    try {
      hinted = parseComputeHint(window.localStorage.getItem(COMPUTE_HINT_KEY));
    } catch {
      hinted = [];
    }
    scenario = hinted.length === 2 ? 'both' : hinted[0] === 'proxmox' ? 'proxmox' : hinted.length ? 'typical' : 'none';
  }
  return scenario;
}

function activeProviders(now: number): ComputeProviderSnapshot[] {
  const base = computeScenarioSnapshot(current(), now).providers;
  if (!connectedOverride) return base;
  const boat = base.find((entry) => entry.id === 'boat') ?? computeScenarioSnapshot('typical', now).providers[0];
  const proxmox = base.find((entry) => entry.id === 'proxmox') ?? mockProxmoxProvider(now);
  const byId: Partial<Record<ComputeProviderId, ComputeProviderSnapshot>> = { boat, proxmox };
  return COMPUTE_PROVIDER_IDS.filter((id) => connectedOverride?.has(id)).flatMap((id) => (byId[id] ? [byId[id]] : []));
}

// Like a native snapshot, a link event or a second get carries the same observation clock.
let observedAt = Date.now();
function monitoredInventory(provider: ProxmoxDatacenter, policy: ProxmoxMonitoring) {
  if (!policy.enabled) return null;
  const inventory = provider.inventory ?? mockDatacenter('dc', observedAt).datacenters[0]?.inventory ?? null;
  if (inventory) {
    inventory.dcId = provider.dcId;
    for (const guest of inventory.guests) {
      guest.target.dcId = provider.dcId;
      if (guest.role === 'service' && !policy.servicePools.includes('core')) {
        guest.role = 'otherPersistent';
        guest.points = [];
        guest.covered = null;
        guest.backup = null;
      } else if (guest.role === 'otherPersistent' && policy.servicePools.includes('web')) {
        guest.role = 'service';
        guest.covered = false;
      }
    }
  }
  return inventory;
}

function snapshot(): ComputeSnapshot {
  const now = observedAt;
  return {
    providers: activeProviders(now).map((provider) => ({
      ...provider,
      datacenters: (provider.id === 'proxmox' && edited ? edited : provider.datacenters).map((dc) => {
        const policy = monitoring.get(dc.dcId);
        return policy ? { ...dc, monitoring: policy, inventory: monitoredInventory(structuredClone(dc), policy) } : dc;
      }),
      sandboxes: provider.sandboxes.filter((s) => provider.id !== 'proxmox' || !edited || edited.some((dc) => s.id.startsWith(`pve:${dc.dcId}:`))).map((sandbox) => (unlinked.has(`${provider.id}/${sandbox.id}`) ? { ...sandbox, machine: null, session: null, linkedBy: null, linkProblem: 'notLinked', forgotten: null, forgottenHeld: false } : sandbox)),
    })),
  };
}

/** Sends the snapshot as Rust does after every round, and after connect, disconnect, link and unlink. */
const announce = () => void emit(COMPUTE_UPDATED_EVENT, snapshot());

let rounds: number | null = null;
/** A round a minute while something is connected, as Rust's, so "read 12s ago" moves on. None while nothing is. */
function followRounds() {
  const connected = connectedOverride ? connectedOverride.size > 0 : current() !== 'none';
  if (connected && rounds === null) rounds = window.setInterval(() => { observedAt = Date.now(); announce(); }, 60_000);
  if (!connected && rounds !== null) {
    window.clearInterval(rounds);
    rounds = null;
  }
}

function ensureOverride(): Set<ComputeProviderId> {
  if (!connectedOverride) {
    connectedOverride = new Set(computeFlagProviders(current()));
  }
  return connectedOverride;
}

export const computeAnswers: CommandAnswers<ComputeCommands> = {
  get_compute: () => {
    followRounds();
    return snapshot();
  },
  refresh_compute: () => {
    mockLog('refresh_compute', {});
    observedAt = Date.now();
    const next = snapshot();
    void emit(COMPUTE_UPDATED_EVENT, next);
    return next;
  },
  get_proxmox_history: ({ dcId, node, period }) => {
    const inventory = snapshot().providers.flatMap((p) => p.datacenters).find((d) => d.dcId === dcId)?.inventory;
    const flag = params.get('dchistory');
    if (!inventory || flag === 'failed') throw new Error('History unavailable');
    return flag === 'empty' ? [] : mockProxmoxHistory(inventory, node, period, flag === 'gaps');
  },
  get_compute_sandbox_history: ({ provider, sandboxId }) => {
    const sandbox = snapshot().providers.find((entry) => entry.id === provider)?.sandboxes.find((entry) => entry.id === sandboxId);
    return sandbox ? mockHistory(sandbox, Date.now()) : [];
  },
  connect_compute_provider: ({ provider, key }) => {
    // The key itself is never logged, here as in the app.
    mockLog('connect_compute_provider', { provider });
    if (connectFlag === 'refused' || !key.trim()) {
      const failure: CommandError = { kind: 'refused', message: 'The provider turned this key down.' };
      throw failure;
    }
    if (connectFlag === 'unreachable') {
      const failure: CommandError = { kind: 'unreachable', message: 'The provider didn’t answer.' };
      throw failure;
    }
    ensureOverride().add(provider);
    for (const entry of unlinked) {
      if (entry.startsWith(`${provider}/`)) unlinked.delete(entry);
    }
    followRounds();
    announce();
    return snapshot();
  },
  disconnect_compute_provider: ({ provider }) => {
    mockLog('disconnect_compute_provider', { provider });
    ensureOverride().delete(provider);
    followRounds();
    announce();
    return snapshot();
  },
  configure_proxmox: ({ change }) => {
    if (change.kind !== 'rename' && change.kind !== 'disconnect') {
      if (connectFlag === 'refused' || connectFlag === 'unreachable') throw { kind: connectFlag, message: 'Connection failed.' };
      if (connectFlag === 'duplicate') throw { kind: 'changed', message: 'This cluster is already connected.' };
      if (connectFlag === 'partial') throw { kind: 'failed', message: 'Partial visibility. Check token permissions.' };
    }
    // Start from the unfiltered inventory so a later pool selection can restore its services.
    edited ??= activeProviders(observedAt).find((p) => p.id === 'proxmox')?.datacenters ?? [];
    if (change.kind === 'add') {
      const dc = mockProxmoxProvider(observedAt).datacenters[0];
      if (dc) edited.push({ ...dc, name: change.name, dcId: edited.length ? `new-${++sequence}` : dc.dcId });
    } else {
      const dc = edited.find((d) => d.dcId === change.dcId);
      if (!dc) throw { kind: 'changed', message: 'Datacenter disconnected.' };
      if (change.kind === 'rename') dc.name = change.name;
      if (change.kind === 'alternate') {
        const id = `endpoint-${++sequence}`;
        dc.endpointIds.push(id);
        if (change.label) dc.endpointLabels[id] = change.label;
      }
      if (change.kind === 'replace') { dc.conflict = false; dc.status = 'ok'; }
      if (change.kind === 'check' && dc.inventory?.restricted) throw { kind: 'failed', message: 'Partial visibility. Check token permissions.' };
      if (change.kind === 'check' && dc.conflict) throw { kind: 'changed', message: 'Cluster ID changed.' };
      if (change.kind === 'disconnect') {
        if (change.endpointId) delete dc.endpointLabels[change.endpointId];
        dc.endpointIds = dc.endpointIds.filter((id) => change.endpointId && id !== change.endpointId);
        if (!dc.endpointIds.length) edited = edited.filter((d) => d !== dc);
        else dc.activeEndpoint = dc.endpointIds[0] ?? dc.activeEndpoint;
      }
    }
    if (edited.length) ensureOverride().add('proxmox'); else ensureOverride().delete('proxmox');
    followRounds();
    announce();
    return snapshot();
  },
  set_proxmox_monitoring: ({ dcId, policy }) => {
    if (params.get('dcerror') === 'save') throw { kind: 'failed' };
    monitoring.set(dcId, policy);
    announce();
    return snapshot();
  },
  open_proxmox_guest: ({ target }) => {
    if (params.get('dcerror') === 'open') throw { kind: 'failed' };
    mockLog('open_proxmox_guest', { target });
  },
  open_compute_sandbox: ({ provider, sandboxId }) => {
    mockLog('open_compute_sandbox', { provider, sandboxId });
  },
  link_compute_sandbox: ({ provider, sandboxId, machine, session }) => {
    mockLog('link_compute_sandbox', { provider, sandboxId, machine, session });
    unlinked.delete(`${provider}/${sandboxId}`);
    announce();
  },
  unlink_compute_sandbox: ({ provider, sandboxId }) => {
    mockLog('unlink_compute_sandbox', { provider, sandboxId });
    unlinked.add(`${provider}/${sandboxId}`);
    announce();
  },
};
