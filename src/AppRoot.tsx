import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { AppUpdateProvider } from './appUpdate';
import { CoreRuntimeProvider, useCoreRuntime } from './coreRuntime';
import { CoreUpdateProvider } from './coreUpdate';
import { AlertCoordinator } from './components/AlertCoordinator';
import { UpdateWhenIdleMonitor } from './components/UpdateWhenIdleMonitor';
import { QuitGuard } from './components/QuitGuard';
import { MonitorBoundary } from './components/ErrorBoundaries';
import { BackgroundMonitors } from './BackgroundMonitors';
import { hasMonitorService } from './services/monitorLink';
import { AfterLaunch } from './components/AfterLaunch';
import type { AppView } from './navigation';
import type { ShellProps } from './App';
import { watchTrayActions } from './services/trayMenu';
import { whenShown } from './services/bootMode';
import { carryOverReload } from './services/reloadHolds';
import { goToView, viewHistoryNow } from './services/viewHistory';

// Where the window was, carried over a reload into the background so it comes back there.
carryOverReload('history', viewHistoryNow);

let loadedShell: ComponentType<ShellProps> | null = null;

/**
 * Loads the app as it's seen (App.tsx). A launch waits for it before drawing anything, so the first frame is the whole
 * app; a page the window reloaded into in the background loads it once the window shows.
 */
export const loadShell = () => import('./App').then((module) => (loadedShell = module.default));

/**
 * The shell mounts on first reveal. Only the mock, development and a failed service startup
 * need page-owned policies. A subscriber never starts another set, even on a cold reopen.
 */
export function AppRoot() {
  useEffect(watchTrayActions, []);
  const [Shell, setShell] = useState<ComponentType<ShellProps> | null>(() => loadedShell);
  const navigateRef = useRef<((view: AppView) => void) | null>(null);
  // An alert's Open goes through the shell, which checks the page can open; before it's there, straight to the view.
  const navigate = useCallback((view: AppView) => {
    if (navigateRef.current) navigateRef.current(view);
    else goToView(view);
  }, []);

  useEffect(() => {
    if (Shell) return;
    return whenShown(() => {
      void loadShell().then(
        (shell) => setShell(() => shell),
        // Thrown where the error boundary catches it, rather than leaving the window empty.
        (error: unknown) => setShell(() => {
          throw error;
        }),
      );
    });
  }, [Shell]);

  return (
    <AppUpdateProvider>
      <CoreRuntimeProvider poll={!hasMonitorService()}>
        <CoreUpdateProvider>
          <AppMonitors onNavigate={navigate} />
          {Shell ? <Shell navigateRef={navigateRef} /> : null}
        </CoreUpdateProvider>
      </CoreRuntimeProvider>
    </AppUpdateProvider>
  );
}

function AppMonitors({ onNavigate }: { onNavigate: (view: AppView) => void }) {
  const { status } = useCoreRuntime();
  // Pages and background work that call the core wait until it answers, not just until its process is up.
  const coreReady = Boolean(status?.ready);
  return (
    <>
      {hasMonitorService() ? null : <BackgroundMonitors coreReady={coreReady} />}
      <MonitorBoundary name="AlertCoordinator"><AlertCoordinator coreReady={coreReady} onNavigate={onNavigate} /></MonitorBoundary>
      <MonitorBoundary name="QuitGuard"><QuitGuard /></MonitorBoundary>
      {/* The rest start once Home's reads have gone, a second or two in. */}
      <AfterLaunch>
        <MonitorBoundary name="UpdateWhenIdleMonitor"><UpdateWhenIdleMonitor /></MonitorBoundary>
      </AfterLaunch>
    </>
  );
}
