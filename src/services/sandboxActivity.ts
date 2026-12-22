import type { ComputeProviderId, ComputeSandbox } from '../native/types';
import { sessionEndedNoteAtMs } from './computePage';

const MINUTE = 60_000;
const GAP = 150_000;
type Activity = {
  state: 'active' | 'idle' | 'abandoned' | 'parked' | 'unknown';
  since: number | null;
  reclaimable: number | null;
};

/** A hint for review, never a decision to change a guest. Samples before a claim or reboot belong to a different run. */
export function sandboxActivity(s: ComputeSandbox, provider: ComputeProviderId, now: number): Activity | null {
  if (s.state === 'stopped' && s.parked) return { state: 'parked', since: s.idleSinceMs ?? null, reclaimable: null };
  if (s.state !== 'running') return null;
  const unknown: Activity = { state: 'unknown', since: null, reclaimable: null };
  const load = s.load;
  if (load.kind !== 'read' || now - load.atMs > GAP || load.atMs > now + MINUTE || load.atMs < s.startedAtMs) return unknown;
  const active = (since: number): Activity => ({ state: 'active', since, reclaimable: null });
  if ((load.commands ?? 0) > 0 || load.cpu >= 0.05) return active(load.atMs);
  let oldest = load.atMs;
  let lastBusy: number | null = null;
  for (let i = s.points.length - 1; i >= 0; i--) {
    const p = s.points[i];
    if (!p || p.atMs < s.startedAtMs || p.atMs > oldest || oldest - p.atMs > GAP) break;
    if (p.cpu >= 0.05) {
      lastBusy = p.atMs;
      break;
    }
    oldest = p.atMs;
  }
  const observed = s.idleSinceMs !== undefined && s.idleSinceMs >= s.startedAtMs && s.idleSinceMs <= load.atMs
    && (lastBusy === null || s.idleSinceMs > lastBusy) ? s.idleSinceMs : null;
  const since = observed ?? oldest;
  if (load.atMs - since < 15 * MINUTE) return lastBusy === null ? unknown : active(lastBusy);
  // Low CPU alone is ambiguous for containers with no command telemetry.
  if (provider === 'proxmox' && observed === null && load.commands === null) return unknown;
  const abandoned = sessionEndedNoteAtMs(s, now) !== null && load.atMs - since >= 30 * MINUTE;
  // Express a possible reduction in the scheduled limit. Never count disk or physical free memory.
  const reclaimable = provider === 'proxmox' && observed !== null && s.memoryGb > 0
    ? abandoned ? s.memoryGb : Math.max(0, s.memoryGb - 1)
    : null;
  return { state: abandoned ? 'abandoned' : 'idle', since, reclaimable };
}
