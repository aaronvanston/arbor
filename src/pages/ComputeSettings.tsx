import { Fragment, useEffect, useId, useRef, useState, type ClipboardEvent } from 'react';
import { useConfirmation } from '../components/ConfirmationDialog';
import { MonitoringSettings } from '../components/compute/MonitoringSettings';
import { ComputeProviderMark } from '../components/compute/ComputeProviderMark';
import { Page, PageBody, PageBreadcrumb, PageTopbar } from '../components/layout/page';
import { SettingsBlock, SettingsCard, SettingsGroup, SettingsRow, SettingsSection } from '../components/layout/settings';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Check, Copy, TriangleAlert } from '../components/ui/icons';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Spinner } from '../components/ui/spinner';
import { StatusPill, type StatusTone } from '../components/ui/status-dot';
import { toast } from '../components/ui/toast';
import { useCopyToClipboard } from '../hooks/useCopyToClipboard';
import { useAgo, useNow } from '../hooks/useNow';
import { useI18n } from '../i18n';
import { formatDate } from '../lib/format';
import type { AppView } from '../navigation';
import type { ComputeProviderId, ComputeProviderSnapshot, ComputeSnapshot, ProxmoxChange, ProxmoxDatacenter } from '../native/types';
import { readCommandError } from '../services/commandError';
import {
  activeSandboxes,
  allSandboxes,
  connectComputeProvider,
  disconnectComputeProvider,
  loadCompute,
  refreshCompute,
  useCompute,
} from '../services/compute';
import { configureProxmox } from '../services/proxmox';
import { COMPUTE_PROVIDER_IDS, COMPUTE_PROVIDERS } from '../services/computeHint';

/**
 * The command an agent runs right after it creates a sandbox, so Arbor knows what started it. Spelled as `arbor
 * commands` lists it, the way the CLI's skill and docs/internals/compute.md write it too.
 */
export const linkCommand = (provider: ComputeProviderId) =>
  `arbor call link-compute-sandbox provider=${provider} sandboxId=${provider === 'proxmox' ? 'pve:<dc-id>:<vmid>' : '<sandbox id>'} machine=<machine name> session=<session id>`;

/**
 * The command for a key that can also read CPU and memory, where the provider won't give those to a key that can only
 * read; null where the read-only key is enough. Here rather than in the provider record, which every launch loads.
 */
export const LOAD_KEY_COMMANDS: Readonly<Record<ComputeProviderId, string | null>> = {
  // Boat answers its process list, the only place a sandbox's load is, only to a key that may `exec`.
  boat: 'boat api-key create arbor --actions sandbox.read,account.read,exec --ttl 365d',
  // Proxmox's read-only audit token already reads CPU and memory usage from cluster resources.
  proxmox: null,
};

/** The command that drops a link made with `linkCommand`; labels at the provider are the provider's to change. */
export const unlinkCommand = (provider: ComputeProviderId) =>
  `arbor call unlink-compute-sandbox provider=${provider} sandboxId=${provider === 'proxmox' ? 'pve:<dc-id>:<vmid>' : '<sandbox id>'}`;

/** The labels that link a sandbox where its provider lets them be set as it's created. Any provider, so not one's own. */
export const LINK_LABELS = 'arbor.machine=<machine name>  arbor.session=<session id>';

/** Connected providers come first, then unconnected ones, keeping registry order within each group. */
export function orderedProviderIds(snapshot: ComputeSnapshot | null): ComputeProviderId[] {
  const connected = new Set(snapshot?.providers.map((provider) => provider.id) ?? []);
  return [
    ...COMPUTE_PROVIDER_IDS.filter((id) => connected.has(id)),
    ...COMPUTE_PROVIDER_IDS.filter((id) => !connected.has(id)),
  ];
}

/** How many of the user's sandboxes running now are linked to a machine; null before anything is read. */
export function linkedCount(snapshot: ComputeSnapshot | null): number | null {
  if (!snapshot?.providers.length) return null;
  return activeSandboxes(allSandboxes(snapshot.providers)).filter((sandbox) => sandbox.mine && sandbox.machine !== null).length;
}

export type KeyOutcome = { ok: true } | { ok: false; kind: 'refused' | 'unreachable' | 'failed'; message: string };

