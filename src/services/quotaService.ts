import { buildXaiBillingSummary, mergeXaiBillingSummaries, type XaiBillingConfig } from './xaiBilling';
import {
  apiCallErrorMessage,
  apiCallWords,
  isRecord,
  managementApi,
  normalizeAuthIndex,
  readString,
} from './managementApi';
import { invokeCommand } from '../native/commands';
import type { ResetKind } from '../native/types';
import { authFileName, canonicalProvider } from './authFiles';
import { readCommandError } from './commandError';
import { plainErrorParts, plainErrorReason } from './plainError';
import {
  codexConsumeOutcome, codexRedeemRequestId, nextCodexResetCredit, rememberCodexRedeem, settleCodexRedeem,
  unsettledCodexRedeem, type UnsettledCodexRedeem,
} from './codexResetRedeem';
import { antigravityProjectFor, codexMetadataFor, isPaidXaiFile } from './quotaMetadata';
import { quotaResetFor, quotaResetInstant } from './quotaTime';
import { claudeUsageCreditsFor, codexUsageCreditsFor, type UsageCredits } from './usageCredits';
import { translate } from '../i18n';
import { formatDateTime, formatDuration, formatMoney } from '../lib/format';

const quotaText = (
  key: Parameters<typeof translate>[0],
  variables?: Parameters<typeof translate>[1],
) => translate(key, variables);

export type AuthFile = Record<string, unknown>;
export type QuotaProvider = 'claude' | 'codex' | 'kimi' | 'xai' | 'antigravity';
export type QuotaStatus = 'idle' | 'loading' | 'success' | 'error';
/** Machine-readable reason a limit check failed, so UI and backoff never branch on error prose. */
export type QuotaErrorKind = 'rate-limit' | 'auth' | 'unreachable' | 'server' | 'other';
export type QuotaRow = {
  label: string;
  remainingPercent: number | null;
  reset?: string;
  resetAtMs?: number;
  /** How long the window runs, set only where the provider says or the window's name fixes it. */
  windowMs?: number;
  detail?: string;
  /** A Codex limit outside the main rate limit (code review or a per-feature limit), which a manual reset doesn't refill. */
  extra?: boolean;
};
/** What a Claude banked reset refills: the 5-hour limit, the week, Fable's allowance, or everything at once. */
export type ClaudeResetKind = Exclude<ResetKind, 'manual'>;
/** One kind of banked reset an account holds. */
export type ClaudeResetOffer = {
  kind: ClaudeResetKind;
  /** Resets of this kind left. */
  count: number;
  /** When the first of them lapses. */
  expiresAt?: string;
  /** The windows it refills, by their rows' labels: what the forecast plans with. */
  windows: string[];
  /** The limits it refills, in words. */
  refills?: string;
  /** The window a Fable reset hands Fable's share back to, without refilling the rest of it. */
  givesBackTo?: string;
  /** The reset a claim uses, set only while one can be used now. */
  grantId?: string;
  /** When that reset must be used by. */
  useBy?: string;
  /** Set when using the reset now spends it before the account reaches a limit it refills. */
  earlyUse?: { percentLeft?: number; limit?: string };
  /** Claude takes every reset of the kind before the account reaches a limit, whatever else holds it back now. */
  anytime?: true;
  /** The account is at a limit this only hands Fable's share back to, so it may stay at it. */
  givesBackOnly?: true;
  /** Why none of this kind can be used now. */
  blockedReason?: string;
};
/** How a Claude account's banked resets can be used. Their count and first use-by date are `resetCredits` and `resetCreditsEarliestExpiry`. */
export type ClaudeBankedReset = {
  /** The kinds held, the one to reach for first leading: usable at a limit, then the narrowest that refills it. */
  kinds: ClaudeResetOffer[];
  /** Why none of the resets left can be used now. */
  blockedReason?: string;
  /** Claude won't take these resets from Arbor at all (it decides by the client asking), as against not yet. */
  blockedHere?: true;
  /** When the weekly limit resets. Using a banked reset doesn't move it. */
  weeklyResetsAt?: string;
};
export type QuotaState = {
  status: QuotaStatus;
  rows: QuotaRow[];
  error?: string;
  errorKind?: QuotaErrorKind;
  /** Earliest instant (ms) an automatic refresh should try this account again after a 429. */
  retryAfterMs?: number;
  /** Consecutive 429 answers on this account, stepping fallback backoff when the provider sends no Retry-After. */
  rateLimitStreak?: number;
  plan?: string;
  resetCredits?: number;
  resetCreditsApplicable?: number;
  resetCreditsError?: string;
  resetCreditsEarliestExpiry?: string;
  bankedReset?: ClaudeBankedReset;
  /** Credits for use past the plan's limits (Codex credits, Claude's prepaid usage credits), when the account has any. */
  usageCredits?: UsageCredits;
  subscriptionActiveUntil?: string;
  serverTimeOffsetMs?: number;
  fetchedAt?: number;
  /**
   * Set while `rows` are held over from the check at `fetchedAt` because a later one failed: when the first
   * failure came. Only for showing; nothing automatic acts on stale rows.
   */
  staleSinceMs?: number;
  pendingAction?: 'reset';
  /**
   * `not-used` means the provider declined and nothing was spent; `message` replaces the generic wording.
   * `warning` is set on a reset that went through but left something undone.
   */
  actionResult?: {
    action: 'reset'; status: 'success' | 'not-used' | 'refresh-error' | 'error'; error?: string; message?: string; warning?: string;
  };
};

export const idleQuota = (): QuotaState => ({ status: 'idle', rows: [] });

const endpointByProvider: Record<QuotaProvider, string> = {
  claude: 'https://api.anthropic.com/api/oauth/usage',
  codex: 'https://chatgpt.com/backend-api/wham/usage',
  kimi: 'https://api.kimi.com/coding/v1/usages',
  xai: 'https://cli-chat-proxy.grok.com/v1/billing',
  antigravity: 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
};

const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
/** Claude Code's read of an organization's prepaid usage credits. */
const claudePrepaidCreditsUrl = (organization: string) =>
  `https://api.anthropic.com/api/oauth/organizations/${encodeURIComponent(organization)}/prepaid/credits`;
/** Claude Code's read of banked resets (its `cedar_ember` program), alongside the usage windows. */
const CLAUDE_BANKED_RESETS_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1';
const claudeResetClaimUrl = (organization: string) =>
  `https://api.anthropic.com/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`;
const XAI_WEEKLY_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const CODEX_RESET_CREDITS_URL =
  'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const CODEX_RESET_CREDITS_CONSUME_URL =
  'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';
const ANTIGRAVITY_CODE_ASSIST_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';

export const headersByProvider: Record<QuotaProvider, Record<string, string>> = {
  claude: {
    Authorization: 'Bearer $TOKEN$',
    'Content-Type': 'application/json',
    'anthropic-beta': 'oauth-2025-04-20',
  },
  codex: {
    Authorization: 'Bearer $TOKEN$',
    'Content-Type': 'application/json',
    'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)',
  },
  kimi: { Authorization: 'Bearer $TOKEN$' },
  xai: {
    Authorization: 'Bearer $TOKEN$',
    'x-xai-token-auth': 'xai-grok-cli',
    'x-grok-client-version': '0.2.91',
    accept: '*/*',
    'user-agent': 'grok-pager/0.2.91 grok-shell/0.2.91 (macos; aarch64)',
  },
  antigravity: {
    Authorization: 'Bearer $TOKEN$',
    'Content-Type': 'application/json',
    'User-Agent': 'antigravity/cli/1.0.13 (aidev_client; os_type=darwin; arch=arm64)',
  },
};

/** Claude offers banked resets to Claude Code, so those requests identify as it. */
const claudeCodeHeaders: Record<string, string> = {
  ...headersByProvider.claude,
  'User-Agent': 'claude-cli/2.1.280 (external, cli)',
};

export const providerForFile = (file: AuthFile): QuotaProvider | null => {
  const value = canonicalProvider(readString(file, 'provider', 'type', 'account_type'));
  return ['claude', 'codex', 'kimi', 'xai', 'antigravity'].includes(value)
    ? (value as QuotaProvider)
    : null;
};

export const fileName = authFileName;

export const quotaKey = (file: AuthFile) =>
  `${fileName(file)}::${normalizeAuthIndex(file.auth_index ?? file.authIndex)}`;

const parseBody = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const numberValue = (value: unknown): number | null => {
  if (isRecord(value) && 'val' in value) return numberValue(value.val);
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const clampPercent = (value: unknown): number | null => {
  const parsed = numberValue(value);
  if (parsed === null) return null;
  return Math.max(0, Math.min(100, parsed));
};

const remainingFromUsedPercent = (value: unknown): number | null => {
  const used = clampPercent(value);
  return used === null ? null : Math.max(0, Math.min(100, 100 - used));
};

const quotaFraction = (value: unknown): number | null => {
  if (typeof value === 'string' && value.trim().endsWith('%')) {
    const parsed = Number(value.trim().slice(0, -1));
    return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed / 100)) : null;
  }
  const parsed = numberValue(value);
  return parsed === null ? null : Math.max(0, Math.min(1, parsed));
};

/** An expiry or reset instant from a provider, "29 Sep, 5:36 pm", or a dash when it can't be read. */
export const formatQuotaTimestamp = (value: string | undefined): string => {
  const ms = value ? quotaResetInstant(value) : undefined;
  return ms === undefined ? '—' : formatDateTime(ms);
};

const absoluteResetLabel = (value: unknown): string | undefined => {
  const ms = quotaResetInstant(value);
  return ms === undefined ? undefined : formatDateTime(ms);
};

const relativeResetLabel = (value: unknown): string | undefined => {
  const seconds = numberValue(value);
  if (seconds === null || seconds <= 0) return undefined;
  return quotaText('format.relative.future', { span: formatDuration(seconds * 1000, 'up') });
};

const formatUsdFromCents = (value: number | null) => (value === null ? undefined : formatMoney(value / 100));

const codexResetLabel = (window: Record<string, unknown>): string | undefined =>
  absoluteResetLabel(window.reset_at ?? window.resetAt)
  ?? relativeResetLabel(window.reset_after_seconds ?? window.resetAfterSeconds);

const FIVE_HOUR_SECONDS = 18_000;
const WEEK_SECONDS = 604_800;
const MIN_MONTH_SECONDS = 28 * 86_400;
const MAX_MONTH_SECONDS = 31 * 86_400;

const formatWindowDuration = (seconds: number | null): string => {
  if (seconds === null || seconds <= 0) return quotaText('quota.service.duration.unknown');
  const day = 86_400;
  const hour = 3_600;
  const minute = 60;
  if (seconds % day === 0) return quotaText('quota.service.duration.days', { count: seconds / day });
  if (seconds % hour === 0) return quotaText('quota.service.duration.hours', { count: seconds / hour });
  if (seconds % minute === 0) return quotaText('quota.service.duration.minutes', { count: seconds / minute });
  return quotaText('quota.service.duration.seconds', { count: seconds });
};

