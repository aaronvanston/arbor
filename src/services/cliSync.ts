import { fetchSetupInventory } from './setupInventory';
import { getSetupRepo, scanned, storedSetupRepo, syncChanges, syncPlan } from './setupSync';
import { getSyncStanding, heldPaths } from './syncStanding';

async function syncRepo() {
  const path = storedSetupRepo();
  if (!path) throw new Error('No setup repo is chosen yet. Pick one in Sync › Repo first.');
  const repo = await getSetupRepo(path);
  if (!repo.head) throw new Error(`The setup repo at ${path} has no commits yet.`);
  const { machines } = await fetchSetupInventory();
  return { repo, head: repo.head, machines: machines.filter(scanned) };
}

/**
 * What bringing `machine` in line would do, as Overview's Bring in line plans it (`bringInLine`): the Library's rows
 * behind there, every kind, and the files and skills that differ, for listing. An edit made on the machine is never
 * in the plan; it's decided in the window.
 */
async function machinePlan(machine: string) {
  const { repo, head, machines } = await syncRepo();
  const found = machines.find((candidate) => candidate.machine === machine);
  if (!found) throw new Error(`${machine} hasn't been scanned for Sync yet, or isn't a machine Arbor knows.`);
  // Loaded when asked: the Library's modules stay out of what the window loads at launch for the command line.
  const [{ linePlans }, { libraryRows }, { withRegistry }, { withCodexPluginRepo, withPluginRepo }, { extensionsView }] = await Promise.all([
    import('./libraryToggle'), import('./library'), import('./setupMcp'), import('./setupPluginRepo'), import('./setupPlugins'),
  ]);
  const standing = await getSyncStanding(repo.path);
  const sources = { repo: standing.repo, registry: standing.mcp, hooks: standing.hooks };
  const view = withCodexPluginRepo(withPluginRepo(withRegistry(extensionsView(machines), standing.mcp), standing.repo.plugins), standing.repo.codexPlugins);
  const registryFound = standing.mcp?.found === true && standing.mcp.problems.length === 0;
  const rows = libraryRows({ machines, view, repo: standing.repo, registryFound, hooks: standing.hooks, standing });
  const plan = linePlans(rows, machines, standing).find((entry) => entry.machine === machine) ?? null;
  return { repo, head, machines, sources, plan, files: syncPlan(repo, found), held: heldPaths(standing, machine) };
}

export async function status() {
  const path = storedSetupRepo();
  if (!path) throw new Error('No setup repo is chosen yet. Pick one in Sync › Repo first.');
  // The same standing Sync's Overview and the sidebar show, worked out in the app.
  const standing = await getSyncStanding(path);
  return {
    repo: standing.repo.path,
    commit: standing.repo.head?.sha ?? null,
    inStep: standing.inStep,
    read: standing.read,
    machines: standing.machines.map((machine) => ({
      machine: machine.machine,
      state: machine.state,
      inStep: machine.state === 'inStep',
      counts: machine.counts,
      behind: machine.behind.map(({ kind, name, drift, change }) => ({ kind, name, drift, change })),
    })),
    problems: [standing.mcpError, standing.hooksError].filter(Boolean),
  };
}

export async function plan(machine: string) {
  const { head, files, held, plan } = await machinePlan(machine);
  const changes = new Set(syncChanges(files, held).map((change) => change.path));
  return {
    machine,
    commit: head.sha,
    items: plan?.rows.map((row) => ({ kind: row.kind, name: row.name })) ?? [],
    files: files.filter((file) => file.state !== 'same').map((file) => ({ path: file.path, kind: file.kind, state: file.state, changes: changes.has(file.path), editedHere: held.has(file.path) })),
  };
}

export async function apply(machine: string) {
  const { repo, machines, sources, plan } = await machinePlan(machine);
  if (!plan) return { machine, changed: false, failed: [], needsYou: false, heldHooks: false, backups: [] };
  // The same plan and steps as Overview's Bring in line.
  const { bringInLine } = await import('./libraryToggle');
  return { machine, items: [...plan.rows.map((row) => ({ kind: row.kind, name: row.name })), ...(plan.tools ?? []).map((name) => ({ kind: 'tool', name }))], ...(await bringInLine(repo.path, sources, machines, plan)) };
}