/**
 * Hands a pasted key to the app, which checks it with a live read and keeps it only if it works. The key is taken out
 * of the field before anything else happens and lives only in this call, so it's never in React state, the saved
 * store, a log or a later render, and a failed key has to be pasted again rather than sitting in the field.
 */
export async function submitComputeKey(provider: ComputeProviderId, field: { value: string }): Promise<KeyOutcome> {
  const key = field.value.trim();
  field.value = '';
  if (!key) return { ok: false, kind: 'refused', message: '' };
  return connectWithKey(provider, key);
}

export type ProxmoxConnectionFields = {
  host: { value: string };
  tokenId: { value: string };
  secret: { value: string };
  pool: { value: string };
};

/** Splits a pasted `https://<host>:8006|<tokenId>=<secret>[|<pool>]` string into its parts, or null if not pipe-delimited. */
export function parseProxmoxPipeString(raw: string): { host: string; tokenId: string; secret: string; pool: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.includes('|')) return null;
  const parts = trimmed.split('|').map((part) => part.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  const host = parts[0] ?? '';
  const rawToken = (parts[1] ?? '').replace(/^PVEAPIToken=/, '');
  const eq = rawToken.indexOf('=');
  if (!host || eq <= 0) return null;
  const tokenId = rawToken.slice(0, eq).trim();
  const secret = rawToken.slice(eq + 1).trim();
  const pool = parts[2] ?? '';
  if (!tokenId || !secret) return null;
  return { host, tokenId, secret, pool };
}

/**
 * Assembles the pipe-delimited Proxmox connection string from uncontrolled DOM inputs and sends it straight to Rust.
 * The token secret is cleared from its input before any async work runs (and if a raw pipe string was pasted into Host
 * URL, Host URL is cleared immediately too), so no secret lingers in React state, storage, logs or the DOM.
 */
export async function submitProxmoxConnection(fields: ProxmoxConnectionFields, change?: ProxmoxChange): Promise<KeyOutcome> {
  const rawHost = fields.host.value.trim();
  const rawTokenId = fields.tokenId.value.trim().replace(/^PVEAPIToken=/, '');
  const rawSecret = fields.secret.value.trim();
  const rawPool = fields.pool.value.trim();
  fields.secret.value = '';
  if (rawHost.includes('|')) fields.host.value = '';

  let key = '';
  if (rawHost.includes('|')) {
    key = rawHost;
  } else if (rawHost && rawTokenId && rawSecret) {
    const cleanHost = rawHost.replace(/\/+$/, '');
    key = rawPool && rawPool !== 'sandboxes'
      ? `${cleanHost}|${rawTokenId}=${rawSecret}|${rawPool}`
      : `${cleanHost}|${rawTokenId}=${rawSecret}`;
  }
  if (!key) return { ok: false, kind: 'refused', message: '' };

  const outcome = await connectWithKey('proxmox', key, change);
  if (outcome.ok) {
    fields.host.value = '';
    fields.tokenId.value = '';
    fields.pool.value = '';
  }
  return outcome;
}

async function connectWithKey(provider: ComputeProviderId, key: string, change?: ProxmoxChange): Promise<KeyOutcome> {
  try {
    if (change) await configureProxmox(change, key);
    else await connectComputeProvider(provider, key);
    return { ok: true };
  } catch (error) {
    const failure = readCommandError(error);
    return { ok: false, kind: failure.kind === 'refused' || failure.kind === 'unreachable' ? failure.kind : 'failed', message: failure.message };
  }
}

/**
 * Settings › Compute: connect providers in separate cards (connected first), see that each is read, check now or
 * disconnect, and how to link sandboxes to the machine and session that started them. The only part of Compute shown
 * before a provider is connected. Only providers Arbor has built are listed.
 */
