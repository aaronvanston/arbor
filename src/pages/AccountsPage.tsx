import { lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertCircle, ArrowUpDown, ArrowUpRight, Check, ChevronDown, ChevronRight, FolderOpen, GripVertical, Import, KeyRound, Layers, MoreHorizontal, Pencil, Play, Plus, PowerOff, RotateCcw, TriangleAlert } from '../components/ui/icons';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent, type Modifier } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useConfirmation } from '../components/ConfirmationDialog';
import { QuotaActionFeedback } from '../components/QuotaActionFeedback';
import { ProviderStatusBanner } from '../components/ProviderStatusBanner';
import { canResetQuota, resetClaudeQuotaWithConfirmation, resetCodexQuotaWithConfirmation, resetUnconfirmed } from '../services/quotaActions';
import { formatQuotaReset, useQuotaClock } from '../services/quotaTime';
import { codexResetEarlyUse, resetReadyFor } from '../services/resetReadiness';
import { resetKindCount, resetKindName } from '../services/resetKinds';
import { plainError } from '../services/plainError';
import { reorderAnnouncements } from '../services/reorderAnnouncements';
import { formatSoon, formatWhen } from '../lib/format';
import {
  fileName,
  formatQuotaTimestamp,
  idleQuota,
  onFreePlan,
  providerForFile,
  quotaKey,
  usableClaudeReset,
  type AuthFile,
  type ClaudeResetKind,
  type QuotaProvider,
  type QuotaRow,
  type QuotaState,
} from '../services/quotaService';
import { useQuotaCache } from '../services/quotaCache';
import { accountsGap, ensureAccountsLoaded, refreshAccountQuotas, setAccountsError, useLiveAccounts } from '../services/accountsStore';
import { authFileAvailability, isOAuthCredentialFile, type AuthFileAvailability } from '../services/authFiles';
import { AuthFileFix, AuthFileMenuItems, AuthFileStatus, useAuthFileCommands, type AuthFileCommands } from '../components/AuthFileCommands';
import { profileTargetFor, resolveAccountProfile, useAccountProfiles, type ResolvedProfile } from '../services/accountProfiles';
import { moveKey, setAccountOrder, sortByOrder, useAccountOrder } from '../services/accountOrder';
import { ProviderMark } from '../components/identity/Identity';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';
import { formatPoolPercent } from '../components/LimitForecastChart';
import { LimitForecastPanel } from '../components/LimitForecastPanel';
import { outOfPool, shelfReason, useShelf } from '../services/accountShelf';
import { formatResetCountdown, providerLabel } from '../services/providerLimits';
import { capForRow, capOf, useAccountReserves, useReserveFailures, type AccountCap, type PausedAccount } from '../services/accountReserves';
import { byReturn, capHold, heldUp, limitBars, placeAccounts, type LimitBar, type PlacedAccount } from '../services/accountRows';
import { accountStanding, measureOf, shortWindowName, type Standing } from '../services/limitWindows';
import { resumeAccount } from '../services/accountPause';
import { useShortcut } from '../hooks/useShortcuts';
import { WithShortcut } from '../components/ShortcutKbd';
import { ReserveChip } from '../components/ReserveControl';
import { AccountProfileDialog, type ProfileTarget } from '../components/AccountProfileDialog';
import { LimitUsageDialog, type LimitUsageTarget } from '../components/LimitUsageDialog';
import { limitScope, type LimitScope } from '../services/limitUsage';
import { evenPace } from '../services/limitPace';
import { normalizeAuthIndex, readBoolean } from '../services/managementApi';
import { clearFocusRequest, requestFocus, useFocusRequest } from '../focusRequests';
import { useI18n } from '../i18n';
import { accountsView, isAccountsTab, sessionsView, type AccountsParams, type AccountsTabId, type AppView } from '../navigation';
import { addAccount } from '../services/addAccount';
import type { ViewChange } from '../services/viewHistory';
import {
  buildHeadline,
  displayRows,
  isStaleQuota,
  resolveHeadlineWindow,
  setHeadlineWindow,
  toggleHiddenWindow,
  useAccountLimitPrefs,
  meteredWindowLabels,
  windowLabels,
} from '../services/accountLimits';
import { Page, PageBody, PageBreadcrumb, PageTopbar } from '../components/layout/page';
import { AccountSignInsPage } from './AccountSignIns';
import { SettingsBlock, SettingsSection } from '../components/layout/settings';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { AccountsEmpty } from '../components/AccountsEmpty';
import { Menu, MenuCheckboxItem, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from '../components/ui/popover';
import { chipVariants } from '../components/ui/chip';
import { RefreshIcon } from '../components/ui/refresh-icon';
import { Skeleton } from '../components/ui/skeleton';
import { Spinner } from '../components/ui/spinner';
import { Toggle, ToggleGroup } from '../components/ui/toggle-group';
import { Tooltip, TooltipPopup, TooltipTrigger } from '../components/ui/tooltip';
import { cn } from '../lib/utils';

/**
 * Value, which was Usage's Capacity: the Usage page's range and capacity report, so it loads with that page's module
 * the first time it's opened.
 */
/** Routing: where each account stands for routing, loaded the first time it's opened. */
const AccountsRoutingPage = lazy(() => import('./AccountsRoutingPage').then((module) => ({ default: module.AccountsRoutingPage })));
const UsageRecordsPage = lazy(() => import('./UsageRecordsPage').then((module) => ({ default: module.UsageRecordsPage })));

/** The view Accounts was last left on, for opening it without naming one. */
const VIEW_KEY = 'arbor.accounts.view.v1';
function savedView(): AccountsTabId {
  try {
    const saved = localStorage.getItem(VIEW_KEY);
    return isAccountsTab(saved) ? saved : 'limits';
  } catch {
    return 'limits';
  }
}

/**
 * Accounts: each account's limits, or what each subscription is worth at API prices against what it costs. A view
 * that doesn't name one opens the one last open, which is written into the view so Back returns to it.
 */
export function AccountsPage({ params, onNavigate, onViewChange }: {
  params?: AccountsParams;
  onNavigate?: (view: AppView) => void;
  onViewChange?: (view: AppView, how?: ViewChange) => void;
}) {
  const tab = isAccountsTab(params?.tab) ? params.tab : savedView();
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  useEffect(() => {
    if (params?.tab !== tab) onViewChangeRef.current?.(accountsView({ tab }));
    try {
      localStorage.setItem(VIEW_KEY, tab);
    } catch {
      // Remembered where storage allows.
    }
  }, [params?.tab, tab]);
  if (tab === 'value') return <UsageRecordsPage key="value" variant="value" onNavigate={onNavigate} />;
  if (tab === 'sign-ins') return <AccountSignInsPage onNavigate={onNavigate} />;
  if (tab === 'routing') return <AccountsRoutingPage onNavigate={onNavigate} />;
  return <AccountLimitsPage onNavigate={onNavigate} />;
}

const providerMeta: Record<QuotaProvider, { label: string }> = {
  claude: { label: 'Claude' },
  codex: { label: 'Codex' },
  kimi: { label: 'Kimi' },
  xai: { label: 'xAI' },
  antigravity: { label: 'Antigravity' },
};
const providerOrder: QuotaProvider[] = ['claude', 'codex', 'antigravity', 'xai', 'kimi'];
/** Rows only move up and down within their provider list. */
const verticalOnly: Modifier = ({ transform }) => ({ ...transform, x: 0 });

type Account = { file: AuthFile; quota: QuotaState; key: string; fileName: string; name: string; profile: ResolvedProfile };
type Paused = { file: AuthFile; quota: QuotaState; key: string; name: string; profile: ResolvedProfile; paused: PausedAccount };
/** An account turned off by hand. */
type Off = Omit<Paused, 'paused'>;
const percentTone = (percent: number | null) =>
  percent === null ? 'bg-muted-foreground/30' : percent <= 10 ? 'bg-error' : percent <= 30 ? 'bg-warning' : 'bg-success';
/** Row actions stay hidden until the row is hovered or one of them has focus. */
const hoverReveal = 'opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100';

function AccountLimitsPage({ onNavigate }: { onNavigate?: (view: AppView) => void }) {
  const { t } = useI18n();
  const { askConfirmation } = useConfirmation();
  const { files, disabled, listing, listedAt, loading, loaded, refreshing, error } = useLiveAccounts();
  const quotas = useQuotaCache();
  const profiles = useAccountProfiles();
  const order = useAccountOrder();
  const reserves = useAccountReserves();
  const shelf = useShelf();
  const reserveFailures = useReserveFailures();
  // For the bars' key alone, which only needs to know whether a cap holds something back about now.
  const now = useQuotaClock();
  const { hidden: hiddenWindows, headline: headlineWindows } = useAccountLimitPrefs();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [profileTarget, setProfileTarget] = useState<ProfileTarget | null>(null);
  const [limitTarget, setLimitTarget] = useState<LimitUsageTarget | null>(null);
  const [reordering, setReordering] = useState<QuotaProvider | null>(null);
  const querying = Object.values(quotas).some((quota) => quota.status === 'loading');
  const setError = setAccountsError;
  // Turning accounts on and off, their priorities and models, signing in again, deleting and importing: what Settings'
  // Auth Files page did, now beside each account.
  const commands = useAuthFileCommands(listing);
  // Each credential's state as of the listing, which says when it was built.
  const availabilityOf = useCallback(
    (file: AuthFile) => authFileAvailability(file, listedAt.receivedAtMs, listedAt.observedAt),
    [listedAt],
  );

  const refreshFiles = refreshAccountQuotas;

  const resetCodexQuota = useCallback(async (file: AuthFile, quota: QuotaState) => {
    setError('');
    const early = codexResetEarlyUse(quota);
    try {
      await resetCodexQuotaWithConfirmation(file, () => askConfirmation({
        title: t('quota.reset'),
        message: t('quota.confirm.title', { name: fileName(file) }),
        confirmText: t('quota.confirm.button'),
        details: [
          { label: t('quota.resetCredits'), value: String(quota.resetCredits ?? '—') },
          { label: t('quota.confirm.applicableLabel'), value: String(quota.resetCreditsApplicable ?? '—') },
          { label: t('quota.earliestExpiry'), value: formatQuotaTimestamp(quota.resetCreditsEarliestExpiry) },
        ],
        warning: [
          early ? t('quota.confirm.early', { limit: early.limit, percent: early.percentLeft }) : null,
          t('quota.confirm.warning'),
        ].filter(Boolean).join(' '),
      }));
    } catch (requestError) {
      setError(plainError(requestError, t));
    }
  }, [askConfirmation, setError, t]);

  // Uses one kind of banked reset, or with none given the one that leads: the reset made for the limit the account is at.
  const resetClaudeQuota = useCallback(async (file: AuthFile, quota: QuotaState, kind?: ClaudeResetKind) => {
    setError('');
    const offer = usableClaudeReset(quota, kind);
    if (!offer) return;
    const early = offer.earlyUse;
    const reset = resetKindName(t, offer.kind);
    try {
      await resetClaudeQuotaWithConfirmation(file, () => askConfirmation({
        title: t('quota.bankedReset.useKind', { reset }),
        message: offer.refills
          ? t('quota.bankedReset.confirm.messageRefills', { reset, limits: offer.refills, name: fileName(file) })
          : t('quota.bankedReset.confirm.message', { reset, name: fileName(file) }),
        confirmText: t('quota.confirm.button'),
        details: [
          { label: t('quota.bankedReset.confirm.left'), value: resetKindCount(t, offer.kind, offer.count) },
          { label: t('quota.useBy'), value: formatQuotaTimestamp(offer.useBy ?? offer.expiresAt) },
          ...(quota.bankedReset?.weeklyResetsAt
            ? [{ label: t('quota.bankedReset.confirm.weekly'), value: formatQuotaTimestamp(quota.bankedReset.weeklyResetsAt) }]
            : []),
        ],
        warning: [
          // A Fable reset reads like a weekly one, so what it leaves alone is said before it's spent.
          offer.givesBackOnly ? t('quota.bankedReset.confirm.givesBackOnly')
            : offer.givesBackTo ? t('quota.bankedReset.givesBack', { limit: offer.givesBackTo }) : null,
          !early ? null : early.limit && early.percentLeft !== undefined
            ? t('quota.bankedReset.confirm.early', { limit: early.limit, percent: early.percentLeft })
            : t('quota.bankedReset.confirm.earlyNoNumber'),
          t('quota.bankedReset.confirm.warning', { reset }),
        ].filter(Boolean).join(' '),
      }), offer.kind);
    } catch (requestError) {
      setError(plainError(requestError, t));
    }
  }, [askConfirmation, setError, t]);

  const grouped = useMemo(() => {
    const groups = new Map<QuotaProvider, Account[]>();
    files.forEach((file) => {
      const provider = providerForFile(file);
      if (!provider) return;
      const key = quotaKey(file);
      const rawName = fileName(file);
      const profile = resolveAccountProfile(key, rawName, profiles[key]);
      const items = groups.get(provider) ?? [];
      items.push({ file, quota: quotas[key] ?? idleQuota(), key, fileName: rawName, name: profile.name, profile });
      groups.set(provider, items);
    });
    // Accounts that are off: those Arbor paused at their cap, which come back by themselves, and those turned off by hand.
    const pausedGroups = new Map<QuotaProvider, Paused[]>();
    const offGroups = new Map<QuotaProvider, Off[]>();
    disabled.forEach((file) => {
      const key = quotaKey(file);
      const paused = reserves.paused[key];
      const provider = providerForFile(file);
      if (!provider) return;
      const profile = resolveAccountProfile(key, fileName(file), profiles[key]);
      const quota = quotas[key] ?? idleQuota();
      if (paused) pausedGroups.set(provider, [...(pausedGroups.get(provider) ?? []), { file, quota, key, name: profile.name, profile, paused }]);
      else offGroups.set(provider, [...(offGroups.get(provider) ?? []), { file, quota, key, name: profile.name, profile }]);
    });
    return providerOrder.flatMap((provider) => {
      const listed = groups.get(provider) ?? [];
      const paused = sortByOrder(pausedGroups.get(provider) ?? [], order[provider], (item) => item.key);
      const off = sortByOrder(offGroups.get(provider) ?? [], order[provider], (item) => item.key);
      if (!listed.length && !paused.length && !off.length) return [];
      const items = sortByOrder(listed, order[provider], (account) => account.key);
      // Accounts paused at their cap keep their windows' columns and count toward the headline grayed out: they're
      // still part of the pool. Shelved ones are out of it, so they're in neither.
      const labels = windowLabels([...items, ...paused]);
      const hidden = hiddenWindows[provider] ?? [];
      const headlineLabel = resolveHeadlineWindow(provider, labels.filter((label) => !hidden.includes(label)), headlineWindows[provider]);
      return [{
        provider,
        accounts: items,
        paused,
        off,
        labels,
        metered: meteredWindowLabels([...items, ...paused]),
        hidden,
        headline: buildHeadline(items, headlineLabel, paused, provider),
      }];
    });
  }, [files, disabled, quotas, profiles, order, hiddenWindows, headlineWindows, reserves.paused]);

  // An account chosen in the search palette is scrolled to and marked for a moment.
  const focus = useFocusRequest('account');
  const [flash, setFlash] = useState<string | null>(null);
  useEffect(() => {
    if (!focus || !loaded) return;
    clearFocusRequest('account');
    setFlash(focus);
    // After this render lays the row out.
    window.setTimeout(() => {
      document.querySelector(`[data-account-key="${window.CSS.escape(focus)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 0);
  }, [focus, loaded]);
  // A provider's limit alert opens on that provider's accounts.
  const providerFocus = useFocusRequest('provider');
  useEffect(() => {
    if (!providerFocus || !loaded) return;
    clearFocusRequest('provider');
    window.setTimeout(() => {
      document.querySelector(`[data-accounts-provider="${window.CSS.escape(providerFocus)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 0);
  }, [providerFocus, loaded]);
  useEffect(() => {
    if (!flash) return;
    // As long as the row-highlight animation in styles.css.
    const timer = window.setTimeout(() => setFlash(null), 1_600);
    return () => window.clearTimeout(timer);
  }, [flash]);

  const reorder = useCallback((provider: QuotaProvider, keys: string[], event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setAccountOrder(provider, moveKey(keys, String(active.id), String(over.id)));
  }, []);

  // Turned-off accounts too, whose limits show grayed out.
  const refreshAll = () => void refreshFiles([...files, ...disabled]);
  const refreshDisabled = loading || refreshing || querying || files.length + disabled.length === 0;
  useShortcut('page.refresh', () => {
    if (!refreshDisabled) refreshAll();
  });

  const gap = accountsGap({ loaded, error, files, disabled });

  return (
    <Page width="main">
      <PageTopbar
        actions={
          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger render={<Button variant="outline" size="sm" onClick={refreshAll} disabled={refreshDisabled} focusableWhenDisabled />}>
                <RefreshIcon refreshing={refreshing || querying} />
                {refreshing || querying ? t('accounts.refreshing') : t('accounts.refreshAll')}
              </TooltipTrigger>
              <TooltipPopup><WithShortcut id="page.refresh">{t('accounts.refreshAll')}</WithShortcut></TooltipPopup>
            </Tooltip>
            <Menu>
              <MenuTrigger render={<Button variant="outline" size="icon-sm" aria-label={t('accounts.moreActions')} />}>
                <MoreHorizontal />
              </MenuTrigger>
              <MenuPopup className="min-w-56">
                <MenuItem disabled={!commands.hasModelsProviders} onClick={commands.providerModels}>
                  <Layers />
                  {t('authFiles.models.globalButton')}
                </MenuItem>
                <MenuItem disabled={commands.busy} onClick={() => void commands.openFolder()}>
                  <FolderOpen />
                  {t('authFiles.openDirectory')}
                </MenuItem>
              </MenuPopup>
            </Menu>
            <Button variant="outline" size="sm" onClick={commands.importFiles} disabled={commands.busy}>
              <Import />
              {t('authFiles.import')}
            </Button>
            {onNavigate ? (
              <Button size="sm" onClick={() => addAccount(onNavigate)}>
                <Plus />
                {t('accounts.add')}
              </Button>
            ) : null}
          </div>
        }
      >
        <PageBreadcrumb segments={[t('accounts.title'), t('tree.accounts.limits')]} />
      </PageTopbar>
      <PageBody gap="gap-6">
        {commands.dialogs}
        <AccountProfileDialog target={profileTarget} onClose={() => setProfileTarget(null)} />
        <LimitUsageDialog
          target={limitTarget}
          onClose={() => setLimitTarget(null)}
          onOpenSession={onNavigate ? (id) => onNavigate(sessionsView({ session: id })) : undefined}
        />
        {error ? <Alert variant="error" icon={<AlertCircle />}><AlertDescription>{error}</AlertDescription></Alert> : null}
        <ProviderStatusBanner />
        {gap === 'loading' ? (
          <SettingsSection title={t('accounts.title')} description={t('accounts.description')}>
            {Array.from({ length: 3 }, (_, index) => (
              <SettingsBlock key={index} className="flex items-center gap-3" aria-hidden="true">
                <Skeleton className="size-9 rounded-lg" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-44" />
                  <Skeleton className="h-3 w-64" />
                </div>
              </SettingsBlock>
            ))}
          </SettingsSection>
        ) : grouped.length === 0 && gap ? (
          <SettingsSection title={t('accounts.title')}>
            {/* The list's own error is in the alert above. Accounts Arbor paused at a cap are listed, so only accounts
                turned off by hand leave it empty while there are some. */}
            <AccountsEmpty
              gap={gap}
              icon={<KeyRound />}
              description={t('accounts.empty.description')}
              retrying={loading}
              onRetry={() => void ensureAccountsLoaded()}
              onNavigate={onNavigate}
              onImport={commands.importFiles}
            />
          </SettingsSection>
        ) : (
          <>
            {/* Turned-off accounts still show their limits, grayed, so with every one off the page would look in use. */}
            {gap === 'off' ? (
              <Alert variant="warning" icon={<PowerOff />}>
                <AlertTitle>{t('accounts.off.title')}</AlertTitle>
                <AlertDescription>{t('accounts.off.page')}</AlertDescription>
              </Alert>
            ) : null}
            {grouped.map(({ provider, accounts, paused, off, labels, metered, hidden, headline }) => {
              const columns = labels.filter((label) => !hidden.includes(label));
              const measures = metered.filter((label) => !hidden.includes(label));
              const isReordering = reordering === provider;
              const placed = placeAccounts(provider, accounts, headline.label, availabilityOf);
              const layout = layoutFor(columns);
              const usable = placed.filter((item) => !item.out);
              const capFor = (account: Account) => (isOAuthCredentialFile(account.file) ? capOf(reserves, account.key) : undefined);
              const row = (item: PlacedAccount<Account>) => (
                <AccountRow
                  key={item.account.key}
                  placed={item}
                  provider={provider}
                  columns={columns}
                  headline={headline.label}
                  flash={flash === item.account.key}
                  cap={capFor(item.account)}
                  commands={commands}
                  reordering={isReordering}
                  onRefresh={() => void refreshFiles([item.account.file])}
                  onEdit={() => setProfileTarget(profileTargetFor(item.account.file, profiles))}
                  onExplain={(limit, scope) => setLimitTarget({
                    account: item.account.key,
                    authIndex: normalizeAuthIndex(item.account.file.auth_index ?? item.account.file.authIndex),
                    accountName: item.account.name,
                    profile: item.account.profile,
                    row: limit,
                    scope,
                  })}
                  onReset={provider === 'codex'
                    ? () => void resetCodexQuota(item.account.file, item.account.quota)
                    : provider === 'claude' ? (kind) => void resetClaudeQuota(item.account.file, item.account.quota, kind) : undefined}
                />
              );
              // Accounts that are out, in the order they come back: those at a limit, and those Arbor paused at their cap.
              const out = byReturn([
                ...placed.filter((item) => item.out).map((item) => ({ backAtMs: item.backAtMs, node: row(item) })),
                ...paused.map((item) => ({
                  backAtMs: item.paused.resumeAtMs,
                  node: (
                    <PausedRow
                      key={item.key}
                      item={item}
                      provider={provider}
                      columns={columns}
                      headline={headline.label}
                      cap={capOf(reserves, item.key)}
                      failure={reserveFailures[item.key]}
                      flash={flash === item.key}
                      availability={availabilityOf(item.file)}
                      commands={commands}
                      onEdit={() => setProfileTarget(profileTargetFor(item.file, profiles))}
                    />
                  ),
                })),
              ]);
              const names = columns.map((label) => shortWindowName(provider, label));
              // Said only while some bar has a pale part to explain.
              const pale = (quota: QuotaState, standing: Standing, cap: AccountCap | null, isOut: boolean) =>
                limitBars(provider, displayRows(quota), columns, headline.label, standing, { cap, nowMs: now, out: isOut }).some((bar) => heldUp(bar) > 0);
              const paleShown = placed.some((item) => pale(item.account.quota, item.standing, capFor(item.account) ?? null, item.out))
                || paused.some((item) => pale(item.quota, { state: 'unread' }, null, true));
              return (
              <SettingsSection
                key={provider}
                title={
                  <span className="inline-flex items-center gap-2" title={t('accounts.description')} data-accounts-provider={provider}>
                    <ProviderMark provider={provider} decorative className="size-4" />
                    {providerMeta[provider].label}
                  </span>
                }
                headerAction={
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {measures.length > 1 && headline.label && !isReordering ? (
                      <ToggleGroup
                        variant="segmented"
                        value={[headline.label]}
                        onValueChange={(value) => { const next = value[0]; if (next) setHeadlineWindow(provider, next); }}
                        aria-label={t('forecast.window.label', { provider: providerMeta[provider].label })}
                        className="max-w-full flex-wrap"
                      >
                        {measures.map((label) => {
                          const measure = measureOf(provider, label, labels);
                          return <Toggle key={label} value={label} title={label}>{measure.kind === 'any' ? t('accounts.measure.any') : measure.name}</Toggle>;
                        })}
                      </ToggleGroup>
                    ) : null}
                    {isReordering ? (
                      <Button size="sm" aria-pressed onClick={() => setReordering(null)}>
                        <Check />
                        {t('accounts.reorder.done')}
                      </Button>
                    ) : accounts.length > 1 || metered.length > 0 ? (
                      <Menu>
                        <MenuTrigger render={<Button variant="ghost-muted" size="icon-sm" aria-label={t('accounts.section.more', { provider: providerMeta[provider].label })} />}>
                          <MoreHorizontal />
                        </MenuTrigger>
                        <MenuPopup align="end" className="min-w-64">
                          {accounts.length > 1 ? (
                            <>
                              <MenuItem onClick={() => setReordering(provider)}>
                                <ArrowUpDown />
                                {t('accounts.reorder.button')}
                              </MenuItem>
                              {metered.length > 0 ? <MenuSeparator /> : null}
                            </>
                          ) : null}
                          {metered.length > 0 ? (
                            <MenuGroup>
                              <MenuGroupLabel>{t('accounts.windows.visible')}</MenuGroupLabel>
                              {metered.map((label) => {
                                const visible = !hidden.includes(label);
                                return (
                                  <MenuCheckboxItem
                                    key={label}
                                    checked={visible}
                                    disabled={visible && headline.label === label}
                                    onCheckedChange={() => toggleHiddenWindow(provider, label)}
                                  >
                                    <span className={cn('min-w-0 flex-1 truncate', !visible && 'text-muted-foreground')}>{label}</span>
                                  </MenuCheckboxItem>
                                );
                              })}
                            </MenuGroup>
                          ) : null}
                        </MenuPopup>
                      </Menu>
                    ) : null}
                  </div>
                }
              >
                {accounts.length || headline.off ? (
                  <LimitForecastPanel
                    provider={provider}
                    providerName={providerMeta[provider].label}
                    headline={headline}
                    measure={headline.label ? measureOf(provider, headline.label, labels) : null}
                    usable={{ now: usable.length, total: accounts.length + paused.length }}
                    outUntil={Object.fromEntries([
                      ...placed.filter((item) => item.out).map((item) => [item.account.key, item.backAtMs ?? null] as const),
                      ...paused.map((item) => [item.key, item.paused.resumeAtMs] as const),
                    ])}
                    loading={accounts.some((account) => account.quota.status === 'loading')}
                    resting={Object.fromEntries(paused.map((item) => [item.key, { pausedAtMs: item.paused.pausedAtMs, resumeAtMs: item.paused.resumeAtMs }]))}
                    out={outOfPool(shelf, off.map((item) => item.key))}
                    resettable={(key, reset) => {
                      const account = accounts.find((item) => item.key === key);
                      return account !== undefined && resetReadyFor(account.file, account.quota, reset) !== null;
                    }}
                    onReset={provider === 'codex' || provider === 'claude' ? (key, reset) => {
                      const account = accounts.find((item) => item.key === key);
                      if (!account) return;
                      void (provider === 'codex' ? resetCodexQuota(account.file, account.quota) : resetClaudeQuota(account.file, account.quota, reset));
                    } : undefined}
                    onOpenSettings={onNavigate ? () => {
                      requestFocus('setting', 'appearance.forecast-model');
                      onNavigate({ kind: 'settings', page: 'appearance' });
                    } : undefined}
                  />
                ) : null}
                <div className="@container py-1.5" style={{ '--limit-columns': `minmax(11rem, 1.3fr) repeat(${Math.max(1, columns.length)}, minmax(0, 1fr)) 3.5rem` } as CSSProperties} data-limit-rows>
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    modifiers={[verticalOnly]}
                    accessibility={reorderAnnouncements(
                      accounts.map((account) => account.key),
                      (id) => accounts.find((account) => account.key === id)?.name ?? String(id),
                      t,
                    )}
                    onDragEnd={(event) => reorder(provider, accounts.map((account) => account.key), event)}
                  >
                    <SortableContext items={accounts.map((account) => account.key)} strategy={verticalListSortingStrategy}>
                      {isReordering ? placed.map(row) : (
                        <>
                          {usable.length ? <GroupHeading label={t('accounts.group.usable')} names={names} layout={layout} /> : null}
                          {usable.map(row)}
                          {out.length ? <GroupHeading label={t('accounts.group.out')} names={usable.length ? undefined : names} layout={layout} /> : null}
                          {out.map((item) => item.node)}
                        </>
                      )}
                    </SortableContext>
                  </DndContext>
                  {!isReordering && paleShown ? (
                    <p className="flex items-center gap-2 px-4 pt-1.5 pb-1 text-xs text-muted-foreground">
                      <span className="relative block h-1.5 w-7 overflow-hidden rounded-full bg-input/60 dark:bg-input" aria-hidden="true">
                        <span className="absolute inset-y-0 start-0 w-full bg-success opacity-30" />
                        <span className="absolute inset-y-0 start-0 w-1/3 bg-success" />
                      </span>
                      {t('accounts.rows.key')}
                    </p>
                  ) : null}
                  {off.length && !isReordering ? (
                    <OffBlock
                      items={off}
                      divided={accounts.length + paused.length > 0}
                      provider={provider}
                      columns={columns}
                      availabilityOf={availabilityOf}
                      commands={commands}
                      flash={flash}
                      onEdit={(item) => setProfileTarget(profileTargetFor(item.file, profiles))}
                    />
                  ) : null}
                </div>
              </SettingsSection>
              );
            })}
          </>
        )}
      </PageBody>
    </Page>
  );
}

const lowerFirst = (value: string) => value.charAt(0).toLowerCase() + value.slice(1);

/**
 * Where a row turns from stacked (its name, then its limits under it) to one line with a column per limit: sooner
 * with few limits, later with many, so a bar never gets too short to read. Whole class names, for Tailwind to find.
 */
const ROW_LAYOUT = {
  few: {
    grid: '@xl:grid-cols-(--limit-columns)',
    bars: '@xl:contents',
    cell: '@xl:col-start-auto @xl:row-start-auto',
    wide: 'hidden @xl:block',
    narrow: '@xl:hidden',
  },
  many: {
    grid: '@3xl:grid-cols-(--limit-columns)',
    bars: '@3xl:contents',
    cell: '@3xl:col-start-auto @3xl:row-start-auto',
    wide: 'hidden @3xl:block',
    narrow: '@3xl:hidden',
  },
} as const;
type RowLayout = (typeof ROW_LAYOUT)[keyof typeof ROW_LAYOUT];
const layoutFor = (columns: string[]): RowLayout => (columns.length <= 3 ? ROW_LAYOUT.few : ROW_LAYOUT.many);
const ROW_GRID = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5';

/** A group of rows' name, and over the first group the limits' names, one above each column of bars. */
function GroupHeading({ label, names, layout }: { label: string; names?: string[]; layout: RowLayout }) {
  return (
    <div className={cn(ROW_GRID, layout.grid, 'px-4 pt-2.5 pb-0.5 text-xs text-muted-foreground')}>
      <h3 className="font-normal">{label}</h3>
      {names?.map((name) => <span key={name} className={cn('min-w-0 truncate', layout.wide)}>{name}</span>)}
    </div>
  );
}

/** A row's limits: a bar for each column the account reports, and a gap where it doesn't so the columns hold. */
function LimitBars({ bars, provider, cap, now, layout, dim, onExplain }: {
  bars: Array<LimitBar | null>;
  provider: QuotaProvider;
  cap: AccountCap | null;
  now: number;
  layout: RowLayout;
  /** Fades the bars: readings held over from an earlier check, or being read again. */
  dim?: string;
  onExplain?: (row: QuotaRow, scope: LimitScope) => void;
}) {
  if (!bars.some((bar) => bar !== null)) return null;
  return (
    <div className={cn('col-span-2 row-start-2 grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-x-4 gap-y-1.5', layout.bars)}>
      {bars.map((bar, index) => (bar
        ? <LimitBarCell key={bar.row.label} bar={bar} name={shortWindowName(provider, bar.row.label)} cap={cap} now={now} layout={layout} className={dim} onExplain={onExplain} />
        : <span key={index} className={layout.wide} aria-hidden="true" />))}
    </div>
  );
}

/**
 * One limit on a row: a bar and what's left. Solid is what can be spent right now; pale is there but held up, by the
 * wider limit, a cap or an account that's out. The reset time, the even pace and the cap are in its tooltip; opening
 * it shows what used the limit.
 */
function LimitBarCell({ bar, name, cap, now, layout, className, onExplain }: {
  bar: LimitBar;
  /** The limit's short name, said beside the bar where the row has no column headings. */
  name: string;
  cap: AccountCap | null;
  now: number;
  layout: RowLayout;
  className?: string;
  onExplain?: (row: QuotaRow, scope: LimitScope) => void;
}) {
  const { t } = useI18n();
  const { row, left, solid, counted } = bar;
  const capped = cap !== null && counted ? capForRow(row, cap, now) : null;
  const marker = capped ? 100 - capped.percent : null;
  const pace = counted ? evenPace(row.remainingPercent, row.resetAtMs, row.windowMs, now) : null;
  const reset = formatQuotaReset(row.resetAtMs, row.reset, now);
  const animated = useAnimatedNumber(left, 1);
  const percent = animated === null ? null : Math.round(animated);
  const held = heldUp(bar);
  const scope = onExplain ? limitScope(row) : null;
  const hints = [
    left === null ? row.label : t('accounts.segment.aria', { name: row.label, percent: Math.round(left) }),
    held ? t('accounts.window.held', { percent: Math.round(held) }) : '',
    reset ? t('accounts.window.resets', { time: reset }) : '',
    row.detail ?? '',
    pace ? t('accounts.pace.even', { percent: Math.round(pace.evenPercent) }) : '',
    marker !== null ? t(capped?.eased ? 'reserves.markerEased' : 'reserves.marker', { percent: Math.round(marker) }) : '',
  ].filter(Boolean);
  const tone = counted ? percentTone(left) : 'bg-muted-foreground/40';
  const content = (
    <>
      <span className={cn('max-w-24 min-w-12 shrink-0 truncate text-muted-foreground', layout.narrow)} title={row.label}>{name}</span>
      <span className="relative block h-1.5 min-w-6 flex-1 overflow-hidden rounded-full bg-input/60 dark:bg-input">
        {held ? <span className={cn('absolute inset-y-0 start-0 opacity-30', tone)} style={{ width: `${left ?? 0}%` }} /> : null}
        <span className={cn('absolute inset-y-0 start-0 transition-[width] duration-500 ease-out', tone)} style={{ width: `${solid}%` }} />
      </span>
      <strong
        className={cn(
          'w-8 shrink-0 text-end font-medium tabular-nums',
          !counted || left === null ? 'text-muted-foreground' : left <= 0 ? 'text-error-foreground' : 'text-foreground',
        )}
      >
        {percent === null ? '—' : formatPoolPercent(percent)}
      </strong>
    </>
  );
  const tooltip = (
    <TooltipPopup className="flex-col items-start gap-0.5">
      {hints.map((hint) => <span key={hint}>{hint}</span>)}
      {scope ? <span className="text-muted-foreground">{t('accounts.window.explain')}</span> : null}
    </TooltipPopup>
  );
  const shape = 'flex min-w-0 items-center gap-2 text-xs transition-opacity duration-300';
  if (!onExplain || !scope) {
    return (
      <Tooltip>
        <TooltipTrigger render={<div className={cn(shape, 'cursor-default', className)} data-limit-bar={row.label} />}>{content}</TooltipTrigger>
        {tooltip}
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(shape, '-mx-1.5 -my-1 cursor-pointer rounded-md px-1.5 py-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring', className)}
            onClick={() => onExplain(row, scope)}
            aria-label={t('limitUsage.openWindow', { window: row.label })}
            aria-description={hints.join('. ')}
            data-limit-bar={row.label}
          />
        }
      >
        {content}
      </TooltipTrigger>
      {tooltip}
    </Tooltip>
  );
}

/** Reads an account's limits again, and says when they were last read. */
function RefreshLimits({ file, quota, now, reveal = false }: { file: AuthFile; quota: QuotaState; now: number; reveal?: boolean }) {
  const { t } = useI18n();
  const loading = quota.status === 'loading';
  const readAtMs = quota.fetchedAt ?? quota.staleSinceMs;
  const checkedAt = readAtMs ? formatWhen(readAtMs, { now }) : '';
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost-muted"
            size="icon-xs"
            className={cn(reveal && !loading && hoverReveal)}
            onClick={() => void refreshAccountQuotas([file])}
            disabled={loading}
            focusableWhenDisabled
            aria-label={t('quota.refresh')}
          />
        }
      >
        <RefreshIcon refreshing={loading} />
      </TooltipTrigger>
      <TooltipPopup>{quota.status === 'success' && checkedAt ? t('accounts.refresh.checked', { time: checkedAt }) : t('quota.refresh')}</TooltipPopup>
    </Tooltip>
  );
}

const WHO = 'col-start-1 row-start-1 flex min-w-0 flex-col gap-0.5';
const WHO_LINE = 'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1';
const TAIL = 'col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-0.5';
const nameClass = (profile: ResolvedProfile, quiet: boolean) =>
  cn('min-w-0 max-w-full truncate text-sm font-medium', quiet ? 'text-muted-foreground' : 'text-foreground', !profile.custom && 'font-mono');

/**
 * An account Arbor turned off at its cap, among the accounts that are out: when it comes back, a way to bring it back
 * now, and its limits pale, since they're there and nothing can spend them.
 */
function PausedRow({ item, provider, columns, headline, cap, failure, flash, availability, commands, onEdit }: {
  item: Paused;
  provider: QuotaProvider;
  columns: string[];
  headline: string | null;
  cap: AccountCap | null;
  /** Why Arbor couldn't pause or resume it, when it couldn't. */
  failure?: string;
  flash: boolean;
  availability: AuthFileAvailability;
  /** A paused account keeps its ⋯ menu: its name, priority and the rest don't wait for Resume. */
  commands: AuthFileCommands;
  onEdit: () => void;
}) {
  const { t } = useI18n();
  const now = useQuotaClock();
  const [busy, setBusy] = useState(false);
  const layout = layoutFor(columns);
  const rows = displayRows(item.quota);
  const window = lowerFirst(item.paused.window);
  const time = formatResetCountdown(item.paused.resumeAtMs, now);
  const resume = async () => {
    setBusy(true);
    setAccountsError('');
    try {
      await resumeAccount(item.key, item.file);
    } catch (resumeError) {
      setAccountsError(t('reserves.paused.resumeFailed', { name: item.name, error: plainError(resumeError, t) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn('group flex flex-col gap-2 px-4 py-2', flash && 'row-highlight')} data-slot="account-row" data-account-key={item.key} data-paused>
      <div className={cn(ROW_GRID, layout.grid)}>
        <div className={cn(WHO, layout.cell)}>
          <div className={WHO_LINE}>
            <strong className={nameClass(item.profile, true)} title={fileName(item.file)}>{item.name}</strong>
            <ResetCreditsChip quota={item.quota} claude={provider === 'claude'} note={t('accounts.resets.turnOnFirst')} />
            <ReserveChip accountKey={item.key} name={item.name} provider={item.paused.provider} paused={item.paused} always />
          </div>
        </div>
        <LimitBars
          bars={limitBars(provider, rows, columns, headline, accountStanding(provider, rows, headline), { nowMs: now, out: true })}
          provider={provider}
          cap={cap}
          now={now}
          layout={layout}
          dim={isStaleQuota(item.quota) ? 'opacity-55' : undefined}
        />
        <div className={cn(TAIL, layout.cell)}>
          <RefreshLimits file={item.file} quota={item.quota} now={now} reveal />
          <Menu>
            <MenuTrigger render={<Button variant="ghost-muted" size="icon-xs" className={cn(hoverReveal, 'data-popup-open:opacity-100')} aria-label={t('accounts.actions', { name: item.name })} />}>
              <MoreHorizontal />
            </MenuTrigger>
            <MenuPopup className="w-64">
              <MenuItem onClick={onEdit}>
                <Pencil />
                {t('signIns.menu.editProfile')}
              </MenuItem>
              <MenuSeparator />
              <AuthFileMenuItems file={item.file} availability={availability} commands={commands} paused={item.paused} />
            </MenuPopup>
          </Menu>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="min-w-0 text-foreground" title={t('reserves.paused.used', { percent: item.paused.percentUsed, window })}>
          {t('accounts.row.paused')}
          {', '}
          {time ? t('reserves.paused.back', { time }) : t('reserves.paused.backSoon')}
        </span>
        <Button variant="outline" size="xs" disabled={busy} focusableWhenDisabled onClick={() => void resume()} title={t('reserves.paused.resumeHint', { window })}>
          {busy ? <Spinner className="size-3" /> : <Play />}
          {t('reserves.paused.resume')}
        </Button>
        {failure ? <span className="min-w-0 truncate text-warning-foreground" title={failure}>{t('reserves.failed', { error: failure })}</span> : null}
      </div>
    </div>
  );
}

/**
 * Shelved accounts, turned off by hand: out of the proxy, the totals and the forecast, so folded to one line that says
 * how many and why. Open, each has Enable up front and the rest of what it takes in its ⋯ menu, and its limits in gray
 * under the same columns. An account the palette asks for opens it.
 */
function OffBlock({ items, provider, columns, divided, availabilityOf, commands, flash, onEdit }: {
  items: Off[];
  /** Whether there are accounts above it to be set apart from. */
  divided: boolean;
  provider: QuotaProvider;
  columns: string[];
  availabilityOf: (file: AuthFile) => AuthFileAvailability;
  commands: AuthFileCommands;
  flash: string | null;
  /** Opens the account's name and avatar, which a turned-off account keeps too. */
  onEdit: (item: Off) => void;
}) {
  const { t } = useI18n();
  const now = useQuotaClock();
  const [opened, setOpened] = useState(false);
  const open = opened || items.some((item) => item.key === flash);
  const free = items.filter((item) => shelfReason(providerForFile(item.file), item.quota.plan) === 'freePlan').length;
  const layout = layoutFor(columns);
  return (
    <div className={cn(divided && 'mt-1.5 border-t border-border/50 pt-1.5')} data-shelved>
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-1.5 px-4 py-1.5 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-expanded={open}
        title={t('accounts.shelved.description')}
        onClick={() => setOpened(!open)}
      >
        {open ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="min-w-0 truncate">
          {t(items.length === 1 ? 'accounts.shelved.title.one' : 'accounts.shelved.title.other', { count: items.length })}
          {free ? ` · ${t('accounts.shelved.freePlan', { count: free })}` : ''}
        </span>
      </button>
      {open ? (
        <>
          <p className="px-4 pb-1 text-xs text-muted-foreground">{t('accounts.shelved.description')}</p>
          {items.map((item) => {
            const availability = availabilityOf(item.file);
            const rows = displayRows(item.quota);
            const freePlan = onFreePlan(provider, item.quota.plan);
            return (
              <div key={item.key} className={cn('group px-4 py-2', flash === item.key && 'row-highlight')} data-slot="account-row" data-account-key={item.key}>
                <div className={cn(ROW_GRID, layout.grid)}>
                  <div className={cn(WHO, layout.cell)}>
                    <div className={WHO_LINE}>
                      <strong className={nameClass(item.profile, true)} title={fileName(item.file)}>{item.name}</strong>
                      {/* No Reset here: the core won't spend a reset on a turned-off account, so the chip says to turn it on first. */}
                      <ResetCreditsChip quota={item.quota} claude={provider === 'claude'} note={t('accounts.resets.turnOnFirst')} />
                      <AuthFileFix file={item.file} availability={availability} commands={commands} />
                    </div>
                    {item.quota.status === 'error' && !rows.length ? (
                      <p className="truncate text-xs text-muted-foreground" title={item.quota.error}>{t(freePlan ? 'accounts.status.noPaidPlan' : 'accounts.status.error')}</p>
                    ) : null}
                  </div>
                  <LimitBars
                    bars={limitBars(provider, rows, columns, null, { state: 'unread' }, { nowMs: now, off: true })}
                    provider={provider}
                    cap={null}
                    now={now}
                    layout={layout}
                    dim={isStaleQuota(item.quota) ? 'opacity-55' : undefined}
                  />
                  <div className={cn(TAIL, layout.cell)}>
                    <RefreshLimits file={item.file} quota={item.quota} now={now} reveal />
                    <Menu>
                      <MenuTrigger render={<Button variant="ghost-muted" size="icon-xs" className={cn(hoverReveal, 'data-popup-open:opacity-100')} aria-label={t('accounts.actions', { name: item.name })} />}>
                        <MoreHorizontal />
                      </MenuTrigger>
                      <MenuPopup className="w-64">
                        <MenuItem onClick={() => onEdit(item)}>
                          <Pencil />
                          {t('signIns.menu.editProfile')}
                        </MenuItem>
                        <MenuSeparator />
                        <AuthFileMenuItems file={item.file} availability={availability} commands={commands} />
                      </MenuPopup>
                    </Menu>
                  </div>
                </div>
              </div>
            );
          })}
        </>
      ) : null}
    </div>
  );
}

/**
 * An account's banked resets (Claude) or manual resets (Codex) as a counter beside its name. Hovering or focusing it
 * opens the details, with Reset Quota; the counter takes the accent while a reset can be used now. Claude's come in
 * kinds that refill different limits, so each kind has its own line and its own button.
 */
function ResetCreditsChip({ quota, claude, blocked, onReset, note }: {
  quota: QuotaState;
  claude: boolean;
  /** Why a reset can't be used now, if it can't. */
  blocked?: string;
  onReset?: (kind?: ClaudeResetKind) => void;
  /** Shown under the details while there are resets to use, for an account that can't use them from here. */
  note?: string;
}) {
  const { t } = useI18n();
  const count = quota.resetCredits;
  const error = quota.resetCreditsError;
  if (count === undefined && !error) return null;
  const title = count === undefined
    ? t(claude ? 'accounts.resets.banked.title' : 'accounts.resets.manual.title')
    : t(claude
      ? count === 1 ? 'accounts.resets.banked.one' : 'accounts.resets.banked.other'
      : count === 1 ? 'accounts.resets.manual.one' : 'accounts.resets.manual.other', { count });
  const usable = Boolean(onReset) && (count ?? 0) > 0 && !blocked;
  const kinds = quota.bankedReset?.kinds ?? [];
  const facts: Array<[string, string]> = [];
  if (!kinds.length && quota.resetCreditsEarliestExpiry) facts.push([t(claude ? 'quota.useBy' : 'quota.earliestExpiry'), formatQuotaTimestamp(quota.resetCreditsEarliestExpiry)]);
  if (quota.resetCreditsApplicable !== undefined) facts.push([t('accounts.resets.applicable'), String(quota.resetCreditsApplicable)]);
  if (quota.subscriptionActiveUntil) facts.push([t('accounts.resets.subscription'), formatQuotaTimestamp(quota.subscriptionActiveUntil)]);
  // A reason every kind shares is said once under the list, with whatever else stands in the way of them all.
  const shared = kinds.length > 1 && kinds.every((offer) => offer.blockedReason === kinds[0]?.blockedReason) ? kinds[0]?.blockedReason : undefined;
  const kindReason = (offer: (typeof kinds)[number]) => (shared ? undefined : offer.blockedReason);
  const overall = [...new Set([shared, blocked, quota.bankedReset?.blockedReason])]
    .filter((reason): reason is string => Boolean(reason) && !kinds.some((offer) => kindReason(offer) === reason));
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={
          <button
            type="button"
            className={chipVariants({ tone: count === undefined ? 'warning' : usable ? 'primary' : count === 0 ? 'quiet' : 'default' })}
            aria-label={title}
          />
        }
      >
        {count === undefined ? <TriangleAlert /> : <RotateCcw />}
        {count ?? '?'}
      </PopoverTrigger>
      {/* Each kind says what it refills, which takes more room than a count and a date. */}
      <PopoverPopup width={kinds.length ? 'md' : 'sm'} padding="compact" align="start">
        <PopoverTitle className="text-sm font-medium">{title}</PopoverTitle>
        {kinds.length ? (
          <ul className="mt-2 flex flex-col gap-2.5">
            {kinds.map((offer) => {
              const ready = usable && offer.grantId !== undefined;
              const reason = kindReason(offer);
              return (
                <li key={offer.kind} className="flex items-start gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-foreground">{resetKindCount(t, offer.kind, offer.count)}</p>
                    {offer.refills ? <p className="text-muted-foreground">{t('quota.bankedReset.refills', { limits: offer.refills })}</p> : null}
                    {offer.givesBackTo ? <p className="text-muted-foreground">{t('quota.bankedReset.givesBack', { limit: offer.givesBackTo })}</p> : null}
                    {offer.expiresAt ? <p className="text-muted-foreground tabular-nums">{t('quota.useBy')} {formatQuotaTimestamp(offer.expiresAt)}</p> : null}
                    {reason ? <p className="text-muted-foreground">{reason}</p> : null}
                  </div>
                  {onReset && !quota.bankedReset?.blockedHere ? (
                    <PopoverClose
                      render={(
                        <Button
                          variant={ready ? 'default' : 'outline'}
                          size="xs"
                          disabled={!ready}
                          aria-label={t('quota.bankedReset.useKind', { reset: resetKindName(t, offer.kind) })}
                          onClick={() => onReset(offer.kind)}
                        />
                      )}
                    >
                      <RotateCcw />
                      {t('quota.bankedReset.use')}
                    </PopoverClose>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {facts.length ? (
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 text-foreground tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {kinds.length ? overall.map((reason) => <p key={reason} className="mt-2 text-xs text-muted-foreground">{reason}</p>) : null}
        {note && (count ?? 0) > 0 ? <p className="mt-2 text-xs text-muted-foreground">{note}</p> : null}
        {error ? <p className="mt-2 text-xs text-warning-foreground">{t(claude ? 'quota.bankedResetsWarning' : 'quota.resetCreditsWarning', { error })}</p> : null}
        {onReset && (count ?? 0) > 0 && !kinds.length ? (
          <div className="mt-3 flex items-center justify-end gap-2">
            {blocked ? <span className="min-w-0 flex-1 text-xs text-muted-foreground">{blocked}</span> : null}
            <PopoverClose render={<Button variant={usable ? 'default' : 'outline'} size="xs" disabled={!usable} onClick={() => onReset()} />}>
              <RotateCcw />
              {t('quota.reset')}
            </PopoverClose>
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

/**
 * One account in use: its name and what's standing in its way, then a bar for each of its limits under the provider's
 * columns. While reordering it's just its name, to drag.
 */
function AccountRow({ placed, provider, columns, headline, flash = false, cap, commands, reordering, onRefresh, onEdit, onReset, onExplain }: {
  placed: PlacedAccount<Account>;
  provider: QuotaProvider;
  /** The provider's windows being shown, in order: each window keeps its column, so the accounts line up. */
  columns: string[];
  /** The window the pool is measured by. */
  headline: string | null;
  /** Marks the row for a moment after the search palette jumped to it. */
  flash?: boolean;
  /** How much of each limit the proxy may use, null without a cap, or undefined when the account can't be paused. */
  cap?: AccountCap | null;
  commands: AuthFileCommands;
  reordering: boolean;
  onRefresh: () => void;
  onEdit: () => void;
  onReset?: (kind?: ClaudeResetKind) => void;
  onExplain?: (row: QuotaRow, scope: LimitScope) => void;
}) {
  const { t } = useI18n();
  const { account, standing, availability, out, backAtMs } = placed;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: account.key, disabled: !reordering });
  const now = useQuotaClock() + (account.quota.serverTimeOffsetMs ?? 0);
  const { quota, name, profile } = account;
  if (reordering) {
    return (
      <div
        ref={setNodeRef}
        style={{ transform: CSS.Translate.toString(transform), transition }}
        className={cn(
          'relative flex cursor-grab touch-none items-center gap-2.5 bg-card px-4 py-2 outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing',
          isDragging && 'z-10 shadow-md ring-1 ring-border',
        )}
        data-slot="account-row"
        aria-label={t('accounts.reorder', { name })}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="-ms-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <strong className={nameClass(profile, false)} title={account.fileName}>{name}</strong>
      </div>
    );
  }
  const rows = displayRows(quota);
  const layout = layoutFor(columns);
  const loading = quota.status === 'loading';
  const refreshingWithData = loading && rows.length > 0;
  const stale = isStaleQuota(quota);
  const readAtMs = quota.fetchedAt ?? quota.staleSinceMs;
  const checkedAt = readAtMs ? formatWhen(readAtMs, { now }) : '';
  const resetOffered = Boolean(onReset) && (quota.resetCredits ?? 0) > 0;
  // With more than one kind of Claude reset to use, the menu names each rather than picking for the person.
  const usableKinds = (quota.bankedReset?.kinds ?? []).filter((offer) => offer.grantId !== undefined);
  // The first thing standing in the way of a reset, shown on the disabled button.
  const resetBlocked = canResetQuota(account.file, quota)
    ? undefined
    : loading
      ? t('quota.resetWait')
      : readBoolean(account.file, 'disabled')
        ? t('quota.fileDisabled')
        : quota.resetCreditsApplicable === 0
          ? t('quota.resetNotApplicable')
          : resetUnconfirmed(quota)
            ? t('quota.resetCheckFirst')
            : quota.bankedReset?.blockedReason ?? t('quota.resetRefreshFirst');
  const freePlan = onFreePlan(provider, quota.plan);
  // A fresh reading says nothing here: when it was taken is in the refresh button's tooltip.
  const status = quota.status === 'error' && freePlan
    ? t('accounts.status.noPaidPlan')
    : quota.status === 'error'
    ? stale && checkedAt ? t('accounts.status.stale', { time: checkedAt }) : t('accounts.status.error')
    : loading
      ? t(quota.pendingAction === 'reset' ? 'quota.resetting' : refreshingWithData ? 'accounts.status.updating' : 'quota.querying')
      : quota.status === 'idle' ? t('accounts.status.idle') : '';
  const held = Math.round(capHold(rows, standing, cap, now));
  // What stands in the way, in a few words: when it's back, or what its cap keeps from the pool.
  // The core's own word that it's at a limit comes with when it retries, so the time isn't said twice.
  const said = availability.kind === 'limit' && availability.retryAtMs !== undefined;
  const note = out
    ? !said && backAtMs !== undefined && backAtMs > now ? t('accounts.row.back', { time: formatSoon(backAtMs, { now }) }) : ''
    : held >= 1 ? t('accounts.row.capHolds', { percent: held }) : '';
  return (
    <div ref={setNodeRef} className={cn('group relative flex flex-col gap-2 px-4 py-2', flash && 'row-highlight')} data-slot="account-row" data-account-key={account.key} data-out={out || undefined}>
      <div className={cn(ROW_GRID, layout.grid)}>
        <div className={cn(WHO, layout.cell)}>
          <div className={WHO_LINE}>
            <strong className={nameClass(profile, out)} title={account.fileName}>{name}</strong>
            <ResetCreditsChip quota={quota} claude={provider === 'claude'} blocked={resetBlocked} onReset={onReset} />
            {cap !== undefined ? <ReserveChip accountKey={account.key} name={name} provider={provider} /> : null}
          </div>
          {status || note ? (
            <p className="flex min-w-0 gap-1.5 text-xs">
              {status ? (
                <span className={cn('min-w-0 truncate', quota.status !== 'error' ? 'text-muted-foreground' : stale || freePlan ? 'text-warning-foreground' : 'text-error-foreground')} title={stale || freePlan ? quota.error : undefined}>
                  {status}
                </span>
              ) : null}
              {note ? <span className={cn('min-w-0 truncate', out ? 'text-foreground' : 'text-muted-foreground')}>{note}</span> : null}
            </p>
          ) : null}
        </div>
        <LimitBars
          bars={limitBars(provider, rows, columns, headline, standing, { cap: cap ?? null, nowMs: now, out })}
          provider={provider}
          cap={cap ?? null}
          now={now}
          layout={layout}
          dim={stale ? 'opacity-55' : refreshingWithData ? 'opacity-70' : undefined}
          onExplain={onExplain}
        />
        <div className={cn(TAIL, layout.cell)}>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  className={cn(!loading && hoverReveal)}
                  onClick={onRefresh}
                  disabled={loading}
                  focusableWhenDisabled
                  aria-label={t('quota.refresh')}
                />
              }
            >
              <RefreshIcon refreshing={loading} />
            </TooltipTrigger>
            <TooltipPopup>{quota.status === 'success' && checkedAt ? t('accounts.refresh.checked', { time: checkedAt }) : t('quota.refresh')}</TooltipPopup>
          </Tooltip>
          <Menu>
            <MenuTrigger render={<Button variant="ghost-muted" size="icon-xs" className={cn(hoverReveal, 'data-popup-open:opacity-100')} aria-label={t('accounts.actions', { name })} />}>
              <MoreHorizontal />
            </MenuTrigger>
            <MenuPopup className="w-64">
              {resetOffered && usableKinds.length > 1 && !resetBlocked ? usableKinds.map((offer) => (
                <MenuItem key={offer.kind} onClick={() => onReset?.(offer.kind)}>
                  <RotateCcw />
                  {t('quota.bankedReset.useKind', { reset: resetKindName(t, offer.kind) })}
                </MenuItem>
              )) : resetOffered ? (
                <MenuItem onClick={() => onReset?.()} disabledReason={resetBlocked}>
                  <RotateCcw />
                  {t('quota.reset')}
                </MenuItem>
              ) : null}
              <MenuItem onClick={onEdit}>
                <Pencil />
                {t('signIns.menu.editProfile')}
              </MenuItem>
              <MenuSeparator />
              <AuthFileMenuItems file={account.file} availability={availability} commands={commands} />
            </MenuPopup>
          </Menu>
        </div>
      </div>
      {/* What the core says when it's anything but ready, or which models are resting, and the way out of it. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs empty:hidden">
        {availability.kind !== 'ready' || availability.models ? <AuthFileStatus availability={availability} now={now} readyPill={false} /> : null}
        <AuthFileFix file={account.file} availability={availability} commands={commands} />
      </div>
      <QuotaActionFeedback quota={quota} />
      {quota.status === 'success' && quota.rows.length === 0 && !quota.resetCredits ? (
        <span className="text-xs text-muted-foreground">{t('quota.service.xaiPaidQuotaUnavailable')}</span>
      ) : null}
      {freePlan ? <FreePlanNotice file={account.file} commands={commands} /> : null}
      {quota.status === 'error' && !stale && !freePlan && quota.error ? (
        <p className="flex min-w-0 items-start gap-1.5 text-xs text-error-foreground">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{quota.error}</span>
        </p>
      ) : null}
      {quota.status === 'idle' ? (
        <Button variant="outline" size="xs" className="w-fit" onClick={onRefresh}>
          <ArrowUpRight />
          {t('quota.fetch')}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * An account the provider has on its free plan, most likely because its billing was paused, deferred or canceled.
 * The proxy would keep failing requests on it, so this offers to turn it off; the toast that follows has Undo.
 */
function FreePlanNotice({ file, commands }: { file: AuthFile; commands: AuthFileCommands }) {
  const { t } = useI18n();
  const provider = providerForFile(file);
  const canTurnOff = isOAuthCredentialFile(file) && !readBoolean(file, 'disabled');
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-warning-foreground" data-free-plan>
      <span className="flex min-w-0 flex-1 items-start gap-1.5">
        <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{t('accounts.freePlan.notice', { provider: provider ? providerLabel[provider] : '' })}</span>
      </span>
      {canTurnOff ? (
        <Button variant="outline" size="xs" onClick={() => void commands.toggle(file)} disabled={commands.busy} focusableWhenDisabled>
          <PowerOff />
          {t('accounts.freePlan.turnOff')}
        </Button>
      ) : null}
    </div>
  );
}
