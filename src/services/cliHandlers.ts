import { invokeCommand } from '../native/commands';
import type { CliWindowArg } from '../native/types';
import { pauseAccount, resumeAccount } from './accountPause';
import { resolveAccountProfile, getAccountProfiles } from './accountProfiles';
import { getShelf, shelfReason } from './accountShelf';
import { getAccountReserves, setAccountReserve } from './accountReserves';
import { getAccountsSnapshot, loadAccountFiles, refreshAccountQuotas } from './accountsStore';
import { getAlertHistory, isUnreadAlert, markAlertsSeen, unreadAlerts } from './alertHistory';
import { booleanArg, textArg, type CliArgs, type CliHandlers } from './cliBridge';
import { shownIdentity } from './emailPrivacy';
import {
  LEND_MODES,
  RESERVE_MODES,
  accessSummary,
  getModelAccess,
  getReservePolicies,
  recentUse,
  reservePolicyFor,
  setReservePolicy,
  type LendMode,
  type ReserveMode,
  type ReservePolicy,
} from './extraModelHold';
import { freshQuotas } from './accountLimits';
import { fetchSetupInventory } from './setupInventory';
import { fileName, providerForFile, quotaKey, type AuthFile, type QuotaProvider } from './quotaService';
import { providerOrder } from './providerLimits';
import { getQuotaCacheSnapshot } from './quotaCache';
import { getRoutingAuto, setRoutingAuto } from './quotaRouting';
import { getSetupRepo, scanned, storedSetupRepo, syncChanges, syncPlan } from './setupSync';
import { getSyncStanding, heldPaths } from './syncStanding';

/*
 * The actions Arbor's window answers for `arbor` and its MCP server: the ones whose logic lives in the window. Each
 * reuses the service the page uses, so the command line and the window can't disagree. Nothing here spends a reset or
 * claims one; those stay buttons in the window.
 */

const arg = (name: string, tsType: string, optional = false): CliWindowArg => ({ name, tsType, optional });

/** How low a limit gets before `status.summary` names the account. */
const LOW_PERCENT = 10;

type Account = { key: string; file: AuthFile; on: boolean };

/** Every account the core lists that can report limits, on or off. */
async function accounts(): Promise<Account[]> {
  await loadAccountFiles({ quiet: true });
  const { files, disabled } = getAccountsSnapshot();
  return [...files.map((file) => ({ file, on: true })), ...disabled.map((file) => ({ file, on: false }))]
    .map(({ file, on }) => ({ key: quotaKey(file), file, on }));
}

const accountName = ({ key, file }: Account) =>
  shownIdentity(resolveAccountProfile(key, fileName(file), getAccountProfiles()[key]).name, { fileName: fileName(file) });

/**
 * A short id that names an account the same way every time without spelling out its email, since the key and file
 * name carry it: what `arbor accounts` lists for scripts and agents to pass back, whatever Hide email addresses is set to.
 */
export function accountId(key: string): string {
  let hash = 0x811c9dc5;
  for (const char of key) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  return `a${hash.toString(16).padStart(8, '0').slice(0, 6)}`;
}

/** An account by its id, its key, its file's name or the name it shows under. */
async function findAccount(args: CliArgs): Promise<Account> {
  const wanted = textArg(args, 'account');
  const all = await accounts();
  const found = all.find((account) => accountId(account.key) === wanted || account.key === wanted || fileName(account.file) === wanted)
    ?? onlyOne(all.filter((account) => accountName(account) === wanted), wanted);
  if (!found) throw new Error(`Arbor has no account called ${wanted}. arbor accounts lists them, with an id for each.`);
  return found;
}

/** Two accounts can show under the same hidden name; then only the id says which. */
function onlyOne(matches: Account[], wanted: string): Account | undefined {
  if (matches.length > 1) throw new Error(`More than one account shows as ${wanted}. Use its id from arbor accounts.`);
  return matches[0];
}

function describeAccount(account: Account) {
  const quota = getQuotaCacheSnapshot()[account.key];
  const reserves = getAccountReserves();
  const paused = reserves.paused[account.key];
  const provider = providerForFile(account.file);
  // Off by hand is shelved: on purpose, so not spare capacity. Paused at its cap, it's back by itself at `backAtMs`.
  const state = account.on ? 'on' : paused ? 'paused' : 'shelved';
  const since = getShelf().since[account.key];
  const shelvedReason = state === 'shelved' ? shelfReason(provider, quota?.plan, account.file) : null;
  return {
    id: accountId(account.key),
    name: accountName(account),
    provider,
    state,
    backAtMs: paused?.resumeAtMs ?? null,
    shelvedSinceMs: state === 'shelved' && since ? since : null,
    reason: shelvedReason === 'accountOnHold' ? 'account on hold' : shelvedReason === 'freePlan' ? 'free plan' : null,
    cap: reserves.caps[account.key] ?? null,
    easing: reserves.easing[account.key] ?? false,
    limits: (quota?.rows ?? []).map((row) => ({ label: row.label, remainingPercent: row.remainingPercent, resetAtMs: row.resetAtMs ?? null })),
    checkedAtMs: quota?.fetchedAt ?? null,
    error: quota?.error ?? null,
    errorKind: quota?.errorKind ?? null,
    retryAfterMs: quota?.retryAfterMs ?? null,
  };
}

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