export function ComputeSettingsPage(_props: { onNavigate: (view: AppView) => void }) {
  const { t } = useI18n();
  const { snapshot } = useCompute();
  // Asks Rust once, whatever the saved hint says: a hint that was lost while a key is still saved would otherwise
  // offer Connect for a connected provider and keep its alerts quiet. Opening this page isn't launch, so the rule that
  // an install with nothing connected makes no Compute call at launch or idle still holds.
  useEffect(() => {
    void loadCompute();
  }, []);
  const linked = linkedCount(snapshot);
  const connectedIds = COMPUTE_PROVIDER_IDS.filter((id) => snapshot?.providers.some((provider) => provider.id === id));
  const orderedIds = orderedProviderIds(snapshot);
  const summary = connectedIds.length === 0
    ? t('compute.settings.providers.summaryNone')
    : t('compute.settings.providers.summary', { connected: connectedIds.length, total: COMPUTE_PROVIDER_IDS.length });
  const multipleConnected = connectedIds.length > 1;
  return (
    <Page>
      <PageTopbar>
        <PageBreadcrumb segments={[t('settings.title'), t('settings.nav.compute')]} />
      </PageTopbar>
      <PageBody gap="gap-6">
        <SettingsGroup
          settingId="compute.providers"
          title={t('compute.settings.providers.title')}
          description={t('compute.settings.providers.description')}
          summary={summary}
        >
          {orderedIds.map((id) => {
            const connected = snapshot?.providers.find((provider) => provider.id === id);
            if (connected && id === 'proxmox') return <ProxmoxCard key={id} provider={connected} />;
            return connected ? (
              <ConnectedProvider key={id} provider={connected} connectedCount={connectedIds.length} />
            ) : (
              <ConnectProvider key={id} provider={id} collapsible={connectedIds.length > 0} />
            );
          })}
        </SettingsGroup>
        <SettingsSection settingId="compute.linking" title={t('compute.settings.linking.title')}>
          <SettingsRow title={t('compute.settings.linking.tell')} description={t('compute.settings.linking.description')} />
          {/* The commands are no use before there's a provider to list sandboxes: until then, only what linking is for. */}
          {connectedIds.length ? (
            <>
              {connectedIds.map((id) => {
                const name = COMPUTE_PROVIDERS[id].name;
                return (
                  <Fragment key={id}>
                    <CommandRow
                      caption={multipleConnected
                        ? t('compute.settings.linking.commandFor', { provider: name })
                        : t('compute.settings.linking.command')}
                      command={linkCommand(id)}
                    />
                    <CommandRow
                      caption={multipleConnected
                        ? t('compute.settings.linking.unlinkFor', { provider: name })
                        : t('compute.settings.linking.unlink')}
                      command={unlinkCommand(id)}
                    />
                  </Fragment>
                );
              })}
              <CommandRow caption={t('compute.settings.linking.labels')} command={LINK_LABELS} />
            </>
          ) : null}
          {linked === null ? null : (
            <SettingsRow
              title={t('compute.settings.linking.count.title')}
              description={linked === 0
                ? t('compute.settings.linking.count.none')
                : t(linked === 1 ? 'compute.settings.linking.count.one' : 'compute.settings.linking.count.other', { count: linked })}
            />
          )}
        </SettingsSection>
      </PageBody>
    </Page>
  );
}

/** A provider's name with its own mark and kind badge, as a card header's title. */
function ProviderTitle({ provider }: { provider: ComputeProviderId }) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS[provider];
  return (
    <span className="inline-flex items-center gap-2">
      <ComputeProviderMark provider={provider} />
      <span>{info.name}</span>
      <Badge variant="muted" size="sm">{t(`compute.settings.provider.kind.${info.kind}`)}</Badge>
    </span>
  );
}

/** A provider with no key yet, in its own card. Collapses behind Set up once another provider is connected. */
function ConnectProvider({ provider, collapsible }: { provider: ComputeProviderId; collapsible: boolean }) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS[provider];
  const loadKeyCommand = LOAD_KEY_COMMANDS[provider];
  const [expanded, setExpanded] = useState(false);
  const open = !collapsible || expanded;
  return (
    <SettingsCard data-provider={provider}>
      <SettingsRow
        title={<ProviderTitle provider={provider} />}
        description={t(`compute.settings.provider.about.${provider}`)}
        control={(
          <span className="flex items-center gap-2">
            <StatusPill tone="muted">{t('compute.settings.status.notConnected')}</StatusPill>
            {collapsible ? (
              <Button
                variant={expanded ? 'ghost' : 'outline'}
                size="sm"
                aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? t('common.cancel') : t('compute.settings.setUp')}
              </Button>
            ) : null}
          </span>
        )}
      />
      {open ? (
        <>
          <CommandRow
            caption={t(loadKeyCommand === null ? 'compute.settings.key.makeReadOnlyAll' : 'compute.settings.key.makeReadOnly', { provider: info.name })}
            command={info.readOnlyKeyCommand}
          />
          {loadKeyCommand === null ? null : (
            <CommandRow caption={t('compute.settings.key.makeLoad', { provider: info.name })} command={loadKeyCommand} />
          )}
          {provider === 'proxmox' ? (
            <ProxmoxConnectionForm
              title={t('compute.settings.proxmox.title')}
              description={t('compute.settings.proxmox.hint')}
              done={t('compute.settings.connectedToast', { provider: info.name })}
              submit={t('compute.settings.connect')}
            />
          ) : (
            <KeyField
              provider={provider}
              title={t('compute.settings.key.title')}
              description={t('compute.settings.key.paste')}
              done={t('compute.settings.connectedToast', { provider: info.name })}
              submit={t('compute.settings.connect')}
            />
          )}
        </>
      ) : null}
    </SettingsCard>
  );
}

