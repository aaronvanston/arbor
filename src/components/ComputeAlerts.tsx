import { useEffect, useRef } from 'react';
import { useAppPreferences } from '../appPreferences';
import { useI18n } from '../i18n';
import { RATE_LIMITED_STALE_MS, useComputeSelect } from '../services/compute';
import { computeAlertNotification, nextComputeAlerts } from '../services/computeAlerts';
import { SETTLE_AFTER_RESUME_MS } from '../services/machineAlerts';
import { ENDPOINT_GAP_MS, type InfrastructureHistory } from '../services/proxmoxAlerts';
import { notify } from '../services/notify';
import { readComputeAlerted, saveComputeAlerted } from './ComputeMonitor';

/**
 * Compute's alerts once a provider is connected: follows the snapshot Rust sends after each round, which keeps coming
 * with the window closed, and alerts each problem once while it lasts. Its own chunk, which ComputeMonitor loads only
 * then, so the rules and their words cost an install with no provider nothing at launch.
 */
export function ComputeAlerts() {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const { computeAlerts: enabled } = useAppPreferences();
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const history = useRef<InfrastructureHistory>(new Map());
  const settledSince = useRef(Date.now());
  const last = useRef(Date.now());
  const allowedGap = useRef(RATE_LIMITED_STALE_MS);
  useEffect(() => {
    const resume = () => { settledSince.current = Date.now() + SETTLE_AFTER_RESUME_MS; };
    window.addEventListener('online', resume);
    return () => window.removeEventListener('online', resume);
  }, []);
  const snapshot = useComputeSelect((state) => state.snapshot);

  useEffect(() => {
    if (!snapshot) return;
    const now = Date.now();
    if (!navigator.onLine || now - last.current > allowedGap.current) settledSince.current = now + SETTLE_AFTER_RESUME_MS;
    last.current = now;
    const dcs = snapshot.providers.flatMap((provider) => provider.datacenters);
    allowedGap.current = dcs.length && dcs.every((dc) => dc.status === 'unreachable') ? ENDPOINT_GAP_MS : RATE_LIMITED_STALE_MS;
    const next = nextComputeAlerts(readComputeAlerted(), snapshot, now, history.current, settledSince.current);
    history.current = next.history;
    // Kept with alerts off too, so turning them on doesn't alert everything that was already wrong.
    saveComputeAlerted(next.alerted);
    if (enabledRef.current && next.alert.length) {
      void notify(next.alert.map((problem) => computeAlertNotification(problem, tRef.current, now)));
    }
  }, [snapshot]);

  return null;
}
