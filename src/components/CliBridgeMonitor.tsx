import { useEffect } from 'react';
import { startCliBridge } from '../services/cliBridge';
import { cliHandlers } from '../services/cliHandlers';

/** Answers the policy actions for `arbor` and its MCP server. */
export function CliBridgeMonitor() {
  useEffect(() => startCliBridge(cliHandlers), []);
  return null;
}