/** True when the provider won't give a running sandbox's load to the saved key, which only another key changes. */
export const loadHeldBack = (provider: ComputeProviderSnapshot): boolean =>
  provider.sandboxes.some((sandbox) => sandbox.state === 'running' && sandbox.load.kind === 'keyCantRead');

/**
 * The single-key field (Boat). Uncontrolled on purpose: what's typed stays in the input element until Connect, which
 * empties it, so React never holds the key; only whether there's anything in it.
 */
function KeyField({
  provider,
  title,
  description,
  done,
  submit,
  settingId,
  onCancel,
}: {
  provider: ComputeProviderId;
  title: string;
  description: string;
  done: string;
  /** What the button says: Connect for a first key, Replace for one that takes a saved key's place. */
  submit: string;
  settingId?: string;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS[provider];
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Exclude<KeyOutcome, { ok: true }> | null>(null);
  const connect = async () => {
    const field = input.current;
    if (!field || busy || !field.value.trim()) return;
    setBusy(true);
    setProblem(null);
    const outcome = await submitComputeKey(provider, field);
    setFilled(false);
    setBusy(false);
    if (outcome.ok) toast({ title: done, kind: 'success' });
    else setProblem(outcome);
  };
  const problemText = outcomeProblemText(problem, info.name, t);
  return (
    <SettingsRow
      settingId={settingId}
      title={title}
      description={description}
      status={problemText ? <span className="text-error-foreground">{problemText}</span> : null}
      control={(
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <Input
            ref={input}
            wrapperClassName="w-64"
            font="mono"
            className="text-sm"
            type="password"
            autoComplete="off"
            spellCheck={false}
            defaultValue=""
            placeholder={info.keyPlaceholder}
            aria-label={t('compute.settings.key.label', { provider: info.name })}
            aria-invalid={problem ? true : undefined}
            disabled={busy}
            onChange={(event) => setFilled(event.currentTarget.value.trim() !== '')}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && onCancel) onCancel();
            }}
          />
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>{t('common.cancel')}</Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            disabled={!filled}
            disabledReason={busy ? t('compute.settings.connecting') : undefined}
          >
            {busy ? <Spinner /> : null}
            {submit}
          </Button>
        </form>
      )}
    />
  );
}

/**
 * Structured Proxmox connection fields: Host URL, Pool (optional), API token ID, and masked Token secret.
 * Every input stays uncontrolled in a DOM ref so the token secret never enters React state, storage or logs, and is
 * emptied immediately on submit whether connection succeeds or fails.
 */
