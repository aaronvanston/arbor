import { IN_REAL_SHELL } from './realShell';
import { invokeCommand } from '../native/commands';
import type { MonitorRequest } from '../native/types';

// A window either subscribes or owns the monitors itself (the mock and development builds).
// The headless program never subscribes to itself.
let connected = false;
export const hasMonitorService = () => import.meta.env?.MODE !== 'demo' && connected;
export const connectMonitorService = () => { connected = true; };
export const askMonitors = (request: MonitorRequest) => invokeCommand('monitor_request', { request });

/** A setting or observation, never permission to retry a user operation. */
export function tellMonitors(request: MonitorRequest) {
  void askMonitors(request).catch(() => console.warn('Could not update the background monitors'));
}

/** The native side holds a menu pick during a cold open until the actual listener is in place. */
export function windowListening(event: string) {
  if (import.meta.env?.MODE !== 'demo' && IN_REAL_SHELL) void invokeCommand('window_listening', { event }).catch(() => undefined);
}