const codexWindowLabel = (
  duration: number | null,
  prefix: string,
  kind: 'primary' | 'secondary',
) => {
  if (duration === FIVE_HOUR_SECONDS) return `${prefix}${quotaText('quota.service.limit.fiveHours')}`;
  if (duration === WEEK_SECONDS) return `${prefix}${quotaText('quota.service.limit.week')}`;
  if (duration !== null && duration >= MIN_MONTH_SECONDS && duration <= MAX_MONTH_SECONDS) {
    return `${prefix}${quotaText('quota.service.limit.month')}`;
  }
  if (duration !== null) {
    return `${prefix}${quotaText('quota.service.limit.duration', { duration: formatWindowDuration(duration) })}`;
  }
  if (kind === 'primary') return `${prefix}${quotaText('quota.service.limit.fiveHours')}`;
  return `${prefix}${quotaText('quota.service.limit.week')}`;
};

const codexWindowRows = (value: Record<string, unknown>): QuotaRow[] => {
  const windows: Array<{
    raw: unknown;
    kind: 'primary' | 'secondary';
    prefix: string;
    source: Record<string, unknown>;
  }> = [];
  const addRateLimit = (rawRateLimit: unknown, prefix: string) => {
    if (!isRecord(rawRateLimit)) return;
    const entries: typeof windows = [
      { raw: rawRateLimit.primary_window ?? rawRateLimit.primaryWindow, kind: 'primary', prefix, source: rawRateLimit },
      { raw: rawRateLimit.secondary_window ?? rawRateLimit.secondaryWindow, kind: 'secondary', prefix, source: rawRateLimit },
    ];
    const order = ({ raw, kind }: typeof entries[number]) => {
      const duration = isRecord(raw) ? numberValue(raw.limit_window_seconds ?? raw.limitWindowSeconds) : null;
      if (duration === FIVE_HOUR_SECONDS) return 0;
      if (duration === WEEK_SECONDS || (duration !== null && duration >= MIN_MONTH_SECONDS && duration <= MAX_MONTH_SECONDS)) return 1;
      return kind === 'primary' ? 0 : 1;
    };
    windows.push(...entries.sort((a, b) => order(a) - order(b)));
  };

  addRateLimit(value.rate_limit ?? value.rateLimit, '');
  addRateLimit(
    value.code_review_rate_limit ?? value.codeReviewRateLimit,
    `${quotaText('quota.service.codeReview')} `,
  );
  const additional = value.additional_rate_limits ?? value.additionalRateLimits;
  if (Array.isArray(additional)) {
    additional.forEach((item, index) => {
      if (!isRecord(item)) return;
      const name = readString(item, 'limit_name', 'limitName', 'metered_feature', 'meteredFeature')
        || quotaText('quota.service.additional', { index: index + 1 });
      addRateLimit(item.rate_limit ?? item.rateLimit, `${name} `);
    });
  }

  return windows.map(({ raw, kind, prefix, source }): QuotaRow | null => {
    if (!isRecord(raw)) return null;
    const duration = numberValue(raw.limit_window_seconds ?? raw.limitWindowSeconds);
    const reached = source.limit_reached === true || source.limitReached === true || source.allowed === false;
    const resetAtMs = quotaResetFor(raw, ['reset_at', 'resetAt'], ['reset_after_seconds', 'resetAfterSeconds']);
    return {
      label: codexWindowLabel(duration, prefix, kind),
      remainingPercent: remainingFromUsedPercent(raw.used_percent ?? raw.usedPercent)
        ?? (reached && resetAtMs !== undefined ? 0 : null),
      reset: codexResetLabel(raw),
      resetAtMs,
      // Only the reply's own length; the label's 5-hour/weekly fallback is a guess.
      ...(duration !== null && duration > 0 ? { windowMs: duration * 1000 } : {}),
      ...(prefix ? { extra: true } : {}),
    };
  }).filter((row): row is QuotaRow => row !== null);
};

export const codexResetCreditsFor = (payload: unknown): number | undefined => {
  const value = parseBody(payload);
  if (!isRecord(value)) return undefined;
  const credits = isRecord(value.rate_limit_reset_credits)
    ? value.rate_limit_reset_credits
    : isRecord(value.rateLimitResetCredits)
      ? value.rateLimitResetCredits
      : null;
  const count = numberValue(credits?.available_count ?? credits?.availableCount);
  return count === null ? undefined : Math.max(0, Math.floor(count));
};

export const codexResetCreditDetailsFor = (
  payload: unknown,
  nowMs = Date.now(),
): { availableCount?: number; applicableAvailableCount?: number; earliestExpiry?: string } => {
  const value = parseBody(payload);
  if (!isRecord(value)) return {};
  const credits = Array.isArray(value.credits)
    ? value.credits
      .filter(isRecord)
      .filter((credit) =>
        readString(credit, 'reset_type', 'resetType') === 'codex_rate_limits'
        && readString(credit, 'status') === 'available',
      )
    : [];
  const availableCount = numberValue(value.available_count ?? value.availableCount);
  const applicableCount = numberValue(value.applicable_available_count ?? value.applicableAvailableCount);
  const validCredits = credits.filter((credit) => {
    const expiry = quotaResetInstant(credit.expires_at ?? credit.expiresAt);
    return expiry !== undefined && expiry > nowMs;
  });
  const earliestExpiry = validCredits
    .map((credit) => readString(credit, 'expires_at', 'expiresAt'))
    .map((expiresAt) => ({ expiresAt, expiresAtMs: quotaResetInstant(expiresAt) ?? NaN }))
    .filter((credit) =>
      credit.expiresAt
      && Number.isFinite(credit.expiresAtMs)
      && credit.expiresAtMs > nowMs,
    )
    .sort((left, right) => left.expiresAtMs - right.expiresAtMs)[0]?.expiresAt;

  return {
    // An empty detail list is not an explicit zero; keep the usage-summary fallback.
    availableCount: availableCount === null
      ? validCredits.length || undefined
      : Math.max(0, Math.floor(availableCount)),
    ...(applicableCount === null ? {} : { applicableAvailableCount: Math.max(0, Math.floor(applicableCount)) }),
    earliestExpiry,
  };
};

