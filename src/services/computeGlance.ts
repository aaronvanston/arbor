import { infrastructureIssue, type InfrastructureIssue } from './proxmox';
import type { MessageKey, MessageVariables } from '../i18n/resources';
import { formatNumber } from '../lib/format';
import type { ComputeProviderId, ComputeProviderSnapshot, ComputeSandbox, ComputeStartBlock } from '../native/types';
import { subscribeQuotaClock } from './quotaTime';
import {
  computeTotals, currentCompute, isActiveSandbox, providerStale, runningCount, sandboxFlags, sandboxTone,
  START_BLOCK_LABEL, startsBlockedNow, subscribeCompute, type ComputeState, type SandboxFlag,
} from './compute';

type Translate = (key: MessageKey, variables?: MessageVariables) => string;

/** A provider's own trouble, the kind that's about every sandbox of it at once; the most pressing when there are two. */
export type GlanceTrouble =
  | InfrastructureIssue
  | { kind: 'keyRefused' | 'unreachable' | 'rateLimited' }
  | { kind: 'startsBlocked'; block: ComputeStartBlock | null };

/**
 * What a provider's line in the sidebar draws, and no more, so a round that changed none of it leaves the line as it
 * was: its sandboxes pooled into what's running, how many of the user's own want a look, and its own trouble.
 */
export type GlanceCompute = {
  provider: ComputeProviderId;
  /** Every running sandbox, teammates' included, as the tree's leaf and Home count them. */
  running: number;
  vcpus: number;
  /** The user's own running sandboxes in error or wanting a look. A teammate's is theirs to look after. */
  look: number;
  /** The same as the provider's dot in the tree. */
  tone: ReturnType<typeof providerTone>;
  trouble: GlanceTrouble | null;
  /** Its figures are an earlier read's. */
  stale: boolean;
  /** It has never answered, so there are no figures yet rather than old ones. */
  neverRead: boolean;
};

/** Whether one of the user's own running sandboxes is in error or wants a look. */
export const wantsLook = (sandbox: ComputeSandbox) => {
  if (!sandbox.mine || !isActiveSandbox(sandbox)) return false;
  const tone = sandboxTone(sandbox);
  return tone === 'error' || tone === 'warning';
};

function trouble(provider: ComputeProviderSnapshot, nowMs: number): GlanceTrouble | null {
  if (provider.status === 'refused') return { kind: 'keyRefused' };
  if (startsBlockedNow(provider, nowMs)) return { kind: 'startsBlocked', block: provider.startBlock };
  if (provider.status === 'unreachable') return { kind: 'unreachable' };
  if (provider.status === 'rateLimited') return { kind: 'rateLimited' };
  return null;
}

/** A line per connected provider, in the order the snapshot lists them. */
export const glanceCompute = (providers: readonly ComputeProviderSnapshot[], nowMs: number): GlanceCompute[] =>
  providers.map((provider) => {
    const totals = computeTotals(provider.sandboxes);
    const issue = infrastructureIssue(provider) ?? null;
    return {
      provider: provider.id,
      running: totals.running,
      vcpus: totals.vcpus,
      look: provider.sandboxes.filter(wantsLook).length,
      tone: providerTone(provider, nowMs, issue),
      trouble: issue ?? trouble(provider, nowMs),
      stale: providerStale(provider, nowMs),
      neverRead: provider.checkedAtMs === null,
    };
  });

/** What's running, as the line writes it: "6 running · 36 vCPU", or that nothing is. */
export const glanceRunningText = (line: Pick<GlanceCompute, 'running' | 'vcpus'>, t: Translate) =>
  (line.running ? t('glance.compute.running', { running: formatNumber(line.running), vcpus: formatNumber(line.vcpus) }) : t('compute.home.nothingRunning'));

/** A provider's trouble in a few words, as Home's line says it. */
export function glanceTroubleText(found: GlanceTrouble, provider: string, t: Translate): string {
  switch (found.kind) {
    case 'infrastructure': return t('compute.dc.attentionLine', { name: found.name });
    case 'keyRefused': return t('compute.home.line.keyRefused', { provider });
    case 'startsBlocked': return t('compute.startsBlocked', { reason: t(START_BLOCK_LABEL[found.block ?? 'other']) });
    case 'unreachable': return t('compute.home.line.unreachable', { provider });
    case 'rateLimited': return t('compute.home.line.rateLimited', { provider });
  }
}