export const cliHandlers: CliHandlers = {
  'status.summary': {
    access: 'read',
    summary: 'Unread alerts, accounts paused at their cap or shelved, and those nearly out, from the window',
    run: async () => {
      const listed = (await accounts()).map(describeAccount);
      return {
        unreadAlerts: unreadAlerts(getAlertHistory()),
        accountsPaused: listed.filter((account) => account.state === 'paused').map((account) => account.name),
        accountsShelved: listed.filter((account) => account.state === 'shelved').map((account) => (account.reason ? `${account.name} (${account.reason})` : account.name)),
        accountsLow: listed
          .filter((account) => account.state === 'on')
          .filter((account) => account.limits.some((limit) => limit.remainingPercent !== null && limit.remainingPercent <= LOW_PERCENT))
          .map((account) => account.name),
      };
    },
  },
  'accounts.list': {
    access: 'read',
    summary: 'Every signed-in account with its limits, cap and state: on, paused at its cap (back by itself at backAtMs) or shelved (turned off on purpose, with a reason when known, so not spare capacity). provider narrows to one provider; refresh=true reads the limits again first (respecting active 429 cooldowns unless force=true)',
    args: [arg('refresh', 'boolean', true), arg('provider', 'string', true), arg('force', 'boolean', true)],
    run: async (args) => {
      const all = await accounts();
      let provider: QuotaProvider | null = null;
      if (args.provider !== undefined && args.provider !== null) {
        const wanted = textArg(args, 'provider').toLowerCase();
        if (!providerOrder.includes(wanted as QuotaProvider)) {
          throw new Error(`Unknown provider ${wanted}. Known providers: ${providerOrder.join(', ')}.`);
        }
        provider = wanted as QuotaProvider;
      }
      const listed = provider ? all.filter((account) => providerForFile(account.file) === provider) : all;
      if (booleanArg(args, 'refresh', false)) {
        await refreshAccountQuotas(
          listed.filter((account) => account.on).map((account) => account.file),
          { force: booleanArg(args, 'force', false) },
        );
      }
      return { accounts: listed.map(describeAccount) };
    },
  },
  'accounts.codexProfile': {
    access: 'read',
    summary: 'ChatGPT\'s own token counts for each Codex account (or one, with account): lifetime tokens, busiest day, streaks and tokens a day, as its profile page shows them',
    args: [arg('account', 'string', true)],
    run: async (args) => {
      const chosen = args.account === undefined || args.account === null ? null : await findAccount(args);
      const codex = chosen ? [chosen] : (await accounts()).filter((account) => providerForFile(account.file) === 'codex');
      const { readCodexProfiles } = await import('./codexProfile');
      return readCodexProfiles(codex.map((account) => ({ ...describeAccount(account), file: account.file, key: account.key })), accountId);
    },
  },
  'accounts.pause': {
    access: 'confirm',
    summary: 'Shelves an account: turns it off in the proxy and out of the totals and forecast, until it is resumed',
    args: [arg('account', 'string')],
    run: async (args) => {
      const account = await findAccount(args);
      await pauseAccount(account.file);
      return { paused: accountName(account) };
    },
  },
  'accounts.resume': {
    access: 'write',
    summary: 'Turns an account that is shelved or paused at its cap back on',
    args: [arg('account', 'string')],
    run: async (args) => {
      const account = await findAccount(args);
      await resumeAccount(account.key, account.file);
      return { resumed: accountName(account) };
    },
  },
  'accounts.cap': {
    access: 'write',
    summary: 'Sets the percent of an account\'s limit to keep in reserve (1-99), or clears it with percent=null; ease=true eases toward each reset',
    args: [arg('account', 'string'), arg('percent', 'number | null'), arg('ease', 'boolean', true)],
    run: async (args) => {
      const account = await findAccount(args);
      const percent = args.percent;
      if (percent !== null && (typeof percent !== 'number' || !Number.isFinite(percent))) throw new Error('percent is a number from 1 to 99, or null');
      setAccountReserve(account.key, percent === null ? null : { percent, ease: booleanArg(args, 'ease', false) });
      return { account: accountName(account), cap: getAccountReserves().caps[account.key] ?? null };
    },
  },
  'routing.auto': {
    access: 'write',
    summary: 'Turns automatic account order on or off for a provider, or lists it when no provider is given',
    args: [arg('provider', 'string', true), arg('on', 'boolean', true)],
    run: async (args) => {
      if (args.provider === undefined || args.provider === null) return { auto: getRoutingAuto() };
      const provider = textArg(args, 'provider').toLowerCase();
      // Only a provider someone has signed in to has an order to keep; anything else would just be saved and never used.
      const known: string[] = [...new Set((await accounts()).flatMap((account) => providerForFile(account.file) ?? []))].sort();
      if (!known.includes(provider)) throw new Error(`No account is signed in for ${provider}. Providers with accounts: ${known.join(', ') || 'none yet'}.`);
      setRoutingAuto(provider, booleanArg(args, 'on', true));
      return { auto: getRoutingAuto() };
    },
  },
  'routing.log': {
    access: 'read',
    summary: 'What Arbor changed about routing by itself, newest first: account order it applied, and accounts it fenced to their reserve for an extra model or opened again',
    args: [arg('limit', 'number', true)],
    run: async (args) => {
      const { getRoutingLog } = await import('./routingLog');
      const all = await accounts();
      const byFile = new Map(all.map((account) => [fileName(account.file), account]));
      const named = (file: string) => {
        const account = byFile.get(file);
        return account ? { id: accountId(account.key), name: accountName(account) } : { id: null, name: file };
      };
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20;
      return {
        entries: getRoutingLog().slice(0, limit).map((entry) => ({
          at: new Date(entry.atMs).toISOString(),
          kind: entry.kind,
          provider: entry.provider,
          ...(entry.kind === 'order'
            ? { changes: entry.changes.map((change) => ({ account: named(change.fileName), from: change.from, to: change.to })) }
            : entry.kind === 'rested' ? { account: named(entry.account) }
              : { account: named(entry.account), models: entry.models, ...(entry.kind === 'fenced' ? { reservePercent: entry.percent } : { why: entry.why }) }),
          acted: entry.acted ?? false,
        })),
      };
    },
  },
  'extraModels.access': {
    access: 'read',
    summary: 'Which accounts have each extra model, as Settings › Extra models last checked, the reserve of their limit its accounts keep for it, its requests this week, and each account at or above its reserve',
    args: [],
    run: async () => {
      const all = await accounts();
      const state = getModelAccess();
      const policies = getReservePolicies();
      const quotas = freshQuotas(getQuotaCacheSnapshot());
      const { providerReserves } = await import('./modelReserves');
      const byFile = new Map(all.map((account) => [fileName(account.file), account]));
      const describe = (names: string[]) => names.flatMap((name) => {
        const account = byFile.get(name);
        return account ? [{ id: accountId(account.key), name: accountName(account) }] : [];
      });
      return {
        providers: Object.entries(state.providers).map(([provider, { models, accounts: checked, checkedAtMs }]) => {
          const reserves = providerReserves(all.map((account) => account.file), quotas, state, policies, provider, Date.now());
          return {
            provider,
            checkedAt: checkedAtMs ? new Date(checkedAtMs).toISOString() : null,
            models: models.map((model) => {
              const summary = accessSummary(state, model, checked);
              return {
                model,
                have: describe(summary.have),
                lack: describe(summary.lack),
                unknown: describe(summary.unknown),
                ...reservePolicyFor(policies, provider, model),
                requestsThisWeek: recentUse(state, provider, model),
                reserves: [...reserves].filter(([, reserve]) => reserve.models.includes(model)).flatMap(([name, reserve]) => describe([name]).map((account) => ({
                  ...account,
                  state: reserve.state,
                  reservePercent: reserve.percent,
                  remainingPercent: reserve.remaining,
                  lendsDownTo: reserve.floor,
                }))),
              };
            }),
          };
        }),
      };
    },
  },
  'extraModels.reserve': {
    access: 'write',
    summary: 'Sets the reserve the accounts with an extra model keep for it: mode auto (smart, sized from this week\'s use), fixed (with percent), never or only (they serve nothing else); lend floor, all or hold for what happens once every other account is out',
    args: [arg('provider', 'string'), arg('model', 'string'), arg('mode', 'string', true), arg('percent', 'number', true), arg('lend', 'string', true)],
    run: async (args) => {
      const provider = textArg(args, 'provider').toLowerCase();
      const model = textArg(args, 'model').toLowerCase();
      const change: Partial<ReservePolicy> = {};
      if (args.mode !== undefined && args.mode !== null) {
        const mode = textArg(args, 'mode').toLowerCase() as ReserveMode;
        if (!RESERVE_MODES.includes(mode)) throw new Error(`mode is one of ${RESERVE_MODES.join(', ')}`);
        change.mode = mode;
      }
      if (args.lend !== undefined && args.lend !== null) {
        const lend = textArg(args, 'lend').toLowerCase() as LendMode;
        if (!LEND_MODES.includes(lend)) throw new Error(`lend is one of ${LEND_MODES.join(', ')}`);
        change.lend = lend;
      }
      if (typeof args.percent === 'number') change.percent = args.percent;
      if (Object.keys(change).length === 0) throw new Error('Give a mode, percent or lend to change.');
      const known = getModelAccess().providers[provider]?.models ?? [];
      if (!known.includes(model)) {
        throw new Error(`${model} isn't an extra model Arbor has checked for ${provider}. Open Settings › Extra models, or see arbor call extraModels.access.`);
      }
      const before = reservePolicyFor(getReservePolicies(), provider, model);
      setReservePolicy(provider, model, change);
      const after = reservePolicyFor(getReservePolicies(), provider, model);
      // Only "only" is applied here; the limits monitor keeps reserves, and picks the change up itself.
      const { reapplyExclusions } = await import('./extraModelAccess');
      const changes = after.mode === 'only' || before.mode === 'only' ? (await reapplyExclusions(await invokeCommand('get_extra_models'))).changes : [];
      if (changes.length > 0) void loadAccountFiles({ quiet: true });
      return { provider, model, ...after, accountsChanged: changes.length };
    },
  },
  'alerts.list': {
    access: 'read',
    summary: 'Recent alerts, newest first',
    args: [arg('limit', 'number', true)],
    run: async (args) => {
      const history = getAlertHistory();
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20;
      return {
        unread: unreadAlerts(history),
        alerts: history.entries.slice(0, limit).map((entry) => ({
          atMs: entry.atMs,
          kind: entry.kind,
          title: entry.title,
          body: entry.body,
          count: entry.count ?? 1,
          unread: isUnreadAlert(entry, history.seenAtMs),
        })),
      };
    },
  },
  'alerts.seen': {
    // Seen can't be made unread again, so like the other changes that can't be undone it asks first.
    access: 'confirm',
    summary: 'Marks every alert as seen',
    run: async () => {
      markAlertsSeen();
      return { unread: unreadAlerts(getAlertHistory()) };
    },
  },
  'sync.status': {
    access: 'read',
    summary: 'Where each machine stands against the setup repo: in step, or behind on files, skills, MCP servers, hooks, plugins or projects',
    run: async () => {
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
    },
  },
  'sync.plan': {
    access: 'read',
    summary: 'What bringing a machine in line would change, as Overview plans it: each item behind there, and each file or skill that differs',
    args: [arg('machine', 'string')],
    run: async (args) => {
      const machine = textArg(args, 'machine');
      const { head, files, held, plan } = await machinePlan(machine);
      const changes = new Set(syncChanges(files, held).map((change) => change.path));
      return {
        machine,
        commit: head.sha,
        items: plan?.rows.map((row) => ({ kind: row.kind, name: row.name })) ?? [],
        files: files.filter((file) => file.state !== 'same').map((file) => ({ path: file.path, kind: file.kind, state: file.state, changes: changes.has(file.path), editedHere: held.has(file.path) })),
      };
    },
  },
  'sync.apply': {
    access: 'confirm',
    summary: 'Brings a machine in line with the setup repo, backing up first so Sync › Repo › History can undo it',
    args: [arg('machine', 'string')],
    run: async (args) => {
      const machine = textArg(args, 'machine');
      const { repo, machines, sources, plan } = await machinePlan(machine);
      if (!plan) return { machine, changed: false, failed: [], needsYou: false, heldHooks: false, backups: [] };
      // The same plan and steps as Overview's Bring in line.
      const { bringInLine } = await import('./libraryToggle');
      return { machine, items: [...plan.rows.map((row) => ({ kind: row.kind, name: row.name })), ...(plan.tools ?? []).map((name) => ({ kind: 'tool', name }))], ...(await bringInLine(repo.path, sources, machines, plan)) };
    },
  },
  'core.install': {
    access: 'confirm',
    summary: 'Installs a proxy core version (the latest without version), restarting the proxy if it is running',
    args: [arg('version', 'string | null', true)],
    run: (args) => invokeCommand('install_core_version', { version: typeof args.version === 'string' ? args.version : null }),
  },
};