const CLAUDE_GRANT_ID = /^[a-z0-9_-]{1,40}$/;
/** The limits a banked reset can refill, in the order Claude Code weighs them. */
const CLAUDE_RESET_LIMITS = [
  'five_hour', 'seven_day', 'seven_day_overage_included', 'seven_day_opus', 'seven_day_sonnet',
  'seven_day_cowork', 'seven_day_omelette', 'seven_day_oauth_apps',
];
/** The Claude windows with a row of their own, in the order the Accounts page shows them. */
const CLAUDE_ROW_FIELDS = ['five_hour', 'seven_day', 'seven_day_oauth_apps', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_cowork', 'iguana_necktie'];
/** A usage reply without any of these fields is an error reported in the body. */
const CLAUDE_USAGE_FIELDS = [
  'five_hour', 'seven_day', 'seven_day_oauth_apps', 'seven_day_opus', 'seven_day_sonnet',
  'cinder_cove', 'extra_usage', 'limits',
];

/** Claude's replies don't give window lengths, but the names fix them: five hours, or a week (`iguana_necktie` is the older 7-day Fable field). */
const claudeWindowMs = (key: string): number | undefined => {
  if (key === 'five_hour') return FIVE_HOUR_SECONDS * 1000;
  if (key.startsWith('seven_day') || key === 'weekly_scoped' || key === 'iguana_necktie') return WEEK_SECONDS * 1000;
  return undefined;
};

/** Any 7-day Claude cap by its usage field, including ones added after the fixed labels were written. */
const CLAUDE_SEVEN_DAY = /^seven_day_([a-z0-9_]+)$/;

/** "Omelette" from `seven_day_omelette`, never the raw field name. */
const claudeFieldName = (suffix: string) => suffix.split('_').filter(Boolean)
  .map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');

/**
 * A Claude window's label from its usage field: the same for its row on the Accounts page and wherever a banked
 * reset names it (what it refills, what blocks it), so both say the same thing. Null for a field that isn't a window.
 */
const claudeWindowLabel = (key: string): string | null => {
  switch (key) {
    case 'five_hour': return quotaText('quota.service.window.fiveHour');
    // Claude Code names the overage-included limit as the weekly one, except on a Fable reset (`claudeGrantLabel`).
    case 'seven_day':
    case 'seven_day_overage_included': return quotaText('quota.service.window.sevenDay');
    case 'seven_day_oauth_apps': return quotaText('quota.service.window.sevenDayOAuth');
    case 'seven_day_opus': return quotaText('quota.service.window.sevenDayOpus');
    case 'seven_day_sonnet': return quotaText('quota.service.window.sevenDaySonnet');
    case 'seven_day_cowork': return quotaText('quota.service.window.sevenDayCowork');
    case 'iguana_necktie': return quotaText('quota.service.window.sevenDayFable');
    default: {
      const suffix = CLAUDE_SEVEN_DAY.exec(key)?.[1];
      return suffix ? quotaText('quota.service.window.sevenDayNamed', { name: claudeFieldName(suffix) }) : null;
    }
  }
};

/** Claude Code's limits, and any other 7-day cap: a reset naming one Arbor also shows as a row can say so. */
const isClaudeResetLimit = (limit: string) => CLAUDE_RESET_LIMITS.includes(limit) || CLAUDE_SEVEN_DAY.test(limit);

const claudeLimits = (value: unknown): string[] => (Array.isArray(value)
  ? value.filter((limit): limit is string => typeof limit === 'string' && isClaudeResetLimit(limit))
  : []);

const CLAUDE_GRANT_TYPES = ['session', 'weekly', 'full'] as const;
/** Narrowest first: the order Claude Code offers them in when no limit says otherwise. */
const CLAUDE_RESET_KINDS: ClaudeResetKind[] = ['session', 'weekly', 'fable', 'full'];
/** The reset made for each limit, which leads when the account is at that limit. */
const CLAUDE_KIND_FOR_LIMIT: Record<string, ClaudeResetKind> = {
  five_hour: 'session', seven_day: 'weekly', seven_day_overage_included: 'fable',
};
/** Fable's weekly allowance, as banked resets name it: the limit an account is at when Fable runs out. */
const CLAUDE_FABLE_LIMIT = 'seven_day_overage_included';

type ClaudeGrant = {
  id: string;
  resetsLeft: number;
  endsAt: string;
  clears: string[];
  paused: boolean;
  usableNow: boolean;
  useRequiresLimit: boolean;
  percentUsed: Record<string, number>;
  blocking: string[];
  /** What Claude says the grant is, when it says. */
  type: 'session' | 'weekly' | 'full' | null;
  /** A Fable reset: it also hands back what Fable used on the weekly limit. */
  givesBackWeekly: boolean;
  /** Claude's own reason the grant can't be used now, when it gives one. */
  unavailableReason: string;
};

const claudeGrantFor = (value: unknown): ClaudeGrant | null => {
  if (!isRecord(value)) return null;
  const id = readString(value, 'id');
  const resetsLeft = numberValue(value.resets_left);
  // Like Claude Code, drop a grant without a valid id or count rather than guess.
  if (!CLAUDE_GRANT_ID.test(id) || resetsLeft === null || !Number.isInteger(resetsLeft) || resetsLeft < 0) return null;
  const percentUsed: Record<string, number> = {};
  if (isRecord(value.percent_used)) {
    for (const [limit, percent] of Object.entries(value.percent_used)) {
      if (isClaudeResetLimit(limit) && typeof percent === 'number'
        && Number.isInteger(percent) && percent >= 0 && percent <= 100) percentUsed[limit] = percent;
    }
  }
  return {
    id,
    resetsLeft,
    endsAt: readString(value, 'ends_at'),
    clears: claudeLimits(value.clears),
    paused: booleanValue(value.paused) ?? false,
    usableNow: booleanValue(value.usable_now) ?? false,
    // Claude Code assumes a reset only works at a limit unless told otherwise.
    useRequiresLimit: booleanValue(value.use_requires_limit) ?? true,
    percentUsed,
    blocking: claudeLimits(value.blocking),
    type: CLAUDE_GRANT_TYPES.find((type) => type === value.type) ?? null,
    givesBackWeekly: booleanValue(value.gives_back_weekly) ?? false,
    unavailableReason: readString(value, 'unavailable_reason'),
  };
};

/** As Claude Code decides it: a Fable reset by what it gives back, then Claude's own type, then what it refills. */
const claudeGrantKind = (grant: ClaudeGrant): ClaudeResetKind => {
  if (grant.givesBackWeekly) return 'fable';
  if (grant.type) return grant.type;
  const fiveHour = grant.clears.includes('five_hour');
  const other = grant.clears.some((limit) => limit !== 'five_hour');
  return fiveHour && !other ? 'session' : other && !fiveHour ? 'weekly' : 'full';
};

/** Whether a grant lifts a limit: it refills it, or it's the weekly limit and the grant hands Fable's share back. */
const claudeGrantLifts = (grant: ClaudeGrant, limit: string) =>
  grant.clears.includes(limit) || (limit === 'seven_day' && grant.givesBackWeekly);

/** A limit's label for a grant. Fable's allowance is the Fable row on a Fable reset; on any other, Claude Code calls it the weekly limit. */
const claudeGrantLabel = (grant: ClaudeGrant, limit: string) => (limit === CLAUDE_FABLE_LIMIT && grant.givesBackWeekly
  ? quotaText('quota.service.window.sevenDayFable')
  : claudeWindowLabel(limit));

const claudeGrantLabels = (grant: ClaudeGrant): string[] => [...new Set([
  ...(grant.givesBackWeekly ? [quotaText('quota.service.window.sevenDayFable')] : []),
  ...grant.clears.map((limit) => claudeGrantLabel(grant, limit)),
].filter((label): label is string => label !== null))];

/** The rows the forecast can plan a grant to refill. Any grant that clears Fable's allowance refills the Fable row. */
const claudeGrantWindows = (grant: ClaudeGrant): string[] => [...new Set([
  ...claudeGrantLabels(grant),
  ...(grant.clears.includes(CLAUDE_FABLE_LIMIT) ? [quotaText('quota.service.window.sevenDayFable')] : []),
])];

const listText = (labels: string[]): string | undefined => {
  const last = labels[labels.length - 1];
  if (last === undefined) return undefined;
  return labels.length === 1 ? last : quotaText('quota.service.list', { items: labels.slice(0, -1).join(', '), last });
};

const earliestGrantEnd = (grants: ClaudeGrant[]) => grants
  .map((grant) => ({ endsAt: grant.endsAt, endsAtMs: quotaResetInstant(grant.endsAt) }))
  .filter((grant): grant is { endsAt: string; endsAtMs: number } => grant.endsAtMs !== undefined)
  .sort((left, right) => left.endsAtMs - right.endsAtMs)[0]?.endsAt;

/**
 * Banked resets from the `cedar_ember` block of a Claude usage reply, read the
 * way Claude Code reads them: grouped by what they refill, one usable reset
 * offered for each kind. A missing block, or an account that isn't eligible,
 * means none are offered, which is not the same as none left.
 */
export const claudeBankedResetFor = (
  payload: unknown,
  nowMs = Date.now(),
): Pick<QuotaState, 'resetCredits' | 'resetCreditsEarliestExpiry' | 'bankedReset'> & { error?: string } => {
  const value = parseBody(payload);
  const block = isRecord(value) ? value.cedar_ember : undefined;
  const eligible = isRecord(block) ? booleanValue(block.eligible) : null;
  if (!isRecord(block) || eligible === null) return {};
  const ineligibleReason = readString(block, 'ineligible_reason');
  if (ineligibleReason === 'unavailable') return { error: quotaText('quota.service.error.bankedResetsUnavailable') };
  const grants = (Array.isArray(block.grants) ? block.grants : [])
    .map(claudeGrantFor)
    .filter((grant): grant is ClaudeGrant => grant !== null);
  const live = grants.filter((grant) => {
    const endsAtMs = quotaResetInstant(grant.endsAt);
    return grant.resetsLeft > 0 && (endsAtMs === undefined || endsAtMs > nowMs);
  });
  const counted = {
    resetCredits: live.reduce((total, grant) => total + grant.resetsLeft, 0),
    resetCreditsEarliestExpiry: earliestGrantEnd(live),
  };
  const byKind = new Map<ClaudeResetKind, ClaudeGrant[]>();
  live.forEach((grant) => byKind.set(claudeGrantKind(grant), [...(byKind.get(claudeGrantKind(grant)) ?? []), grant]));
  const held = (kind: ClaudeResetKind, items: ClaudeGrant[], shown: ClaudeGrant): ClaudeResetOffer => {
    const offer: ClaudeResetOffer = {
      kind,
      count: items.reduce((total, grant) => total + grant.resetsLeft, 0),
      // Only what every reset of the kind refills, so the forecast never plans one that doesn't.
      windows: claudeGrantWindows(shown).filter((label) => items.every((grant) => claudeGrantWindows(grant).includes(label))),
    };
    const expiresAt = earliestGrantEnd(items);
    if (expiresAt) offer.expiresAt = expiresAt;
    const refills = listText(claudeGrantLabels(shown));
    if (refills) offer.refills = refills;
    if (items.every((grant) => grant.givesBackWeekly)) offer.givesBackTo = quotaText('quota.service.window.sevenDay');
    if (items.every((grant) => !grant.useRequiresLimit)) offer.anytime = true;
    return offer;
  };
  if (eligible !== true) {
    // Claude also decides by the client asking. When that is why resets the
    // account has can't be used here, say so instead of hiding them.
    return live.length && ['surface', 'cli_version'].includes(ineligibleReason)
      ? {
        ...counted,
        bankedReset: {
          kinds: CLAUDE_RESET_KINDS.flatMap((kind) => {
            const items = byKind.get(kind);
            return items?.[0] ? [held(kind, items, items[0])] : [];
          }),
          blockedReason: quotaText('quota.bankedReset.blocked.client', { reason: ineligibleReason }),
          blockedHere: true,
        },
      }
      : {};
  }
  const exhausted = claudeLimits(block.exhausted);
  const atLimit = booleanValue(block.at_limit) ?? false;
  const cooldownUntil = quotaResetInstant(block.cooldown_until);
  const coolingDown = cooldownUntil !== undefined && cooldownUntil > nowMs;
  const nextGrantId = readString(block, 'next_grant_id');
  const limitBlocked = (limit: string, givesBack: boolean) => {
    if (limit === 'seven_day' && givesBack) return quotaText('quota.bankedReset.blocked.noFableUsage');
    const label = claudeWindowLabel(limit);
    return label ? quotaText('quota.bankedReset.blocked.limit', { limit: label }) : null;
  };
  const blockedReason = (items: ClaudeGrant[]): string => {
    const givesBack = items.every((grant) => grant.givesBackWeekly);
    if (items.every((grant) => grant.paused)) return quotaText('quota.bankedReset.blocked.paused');
    // Claude's own reason first, then what the rest of the reply implies.
    switch (items.map((grant) => grant.unavailableReason).find(Boolean)) {
      case 'cooldown': return quotaText('quota.bankedReset.blocked.cooldown');
      case 'blocked_five_hour': return limitBlocked('five_hour', givesBack) ?? quotaText('quota.bankedReset.blocked.otherLimit');
      case 'blocked_seven_day': return limitBlocked('seven_day', givesBack) ?? quotaText('quota.bankedReset.blocked.otherLimit');
      case 'blocked_opus': return limitBlocked('seven_day_opus', givesBack) ?? quotaText('quota.bankedReset.blocked.otherLimit');
      case 'blocked_sonnet': return limitBlocked('seven_day_sonnet', givesBack) ?? quotaText('quota.bankedReset.blocked.otherLimit');
      case 'blocked_other': return quotaText('quota.bankedReset.blocked.otherLimit');
      case 'cannot_clear': return quotaText('quota.bankedReset.blocked.cannotClear');
      case 'needs_limit': return quotaText('quota.bankedReset.blocked.needsLimit');
      case 'unavailable': return quotaText('quota.bankedReset.blocked.later');
      default:
    }
    const blocking = items.flatMap((grant) => grant.blocking).map((limit) => limitBlocked(limit, givesBack)).find((reason) => reason !== null);
    if (blocking) return blocking;
    if (coolingDown) return quotaText('quota.bankedReset.blocked.cooldown');
    if (atLimit && !items.some((grant) => exhausted.some((limit) => claudeGrantLifts(grant, limit)))) {
      return quotaText('quota.bankedReset.blocked.cannotClear');
    }
    return items.every((grant) => grant.useRequiresLimit)
      ? quotaText('quota.bankedReset.blocked.needsLimit')
      : quotaText('quota.bankedReset.blocked.later');
  };
  const offers = CLAUDE_RESET_KINDS.flatMap((kind): { offer: ClaudeResetOffer; order: number }[] => {
    const items = byKind.get(kind);
    const first = items?.[0];
    if (!items || !first) return [];
    const usable = items.filter((grant) => grant.usableNow && !grant.paused);
    // Claude's next grant when it is one of these, else the first that can be used, as Claude Code picks.
    const target = usable.find((grant) => grant.id === nextGrantId) ?? usable[0];
    const offer = held(kind, items, target ?? first);
    if (!target) offer.blockedReason = blockedReason(items);
    else {
      offer.grantId = target.id;
      if (target.endsAt) offer.useBy = target.endsAt;
      if (!exhausted.some((limit) => claudeGrantLifts(target, limit))) {
        // A reset that doesn't need a limit can be spent before reaching any it refills.
        if (!target.useRequiresLimit) {
          let most: { limit: string; used: number } | undefined;
          // Claude Code's order breaks ties; caps it doesn't know come after.
          for (const limit of [...CLAUDE_RESET_LIMITS, ...target.clears.filter((item) => !CLAUDE_RESET_LIMITS.includes(item))]) {
            const used = target.percentUsed[limit] as number | undefined;
            if (target.clears.includes(limit) && used !== undefined && (!most || used > most.used)) most = { limit, used };
          }
          const label = most ? claudeGrantLabel(target, most.limit) : null;
          offer.earlyUse = most && label && most.used < 100 ? { percentLeft: 100 - most.used, limit: label } : {};
        }
      } else if (!exhausted.some((limit) => target.clears.includes(limit))) {
        offer.givesBackOnly = true;
      }
    }
    // One that refills the limit the account is at leads, then one spent early, then those that can't be used.
    // Within each, the reset made for that limit comes first and a Fable reset at the weekly limit last: it frees
    // up only what Fable used.
    const tier = !offer.grantId ? 2 : offer.earlyUse ? 1 : 0;
    const within = offer.givesBackOnly ? CLAUDE_RESET_KINDS.length
      : exhausted.some((limit) => CLAUDE_KIND_FOR_LIMIT[limit] === kind) ? -1
        : CLAUDE_RESET_KINDS.indexOf(kind);
    return [{ offer, order: tier * 10 + within }];
  }).sort((left, right) => left.order - right.order).map((item) => item.offer);
  const bankedReset: ClaudeBankedReset = { kinds: offers, weeklyResetsAt: readString(block, 'weekly_resets_at') || undefined };
  if (offers.length && !offers.some((offer) => offer.grantId)) bankedReset.blockedReason = offers[0]?.blockedReason;
  return { ...counted, bankedReset };
};

/** The reset of a kind that can be used now, or with no kind the one to reach for first. */
export const usableClaudeReset = (quota: QuotaState, kind?: ClaudeResetKind): ClaudeResetOffer | undefined =>
  quota.bankedReset?.kinds.find((offer) => offer.grantId !== undefined && (kind === undefined || offer.kind === kind));

/** "Opus" from "Claude Opus 5": a new model version keeps its window's label, and saved choices keyed by it. */
const claudeModelFamily = (name: string) => {
  const family = name.replace(/^claude\s+/i, '').replace(/(?:\s+v?\d[\d.]*)+$/i, '').trim() || name;
  return family.charAt(0).toUpperCase() + family.slice(1);
};

/**
 * Adds the caps Claude added after the fixed labels were written: any other `seven_day_*` window, and every
 * model-scoped weekly limit. Without them a cap that blocks requests would go unseen. A usage field's label already
 * shown keeps its row, and its place, except to a model's own weekly limit under the same label: that one takes it,
 * as Fable's does over the legacy field, unless it's marked inactive (a replaced version's) and the field has a
 * figure. Labels stay the same either way, so saved choices keyed by them hold.
 */
const withClaudeNewCaps = (value: Record<string, unknown>, known: Record<string, string>, shown: QuotaRow[]): QuotaRow[] => {
  const rows = [...shown];
  const at = new Map(rows.map((row, index) => [row.label.toLowerCase(), index]));
  const capRow = (label: string, raw: Record<string, unknown>, used: unknown, windowMs: number | undefined): QuotaRow => ({
    label,
    remainingPercent: remainingFromUsedPercent(used),
    reset: absoluteResetLabel(raw.resets_at ?? raw.resetsAt),
    resetAtMs: quotaResetFor(raw, ['resets_at', 'resetsAt']),
    windowMs,
  });
  const add = (row: QuotaRow) => {
    if (at.has(row.label.toLowerCase())) return;
    at.set(row.label.toLowerCase(), rows.length);
    rows.push(row);
  };
  Object.entries(value).forEach(([key, raw]) => {
    const label = CLAUDE_SEVEN_DAY.test(key) ? claudeWindowLabel(key) : null;
    if (!label || key in known || !isRecord(raw) || numberValue(raw.utilization) === null) return;
    add(capRow(label, raw, raw.utilization, claudeWindowMs(key)));
  });
  const scoped = new Map<string, Record<string, unknown>>();
  (Array.isArray(value.limits) ? value.limits : []).filter(isRecord).forEach((limit) => {
    if (readString(limit, 'kind').toLowerCase() !== 'weekly_scoped' || numberValue(limit.percent) === null) return;
    const scope = isRecord(limit.scope) ? limit.scope : null;
    const name = readString(scope?.model, 'display_name', 'displayName').trim();
    if (!name) return;
    const label = quotaText('quota.service.window.sevenDayNamed', { name: claudeModelFamily(name) });
    const held = scoped.get(label);
    // Like Fable, a model's active limit wins over a stale one.
    if (!held || (held.is_active !== true && limit.is_active === true)) scoped.set(label, limit);
  });
  scoped.forEach((limit, label) => {
    const row = capRow(label, limit, limit.percent, claudeWindowMs('weekly_scoped'));
    const index = at.get(label.toLowerCase());
    if (index === undefined) add(row);
    else if (limit.is_active !== false || rows[index]!.remainingPercent === null) rows[index] = row;
  });
  return rows;
};

const PASSIVE_CLAUDE_UTIL = /^anthropic-ratelimit-unified-(5h|7d(?:_[a-z0-9_]+)?)-utilization$/;
const PASSIVE_CLAUDE_STATUS = /^anthropic-ratelimit-unified-(5h|7d(?:_[a-z0-9_]+)?)-status$/;
const PASSIVE_CLAUDE_RESET = /^anthropic-ratelimit-unified-(5h|7d(?:_[a-z0-9_]+)?)-reset$/;

const passiveClaudeLabel = (windowKey: string): string | null => {
  if (windowKey === '5h') return quotaText('quota.service.window.fiveHour');
  if (windowKey === '7d') return quotaText('quota.service.window.sevenDay');
  if (windowKey === '7d_oi') return quotaText('quota.service.window.sevenDayFable');
  if (windowKey.startsWith('7d_')) return claudeWindowLabel(`seven_day_${windowKey.slice(3)}`);
  return null;
};

const passiveClaudeWindowMs = (windowKey: string): number =>
  windowKey === '5h' ? FIVE_HOUR_SECONDS * 1000 : WEEK_SECONDS * 1000;

/**
 * Reads Claude plan metadata the core captured from Anthropic's OAuth token/profile responses
 * (`organization_type` and `rate_limit_tier` on `/v8/management/credentials`, core 8.1+).
 */
export function passiveClaudePlan(file: AuthFile): string | undefined {
  if (providerForFile(file) !== 'claude') return undefined;
  const orgType = readString(file, 'organization_type', 'organizationType').toLowerCase();
  const tier = readString(file, 'rate_limit_tier', 'rateLimitTier').toLowerCase();
  if (orgType === 'claude_max' || tier.includes('claude_max')) {
    const multiplier = /(\d+)\s*x\b/i.exec(tier);
    return multiplier ? `Max ${multiplier[1]}x` : 'Max';
  }
  if (orgType === 'claude_pro' || tier.includes('claude_pro')) return 'Pro';
  if (orgType === 'claude_team') return 'Team';
  if (orgType === 'claude_enterprise') return 'Enterprise';
  if (orgType === 'claude_free') return 'Free';
  return undefined;
}

/**
 * Reads passive Claude rate-limit headers the core captured from normal inference responses
 * (`file.quota` and `file.model_quotas` on `/v8/management/credentials` or `/v0/management/auth-files`).
 * Lets Arbor keep active accounts' 5-hour and 7-day bars live without polling `/api/oauth/usage`.
 */
export function passiveClaudeQuota(file: AuthFile): { observedAtMs: number; rows: QuotaRow[] } | null {
  if (providerForFile(file) !== 'claude') return null;
  const buckets: Array<{ observedAtMs: number; signals: Record<string, string> }> = [];
  const collect = (raw: unknown) => {
    if (!isRecord(raw)) return;
    const observedAtMs = quotaResetInstant(raw.observed_at ?? raw.observedAt);
    if (observedAtMs === undefined || !isRecord(raw.signals)) return;
    const signals: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.signals)) {
      if (typeof v === 'string' && v.trim()) signals[k.toLowerCase()] = v.trim();
    }
    if (Object.keys(signals).length > 0) buckets.push({ observedAtMs, signals });
  };
  collect(file.quota);
  if (isRecord(file.model_quotas)) {
    Object.values(file.model_quotas).forEach(collect);
  }
  if (!buckets.length) return null;
  // Oldest first so newer observations overwrite older signals for the same window.
  buckets.sort((a, b) => a.observedAtMs - b.observedAtMs);
  const windows = new Map<string, { utilization?: number; status?: string; resetAtMs?: number; observedAtMs: number }>();
  for (const bucket of buckets) {
    for (const [key, value] of Object.entries(bucket.signals)) {
      const utilMatch = PASSIVE_CLAUDE_UTIL.exec(key);
      if (utilMatch) {
        const win = utilMatch[1]!;
        const parsed = numberValue(value);
        if (parsed !== null && parsed >= 0) {
          const entry = windows.get(win) ?? { observedAtMs: bucket.observedAtMs };
          // Anthropic unified utilization headers are 0.0–1.0 fractions (e.g. "0.53").
          entry.utilization = parsed <= 1 ? Math.round(parsed * 10_000) / 100 : parsed;
          entry.observedAtMs = Math.max(entry.observedAtMs, bucket.observedAtMs);
          windows.set(win, entry);
        }
        continue;
      }
      const statusMatch = PASSIVE_CLAUDE_STATUS.exec(key);
      if (statusMatch) {
        const win = statusMatch[1]!;
        const entry = windows.get(win) ?? { observedAtMs: bucket.observedAtMs };
        entry.status = value.toLowerCase();
        entry.observedAtMs = Math.max(entry.observedAtMs, bucket.observedAtMs);
        windows.set(win, entry);
        continue;
      }
      const resetMatch = PASSIVE_CLAUDE_RESET.exec(key);
      if (resetMatch) {
        const win = resetMatch[1]!;
        const resetAtMs = quotaResetInstant(value);
        if (resetAtMs !== undefined) {
          const entry = windows.get(win) ?? { observedAtMs: bucket.observedAtMs };
          entry.resetAtMs = resetAtMs;
          entry.observedAtMs = Math.max(entry.observedAtMs, bucket.observedAtMs);
          windows.set(win, entry);
        }
      }
    }
  }
  const order = (win: string) => (win === '5h' ? 0 : win === '7d' ? 1 : 2);
  const rows: QuotaRow[] = [];
  let observedAtMs = 0;
  for (const [win, data] of [...windows.entries()].sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))) {
    const label = passiveClaudeLabel(win);
    if (!label) continue;
    const remainingPercent = data.utilization !== undefined
      ? remainingFromUsedPercent(data.utilization)
      : data.status === 'rejected'
        ? 0
        : null;
    if (remainingPercent === null) continue;
    if (data.observedAtMs > observedAtMs) observedAtMs = data.observedAtMs;
    rows.push({
      label,
      remainingPercent,
      reset: data.resetAtMs !== undefined ? formatDateTime(data.resetAtMs) : undefined,
      resetAtMs: data.resetAtMs,
      windowMs: passiveClaudeWindowMs(win),
    });
  }
  if (!rows.length || observedAtMs <= 0) return null;
  return { observedAtMs, rows };
}