/** How many of the user's sandboxes carry each thing the line's marker counts, for the card to spell out. */
export type LookCounts = { error: number; cpuAtLimit: number; degraded: number; forgotten: number };

export function lookCounts(sandboxes: readonly ComputeSandbox[]): LookCounts {
  const counts: LookCounts = { error: 0, cpuAtLimit: 0, degraded: 0, forgotten: 0 };
  for (const sandbox of sandboxes) {
    if (!sandbox.mine) continue;
    for (const flag of sandboxFlags(sandbox)) {
      if (flag === 'error' || flag === 'cpuAtLimit' || flag === 'degraded' || flag === 'forgotten') counts[flag] += 1;
    }
  }
  return counts;
}

/**
 * A line in words, for a screen reader: the provider, what's running, how many want a look, its trouble, and that the
 * figures are an earlier read's when they are, or that it hasn't been read yet.
 */
export function glanceComputeLabel(line: GlanceCompute, provider: string, t: Translate): string {
  const parts = [
    glanceRunningText(line, t),
    line.look ? t(line.look === 1 ? 'glance.compute.look.one' : 'glance.compute.look.other', { count: formatNumber(line.look) }) : '',
    line.trouble ? glanceTroubleText(line.trouble, provider, t) : '',
    line.stale ? t(line.neverRead ? 'compute.notReadYet' : 'glance.compute.stale') : '',
  ].filter(Boolean);
  return t('glance.compute.aria', { provider, details: parts.join('. ') });
}

/** Flags that say what a sandbox is doing, not that it wants a look. */
const PASSING_FLAGS: ReadonlySet<SandboxFlag> = new Set<SandboxFlag>(['starting', 'stopping']);

/** The flag that stops work in a sandbox now: red on its row, so red wherever it's counted. */
const URGENT_FLAG: SandboxFlag = 'error';

/**
 * A provider's leaf dot in the sidebar: error for a refused key, blocked starts or a sandbox of one's own in error,
 * warning while it isn't answering or one wants a look, success with something running, muted with
 * nothing. The same colors Home and the rows give the same things, and like them a teammate's sandbox never counts.
 */
export function providerTone(
  provider: ComputeProviderSnapshot,
  nowMs: number,
  infrastructure: InfrastructureIssue | null = infrastructureIssue(provider) ?? null,
): 'success' | 'warning' | 'error' | 'muted' {
  if (infrastructure?.urgent || provider.status === 'refused' || startsBlockedNow(provider, nowMs)) return 'error';
  const flags = provider.sandboxes.filter((sandbox) => sandbox.mine).flatMap(sandboxFlags).filter((flag) => !PASSING_FLAGS.has(flag));
  if (provider.status === 'ok' || provider.status === 'limitsNeedScope') {
    if (flags.includes(URGENT_FLAG)) return 'error';
  }
  if (provider.status !== 'ok' && provider.status !== 'limitsNeedScope') return 'warning';
  if (flags.length || infrastructure) return 'warning';
  return runningCount(provider) ? 'success' : 'muted';
}

/** What the sidebar draws for each provider read: its running count and its dot. */
export type ComputeTreeRead = { id: ComputeProviderId; running: number; tone: ReturnType<typeof providerTone> };

export const computeTreeReads = (state: ComputeState, nowMs: number): ComputeTreeRead[] =>
  (state.snapshot?.providers ?? []).map((provider) => ({ id: provider.id, running: runningCount(provider), tone: providerTone(provider, nowMs) }));

/** Keep the provider store and its health rules out of the shell until a provider is connected. */
export function subscribeComputeTree(receive: (reads: ComputeTreeRead[]) => void) {
  const read = () => receive(computeTreeReads(currentCompute(), Date.now()));
  const unsubscribeStore = subscribeCompute(read);
  // A slowed provider's list can become stale without a new snapshot.
  const unsubscribeClock = subscribeQuotaClock(read);
  read();
  return () => {
    unsubscribeStore();
    unsubscribeClock();
  };
}