function ProxmoxConnectionForm({
  change,
  title,
  description,
  done,
  submit,
  settingId,
  onCancel,
}: {
  change?: Extract<ProxmoxChange, { kind: 'alternate' | 'replace' }>;
  title: string;
  description: string;
  done: string;
  submit: string;
  settingId?: string;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS.proxmox;
  const idPrefix = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  const poolRef = useRef<HTMLInputElement>(null);
  const tokenIdRef = useRef<HTMLInputElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Exclude<KeyOutcome, { ok: true }> | null>(null);

  const syncReady = () => {
    const host = hostRef.current?.value.trim() ?? '';
    const tokenId = tokenIdRef.current?.value.trim() ?? '';
    const secret = secretRef.current?.value.trim() ?? '';
    setReady(host.includes('|') || (host !== '' && tokenId !== '' && secret !== ''));
  };

  const handleHostPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    const parsed = parseProxmoxPipeString(pasted);
    if (!parsed) return;
    event.preventDefault();
    if (hostRef.current) hostRef.current.value = parsed.host;
    if (tokenIdRef.current) tokenIdRef.current.value = parsed.tokenId;
    if (secretRef.current) secretRef.current.value = parsed.secret;
    if (poolRef.current && parsed.pool) poolRef.current.value = parsed.pool;
    syncReady();
  };

  const connect = async () => {
    const host = hostRef.current;
    const tokenId = tokenIdRef.current;
    const secret = secretRef.current;
    const pool = poolRef.current;
    if (!host || !tokenId || !secret || !pool || busy) return;
    setBusy(true);
    setProblem(null);
    const outcome = await submitProxmoxConnection({ host, tokenId, secret, pool }, change ?? { kind: 'add', name: nameRef.current?.value.trim() || info.name });
    syncReady();
    setBusy(false);
    if (outcome.ok) { toast({ title: done, kind: 'success' }); onCancel?.(); }
    else setProblem(outcome);
  };

  const problemText = outcomeProblemText(problem, info.name, t);
  const onEscape = (key: string) => {
    if (key === 'Escape' && onCancel) onCancel();
  };

  return (
    <SettingsBlock settingId={settingId}>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void connect();
        }}
      >
        <div className="space-y-1">
          <h3 className="text-sm font-medium tracking-title text-foreground">{title}</h3>
          <p className="max-w-2xl text-xs leading-[1.45] text-muted-foreground">{description}</p>
        </div>
        {!change && <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-name`}>{t('compute.dc.displayName')}</Label>
          <Input id={`${idPrefix}-name`} ref={nameRef} disabled={busy} maxLength={64} placeholder={info.name} autoComplete="off" required />
        </div>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-host`} className="text-xs text-muted-foreground">{t('compute.settings.proxmox.host')}</Label>
            <Input
              id={`${idPrefix}-host`}
              ref={hostRef}
              font="mono"
              className="text-sm"
              type="url"
              autoComplete="off"
              spellCheck={false}
              defaultValue=""
              placeholder={t('compute.settings.proxmox.hostPlaceholder')}
              aria-invalid={problem ? true : undefined}
              disabled={busy}
              onPaste={handleHostPaste}
              onChange={syncReady}
              onKeyDown={(event) => onEscape(event.key)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-pool`} className="text-xs text-muted-foreground">
              {t('compute.settings.proxmox.pool')}
              <span className="font-normal text-muted-foreground">({t('compute.settings.proxmox.poolOptional')})</span>
            </Label>
            <Input
              id={`${idPrefix}-pool`}
              ref={poolRef}
              font="mono"
              className="text-sm"
              type="text"
              autoComplete="off"
              spellCheck={false}
              defaultValue=""
              placeholder={t('compute.settings.proxmox.poolPlaceholder')}
              disabled={busy}
              onChange={syncReady}
              onKeyDown={(event) => onEscape(event.key)}
            />
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-token-id`} className="text-xs text-muted-foreground">{t('compute.settings.proxmox.tokenId')}</Label>
            <Input
              id={`${idPrefix}-token-id`}
              ref={tokenIdRef}
              font="mono"
              className="text-sm"
              type="text"
              autoComplete="off"
              spellCheck={false}
              defaultValue=""
              placeholder={t('compute.settings.proxmox.tokenIdPlaceholder')}
              aria-invalid={problem ? true : undefined}
              disabled={busy}
              onChange={syncReady}
              onKeyDown={(event) => onEscape(event.key)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-secret`} className="text-xs text-muted-foreground">{t('compute.settings.proxmox.tokenSecret')}</Label>
            <Input
              id={`${idPrefix}-secret`}
              ref={secretRef}
              font="mono"
              className="text-sm"
              type="password"
              autoComplete="off"
              spellCheck={false}
              defaultValue=""
              placeholder={t('compute.settings.proxmox.tokenSecretPlaceholder')}
              aria-label={t('compute.settings.proxmox.tokenSecretLabel')}
              aria-invalid={problem ? true : undefined}
              disabled={busy}
              onChange={syncReady}
              onKeyDown={(event) => onEscape(event.key)}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="min-w-0 text-xs">
            {problemText ? <span className="text-error-foreground">{problemText}</span> : null}
          </div>
          <div className="ms-auto flex items-center gap-2">
            {onCancel ? (
              <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>{t('common.cancel')}</Button>
            ) : null}
            <Button
              type="submit"
              size="sm"
              disabled={!ready}
              disabledReason={busy ? t('compute.settings.connecting') : undefined}
            >
              {busy ? <Spinner /> : null}
              {submit}
            </Button>
          </div>
        </div>
      </form>
    </SettingsBlock>
  );
}

function outcomeProblemText(
  problem: Exclude<KeyOutcome, { ok: true }> | null,
  providerName: string,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (problem === null) return null;
  if (problem.kind === 'refused') return t('compute.settings.connectRefused', { provider: providerName });
  if (problem.kind === 'unreachable') return t('compute.settings.connectUnreachable', { provider: providerName });
  return t('compute.settings.connectFailed', { provider: providerName, error: problem.message });
}

/** The provider card's status pill: Connected, Key refused, Not answering, or Slowed down. */
function ProviderStatusPill({ provider }: { provider: Pick<ComputeProviderSnapshot, 'status'> }) {
  const { t } = useI18n();
  const [tone, label]: [StatusTone, string] = provider.status === 'refused'
    ? ['error', t('compute.settings.status.refused')]
    : provider.status === 'unreachable'
      ? ['warning', t('compute.settings.status.notAnswering')]
      : provider.status === 'rateLimited'
        ? ['warning', t('compute.settings.status.rateLimited')]
        : ['success', t('compute.settings.status.connected')];
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

/** What the status line says underneath the provider name: when it was last read, or why it isn't. */
function StatusLine({ provider }: { provider: ComputeProviderSnapshot }) {
  const { t } = useI18n();
  const ago = useAgo(provider.checkedAtMs);
  if (provider.status === 'refused') {
    return <span className="text-error-foreground">{ago ? t('compute.settings.refusedAgo', { ago }) : t('compute.settings.notReadYet')}</span>;
  }
  if (provider.status === 'unreachable') {
    return <span className="text-warning-foreground">{ago ? t('compute.settings.refusedAgo', { ago }) : t('compute.settings.notReadYet')}</span>;
  }
  if (provider.status === 'rateLimited') {
    return <span className="text-warning-foreground">{t('compute.settings.connectedRateLimited')}</span>;
  }
  return <>{ago ? t('compute.settings.readAgo', { ago }) : t('compute.settings.notReadYet')}</>;
}

/** When the key expires, if the provider says; "Expired" once that's passed. */
function KeyExpiry({ atMs }: { atMs: number }) {
  const { t } = useI18n();
  const expired = useNow((nowMs) => nowMs >= atMs);
  const when = formatDate(atMs);
  return expired
    ? <span className="text-error-foreground">{t('compute.settings.key.expired', { when })}</span>
    : <span className="text-muted-foreground">{t('compute.settings.key.expires', { when })}</span>;
}

function ConnectedProvider({ provider, connectedCount }: { provider: ComputeProviderSnapshot; connectedCount: number }) {
  const { t } = useI18n();
  const { askConfirmation } = useConfirmation();
  const info = COMPUTE_PROVIDERS[provider.id];
  const loadKeyCommand = LOAD_KEY_COMMANDS[provider.id];
  const refused = provider.status === 'refused';
  const lastProvider = connectedCount <= 1;
  const [replacing, setReplacing] = useState(false);
  const [checking, setChecking] = useState(false);
  const disconnect = async () => {
    // The key is gone for good once this goes through, so it's asked first rather than offered as Undo.
    const confirmed = await askConfirmation({
      title: t('compute.settings.disconnect.confirmTitle', { provider: info.name }),
      message: t(lastProvider ? 'compute.settings.disconnect.confirmBody' : 'compute.settings.disconnect.confirmBodyOther', { provider: info.name }),
      confirmText: t('compute.settings.disconnect.button'),
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      await disconnectComputeProvider(provider.id);
      toast({ title: t('compute.settings.disconnected', { provider: info.name }), kind: 'success' });
    } catch (error) {
      toast({ title: readCommandError(error).message, kind: 'error' });
    }
  };
  const check = async () => {
    setChecking(true);
    try {
      await refreshCompute();
      toast({ title: t('compute.checked', { provider: info.name }), kind: 'success' });
    } catch (error) {
      toast({ title: readCommandError(error).message, kind: 'error' });
    } finally {
      setChecking(false);
    }
  };
  const credentialTitle = t('compute.settings.key.title');
  return (
    <SettingsCard data-provider={provider.id}>
      <SettingsRow
        title={<ProviderTitle provider={provider.id} />}
        description={<StatusLine provider={provider} />}
        status={provider.keyAccess === 'canWrite' ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <TriangleAlert className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
            {t('compute.canWriteKey', { provider: info.name })}
          </span>
        ) : null}
        control={(
          <span className="flex flex-wrap items-center justify-end gap-2">
            {provider.keyAccess === 'readOnly' ? (
              <Badge variant="success"><Check />{t('compute.readOnlyKey')}</Badge>
            ) : null}
            <ProviderStatusPill provider={provider} />
          </span>
        )}
      />
      {/* A refused key can only be fixed with a new one, so the field is open from the start. */}
      {replacing || refused ? (
          <KeyField
            provider={provider.id}
            title={credentialTitle}
            settingId="compute.key"
            description={refused ? t('compute.settings.key.refused', { provider: info.name }) : t('compute.settings.key.pasteNew', { provider: info.name })}
            done={t('compute.settings.key.replaced', { provider: info.name })}
            submit={t('compute.settings.key.replace')}
            onCancel={refused ? undefined : () => setReplacing(false)}
          />
      ) : (
        <SettingsRow
          settingId="compute.key"
          title={credentialTitle}
          description={t('compute.settings.key.saved')}
          status={provider.keyExpiresAtMs === null ? null : <KeyExpiry atMs={provider.keyExpiresAtMs} />}
          control={<Button variant="outline" size="sm" onClick={() => setReplacing(true)}>{t('compute.settings.key.replace')}</Button>}
        />
      )}
      {loadKeyCommand !== null && loadHeldBack(provider) ? (
        <CommandRow caption={t('compute.settings.key.loadHeldBack', { provider: info.name })} command={loadKeyCommand} />
      ) : null}
      <SettingsRow
        settingId="compute.check"
        title={t('compute.settings.check.title')}
        description={t(provider.capabilities.cost ? 'compute.settings.check.description' : 'compute.settings.check.descriptionNoCost')}
        control={(
          <Button
            variant="outline"
            size="sm"
            onClick={() => void check()}
            // A check with a key the provider turned down can only be turned down again.
            disabledReason={refused ? t('compute.settings.check.needsKey') : checking ? t('compute.settings.check.busy') : undefined}
          >
            {checking ? <Spinner /> : null}
            {t('compute.checkNow')}
          </Button>
        )}
      />
      <SettingsRow
        settingId="compute.disconnect"
        title={t('compute.settings.disconnect.title')}
        description={t(lastProvider ? 'compute.settings.disconnect.description' : 'compute.settings.disconnect.descriptionOther', { provider: info.name })}
        control={<Button variant="outline" size="sm" onClick={() => void disconnect()}>{t('compute.settings.disconnect.button')}</Button>}
      />
    </SettingsCard>
  );
}

/**
 * A command to copy, in the code block the rest of the app uses: it scrolls sideways rather than wrap, so a command is
 * never broken in the middle of a word or an `=`.
 */
function CommandRow({ caption, command }: { caption: string; command: string }) {
  const { t } = useI18n();
  const { copy } = useCopyToClipboard();
  return (
    <SettingsRow
      title={caption}
      control={<Button variant="outline" size="sm" onClick={() => void copy(command, { label: t('compute.settings.copied') })}><Copy />{t('compute.settings.copy')}</Button>}
    >
      <pre className="overflow-x-auto rounded-md border border-border/60 bg-muted/60 px-3 py-2 font-mono text-xs leading-5 text-foreground dark:bg-input/16">{command}</pre>
    </SettingsRow>
  );
}

function ProxmoxCard({ provider }: { provider: ComputeProviderSnapshot }) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  return (
    <SettingsCard data-provider="proxmox">
      <SettingsRow
        settingId="compute.datacenters"
        title={<ProviderTitle provider="proxmox" />}
        description={t('compute.settings.check.descriptionNoCost')}
        control={
          <Button size="sm" variant="outline" onClick={() => setAdding(!adding)}>
            {t(adding ? 'common.cancel' : 'compute.dc.add')}
          </Button>
        }
      />
      {adding && (
        <ProxmoxConnectionForm
          title={t('compute.dc.add')}
          description={t('compute.settings.proxmox.hint')}
          submit={t('compute.settings.connect')}
          done={t('compute.dc.saved')}
          onCancel={() => setAdding(false)}
        />
      )}
      {provider.datacenters.map((dc) => (
        <DatacenterSettings key={dc.dcId} dc={dc} only={provider.datacenters.length === 1} />
      ))}
    </SettingsCard>
  );
}

function DatacenterSettings({ dc, only }: { dc: ProxmoxDatacenter; only: boolean }) {
  const { t } = useI18n();
  const { askConfirmation } = useConfirmation();
  const { dcId, endpointIds, activeEndpoint, monitoring, inventory } = dc;
  const [form, setForm] = useState<Extract<ProxmoxChange, { kind: 'replace' | 'alternate' }>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const update = async (change: Extract<ProxmoxChange, { kind: 'disconnect' | 'check' }>) => {
    if (
      change.kind === 'disconnect' &&
      !(await askConfirmation({
        title: t('compute.settings.disconnect.confirmTitle', { provider: dc.name }),
        message: t(change.endpointId ? 'compute.dc.forgetEndpoint' : 'compute.dc.forget'),
        confirmText: t('compute.settings.disconnect.button'),
        variant: 'danger',
      }))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      await configureProxmox(change);
      toast({ title: change.kind === 'check' ? t('compute.checked', { provider: dc.name }) : t('compute.dc.saved'), kind: 'success' });
      setForm(undefined);
    } catch (failure) {
      const problem = readCommandError(failure);
      setError(
        problem.kind === 'refused'
          ? t('compute.settings.proxmox.refused')
          : problem.kind === 'unreachable'
            ? t('compute.settings.connectUnreachable', { provider: dc.name })
            : problem.message,
      );
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string, onClick: () => void) => (
    <Button size="sm" variant="outline" disabledReason={busy ? t('compute.settings.check.busy') : undefined} onClick={onClick}>
      {label}
    </Button>
  );
  return (
    <>
      <SettingsRow
        settingId="compute.endpoints"
        title={dc.name}
        description={<code>{dcId}</code>}
        status={<ProviderStatusPill provider={dc} />}
        control={button(t('compute.dc.alternate'), () => setForm({ kind: 'alternate', dcId }))}
      />
      {(dc.conflict || dc.status === 'refused' || !dc.identityConfirmed || error) && (
        <SettingsBlock>
          <p className="text-xs text-error-foreground">
            {error ??
              t(
                dc.conflict
                  ? 'compute.dc.conflict'
                  : dc.status === 'refused'
                    ? 'compute.settings.proxmox.refused'
                    : 'compute.dc.unconfirmed',
              )}
          </p>
        </SettingsBlock>
      )}
      {endpointIds.map((endpointId, i) => (
        <SettingsRow
          key={endpointId}
          settingId="compute.check"
          title={t('compute.dc.endpoint', { number: i + 1 })}
          description={endpointId === activeEndpoint ? t(i ? 'compute.dc.failover' : 'compute.dc.active') : undefined}
          control={
            <div className="flex flex-wrap justify-end gap-2">
              {button(t('compute.dc.check'), () => void update({ kind: 'check', dcId, endpointId }))}
              {button(t('compute.dc.replace'), () => setForm({ kind: 'replace', dcId, endpointId }))}
              {endpointIds.length > 1 && button(t('compute.dc.remove'), () => void update({ kind: 'disconnect', dcId, endpointId }))}
            </div>
          }
        />
      ))}
      {form && (
        <ProxmoxConnectionForm
          key={form.kind === 'replace' ? form.endpointId : form.kind}
          change={form}
          settingId="compute.key"
          title={t(form.kind === 'replace' ? 'compute.dc.replace' : 'compute.dc.alternate')}
          description={t('compute.settings.proxmox.replaceHint')}
          submit={t('compute.settings.connect')}
          done={t('compute.dc.saved')}
          onCancel={() => setForm(undefined)}
        />
      )}
      <MonitoringSettings key={JSON.stringify(monitoring)} dcId={dcId} policy={monitoring} restricted={inventory?.restricted ?? false} />
      <SettingsRow
        settingId="compute.disconnect"
        title={t('compute.settings.disconnect.confirmTitle', { provider: dc.name })}
        description={
          only ? t('compute.settings.disconnect.descriptionOther', { provider: COMPUTE_PROVIDERS.proxmox.name }) : t('compute.dc.forget')
        }
        control={button(t('compute.settings.disconnect.button'), () => void update({ kind: 'disconnect', dcId, endpointId: null }))}
      />
    </>
  );
}