export const quotaRowsFor = (provider: QuotaProvider, payload: unknown): QuotaRow[] => {
  const value = parseBody(payload);
  if (!isRecord(value)) return [];

  if (provider === 'codex') return codexWindowRows(value);

  if (provider === 'claude') {
    const labels: Record<string, string> = Object.fromEntries(CLAUDE_ROW_FIELDS.map((key) => [key, claudeWindowLabel(key)!]));
    // Every Fable version is one window, so a new version's active limit wins over an old one's or the legacy field.
    const fableCandidates = (Array.isArray(value.limits) ? value.limits : []).filter(isRecord)
      .filter((limit) => {
        const scope = isRecord(limit.scope) ? limit.scope : null;
        const name = readString(scope?.model, 'display_name', 'displayName').trim();
        return readString(limit, 'kind').toLowerCase() === 'weekly_scoped'
          && name !== '' && claudeModelFamily(name).toLowerCase() === 'fable' && numberValue(limit.percent) !== null;
      });
    const fable = fableCandidates.find((limit) => limit.is_active === true) ?? fableCandidates[0];
    const fixed = Object.entries(labels)
      .filter(([key]) => key !== 'iguana_necktie' || !fable)
      .map(([key, label]): QuotaRow | null => {
        const raw = value[key];
        if (!isRecord(raw) || !('utilization' in raw)) return null;
        return {
          label,
          remainingPercent: remainingFromUsedPercent(raw.utilization),
          reset: absoluteResetLabel(raw.resets_at ?? raw.resetsAt),
          resetAtMs: quotaResetFor(raw, ['resets_at', 'resetsAt']),
          windowMs: claudeWindowMs(key),
        };
      })
      .filter((row): row is QuotaRow => row !== null);
    if (fable) fixed.push({
      label: quotaText('quota.service.window.sevenDayFable'),
      remainingPercent: remainingFromUsedPercent(fable.percent),
      reset: absoluteResetLabel(fable.resets_at ?? fable.resetsAt),
      resetAtMs: quotaResetFor(fable, ['resets_at', 'resetsAt']),
      windowMs: claudeWindowMs('weekly_scoped'),
    });
    const rows = withClaudeNewCaps(value, labels, fixed);
    const extraUsage = isRecord(value.extra_usage)
      ? value.extra_usage
      : isRecord(value.extraUsage)
        ? value.extraUsage
        : null;
    if (extraUsage && booleanValue(extraUsage.is_enabled ?? extraUsage.isEnabled) === true) {
      const monthlyLimit = numberValue(extraUsage.monthly_limit ?? extraUsage.monthlyLimit);
      const usedCredits = numberValue(extraUsage.used_credits ?? extraUsage.usedCredits);
      const computedRemaining = monthlyLimit !== null && monthlyLimit > 0 && usedCredits !== null
        ? ((monthlyLimit - usedCredits) / monthlyLimit) * 100
        : null;
      const usedLabel = formatUsdFromCents(usedCredits);
      const limitLabel = formatUsdFromCents(monthlyLimit);
      rows.push({
        label: quotaText('quota.service.extraUsage'),
        remainingPercent:
          remainingFromUsedPercent(extraUsage.utilization)
          ?? clampPercent(computedRemaining),
        detail: usedLabel && limitLabel
          ? quotaText('quota.service.usedOf', { used: usedLabel, limit: limitLabel })
          : undefined,
      });
    }
    return rows;
  }

  if (provider === 'kimi') {
    const items: unknown[] = Array.isArray(value.limits) ? [...value.limits] : [];
    if (isRecord(value.usage)) {
      items.push({ ...value.usage, label: readString(value.usage, 'name', 'title') || quotaText('quota.service.weekly') });
    }
    return items
      .map((raw, index): QuotaRow | null => {
        if (!isRecord(raw)) return null;
        const detail = isRecord(raw.detail) ? raw.detail : raw;
        const limit = numberValue(detail.limit);
        const used = numberValue(detail.used);
        const remaining = numberValue(detail.remaining);
        const usedValue = used ?? (limit !== null && remaining !== null ? limit - remaining : null);
        if (usedValue === null && limit === null) return null;
        const window = isRecord(raw.window) ? raw.window : null;
        const duration = numberValue(window?.duration ?? raw.duration ?? detail.duration);
        const unit = (readString(window, 'timeUnit', 'time_unit')
          || readString(raw, 'timeUnit', 'time_unit')
          || readString(detail, 'timeUnit', 'time_unit')).toLowerCase().replace(/^time_unit_/, '');
        const durationText = duration !== null && duration > 0
          ? unit.startsWith('week')
            ? quotaText('quota.service.duration.days', { count: duration * 7 })
            : unit.startsWith('day')
              ? quotaText('quota.service.duration.days', { count: duration })
              : unit.startsWith('hour')
                ? quotaText('quota.service.duration.hours', { count: duration })
                : unit.startsWith('second')
                  ? quotaText('quota.service.duration.seconds', { count: duration })
                  : duration % 60 === 0
                    ? quotaText('quota.service.duration.hours', { count: duration / 60 })
                    : quotaText('quota.service.duration.minutes', { count: duration })
          : '';
        const durationLabel = durationText
          ? quotaText('quota.service.window.duration', { duration: durationText })
          : '';
        return {
          label:
            readString(raw, 'label', 'name', 'title', 'scope')
            || readString(detail, 'name', 'title', 'scope')
            || durationLabel
            || quotaText('quota.service.limit.numbered', { index: index + 1 }),
          remainingPercent: clampPercent(
            limit !== null && limit > 0
              ? (Math.max(0, limit - (usedValue ?? 0)) / limit) * 100
              : (usedValue ?? 0) > 0
                ? 0
                : null,
          ),
          reset:
            absoluteResetLabel(
              detail.reset_at ?? detail.resetAt ?? detail.reset_time ?? detail.resetTime,
            )
            ?? relativeResetLabel(detail.reset_in ?? detail.resetIn ?? detail.ttl),
          resetAtMs: quotaResetFor(detail, ['reset_at', 'resetAt', 'reset_time', 'resetTime'], ['reset_in', 'resetIn', 'ttl']),
          detail: limit === null ? undefined : `${usedValue ?? 0} / ${limit}`,
        };
      })
      .filter((row): row is QuotaRow => row !== null);
  }

  if (provider === 'xai') {
    if (value.mode === 'paid-health' || value.mode === 'paid-info') return [{
      label: quotaText('quota.service.xaiPaidAccount'),
      remainingPercent: null,
      detail: quotaText(value.mode === 'paid-health'
        ? 'quota.service.xaiPaidHealth' : 'quota.service.xaiPaidQuotaUnavailable'),
    }];
    const build = (payload: unknown) => {
      if (!isRecord(payload)) return null;
      return buildXaiBillingSummary(
        (isRecord(payload.config) ? payload.config : payload) as XaiBillingConfig,
      );
    };
    const billing = isRecord(value.weekly) || isRecord(value.monthly)
      ? mergeXaiBillingSummaries(build(value.weekly), build(value.monthly))
      : build(value);
    if (!billing) return [];
    const rows: QuotaRow[] = [];
    const weeklyReset = {
      reset: absoluteResetLabel(billing.periodEnd),
      resetAtMs: billing.resetAtMs ?? undefined,
    };
    if (billing.periodType === 'weekly'
      && (billing.usagePercent !== null || billing.periodEnd || billing.productUsage.length > 0)) {
      rows.push({
        label: quotaText('quota.service.weekly'),
        remainingPercent: remainingFromUsedPercent(billing.usagePercent),
        ...weeklyReset,
      });
    }
    billing.productUsage.forEach((item) => rows.push({
      label: item.product,
      remainingPercent: remainingFromUsedPercent(item.usagePercent),
    }));
    const monthlyReset = {
      reset: absoluteResetLabel(billing.billingPeriodEnd),
      resetAtMs: quotaResetInstant(billing.billingPeriodEnd),
    };
    const amount = (cap: number | null, used: number | null) => {
      const remaining = cap !== null && used !== null ? Math.max(0, cap - used) : null;
      return cap === null ? formatUsdFromCents(remaining)
        : `${formatUsdFromCents(remaining)} / ${formatUsdFromCents(cap)}`;
    };
    if (billing.onDemandCapCents !== null && billing.onDemandCapCents > 0) {
      rows.push({
        label: quotaText('quota.service.onDemand'),
        remainingPercent: remainingFromUsedPercent(billing.onDemandUsedPercent),
        detail: amount(billing.onDemandCapCents, billing.onDemandUsedCents),
      });
    }
    if (billing.monthlyLimitCents !== null || billing.usedCents !== null || billing.billingPeriodEnd) {
      rows.push({
        label: quotaText('quota.service.monthlyIncluded'),
        remainingPercent: remainingFromUsedPercent(billing.usedPercent),
        detail: amount(billing.monthlyLimitCents, billing.includedUsedCents),
        ...monthlyReset,
      });
    }
    return rows.length > 0 ? rows : [{
      label: quotaText(billing.periodType === 'weekly'
        ? 'quota.service.weekly' : 'quota.service.monthlyIncluded'),
      remainingPercent: null,
    }];
  }
  const nested = parseBody(value.body);
  const summary = !Array.isArray(value.groups) && isRecord(nested) ? nested : value;
  const groups = Array.isArray(summary.groups) ? summary.groups : [];
  return groups.flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.buckets)) return [];
    const order = (bucket: unknown) => {
      const window = readString(bucket, 'window').toLowerCase();
      return ['5h', 'five-hour', 'five_hour'].includes(window) ? 0 : ['weekly', 'week'].includes(window) ? 1 : 2;
    };
    const buckets = [...group.buckets].sort((a, b) => order(a) - order(b));
    const groupLabel = readString(group, 'display_name', 'displayName')
      || quotaText('quota.service.quota');
    const groupDescription = readString(group, 'description');
    return buckets
      .map((bucket, index): QuotaRow | null => {
        if (!isRecord(bucket)) return null;
        const remaining = quotaFraction(bucket.remaining_fraction ?? bucket.remainingFraction);
        if (remaining === null) return null;
        const bucketLabel = readString(bucket, 'display_name', 'displayName', 'window');
        const label = bucketLabel && (buckets.length > 1 || bucketLabel !== groupLabel)
          ? `${groupLabel} · ${bucketLabel}`
          : groupLabel;
        return {
          label: label || quotaText('quota.service.quota.numbered', { index: index + 1 }),
          remainingPercent: remaining * 100,
          reset: absoluteResetLabel(bucket.reset_time ?? bucket.resetTime),
          resetAtMs: quotaResetFor(bucket, ['reset_time', 'resetTime']),
          detail: readString(bucket, 'description') || groupDescription || undefined,
        };
      })
      .filter((row): row is QuotaRow => row !== null);
  });
};

