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
import { invokeCommand } from '../native/commands';
import { loadAccountFiles } from './accountsStore';
import { textArg, type CliArgs } from './cliBridge';
import { fileName } from './quotaService';
import type { Account } from './cliHandlers';
import { getQuotaCacheSnapshot } from './quotaCache';

// The UI doesn't need to load the CLI's detailed access report and reserve editor to show an account.
export async function access(all: Account[], accountId: (key: string) => string, accountName: (account: Account) => string) {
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
}

export async function reserve(args: CliArgs) {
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
}
