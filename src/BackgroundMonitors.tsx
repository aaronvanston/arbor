import { LimitsMonitor } from './components/LimitsMonitor';
import { FleetHealthMonitor } from './components/FleetHealthMonitor';
import { AccountReservesMonitor } from './components/AccountReservesMonitor';
import { ProxyChecksMonitor } from './components/ProxyChecksMonitor';
import { SessionMonitor } from './components/SessionMonitor';
import { LiveSessionsMonitor } from './components/LiveSessionsMonitor';
import { WeeklyDigestMonitor } from './components/WeeklyDigestMonitor';
import { MachineMonitor } from './components/MachineMonitor';
import { SetupChangeMonitor } from './components/SetupChangeMonitor';
import { SetupRepoKeeperMonitor } from './components/SetupRepoKeeperMonitor';
import { AutomationMonitor } from './components/AutomationMonitor';
import { ArchiveMonitor } from './components/ArchiveMonitor';
import { AgentAttentionMonitor } from './components/AgentAttentionMonitor';
import { FleetMonitor } from './components/FleetMonitor';
import { CliBridgeMonitor } from './components/CliBridgeMonitor';
import { ComputeMonitor } from './components/ComputeMonitor';
import { MonitorBoundary } from './components/MonitorBoundary';
import { AfterLaunch } from './components/AfterLaunch';

/** A single owner for the app's policies, independent of its UI. The browser mock mounts the same tree locally. */
export function BackgroundMonitors({ coreReady, compute }: { coreReady: boolean; compute?: React.ComponentType }) {
  return (
    <>
      <MonitorBoundary name="LimitsMonitor"><LimitsMonitor coreReady={coreReady} /></MonitorBoundary>
      <MonitorBoundary name="LiveSessionsMonitor"><LiveSessionsMonitor /></MonitorBoundary>
      <MonitorBoundary name="MachineMonitor"><MachineMonitor /></MonitorBoundary>
      <MonitorBoundary name="FleetHealthMonitor"><FleetHealthMonitor /></MonitorBoundary>
      <MonitorBoundary name="FleetMonitor"><FleetMonitor /></MonitorBoundary>
      <AfterLaunch>
        <MonitorBoundary name="AccountReservesMonitor"><AccountReservesMonitor coreReady={coreReady} /></MonitorBoundary>
        <MonitorBoundary name="ProxyChecksMonitor"><ProxyChecksMonitor coreReady={coreReady} /></MonitorBoundary>
        <MonitorBoundary name="SessionMonitor"><SessionMonitor /></MonitorBoundary>
        <MonitorBoundary name="WeeklyDigestMonitor"><WeeklyDigestMonitor /></MonitorBoundary>
        <MonitorBoundary name="SetupChangeMonitor"><SetupChangeMonitor /></MonitorBoundary>
        <MonitorBoundary name="SetupRepoKeeperMonitor"><SetupRepoKeeperMonitor /></MonitorBoundary>
        <MonitorBoundary name="AutomationMonitor"><AutomationMonitor /></MonitorBoundary>
        <MonitorBoundary name="ArchiveMonitor"><ArchiveMonitor /></MonitorBoundary>
        <MonitorBoundary name="AgentAttentionMonitor"><AgentAttentionMonitor /></MonitorBoundary>
        <MonitorBoundary name="CliBridgeMonitor"><CliBridgeMonitor /></MonitorBoundary>
        <MonitorBoundary name="ComputeMonitor"><ComputeMonitor bundled={compute} /></MonitorBoundary>
      </AfterLaunch>
    </>
  );
}