const resolveProjectId = async (file: AuthFile): Promise<string> => {
  const direct = antigravityProjectFor(file);
  if (direct) return direct;
  try {
    // Rust reads the credential file and answers with the id alone; the file's tokens stay out of the webview.
    return await invokeCommand('get_auth_file_project_id', { name: fileName(file) });
  } catch {
    return '';
  }
};

const resolveCodexAccountId = (file: AuthFile): string => codexMetadataFor(file).accountId;

const xaiUserIdFromRecord = (record: Record<string, unknown>): string => {
  const nestedRecords = [record, record.metadata, record.attributes]
    .filter(isRecord);
  for (const source of nestedRecords) {
    const direct = readString(source, 'sub', 'subject', 'user_id', 'userId');
    if (direct) return direct;
    for (const container of [source.oauth, source.user]) {
      if (!isRecord(container)) continue;
      const nested = readString(container, 'sub', 'subject', 'user_id', 'userId', 'id');
      if (nested) return nested;
    }
  }
  return '';
};

const resolveXaiUserId = (file: AuthFile): string =>
  xaiUserIdFromRecord(file);

/**
 * How the core answers when its own request to the provider got nothing back: it couldn't
 * connect, look the host up, finish TLS, or hear back in time.
 */
const coreGotNoAnswer = (reason: unknown) => {
  const failure = readCommandError(reason);
  return failure.kind === 'core' && failure.status === 502 && failure.reason === 'request failed';
};

const MIN_RATE_LIMIT_COOLDOWN_MS = 30_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;

/** Reads an HTTP Retry-After header (seconds or HTTP-date) as a clamped delay in milliseconds. */
export function parseRetryAfterMs(header: unknown, nowMs = Date.now()): number | undefined {
  if (!isRecord(header)) return undefined;
  const raw = Object.entries(header).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
  const value = (Array.isArray(raw) ? raw[0] : raw);
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  let delayMs: number;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    delayMs = Number(text) * 1000;
  } else {
    const atMs = Date.parse(text);
    if (!Number.isFinite(atMs)) return undefined;
    delayMs = atMs - nowMs;
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined;
  return Math.round(Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, delayMs)));
}

