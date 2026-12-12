import { Component, type ErrorInfo, type ReactNode } from 'react';
import { monitorCrashStreak, monitorRetryDelay } from '../services/monitorRetry';
import { reportException } from '../services/productAnalytics';

type MonitorBoundaryProps = {
  /** Named in the console when it crashes. */
  name: string;
  onCrash?: () => void;
  children: ReactNode;
};

/**
 * Keeps a crash in one background monitor from taking the app down with it. The monitor goes quiet, its error goes
 * to the console, and it starts again after a wait that grows while it keeps crashing, so the automation resumes.
 */
export class MonitorBoundary extends Component<MonitorBoundaryProps, { crashed: boolean }> {
  override state = { crashed: false };
  private crashes = 0;
  private startedAt = Date.now();
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    this.crashes = monitorCrashStreak(this.crashes, Date.now() - this.startedAt);
    const delay = monitorRetryDelay(this.crashes);
    console.error(`Arbor ${this.props.name} crashed; starting it again in ${Math.round(delay / 1_000)} s`, error, info.componentStack);
    this.props.onCrash?.();
    reportException('monitor', error, null);
    this.retryAt = Date.now() + delay;
    this.scheduleRetry();
  }

  // StrictMode's practice unmount right after a crash on first mount clears the timer, so pick the wait back up.
  override componentDidMount() {
    if (this.state.crashed) this.scheduleRetry();
  }

  override componentWillUnmount() {
    clearTimeout(this.retryTimer);
  }

  private scheduleRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.startedAt = Date.now();
      this.setState({ crashed: false });
    }, Math.max(0, this.retryAt - Date.now()));
  }

  override render() {
    return this.state.crashed ? null : this.props.children;
  }
}