/** The core's read request got no answer from the provider host. */
class QuotaUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaUnreachableError';
  }
}

/** A provider answered a limits read with an error status. Its message stays the provider's words. */
class ProviderAnswered extends Error {
  constructor(
    readonly status: number,
    readonly words: string,
    message: string,
    readonly retryAfterDelayMs?: number,
  ) {
    super(message);
    this.name = 'ProviderAnswered';
  }
}

const quotaErrorKindFor = (error: unknown): QuotaErrorKind => {
  if (error instanceof QuotaUnreachableError) return 'unreachable';
  if (error instanceof ProviderAnswered) {
    if (error.status === 429) return 'rate-limit';
    if (error.status === 401 || error.status === 403) return 'auth';
    if (error.status >= 500 && error.status <= 599) return 'server';
  }
  return 'other';
};

/**
 * Why a limits read failed, said plainly: what the provider's status means and what to do, with its own words kept
 * in quotes since they're often the only clue ("account suspended"). Other failures are already Arbor's sentences.
 */
export function quotaFailure(error: unknown): string {
  if (!(error instanceof ProviderAnswered)) return error instanceof Error ? error.message : String(error);
  const { reason, advice } = plainErrorParts(`HTTP ${error.status}`, quotaText);
  const words = error.words.trim().replace(/[.!]+$/, '');
  return [reason, words ? quotaText('quota.service.error.providerSaid', { words }) : '', advice ?? ''].filter(Boolean).join(' ');
}

export const requestQuotaPayload = async (
  authIndex: string,
  url: string,
  header: Record<string, string>,
  method: 'GET' | 'POST' = 'GET',
  data?: string,
  timeoutMs?: number,
  responseClock?: { serverTimeOffsetMs?: number },
) => {
  let response: Record<string, unknown>;
  try {
    response = await managementApi.post<Record<string, unknown>>('/api-call', {
      authIndex,
      method,
      url,
      header,
      data,
    }, { timeoutMs });
  } catch (error) {
    // A read that got no answer at all says where it couldn't get to. A POST may have landed anyway.
    if (method === 'GET' && coreGotNoAnswer(error)) {
      throw new QuotaUnreachableError(quotaText('quota.service.error.unreachable', { host: url.split('/')[2] ?? '' }));
    }
    throw error;
  }
  const status = Number(response.status_code ?? response.statusCode ?? 0);
  if (status < 200 || status >= 300) {
    throw new ProviderAnswered(
      status,
      apiCallWords(response),
      apiCallErrorMessage(response),
      status === 429 ? parseRetryAfterMs(response.header) : undefined,
    );
  }
  if (responseClock) {
    const header = isRecord(response.header) ? response.header : {};
    const raw = Object.entries(header).find(([key]) => key.toLowerCase() === 'date')?.[1];
    const serverTime = quotaResetInstant(Array.isArray(raw) ? raw[0] : raw);
    responseClock.serverTimeOffsetMs = serverTime === undefined ? undefined : serverTime - Date.now();
  }
  return parseBody(response.body ?? response.bodyText);
};

const callXaiPaidHealth = async (authIndex: string): Promise<unknown> => {
  const header = { Authorization: 'Bearer $TOKEN$', accept: 'application/json' };
  const [profile, chat] = await Promise.allSettled([
    requestQuotaPayload(authIndex, 'https://api.x.ai/v1/me', header, 'GET', undefined, 15_000),
    requestQuotaPayload(authIndex, 'https://api.x.ai/v1/chat/completions', {
      ...header, 'Content-Type': 'application/json',
    }, 'POST', JSON.stringify({
      model: 'grok-4.5',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    }), 15_000),
  ]);
  if (chat.status === 'rejected') throw chat.reason;
  const record = profile.status === 'fulfilled' && isRecord(profile.value) ? profile.value : {};
  return {
    mode: 'paid-health', plan_type: 'Paid',
    userId: readString(record, 'user_id', 'userId') || undefined,
    teamId: readString(record, 'team_id', 'teamId') || undefined,
  };
};
const callXaiQuota = async (file: AuthFile): Promise<unknown> => {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingAuthIndex'));
  if (isPaidXaiFile(file)) return callXaiPaidHealth(authIndex);
  const header = { ...headersByProvider.xai };
  const userId = await resolveXaiUserId(file);
  if (userId) header['x-userid'] = userId;
  const [weekly, monthly] = await Promise.allSettled([
    requestQuotaPayload(authIndex, XAI_WEEKLY_URL, header),
    requestQuotaPayload(authIndex, endpointByProvider.xai, header),
  ]);
  const payload = {
    weekly: weekly.status === 'fulfilled' ? weekly.value : null,
    monthly: monthly.status === 'fulfilled' ? monthly.value : null,
  };
  if (quotaRowsFor('xai', payload).length > 0) return payload;
  const billingError = weekly.status === 'rejected' && monthly.status === 'rejected'
    ? weekly.reason : new Error(quotaText('quota.service.error.unrecognized'));
  try {
    return await callXaiPaidHealth(authIndex);
  } catch {
    throw billingError;
  }
};

const booleanValue = (value: unknown): boolean | null => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : null;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
  }
  return null;
};

const resolveClaudePlan = (payload: unknown): string | undefined => {
  if (!isRecord(payload)) return undefined;
  const account = isRecord(payload.account) ? payload.account : null;
  const organization = isRecord(payload.organization) ? payload.organization : null;
  if (booleanValue(account?.has_claude_max) === true) {
    // The tier reads like `default_claude_max_20x`.
    const tier = /(\d+)\s*x\b/i.exec(readString(organization, 'rate_limit_tier'));
    return tier ? `Max ${tier[1]}x` : 'Max';
  }
  if (booleanValue(account?.has_claude_pro) === true) return 'Pro';
  if (
    readString(organization, 'organization_type').toLowerCase() === 'claude_team'
    && readString(organization, 'subscription_status').toLowerCase() === 'active'
  ) return 'Team';
  if (
    booleanValue(account?.has_claude_max) === false
    && booleanValue(account?.has_claude_pro) === false
  ) return 'Free';
  return undefined;
};

/**
 * The provider says the account has no paid plan: a Claude or ChatGPT subscription that was canceled, paused or left
 * to lapse falls back to the free plan, and its limits read fails or comes back near nothing.
 */
export const onFreePlan = (provider: QuotaProvider | null | undefined, plan: string | undefined): boolean =>
  (provider === 'claude' || provider === 'codex') && plan?.trim().toLowerCase() === 'free';

/**
 * How long a paid Claude account's plan and prepaid credits stay cached between routine limit checks:
 * plans rarely change, and skipping /profile + /prepaid/credits keeps routine refreshes to one Anthropic call.
 */
export const CLAUDE_ACCOUNT_CACHE_MS = 60 * 60_000;
type CachedClaudeAccount = { plan?: string; usageCredits?: UsageCredits; fetchedAtMs: number };
const claudeAccountCache = new Map<string, CachedClaudeAccount>();

const freshClaudeAccount = (key: string, nowMs = Date.now()): CachedClaudeAccount | undefined => {
  const cached = claudeAccountCache.get(key);
  if (!cached || nowMs - cached.fetchedAtMs >= CLAUDE_ACCOUNT_CACHE_MS) return undefined;
  return cached;
};

/** Drops cached Claude profile/credits for credentials no longer in the core's listing. */
export function pruneClaudeAccountCache(validKeys: Set<string>) {
  for (const key of claudeAccountCache.keys()) {
    if (!validKeys.has(key)) claudeAccountCache.delete(key);
  }
}

/** Moves cached Claude profile/credits when a credential file is renamed. */
export function renameClaudeAccountCacheKeys(renames: { from: string; to: string }[]) {
  for (const { from, to } of renames) {
    const moved = claudeAccountCache.get(from);
    if (from === to || !moved) continue;
    claudeAccountCache.delete(from);
    if (!claudeAccountCache.has(to)) claudeAccountCache.set(to, moved);
  }
}

/** Clears cached Claude account profiles, for tests. */
export const clearClaudeAccountCache = () => { claudeAccountCache.clear(); };

const loadClaudeAccount = async (file: AuthFile): Promise<{ plan?: string; usageCredits?: UsageCredits }> => {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) return {};
  let profile: unknown;
  try {
    profile = await requestQuotaPayload(authIndex, CLAUDE_PROFILE_URL, headersByProvider.claude);
  } catch {
    return {};
  }
  const organization = readString(isRecord(profile) ? profile.organization : null, 'uuid');
  // Most accounts hold no prepaid credits, so a failed read only leaves the balance out.
  const usageCredits = /^[A-Za-z0-9_-]{1,64}$/.test(organization)
    ? await requestQuotaPayload(
      authIndex,
      claudePrepaidCreditsUrl(organization),
      { ...headersByProvider.claude, 'x-organization-uuid': organization },
      'GET',
      undefined,
      8_000,
    ).then(claudeUsageCreditsFor, () => undefined)
    : undefined;
  return { plan: resolveClaudePlan(profile), usageCredits };
};

const loadAntigravityPlan = async (file: AuthFile): Promise<string | undefined> => {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) return undefined;
  try {
    const payload = await requestQuotaPayload(
      authIndex,
      ANTIGRAVITY_CODE_ASSIST_URL,
      headersByProvider.antigravity,
      'POST',
      JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
    );
    if (!isRecord(payload)) return undefined;
    const currentTier = isRecord(payload.currentTier)
      ? payload.currentTier
      : isRecord(payload.current_tier)
        ? payload.current_tier
        : null;
    const paidTier = isRecord(payload.paidTier)
      ? payload.paidTier
      : isRecord(payload.paid_tier)
        ? payload.paid_tier
        : null;
    const effectiveTier = readString(paidTier, 'id') ? paidTier : currentTier;
    const tierId = readString(effectiveTier, 'id').toLowerCase();
    const tierName = readString(effectiveTier, 'name');
    const knownPlans: Record<string, string> = {
      'free-tier': 'Free',
      'g1-pro-tier': 'Pro',
      'g1-ultra-tier': 'Ultra',
      'g1-ultra-lite-tier': 'Ultra Lite',
    };
    return knownPlans[tierId] || tierName || tierId || undefined;
  } catch {
    return undefined;
  }
};

async function callUpstreamQuota(
  file: AuthFile,
  provider: QuotaProvider,
  resolvedCodexAccountId?: string,
  responseClock?: { serverTimeOffsetMs?: number },
): Promise<unknown> {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingAuthIndex'));
  const header = { ...headersByProvider[provider] };
  if (provider === 'codex') {
    const accountId = resolvedCodexAccountId ?? await resolveCodexAccountId(file);
    if (accountId) header['Chatgpt-Account-Id'] = accountId;
  }
  const project = provider === 'antigravity' ? await resolveProjectId(file) : '';
  if (provider === 'antigravity' && !project) {
    throw new Error(quotaText('quota.service.error.missingProject'));
  }
  const urls = provider === 'antigravity'
    ? [endpointByProvider.antigravity, 'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary', 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary']
    : [endpointByProvider[provider]];
  // The last failure as it was thrown, so a provider's refusal is still told apart from Arbor's own sentences.
  let lastError: unknown = null;
  let hadSuccessfulResponse = false;
  for (const url of urls) {
    try {
      const payload = await requestQuotaPayload(
        authIndex,
        url,
        header,
        provider === 'antigravity' ? 'POST' : 'GET',
        project ? JSON.stringify({ project }) : undefined,
        undefined,
        provider === 'antigravity' ? responseClock : undefined,
      );
      if (provider === 'antigravity') {
        hadSuccessfulResponse = true;
        if (quotaRowsFor('antigravity', payload).length === 0) {
          lastError = new Error(quotaText('quota.service.error.antigravityEmpty'));
          continue;
        }
      }
      return payload;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(quotaText(hadSuccessfulResponse ? 'quota.service.error.upstreamEmpty' : 'quota.service.error.noResponse'));
}

const requestCodexResetCredits = async (file: AuthFile, accountId: string): Promise<Record<string, unknown>> => {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingResetAuthIndex'));
  const header: Record<string, string> = {
    ...headersByProvider.codex,
    Accept: 'application/json',
    'OpenAI-Beta': 'codex-1',
    Originator: 'Codex Desktop',
  };
  if (accountId) header['Chatgpt-Account-Id'] = accountId;
  const payload = await requestQuotaPayload(authIndex, CODEX_RESET_CREDITS_URL, header, 'GET', undefined, 8_000);
  if (!isRecord(payload) || !['credits', 'available_count', 'availableCount', 'applicable_available_count', 'applicableAvailableCount'].some((key) => key in payload)) {
    throw new Error(quotaText('quota.service.error.resetCreditsInvalid'));
  }
  return payload;
};

const callCodexResetCredits = async (file: AuthFile, accountId: string) =>
  codexResetCreditDetailsFor(await requestCodexResetCredits(file, accountId));

const callClaudeBankedReset = async (file: AuthFile): Promise<ReturnType<typeof claudeBankedResetFor>> => {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingResetAuthIndex'));
  const payload = await requestQuotaPayload(authIndex, CLAUDE_BANKED_RESETS_URL, claudeCodeHeaders, 'GET', undefined, 8_000);
  if (!isRecord(payload) || !CLAUDE_USAGE_FIELDS.some((field) => field in payload)) {
    throw new Error(quotaText('quota.service.error.bankedResetsInvalid'));
  }
  return claudeBankedResetFor(payload);
};

/**
 * Reads Claude's usage windows and banked resets in one request (the way Claude Code does), rather than hitting
 * `/api/oauth/usage` twice in parallel and burning through Anthropic's tight per-account rate limit. Falls back to the
 * bare usage URL only when the banked-reset query params are rejected (400/404) or return unrecognized data — never on
 * 429, auth, 5xx or network failures.
 */
async function callClaudeUsage(file: AuthFile, force = false): Promise<{
  payload: unknown;
  bankedReset: ReturnType<typeof claudeBankedResetFor> | null;
  bankedResetError?: string;
}> {
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingAuthIndex'));
  const bypass: Record<string, string> = force ? { 'Cache-Control': 'no-cache' } : {};
  let bankedResetError: string | undefined;
  try {
    const payload = await requestQuotaPayload(authIndex, CLAUDE_BANKED_RESETS_URL, { ...claudeCodeHeaders, ...bypass });
    if (isRecord(payload) && quotaRowsFor('claude', payload).length > 0) {
      return { payload, bankedReset: claudeBankedResetFor(payload) };
    }
    bankedResetError = quotaText('quota.service.error.bankedResetsInvalid');
  } catch (error) {
    if (!(error instanceof ProviderAnswered && (error.status === 400 || error.status === 404))) {
      throw error;
    }
    bankedResetError = error.message;
  }
  const fallback = await requestQuotaPayload(authIndex, endpointByProvider.claude, { ...headersByProvider.claude, ...bypass });
  return { payload: fallback, bankedReset: null, bankedResetError };
}

/**
 * Claude accounts offered banked resets since launch. Most accounts never are,
 * so a failed check is only worth reporting on these.
 */
const claudeBankedResetAccounts = new Set<string>();

async function loadQuotaSnapshot(file: AuthFile, options: { force?: boolean } = {}): Promise<QuotaState> {
  const provider = providerForFile(file);
  if (!provider) {
    return {
      status: 'error',
      rows: [],
      error: quotaText('quota.service.error.unsupportedProvider'),
      errorKind: 'other',
    };
  }
  const key = quotaKey(file);
  const cachedClaudeAccount = provider === 'claude' && !options.force ? freshClaudeAccount(key) : undefined;
  // Read beside the limits when uncached, and kept when they fail: an account whose plan lapsed still answers for its profile.
  const claudeAccountPromise = provider === 'claude'
    ? (cachedClaudeAccount ? Promise.resolve(cachedClaudeAccount) : loadClaudeAccount(file).catch(() => null))
    : Promise.resolve(null);
  try {
    // A turned-off account is read too: the core keeps its sign-in fresh, and Accounts shows its limits grayed out.
    const codexMetadata = provider === 'codex' ? codexMetadataFor(file) : undefined;
    const codexAccountId = codexMetadata?.accountId || '';
    const responseClock: { serverTimeOffsetMs?: number } = {};
    const claudePromise = provider === 'claude' ? callClaudeUsage(file, options.force === true) : Promise.resolve(null);
    const payloadPromise = provider === 'claude'
      ? claudePromise.then((reply) => reply?.payload)
      : provider === 'xai'
        ? callXaiQuota(file)
        : callUpstreamQuota(file, provider, codexAccountId, responseClock);
    const planPromise = provider === 'antigravity' ? loadAntigravityPlan(file) : Promise.resolve(undefined);
    let resetCreditsError: string | undefined;
    const resetCreditsPromise = provider === 'codex'
      ? callCodexResetCredits(file, codexAccountId).catch((error) => {
        resetCreditsError = error instanceof Error ? error.message : String(error);
        return null;
      })
      : Promise.resolve(null);
    const [payload, claudeReply, antigravityPlan, claudeAccount, resetCreditDetails] = await Promise.all([
      payloadPromise,
      claudePromise,
      planPromise,
      claudeAccountPromise,
      resetCreditsPromise,
    ]);
    const bankedReset = claudeReply?.bankedReset ?? null;
    const bankedResetError = claudeReply?.bankedResetError;
    const detectedPlan = claudeAccount?.plan ?? passiveClaudePlan(file) ?? antigravityPlan;
    const rows = quotaRowsFor(provider, payload);
    if (rows.length === 0) {
      return {
        status: 'error',
        rows: [],
        error: quotaText('quota.service.error.unrecognized'),
        errorKind: 'other',
        plan: detectedPlan,
      };
    }
    const fetchedAt = Date.now();
    if (provider === 'claude') {
      if (!cachedClaudeAccount) {
        if (claudeAccount?.plan && !onFreePlan('claude', claudeAccount.plan)) {
          claudeAccountCache.set(key, {
            plan: claudeAccount.plan,
            usageCredits: claudeAccount.usageCredits,
            fetchedAtMs: fetchedAt,
          });
        } else if (claudeAccount?.plan) {
          claudeAccountCache.delete(key);
        }
      }
      if (bankedReset?.resetCredits !== undefined) claudeBankedResetAccounts.add(key);
      else if (bankedReset && !bankedReset.error) claudeBankedResetAccounts.delete(key);
      const failure = bankedResetError ?? bankedReset?.error;
      if (failure && claudeBankedResetAccounts.has(key)) resetCreditsError = failure;
    }
    const resetCredits = provider === 'codex'
      ? resetCreditDetails?.availableCount ?? codexResetCreditsFor(payload)
      : bankedReset?.resetCredits;
    const usageCreditDetails = provider === 'codex' && isRecord(payload)
      ? codexResetCreditDetailsFor(payload.rate_limit_reset_credits ?? payload.rateLimitResetCredits)
      : {};
    return {
      status: 'success',
      rows,
      plan: detectedPlan
        ?? (readString(isRecord(payload) ? payload : {}, 'plan_type', 'planType') || codexMetadata?.plan),
      subscriptionActiveUntil: codexMetadata?.subscriptionActiveUntil,
      resetCreditsError,
      resetCreditsApplicable: provider === 'codex'
        ? usageCreditDetails.applicableAvailableCount ?? resetCreditDetails?.applicableAvailableCount ?? resetCredits
        : undefined,
      resetCredits,
      resetCreditsEarliestExpiry: resetCreditDetails?.earliestExpiry ?? bankedReset?.resetCreditsEarliestExpiry,
      bankedReset: bankedReset?.bankedReset,
      usageCredits: provider === 'codex' ? codexUsageCreditsFor(parseBody(payload)) : claudeAccount?.usageCredits,
      serverTimeOffsetMs: responseClock.serverTimeOffsetMs,
      fetchedAt,
    };
  } catch (error) {
    const errorKind = quotaErrorKindFor(error);
    const plan = (await claudeAccountPromise)?.plan ?? passiveClaudePlan(file);
    if (provider === 'claude' && (errorKind === 'auth' || onFreePlan('claude', plan))) {
      claudeAccountCache.delete(key);
    }
    const retryAfterMs = error instanceof ProviderAnswered && error.retryAfterDelayMs !== undefined
      ? Date.now() + error.retryAfterDelayMs
      : undefined;
    return {
      status: 'error',
      rows: [],
      error: quotaFailure(error),
      errorKind,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      plan,
    };
  }
}

const createRedeemRequestId = () => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
};

async function consumeCodexResetCreditSnapshot(file: AuthFile): Promise<QuotaState> {
  if (providerForFile(file) !== 'codex') {
    throw new Error(quotaText('quota.service.error.codexResetOnly'));
  }
  if (booleanValue(file.disabled) === true) throw new Error(quotaText('quota.fileDisabled'));
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingConsumeAuthIndex'));
  const header = {
    ...headersByProvider.codex,
  };
  const accountId = await resolveCodexAccountId(file);
  if (accountId) header['Chatgpt-Account-Id'] = accountId;
  // T3 Code also keys a redemption by the ChatGPT account, so both apps send one credit under one id.
  // Not fileName(): its stand-in for a file with no name is the same for every such file.
  const account = accountId || readString(file, 'name') || authIndex;
  // An unconfirmed try is kept per login, not per account id: every seat of a ChatGPT Team workspace shares that
  // id, and one seat's redemption must never be resent, or settled, through another's.
  const attempt = `${account}:${quotaKey(file)}`;
  const finish = async (
    status: 'success' | 'not-used' | 'error',
    message: string,
    warning?: string,
  ): Promise<QuotaState> => ({
    ...await loadQuotaSnapshot(file),
    actionResult: { action: 'reset', status, message, ...(warning ? { warning } : {}) },
  });

  // Trying again soon after an unconfirmed redemption resends it unchanged, even
  // if the credit it named has since left the list because it was spent.
  const retry = unsettledCodexRedeem(attempt);
  let redeem: UnsettledCodexRedeem;
  if (retry) {
    redeem = retry;
  } else {
    // Without the list, Codex picks the credit and the kept id stands in for a derived one.
    const credit = await requestCodexResetCredits(file, accountId).then((payload) => nextCodexResetCredit(payload), () => undefined);
    redeem = credit
      ? {
        requestId: await codexRedeemRequestId(account, credit.id).catch(() => createRedeemRequestId()),
        creditId: credit.id,
        atMs: Date.now(),
      }
      : { requestId: createRedeemRequestId(), atMs: Date.now() };
  }
  rememberCodexRedeem(attempt, redeem);
  const unsettled = (error = '') => finish('error', quotaText(
    retry ? 'quota.codexReset.result.stillUnconfirmed' : 'quota.codexReset.result.unconfirmed',
    { detail: error ? ` ${error}` : '' },
  ));

  let response: Record<string, unknown>;
  try {
    response = await managementApi.post<Record<string, unknown>>('/api-call', {
      authIndex,
      method: 'POST',
      url: CODEX_RESET_CREDITS_CONSUME_URL,
      header,
      data: JSON.stringify({
        redeem_request_id: redeem.requestId,
        ...(redeem.creditId ? { credit_id: redeem.creditId } : {}),
      }),
    }, { timeoutMs: 25_000 });
  } catch (error) {
    // The redemption may have reached Codex before the reply was lost.
    return unsettled(plainErrorReason(error, quotaText));
  }
  const httpStatus = Number(response.status_code ?? response.statusCode ?? 0);
  if (httpStatus === 401 || httpStatus === 403 || (httpStatus === 429 && !retry)) {
    // Refused, so nothing was spent now. An earlier try whose reply was lost stays unknown.
    if (!retry) settleCodexRedeem(attempt);
    return finish('not-used', quotaText(httpStatus === 429 ? 'quota.codexReset.result.rateLimited' : 'quota.codexReset.result.auth'));
  }
  if (httpStatus < 200 || httpStatus >= 300) return unsettled(quotaText('quota.reset.providerAnswered', { message: apiCallErrorMessage(response).replace(/\.+$/, '') }));
  const outcome = codexConsumeOutcome(parseBody(response.body ?? response.bodyText));
  if (!outcome) return unsettled();
  settleCodexRedeem(attempt);
  if (outcome === 'nothing_to_reset') {
    return finish('not-used', quotaText(retry ? 'quota.codexReset.result.nothingToResetAfterRetry' : 'quota.codexReset.result.nothingToReset'));
  }
  if (outcome === 'no_credit') {
    return finish('not-used', quotaText(retry ? 'quota.codexReset.result.noCreditAfterRetry' : 'quota.codexReset.result.noCredit'));
  }
  const proxyTold = await clearProxyRest(authIndex);
  return finish(
    'success',
    quotaText(outcome === 'reset'
      ? 'quota.codexReset.result.reset'
      : retry ? 'quota.codexReset.result.earlierReset' : 'quota.codexReset.result.alreadyRedeemed'),
    proxyTold ? undefined : quotaText('quota.codexReset.result.proxyNotTold'),
  );
}

/**
 * The core keeps resting an account until the reset time it saw when the account hit its limit, whatever refills it
 * sooner. This clears that rest in the core alone (nothing goes to the provider), so it routes again now. False when
 * the core couldn't be told.
 */
export const clearProxyRest = (authIndex: string): Promise<boolean> =>
  managementApi.post('/reset-quota', { auth_index: authIndex }, { timeoutMs: 10_000 }).then(() => true, () => false);

const CLAUDE_CLAIM_RESULTS = ['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unavailable'];
/** How long Claude Code keeps an unconfirmed claim's request id for a retry. */
const CLAUDE_UNSETTLED_CLAIM_MS = 600_000;
/**
 * Claims with an unknown outcome, by account. Trying the same reset again soon
 * after reuses the request id, so Claude sees the same claim and can't spend
 * a second reset on it.
 */
const unsettledClaudeClaims = new Map<string, { grantId: string; requestId: string; atMs: number }>();

async function claimClaudeBankedResetSnapshot(
  file: AuthFile,
  expected: { grantId: string; earlyUse: boolean },
): Promise<QuotaState> {
  if (providerForFile(file) !== 'claude') throw new Error(quotaText('quota.service.error.claudeResetOnly'));
  if (booleanValue(file.disabled) === true) throw new Error(quotaText('quota.fileDisabled'));
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  if (!authIndex) throw new Error(quotaText('quota.service.error.missingConsumeAuthIndex'));
  if (!CLAUDE_GRANT_ID.test(expected.grantId)) throw new Error(quotaText('quota.service.error.bankedResetsInvalid'));
  const key = quotaKey(file);
  const finish = async (
    status: 'success' | 'not-used' | 'error',
    message: string,
    refresh = true,
  ): Promise<QuotaState> => ({
    ...(refresh ? await loadQuotaSnapshot(file, { force: true }) : { status: 'error' as const, rows: [] }),
    actionResult: { action: 'reset', status, message },
  });
  // A reset that went through refills limits the core is still resting the account for.
  const refilled = async (message: string): Promise<QuotaState> => {
    const proxyTold = await clearProxyRest(authIndex);
    const state = await finish('success', message);
    return proxyTold || !state.actionResult ? state : { ...state, actionResult: { ...state.actionResult, warning: quotaText('quota.codexReset.result.proxyNotTold') } };
  };

  // Claim only the reset that was confirmed, and only while the limits still
  // match the confirmation: a reset spent before reaching a limit is gone.
  let organization: string;
  let weeklyResetsAt: string | undefined;
  let fable = false;
  try {
    const [current, profile] = await Promise.all([
      callClaudeBankedReset(file),
      requestQuotaPayload(authIndex, CLAUDE_PROFILE_URL, headersByProvider.claude),
    ]);
    if (current.error) throw new Error(current.error);
    const offered = current.bankedReset?.kinds.find((offer) => offer.grantId === expected.grantId);
    if (!offered || (offered.earlyUse !== undefined && !expected.earlyUse)) {
      return finish('not-used', quotaText('quota.bankedReset.result.changed'));
    }
    weeklyResetsAt = current.bankedReset?.weeklyResetsAt;
    fable = offered.kind === 'fable';
    organization = readString(isRecord(profile) ? profile.organization : null, 'uuid');
  } catch (error) {
    return finish('not-used', quotaText('quota.bankedReset.result.checkFailed', {
      error: error instanceof Error ? error.message : String(error),
    }), false);
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(organization)) {
    return finish('not-used', quotaText('quota.bankedReset.result.noOrganization'), false);
  }

  const earlier = unsettledClaudeClaims.get(key);
  const retry = earlier && earlier.grantId === expected.grantId
    && Date.now() - earlier.atMs < CLAUDE_UNSETTLED_CLAIM_MS ? earlier : undefined;
  const requestId = retry?.requestId ?? createRedeemRequestId();
  const unsettled = (error = '') => {
    unsettledClaudeClaims.set(key, { grantId: expected.grantId, requestId, atMs: retry?.atMs ?? Date.now() });
    return finish('error', quotaText(retry ? 'quota.bankedReset.result.stillUnconfirmed' : 'quota.bankedReset.result.unconfirmed', {
      detail: error ? ` ${error}` : '',
    }));
  };
  let response: Record<string, unknown>;
  try {
    response = await managementApi.post<Record<string, unknown>>('/api-call', {
      authIndex,
      method: 'POST',
      url: claudeResetClaimUrl(organization),
      header: claudeCodeHeaders,
      data: JSON.stringify({ program: 'cedar_ember', grant_id: expected.grantId, request_id: requestId }),
    }, { timeoutMs: 25_000 });
  } catch (error) {
    // The claim may have reached Claude before the reply was lost.
    return unsettled(plainErrorReason(error, quotaText));
  }
  const httpStatus = Number(response.status_code ?? response.statusCode ?? 0);
  if (httpStatus === 429) {
    return retry
      ? finish('error', quotaText('quota.bankedReset.result.unconfirmed', { detail: '' }))
      : finish('not-used', quotaText('quota.bankedReset.result.rateLimited'));
  }
  if (httpStatus === 401 || httpStatus === 403) return finish('not-used', quotaText('quota.bankedReset.result.auth'));
  if (httpStatus < 200 || httpStatus >= 300) return unsettled(quotaText('quota.reset.providerAnswered', { message: apiCallErrorMessage(response).replace(/\.+$/, '') }));
  const body = parseBody(response.body ?? response.bodyText);
  if (!isRecord(body)) return unsettled();
  const result = readString(body, 'result');
  const outcome = CLAUDE_CLAIM_RESULTS.includes(result) ? result : 'unavailable';
  if (outcome === 'unavailable') return unsettled();
  // A cooldown after an unconfirmed claim may be that claim still going through.
  if (outcome !== 'cooldown' || !retry) unsettledClaudeClaims.delete(key);
  switch (outcome) {
    case 'reset': {
      const weekly = readString(body, 'weekly_resets_at') || weeklyResetsAt;
      // A Fable reset refills less than "limits reset" promises, so it says what came back.
      return refilled(weekly
        ? quotaText(fable ? 'quota.bankedReset.result.resetFableWeekly' : 'quota.bankedReset.result.resetWeekly', { time: formatQuotaTimestamp(weekly) })
        : quotaText(fable ? 'quota.bankedReset.result.resetFable' : 'quota.bankedReset.result.reset'));
    }
    case 'already_used':
      return retry
        ? refilled(quotaText('quota.bankedReset.result.earlierReset'))
        : finish('not-used', quotaText('quota.bankedReset.result.alreadyUsed'));
    case 'cooldown':
      return finish('not-used', quotaText(retry ? 'quota.bankedReset.result.cooldownAfterRetry' : 'quota.bankedReset.result.cooldown'));
    case 'not_limited':
      return finish('not-used', quotaText(retry ? 'quota.bankedReset.result.goneAfterRetry' : 'quota.bankedReset.result.notLimited'));
    default:
      return finish('not-used', quotaText(retry ? 'quota.bankedReset.result.goneAfterRetry' : 'quota.bankedReset.result.gone'));
  }
}

const quotaRequests = new Map<string, Promise<QuotaState>>();
const quotaMutationRequests = new Map<string, Promise<QuotaState>>();

export function loadQuota(file: AuthFile, options: { force?: boolean } = {}): Promise<QuotaState> {
  const key = quotaKey(file);
  const reset = quotaMutationRequests.get(key);
  if (reset) return reset.catch((error): QuotaState => ({
    status: 'error', rows: [], error: error instanceof Error ? error.message : String(error), errorKind: 'other',
  }));
  const existing = quotaRequests.get(key);
  if (existing) return existing;
  const request = loadQuotaSnapshot(file, options).finally(() => {
    if (quotaRequests.get(key) === request) quotaRequests.delete(key);
  });
  quotaRequests.set(key, request);
  return request;
}

function runQuotaMutation(file: AuthFile, mutate: () => Promise<QuotaState>): Promise<QuotaState> {
  const key = quotaKey(file);
  const existing = quotaMutationRequests.get(key);
  if (existing) return existing;
  const request = (async () => {
    await quotaRequests.get(key);
    return mutate();
  })().finally(() => {
    if (quotaMutationRequests.get(key) === request) quotaMutationRequests.delete(key);
  });
  quotaMutationRequests.set(key, request);
  return request;
}

export function consumeCodexResetCredit(file: AuthFile): Promise<QuotaState> {
  return runQuotaMutation(file, () => consumeCodexResetCreditSnapshot(file));
}

/** Uses the Claude banked reset that was confirmed. `earlyUse` is whether the confirmation warned it would be spent early. */
export function claimClaudeBankedReset(file: AuthFile, expected: { grantId: string; earlyUse: boolean }): Promise<QuotaState> {
  return runQuotaMutation(file, () => claimClaudeBankedResetSnapshot(file, expected));
}
